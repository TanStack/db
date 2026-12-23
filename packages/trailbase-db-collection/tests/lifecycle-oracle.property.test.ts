/**
 * # Does a TrailBase sync run publish and retire one valid row history?
 *
 * This oracle owns TrailBase's sync-run lifecycle over a controlled RecordApi
 * and native ReadableStream, checked on the Collection's rows, status,
 * reported errors, reader locks, timers and cancellations after every step.
 * It owns `src/trailbase.ts#trailBaseCollectionOptions`; its persisted-
 * hydration campaigns also own `persistedCollectionOptions`.
 *
 * ```ts
 * collection.preload()                       // → 'ready' with the listed rows only after both the list and the stream open, when eager
 *                                            // → rejects, when the subscribe or the list fails before ready
 *                                            // → keeps the rows and 'ready' and reports the Collection's error, when the stream ends uncancelled
 * createLiveQueryCollection(query).preload() // → the service rows it selects once its pages and pending events arrive, when on-demand
 * collection.cleanup()                       // → no rows, its work cancelled, and that sync run's late results ignored after a restart
 * ```
 *
 * An eager sync run needs both its list and stream before readiness. An
 * on-demand sync run does not claim an initial list. Stream events update an independent
 * key/value relation. Startup failure rejects; any later end of the stream
 * that the adapter did not cancel keeps the last rows and the `ready` status
 * and reports the Collection's `error`, because the adapter does not resubscribe.
 * A failure is that error's `cause`. Cleanup clears rows, cancels work, and fences
 * late results from prior sync runs after restart.
 *
 * A controlled RecordApi and native ReadableStream provide explicit gates for
 * subscribe, list, events, closure, parse failure, cancellation, and cleanup.
 * The same interpreter runs a fixed boundary corpus and generated one-to-three
 * sync-run histories. It compares rows, readiness, exact reports, reader locks,
 * timers, cancellations, and detached rejections after every step.
 *
 * See `ORACLE.md` for the full domain, replay commands, mutation evidence, and
 * the boundary intentionally left to service-backed tests.
 */
import { fc } from '@fast-check/vitest'
import { vi } from 'vitest'
import { createCollection, createLiveQueryCollection, eq } from '@tanstack/db'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { createStartupHost } from '../../db-adapter-conformance/tests/persisted-startup-host'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { trailBaseCollectionOptions } from '../src/trailbase'
import { observeHydrationLifecycle } from './lifecycle-hydration-driver'
import { registerHydrationLifecycle } from './lifecycle-hydration-oracle-suite'
import {
  checkLawFacts,
  createLawRecorder,
  referenceFacts,
} from './lifecycle-judgment-oracle'
import { MockRecordApi } from './mock-record-api'
import {
  deferred,
  failure,
  invalidValue,
  observe,
  sortedRows,
  source,
  turn,
} from './lifecycle-support'
import type { LawRecorder } from './lifecycle-judgment-oracle'
import type {
  ConstructedHistory,
  Observation,
} from '../../db/tests/oracle-property'

import type { Event, ListResponse } from 'trailbase'
import type { RaceRow, Row } from './lifecycle-support'

type Change = { operation: `set` | `delete`; id: number; value: number }
type Ending =
  `close` | `buffered-close` | `read-error` | `parse-error` | `cleanup`
// Each plan represents one Collection sync run and its controlled RecordApi
// work; subscription can fail before a TrailBase provider stream exists.
type SyncRunPlan =
  | {
      kind: `cancel-subscribe`
      late: `resolve` | `reject`
      cancelRejects?: boolean
    }
  | { kind: `cancel-load`; late: `resolve` | `reject` }
  | { kind: `reject-subscribe` }
  | { kind: `reject-load` }
  | {
      kind: `stream`
      changes: Array<Change>
      ending: Ending
      immediate: boolean
    }
type Scenario = {
  mode: `eager` | `on-demand`
  metadata?: `absent`
  syncRuns: Array<SyncRunPlan>
}

/**
 * Reference: rows are an independent key/value relation. Before readiness a
 * required load failure rejects startup; afterward a broken stream retains
 * the last rows and reports an error. Cleanup clears rows and retires work.
 * The model never reads adapter bookkeeping, pending transactions or caches.
 */
async function observeLifecycle(
  { mode, syncRuns, metadata }: Scenario,
  facts: LawRecorder,
  providerFault?: `list` | `set` | `buffered`,
) {
  const api = new MockRecordApi<Row>()
  let current = source()
  api.subscribe.mockImplementation(() => current.subscription.promise)
  api.list.mockImplementation(() => {
    current.listCalls++
    return current.list.promise
  })
  const allSources: Array<ReturnType<typeof source>> = []
  const retired: Array<() => void> = []
  const retiredObservations: Array<() => void> = []
  let observationEpoch = -1
  const unhandled: Array<{ epoch: number; error: unknown }> = []
  const reports: Array<{ epoch: number; args: Array<unknown> }> = []
  const expectedReports: typeof reports = []
  const reached: Array<string> = []
  const onUnhandled = (error: unknown) =>
    unhandled.push({ epoch: observationEpoch, error })
  const reported = vi.spyOn(console, `error`).mockImplementation((...args) => {
    reports.push({ epoch: observationEpoch, args })
  })
  const intervals = vi.spyOn(globalThis, `setInterval`)
  const cleared = vi.spyOn(globalThis, `clearInterval`)
  process.on(`unhandledRejection`, onUnhandled)
  const options = trailBaseCollectionOptions({
    recordApi: api,
    getKey: (row: Row) => row.id,
    syncMode: mode,
    parse: {
      value: (value) => {
        if (value === invalidValue) throw failure
        return value
      },
    },
    serialize: {},
  })
  // SyncParams.metadata is optional. A receiving wrapper may omit the whole
  // API; an advertised API must still forward its persistence field intact.
  const collection = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync: (params) => {
        facts.reach(
          metadata === `absent` ? `metadata-absent` : `metadata-present`,
        )
        return options.sync.sync({
          ...params,
          ...(metadata === `absent` ? { metadata: undefined } : {}),
        })
      },
    },
  })
  let expected = new Map<number, Row>()
  // Model entries come only from command scalars. Provider objects may be
  // changed before parse without changing any expected row.
  const providerRow = (
    id: number,
    value: number,
    cut?: typeof providerFault,
  ) => {
    const row = { id, value }
    if (providerFault !== undefined && providerFault === cut) row.value += 1000
    return row
  }
  const publicRows = () =>
    Array.from(collection.values(), ({ id, value }) => ({ id, value })).sort(
      (a, b) => a.id - b.id,
    )
  const recordRows = () =>
    facts.equal(
      JSON.stringify({ mode, reached }),
      publicRows(),
      [...expected.values()].sort((a, b) => a.id - b.id),
    )
  const recordTimers = () => {
    // Quantify over allocations, including implementations that need no timer.
    // Keep identity checks below for every timer that was actually allocated.
    facts.equal(
      `unreleased timers`,
      intervals.mock.results.filter(
        (timer) =>
          timer.type === `return` &&
          !cleared.mock.calls.some(([handle]) => handle === timer.value),
      ).length,
      0,
    )
    for (const timer of intervals.mock.results) {
      if (timer.type === `return`)
        facts.calledWith('cleared', cleared, timer.value)
    }
  }
  const recordReports = () => {
    facts.diagnostics('reports', reports, expectedReports)
    facts.diagnostics('unhandled', unhandled, [])
  }
  const flushRetired = async () => {
    retired.splice(0).forEach((settle) => settle())
    await turn()
    recordRows()
    retiredObservations.forEach((recordRetired) => recordRetired())
    recordReports()
  }
  const failures: Array<unknown> = []
  try {
    for (const [epoch, plan] of syncRuns.entries()) {
      current = source()
      const active = current
      allSources.push(active)
      expected = new Map()
      observationEpoch = epoch
      reached.push(`${epoch}:subscribe-pending`)
      collection.startSyncImmediate()
      const preload = observe(collection.preload())
      await turn()
      facts.calls('api.subscribe', api.subscribe, epoch + 1)
      facts.equal('collection.status', collection.status, `loading`)
      facts.equal('preload.result', preload.result, `pending`)
      recordRows()

      if (plan.kind === `cancel-subscribe`) {
        reached.push(`${epoch}:cancel-subscribe`)
        if (plan.cancelRejects)
          active.cancel.mockRejectedValue(new Error(`retired cancel failure`))
        await collection.cleanup()
        facts.reach(`cleanup-during-subscribe`)
        facts.equal('preload.result', preload.result, `rejected`)
        facts.errorName('preload.error', preload.error, `AbortError`)
        const retiredError = preload.error
        retired.push(() =>
          plan.late === `resolve`
            ? active.subscription.resolve(active.stream)
            : active.subscription.reject(failure),
        )
        retiredObservations.push(() => {
          facts.equal('preload.result', preload.result, `rejected`)
          facts.same('preload.error', preload.error, retiredError)
          facts.equal('active.stream.locked', active.stream.locked, false)
          facts.calls(
            'active.cancel',
            active.cancel,
            plan.late === `resolve` ? 1 : 0,
          )
        })
      } else if (plan.kind === `reject-subscribe`) {
        active.subscription.reject(failure)
        await turn()
        facts.reach(`subscribe-rejected`)
        facts.equal('preload.result', preload.result, `rejected`)
        facts.same('preload.error', preload.error, failure)
        facts.equal('collection.status', collection.status, `error`)
        facts.equal('active.listCalls', active.listCalls, 0)
        await collection.cleanup()
      } else {
        active.subscription.resolve(active.stream)
        await turn()
        const load =
          mode === `eager`
            ? preload
            : observe(Promise.resolve(collection._sync.loadSubset({})))
        await turn()
        facts.equal('active.listCalls', active.listCalls, 1)
        reached.push(`${epoch}:list-pending`)
        facts.equal('load.result', load.result, `pending`)
        facts.equal(
          'preload.result',
          preload.result,
          mode === `eager` ? `pending` : `fulfilled`,
        )

        if (plan.kind === `cancel-load`) {
          reached.push(`${epoch}:cancel-load`)
          await collection.cleanup()
          facts.reach(`cleanup-during-list`)
          facts.equal(
            'preload.result',
            preload.result,
            mode === `eager` ? `rejected` : `fulfilled`,
          )
          if (mode === `eager`)
            facts.errorName('preload.error', preload.error, `AbortError`)
          else facts.equal('load.result', load.result, `pending`)
          const retiredError = preload.error
          retired.push(() =>
            plan.late === `resolve`
              ? active.list.resolve({ records: [{ id: 99, value: epoch }] })
              : active.list.reject(failure),
          )
          retiredObservations.push(() => {
            facts.equal(
              'preload.result',
              preload.result,
              mode === `eager` ? `rejected` : `fulfilled`,
            )
            facts.same('preload.error', preload.error, retiredError)
            // This is the adapter's direct subset promise, not an unfinished
            // initial preload: canceled I/O settles as a no-op after delivery.
            facts.equal(
              'load.result',
              load.result,
              mode === `eager` ? `rejected` : `fulfilled`,
            )
            facts.equal('active.stream.locked', active.stream.locked, false)
            facts.calls('active.cancel', active.cancel, 1)
          })
        } else if (plan.kind === `reject-load`) {
          active.list.reject(failure)
          await turn()
          facts.reach(`list-rejected`)
          facts.equal('load.result', load.result, `rejected`)
          facts.same('load.error', load.error, failure)
          facts.equal(
            'collection.status',
            collection.status,
            mode === `eager` ? `error` : `ready`,
          )
          recordRows()
          await collection.cleanup()
        } else {
          active.list.resolve({ records: [providerRow(0, epoch, `list`)] })
          expected.set(0, { id: 0, value: epoch })
          await turn()
          reached.push(`${epoch}:list-delivered`)
          facts.equal('load.result', load.result, `fulfilled`)
          facts.equal('preload.result', preload.result, `fulfilled`)
          facts.equal('collection.status', collection.status, `ready`)
          recordRows()

          // Old subscribe/list work finishes only once the replacement owns
          // a live stream and baseline, not merely after the old cleanup.
          if (retired.length > 0)
            facts.reach(`replacement-before-retired-delivery`)
          await flushRetired()
          facts.equal('active.stream.locked', active.stream.locked, true)
          facts.calls('active.cancel', active.cancel, 0)

          for (const change of plan.changes) {
            const previous = expected.get(change.id)
            if (change.operation === `delete`) {
              if (!previous) continue // Only issue legal deletes from the model.
              active.controller.enqueue({
                Delete: providerRow(change.id, previous.value),
              })
              expected.delete(change.id)
            } else {
              const row = providerRow(change.id, change.value, `set`)
              active.controller.enqueue(
                previous ? { Update: row } : { Insert: row },
              )
              expected.set(change.id, { id: change.id, value: change.value })
            }
            await turn()
            reached.push(`${epoch}:${change.operation}:${change.id}`)
            recordRows()
            facts.equal('collection.status', collection.status, `ready`)
          }

          if (plan.ending === `buffered-close`) {
            for (const id of [10, 11]) {
              const row = providerRow(id, epoch, `buffered`)
              active.controller.enqueue({ Insert: row })
              expected.set(id, { id, value: epoch })
            }
          }
          if (plan.ending === `close` || plan.ending === `buffered-close`)
            active.controller.close()
          if (plan.ending === `read-error`) active.controller.error(failure)
          if (plan.ending === `parse-error`)
            active.controller.enqueue({
              Insert: { id: 12, value: invalidValue },
            })
          if (plan.immediate || plan.ending === `cleanup`) {
            await collection.cleanup()
            expected.clear()
          }
          await turn()
          reached.push(`${epoch}:${plan.ending}:immediate=${plan.immediate}`)
          facts.reach(`stream-${plan.ending}`)
          if (plan.immediate) facts.reach(`stream-immediate-cleanup`)
          recordRows()
          facts.equal('active.stream.locked', active.stream.locked, false)
          recordTimers()
          const isFailure =
            plan.ending === `read-error` || plan.ending === `parse-error`
          if (!plan.immediate && plan.ending !== `cleanup`) {
            facts.health(
              `${epoch}:${plan.ending} error`,
              collection.health,
              true,
              isFailure ? failure : undefined,
            )
          }
          recordReports()
          if (plan.ending === `cleanup` || plan.ending === `parse-error`)
            facts.calls('active.cancel', active.cancel, 1)
          if (!plan.immediate && plan.ending !== `cleanup`)
            facts.equal('collection.status', collection.status, `ready`)
          await collection.cleanup()
        }
      }
      expected.clear()
      await turn()
      recordRows()
      facts.equal('collection.status', collection.status, `cleaned-up`)
      recordReports()
      recordTimers()
    }
    await flushRetired()
    for (const active of allSources)
      facts.equal('active.stream.locked', active.stream.locked, false)
  } catch (error) {
    failures.push(error)
  } finally {
    try {
      await collection.cleanup()
    } catch (error) {
      failures.push(error)
    }
    // Release all controlled gates even when a mutant fails an early assertion.
    for (const active of allSources) {
      active.subscription.resolve(active.stream)
      active.list.resolve({ records: [] })
    }
    await turn()
    try {
      recordReports()
      recordTimers()
      for (const active of allSources)
        facts.equal('active.stream.locked', active.stream.locked, false)
    } catch (error) {
      failures.push(error)
    }
    process.off(`unhandledRejection`, onUnhandled)
    reported.mockRestore()
    intervals.mockRestore()
    cleared.mockRestore()
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1)
    throw new AggregateError(failures, `Lifecycle or cleanup failed`, {
      cause: failures[0],
    })
}

const changeArb = fc.record({
  operation: fc.constantFrom<Change[`operation`]>(`set`, `delete`),
  id: fc.integer({ min: 0, max: 3 }),
  value: fc.integer({ min: -20, max: 20 }),
})
const syncRunArb: fc.Arbitrary<SyncRunPlan> = fc.oneof(
  fc.record(
    {
      kind: fc.constant(`cancel-subscribe` as const),
      late: fc.constantFrom(`resolve` as const, `reject` as const),
      cancelRejects: fc.boolean(),
    },
    { requiredKeys: [`kind`, `late`] },
  ),
  fc.record({
    kind: fc.constant(`cancel-load` as const),
    late: fc.constantFrom(`resolve` as const, `reject` as const),
  }),
  fc.record({
    kind: fc.constantFrom(`reject-subscribe` as const, `reject-load` as const),
  }),
  fc.record({
    kind: fc.constant(`stream` as const),
    changes: fc.array(changeArb, { maxLength: 8 }),
    ending: fc.constantFrom<Ending>(
      `close`,
      `buffered-close`,
      `read-error`,
      `parse-error`,
      `cleanup`,
    ),
    immediate: fc.boolean(),
  }),
)
const scenarioArb = fc.record(
  {
    metadata: fc.option(fc.constant(`absent` as const), { nil: undefined }),
    mode: fc.constantFrom(`eager` as const, `on-demand` as const),
    syncRuns: fc.array(syncRunArb, {
      minLength: 1,
      maxLength: 3,
    }),
  },
  { requiredKeys: [`mode`, `syncRuns`] },
)
const live = (ending: Ending, immediate = false): SyncRunPlan => ({
  kind: `stream`,
  ending,
  immediate,
  changes: [
    { operation: `set`, id: 1, value: 3 },
    { operation: `set`, id: 1, value: 4 },
    { operation: `delete`, id: 1, value: 0 },
  ],
})

// Fixed witnesses ensure every lifecycle boundary is exercised, independently
// of the random distribution. The same interpreter runs corpus and fuzz cases.
const corpus: Array<{
  name: string
  syncRuns: Array<SyncRunPlan>
}> = [
  ...(
    [`close`, `buffered-close`, `read-error`, `parse-error`, `cleanup`] as const
  ).flatMap((ending) =>
    [false, true].map((immediate) => ({
      name: `${ending}, immediate=${immediate}`,
      syncRuns: [live(ending, immediate)],
    })),
  ),
  ...([`cancel-subscribe`, `cancel-load`] as const).flatMap((kind) =>
    ([`resolve`, `reject`] as const).map((late) => ({
      name: `${kind}, stale ${late} after restart`,
      syncRuns: [{ kind, late }, live(`close`)],
    })),
  ),
  ...([`reject-subscribe`, `reject-load`] as const).map((kind) => ({
    name: kind,
    syncRuns: [{ kind }, live(`close`)],
  })),
]

/**
 * ## Does an early on-demand load wait for the change listener?
 *
 * Law: an on-demand load that arrives before the change listener runs must not
 * fetch until `start` reports that the listener runs or cannot start. Since
 * #2115 a live query is ready when its subset load settles, so this ordering
 * is what keeps readiness after the subscription and keeps a change that the
 * service commits before the subscription. The wait still answers its caller:
 * an abort rejects it with `AbortError`, cleanup ends it quietly, and a listener
 * that cannot start rejects it with that failure instead of fetching.
 *
 * Reference: a small service holds rows by key. `list` answers from the rows
 * at the moment it is called; a change reaches only the subscriptions that
 * exist when the change commits. The model predicts the list calls, the load
 * or query outcome, and the rows at first ready from the plan alone. It never
 * reads adapter state.
 *
 * Grammar (exhaustive, 16 histories): the subscription outcome is `listen`,
 * `subscribe-rejects`, `reader-fails` (the resolved stream is already locked),
 * `abort`, or `cleanup`; a service change before the subscription is present
 * or absent; the consumer is a real live query over the source, or the core
 * subset boundary with an abort signal. `abort` and `cleanup` use the subset
 * boundary, because a live query does not expose its demand's settlement.
 *
 * Checkpoints: after the demand is issued, after the service change, after the
 * subscription outcome, and, for `listen`, after a later change through the
 * listener. Each compares list calls, load or query state, collection status,
 * first-ready rows, and current rows.
 */
type EarlyRow = { id: number; data: string }
type EarlyOutcome =
  `listen` | `subscribe-rejects` | `reader-fails` | `abort` | `cleanup`
type EarlyDemandPlan = {
  outcome: EarlyOutcome
  serviceChange: boolean
  consumer: `live-query` | `subset`
}

const earlyServiceRows: Array<EarlyRow> = [
  { id: 1, data: `visible` },
  { id: 2, data: `visible` },
]

// The rows the query's filter selects from a service snapshot.
const visibleIds = (rows: Iterable<EarlyRow>) =>
  [...rows]
    .filter((row) => row.data === `visible`)
    .map((row) => row.id)
    .sort((a, b) => a - b)

function expectedEarlyDemand(plan: EarlyDemandPlan) {
  const service = new Map(earlyServiceRows.map((row) => [row.id, row]))
  if (plan.serviceChange) service.set(1, { id: 1, data: `hidden` })
  const failed =
    plan.outcome === `subscribe-rejects` || plan.outcome === `reader-fails`
  return {
    // Nothing may fetch before the listener runs.
    waiting: { listCalls: 0, settled: false },
    afterOutcome: {
      listCalls: plan.outcome === `listen` ? 1 : 0,
      status:
        plan.outcome === `cleanup`
          ? `cleaned-up`
          : failed
            ? `error`
            : plan.outcome === `abort`
              ? `loading`
              : `ready`,
      load:
        plan.outcome === `listen` || plan.outcome === `cleanup`
          ? `fulfilled`
          : `rejected`,
      abortError: plan.outcome === `abort`,
      // The list runs after the subscription, so it sees the service change.
      firstReadyRows:
        plan.outcome === `listen` ? visibleIds(service.values()) : undefined,
    },
    // A later change reaches the established listener.
    afterLaterChange:
      plan.outcome === `listen`
        ? visibleIds(
            [...service.values()].map((row) =>
              row.id === 2 ? { id: 2, data: `hidden` } : row,
            ),
          )
        : undefined,
  }
}

async function observeEarlyDemand(plan: EarlyDemandPlan, facts: LawRecorder) {
  const expected = expectedEarlyDemand(plan)
  const service = new Map(earlyServiceRows.map((row) => [row.id, row]))
  const listeners: Array<WritableStreamDefaultWriter<Event>> = []
  const subscription = deferred<ReadableStream<Event>>()
  let listCalls = 0
  const api = new MockRecordApi<EarlyRow>()
  api.subscribe.mockImplementation(() => subscription.promise)
  api.list.mockImplementation(() => {
    listCalls++
    return Promise.resolve({ records: [...service.values()] })
  })
  const commit = (row: EarlyRow) => {
    service.set(row.id, row)
    for (const writer of listeners) void writer.write({ Update: row })
  }
  const reported = vi.spyOn(console, `error`).mockImplementation(() => {})
  const collection = createCollection(
    trailBaseCollectionOptions({
      recordApi: api,
      getKey: (row: EarlyRow) => row.id,
      syncMode: `on-demand`,
      startSync: true,
      parse: {},
      serialize: {},
    }),
  )
  const query =
    plan.consumer === `live-query`
      ? createLiveQueryCollection((q) =>
          q
            .from({ row: collection })
            .where(({ row }) => eq(row.data, `visible`)),
        )
      : undefined
  let firstReadyRows: Array<number> | undefined
  query?.onFirstReady(() => {
    firstReadyRows = query.toArray.map((row) => row.id).sort((a, b) => a - b)
  })
  const controller = new AbortController()
  const consumer = observe(
    query
      ? query.preload()
      : Promise.resolve(
          collection._sync.loadSubset({ signal: controller.signal } as never),
        ),
  )
  const state = () =>
    consumer.result === `pending`
      ? { listCalls, settled: false }
      : { listCalls, settled: true }
  const trace = JSON.stringify(plan)

  try {
    await turn()
    facts.equal(`${trace} waiting`, state(), expected.waiting)
    if (plan.serviceChange) {
      commit({ id: 1, data: `hidden` })
      await turn()
      facts.equal(`${trace} after service change`, state(), expected.waiting)
    }

    if (plan.outcome === `listen`) {
      const stream = new TransformStream<Event>()
      listeners.push(stream.writable.getWriter())
      subscription.resolve(stream.readable)
    } else if (plan.outcome === `subscribe-rejects`) {
      subscription.reject(failure)
    } else if (plan.outcome === `reader-fails`) {
      const locked = new TransformStream<Event>().readable
      locked.getReader()
      subscription.resolve(locked)
    } else if (plan.outcome === `abort`) {
      controller.abort()
    } else {
      await collection.cleanup()
    }
    await turn()
    await turn()

    const after = expected.afterOutcome
    facts.equal(`${trace} list calls`, listCalls, after.listCalls)
    facts.equal(`${trace} status`, collection.status, after.status)
    if (query) {
      facts.equal(`${trace} query preload`, consumer.result, after.load)
      facts.equal(
        `${trace} first-ready rows`,
        firstReadyRows,
        after.firstReadyRows,
      )
    } else {
      facts.equal(`${trace} load`, consumer.result, after.load)
      if (after.abortError)
        facts.errorName(`${trace} abort`, consumer.error, `AbortError`)
      else if (after.load === `rejected`)
        facts.defined(`${trace} failure`, consumer.error)
    }

    if (expected.afterLaterChange && query) {
      commit({ id: 2, data: `hidden` })
      await turn()
      facts.equal(
        `${trace} after a later change`,
        query.toArray.map((row) => row.id).sort((a, b) => a - b),
        expected.afterLaterChange,
      )
    }

    // Late subscription work after abort or cleanup must not fetch.
    if (plan.outcome === `abort` || plan.outcome === `cleanup`) {
      subscription.resolve(new TransformStream<Event>().readable)
      await turn()
      facts.equal(`${trace} late list calls`, listCalls, 0)
    }
  } finally {
    subscription.resolve(new TransformStream<Event>().readable)
    await query?.cleanup()
    await collection.cleanup()
    for (const writer of listeners) void writer.close().catch(() => undefined)
    await turn()
    reported.mockRestore()
  }
}

const earlyDemandPlans: Array<EarlyDemandPlan> = (
  [`listen`, `subscribe-rejects`, `reader-fails`, `abort`, `cleanup`] as const
).flatMap((outcome) =>
  [false, true].flatMap((serviceChange) =>
    (outcome === `abort` || outcome === `cleanup`
      ? ([`subset`] as const)
      : ([`live-query`, `subset`] as const)
    ).map((consumer) => ({ outcome, serviceChange, consumer })),
  ),
)

/**
 * ## Does a fetched page keep a newer change that the listener applied?
 *
 * Law: once a page and every change event for its rows have arrived, the
 * Collection's rows equal the service's rows. The listener runs before every
 * fetch, so a change that commits while a page is in flight reaches the
 * Collection as an event. The page was read before that change, so applying it
 * afterward must not return a changed row to its old value or bring a deleted
 * row back.
 *
 * Reference: a service holds rows by key. `list` captures a snapshot when it is
 * called and answers later, when the history releases it; a change commits to
 * the service and is delivered at once to the established listener. The model
 * predicts the Collection's rows from the service alone: after the page
 * settles they equal the service at that moment, and after every step they
 * equal it again. It never reads adapter state.
 *
 * Grammar (exhaustive, 28 histories): the mode is eager startup or an
 * on-demand load; the change updates an existing row, deletes it, inserts a
 * new row, or inserts a new row and then updates it; the change commits
 * before the list call (on-demand only, since an eager list starts as soon as
 * the listener runs), while the page is in flight, or after the page applies.
 * A change committed before the list call is part of the page's snapshot, but
 * its events can still be in transit: they reach the listener at once, while
 * the page is in flight, or only after the page applies.
 *
 * Checkpoints: after the page settles, and after the last event. Each
 * compares the Collection's rows with the service once every event for a row
 * has arrived. A later change to another row then checks that the listener
 * is still alive. An older event delivered after a newer page can show its
 * older value until the newer event that follows it arrives; the adapter has
 * no row version to order an event against a page, so the page-event grammar only checks a
 * row once all of its events have arrived.
 */
type RacePlan = {
  mode: `eager` | `on-demand`
  change: `update` | `delete` | `insert` | `insert-then-update`
  timing: `before-list` | `during-fetch` | `after-page`
  // When a change committed before the list call reaches the listener.
  delivery?: `at-once` | `during-fetch` | `after-page`
}

const raceServiceRows: Array<RaceRow> = [
  { id: 1, data: `v1` },
  { id: 2, data: `v1` },
]

function raceChange(change: RacePlan[`change`]): {
  events: Array<Event>
  apply: (rows: Map<number, RaceRow>) => void
} {
  if (change === `update`) {
    const row = { id: 1, data: `v2` }
    return { events: [{ Update: row }], apply: (rows) => rows.set(1, row) }
  }
  if (change === `delete`) {
    const row = { id: 1, data: `v1` }
    return { events: [{ Delete: row }], apply: (rows) => rows.delete(1) }
  }
  const inserted = { id: 3, data: `v1` }
  if (change === `insert`)
    return {
      events: [{ Insert: inserted }],
      apply: (rows) => rows.set(3, inserted),
    }
  const updated = { id: 3, data: `v2` }
  return {
    events: [{ Insert: inserted }, { Update: updated }],
    apply: (rows) => rows.set(3, updated),
  }
}

async function observePageEventRace(plan: RacePlan, facts: LawRecorder) {
  const service = new Map(raceServiceRows.map((row) => [row.id, row]))
  const { events, apply } = raceChange(plan.change)
  const stream = new TransformStream<Event>()
  const listener = stream.writable.getWriter()
  const page = deferred<ListResponse<RaceRow>>()
  let snapshot: Array<RaceRow> | undefined
  const api = new MockRecordApi<RaceRow>()
  api.subscribe.mockImplementation(() => Promise.resolve(stream.readable))
  api.list.mockImplementation(() => {
    snapshot = [...service.values()]
    return page.promise
  })
  // A write rejects once the adapter has torn its stream down.
  let listenerGone = false
  const send = async (event: Event) => {
    await listener.write(event).catch(() => {
      listenerGone = true
    })
    await turn()
  }
  const deliverEvents = async () => {
    for (const event of events) await send(event)
  }
  const commitChange = async () => {
    apply(service)
    await deliverEvents()
  }
  const delivery = plan.timing === `before-list` ? plan.delivery : undefined
  const collection = createCollection(
    trailBaseCollectionOptions({
      recordApi: api,
      getKey: (row: RaceRow) => row.id,
      syncMode: plan.mode,
      startSync: true,
      parse: {},
      serialize: {},
    }),
  )
  const rows = () => sortedRows(collection.toArray)
  const trace = JSON.stringify(plan)

  try {
    await turn()
    if (plan.timing === `before-list`) {
      apply(service)
      if (delivery === `at-once`) await deliverEvents()
    }
    const settled = observe(
      plan.mode === `eager`
        ? collection.preload()
        : Promise.resolve(collection._sync.loadSubset({})),
    )
    await turn()
    facts.defined(`${trace} list called`, snapshot)
    if (plan.timing === `during-fetch`) await commitChange()
    if (delivery === `during-fetch`) await deliverEvents()
    page.resolve({ records: snapshot! })
    await turn()
    await turn()
    facts.equal(`${trace} page settled`, settled.result, `fulfilled`)
    if (delivery !== `after-page`)
      facts.equal(
        `${trace} rows after the page`,
        rows(),
        sortedRows(service.values()),
      )

    if (plan.timing === `after-page`) await commitChange()
    if (delivery === `after-page`) await deliverEvents()
    facts.equal(
      `${trace} rows after the last event`,
      rows(),
      sortedRows(service.values()),
    )

    // The listener is still alive: a later change to another row arrives.
    const later = { id: 2, data: `later` }
    service.set(2, later)
    await send({ Update: later })
    facts.equal(`${trace} listener torn down`, listenerGone, false)
    facts.equal(
      `${trace} rows after a later change`,
      rows(),
      sortedRows(service.values()),
    )
  } finally {
    page.resolve({ records: [] })
    await collection.cleanup()
    void listener.close().catch(() => undefined)
    await turn()
  }
}

const racePlans: Array<RacePlan> = ([`eager`, `on-demand`] as const).flatMap(
  (mode) =>
    ([`update`, `delete`, `insert`, `insert-then-update`] as const).flatMap(
      (change) =>
        (mode === `eager`
          ? ([`during-fetch`, `after-page`] as const)
          : ([`before-list`, `during-fetch`, `after-page`] as const)
        ).flatMap((timing): Array<RacePlan> =>
          timing === `before-list`
            ? ([`at-once`, `during-fetch`, `after-page`] as const).map(
                (delivery) => ({ mode, change, timing, delivery }),
              )
            : [{ mode, change, timing }],
        ),
    ),
)

/**
 * ## Does a page converge while a user mutation holds sync commits?
 *
 * Law: the same convergence law as above, and a page never fails a load for
 * an older event that core has accepted but not yet shown. A TrailBase
 * mutation handler waits for its own change event, so core holds every sync
 * commit while that mutation persists. An accepted event is then part of the
 * pending synced state but not of the visible rows.
 *
 * Reference: the service model above. A user mutation updates row 2; its
 * request and its own change event arrive only when the history releases them.
 * The prediction ignores the mutation's timing for the other rows: once every
 * page, event, and the mutation have settled, the Collection equals the
 * service, and the on-demand load is fulfilled.
 *
 * Grammar (exhaustive, 4 histories): a mutation persists during the page or
 * no mutation runs; the older event before the list call inserts a new row or
 * updates an existing one, and the page lists a newer value whose event is
 * still in transit.
 *
 * A first load establishes the service's base rows before the history starts.
 *
 * Checkpoints: after the page settles, the load is pending while the mutation
 * holds commits and fulfilled otherwise; it never rejects. After the newer
 * event and the mutation settle, the load is fulfilled and the rows equal the
 * service.
 */
type HeldPlan = {
  held: boolean
  change: `insert` | `update`
}

async function observeHeldPage(plan: HeldPlan, facts: LawRecorder) {
  const id = plan.change === `insert` ? 3 : 1
  const service = new Map(raceServiceRows.map((row) => [row.id, row]))
  const stream = new TransformStream<Event>()
  const listener = stream.writable.getWriter()
  const page = deferred<ListResponse<RaceRow>>()
  const userRequest = deferred<void>()
  let snapshot: Array<RaceRow> | undefined
  const api = new MockRecordApi<RaceRow>()
  api.subscribe.mockImplementation(() => Promise.resolve(stream.readable))
  // The first list loads the base rows; the second is the page under test.
  let lists = 0
  api.list.mockImplementation(() => {
    if (lists++ === 0)
      return Promise.resolve({ records: [...service.values()] })
    snapshot = [...service.values()]
    return page.promise
  })
  api.update.mockImplementation(() => userRequest.promise)
  const deliver = async (event: Event) => {
    await listener.write(event)
    await turn()
  }
  const collection = createCollection(
    trailBaseCollectionOptions({
      recordApi: api,
      getKey: (row: RaceRow) => row.id,
      syncMode: `on-demand`,
      startSync: true,
      parse: {},
      serialize: {},
    }),
  )
  const rows = () => sortedRows(collection.toArray)
  const trace = JSON.stringify(plan)

  try {
    await turn()
    await collection._sync.loadSubset({})
    await turn()
    let mutation: ReturnType<typeof observe> | undefined
    if (plan.held) {
      mutation = observe(
        collection
          .update(2, (draft) => {
            draft.data = `local`
          })
          .when(`settled`),
      )
      await turn()
    }
    const older = { id, data: `older` }
    service.set(id, older)
    await deliver(
      plan.change === `insert` ? { Insert: older } : { Update: older },
    )
    const newer = { id, data: `newer` }
    service.set(id, newer)

    const settled = observe(Promise.resolve(collection._sync.loadSubset({})))
    await turn()
    facts.defined(`${trace} list called`, snapshot)
    page.resolve({ records: snapshot! })
    await turn()
    await turn()
    // Held commits apply only when the mutation settles, and a load waits
    // until its rows are visible. It must not fail in the meantime.
    facts.equal(
      `${trace} load after the page`,
      settled.result,
      plan.held ? `pending` : `fulfilled`,
    )

    await deliver({ Update: newer })
    if (mutation) {
      const confirmed = { id: 2, data: `local` }
      service.set(2, confirmed)
      userRequest.resolve()
      await turn()
      await deliver({ Update: confirmed })
      await turn()
      facts.equal(`${trace} mutation persisted`, mutation.result, `fulfilled`)
    }
    facts.equal(
      `${trace} load after everything settles`,
      settled.result,
      `fulfilled`,
    )
    facts.equal(
      `${trace} rows after everything settles`,
      rows(),
      sortedRows(service.values()),
    )
  } finally {
    page.resolve({ records: [] })
    userRequest.resolve()
    await collection.cleanup()
    void listener.close().catch(() => undefined)
    await turn()
  }
}

const heldPlans: Array<HeldPlan> = [true, false].flatMap((held) =>
  ([`insert`, `update`] as const).map((change) => ({ held, change })),
)

/**
 * ## What happens after the change stream ends?
 *
 * Law (the adapter's current contract, `ORACLE.md`): the adapter subscribes
 * once per sync run and does not resubscribe. After the stream ends, the
 * Collection keeps its rows and stays ready, a later service change does not
 * reach it, and a later on-demand load does not wait for a new subscription.
 * The load lists the service's current rows. Because the sync adapter stops
 * receiving changes, it reports the Collection's `error`, so an application can
 * see that the rows can grow stale; only a reload or restart subscribes again. This
 * stream-end grammar makes that limit executable; reconnecting is left to the TrailBase
 * provider, and the grammar does not claim the limit is the right product
 * behavior.
 *
 * Reference: the same service model. The prediction after the stream ends is
 * the rows that the last delivered event or page established.
 *
 * Grammar (exhaustive, 2 histories): the stream closes gracefully or fails
 * with a read error after the first page applies; then the service changes a
 * row, and an on-demand load runs. The stream-end grammar covers one stream end followed by
 * one change and one load. It does not cover several later loads, a page in
 * flight when the stream ends, or cleanup between them.
 *
 * Checkpoints: after the stream ends, after the service change, and after the
 * later load. Each compares rows, status, and subscribe calls. After the end,
 * The Collection's `error` stays, and nothing clears it in this sync run.
 */
async function observeStreamEnd(
  ending: `close` | `read-error`,
  facts: LawRecorder,
) {
  const service = new Map(raceServiceRows.map((row) => [row.id, row]))
  let controller!: ReadableStreamDefaultController<Event>
  const stream = new ReadableStream<Event>({
    start(value) {
      controller = value
    },
  })
  const api = new MockRecordApi<RaceRow>()
  api.subscribe.mockImplementation(() => Promise.resolve(stream))
  api.list.mockImplementation(() =>
    Promise.resolve({ records: [...service.values()] }),
  )
  const reported = vi.spyOn(console, `error`).mockImplementation(() => {})
  const collection = createCollection(
    trailBaseCollectionOptions({
      recordApi: api,
      getKey: (row: RaceRow) => row.id,
      syncMode: `on-demand`,
      startSync: true,
      parse: {},
      serialize: {},
    }),
  )
  const rows = () => sortedRows(collection.toArray)

  try {
    await turn()
    await collection._sync.loadSubset({})
    await turn()
    const established = sortedRows(service.values())
    facts.equal(`${ending} first page`, rows(), established)

    if (ending === `close`) controller.close()
    else controller.error(failure)
    await turn()
    facts.equal(`${ending} status after the end`, collection.status, `ready`)
    facts.equal(`${ending} rows after the end`, rows(), established)
    facts.health(`${ending} error after the end`, collection.health, false)

    service.set(1, { id: 1, data: `v2` })
    await turn()
    facts.equal(
      `${ending} a later change is not delivered`,
      rows(),
      established,
    )

    await collection._sync.loadSubset({ limit: 10 } as never)
    await turn()
    facts.calls(`${ending} subscribe calls`, api.subscribe, 1)
    facts.equal(
      `${ending} a later load lists current rows`,
      rows(),
      sortedRows(service.values()),
    )
    facts.health(`${ending} error after the load`, collection.health, false)
  } finally {
    await collection.cleanup()
    reported.mockRestore()
  }
}

/**
 * ## Do several pages, several changes, and overlapping loads still converge?
 *
 * Law: the same one as the page-event grammar. Once every page and every change
 * event for a row have arrived, the Collection holds the service's current
 * value for that row, or no row if the service deleted it. Between steps, a
 * row that a change event touched never returns to an older value.
 *
 * Reference: the service holds 258 rows, so a full load reads two pages of
 * 256. Each `list` call captures the service at the moment it is called and
 * answers only when the history releases it. With cursor paging, a page
 * returns the rows after the previous page's last key; with offset paging, it
 * returns rows by position from the requested offset. A change commits to the
 * service at once; its event reaches the established listener at once or
 * stays in transit until a later `deliver` step or the drain, in commit order.
 * A page can therefore apply a newer value before an older event arrives.
 * The model records
 * which keys the service returned and which keys changed, and predicts the
 * Collection from the service's current rows for those keys. It never reads
 * adapter state.
 *
 * Grammar (generated): one or two on-demand loads, the second starting at
 * once or after a step; cursor or offset paging; up to four changes among
 * page releases, each an insert, update, or delete of a key on the first
 * page, the second page, or a new key, delivered at once or later. Offset
 * paging takes updates only,
 * because an insert or delete between pages moves rows across a position
 * boundary at the service, not in the adapter. An eager load cannot overlap
 * an on-demand one: an eager source has no subset loader.
 *
 * Checkpoints: after every step, every changed key with no event in transit
 * holds the service's value; after the history drains (every page, then every
 * event in transit), every returned or changed key does, and a later change
 * still reaches the listener.
 */
type PagingMode = `cursor` | `offset`
type PageStep =
  | { kind: `release`; load: 0 | 1 }
  | {
      kind: `change`
      id: 1 | 258 | 300
      operation: `set` | `delete`
      delivery: `now` | `later`
    }
  | { kind: `deliver` }
  | { kind: `start-second` }
type PageHistory = {
  paging: PagingMode
  loads: 1 | 2
  secondAtOnce: boolean
  steps: Array<PageStep>
}

const pageServiceSize = 258

// Normalize only grammar constraints. This is also the old arbitrary's mapping;
// the inverse below accepts each normalized history as its own legal preimage.
function normalizePage(h: PageHistory): PageHistory {
  let changes = 0
  return {
    ...h,
    steps: h.steps.slice(0, 10).filter((step) => {
      if (step.kind !== `change`) return true
      if (
        changes >= 4 ||
        (h.paging === `offset` &&
          (step.operation === `delete` || step.id === 300))
      )
        return false
      changes++
      return true
    }),
  }
}

const pageHistoryArb: fc.Arbitrary<PageHistory> = fc
  .record({
    paging: fc.constantFrom<PagingMode>(`cursor`, `offset`),
    loads: fc.constantFrom<1 | 2>(1, 2),
    secondAtOnce: fc.boolean(),
    steps: fc.array(
      fc.oneof(
        fc.record({
          kind: fc.constant(`release` as const),
          load: fc.constantFrom<0 | 1>(0, 1),
        }),
        fc.record({
          kind: fc.constant(`change` as const),
          id: fc.constantFrom<1 | 258 | 300>(1, 258, 300),
          operation: fc.constantFrom<`set` | `delete`>(`set`, `delete`),
          delivery: fc.constantFrom<`now` | `later`>(`now`, `later`),
        }),
        fc.record({ kind: fc.constant(`deliver` as const) }),
        fc.record({ kind: fc.constant(`start-second` as const) }),
      ),
      { maxLength: 10 },
    ),
  })
  .map(normalizePage, (value) => {
    const history = value as PageHistory
    if (
      history.steps.filter((step) => step.kind === `change`).length > 4 ||
      (history.paging === `offset` &&
        history.steps.some(
          (step) =>
            step.kind === `change` &&
            (step.operation === `delete` || step.id === 300),
        ))
    )
      throw new Error(`Not a normalized page history`)
    return history
  })

async function observePageHistory(history: PageHistory, facts: LawRecorder) {
  const service = new Map<number, RaceRow>()
  for (let id = 1; id <= pageServiceSize; id++)
    service.set(id, { id, data: `v0` })
  const stream = new TransformStream<Event>()
  const listener = stream.writable.getWriter()
  // Each load's list calls, oldest first, with the answer captured at the call.
  type PendingPage = { answer: ListResponse<RaceRow>; resolve: () => void }
  const pending: [Array<PendingPage>, Array<PendingPage>] = [[], []]
  const releasedPages: [number, number] = [0, 0]
  const returnedKeys = new Set<number>()
  const changedKeys = new Set<number>()
  // Events in transit, in commit order.
  const inTransit: Array<{ id: number; event: Event }> = []
  let listenerGone = false
  const send = async (event: Event) => {
    await listener.write(event).catch(() => {
      listenerGone = true
    })
    await turn()
  }
  let version = 0
  let loadOfNextCall: 0 | 1 = 0
  const api = new MockRecordApi<RaceRow>()
  api.subscribe.mockImplementation(() => Promise.resolve(stream.readable))
  api.list.mockImplementation((opts) => {
    facts.reach(`${history.paging}-paging`)
    const rows = [...service.values()].sort((a, b) => a.id - b.id)
    const limit = opts?.pagination?.limit ?? 256
    const after =
      opts?.pagination?.cursor === undefined
        ? undefined
        : Number(opts.pagination.cursor)
    const from =
      after !== undefined
        ? rows.findIndex((row) => row.id > after)
        : (opts?.pagination?.offset ?? 0)
    const records =
      from < 0 ? [] : rows.slice(from, from + limit).map((row) => ({ ...row }))
    const page = deferred<ListResponse<RaceRow>>()
    const answer = {
      records,
      cursor: records.length > 0 ? String(records.at(-1)!.id) : undefined,
    } as ListResponse<RaceRow>
    pending[loadOfNextCall].push({
      answer,
      resolve: () => {
        for (const record of records) returnedKeys.add(record.id)
        page.resolve(answer)
      },
    })
    return page.promise
  })
  const collection = createCollection(
    trailBaseCollectionOptions({
      recordApi: api,
      getKey: (row: RaceRow) => row.id,
      syncMode: `on-demand`,
      startSync: true,
      parse: {},
      serialize: {},
    }),
  )
  const options =
    history.paging === `offset` ? ({ offset: 1 } as never) : ({} as never)
  const loads: Array<ReturnType<typeof observe>> = []
  const startLoad = async (load: 0 | 1) => {
    loadOfNextCall = load
    loads[load] = observe(Promise.resolve(collection._sync.loadSubset(options)))
    await turn()
    if (
      load === 1 &&
      loads[0]?.result === `pending` &&
      loads[1]?.result === `pending`
    )
      facts.reach(`overlapping-loads`)
  }
  const value = (id: number) => {
    const row = collection.get(id)
    return row ? { id: row.id, data: row.data } : undefined
  }
  const trace = JSON.stringify(history)
  const recordChangedKeys = (label: string) => {
    for (const id of changedKeys) {
      if (inTransit.some((delivery) => delivery.id === id)) continue
      facts.equal(`${trace} ${label}: key ${id}`, value(id), service.get(id))
    }
  }
  const deliverNext = async () => {
    const next = inTransit.shift()
    if (next) await send(next.event)
  }
  const release = async (load: 0 | 1) => {
    const next = pending[load].shift()
    if (!next) return
    loadOfNextCall = load
    const hasInTransitEvent = inTransit.length > 0
    next.resolve()
    releasedPages[load]++
    await turn()
    await turn()
    if (hasInTransitEvent) facts.reach(`event-in-transit-across-page`)
  }

  try {
    await turn()
    await startLoad(0)
    let secondStarted = false
    if (history.loads === 2 && history.secondAtOnce) {
      await startLoad(1)
      secondStarted = true
    }
    for (const [index, step] of history.steps.entries()) {
      if (step.kind === `release`) await release(step.load)
      else if (step.kind === `deliver`) await deliverNext()
      else if (step.kind === `start-second`) {
        if (history.loads === 2 && !secondStarted) {
          await startLoad(1)
          secondStarted = true
        }
      } else {
        const existing = service.get(step.id)
        let event: Event | undefined
        if (step.operation === `delete`) {
          if (existing) {
            if (
              step.id === 1 &&
              releasedPages[0] === 0 &&
              pending[0].length > 0
            )
              facts.reach(`delete-first-page-in-flight`)
            service.delete(step.id)
            event = { Delete: existing }
          }
        } else {
          const row = { id: step.id, data: `v${++version}` }
          if (!existing && step.id === 300) facts.reach(`insert-new-key`)
          if (existing && releasedPages[0] > 0 && pending[0].length > 0)
            facts.reach(`update-between-pages`)
          service.set(step.id, row)
          event = existing ? { Update: row } : { Insert: row }
        }
        if (event) {
          changedKeys.add(step.id)
          // Events keep commit order: a change behind one in transit waits.
          if (step.delivery === `later` || inTransit.length > 0)
            inTransit.push({ id: step.id, event })
          else await send(event)
        }
      }
      recordChangedKeys(`after step ${index}`)
    }
    if (history.loads === 2 && !secondStarted) await startLoad(1)

    // Drain: release every remaining page, oldest load first.
    for (let guard = 0; guard < 16; guard++) {
      if (pending[0].length === 0 && pending[1].length === 0) break
      await release(pending[0].length > 0 ? 0 : 1)
    }
    while (inTransit.length > 0) await deliverNext()
    for (const load of loads)
      facts.equal(`${trace} load settled`, load.result, `fulfilled`)
    const reached = new Set([...returnedKeys, ...changedKeys])
    for (const id of reached)
      facts.equal(`${trace} drained: key ${id}`, value(id), service.get(id))
    // No other row exists: every visible key came from a page or an event.
    facts.equal(
      `${trace} drained: key set`,
      [...collection.keys()].sort((a, b) => Number(a) - Number(b)),
      [...reached].filter((id) => service.has(id)).sort((a, b) => a - b),
    )
    // The listener is still alive: a later change to an unrelated row arrives.
    const later = { id: 2, data: `later` }
    service.set(2, later)
    await send({ Update: later })
    facts.equal(`${trace} listener torn down`, listenerGone, false)
    facts.equal(`${trace} a later change arrives`, value(2), later)
  } finally {
    for (const queue of pending)
      for (const next of queue.splice(0)) next.resolve()
    await collection.cleanup()
    void listener.close().catch(() => undefined)
    await turn()
  }
}

// Named fixed histories: each closes one dimension the single-page grammar leaves open.
const pageFixedHistories: Array<[string, PageHistory]> = [
  [
    `an insert and its update in transit until after the page`,
    {
      paging: `cursor`,
      loads: 1,
      secondAtOnce: false,
      steps: [
        { kind: `change`, id: 300, operation: `set`, delivery: `later` },
        { kind: `change`, id: 300, operation: `set`, delivery: `later` },
        { kind: `release`, load: 0 },
        { kind: `release`, load: 0 },
        { kind: `deliver` },
        { kind: `deliver` },
      ],
    },
  ],
  [
    `an update between the two pages of one load`,
    {
      paging: `cursor`,
      loads: 1,
      secondAtOnce: false,
      steps: [
        { kind: `release`, load: 0 },
        { kind: `change`, id: 258, operation: `set`, delivery: `now` },
        { kind: `release`, load: 0 },
      ],
    },
  ],
  [
    `an update then a delete while the first page is in flight`,
    {
      paging: `cursor`,
      loads: 1,
      secondAtOnce: false,
      steps: [
        { kind: `change`, id: 1, operation: `set`, delivery: `now` },
        { kind: `change`, id: 1, operation: `delete`, delivery: `now` },
        { kind: `release`, load: 0 },
      ],
    },
  ],
  [
    `two overlapping loads around an update`,
    {
      paging: `cursor`,
      loads: 2,
      secondAtOnce: true,
      steps: [
        { kind: `change`, id: 1, operation: `set`, delivery: `now` },
        { kind: `release`, load: 1 },
        { kind: `release`, load: 0 },
      ],
    },
  ],
  [
    `offset paging with two updates between pages`,
    {
      paging: `offset`,
      loads: 1,
      secondAtOnce: false,
      steps: [
        { kind: `release`, load: 0 },
        { kind: `change`, id: 258, operation: `set`, delivery: `now` },
        { kind: `change`, id: 258, operation: `set`, delivery: `now` },
        { kind: `release`, load: 0 },
      ],
    },
  ],
]

/**
 * ## Does a fresh sync run load a row an earlier run's event touched?
 *
 * Law: cleanup clears the Collection and retires the old run, so the new
 * run's page is the only source for that row until a new event arrives. The
 * page fence must compare against events of the current run only. A frozen
 * clock makes the old run's event and the new run's list call share a
 * millisecond, the case a wall-clock fence cannot order.
 */
async function observeFreshRunAfterEvent(facts: LawRecorder) {
  const service = new Map(raceServiceRows.map((row) => [row.id, row]))
  const streams: Array<WritableStreamDefaultWriter<Event>> = []
  const api = new MockRecordApi<RaceRow>()
  api.subscribe.mockImplementation(() => {
    const stream = new TransformStream<Event>()
    streams.push(stream.writable.getWriter())
    return Promise.resolve(stream.readable)
  })
  api.list.mockImplementation(() =>
    Promise.resolve({
      records: [...service.values()].map((row) => ({ ...row })),
    }),
  )
  const now = vi.spyOn(Date, `now`).mockReturnValue(1_000_000)
  const collection = createCollection(
    trailBaseCollectionOptions({
      recordApi: api,
      getKey: (row: RaceRow) => row.id,
      syncMode: `on-demand`,
      startSync: true,
      parse: {},
      serialize: {},
    }),
  )
  try {
    await turn()
    await collection._sync.loadSubset({})
    const changed = { id: 1, data: `v2` }
    service.set(1, changed)
    await streams[0]!.write({ Update: changed })
    await turn()
    facts.equal(`first run`, collection.get(1)?.data, `v2`)

    await collection.cleanup()
    await collection.preload()
    await turn()
    await collection._sync.loadSubset({})
    await turn()
    facts.equal(
      `fresh run after an event in the same millisecond`,
      sortedRows(collection.toArray),
      sortedRows(service.values()),
    )
  } finally {
    now.mockRestore()
    await collection.cleanup()
    for (const writer of streams) void writer.close().catch(() => undefined)
    await turn()
  }
}

/** The authored service and independent Map interpreters above are the trusted
 * reference boundary. Their facts are transported separately from production
 * facts; only checkLawFacts judges them, at every original observation cut.
 * This conversion preserves all 36 lifecycle and five page fixed histories.
 */
const lifecycleStates = [
  `metadata-absent`,
  `metadata-present`,
  `cleanup-during-subscribe`,
  `cleanup-during-list`,
  `subscribe-rejected`,
  `list-rejected`,
  `replacement-before-retired-delivery`,
  `stream-close`,
  `stream-buffered-close`,
  `stream-read-error`,
  `stream-parse-error`,
  `stream-cleanup`,
  `stream-immediate-cleanup`,
] as const

type LifecycleState = (typeof lifecycleStates)[number]
const lifecycleRequired = new WeakMap<Scenario, ReadonlyArray<string>>()
const streamFrom = (
  h: Scenario,
  ending: Ending,
  immediate = false,
): SyncRunPlan => ({
  kind: `stream`,
  ending,
  immediate,
  changes:
    h.syncRuns
      .find((run) => run.kind === `stream`)
      ?.changes.map((change) => ({ ...change })) ?? [],
})
const lifecycleBuilds: Array<{
  state: LifecycleState
  build: (h: Scenario) => Scenario
}> = [
  ...([`absent`, undefined] as const).map((metadata) => ({
    state:
      metadata === `absent`
        ? (`metadata-absent` as const)
        : (`metadata-present` as const),
    build: (h: Scenario): Scenario => ({ ...h, metadata }),
  })),
  ...(
    [
      `cancel-subscribe`,
      `cancel-load`,
      `reject-subscribe`,
      `reject-load`,
    ] as const
  ).map((kind) => ({
    state: (
      {
        'cancel-subscribe': `cleanup-during-subscribe`,
        'cancel-load': `cleanup-during-list`,
        'reject-subscribe': `subscribe-rejected`,
        'reject-load': `list-rejected`,
      } as const
    )[kind],
    build: (h: Scenario): Scenario => ({
      ...h,
      syncRuns: [
        kind === `cancel-subscribe` || kind === `cancel-load`
          ? { kind, late: h.syncRuns.length % 2 === 0 ? `reject` : `resolve` }
          : { kind },
        ...h.syncRuns.slice(0, 2),
      ],
    }),
  })),
  {
    state: `replacement-before-retired-delivery`,
    build: (h) => ({
      ...h,
      syncRuns: [
        {
          kind:
            h.syncRuns.length % 2 === 0 ? `cancel-subscribe` : `cancel-load`,
          late: h.metadata === `absent` ? `reject` : `resolve`,
        },
        streamFrom(h, `close`),
        ...h.syncRuns.slice(0, 1),
      ],
    }),
  },
  ...(
    [`close`, `buffered-close`, `read-error`, `parse-error`, `cleanup`] as const
  ).map((ending) => ({
    state: `stream-${ending}` as const,
    build: (h: Scenario): Scenario => ({
      ...h,
      syncRuns: [streamFrom(h, ending), ...h.syncRuns.slice(0, 2)],
    }),
  })),
  {
    state: `stream-immediate-cleanup`,
    build: (h) => ({
      ...h,
      syncRuns: [streamFrom(h, `close`, true), ...h.syncRuns.slice(0, 2)],
    }),
  },
]
function constructedWithRequired<T extends object>(
  builds: ReadonlyArray<{ state: string; build: (h: T) => T }>,
  required: WeakMap<T, ReadonlyArray<string>>,
): Array<ConstructedHistory<T>> {
  return builds.map(({ state, build }) => ({
    name: `generated ${state}`,
    enters: [state],
    build: (generated) => {
      const history = { ...build(generated) }
      required.set(history, [state])
      return history
    },
  }))
}
function checkConstructed<T extends object>(
  h: T,
  trace: ReadonlyArray<Observation>,
  required: WeakMap<T, ReadonlyArray<string>>,
) {
  const reached = new Set(
    trace
      .filter((entry) => entry.checkpoint === `reach`)
      .map((entry) => entry.value),
  )
  const missing = required.get(h)?.filter((state) => !reached.has(state)) ?? []
  return missing.length
    ? violation(
        `complete`,
        `generated construction omitted ${missing.join(`, `)}`,
        `constructed builder reach`,
      )
    : pass
}
function missingStateControls<T extends object>(
  builds: ReadonlyArray<{ state: string }>,
  required: WeakMap<T, ReadonlyArray<string>>,
) {
  return builds.map(({ state }) => ({
    name: `missing generated builder state ${state}`,
    law: `constructed builder reach`,
    corrupt: (trace: ReadonlyArray<Observation>, h: T) =>
      required.get(h)?.includes(state)
        ? trace.filter(
            (entry) => !(entry.checkpoint === `reach` && entry.value === state),
          )
        : undefined,
  }))
}
const lifecycleFixed = [
  ...corpus.flatMap(({ name, syncRuns }) =>
    ([`eager`, `on-demand`] as const).map((mode) => ({
      name: `${mode} / ${name}`,
      history: { mode, syncRuns },
    })),
  ),
  ...([`eager`, `on-demand`] as const).map((mode) => ({
    name: `${mode} / absent metadata`,
    history: { mode, metadata: `absent` as const, syncRuns: [live(`close`)] },
  })),
  ...([`eager`, `on-demand`] as const).map((mode) => ({
    name: `${mode} / rejecting late native cancellation`,
    history: {
      mode,
      syncRuns: [
        {
          kind: `cancel-subscribe` as const,
          late: `resolve` as const,
          cancelRejects: true,
        },
        live(`close`),
      ],
    },
  })),
]
function corruptFirstFact(
  trace: ReadonlyArray<Observation>,
  accepts: (entry: Observation) => boolean,
  replacement: (value: unknown) => unknown,
) {
  const at = trace.findIndex(
    (entry) => entry.checkpoint !== `reference` && accepts(entry),
  )
  return at < 0
    ? undefined
    : trace.map((entry, index) =>
        index === at ? { ...entry, value: replacement(entry.value) } : entry,
      )
}
const lifecycleLaw = `TrailBase lifecycle`
const lifecycleDriver = async (
  h: Scenario,
  record: (checkpoint: string, value: unknown) => void,
  fault?: `list` | `set` | `buffered`,
) => {
  const facts = createLawRecorder(record)
  await observeLifecycle(h, facts, fault)
  facts.finish()
}
oracleProperty({
  id: `trailbase.lifecycle`,
  law: {
    statement: `A sync run publishes the independent service row history, settles startup and subset loads at their promised cuts, and cleanup retires its late work and resources.`,
    authority: `TrailBase tests/ORACLE.md; Collection lifecycle readiness, cleanup, health, and exact reported-error contracts.`,
    limits: `Controlled RecordApi/native streams, one to three sync runs, zero to eight scalar changes per stream. No deployed server, network retries, persistence or arbitrary scheduler.`,
  },
  owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
  histories: {
    arbitrary: scenarioArb,
    runs: 50,
    fixedSeeds: [714203],
    states: lifecycleStates,
    constructed: constructedWithRequired(lifecycleBuilds, lifecycleRequired),
    fixed: lifecycleFixed,
  },
  model: referenceFacts,
  driver: lifecycleDriver,
  check: (h, trace, expected) => {
    const facts = checkLawFacts(h, trace, expected, lifecycleLaw)
    return facts.kind === `violation`
      ? facts
      : checkConstructed(h, trace, lifecycleRequired)
  },
  calibrations: [
    ...([`list`, `set`, `buffered`] as const).map((cut) => ({
      name: `provider-owned ${cut} row corruption`,
      law: lifecycleLaw,
      driver: (
        h: Scenario,
        record: (checkpoint: string, value: unknown) => void,
      ) => lifecycleDriver(h, record, cut),
    })),
    {
      name: `Collection status changes before its promised cut`,
      law: lifecycleLaw,
      corrupt: (trace) =>
        corruptFirstFact(
          trace,
          (entry) => entry.checkpoint.endsWith(`:collection.status`),
          () => `wrong-status`,
        ),
    },
    {
      name: `a later observation replaces the exact startup error`,
      law: lifecycleLaw,
      corrupt: (trace) =>
        corruptFirstFact(
          trace,
          (entry) =>
            entry.checkpoint.endsWith(`.error`) &&
            typeof entry.value === `object` &&
            entry.value !== null &&
            `token` in entry.value,
          () => ({ kind: `object`, token: -1 }),
        ),
    },
    {
      name: `a retired reader remains owned`,
      law: lifecycleLaw,
      corrupt: (trace) =>
        corruptFirstFact(
          trace,
          (entry) => entry.checkpoint.endsWith(`:active.stream.locked`),
          (value) => !value,
        ),
    },
    {
      name: `cleanup leaves an acquired timer uncleared`,
      law: lifecycleLaw,
      corrupt: (trace) =>
        corruptFirstFact(
          trace,
          (entry) => entry.checkpoint.endsWith(`:unreleased timers`),
          () => 1,
        ),
    },
    ...([`DOMException`, `class instance`, `symbol`] as const).map((kind) => ({
      name: `detached ${kind} retains a lifecycle violation`,
      law: lifecycleLaw,
      driver: async (
        h: Scenario,
        record: (checkpoint: string, value: unknown) => void,
      ) => {
        const facts = createLawRecorder(record)
        await observeLifecycle(h, facts)
        class ProviderFailure {}
        const error =
          kind === `DOMException`
            ? new DOMException(`retired work`, `AbortError`)
            : kind === `symbol`
              ? Symbol(`provider failure`)
              : new ProviderFailure()
        facts.diagnostics(
          `detached diagnostic capture`,
          [{ epoch: 0, error }],
          [],
        )
        facts.finish()
      },
    })),
    ...missingStateControls(lifecycleBuilds, lifecycleRequired),
  ],
})

const pageStates = [
  `cursor-paging`,
  `offset-paging`,
  `overlapping-loads`,
  `event-in-transit-across-page`,
  `update-between-pages`,
  `delete-first-page-in-flight`,
  `insert-new-key`,
] as const
const pageRequired = new WeakMap<PageHistory, ReadonlyArray<string>>()
const pageBuilds: Array<{
  state: (typeof pageStates)[number]
  build: (h: PageHistory) => PageHistory
}> = [
  ...([`cursor`, `offset`] as const).map((paging) => ({
    state: `${paging}-paging` as const,
    build: (h: PageHistory) => normalizePage({ ...h, paging }),
  })),
  {
    state: `overlapping-loads`,
    build: (h) => ({ ...h, loads: 2, secondAtOnce: true }),
  },
  {
    state: `event-in-transit-across-page`,
    build: (h) =>
      normalizePage({
        ...h,
        steps: [
          {
            kind: `change`,
            id: h.steps.length % 2 === 0 ? 1 : 258,
            operation: `set`,
            delivery: `later`,
          },
          { kind: `release`, load: 0 },
          { kind: `deliver` },
          ...h.steps.slice(0, 7),
        ],
      }),
  },
  {
    state: `update-between-pages`,
    build: (h) =>
      normalizePage({
        ...h,
        steps: [
          { kind: `release`, load: 0 },
          { kind: `change`, id: 258, operation: `set`, delivery: `now` },
          { kind: `release`, load: 0 },
          ...h.steps.slice(0, 7),
        ],
      }),
  },
  {
    state: `delete-first-page-in-flight`,
    build: (h) =>
      normalizePage({
        ...h,
        paging: `cursor`,
        steps: [
          {
            kind: `change`,
            id: 1,
            operation: `delete`,
            delivery: h.steps.length % 2 === 0 ? `now` : `later`,
          },
          ...h.steps.slice(0, 9),
        ],
      }),
  },
  {
    state: `insert-new-key`,
    build: (h) =>
      normalizePage({
        ...h,
        paging: `cursor`,
        steps: [
          {
            kind: `change`,
            id: 300,
            operation: `set`,
            delivery: h.steps.length % 2 === 0 ? `now` : `later`,
          },
          ...h.steps.slice(0, 9),
        ],
      }),
  },
]
const pageLaw = `TrailBase page/event convergence`
oracleProperty({
  id: `trailbase.page-event`,
  law: {
    statement: `Pages and change events converge to the independent service map at every cut after the row's pending events arrive; cleanup fences an earlier sync run.`,
    authority: `TrailBase tests/ORACLE.md page/event and fresh-run laws; subscribe-before-list boundary.`,
    limits: `258 service rows, cursor or offset paging, one or two loads, up to ten steps and four scalar changes. Offset paging updates existing rows only; no live deployed server.`,
  },
  owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
  histories: {
    arbitrary: pageHistoryArb,
    runs: 40,
    fixedSeeds: [205917],
    states: pageStates,
    constructed: constructedWithRequired(pageBuilds, pageRequired),
    fixed: pageFixedHistories.map(([name, history]) => ({ name, history })),
  },
  model: (h: PageHistory, trace) => referenceFacts(h, trace),
  driver: async (h, record) => {
    const facts = createLawRecorder(record)
    await observePageHistory(h, facts)
    facts.finish()
  },
  check: (h, trace, expected) => {
    const facts = checkLawFacts(h, trace, expected, pageLaw)
    return facts.kind === `violation`
      ? facts
      : checkConstructed(h, trace, pageRequired)
  },
  calibrations: [
    {
      name: `row result omitted`,
      law: pageLaw,
      corrupt: (trace) => {
        const at = trace.findIndex((entry) =>
          entry.checkpoint.includes(`drained: key set`),
        )
        return at < 0
          ? undefined
          : trace.map((entry, index) =>
              index === at ? { ...entry, value: [] } : entry,
            )
      },
    },
    ...missingStateControls(pageBuilds, pageRequired),
  ],
})

type BoundaryHistory =
  | { kind: `early-demand`; plan: EarlyDemandPlan }
  | { kind: `page-race`; plan: RacePlan }
  | { kind: `held-page`; plan: HeldPlan }
  | { kind: `stream-end`; ending: `close` | `read-error` }
  | { kind: `fresh-run` }
const boundaryHistories: Array<BoundaryHistory> = [
  ...earlyDemandPlans.map((plan): BoundaryHistory => ({
    kind: `early-demand`,
    plan,
  })),
  ...racePlans.map((plan): BoundaryHistory => ({ kind: `page-race`, plan })),
  ...heldPlans.map((plan): BoundaryHistory => ({ kind: `held-page`, plan })),
  ...([`close`, `read-error`] as const).map((ending): BoundaryHistory => ({
    kind: `stream-end`,
    ending,
  })),
  { kind: `fresh-run` },
]
oracleProperty({
  id: `trailbase.lifecycle.boundaries`,
  law: {
    statement: `Early demand waits for the listener; page/event overlap and held optimistic work converge to the service; stream end retains rows and health; a new sync run ignores old event fences.`,
    authority: `TrailBase tests/ORACLE.md early demand, page/event, held-page, stream-end and fresh-run laws.`,
    limits: `All 51 cases of the original finite grammars: 16 early demand, 28 one-page race, four held-page, two stream-end, one fresh-run. Controlled provider boundary only.`,
  },
  owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
  histories: boundaryHistories,
  model: (h: BoundaryHistory, trace) => referenceFacts(h, trace),
  driver: async (h, record) => {
    const facts = createLawRecorder(record)
    if (h.kind === `early-demand`) await observeEarlyDemand(h.plan, facts)
    else if (h.kind === `page-race`) await observePageEventRace(h.plan, facts)
    else if (h.kind === `held-page`) await observeHeldPage(h.plan, facts)
    else if (h.kind === `stream-end`) await observeStreamEnd(h.ending, facts)
    else await observeFreshRunAfterEvent(facts)
    facts.finish()
  },
  check: (h, trace, expected) =>
    checkLawFacts(h, trace, expected, `TrailBase lifecycle boundary`),
  calibrations: [
    {
      name: `early fetch becomes visible before the listener`,
      law: `TrailBase lifecycle boundary`,
      corrupt: (trace) =>
        trace.some((entry) => entry.checkpoint.includes(`waiting`))
          ? trace.map((entry) =>
              entry.checkpoint.includes(`waiting`) &&
              entry.checkpoint !== `reference`
                ? { ...entry, value: { listCalls: 1, settled: false } }
                : entry,
            )
          : undefined,
    },
  ],
})

/** The same cleanup law receives controlled and real Node SQLite hydration.
 * The shared hydration suite owns its model, generated grammar and cuts. */
for (const host of [`controlled`, `node-sqlite`] as const)
  registerHydrationLifecycle(
    `trailbase.lifecycle.persisted-hydration.${host}`,
    async (history, id) => {
      const storage = createStartupHost(host)
      return withOracleCleanup(
        () => observeHydrationLifecycle(storage.persistence, history, id),
        [() => storage.close()],
      )
    },
  )
