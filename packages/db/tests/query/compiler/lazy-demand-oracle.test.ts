/**
 * # Compiled lazy-join demand presence and caller isolation
 *
 * When `compileQuery` compiles a left or right join, the active side's
 * non-null join keys define the demanded key set for the lazy joined source.
 * After each D2 graph step:
 *
 * 1. The demanded key set delivered to `callbacks[sourceId].setDemand` equals
 *    the exact set of non-null join keys currently present on the active side,
 *    including across same-key updates (`[-1, +1]` in one message) and
 *    multi-delta batches (`1 -> 0 -> 1`).
 * 2. Public `compileQuery` callers own the `Set<unknown>` passed to
 *    `setDemand`: mutating that `Set` (for example calling `keys.clear()`)
 *    never corrupts subsequent demand notifications.
 *
 * ## Independent model
 *
 * The model is a plain `Map<number, string | null>` of active row IDs to their
 * current join key. Each generated step applies a batch of row upserts,
 * retractions, or same-key updates to both the model and the compiled D2 graph,
 * then compares the observed `setDemand` snapshot against the model's active
 * non-null keys.
 */
import { D2, MultiSet, output } from '@tanstack/db-ivm'
import { describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../../src/collection/index.js'
import { BTreeIndex } from '../../../src/indexes/btree-index.js'
import { compileQuery } from '../../../src/query/compiler/index.js'
import { createEffect } from '../../../src/query/effect.js'
import { and, createLiveQueryCollection, eq } from '../../../src/query/index.js'
import { CollectionRef, Func, PropRef } from '../../../src/query/ir.js'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../oracle-assertion-adapter.js'
import type { LazyCollectionCallbacks } from '../../../src/query/compiler/joins.js'
import type { Observation, Verdict } from '../../oracle-config.js'

type Row = { id: number; key: string | null; rev: number }
type DemandStep =
  | { kind: `upsert`; id: number; key: string | null }
  | { kind: `delete`; id: number }
  | { kind: `same-key-update`; id: number }
  | { kind: `retract-and-reinsert`; id: number; key: string }
  | { kind: `shared-key-batch`; id: number; key: string }

const keyArb = fc.constantFrom<string | null>(`a`, `b`, `c`, null)
const idArb = fc.integer({ min: 1, max: 4 })

const stepArb: fc.Arbitrary<DemandStep> = fc.oneof(
  fc.record({ kind: fc.constant(`upsert` as const), id: idArb, key: keyArb }),
  fc.record({ kind: fc.constant(`delete` as const), id: idArb }),
  fc.record({ kind: fc.constant(`same-key-update` as const), id: idArb }),
  fc.record({
    kind: fc.constant(`retract-and-reinsert` as const),
    id: idArb,
    key: fc.constantFrom(`a`, `b`, `c`),
  }),
  fc.record({
    kind: fc.constant(`shared-key-batch` as const),
    id: idArb,
    key: fc.constantFrom(`a`, `b`, `c`),
  }),
)

type History = [`left` | `right`, Array<DemandStep>]

async function runCompiledDemandHistory(
  joinType: `left` | `right`,
  steps: ReadonlyArray<DemandStep>,
  reach: (state: string) => void,
): Promise<void> {
  const source = (id: string) =>
    createCollection<Record<string, unknown>>({
      id,
      getKey: ({ id: key }) => Number(key),
      sync: { sync: () => {} },
    })
  const left = source(`oracle-demand-left`)
  const right = source(`oracle-demand-right`)
  const graph = new D2()
  const leftInput = graph.newInput<[number, Row]>()
  const rightInput = graph.newInput<[number, Row]>()
  const callbacks: Record<string, LazyCollectionCallbacks> = {}
  const lazySources = new Set<string>()
  const { pipeline } = compileQuery(
    {
      from: new CollectionRef(left, `left`),
      join: [
        {
          type: joinType,
          from: new CollectionRef(right, `right`),
          on: new Func(`eq`, [
            new PropRef([`left`, `key`]),
            new PropRef([`right`, `key`]),
          ]),
        },
      ],
    },
    { left: leftInput, right: rightInput },
    { [left.id]: left, [right.id]: right },
    {},
    callbacks,
    lazySources,
    {},
    () => {},
  )

  let lastObserved: Array<unknown> | undefined
  for (const state of Object.values(callbacks)) {
    state.setDemand = (_plan, keys) => {
      lastObserved = [...keys]
      // Hostile public caller mutates the Set it received.
      keys.clear()
    }
  }
  pipeline.pipe(output(() => {}))
  graph.finalize()

  const input = joinType === `right` ? rightInput : leftInput
  const model = new Map<number, Row>()
  let rev = 0

  try {
    for (const step of steps) {
      const batch: Array<[[number, Row], number]> = []
      const existing = model.get(step.id)

      if (step.kind === `upsert`) {
        if (existing) batch.push([[existing.id, existing], -1])
        const next: Row = { id: step.id, key: step.key, rev: ++rev }
        model.set(step.id, next)
        batch.push([[next.id, next], 1])
      } else if (step.kind === `delete`) {
        if (!existing) continue
        model.delete(step.id)
        batch.push([[existing.id, existing], -1])
      } else if (step.kind === `same-key-update`) {
        if (!existing) continue
        const next: Row = { id: existing.id, key: existing.key, rev: ++rev }
        model.set(existing.id, next)
        batch.push([[existing.id, existing], -1], [[next.id, next], 1])
        if (existing.key !== null) {
          reach(`same-key update after caller Set.clear()`)
        }
      } else if (step.kind === `retract-and-reinsert`) {
        // Multi-delta batch on one key: retract existing (if any), insert, retract, reinsert.
        if (existing) batch.push([[existing.id, existing], -1])
        const temp: Row = { id: step.id, key: step.key, rev: ++rev }
        const finalRow: Row = { id: step.id, key: step.key, rev: ++rev }
        model.set(step.id, finalRow)
        batch.push(
          [[temp.id, temp], 1],
          [[temp.id, temp], -1],
          [[finalRow.id, finalRow], 1],
        )
        reach(`multi-delta same-key transition`)
      } else {
        // Two distinct rows enter one previously absent key in the same D2
        // message. The first delta, not a later delta for the same key, owns
        // the pre-batch presence used to decide whether demand changed.
        const keyWasAbsent = ![...model.values()].some(
          (row) => row.key === step.key,
        )
        const otherId = (step.id % 4) + 1
        const existingOther = model.get(otherId)
        if (existing) batch.push([[existing.id, existing], -1])
        if (existingOther) batch.push([[existingOther.id, existingOther], -1])
        const first: Row = { id: step.id, key: step.key, rev: ++rev }
        const second: Row = { id: otherId, key: step.key, rev: ++rev }
        model.set(step.id, first)
        model.set(otherId, second)
        batch.push([[first.id, first], 1], [[second.id, second], 1])
        if (keyWasAbsent) reach(`two rows enter one absent key in one batch`)
      }

      if (batch.length === 0) continue
      lastObserved = undefined
      input.sendData(batch)
      graph.run()

      const expected = new Set<string>()
      for (const row of model.values()) {
        if (row.key !== null) expected.add(row.key)
      }
      oracleAssertion(`compiled-demand.keys`, () => {
        expect(lastObserved).toBeDefined()
        expect(new Set(lastObserved)).toEqual(expected)
      })
    }
  } finally {
    await left.cleanup()
    await right.cleanup()
  }
}

describe(`compiled lazy demand oracle`, () => {
  oracleProperty<
    History,
    Verdict,
    { joinType: `left` | `right`; steps: Array<DemandStep> }
  >({
    id: `lazy-demand.compiled-presence`,
    law: {
      statement: `Public compileQuery setDemand callbacks observe the exact active non-null join keys across single- and multi-delta batches even when the callback mutates its received Set.`,
      authority: `compileQuery public LazyCollectionCallbacks.setDemand contract in packages/db/src/query/compiler/joins.ts`,
      limits: `Single-column left/right equi-joins with up to 4 active rows and 3 join keys; does not model SubsetDemandController network scheduling.`,
    },
    owns: [`src/query/compiler/joins.ts`],
    // Cached key membership also owes a deterministic work law. Public Set
    // identity and iteration order remain outside the membership comparison.
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.tuple(
        fc.constantFrom<`left` | `right`>(`left`, `right`),
        fc.array(stepArb, { minLength: 1, maxLength: 24 }),
      ),
      runs: 60,
      fixedSeeds: [20261213],
      states: [
        `same-key update after caller Set.clear()`,
        `multi-delta same-key transition`,
        `two rows enter one absent key in one batch`,
      ],
      constructed: [
        {
          name: `same-key update and multi-delta transition with caller Set.clear()`,
          enters: [
            `same-key update after caller Set.clear()`,
            `multi-delta same-key transition`,
            `two rows enter one absent key in one batch`,
          ],
          build: ([joinType, steps]) => [
            joinType,
            [
              { kind: `upsert`, id: 1, key: `a` },
              { kind: `same-key-update`, id: 1 },
              { kind: `retract-and-reinsert`, id: 1, key: `a` },
              { kind: `upsert`, id: 1, key: `b` },
              { kind: `shared-key-batch`, id: 2, key: `a` },
              ...steps,
            ],
          ],
        },
      ],
    },
    resolve: ([joinType, steps]) => ({ joinType, steps }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`compiled lazy demand`, plan, observe, () =>
        runCompiledDemandHistory(plan.joinType, plan.steps, (state) =>
          observe(`reach`, state),
        ),
      ),
    check: forwardAssertionJudgment,
  })

  // --- Eager join delta proportionality & compound canonical key identity ---
  // Pure independent Map-join reference model: predicts exact joined rows and
  // deterministic snapshot-work bounds across preloaded-source vs post-subscribe
  // schedules, live-query vs Effect receivers, k-row batches, removal-only
  // deletes, reload cycles, and compound Date+tag joins.
  type EagerIssue = {
    id: number
    authorId: number
    createdAt: number
    title: string
  }
  type EagerUser = { id: number; name: string }
  type EagerStep =
    | { kind: `keyUpdate`; indices: Array<number>; authorOffset: number }
    | { kind: `nonKeyUpdate`; index: number }
    | { kind: `delete`; index: number }
    | { kind: `reload` }
  type CompoundAction =
    `none` | `shared-date-delete` | `sole-row-secondary-update`
  type EagerPlan = {
    rowCount: number
    schedule: `preloaded-source` | `post-subscribe`
    receiver: `live-query` | `effect`
    steps: Array<EagerStep>
    compoundAction: CompoundAction
    dateOffset: number
  }
  type EagerStepObservation = {
    stepIndex: number
    kind: EagerStep[`kind`]
    snapshotCalls: number
    snapshotRows: number
    rows: Array<{ id: number; title: string; authorName: string | null }>
  }
  type CompoundObservation = {
    action: CompoundAction
    snapshotCalls: number
    rows: Array<{ id: number; label: string | null }>
  }
  type EagerStepExpectation = {
    kind: EagerStep[`kind`]
    maxSnapshotCalls: number
    maxSnapshotRows: number
    rows: Array<{ id: number; title: string; authorName: string | null }>
  }
  type EagerModelResult = {
    steps: Array<EagerStepExpectation>
    compound: {
      action: CompoundAction
      maxSnapshotCalls: number
      rows: Array<{ id: number; label: string | null }>
    } | null
  }

  const eagerStepArb: fc.Arbitrary<EagerStep> = fc.oneof(
    fc.record({
      kind: fc.constant(`keyUpdate` as const),
      indices: fc.uniqueArray(fc.integer({ min: 0, max: 39 }), {
        minLength: 1,
        maxLength: 3,
      }),
      authorOffset: fc.integer({ min: 1, max: 20 }),
    }),
    fc.record({
      kind: fc.constant(`nonKeyUpdate` as const),
      index: fc.integer({ min: 0, max: 39 }),
    }),
    fc.record({
      kind: fc.constant(`delete` as const),
      index: fc.integer({ min: 0, max: 39 }),
    }),
    fc.record({ kind: fc.constant(`reload` as const) }),
  )

  const eagerPlanArb: fc.Arbitrary<EagerPlan> = fc.record({
    rowCount: fc.integer({ min: 30, max: 60 }),
    schedule: fc.constantFrom<`preloaded-source` | `post-subscribe`>(
      `preloaded-source`,
      `post-subscribe`,
    ),
    receiver: fc.constantFrom<`live-query` | `effect`>(`live-query`, `effect`),
    steps: fc.array(eagerStepArb, { minLength: 1, maxLength: 6 }),
    compoundAction: fc.constantFrom<CompoundAction>(
      `none`,
      `shared-date-delete`,
      `sole-row-secondary-update`,
    ),
    dateOffset: fc.integer({ min: 1, max: 50 }),
  })

  function modelEagerJoinDelta(plan: EagerPlan): EagerModelResult {
    const userCount = plan.rowCount + 30
    const users = new Map<number, EagerUser>()
    for (let i = 1; i <= userCount; i++) users.set(i, { id: i, name: `U${i}` })
    const issues = new Map<number, EagerIssue>()
    for (let i = 1; i <= plan.rowCount; i++) {
      issues.set(i, {
        id: i,
        authorId: i,
        createdAt: i,
        title: `I${i}`,
      })
    }
    const activeAuthorCounts = new Map<number, number>()
    for (const issue of issues.values()) {
      activeAuthorCounts.set(
        issue.authorId,
        (activeAuthorCounts.get(issue.authorId) ?? 0) + 1,
      )
    }

    const projectAll = () =>
      [...issues.values()]
        .sort((a, b) => b.createdAt - a.createdAt || a.id - b.id)
        .map((issue) => ({
          id: issue.id,
          title: issue.title,
          authorName: users.get(issue.authorId)?.name ?? null,
        }))

    let tick = 0
    const expectedSteps: Array<EagerStepExpectation> = []
    for (const step of plan.steps) {
      if (step.kind === `keyUpdate`) {
        const addedKeys = new Set<number>()
        const nextCounts = new Map(activeAuthorCounts)
        for (const rawIdx of step.indices) {
          const id = (rawIdx % plan.rowCount) + 1
          const current = issues.get(id)
          if (!current) continue
          const nextAuthorId =
            ((current.authorId + step.authorOffset - 1) % userCount) + 1
          const next: EagerIssue = {
            ...current,
            authorId: nextAuthorId,
            title: `I${id}-k${++tick}`,
          }
          issues.set(id, next)
          nextCounts.set(
            current.authorId,
            (nextCounts.get(current.authorId) ?? 1) - 1,
          )
          nextCounts.set(nextAuthorId, (nextCounts.get(nextAuthorId) ?? 0) + 1)
          if ((activeAuthorCounts.get(nextAuthorId) ?? 0) === 0) {
            addedKeys.add(nextAuthorId)
          }
        }
        activeAuthorCounts.clear()
        for (const [k, c] of nextCounts) if (c > 0) activeAuthorCounts.set(k, c)
        expectedSteps.push({
          kind: step.kind,
          maxSnapshotCalls: addedKeys.size > 0 ? 1 : 0,
          maxSnapshotRows: addedKeys.size,
          rows: projectAll(),
        })
      } else if (step.kind === `nonKeyUpdate`) {
        const id = (step.index % plan.rowCount) + 1
        const current = issues.get(id)
        if (current) {
          issues.set(id, { ...current, title: `I${id}-n${++tick}` })
        }
        expectedSteps.push({
          kind: step.kind,
          maxSnapshotCalls: 0,
          maxSnapshotRows: 0,
          rows: projectAll(),
        })
      } else if (step.kind === `delete`) {
        const id = (step.index % plan.rowCount) + 1
        const current = issues.get(id)
        if (current) {
          issues.delete(id)
          const nextCount = (activeAuthorCounts.get(current.authorId) ?? 1) - 1
          if (nextCount <= 0) activeAuthorCounts.delete(current.authorId)
          else activeAuthorCounts.set(current.authorId, nextCount)
        }
        expectedSteps.push({
          kind: step.kind,
          maxSnapshotCalls: 0,
          maxSnapshotRows: 0,
          rows: projectAll(),
        })
      } else {
        expectedSteps.push({
          kind: step.kind,
          maxSnapshotCalls: Number.POSITIVE_INFINITY,
          maxSnapshotRows: Number.POSITIVE_INFINITY,
          rows: projectAll(),
        })
      }
    }

    if (plan.compoundAction === `none`) {
      return { steps: expectedSteps, compound: null }
    }

    // Independent Map-join model for the compound Date+tag join scenario.
    const ts = 1_700_000_000_000 + plan.dateOffset * 1000
    const slotModel = new Map<string, string>([
      [`${ts}:a`, `S1-${plan.dateOffset}`],
      [`${ts}:b`, `S2-${plan.dateOffset}`],
    ])
    const eventModel = new Map<number, { ts: number; tag: string }>()
    if (plan.compoundAction === `shared-date-delete`) {
      eventModel.set(1, { ts, tag: `a` })
      eventModel.set(2, { ts, tag: `b` })
      eventModel.delete(1)
      eventModel.set(3, { ts, tag: `a` })
    } else {
      // Sole active row updates its secondary join column from 'a' to 'b'
      // while keeping an equal Date(ts) canonical first key.
      eventModel.set(1, { ts, tag: `a` })
      eventModel.set(1, { ts, tag: `b` })
    }
    const compoundRows = [...eventModel.entries()]
      .sort(([a], [b]) => a - b)
      .map(([id, ev]) => ({
        id,
        label: slotModel.get(`${ev.ts}:${ev.tag}`) ?? null,
      }))
    return {
      steps: expectedSteps,
      compound: {
        action: plan.compoundAction,
        maxSnapshotCalls: 0,
        rows: compoundRows,
      },
    }
  }

  function makeEagerCollection<T extends object>(
    id: string,
    getKey: (row: T) => number,
  ) {
    let begin!: () => void
    let write!: (msg: {
      type: `insert` | `update` | `delete`
      value: T
    }) => void
    let commit!: () => void
    let markReady!: () => void
    const utils = {
      begin: () => begin(),
      write: (msg: { type: `insert` | `update` | `delete`; value: T }) =>
        write(msg),
      commit: () => commit(),
      markReady: () => markReady(),
    }
    return createCollection<T, number, typeof utils>({
      id,
      getKey,
      utils,
      startSync: true,
      autoIndex: `off`,
      defaultIndexType: BTreeIndex,
      sync: {
        rowUpdateMode: `full`,
        sync: (methods) => {
          begin = methods.begin
          write = methods.write
          commit = methods.commit
          markReady = methods.markReady
          return () => {}
        },
      },
    })
  }

  async function flushMicrotasks(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
  }

  async function driveEagerJoinDelta(
    plan: EagerPlan,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const issues = makeEagerCollection<EagerIssue>(
      `lazy-delta-issues-${plan.rowCount}`,
      (r) => r.id,
    )
    const users = makeEagerCollection<EagerUser>(
      `lazy-delta-users-${plan.rowCount}`,
      (r) => r.id,
    )
    issues.createIndex((r) => r.createdAt)
    users.createIndex((r) => r.id)

    const userCount = plan.rowCount + 30
    const initialUsers: Array<EagerUser> = Array.from(
      { length: userCount },
      (_, i) => ({ id: i + 1, name: `U${i + 1}` }),
    )
    const liveIssues = new Map<number, EagerIssue>()
    for (let i = 1; i <= plan.rowCount; i++) {
      liveIssues.set(i, {
        id: i,
        authorId: i,
        createdAt: i,
        title: `I${i}`,
      })
    }

    const hydrateSources = () => {
      users.utils.begin()
      for (const row of initialUsers)
        users.utils.write({ type: `insert`, value: row })
      users.utils.commit()
      users.utils.markReady()

      issues.utils.begin()
      for (const row of liveIssues.values())
        issues.utils.write({ type: `insert`, value: row })
      issues.utils.commit()
      issues.utils.markReady()
    }

    if (plan.schedule === `preloaded-source`) hydrateSources()

    const effectRows = new Map<
      number,
      { id: number; title: string; authorName: string | null }
    >()
    const liveQuery =
      plan.receiver === `live-query`
        ? createLiveQueryCollection((q) =>
            q
              .from({ issue: issues })
              .leftJoin({ author: users }, ({ issue, author }) =>
                eq(issue.authorId, author.id),
              )
              .orderBy(({ issue }) => issue.createdAt, `desc`)
              .select(({ issue, author }) => ({
                id: issue.id,
                title: issue.title,
                authorName: author.name,
              })),
          )
        : undefined
    const effect =
      plan.receiver === `effect`
        ? createEffect({
            query: (q) =>
              q
                .from({ issue: issues })
                .leftJoin({ author: users }, ({ issue, author }) =>
                  eq(issue.authorId, author.id),
                )
                .orderBy(({ issue }) => issue.createdAt, `desc`)
                .select(({ issue, author }) => ({
                  id: issue.id,
                  title: issue.title,
                  authorName: author.name,
                })),
            onBatch: (events) => {
              for (const event of events) {
                const value = event.value as {
                  id: number
                  title: string
                  authorName?: string
                }
                if (event.type === `exit`) {
                  effectRows.delete(value.id)
                } else {
                  effectRows.set(value.id, {
                    id: value.id,
                    title: value.title,
                    authorName: value.authorName ?? null,
                  })
                }
              }
            },
          })
        : undefined

    const preloadPromise = liveQuery?.preload()
    if (plan.schedule === `post-subscribe`) hydrateSources()
    if (preloadPromise) await preloadPromise
    await flushMicrotasks()

    let snapshotCalls = 0
    let snapshotRows = 0
    const origSnapshot = users.currentStateAsChanges.bind(users)
    users.currentStateAsChanges = (opts) => {
      snapshotCalls++
      const res = origSnapshot(opts)
      snapshotRows += res?.length ?? 0
      return res
    }

    const readReceiverRows = () =>
      liveQuery
        ? liveQuery.toArray.map((r) => ({
            id: r.id,
            title: r.title,
            authorName: r.authorName ?? null,
          }))
        : [...effectRows.values()].sort((a, b) => {
            const ca = liveIssues.get(a.id)?.createdAt ?? 0
            const cb = liveIssues.get(b.id)?.createdAt ?? 0
            return cb - ca || a.id - b.id
          })

    try {
      if (plan.receiver === `effect`) observe(`reach`, `effect receiver`)
      let tick = 0
      for (let stepIndex = 0; stepIndex < plan.steps.length; stepIndex++) {
        const step = plan.steps[stepIndex]!
        snapshotCalls = 0
        snapshotRows = 0

        if (step.kind === `keyUpdate`) {
          const batch: Array<EagerIssue> = []
          for (const rawIdx of step.indices) {
            const id = (rawIdx % plan.rowCount) + 1
            const current = liveIssues.get(id)
            if (!current) continue
            const nextAuthorId =
              ((current.authorId + step.authorOffset - 1) % userCount) + 1
            const next: EagerIssue = {
              ...current,
              authorId: nextAuthorId,
              title: `I${id}-k${++tick}`,
            }
            liveIssues.set(id, next)
            batch.push(next)
          }
          if (batch.length > 0) {
            issues.utils.begin()
            for (const row of batch)
              issues.utils.write({ type: `update`, value: row })
            issues.utils.commit()
            await flushMicrotasks()
          }
          if (plan.schedule === `preloaded-source` && batch.length > 0) {
            observe(`reach`, `preloaded-source keyUpdate`)
          }
          if (batch.length > 1) {
            observe(`reach`, `batch keyUpdate k>1`)
          }
        } else if (step.kind === `nonKeyUpdate`) {
          const id = (step.index % plan.rowCount) + 1
          const current = liveIssues.get(id)
          if (current) {
            const next: EagerIssue = { ...current, title: `I${id}-n${++tick}` }
            liveIssues.set(id, next)
            issues.utils.begin()
            issues.utils.write({ type: `update`, value: next })
            issues.utils.commit()
            await flushMicrotasks()
            observe(`reach`, `nonKeyUpdate`)
          }
        } else if (step.kind === `delete`) {
          const id = (step.index % plan.rowCount) + 1
          const current = liveIssues.get(id)
          if (current) {
            liveIssues.delete(id)
            issues.utils.begin()
            issues.utils.write({ type: `delete`, value: current })
            issues.utils.commit()
            await flushMicrotasks()
            observe(`reach`, `removal-only delete`)
          }
        } else {
          if (liveQuery) {
            await liveQuery.reload()
            await flushMicrotasks()
            observe(`reach`, `live-query reload`)
          }
        }

        observe(`step`, {
          stepIndex,
          kind: step.kind,
          snapshotCalls,
          snapshotRows,
          rows: readReceiverRows(),
        } satisfies EagerStepObservation)
      }

      if (plan.compoundAction !== `none`) {
        type CompoundEvent = { id: number; day: Date; tag: string }
        type CompoundSlot = {
          id: number
          day: Date
          tag: string
          label: string
        }
        const events = makeEagerCollection<CompoundEvent>(
          `lazy-delta-events-${plan.dateOffset}`,
          (r) => r.id,
        )
        const slots = makeEagerCollection<CompoundSlot>(
          `lazy-delta-slots-${plan.dateOffset}`,
          (r) => r.id,
        )
        slots.createIndex((r) => r.day)

        const ts = 1_700_000_000_000 + plan.dateOffset * 1000
        slots.utils.begin()
        slots.utils.write({
          type: `insert`,
          value: {
            id: 10,
            day: new Date(ts),
            tag: `a`,
            label: `S1-${plan.dateOffset}`,
          },
        })
        slots.utils.write({
          type: `insert`,
          value: {
            id: 20,
            day: new Date(ts),
            tag: `b`,
            label: `S2-${plan.dateOffset}`,
          },
        })
        slots.utils.commit()
        slots.utils.markReady()

        events.utils.begin()
        events.utils.write({
          type: `insert`,
          value: { id: 1, day: new Date(ts), tag: `a` },
        })
        if (plan.compoundAction === `shared-date-delete`) {
          events.utils.write({
            type: `insert`,
            value: { id: 2, day: new Date(ts), tag: `b` },
          })
        }
        events.utils.commit()
        events.utils.markReady()

        const compoundQuery = createLiveQueryCollection((q) =>
          q
            .from({ ev: events })
            .leftJoin({ sl: slots }, ({ ev, sl }) =>
              and(eq(ev.day, sl.day), eq(ev.tag, sl.tag)),
            )
            .select(({ ev, sl }) => ({ id: ev.id, label: sl.label })),
        )
        try {
          await compoundQuery.preload()
          await flushMicrotasks()

          let slotSnaps = 0
          const origSlotSnap = slots.currentStateAsChanges.bind(slots)
          slots.currentStateAsChanges = (opts) => {
            slotSnaps++
            return origSlotSnap(opts)
          }

          if (plan.compoundAction === `shared-date-delete`) {
            events.utils.begin()
            events.utils.write({
              type: `delete`,
              value: { id: 1, day: new Date(ts), tag: `a` },
            })
            events.utils.commit()
            await flushMicrotasks()

            events.utils.begin()
            events.utils.write({
              type: `insert`,
              value: { id: 3, day: new Date(ts), tag: `a` },
            })
            events.utils.commit()
            await flushMicrotasks()
            observe(`reach`, `compound shared-date delete`)
          } else {
            events.utils.begin()
            events.utils.write({
              type: `update`,
              value: { id: 1, day: new Date(ts), tag: `b` },
            })
            events.utils.commit()
            await flushMicrotasks()
            observe(`reach`, `compound sole-row secondary update`)
          }

          observe(`compound`, {
            action: plan.compoundAction,
            snapshotCalls: slotSnaps,
            rows: [...compoundQuery.toArray]
              .sort((a, b) => a.id - b.id)
              .map((r) => ({ id: r.id, label: r.label ?? null })),
          } satisfies CompoundObservation)
        } finally {
          await Promise.all([
            compoundQuery.cleanup(),
            events.cleanup(),
            slots.cleanup(),
          ])
        }
      }
    } finally {
      await Promise.all([
        liveQuery?.cleanup(),
        effect?.dispose(),
        issues.cleanup(),
        users.cleanup(),
      ])
    }
  }

  function checkEagerJoinDelta(
    _plan: EagerPlan,
    trace: ReadonlyArray<Observation>,
    expected: EagerModelResult,
  ): Verdict {
    const stepObs = trace
      .filter((entry) => entry.checkpoint === `step`)
      .map((entry) => entry.value as EagerStepObservation)
    const countMismatch = differs(
      `steps`,
      `eager join step count`,
      stepObs.length,
      expected.steps.length,
    )
    if (countMismatch) return countMismatch

    for (let i = 0; i < expected.steps.length; i++) {
      const actual = stepObs[i]!
      const exp = expected.steps[i]!
      const rowDiff = differs(
        `step[${i}].rows`,
        `eager join output`,
        actual.rows,
        exp.rows,
      )
      if (rowDiff) return rowDiff
      if (actual.snapshotCalls > exp.maxSnapshotCalls) {
        return violation(
          `step[${i}].snapshotCalls`,
          `expected at most ${exp.maxSnapshotCalls} joined snapshot call(s) on ${exp.kind}, observed ${actual.snapshotCalls}`,
          `eager join delta work`,
        )
      }
      if (actual.snapshotRows > exp.maxSnapshotRows) {
        return violation(
          `step[${i}].snapshotRows`,
          `expected at most ${exp.maxSnapshotRows} joined snapshot row(s) on ${exp.kind}, observed ${actual.snapshotRows}`,
          `eager join delta work`,
        )
      }
    }

    if (expected.compound) {
      const compoundEntry = trace.find(
        (entry) => entry.checkpoint === `compound`,
      )
      if (!compoundEntry) {
        return violation(
          `compound`,
          `missing compound join observation`,
          `compound canonical demand`,
        )
      }
      const actual = compoundEntry.value as CompoundObservation
      const rowDiff = differs(
        `compound.rows`,
        `compound join output`,
        actual.rows,
        expected.compound.rows,
      )
      if (rowDiff) return rowDiff
      if (actual.snapshotCalls > expected.compound.maxSnapshotCalls) {
        return violation(
          `compound.snapshotCalls`,
          `expected at most ${expected.compound.maxSnapshotCalls} snapshot call(s) on ${expected.compound.action}, observed ${actual.snapshotCalls}`,
          `compound canonical demand`,
        )
      }
    }
    return pass
  }

  oracleProperty<EagerPlan, EagerModelResult, EagerPlan>({
    id: `lazy-demand.eager-delta-work`,
    law: {
      statement: `For every eager left join (live-query or Effect, preloaded or post-subscribe), mutating k rows' join keys requests only the newly demanded keys, non-key updates and removal-only deletes trigger zero joined snapshot reads, and compound joins with value-equal distinct Date keys coalesce same-batch secondary updates and retain demand while any equal key remains active.`,
      authority: `packages/db/src/query/live/ARCHITECTURE.md Law 12 (Work) and Identity (equality tokens), approved by maintainer (2026-12-14).`,
      limits: `Eager collections of 30..60 rows with BTreeIndex on the joined key, single-column 1:1 author join with limit(10), and a compound Date+tag left join; does not cover on-demand network scheduling.`,
    },
    owns: [
      `src/query/compiler/joins.ts`,
      `src/query/live/subset-demand-controller.ts`,
      `src/query/effect.ts`,
      `src/query/live/collection-config-builder.ts`,
      `src/query/live/collection-subscriber.ts`,
    ],
    histories: {
      arbitrary: eagerPlanArb,
      runs: 30,
      fixedSeeds: [20261214],
      states: [
        `preloaded-source keyUpdate`,
        `batch keyUpdate k>1`,
        `nonKeyUpdate`,
        `removal-only delete`,
        `live-query reload`,
        `effect receiver`,
        `compound shared-date delete`,
        `compound sole-row secondary update`,
      ],
      constructed: [
        {
          name: `preloaded live-query batch keyUpdate, nonKeyUpdate, delete, reload, and shared-date delete`,
          enters: [
            `preloaded-source keyUpdate`,
            `batch keyUpdate k>1`,
            `nonKeyUpdate`,
            `removal-only delete`,
            `live-query reload`,
            `compound shared-date delete`,
          ],
          build: (base): EagerPlan => ({
            ...base,
            schedule: `preloaded-source`,
            receiver: `live-query`,
            compoundAction: `shared-date-delete`,
            steps: [
              { kind: `keyUpdate`, indices: [0, 1], authorOffset: 15 },
              { kind: `nonKeyUpdate`, index: 0 },
              { kind: `delete`, index: 2 },
              { kind: `reload` },
              ...base.steps.slice(0, 2),
            ],
          }),
        },
        {
          name: `effect receiver with sole-row compound secondary key update`,
          enters: [`effect receiver`, `compound sole-row secondary update`],
          build: (base): EagerPlan => ({
            ...base,
            schedule: `preloaded-source`,
            receiver: `effect`,
            compoundAction: `sole-row-secondary-update`,
            steps: [
              { kind: `keyUpdate`, indices: [0], authorOffset: 15 },
              { kind: `nonKeyUpdate`, index: 0 },
            ],
          }),
        },
      ],
    },
    resolve: (plan) => plan,
    model: modelEagerJoinDelta,
    driver: driveEagerJoinDelta,
    check: checkEagerJoinDelta,
    calibrations: [
      {
        name: `rejects corrupted joined output row`,
        history: {
          constructed: `preloaded live-query batch keyUpdate, nonKeyUpdate, delete, reload, and shared-date delete`,
        },
        law: `eager join output`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `step` &&
            (entry.value as EagerStepObservation).stepIndex === 0
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as EagerStepObservation),
                    rows: (entry.value as EagerStepObservation).rows.slice(1),
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects full-table joined snapshot read on keyUpdate`,
        history: {
          constructed: `preloaded live-query batch keyUpdate, nonKeyUpdate, delete, reload, and shared-date delete`,
        },
        law: `eager join delta work`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `step` &&
            (entry.value as EagerStepObservation).stepIndex === 0
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as EagerStepObservation),
                    snapshotRows: 30,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects redundant snapshot call on sole-row compound secondary update`,
        history: {
          constructed: `effect receiver with sole-row compound secondary key update`,
        },
        law: `compound canonical demand`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `compound`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CompoundObservation),
                    snapshotCalls: 1,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty<
    { dateOffset: number },
    { initialContainsBoth: boolean; afterDeleteIsLiveInstance: boolean }
  >({
    id: `lazy-demand.compound-live-instance`,
    law: {
      statement: `Public compileQuery setDemand callbacks receive live Date key instances rather than a retired row's Date instance after one of two equal-timestamp rows is deleted in a compound join.`,
      authority: `compileQuery public LazyCollectionCallbacks.setDemand contract in packages/db/src/query/compiler/joins.ts.`,
      limits: `Compound left join with two distinct Date instances sharing the same timestamp and distinct secondary keys.`,
    },
    owns: [`src/query/compiler/joins.ts`],
    histories: {
      arbitrary: fc.record({
        dateOffset: fc.integer({ min: 1, max: 100 }),
      }),
      runs: 20,
      fixedSeeds: [20261214],
      states: [`shared-date-retire-first`],
      constructed: [
        {
          name: `deleting first equal-timestamp row keeps second live Date instance in setDemand`,
          enters: [`shared-date-retire-first`],
          build: (base) => ({ ...base, dateOffset: 1 }),
        },
      ],
    },
    model: () => ({
      initialContainsBoth: true,
      afterDeleteIsLiveInstance: true,
    }),
    driver: async (history, observe) => {
      observe(`reach`, `shared-date-retire-first`)
      type Ev = { id: number; day: Date; tag: string }
      type Sl = { id: number; day: Date; tag: string }
      const left = createCollection<Ev>({
        id: `live-inst-l-${history.dateOffset}`,
        getKey: (r) => r.id,
        sync: { sync: () => {} },
      })
      const right = createCollection<Sl>({
        id: `live-inst-r-${history.dateOffset}`,
        getKey: (r) => r.id,
        sync: { sync: () => {} },
      })
      try {
        const ts = 1_700_000_000_000 + history.dateOffset * 1000
        const dateA = new Date(ts)
        const dateB = new Date(ts)
        const graph = new D2()
        const leftInput = graph.newInput<[number, Ev]>()
        const rightInput = graph.newInput<[number, Sl]>()
        const observedSets: Array<Set<unknown>> = []
        const callbacks: Record<string, LazyCollectionCallbacks> = {}
        const lazySources = new Set<string>()
        const { pipeline } = compileQuery(
          {
            from: new CollectionRef(left, `ev`),
            join: [
              {
                type: `left`,
                from: new CollectionRef(right, `sl`),
                on: new Func(`and`, [
                  new Func(`eq`, [
                    new PropRef([`ev`, `day`]),
                    new PropRef([`sl`, `day`]),
                  ]),
                  new Func(`eq`, [
                    new PropRef([`ev`, `tag`]),
                    new PropRef([`sl`, `tag`]),
                  ]),
                ]),
              },
            ],
          },
          { ev: leftInput, sl: rightInput },
          { [left.id]: left, [right.id]: right },
          {},
          callbacks,
          lazySources,
          {},
          () => {},
        )
        for (const state of Object.values(callbacks)) {
          state.setDemand = (_plan, keys) => {
            observedSets.push(new Set(keys))
          }
        }
        pipeline.pipe(output(() => {}))
        graph.finalize()

        const rowA: Ev = { id: 1, day: dateA, tag: `a` }
        const rowB: Ev = { id: 2, day: dateB, tag: `b` }
        leftInput.sendData(
          new MultiSet([
            [[1, rowA], 1],
            [[2, rowB], 1],
          ]),
        )
        graph.run()
        const initialSet = observedSets[observedSets.length - 1]!

        leftInput.sendData(new MultiSet([[[1, rowA], -1]]))
        graph.run()
        const afterSet = observedSets[observedSets.length - 1]!

        observe(`result`, {
          initialContainsBoth: initialSet.has(dateA) && initialSet.has(dateB),
          afterDeleteIsLiveInstance:
            afterSet.size === 1 && afterSet.has(dateB) && !afterSet.has(dateA),
        })
      } finally {
        await left.cleanup()
        await right.cleanup()
      }
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry) {
        return violation(
          `result`,
          `missing result`,
          `live key instance identity`,
        )
      }
      const actual = entry.value as {
        initialContainsBoth: boolean
        afterDeleteIsLiveInstance: boolean
      }
      if (
        actual.initialContainsBoth !== expected.initialContainsBoth ||
        actual.afterDeleteIsLiveInstance !== expected.afterDeleteIsLiveInstance
      ) {
        return violation(
          `result.instances`,
          `expected ${JSON.stringify(expected)}, observed ${JSON.stringify(actual)}`,
          `live key instance identity`,
        )
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects retaining retired Date instance after deletion`,
        history: {
          constructed: `deleting first equal-timestamp row keeps second live Date instance in setDemand`,
        },
        law: `live key instance identity`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    initialContainsBoth: true,
                    afterDeleteIsLiveInstance: false,
                  },
                }
              : entry,
          ),
      },
    ],
  })
})
