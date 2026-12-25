/**
 * # Compiled lazy-join demand presence and caller isolation
 *
 * This oracle owns the demand that a compiled left or right join reports for
 * its lazy side, and its rows when no handler is given, checked after each D2
 * graph step on the `setDemand` snapshot and the accumulated output rows. It
 * owns `src/query/compiler/joins.ts`.
 *
 * ```ts
 * compileQuery({ from, join: [{ type: 'left', from: lazy, on: eq(left.key, right.key) }] }, inputs, ..., callbacks)
 *   // → after each graph step, callbacks[sourceId].setDemand(keys) gets exactly the active side's non-null join keys
 *   // → a keys.clear() inside setDemand leaves later notifications unchanged
 *   // → without setDemand, over an empty lazy side: every active row with its values and multiplicity, and no opposite alias
 * ```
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
 * 3. `setDemand` is optional. Without it, an outer join over an empty lazy
 *    side still publishes every active row, with its values and multiplicity.
 *    The opposite alias is absent, as the live-query guide specifies.
 *
 * ## Independent model
 *
 * The model is a plain `Map<number, Row>` of active row IDs to their current
 * values. Each generated step applies a batch of row upserts,
 * retractions, or same-key updates to both the model and the compiled D2 graph,
 * then compares the observed `setDemand` snapshot against the model's active
 * non-null keys.
 * The handler-free receiver instead accumulates weighted output rows and
 * compares them with the complete input Map after every batch. It freezes
 * expected values before graph execution and makes no output-order promise.
 */
import { D2, output } from '@tanstack/db-ivm'
import { describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../../src/collection/index.js'
import { CollectionSubscription } from '../../../src/collection/subscription.js'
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
  rejectAt,
  rethrowOracleFailure,
} from '../../oracle-assertion-adapter.js'
import { withOracleCleanup } from '../../oracle-cleanup.js'
import type { LazyCollectionCallbacks } from '../../../src/query/compiler/joins.js'
import type { Observation, Verdict } from '../../oracle-config.js'

type Row = { id: number; key: string | null; rev: number }
type DateRow = { id: number; key: Date; rev: number }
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

type History = {
  joinType: `left` | `right`
  steps: Array<DemandStep>
  prepared: boolean
}
type Plan = { joinType: `left` | `right`; steps: Array<DemandStep> }
type DriverOptions = {
  handler?: `mutating` | `absent`
  recordDemand?: (keys: Array<unknown>) => Array<unknown>
  recordRows?: (rows: Array<[string, number]>) => Array<[string, number]>
}

const historyArb = fc.record({
  joinType: fc.constantFrom<`left` | `right`>(`left`, `right`),
  steps: fc.array(stepArb, { minLength: 1, maxLength: 24 }),
  prepared: fc.boolean(),
})

// Both maximum-length tails must reconstruct inside the arbitrary. Preparation
// is a separate input axis, so it never trims the last generated action.
const boundaryHistories = [false, true].map((prepared) => ({
  name: `${prepared ? `prepared` : `unprepared`} maximum-length tail`,
  history: {
    joinType: prepared ? (`right` as const) : (`left` as const),
    prepared,
    steps: Array.from({ length: 24 }, (_, index): DemandStep => ({
      kind: `upsert`,
      id: (index % 4) + 1,
      key: index % 3 === 0 ? null : `a`,
    })),
  },
}))

// Preparation adds the distinguishing transitions without consuming or
// truncating the bounded generated tail. Unprepared histories retain small
// and deletion-only inputs; both forms reconstruct through the same arbitrary.
const resolveHistory = ({ joinType, steps, prepared }: History): Plan => ({
  joinType,
  steps: prepared
    ? [
        { kind: `upsert`, id: 1, key: `a` },
        { kind: `same-key-update`, id: 1 },
        { kind: `retract-and-reinsert`, id: 1, key: `a` },
        { kind: `upsert`, id: 1, key: `b` },
        { kind: `shared-key-batch`, id: 2, key: `a` },
        ...steps,
      ]
    : steps,
})

async function runCompiledDemandHistory(
  joinType: `left` | `right`,
  steps: ReadonlyArray<DemandStep>,
  reach: (state: string) => void,
  options: DriverOptions = {},
): Promise<void> {
  const source = (id: string) =>
    createCollection<Record<string, unknown>>({
      id,
      getKey: ({ id: key }) => Number(key),
      sync: { sync: () => {} },
    })
  const left = source(`oracle-demand-left`)
  const right = source(`oracle-demand-right`)
  return withOracleCleanup(() => {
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
    const withoutHandler = options.handler === `absent`
    for (const state of Object.values(callbacks)) {
      if (withoutHandler) continue
      state.setDemand = (_plan, keys) => {
        lastObserved = options.recordDemand?.([...keys]) ?? [...keys]
        // Hostile public caller mutates the Set it received.
        keys.clear()
      }
    }
    // The other input receives no rows. Preserve every emitted row and weight,
    // including negative or duplicate multiplicities a broken join could leave.
    const activeAlias = joinType === `left` ? `left` : `right`
    const missingAlias = joinType === `left` ? `right` : `left`
    const rows = new Map<string, number>()
    pipeline.pipe(
      output((data) => {
        for (const [[, [row]], weight] of data.getInner()) {
          const value = JSON.stringify({
            active: row[activeAlias],
            missing: row[missingAlias],
          })
          const nextWeight = (rows.get(value) ?? 0) + weight
          if (nextWeight === 0) rows.delete(value)
          else rows.set(value, nextWeight)
        }
      }),
    )
    graph.finalize()

    const input = joinType === `right` ? rightInput : leftInput
    const model = new Map<number, Row>()
    let rev = 0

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
        if (!withoutHandler && existing.key !== null) {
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
        if (existing?.key === step.key) reach(`multi-delta same-key transition`)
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
      const expectedRows: Array<[string, number]> = [...model.values()].map(
        (row) => [JSON.stringify({ active: row }), 1],
      )
      lastObserved = undefined
      try {
        input.sendData(batch)
        graph.run()
      } catch (error) {
        rethrowOracleFailure(error)
        rejectAt(
          `compiled-demand.execution`,
          error instanceof Error
            ? error
            : new Error(`A legal compiled batch threw`, { cause: error }),
        )
      }

      if (withoutHandler) {
        if (
          model.size > 0 &&
          Object.values(callbacks).some(
            (state) =>
              (state.plans?.length ?? 0) > 0 && state.setDemand === undefined,
          )
        )
          reach(`${joinType} outer join without demand handler`)
        oracleAssertion(`compiled-demand.rows`, () => {
          const actualRows = [...rows]
          expect(
            new Map(options.recordRows?.(actualRows) ?? actualRows),
          ).toEqual(new Map(expectedRows))
        })
        continue
      }

      const expected = new Set<string>()
      for (const row of model.values()) {
        if (row.key !== null) expected.add(row.key)
      }
      oracleAssertion(`compiled-demand.keys`, () => {
        expect(lastObserved).toBeDefined()
        expect(new Set(lastObserved)).toEqual(expected)
      })
    }
  }, [() => left.cleanup(), () => right.cleanup()])
}

describe(`compiled lazy demand oracle`, () => {
  oracleProperty<History, Verdict, Plan>({
    id: `lazy-demand.compiled-presence`,
    law: {
      statement: `Public compileQuery setDemand callbacks observe the exact active non-null join keys across single- and multi-delta batches even when the callback mutates its received Set.`,
      authority: `packages/db/src/query/live/ARCHITECTURE.md "Demand plane" (the current demanded parameter set of active buckets) and "Identity" (a tuple with a nullish component contributes no keyed lazy demand).`,
      limits: `Single-column left/right equi-joins with up to 4 active rows and string keys a/b/c or null. No undefined, numeric, Date or other key classes, or SubsetDemandController network scheduling.`,
    },
    owns: [`src/query/compiler/joins.ts`],
    // Cached key membership also owes a deterministic work law. Public Set
    // identity and iteration order remain outside the membership comparison.
    work: { ratio: 1 },
    histories: {
      arbitrary: historyArb,
      runs: 60,
      fixedSeeds: [20261213],
      fixed: boundaryHistories,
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
          build: (generated): History => ({ ...generated, prepared: true }),
        },
      ],
    },
    resolve: resolveHistory,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`compiled lazy demand`, plan, observe, () =>
        runCompiledDemandHistory(plan.joinType, plan.steps, (state) =>
          observe(`reach`, state),
        ),
      ),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `a callback loses an active demand key`,
        history: {
          constructed: `same-key update and multi-delta transition with caller Set.clear()`,
        },
        law: `compiled lazy demand`,
        driver: (plan, observe) =>
          recordAssertionJudgment(`compiled lazy demand`, plan, observe, () =>
            runCompiledDemandHistory(plan.joinType, plan.steps, () => {}, {
              recordDemand: () => [],
            }),
          ),
      },
    ],
  })

  // Date join keys are compared by value, but each row holds its own instance.
  // An update that replaces the instance with an equal timestamp is a real
  // change (`-old,+new` in one message), so demand must follow the live key
  // by value after the last row with that timestamp leaves.
  type DateDemandStep =
    | { kind: `put`; id: number; day: number }
    | { kind: `retime`; id: number }
    | { kind: `delete`; id: number }
  type DateHistory = {
    joinType: `left` | `right`
    steps: Array<DateDemandStep>
  }
  const dateEpoch = 1_700_000_000_000
  const dateStepArb: fc.Arbitrary<DateDemandStep> = fc.oneof(
    fc.record({
      kind: fc.constant(`put` as const),
      id: fc.integer({ min: 1, max: 3 }),
      day: fc.integer({ min: 0, max: 2 }),
    }),
    fc.record({
      kind: fc.constant(`retime` as const),
      id: fc.integer({ min: 1, max: 3 }),
    }),
    fc.record({
      kind: fc.constant(`delete` as const),
      id: fc.integer({ min: 1, max: 3 }),
    }),
  )
  // The reviewed release history: a key is retimed to a new instance, then its
  // last row is deleted, and no demand may remain.
  const retimedThenRetired: Array<DateDemandStep> = [
    { kind: `put`, id: 1, day: 0 },
    { kind: `retime`, id: 1 },
    { kind: `delete`, id: 1 },
  ]

  async function runDateDemandHistory(
    history: DateHistory,
    observe: (checkpoint: string, value: unknown) => void,
    options: { extraDemandKey?: boolean } = {},
  ): Promise<void> {
    const source = (id: string) =>
      createCollection<Record<string, unknown>>({
        id,
        getKey: ({ id: key }) => Number(key),
        sync: { sync: () => {} },
      })
    const left = source(`oracle-date-demand-left`)
    const right = source(`oracle-date-demand-right`)
    return withOracleCleanup(() => {
      const graph = new D2()
      const leftInput = graph.newInput<[number, DateRow]>()
      const rightInput = graph.newInput<[number, DateRow]>()
      const callbacks: Record<string, LazyCollectionCallbacks> = {}
      const lazySources = new Set<string>()
      const { pipeline } = compileQuery(
        {
          from: new CollectionRef(left, `left`),
          join: [
            {
              type: history.joinType,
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
      let lastObserved: Array<Date> | undefined
      for (const state of Object.values(callbacks)) {
        state.setDemand = (_plan, keys) => {
          lastObserved = [...keys] as Array<Date>
          if (options.extraDemandKey)
            lastObserved.push(new Date(dateEpoch + 99_000))
        }
      }
      pipeline.pipe(output(() => {}))
      graph.finalize()

      const input = history.joinType === `right` ? rightInput : leftInput
      const model = new Map<number, DateRow>()
      const retimed = new Set<number>()
      let rev = 0
      const dayName = (key: Date) => `t${key.getTime()}`

      for (const step of history.steps) {
        const batch: Array<[[number, DateRow], number]> = []
        const existing = model.get(step.id)
        if (step.kind === `put`) {
          if (existing) batch.push([[existing.id, existing], -1])
          const next: DateRow = {
            id: step.id,
            key: new Date(dateEpoch + step.day * 1000),
            rev: ++rev,
          }
          model.set(step.id, next)
          retimed.delete(step.id)
          batch.push([[next.id, next], 1])
        } else if (step.kind === `retime`) {
          if (!existing) continue
          // A distinct instance of the same timestamp.
          const next: DateRow = {
            id: existing.id,
            key: new Date(existing.key.getTime()),
            rev: ++rev,
          }
          model.set(existing.id, next)
          retimed.add(existing.id)
          batch.push([[existing.id, existing], -1], [[next.id, next], 1])
        } else {
          if (!existing) continue
          model.delete(step.id)
          batch.push([[existing.id, existing], -1])
          if (retimed.delete(step.id)) reachDateState(`retimed key retired`)
        }
        lastObserved = undefined
        input.sendData(batch)
        graph.run()
        const expected = new Set<string>()
        for (const row of model.values()) expected.add(dayName(row.key))
        oracleAssertion(`compiled-demand.date-keys`, () => {
          expect(lastObserved).toBeDefined()
          expect(new Set((lastObserved ?? []).map(dayName))).toEqual(expected)
        })
      }
    }, [() => left.cleanup(), () => right.cleanup()])
  }
  // Reach is observed by the driver; the model never reads it.
  let reachDateState: (state: string) => void = () => {}

  oracleProperty<DateHistory, Verdict, DateHistory>({
    id: `lazy-demand.compiled-presence-date-keys`,
    law: {
      statement: `Public compileQuery setDemand callbacks observe the exact active non-null join keys across single- and multi-delta batches even when the callback mutates its received Set.`,
      authority: `compileQuery public LazyCollectionCallbacks.setDemand contract in packages/db/src/query/compiler/joins.ts; Date keys compare by value as in packages/db/src/query/live/ARCHITECTURE.md "Identity" (equality tokens).`,
      limits: `Single-column left and right equi-joins on Date keys with three timestamps and up to three rows; each row holds its own Date instance. Covers value-equal instance replacement, not compound keys.`,
    },
    owns: [`src/query/compiler/joins.ts`],
    histories: {
      arbitrary: fc.record({
        joinType: fc.constantFrom<`left` | `right`>(`left`, `right`),
        steps: fc.array(dateStepArb, { minLength: 1, maxLength: 16 }),
      }),
      runs: 60,
      fixedSeeds: [20261216],
      fixed: [
        {
          name: `retimed key retired leaves no demand`,
          history: { joinType: `left`, steps: retimedThenRetired },
        },
      ],
      states: [`retimed key retired`],
      constructed: [
        {
          name: `retime a generated key then retire it`,
          enters: [`retimed key retired`],
          build: (generated): DateHistory => ({
            joinType: generated.joinType,
            steps: [...generated.steps, ...retimedThenRetired],
          }),
        },
      ],
    },
    resolve: (history) => history,
    model: recordedAssertionJudgment,
    driver: (history, observe) => {
      reachDateState = (state) => observe(`reach`, state)
      return recordAssertionJudgment(
        `compiled lazy demand`,
        history,
        observe,
        () => runDateDemandHistory(history, observe),
      )
    },
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `a callback reports a demand key no row holds`,
        history: {
          constructed: `retime a generated key then retire it`,
        },
        law: `compiled lazy demand`,
        driver: (history, observe) =>
          recordAssertionJudgment(
            `compiled lazy demand`,
            history,
            observe,
            () =>
              runDateDemandHistory(history, observe, { extraDemandKey: true }),
          ),
      },
    ],
  })

  oracleProperty<History, Verdict, Plan>({
    id: `lazy-demand.optional-handler`,
    owns: [`src/query/compiler/joins.ts`],
    law: {
      statement: `A compiled left or right outer join without the optional setDemand handler preserves every active-side row and its multiplicity after each graph batch when the opposite input is empty.`,
      authority: `LazyCollectionCallbacks.setDemand? in packages/db/src/query/compiler/joins.ts; docs/guides/live-queries.md Basic Joins and isUndefined join example`,
      limits: `An intact callback record, one empty opposite input, at most four active row IDs, keys a/b/c or null, up to 24 generated steps and an optional five-step prelude. No callback-record mutation, acquisition scheduling or ordering promise.`,
    },
    histories: {
      arbitrary: historyArb,
      runs: 60,
      fixedSeeds: [20261213],
      fixed: boundaryHistories,
      states: [
        `left outer join without demand handler`,
        `right outer join without demand handler`,
      ],
      constructed: ([`left`, `right`] as const).map((joinType) => ({
        name: `${joinType} batches without a handler`,
        enters: [`${joinType} outer join without demand handler`],
        build: (generated: History): History => ({
          ...generated,
          joinType,
          prepared: true,
        }),
      })),
    },
    resolve: resolveHistory,
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`optional demand handler`, plan, observe, () =>
        runCompiledDemandHistory(
          plan.joinType,
          plan.steps,
          (state) => {
            if (state === `${plan.joinType} outer join without demand handler`)
              observe(`reach`, state)
          },
          { handler: `absent` },
        ),
      ),
    check: forwardAssertionJudgment,
    calibrations: [
      {
        name: `an outer join omits its active rows`,
        history: { constructed: `left batches without a handler` },
        law: `optional demand handler`,
        driver: (plan, observe) =>
          recordAssertionJudgment(
            `optional demand handler`,
            plan,
            observe,
            () =>
              runCompiledDemandHistory(plan.joinType, plan.steps, () => {}, {
                handler: `absent`,
                recordRows: () => [],
              }),
          ),
      },
    ],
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
    setIterations: number
    // Joined keys that the snapshot requests named, sorted and unique.
    requestedKeys: Array<number>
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
    maxSetIterations: number
    // The keys that a finite snapshot must request: exactly the newly demanded ones.
    newKeys: Array<number> | null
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
        const beforeKeys = new Set<number>()
        for (const issue of issues.values()) beforeKeys.add(issue.authorId)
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
        }
        const afterKeys = new Set<number>()
        for (const issue of issues.values()) afterKeys.add(issue.authorId)
        const newKeys: Array<number> = []
        for (const key of afterKeys) {
          if (!beforeKeys.has(key)) newKeys.push(key)
        }
        newKeys.sort((a, b) => a - b)
        expectedSteps.push({
          kind: step.kind,
          maxSnapshotCalls: newKeys.length > 0 ? 1 : 0,
          maxSnapshotRows: newKeys.length,
          maxSetIterations: Math.max(16, step.indices.length * 6),
          newKeys,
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
          maxSetIterations: 16,
          newKeys: [],
          rows: projectAll(),
        })
      } else if (step.kind === `delete`) {
        const id = (step.index % plan.rowCount) + 1
        const current = issues.get(id)
        if (current) {
          issues.delete(id)
        }
        expectedSteps.push({
          kind: step.kind,
          maxSnapshotCalls: 0,
          maxSnapshotRows: 0,
          maxSetIterations: 16,
          newKeys: [],
          rows: projectAll(),
        })
      } else {
        expectedSteps.push({
          kind: step.kind,
          maxSnapshotCalls: Number.POSITIVE_INFINITY,
          maxSnapshotRows: Number.POSITIVE_INFINITY,
          maxSetIterations: Number.POSITIVE_INFINITY,
          newKeys: null,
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
    let requestedKeys: Array<number> = []
    // Demand requests reach the joined Collection's subscription, which may
    // return before it reads any row, so the requests are observed at that
    // boundary: every request names its keys in an `in` predicate.
    const origRequestSnapshot = CollectionSubscription.prototype.requestSnapshot
    CollectionSubscription.prototype.requestSnapshot = function (
      this: CollectionSubscription,
      opts,
    ) {
      // A demand request for the joined key is an `in` predicate on the
      // joined `id` column; the issues side carries no such predicate.
      const where = opts?.where as
        | {
            name?: string
            args?: Array<{ path?: ReadonlyArray<string>; value?: unknown }>
          }
        | undefined
      if (
        where?.name === `in` &&
        where.args?.[0]?.path?.length === 1 &&
        where.args[0].path[0] === `id` &&
        Array.isArray(where.args[1]?.value)
      ) {
        snapshotCalls++
        requestedKeys.push(...(where.args[1].value as Array<number>))
      }
      return origRequestSnapshot.call(this, opts)
    }
    const origSnapshot = users.currentStateAsChanges.bind(users)
    users.currentStateAsChanges = (opts) => {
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
        requestedKeys = []
        let setIterations = 0
        const largeSetThreshold = Math.floor(plan.rowCount / 2)
        // Every traversal of a large demand Set counts, whichever Set method
        // starts it: iteration, values(), keys(), entries(), or forEach().
        const origSetMethods = {
          iterator: Set.prototype[Symbol.iterator],
          values: Set.prototype.values,
          keys: Set.prototype.keys,
          entries: Set.prototype.entries,
          forEach: Set.prototype.forEach,
        }
        const countIterator = (inner: IterableIterator<unknown>) => {
          const next = inner.next.bind(inner)
          inner.next = () => {
            const res = next()
            if (!res.done) setIterations++
            return res
          }
          return inner
        }
        type SetIteratorMethod = (
          this: Set<unknown>,
        ) => IterableIterator<unknown>
        const patchIterator = (
          original: SetIteratorMethod,
        ): SetIteratorMethod =>
          function countedSetIterator(this: Set<unknown>) {
            const inner = original.call(this)
            return this.size < largeSetThreshold ? inner : countIterator(inner)
          }
        Set.prototype[Symbol.iterator] = patchIterator(
          origSetMethods.iterator,
        ) as typeof Set.prototype.values
        Set.prototype.values = patchIterator(
          origSetMethods.values,
        ) as typeof Set.prototype.values
        Set.prototype.keys = patchIterator(
          origSetMethods.keys,
        ) as typeof Set.prototype.values
        Set.prototype.entries = patchIterator(
          origSetMethods.entries,
        ) as unknown as typeof Set.prototype.entries
        Set.prototype.forEach = function countedForEach(
          this: Set<unknown>,
          callback: (value: unknown, key: unknown, set: Set<unknown>) => void,
          thisArg?: unknown,
        ) {
          const large = this.size >= largeSetThreshold
          return origSetMethods.forEach.call(
            this,
            (value: unknown, key: unknown, set: Set<unknown>) => {
              if (large) setIterations++
              callback.call(thisArg, value, key, set)
            },
          )
        }
        try {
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
              const next: EagerIssue = {
                ...current,
                title: `I${id}-n${++tick}`,
              }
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
        } finally {
          Set.prototype[Symbol.iterator] = origSetMethods.iterator
          Set.prototype.values = origSetMethods.values
          Set.prototype.keys = origSetMethods.keys
          Set.prototype.entries = origSetMethods.entries
          Set.prototype.forEach = origSetMethods.forEach
        }

        observe(`step`, {
          stepIndex,
          kind: step.kind,
          snapshotCalls,
          snapshotRows,
          setIterations,
          requestedKeys: [...new Set(requestedKeys)].sort((a, b) => a - b),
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
      CollectionSubscription.prototype.requestSnapshot = origRequestSnapshot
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
      if (exp.newKeys !== null) {
        const requestedDiff = differs(
          `step[${i}].requestedKeys`,
          `eager join delta work`,
          actual.requestedKeys,
          exp.newKeys,
        )
        if (requestedDiff) return requestedDiff
      }
      if (actual.snapshotRows > exp.maxSnapshotRows) {
        return violation(
          `step[${i}].snapshotRows`,
          `expected at most ${exp.maxSnapshotRows} joined snapshot row(s) on ${exp.kind}, observed ${actual.snapshotRows}`,
          `eager join delta work`,
        )
      }
      if (actual.setIterations > exp.maxSetIterations) {
        return violation(
          `step[${i}].setIterations`,
          `expected at most ${exp.maxSetIterations} demand Set iteration(s) on ${exp.kind}, observed ${actual.setIterations}`,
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
      authority: `packages/db/src/query/live/ARCHITECTURE.md Law 10 (Initial demand: lazy-demand growth loads only uncovered keys) for the requested-keys sentence, Law 12 (Work) for the zero-read sentence, and Identity (equality tokens), approved by maintainer (2026-12-14).`,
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
        name: `rejects a snapshot that requests a key nobody demands`,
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
                    requestedKeys: [
                      ...(entry.value as EagerStepObservation).requestedKeys,
                      999,
                    ],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects a snapshot that requests the wrong key`,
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
                    requestedKeys: [999],
                  },
                }
              : entry,
          ),
      },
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
        name: `rejects full demand Set copy during single-row keyUpdate`,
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
                    setIterations: 80,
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

  // --- compound live instances: which Date instance a demand carries ------------
  // A join by value on a Date column, alone or with a tag, over a sequence of
  // batches on the active side. After each batch the model predicts the Date
  // times that demand names: one per live row, equal times coalescing.
  type LiveInstanceShape =
    | `single`
    | `compound-same-secondary`
    | `compound-distinct-secondary`
    | `compound-nullable-secondary`
  type LiveInstanceOp =
    | { op: `insert`; id: number; slot: 1 | 2; tag: `a` | `b` | null }
    | { op: `delete`; id: number }
    // Retract and re-add the same Date object within one batch.
    | { op: `reinsert`; id: number }
  type LiveInstanceHistory = {
    dateOffset: number
    joinType: `left` | `right`
    joinShape: LiveInstanceShape
    batches: Array<Array<LiveInstanceOp>>
  }
  type LiveInstanceTrace = {
    demanded: Array<Array<number>>
    states: Array<string>
  }

  const liveInstanceOpArb: fc.Arbitrary<LiveInstanceOp> = fc.oneof(
    fc.record({
      op: fc.constant(`insert` as const),
      id: fc.integer({ min: 1, max: 4 }),
      slot: fc.constantFrom<1 | 2>(1, 2),
      tag: fc.constantFrom<`a` | `b` | null>(`a`, `b`, null),
    }),
    fc.record({
      op: fc.constant(`delete` as const),
      id: fc.integer({ min: 1, max: 4 }),
    }),
    fc.record({
      op: fc.constant(`reinsert` as const),
      id: fc.integer({ min: 1, max: 4 }),
    }),
  )
  const liveInstanceArb: fc.Arbitrary<LiveInstanceHistory> = fc.record({
    dateOffset: fc.integer({ min: 1, max: 100 }),
    joinType: fc.constantFrom<`left` | `right`>(`left`, `right`),
    joinShape: fc.constantFrom<LiveInstanceShape>(
      `single`,
      `compound-same-secondary`,
      `compound-distinct-secondary`,
      `compound-nullable-secondary`,
    ),
    batches: fc.array(
      fc.array(liveInstanceOpArb, { minLength: 1, maxLength: 3 }),
      { minLength: 1, maxLength: 6 },
    ),
  })

  const liveInstanceTime = (history: LiveInstanceHistory, slot: 1 | 2) =>
    1_700_000_000_000 + history.dateOffset * 10_000 + slot * 1000
  // The same-secondary shape pairs every row with one tag; the nullable shape
  // keeps a null secondary, which the join cannot match.
  const liveInstanceTag = (
    shape: LiveInstanceShape,
    tag: `a` | `b` | null,
  ): `a` | `b` | null =>
    shape === `compound-same-secondary`
      ? `a`
      : shape === `compound-nullable-secondary`
        ? tag
        : (tag ?? `b`)

  // Independent model: the Date times demand names after each batch, and the
  // states the history reaches. Reach is predicted from the plan's rows alone.
  const predictLiveInstances = (
    history: LiveInstanceHistory,
  ): LiveInstanceTrace => {
    const live = new Map<number, { time: number; tag: `a` | `b` | null }>()
    const demanded: Array<Array<number>> = []
    const states = new Set<string>()
    if (history.joinType === `right`) states.add(`right join active side`)
    // A row with a nullish component contributes no keyed demand.
    const keyed = (row: { tag: `a` | `b` | null }) => row.tag !== null
    for (const batch of history.batches) {
      for (const op of batch) {
        if (op.op === `insert`) {
          const tag = liveInstanceTag(history.joinShape, op.tag)
          live.set(op.id, { time: liveInstanceTime(history, op.slot), tag })
          if (tag === null)
            states.add(`nullish secondary contributes no demand`)
          continue
        }
        if (op.op === `reinsert`) continue
        const gone = live.get(op.id)
        if (gone === undefined) continue
        live.delete(op.id)
        if (!keyed(gone)) continue
        const partners = [...live.values()].filter(
          (row) => keyed(row) && row.time === gone.time,
        )
        if (partners.length === 0) continue
        if (history.joinShape === `single`) states.add(`single-date-retire`)
        else if (history.joinShape === `compound-same-secondary`)
          states.add(`compound-same-secondary-retire`)
        else if (partners.some((row) => row.tag !== gone.tag))
          states.add(`distinct tuples sharing one value, then one deleted`)
      }
      if (batch.length >= 2 && live.size >= 2)
        states.add(`multi-row multi-delta batch`)
      demanded.push(
        [
          ...new Set([...live.values()].filter(keyed).map((row) => row.time)),
        ].sort((a, b) => a - b),
      )
    }
    return { demanded, states: [...states] }
  }

  type PinnedInstanceTrace = {
    // Per batch: each Date time with the instance numbers of the live objects.
    live: Array<Array<[number, Array<number>]>>
    states: Array<string>
  }

  // Independent model of which rows hold a value after each batch. A row's
  // arrival order decides which one is pinned: the first live row of a value.
  const predictPinnedInstances = (
    history: LiveInstanceHistory,
  ): PinnedInstanceTrace => {
    // Each insert makes one Date object; a later insert on a live id retracts
    // the object that id held. The object's number is its arrival order.
    const rows = new Map<number, { time: number; instance: number }>()
    const states = new Set<string>()
    const live: Array<Array<[number, Array<number>]>> = []
    let instances = 0
    for (const batch of history.batches) {
      for (const op of batch) {
        if (op.op === `insert`) {
          const time = liveInstanceTime(history, op.slot)
          if ([...rows].some(([id, row]) => id !== op.id && row.time === time))
            states.add(`equal row arriving does not replace the pinned row`)
          rows.delete(op.id)
          rows.set(op.id, { time, instance: ++instances })
          continue
        }
        if (op.op === `reinsert`) {
          const same = rows.get(op.id)
          if (
            same !== undefined &&
            [...rows]
              .filter(([id, row]) => id !== op.id && row.time === same.time)
              .every(([, row]) => row.instance > same.instance) &&
            [...rows].some(
              ([id, row]) => id !== op.id && row.time === same.time,
            )
          )
            states.add(`pinned row reinserted in one batch`)
          continue
        }
        const gone = rows.get(op.id)
        if (gone === undefined) continue
        rows.delete(op.id)
        const sameValue = [...rows.values()].filter(
          (row) => row.time === gone.time,
        )
        if (
          sameValue.length > 0 &&
          sameValue.every((row) => row.instance > gone.instance)
        )
          states.add(`pinned row deleted with an equal row remaining`)
      }
      const byTime = new Map<number, Array<number>>()
      for (const row of rows.values()) {
        byTime.set(row.time, [...(byTime.get(row.time) ?? []), row.instance])
      }
      live.push(
        [...byTime].map(([time, numbers]) => [
          time,
          numbers.sort((a, b) => a - b),
        ]),
      )
    }
    return { live, states: [...states] }
  }

  async function runLiveInstanceHistory(
    history: LiveInstanceHistory,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    type LiveRow = { id: number; day: Date; tag: `a` | `b` | null }
    const left = createCollection<LiveRow>({
      id: `live-inst-l-${history.joinShape}-${history.dateOffset}`,
      getKey: (r) => r.id,
      sync: { sync: () => {} },
    })
    const right = createCollection<LiveRow>({
      id: `live-inst-r-${history.joinShape}-${history.dateOffset}`,
      getKey: (r) => r.id,
      sync: { sync: () => {} },
    })
    try {
      const graph = new D2()
      const leftInput = graph.newInput<[number, LiveRow]>()
      const rightInput = graph.newInput<[number, LiveRow]>()
      const callbacks: Record<string, LazyCollectionCallbacks> = {}
      const lazySources = new Set<string>()
      // The demand the callback last delivered, as sorted distinct Date times.
      let delivered: Array<number> = []
      // The Date objects the last callback delivered, and the row each one is.
      let deliveredKeys: Array<unknown> = []
      const owners = new Map<unknown, number>()
      let instanceNo = 0
      const onExpr =
        history.joinShape === `single`
          ? new Func(`eq`, [
              new PropRef([`ev`, `day`]),
              new PropRef([`sl`, `day`]),
            ])
          : new Func(`and`, [
              new Func(`eq`, [
                new PropRef([`ev`, `day`]),
                new PropRef([`sl`, `day`]),
              ]),
              new Func(`eq`, [
                new PropRef([`ev`, `tag`]),
                new PropRef([`sl`, `tag`]),
              ]),
            ])
      const { pipeline } = compileQuery(
        {
          from: new CollectionRef(left, `ev`),
          join: [
            {
              type: history.joinType,
              from: new CollectionRef(right, `sl`),
              on: onExpr,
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
          delivered = [
            ...new Set([...keys].map((key) => (key as Date).getTime())),
          ].sort((a, b) => a - b)
          deliveredKeys = [...keys]
        }
      }
      pipeline.pipe(output(() => {}))
      graph.finalize()

      // The rows enter the active side: the right input for a right join.
      const input = history.joinType === `right` ? rightInput : leftInput
      const model = new Map<number, LiveRow>()
      const observed: Array<Array<number>> = []
      // Per batch: each delivered object as [Date time, owning row id].
      const carried: Array<Array<[number, number]>> = []
      for (const ops of history.batches) {
        const batch: Array<[[number, LiveRow], number]> = []
        for (const op of ops) {
          const existing = model.get(op.id)
          if (op.op === `insert`) {
            if (existing) batch.push([[op.id, existing], -1])
            const row: LiveRow = {
              id: op.id,
              day: new Date(liveInstanceTime(history, op.slot)),
              tag: liveInstanceTag(history.joinShape, op.tag),
            }
            model.set(op.id, row)
            owners.set(row.day, ++instanceNo)
            batch.push([[op.id, row], 1])
          } else if (op.op === `reinsert`) {
            if (existing) {
              batch.push([[op.id, existing], -1], [[op.id, existing], 1])
            }
          } else if (existing) {
            model.delete(op.id)
            batch.push([[op.id, existing], -1])
          }
        }
        if (batch.length > 0) {
          try {
            input.sendData(batch)
            graph.run()
          } catch (error) {
            rethrowOracleFailure(error)
            rejectAt(
              `live-instance.execution`,
              error instanceof Error
                ? error
                : new Error(`A legal compiled batch threw`, { cause: error }),
            )
          }
        }
        observed.push(delivered)
        carried.push(
          deliveredKeys
            .map((key): [number, number] => [
              (key as Date).getTime(),
              owners.get(key) ?? -1,
            ])
            .sort((a, b) => a[0] - b[0] || a[1] - b[1]),
        )
      }
      observe(`result`, { demanded: observed, carried })
    } finally {
      await left.cleanup()
      await right.cleanup()
    }
  }

  oracleProperty<LiveInstanceHistory, LiveInstanceTrace>({
    id: `lazy-demand.compound-live-instance`,
    law: {
      statement: `Public compileQuery setDemand callbacks receive Date keys equal by value to a live contributor's key after one of two equal-timestamp rows is deleted across single-column and compound joins (whether secondary keys match or differ); which of the equal Date instances is passed is unspecified.`,
      authority: `compileQuery public LazyCollectionCallbacks.setDemand contract in packages/db/src/query/compiler/joins.ts. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-22: demand promises the Date value only, since loadSubset sends values to a backend and object identity is not observable there.`,
      limits: `Single-column, same-secondary compound, distinct-secondary compound, and nullable-secondary compound left and right joins over two Date timestamps, up to four row ids in up to six batches of one to three inserts or deletes. Instance identity is outside the law: if app code mutates a deleted row's Date object afterwards, the demand may carry the mutated value.`,
    },
    owns: [`src/query/compiler/joins.ts`],
    histories: {
      arbitrary: liveInstanceArb,
      runs: 25,
      fixedSeeds: [20261214],
      states: [
        `single-date-retire`,
        `compound-same-secondary-retire`,
        `distinct tuples sharing one value, then one deleted`,
        `multi-row multi-delta batch`,
        `right join active side`,
        `nullish secondary contributes no demand`,
      ],
      constructed: [
        {
          name: `single-column equal-timestamp join keeps the live Date value`,
          enters: [`single-date-retire`],
          build: (base): LiveInstanceHistory => ({
            ...base,
            joinShape: `single`,
            joinType: `left`,
            batches: [
              [
                { op: `insert`, id: 1, slot: 1, tag: `a` },
                { op: `insert`, id: 2, slot: 1, tag: `a` },
              ],
              [{ op: `delete`, id: 1 }],
            ],
          }),
        },
        {
          name: `compound equal-secondary join keeps the live Date value`,
          enters: [`compound-same-secondary-retire`],
          build: (base): LiveInstanceHistory => ({
            ...base,
            joinShape: `compound-same-secondary`,
            joinType: `left`,
            batches: [
              [
                { op: `insert`, id: 1, slot: 1, tag: `a` },
                { op: `insert`, id: 2, slot: 1, tag: `a` },
              ],
              [{ op: `delete`, id: 1 }],
            ],
          }),
        },
        {
          name: `deleting first equal-timestamp row keeps the live Date value in setDemand`,
          enters: [`distinct tuples sharing one value, then one deleted`],
          build: (base): LiveInstanceHistory => ({
            ...base,
            joinShape: `compound-distinct-secondary`,
            joinType: `left`,
            batches: [
              [
                { op: `insert`, id: 1, slot: 1, tag: `a` },
                { op: `insert`, id: 2, slot: 1, tag: `b` },
              ],
              [{ op: `delete`, id: 1 }],
            ],
          }),
        },
        {
          name: `multi-row multi-delta batch keeps every live Date value`,
          enters: [`multi-row multi-delta batch`],
          build: (base): LiveInstanceHistory => ({
            ...base,
            joinShape: `compound-distinct-secondary`,
            joinType: `left`,
            batches: [
              [
                { op: `insert`, id: 1, slot: 1, tag: `a` },
                { op: `insert`, id: 2, slot: 2, tag: `b` },
                { op: `insert`, id: 3, slot: 1, tag: `b` },
              ],
              [
                { op: `delete`, id: 2 },
                { op: `insert`, id: 4, slot: 2, tag: `a` },
              ],
            ],
          }),
        },
        {
          name: `nullish secondary contributes no demand`,
          enters: [`nullish secondary contributes no demand`],
          build: (base): LiveInstanceHistory => ({
            ...base,
            joinShape: `compound-nullable-secondary`,
            joinType: `left`,
            batches: [
              [{ op: `insert`, id: 1, slot: 1, tag: null }],
              [{ op: `insert`, id: 2, slot: 1, tag: `a` }],
              [{ op: `delete`, id: 2 }],
            ],
          }),
        },
        {
          name: `right join keeps the live Date value of its active side`,
          enters: [`right join active side`],
          build: (base): LiveInstanceHistory => ({
            ...base,
            joinShape: `single`,
            joinType: `right`,
            batches: [
              [
                { op: `insert`, id: 1, slot: 1, tag: `a` },
                { op: `insert`, id: 2, slot: 1, tag: `a` },
              ],
              [{ op: `delete`, id: 1 }],
            ],
          }),
        },
      ],
    },
    resolve: (history) => history,
    model: predictLiveInstances,
    driver: async (history, observe) => {
      for (const state of predictLiveInstances(history).states)
        observe(`reach`, state)
      await runLiveInstanceHistory(history, observe)
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry) {
        return violation(`result`, `missing result`, `live key demand value`)
      }
      const actual = entry.value as { demanded: Array<Array<number>> }
      return (
        differs(
          `result.instances`,
          `live key demand value`,
          actual.demanded,
          expected.demanded,
        ) ?? pass
      )
    },
    calibrations: [
      {
        name: `rejects dropping the live Date value after deletion`,
        history: {
          constructed: `deleting first equal-timestamp row keeps the live Date value in setDemand`,
        },
        law: `live key demand value`,
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `result`) return entry
            const value = entry.value as { demanded: Array<Array<number>> }
            return {
              ...entry,
              value: {
                demanded: value.demanded.map((times, index, all) =>
                  index === all.length - 1 ? [] : times,
                ),
              },
            }
          }),
      },
      {
        name: `rejects demand for a tuple with a nullish component`,
        history: { constructed: `nullish secondary contributes no demand` },
        law: `live key demand value`,
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `result`) return entry
            const value = entry.value as { demanded: Array<Array<number>> }
            return {
              ...entry,
              value: {
                demanded: value.demanded.map((times, index) =>
                  index === 0 ? [0] : times,
                ),
              },
            }
          }),
      },
      {
        name: `rejects a multi-row batch that drops one live Date value`,
        history: {
          constructed: `multi-row multi-delta batch keeps every live Date value`,
        },
        law: `live key demand value`,
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `result`) return entry
            const value = entry.value as { demanded: Array<Array<number>> }
            return {
              ...entry,
              value: {
                demanded: value.demanded.map((times, index, all) =>
                  index === all.length - 1 ? times.slice(1) : times,
                ),
              },
            }
          }),
      },
    ],
  })

  const pinnedInstanceArb: fc.Arbitrary<LiveInstanceHistory> = fc.record({
    dateOffset: fc.integer({ min: 1, max: 100 }),
    joinType: fc.constantFrom<`left` | `right`>(`left`, `right`),
    joinShape: fc.constantFrom<LiveInstanceShape>(
      `single`,
      `compound-same-secondary`,
    ),
    batches: fc.array(
      fc.array(liveInstanceOpArb, { minLength: 1, maxLength: 3 }),
      { minLength: 1, maxLength: 6 },
    ),
  })

  oracleProperty<LiveInstanceHistory, PinnedInstanceTrace>({
    id: `lazy-demand.pinned-instance`,
    law: {
      statement: `Public compileQuery setDemand callbacks keep the Date object of a live contributor while that contributor stays alive, and after its deletion carry the object of a remaining contributor with an equal value.`,
      authority: `compileQuery public LazyCollectionCallbacks.setDemand contract in packages/db/src/query/compiler/joins.ts, and ARCHITECTURE "a deleted contributor's instance is never projected". Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-24: "While the row whose Date object is pinned stays alive, the demand keeps that object; when that row is deleted and another row with an equal value remains, the demand switches to a remaining row's object."`,
      limits: `Single-column and same-secondary compound left and right joins over two Date timestamps, so each value has one demand tuple. Distinct-secondary and nullable-secondary tuples that share a value demand several objects for one value; which of them is carried is outside this law. Value-only demand is checked by the other lazy-demand properties.`,
    },
    owns: [`src/query/compiler/joins.ts`],
    histories: {
      arbitrary: pinnedInstanceArb,
      runs: 25,
      fixedSeeds: [20261214],
      states: [
        `pinned row deleted with an equal row remaining`,
        `equal row arriving does not replace the pinned row`,
        `pinned row reinserted in one batch`,
      ],
      constructed: [
        {
          name: `pinned row reinserted in one batch`,
          enters: [`pinned row reinserted in one batch`],
          build: (base): LiveInstanceHistory => ({
            ...base,
            joinShape: `single`,
            joinType: `left`,
            batches: [
              [{ op: `insert`, id: 1, slot: 1, tag: `a` }],
              [{ op: `insert`, id: 2, slot: 1, tag: `a` }],
              [{ op: `reinsert`, id: 1 }],
            ],
          }),
        },
        {
          name: `pinned row deleted with an equal row remaining`,
          enters: [`pinned row deleted with an equal row remaining`],
          build: (base): LiveInstanceHistory => ({
            ...base,
            joinShape: `single`,
            joinType: `left`,
            batches: [
              [{ op: `insert`, id: 1, slot: 1, tag: `a` }],
              [{ op: `insert`, id: 2, slot: 1, tag: `a` }],
              [{ op: `delete`, id: 1 }],
            ],
          }),
        },
        {
          name: `equal row arriving does not replace the pinned row`,
          enters: [`equal row arriving does not replace the pinned row`],
          build: (base): LiveInstanceHistory => ({
            ...base,
            joinShape: `single`,
            joinType: `left`,
            batches: [
              [{ op: `insert`, id: 1, slot: 1, tag: `a` }],
              [{ op: `insert`, id: 2, slot: 1, tag: `a` }],
            ],
          }),
        },
      ],
    },
    resolve: (history) => history,
    model: predictPinnedInstances,
    driver: async (history, observe) => {
      for (const state of predictPinnedInstances(history).states)
        observe(`reach`, state)
      await runLiveInstanceHistory(history, observe)
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry) {
        return violation(
          `result`,
          `missing result`,
          `pinned instance follows its contributor`,
        )
      }
      const actual = entry.value as {
        carried: Array<Array<[number, number]>>
      }
      // Per time: the row the demand carried after the previous batch.
      let previous = new Map<number, number>()
      for (let batch = 0; batch < expected.live.length; batch++) {
        const live = new Map(expected.live[batch])
        const carried = new Map<number, Array<number>>()
        for (const [time, id] of actual.carried[batch] ?? []) {
          carried.set(time, [...(carried.get(time) ?? []), id])
        }
        for (const [time, ids] of carried) {
          const holders = live.get(time) ?? []
          for (const id of ids) {
            if (!holders.includes(id)) {
              return violation(
                `result.carried`,
                `batch ${batch}: value ${time} carries object ${id}, which is not a live contributor of that value`,
                `pinned instance follows its contributor`,
              )
            }
          }
          const pinned = previous.get(time)
          if (
            pinned !== undefined &&
            holders.includes(pinned) &&
            ids.some((id) => id !== pinned)
          ) {
            return violation(
              `result.carried`,
              `batch ${batch}: value ${time} switched from live object ${pinned} to object ${ids.join(`,`)} while it stayed alive`,
              `pinned instance follows its contributor`,
            )
          }
        }
        previous = new Map(
          [...carried]
            .filter(([, ids]) => ids.length === 1)
            .map(([time, ids]) => [time, ids[0]!]),
        )
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects a demand still holding a deleted row's object`,
        history: {
          constructed: `pinned row deleted with an equal row remaining`,
        },
        law: `pinned instance follows its contributor`,
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `result`) return entry
            const value = entry.value as {
              carried: Array<Array<[number, number]>>
            }
            const last = value.carried.length - 1
            return {
              ...entry,
              value: {
                ...value,
                carried: value.carried.map((pairs, index) =>
                  index === last
                    ? pairs.map(([time]): [number, number] => [time, 1])
                    : pairs,
                ),
              },
            }
          }),
      },
      {
        name: `rejects a switch while the pinned row is alive`,
        history: {
          constructed: `equal row arriving does not replace the pinned row`,
        },
        law: `pinned instance follows its contributor`,
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `result`) return entry
            const value = entry.value as {
              carried: Array<Array<[number, number]>>
            }
            return {
              ...entry,
              value: {
                ...value,
                carried: value.carried.map((pairs, index) =>
                  index === 1
                    ? pairs.map(([time]): [number, number] => [time, 2])
                    : pairs,
                ),
              },
            }
          }),
      },
    ],
  })

  type OnDemandMutableHistory = {
    scenario:
      | `live-query-move-grow-empty`
      | `effect-move-grow-empty`
      | `failed-key-then-move`
      | `deferred-eager-resume`
      | `deferred-on-demand-resume`
    keyOffset: number
  }

  type OnDemandMutableObservation = {
    // Provider requests that reached the on-demand child before preload().
    // Only the deferred-on-demand scenario observes it.
    loadsBeforePreload?: number
    // The keyFail rejections that the adapter returned before the move to B.
    rejectionsBeforeMove: number
    rowsAfterPreload: Array<{ id: number; childName: string | null }>
    rowsAfterMove: Array<{ id: number; childName: string | null }>
    rowsAfterEmpty: Array<{ id: number; childName: string | null }>
    activeLeasesAfterMove: Array<string>
    activeLeasesAfterEmpty: Array<string>
  }

  oracleProperty<OnDemandMutableHistory, OnDemandMutableObservation>({
    id: `lazy-demand.on-demand-mutable-delta-and-replay`,
    law: {
      statement: `For every compiled lazy join receiving an in-place mutated demand Set with delta (live-query, Effect, failed-key retry, or deferred-resume eager), membership changes acquire newly demanded keys and retire obsolete keys.`,
      authority: `packages/db/src/query/live/ARCHITECTURE.md Law 10 (Demand).`,
      limits: `Controlled on-demand and deferred-eager two-collection left joins with scalar string keys and synchronous or deferred loadSubset promises.`,
    },
    owns: [
      `src/query/live/subset-demand-controller.ts`,
      `src/query/compiler/joins.ts`,
      `src/query/live/collection-config-builder.ts`,
      `src/query/effect.ts`,
    ],
    histories: {
      arbitrary: fc.record({
        scenario: fc.constantFrom<OnDemandMutableHistory[`scenario`]>(
          `live-query-move-grow-empty`,
          `effect-move-grow-empty`,
          `failed-key-then-move`,
          `deferred-eager-resume`,
          `deferred-on-demand-resume`,
        ),
        keyOffset: fc.integer({ min: 1, max: 30 }),
      }),
      runs: 25,
      fixedSeeds: [20261215],
      states: [
        `live-query-move-grow-empty`,
        `effect-move-grow-empty`,
        `failed-key-then-move`,
        `deferred-eager-resume`,
        `deferred-on-demand-resume`,
      ],
      constructed: [
        {
          name: `live-query on-demand join moves keys and empties demand`,
          enters: [`live-query-move-grow-empty`],
          build: (base): OnDemandMutableHistory => ({
            ...base,
            scenario: `live-query-move-grow-empty`,
          }),
        },
        {
          name: `effect on-demand join moves keys and empties demand`,
          enters: [`effect-move-grow-empty`],
          build: (base): OnDemandMutableHistory => ({
            ...base,
            scenario: `effect-move-grow-empty`,
          }),
        },
        {
          name: `failed key acquisition moves cleanly to next key`,
          enters: [`failed-key-then-move`],
          build: (base): OnDemandMutableHistory => ({
            ...base,
            scenario: `failed-key-then-move`,
          }),
        },
        {
          name: `deferred on-demand join resumes on preload and sees the key move`,
          enters: [`deferred-on-demand-resume`],
          build: (base): OnDemandMutableHistory => ({
            ...base,
            scenario: `deferred-on-demand-resume`,
          }),
        },
        {
          name: `deferred eager join resumes and sees subsequent key move`,
          enters: [`deferred-eager-resume`],
          build: (base): OnDemandMutableHistory => ({
            ...base,
            scenario: `deferred-eager-resume`,
          }),
        },
      ],
    },
    model: (history): OnDemandMutableObservation => {
      const keyA = `a-${history.keyOffset}`
      const keyB = `b-${history.keyOffset}`
      const keyC = `c-${history.keyOffset}`
      // Before the move, the initial preload shows the row for keyA.
      const initialRows = [{ id: 1, childName: `child-${keyA}` }]
      if (history.scenario === `deferred-on-demand-resume`) {
        // Deferred demand starts no provider work; preload resumes it.
        return {
          loadsBeforePreload: 0,
          rejectionsBeforeMove: 0,
          rowsAfterPreload: initialRows,
          rowsAfterMove: [{ id: 1, childName: `child-${keyB}` }],
          rowsAfterEmpty: [],
          activeLeasesAfterMove: [keyB],
          activeLeasesAfterEmpty: [],
        }
      }
      if (history.scenario === `deferred-eager-resume`) {
        return {
          rejectionsBeforeMove: 0,
          rowsAfterPreload: initialRows,
          rowsAfterMove: [{ id: 1, childName: `child-${keyB}` }],
          rowsAfterEmpty: [],
          activeLeasesAfterMove: [],
          activeLeasesAfterEmpty: [],
        }
      }
      return {
        // A failed key acquisition is rejected once, before the B/C move.
        rejectionsBeforeMove:
          history.scenario === `failed-key-then-move` ? 1 : 0,
        rowsAfterPreload: initialRows,
        rowsAfterMove: [
          { id: 1, childName: `child-${keyB}` },
          { id: 2, childName: `child-${keyC}` },
        ],
        rowsAfterEmpty: [],
        activeLeasesAfterMove: [keyB, keyC],
        activeLeasesAfterEmpty: [],
      }
    },
    driver: async (history, observe) => {
      const keyA = `a-${history.keyOffset}`
      const keyB = `b-${history.keyOffset}`
      const keyC = `c-${history.keyOffset}`
      type ParentRow = { id: number; childKey: string }
      type ChildRow = { id: string; name: string }

      const extractKeys = (where: unknown): Array<string> => {
        if (!where || typeof where !== `object`) return []
        const fn = where as { name?: string; args?: Array<{ value?: unknown }> }
        if (fn.name === `in` && Array.isArray(fn.args?.[1]?.value)) {
          return (fn.args[1].value as Array<string>).slice().sort()
        }
        return []
      }

      if (history.scenario === `deferred-eager-resume`) {
        const parents = makeEagerCollection<ParentRow>(
          `def-eager-p-${history.keyOffset}`,
          (r) => r.id,
        )
        let childSync!: {
          begin: () => void
          write: (msg: { type: `insert`; value: ChildRow }) => void
          commit: () => void
          markReady: () => void
        }
        const children = createCollection<ChildRow, string>({
          id: `def-eager-c-${history.keyOffset}`,
          getKey: (r) => r.id,
          startSync: true,
          autoIndex: `off`,
          defaultIndexType: BTreeIndex,
          sync: {
            rowUpdateMode: `full`,
            sync: (methods) => {
              childSync = methods
              return () => {}
            },
          },
        })
        children.createIndex((r) => r.id)
        const live = createLiveQueryCollection((q) =>
          q
            .from({ p: parents })
            .leftJoin({ c: children }, ({ p, c }) => eq(p.childKey, c.id))
            .select(({ p, c }) => ({ id: p.id, childName: c.name })),
        )
        try {
          const preload = live.preload()
          parents.utils.begin()
          parents.utils.write({
            type: `insert`,
            value: { id: 1, childKey: keyA },
          })
          parents.utils.commit()
          parents.utils.markReady()

          childSync.begin()
          childSync.write({
            type: `insert`,
            value: { id: keyA, name: `child-${keyA}` },
          })
          childSync.write({
            type: `insert`,
            value: { id: keyB, name: `child-${keyB}` },
          })
          childSync.commit()
          childSync.markReady()
          await preload
          await flushMicrotasks()
          const rowsAfterPreload = live.toArray
            .map((r) => ({ id: r.id, childName: r.childName ?? null }))
            .sort((a, b) => a.id - b.id)

          parents.utils.begin()
          parents.utils.write({
            type: `update`,
            value: { id: 1, childKey: keyB },
          })
          parents.utils.commit()
          await flushMicrotasks()
          const rowsAfterMove = live.toArray
            .map((r) => ({ id: r.id, childName: r.childName ?? null }))
            .sort((a, b) => a.id - b.id)

          parents.utils.begin()
          parents.utils.write({
            type: `delete`,
            value: { id: 1, childKey: keyB },
          })
          parents.utils.commit()
          await flushMicrotasks()
          const rowsAfterEmpty = live.toArray.map((r) => ({
            id: r.id,
            childName: r.childName ?? null,
          }))

          observe(`reach`, `deferred-eager-resume`)
          observe(`result`, {
            rejectionsBeforeMove: 0,
            rowsAfterPreload,
            rowsAfterMove,
            rowsAfterEmpty,
            activeLeasesAfterMove: [],
            activeLeasesAfterEmpty: [],
          } satisfies OnDemandMutableObservation)
        } finally {
          await live.cleanup()
          await parents.cleanup()
          await children.cleanup()
        }
        return
      }

      if (history.scenario === `deferred-on-demand-resume`) {
        // A live query started without a subscriber or preload defers its
        // on-demand acquisition: the child adapter sees no request until the
        // preload resumes it.
        const parents = makeEagerCollection<ParentRow>(
          `def-od-p-${history.keyOffset}`,
          (r) => r.id,
        )
        const deferredLeases = new Set<string>()
        let providerRequests = 0
        const children = createCollection<ChildRow, string>({
          id: `def-od-c-${history.keyOffset}`,
          getKey: (r) => r.id,
          syncMode: `on-demand`,
          autoIndex: `eager`,
          defaultIndexType: BTreeIndex,
          sync: {
            sync: (ops) => {
              ops.markReady()
              return {
                loadSubset: (opts) => {
                  providerRequests++
                  const ks = extractKeys(opts.where)
                  for (const k of ks) deferredLeases.add(k)
                  ops.begin()
                  for (const k of ks)
                    ops.write({
                      type: `insert`,
                      value: { id: k, name: `child-${k}` },
                    })
                  ops.commit()
                  return true
                },
                unloadSubset: (opts) => {
                  for (const k of extractKeys(opts.where))
                    deferredLeases.delete(k)
                },
              }
            },
          },
        })
        const live = createLiveQueryCollection({
          startSync: true,
          query: (q) =>
            q
              .from({ p: parents })
              .leftJoin({ c: children }, ({ p, c }) => eq(p.childKey, c.id))
              .select(({ p, c }) => ({ id: p.id, childName: c.name })),
        })
        const readDeferredRows = () =>
          live.toArray
            .map((r) => ({ id: r.id, childName: r.childName ?? null }))
            .sort((a, b) => a.id - b.id)
        try {
          parents.utils.begin()
          parents.utils.write({
            type: `insert`,
            value: { id: 1, childKey: keyA },
          })
          parents.utils.commit()
          parents.utils.markReady()
          await flushMicrotasks()
          const loadsBeforePreload = providerRequests

          // The observation is taken at a microtask checkpoint, not when the
          // preload settles, so a resume that never starts fails the check
          // instead of hanging the run.
          const preloading = live.preload()
          void preloading.catch(() => undefined)
          await flushMicrotasks()
          const rowsAfterPreload = readDeferredRows()

          parents.utils.begin()
          parents.utils.write({
            type: `update`,
            value: { id: 1, childKey: keyB },
          })
          parents.utils.commit()
          await flushMicrotasks()
          const rowsAfterMove = readDeferredRows()
          const activeLeasesAfterMove = [...deferredLeases].sort()

          parents.utils.begin()
          parents.utils.write({
            type: `delete`,
            value: { id: 1, childKey: keyB },
          })
          parents.utils.commit()
          await flushMicrotasks()
          const rowsAfterEmpty = readDeferredRows()
          const activeLeasesAfterEmpty = [...deferredLeases].sort()

          if (loadsBeforePreload === 0)
            observe(`reach`, `deferred-on-demand-resume`)
          observe(`result`, {
            loadsBeforePreload,
            rejectionsBeforeMove: 0,
            rowsAfterPreload,
            rowsAfterMove,
            rowsAfterEmpty,
            activeLeasesAfterMove,
            activeLeasesAfterEmpty,
          } satisfies OnDemandMutableObservation)
        } finally {
          await live.cleanup()
          await parents.cleanup()
          await children.cleanup()
        }
        return
      }

      const activeLeases = new Set<string>()
      const keyFail = `fail-${history.keyOffset}`
      let keyFailRejections = 0
      let failOnce = history.scenario === `failed-key-then-move`
      const children = createCollection<ChildRow, string>({
        id: `od-mut-c-${history.scenario}-${history.keyOffset}`,
        getKey: (r) => r.id,
        syncMode: `on-demand`,
        autoIndex: `eager`,
        defaultIndexType: BTreeIndex,
        sync: {
          sync: (ops) => {
            ops.markReady()
            return {
              loadSubset: (opts) => {
                const ks = extractKeys(opts.where)
                if (failOnce && ks.includes(keyFail)) {
                  failOnce = false
                  keyFailRejections++
                  return Promise.reject(new Error(`failed ${keyFail}`))
                }
                for (const k of ks) activeLeases.add(k)
                ops.begin()
                for (const k of ks) {
                  ops.write({
                    type: `insert`,
                    value: { id: k, name: `child-${k}` },
                  })
                }
                ops.commit()
                return true
              },
              unloadSubset: (opts) => {
                for (const k of extractKeys(opts.where)) {
                  activeLeases.delete(k)
                }
              },
            }
          },
        },
      })
      const parents = makeEagerCollection<ParentRow>(
        `od-mut-p-${history.scenario}-${history.keyOffset}`,
        (r) => r.id,
      )
      const effectRows = new Map<
        number,
        { id: number; childName: string | null }
      >()
      const live =
        history.scenario === `effect-move-grow-empty`
          ? undefined
          : createLiveQueryCollection((q) =>
              q
                .from({ p: parents })
                .leftJoin({ c: children }, ({ p, c }) => eq(p.childKey, c.id))
                .select(({ p, c }) => ({
                  id: p.id,
                  childName: c.name,
                })),
            )
      const eff =
        history.scenario === `effect-move-grow-empty`
          ? createEffect({
              query: (q) =>
                q
                  .from({ p: parents })
                  .leftJoin({ c: children }, ({ p, c }) => eq(p.childKey, c.id))
                  .select(({ p, c }) => ({
                    id: p.id,
                    childName: c.name,
                  })),
              onBatch: (events) => {
                for (const ev of events) {
                  const v = ev.value as {
                    id: number
                    childName?: string | null
                  }
                  if (ev.type === `exit`) effectRows.delete(v.id)
                  else
                    effectRows.set(v.id, {
                      id: v.id,
                      childName: v.childName ?? null,
                    })
                }
              },
            })
          : undefined

      const readRows = () =>
        (live
          ? live.toArray.map((r) => ({
              id: r.id,
              childName: r.childName ?? null,
            }))
          : [...effectRows.values()]
        ).sort((a, b) => a.id - b.id)

      try {
        parents.utils.begin()
        parents.utils.write({
          type: `insert`,
          value: { id: 1, childKey: keyA },
        })
        parents.utils.commit()
        parents.utils.markReady()

        if (live) {
          await live.preload()
        }
        await flushMicrotasks()
        const rowsAfterPreload = readRows()

        if (history.scenario === `failed-key-then-move`) {
          // Move to a key whose loadSubset rejects after initial readiness,
          // creating a failed segment before moving to {keyB, keyC}.
          parents.utils.begin()
          parents.utils.write({
            type: `update`,
            value: { id: 1, childKey: keyFail },
          })
          parents.utils.commit()
          await flushMicrotasks()
        }

        const rejectionsBeforeMove = keyFailRejections
        // Move row 1 to keyB and grow with row 2 -> keyC.
        parents.utils.begin()
        parents.utils.write({
          type: `update`,
          value: { id: 1, childKey: keyB },
        })
        parents.utils.write({
          type: `insert`,
          value: { id: 2, childKey: keyC },
        })
        parents.utils.commit()
        await flushMicrotasks()

        const rowsAfterMove = readRows()
        const activeLeasesAfterMove = [...activeLeases].sort()

        // Empty demand completely.
        parents.utils.begin()
        parents.utils.write({
          type: `delete`,
          value: { id: 1, childKey: keyB },
        })
        parents.utils.write({
          type: `delete`,
          value: { id: 2, childKey: keyC },
        })
        parents.utils.commit()
        await flushMicrotasks()

        const rowsAfterEmpty = readRows()
        const activeLeasesAfterEmpty = [...activeLeases].sort()

        observe(`reach`, history.scenario)
        observe(`result`, {
          rejectionsBeforeMove,
          rowsAfterPreload,
          rowsAfterMove,
          rowsAfterEmpty,
          activeLeasesAfterMove,
          activeLeasesAfterEmpty,
        } satisfies OnDemandMutableObservation)
      } finally {
        await eff?.dispose()
        await live?.cleanup()
        await parents.cleanup()
        await children.cleanup()
      }
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry) {
        return violation(
          `result`,
          `missing on-demand mutable-delta observation`,
          `on-demand demand alignment`,
        )
      }
      return (
        differs(
          `result`,
          `on-demand demand alignment`,
          entry.value,
          expected,
        ) ?? pass
      )
    },
    calibrations: [
      {
        name: `rejects stale demand leases after key move`,
        history: {
          constructed: `live-query on-demand join moves keys and empties demand`,
        },
        law: `on-demand demand alignment`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as OnDemandMutableObservation),
                    activeLeasesAfterMove: [`stale`],
                  },
                }
              : entry,
          ),
      },
    ],
  })
})
