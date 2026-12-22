/**
 * A throw and a rejected promise are equivalent failed-load observations.
 * Authority: #2269 comment 6448490334, LoadSubsetFn, and publication laws 7/9
 * in live/ARCHITECTURE.md. This metamorphic judgment compares the same authored
 * history through both outcomes, independently checking exact public values,
 * error identity and recovery. The 2026-10-30 raw Collection decision gives
 * direct subscribers each applied source transaction, including truncate and
 * later writes after a load fails. Compiled live queries keep their prior
 * complete result until authoritative replay succeeds. LazyVersionModel judges
 * graph callbacks; the primary raw owner's transaction fold judges raw reads
 * and the subscriber fold at source application and callback cuts.
 *
 * A synchronous throw is a failed load, as a rejection is (the lifecycle
 * grammar's abort/rejection contract). This bounded fixture releases its own
 * partial resources before throwing and releases accepted resources on unload
 * or cleanup. Final resource release is checked; lease counts remain with the
 * core lifecycle owner.
 *
 * Grammar: 1–4 rows, short text, optional partial writes before failure,
 * 1–4 rejection turns, direct and live-query receivers in every history.
 * The constructive initial/failure/ordinary-write/retry sequence reconstructs
 * the failed-replay histories of `load-subset.joint-replay` (packages/db/tests/
 * query) without their includes/peer profile. Partial
 * writes distinguish failed publication from empty-source handling; later
 * writes distinguish failed graph authority from a temporary delay, while raw
 * writes must publish. Limits: one controlled core source/consumer; this file
 * does not invoke the Convex adapter or claim a real backend receiving path.
 * Initial-load equivalence and reentry remain outside this grammar.
 *
 * ```ts
 * source._sync.loadSubset(request)                // → throws or rejects with the same error: both are one failed load
 * direct.pendingTruncateReplacement              // → a Promise while the truncate replacement is pending, else undefined
 * graph.utils.setWindow({ limit })               // → true, or a Promise that settles when the window's load settles
 * ```
 */
import fc from 'fast-check'
import { expect } from 'vitest'
import { IR, createCollection, createLiveQueryCollection } from '@tanstack/db'
import { withTestCleanup } from '../../convex-db-collection/tests/helpers'
import { lazyOracleBaseRuns } from '../../convex-db-collection/tests/lazy-paging-campaign'
import { expectedLazyRows } from '../../convex-db-collection/tests/lazy-paging-model-oracle'
import { LazyVersionModel } from '../../convex-db-collection/tests/lazy-paging-version-model-oracle'
import { oracleProperty } from './oracle-property'
import {
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from './oracle-assertion-adapter'
import { requirePublicationReach } from './collection-publication-reach-oracle'
import { foldAppliedSourceTransactions } from './collection-public-snapshot-oracle'
import type { AppliedSourceTransaction } from './collection-public-snapshot-oracle'
import type { Observation } from './oracle-property'
import type { LazyRow } from '../../convex-db-collection/tests/lazy-paging-model-oracle'
import type { LoadSubsetOptions, SyncConfig } from '@tanstack/db'

type AssertionHistory<T> = T extends fc.Arbitrary<infer H> ? H : never
type AssertionReach = {
  beginHistory: () => void
  reach: (state: string) => void
}

const grammar = fc.record({
  count: fc.integer({ min: 1, max: 4 }),
  text: fc.string({ maxLength: 10 }),
  partial: fc.boolean(),
  turns: fc.integer({ min: 1, max: 4 }),
})
type History = typeof grammar extends fc.Arbitrary<infer T> ? T : never
type FailureCorruption = {
  consumer: `direct` | `query`
  failureMode: `throw` | `reject`
  channel: `waiter` | `event` | `lastError`
}
const drain = async () => {
  for (let turn = 0; turn < 60; turn++) await Promise.resolve()
}

const authoredRows = (h: History, version: number): Array<LazyRow> =>
  Array.from({ length: h.count }, (_, rank) => ({
    id: `r${rank}`,
    rank,
    text: `${h.text}:${version}`,
  }))
type RawTransaction = AppliedSourceTransaction<LazyRow, string>
const expectedRaw = (commits: ReadonlyArray<RawTransaction>) =>
  expectedLazyRows(
    foldAppliedSourceTransactions([], commits, (row) => row.id),
    {},
  )

function checkRawPublication(
  commits: ReadonlyArray<RawTransaction>,
  reads: ReadonlyArray<LazyRow>,
  folded: ReadonlyArray<LazyRow>,
): void {
  oracleAssertion(`raw applied source publication`, () => {
    const expected = expectedRaw(commits)
    expect(
      expectedLazyRows(reads, {}),
      `raw direct reads at application`,
    ).toEqual(expected)
    expect(
      expectedLazyRows(folded, {}),
      `raw subscriber fold at application`,
    ).toEqual(expected)
  })
}
function checkGraphPublication(
  versions: LazyVersionModel,
  rows: ReadonlyArray<LazyRow>,
): void {
  try {
    versions.observe(rows)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`lazy version:`))
      rejectAt(`compiled complete graph publication`, error)
    throw error
  }
}

async function receive(
  h: History,
  failureMode: `throw` | `reject`,
  consumer: `direct` | `query`,
  reach: (state: string) => void,
  corruption?: FailureCorruption,
) {
  const rows = (version: number) => authoredRows(h, version)
  const applied: Array<RawTransaction> = []
  let observeRawApplication = () => {}
  const versions = new LazyVersionModel(`sequence`)
  versions.offer(rows(1))
  const failure = new Error(`authored failed load: ${h.text}`)
  let phase: `initial` | `failed` | `recovered` = `initial`
  let operations!: Parameters<SyncConfig<LazyRow>[`sync`]>[0]
  const resources = new Set<LoadSubsetOptions>()
  let failedCalls = 0
  const source = createCollection<LazyRow>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (controls) => {
        operations = controls
        controls.begin()
        for (const row of rows(1))
          controls.write({ type: `insert`, value: row })
        applied.push({ rows: rows(1) })
        controls.commit()
        controls.markReady()
        return {
          loadSubset: (request) => {
            resources.add(request)
            if (phase === `initial`) return true
            if (phase === `recovered` || h.partial) {
              controls.begin()
              for (const row of rows(phase === `recovered` ? 4 : 2))
                controls.write({
                  type: source.base.has(row.id) ? `update` : `insert`,
                  value: row,
                })
              applied.push({ rows: rows(phase === `recovered` ? 4 : 2) })
              controls.commit()
              observeRawApplication()
            }
            if (phase === `recovered`) return true
            failedCalls++
            if (failureMode === `throw`) {
              resources.delete(request)
              throw failure
            }
            return (async () => {
              for (let turn = 0; turn < h.turns; turn++) await Promise.resolve()
              throw failure
            })()
          },
          unloadSubset: (request) => {
            resources.delete(request)
          },
          cleanup: () => {
            resources.clear()
          },
        }
      },
    },
  })
  const failures: Array<unknown> = []
  const retained = new Map<string, LazyRow>()
  const graph =
    consumer === `query`
      ? createLiveQueryCollection((q) =>
          q
            .from({ row: source })
            .orderBy(({ row }) => row.rank, `asc`)
            .select(({ row }) => ({
              id: row.id,
              rank: row.rank,
              text: row.text,
            })),
        )
      : undefined
  const read = () =>
    graph
      ? graph.toArray.map(({ id, rank, text }) => ({ id, rank, text }))
      : expectedLazyRows([...retained.values()], {})
  const observe = () => {
    try {
      if (graph) checkGraphPublication(versions, read())
      else
        checkRawPublication(
          applied,
          source.toArray.map(({ id, rank, text }) => ({ id, rank, text })),
          read(),
        )
    } catch (error) {
      failures.push(error)
    }
  }
  const direct = source.subscribeChanges(
    (changes) => {
      if (consumer !== `direct`) return
      for (const change of changes) {
        if (change.type === `delete`) retained.delete(String(change.key))
        else retained.set(String(change.key), { ...change.value })
      }
      observe()
    },
    { includeInitialState: false },
  )
  observeRawApplication = () => {
    if (!graph) observe()
  }
  const graphObserver = graph?.subscribeChanges(observe, {
    includeInitialState: false,
  })
  const errors: Array<unknown> = []
  direct.on(`loadSubset:error`, ({ error }) => errors.push(error))
  const trace: Array<{
    checkpoint: string
    rows: Array<LazyRow>
    status: string
    failed: boolean
  }> = []
  const checkpoint = async (
    name: string,
    expectedGraphRows: Array<LazyRow>,
    failed: boolean,
  ) => {
    await drain()
    if (failures.length) throw failures[0]
    oracleAssertion(
      `collection-load-outcome-oracle.property.test.ts:168:toEqual`,
      () =>
        expect(read(), `load outcome law at ${name}`).toEqual(
          graph ? expectedGraphRows : expectedRaw(applied),
        ),
    )
    trace.push({
      checkpoint: name,
      rows: read().map((row) => ({ ...row })),
      status: source.status,
      failed,
    })
  }
  const truncate = () => {
    operations.begin()
    operations.truncate()
    applied.push({ truncate: true, rows: [] })
    operations.commit()
    observeRawApplication()
    if (!graph) reach(`raw-truncate-published`)
  }
  await withTestCleanup(
    async () => {
      if (graph) await graph.preload()
      else
        direct.requestSnapshot({
          where: new IR.Func(`gte`, [
            new IR.PropRef([`rank`]),
            new IR.Value(0),
          ]),
        })
      await checkpoint(`initial`, rows(1), false)
      phase = `failed`
      truncate()
      const waiter = graph
        ? graph.utils.setWindow({ limit: h.count + 1 })
        : direct.pendingTruncateReplacement
      oracleAssertion(
        `collection-load-outcome-oracle.property.test.ts:197:toBeInstanceOf`,
        () => expect(waiter).toBeInstanceOf(Promise),
      )
      const result = Promise.allSettled([waiter])
      let observedResult = await result
      let observedErrors = errors
      let observedLastError = graph
        ? graph.utils.lastSubsetError
        : direct.lastError
      // Calibration changes only the returned error observation. Production
      // still delivers its original error, rows and recovery through this driver.
      if (
        corruption?.consumer === consumer &&
        corruption.failureMode === failureMode
      ) {
        const copy = (error: unknown) =>
          error instanceof Error ? new Error(error.message) : error
        if (corruption.channel === `waiter`) {
          const settled = observedResult[0]
          observedResult = [
            settled.status === `rejected`
              ? { ...settled, reason: copy(settled.reason) }
              : settled,
          ]
        } else if (corruption.channel === `event`)
          observedErrors = errors.map(copy)
        else observedLastError = copy(observedLastError)
      }
      // ARCHITECTURE's replay failure law preserves the deciding Error object.
      // Equal messages cannot establish identity through either consumer.
      oracleAssertion(`failed replay waiter identity`, () => {
        expect(observedResult).toHaveLength(1)
        const settled = observedResult[0]
        expect(settled.status).toBe(`rejected`)
        if (settled.status === `rejected`) expect(settled.reason).toBe(failure)
      })
      oracleAssertion(
        `collection-load-outcome-oracle.property.test.ts:203:toBeGreaterThan`,
        () => expect(failedCalls).toBeGreaterThan(0),
      )
      oracleAssertion(`failed replay last error identity`, () =>
        expect(observedLastError).toBe(failure),
      )
      if (!graph)
        oracleAssertion(`failed replay error event identity`, () => {
          expect(observedErrors).toHaveLength(1)
          expect(observedErrors[0]).toBe(failure)
        })
      await checkpoint(`failed`, rows(1), true)
      reach(graph ? `failed-publication-held` : `raw-failed-source-published`)
      operations.begin()
      for (const row of rows(3))
        operations.write({
          type: source.base.has(row.id) ? `update` : `insert`,
          value: row,
        })
      applied.push({ rows: rows(3) })
      operations.commit()
      observeRawApplication()
      await checkpoint(
        graph
          ? `ordinary write cannot repair graph`
          : `ordinary raw write applies`,
        rows(1),
        true,
      )
      if (!graph) reach(`raw-ordinary-write-published`)
      phase = `recovered`
      versions.offer(rows(4))
      truncate()
      await drain()
      if (graph) await graph.utils.setWindow({ limit: h.count + 1 })
      await checkpoint(`recovered`, rows(4), false)
    },
    () => graphObserver?.unsubscribe(),
    () => direct.unsubscribe(),
    () => graph?.cleanup(),
    () => source.cleanup(),
  )
  oracleAssertion(
    `collection-load-outcome-oracle.property.test.ts:229:toBe`,
    () =>
      expect(resources.size, `load outcome law: leaked adapter resources`).toBe(
        0,
      ),
  )
  return trace
}

const convex_load_outcomeHistory = grammar
// This existing helper retains the independent reference, production lifecycle,
// comparison cuts and assertions. The native adapter only transports its judgment.
async function convex_load_outcomeJudgment(
  h: AssertionHistory<typeof convex_load_outcomeHistory>,
  reach: AssertionReach,
  corruption?: FailureCorruption,
) {
  reach.beginHistory()
  for (const consumer of [`direct`, `query`] as const) {
    const thrown = await receive(h, `throw`, consumer, reach.reach, corruption)
    const rejected = await receive(
      h,
      `reject`,
      consumer,
      reach.reach,
      corruption,
    )
    oracleAssertion(
      `collection-load-outcome-oracle.property.test.ts:242:toEqual`,
      () => expect(rejected, `throw/rejection metamorphic law`).toEqual(thrown),
    )
    reach.reach(`${consumer}-equivalence`)
  }
  reach.reach(`retry-recovers`)
}

oracleProperty({
  id: `convex.load-outcome`,
  owns: [
    'src/collection/sync.ts#CollectionSyncManager.loadSubset',
    'src/collection/sync.ts#CollectionSyncManager.callLoadSubset',
    'src/collection/subscription.ts',
    'src/query/live/collection-config-builder.ts',
  ],
  law: {
    statement: `gives throw and rejection the same public replay failure and recovery`,
    authority: `2026-10-30 raw Collection publication decision; ARCHITECTURE laws 7/9 for compiled results; the lifecycle grammar's throw/rejection contract.`,
    limits: `Controlled core source and compiled query receivers in the Convex test portfolio; no Convex SDK/backend path or initial-load equivalence.`,
  },
  histories: {
    arbitrary: convex_load_outcomeHistory,
    runs: lazyOracleBaseRuns(30),
    fixedSeeds: [20261030],
    states: [
      `direct-equivalence`,
      `query-equivalence`,
      `failed-publication-held`,
      `retry-recovers`,
      `raw-truncate-published`,
      `raw-failed-source-published`,
      `raw-ordinary-write-published`,
    ] as const,
    constructed: [
      {
        name: `existing constructive history`,
        enters: [
          `direct-equivalence`,
          `query-equivalence`,
          `failed-publication-held`,
          `retry-recovers`,
          `raw-truncate-published`,
          `raw-failed-source-published`,
          `raw-ordinary-write-published`,
        ] as const,
        build: (generated: History) => ({ ...generated, partial: false }),
      },
      {
        name: `partial writes before failed acquisition`,
        enters: [
          `direct-equivalence`,
          `query-equivalence`,
          `failed-publication-held`,
          `retry-recovers`,
          `raw-truncate-published`,
          `raw-failed-source-published`,
          `raw-ordinary-write-published`,
        ],
        build: (generated: History) => ({ ...generated, partial: true }),
      },
    ],
    fixed: [
      {
        name: `applied truncate with a failed acquisition`,
        history: { count: 1, text: ``, partial: false, turns: 1 },
      },
    ],
  },
  resolve: (generated) => ({ history: generated }),
  model: recordedAssertionJudgment,
  check: (_plan, observations, judgment) => {
    if (judgment.kind !== `pass`) return judgment
    const required = [
      `direct-equivalence`,
      `query-equivalence`,
      `failed-publication-held`,
      `retry-recovers`,
      `raw-truncate-published`,
      `raw-failed-source-published`,
      `raw-ordinary-write-published`,
    ]
    return requirePublicationReach(
      observations.map(({ checkpoint, value }) =>
        checkpoint === `reach`
          ? { checkpoint: String(value), value: true }
          : { checkpoint, value },
      ),
      judgment,
      required,
      `convex.load-outcome`,
    )
  },
  reached: (_plan, observations) =>
    observations
      .filter(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && typeof value === `string`,
      )
      .map(({ value }) => String(value)),
  calibrations: [
    // Every history exercises both consumers and outcomes. A copied error keeps
    // the same message and rows, isolating identity at each promised channel.
    ...(
      [
        { consumer: `direct`, channel: `waiter` },
        { consumer: `direct`, channel: `event` },
        { consumer: `direct`, channel: `lastError` },
        { consumer: `query`, channel: `waiter` },
        { consumer: `query`, channel: `lastError` },
      ] as const
    ).flatMap(({ consumer, channel }) =>
      ([`throw`, `reject`] as const).map((failureMode) => ({
        name: `copied ${consumer} ${failureMode} ${channel} error`,
        law: `convex.load-outcome`,
        history: { constructed: `existing constructive history` },
        driver: (
          plan: { history: History },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(`convex.load-outcome`, plan, observe, () =>
            convex_load_outcomeJudgment(
              plan.history,
              {
                beginHistory: () => {},
                reach: (state) => observe(`reach`, state),
              },
              { consumer, channel, failureMode },
            ),
          ),
      })),
    ),
    {
      name: `old raw-retention model accepts a stale fold after applied truncate`,
      law: `convex.load-outcome`,
      history: { constructed: `existing constructive history` },
      driver: (
        plan: { history: History },
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(`convex.load-outcome`, plan, observe, () => {
          const old = authoredRows(plan.history, 1)
          const legacy = new LazyVersionModel(`sequence`)
          legacy.offer(old)
          legacy.observe(old)
          observe(
            `legacy raw-retention comparison accepted stale subscriber rows`,
            true,
          )
          checkRawPublication(
            [{ rows: old }, { truncate: true, rows: [] }],
            [],
            old,
          )
        }),
    },
    {
      name: `an empty raw truncate cannot become a compiled graph publication`,
      law: `convex.load-outcome`,
      history: { constructed: `existing constructive history` },
      driver: (
        plan: { history: History },
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(`convex.load-outcome`, plan, observe, () => {
          const old = authoredRows(plan.history, 1)
          checkRawPublication(
            [{ rows: old }, { truncate: true, rows: [] }],
            [],
            [],
          )
          const graph = new LazyVersionModel(`sequence`)
          graph.offer(old)
          checkGraphPublication(graph, [])
        }),
    },
    ...[
      `raw-truncate-published`,
      `raw-failed-source-published`,
      `raw-ordinary-write-published`,
    ].map((state) => ({
      name: `missing raw receiving cut ${state}`,
      law: `convex.load-outcome`,
      history: { constructed: `existing constructive history` },
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.filter(
          ({ checkpoint, value }) => checkpoint !== `reach` || value !== state,
        ),
    })),
  ],
  driver: async (plan, observe) =>
    recordAssertionJudgment(`convex.load-outcome`, plan, observe, () =>
      convex_load_outcomeJudgment(plan.history, {
        beginHistory: () => {},
        reach: (state) => observe(`reach`, state),
      }),
    ),
  timeout: 120000,
})
