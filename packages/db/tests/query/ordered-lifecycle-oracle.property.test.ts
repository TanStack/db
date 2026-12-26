/**
 * # Which ordered request histories are distinct?
 *
 * This oracle owns the initial load, window moves, cleanup and restart of an
 * ordered live query over a controlled finite source, checked on its rows,
 * status, change events and Promise receipts. It owns `createCollection`,
 * `createLiveQueryCollection`, `src/indexes/btree-index.ts`,
 * `src/query/live/ordered-source-loader.ts`,
 * `src/query/live/collection-subscriber.ts`, `src/collection/subscription.ts`
 * and `src/collection/ordered-snapshots.ts`.
 *
 * ```ts
 * createLiveQueryCollection(query) // → rows [1, 2] and 'ready' before the call returns, when the adapter returns literal true and the loader is available
 *                                  // → rows [] and 'loading', then rows [1, 2] and 'ready', when the adapter returns a Promise
 * live.preload()                   // → fulfills with the window of the source sorted and sliced, in either physical order of tied rows
 * live.utils.setWindow({ limit })  // → rejects for a move retired by cleanup; a replacement move fulfills with its own window
 * live.subscribeChanges(callback)  // → one nonempty insert of the final row, after a locale-string full-source fallback settles
 * ```
 *
 * The live-query architecture owns applied settlement, ordered continuation,
 * and atomic window publication. This refinement covers one narrower initial
 * query-readiness cut: an initial ordered load whose adapter returns literal
 * `true`, after synchronously applying every establishing receipt, installs its
 * completed window before the initiating call stack returns whenever the
 * ordered loader is already available (all indexed or eager sources, and warm
 * unindexed `on-demand` sources). Per the 2026-11-28 maintainer decision in
 * `query/live/ARCHITECTURE.md`, an unindexed `on-demand` collection lazily
 * imports `OrderedSourceLoader`, so a cold first tick before that chunk resolves
 * may observe `{ rows: [], status: 'loading' }` at the synchronous checkpoint
 * and settle asynchronously to `{ rows: [1, 2], status: 'ready' }`. The initial load
 * includes every request needed for the first window: an ordinary ordered
 * request, a requiresFullSource plan's first full-source request, and a
 * full-source fallback when the ordered boundary cannot be expressed. Promise
 * settlement remains asynchronous. The cut proves neither source exhaustion
 * nor broader source coverage. It does not govern explicit window moves, work
 * after initial publication, repair, replay, or framework render timing.
 *
 * Ordered acquisition has six independent control dimensions: acquisition
 * path, delivery time, window change, provider-response outcome, sync run, and
 * initial-versus-replay barrier. Their 192-cell product is small enough to
 * enumerate. A constrained initial-success grammar separately crosses
 * synchronous versus Promise settlement with indexed versus prefix loading.
 * One composed fixed regression injects sibling-source input during a
 * synchronous ordered continuation. It requires graph processing before the
 * loader decides whether another acquisition is needed.
 * The generated lifecycle campaign additionally pairs each original history
 * with two cleanup/restart receivers. A source truncate holds a real replay
 * completion when the old move is deferred. The final cleaned-up callback
 * admits a replacement move before the old move rejects. A later partial move
 * must inherit the replacement's requested limit or offset. Full source
 * sort/slice and the independent numeric-window model judge public rows and
 * bounds; Promise receipts judge rejection of the retired call and fulfillment
 * of the replacement calls. Private subscription completion diagnostics only
 * establish that the real replay-deferred production path was exercised.
 * A separate joined history checks public rows and change events when a
 * null-boundary full-source fallback starts after first publication. It
 * crosses two marker actions with literal, Promise, and held-receipt responses;
 * the held receipt also runs after child demand settles. A held provider
 * Promise after applied writes crosses a second marker change. A neighboring
 * history writes another eligible root after its gate opens and before the
 * returned provider Promise settles.
 * A second product adds nullable multi-term ordering, including null placement
 * for both terms. A four-cell overlay varies both directions independently
 * without multiplying that lifecycle product. The initial-settlement cells are
 * a bounded deterministic grammar; they do not extend the generated-history
 * campaign.
 *
 * For each cell, a plain finite source supplies the reference order and window.
 * The driver records physical acquisitions, application, readiness, errors,
 * cleanup, same-call-stack snapshot installation, and final rows from a real
 * live query.
 * Reach assertions prove every declared cell performs work and reaches
 * terminal cleanup. Deliberate secondary-order, null-placement, and
 * Promise-wrapped synchronous-result faults calibrate the checks.
 * `expectedInitialSettlementObservation` is the independent finite reference,
 * `observeInitialSettlement` is the production driver, and
 * `assertInitialSettlementObservation` is the refinement check.
 *
 * `AcquisitionPath` is a model projection over production request kinds. A
 * `page` is an indexed ordered request. A `prefix` is an unindexed ordered
 * request. `boundary` and `full-source` retain the production names.
 *
 * Grammar controls: the 192-cell product reconstructs each path with an
 * applied-before-response and a deferred-write witness, a retained and a
 * restarted sync run, and an initial and a truncate-replay barrier. Removing
 * path loses a distinct provider request; removing delivery loses the held
 * applied-receipt cut; removing window loses the pending move; removing outcome
 * loses success, ordinary rejection, or AbortError identity; removing sync run
 * loses obsolete settlement; removing barrier loses replay publication. The
 * nonnullable rank offset [-1000, 1000] and positive step [1, 10] vary numeric
 * values without changing those request shapes. Removing either value axis
 * loses translated or scaled domains. The nullable matrix uses
 * offset [-20, 20], step [1, 5], both null placements, and independent
 * directions; removing a null or direction axis loses a distinct tie order.
 * Zero step and unbounded values are outside these finite
 * grammars. A null-first prefix already retired cannot be the target of a
 * later replay repair, so that nearby invalid scenario is excluded.
 *
 * Known omissions: multiple pending joined plans during a window move and a
 * public-query failed-retry overlap remain with the ordered-acquisition owner
 * in the coverage map. These fixtures use a controlled finite source; they do
 * not establish a real provider's ordering or cancellation behavior.
 */
import { isDeepStrictEqual } from 'node:util'
import { describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import {
  createLiveQueryCollection,
  eq,
  isUndefined,
  not,
  toArray,
} from '../../src/query/index.js'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { getLoadedOnDemandRuntime } from '../../src/query/live/on-demand-runtime.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { captureMicrotaskErrors, flushPromises } from '../utils.js'
import { oracleProperty, readOracleRunConfig } from '../oracle-config.js'
import {
  createInitialLoadObservation,
  snapshotInitialRequests,
} from './initial-load-observation.js'
import {
  compareAt,
  observeComparison,
  recordedComparison,
  rejectAt,
} from './ordered-comparison-oracle.js'
import {
  acquisitionPaths,
  assertInitialSettlementObservation,
  compareNullable,
  deferredWindowRestartConstructions,
  deferredWindowRestartExpectation,
  deferredWindowRestartPlan,
  deferredWindowRestartStates,
  fullSourceSettlementCells,
  initialFallbackCells,
  initialSettlementCells,
  lifecycleProductCells,
  nullableDirectionCells,
  nullableLifecycleArbitrary,
  nullableLifecycleCells,
} from './ordered-lifecycle-model-oracle.js'
import { observeDeferredWindowRestart } from './deferred-window-restart-driver.js'
import {
  assertFullSourceRequest,
  finishOracleCleanup,
  fullSourceFeatures,
  observeEagerFullSourceSettlement,
  observeFullSourceSettlement,
} from './ordered-lifecycle-support.js'
import { prefixHasLaterAppliedCoverage } from './ordered-source-loader-state-model-oracle.js'
import type { PrefixAcquisitionScope } from './ordered-source-loader-state-model-oracle.js'
import type {
  CapturedOracleFailure,
  InitialSettlementObservation,
  InitialSettlementShape,
} from './ordered-lifecycle-support.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-config.js'
import type { Verdict } from '../oracle-property.js'
import type { Scenario } from './ordered-lifecycle-model-oracle.js'

type Row = {
  id: number
  rank: number | null
  secondary: number | null
  version: number
}

// This observation projects one native acquisition onto the primary oracle's
// prefix-scope relation. The extra fields retain its actual receiving path,
// sync run and live lease at the observation cut; they supply no permission.
type NativePrefixScopeAcquisition = PrefixAcquisitionScope & {
  ordered: boolean
  filtered: boolean
  cursor: boolean
  indexed: boolean
  syncRunGeneration: number
  active: boolean
}
type NativePrefixScopeRelease = {
  released: number
  syncRunGeneration: number
  beforeReplayAdmission: boolean
  acquisitions: Array<NativePrefixScopeAcquisition>
}
type NativePrefixScopeCut = {
  beforeReplayAdmission: boolean
  preloadFulfilled: boolean
  syncRunGeneration: number
  acquisitions: Array<NativePrefixScopeAcquisition>
  releases: Array<NativePrefixScopeRelease>
}

// ARCHITECTURE permits retirement only after a distinct later applied read
// covers this settled prefix. The shared component relation supplies the
// independent judgment; native callback order and receipts supply its facts.
function nativePrefixScopeVerdict(cut: NativePrefixScopeCut): Verdict {
  for (const release of cut.releases) {
    if (!release.beforeReplayAdmission) continue
    const member = release.acquisitions.find(
      ({ index }) => index === release.released,
    )
    if (
      !member ||
      member.prefixLimit === undefined ||
      !member.applied ||
      !member.fulfilled ||
      member.syncRunGeneration !== release.syncRunGeneration
    )
      continue
    const candidates = release.acquisitions.filter(
      (candidate) =>
        candidate.active &&
        candidate.syncRunGeneration === release.syncRunGeneration,
    )
    if (!prefixHasLaterAppliedCoverage(member, candidates))
      return {
        kind: `violation`,
        law: `ordinary prefix replacement scope`,
        checkpoint: `native initial prefix before replay admission`,
        difference: `Native unload released fulfilled prefix ${member.index} before a distinct later applied acquisition covered it.`,
        values: {
          actual: { member, candidates, release },
          expected: `a distinct later applied and fulfilled covering acquisition`,
        },
      }
  }
  return { kind: `pass` }
}

// The grammars, the nullable-order model, and the initial-settlement model and
// check live in ordered-lifecycle-model-oracle.ts; their grammar and model
// checks, which run no production, are in ordered-lifecycle-model.test.ts.

// Registration for the enumerated cells below. The existing judgment marks its
// comparisons with compareAt; the adapter forwards only such a comparison as
// a verdict, and keeps any other error as a driver error. Each history is
// wrapped in a plan object, which keys that judgment.
function lifecycleJudgment<THistory>(
  judge: (
    history: THistory,
    observe?: (checkpoint: string, value: unknown) => void,
  ) => Promise<void>,
) {
  return {
    resolve: (history: THistory) => ({ history }),
    model: (
      plan: { history: THistory },
      observations: ReadonlyArray<Observation>,
    ) => recordedComparison(plan, observations),
    driver: (
      plan: { history: THistory },
      observe: (checkpoint: string, value: unknown) => void,
    ) => observeComparison(plan, observe, () => judge(plan.history, observe)),
  }
}
async function observeHistory(
  scenario: Scenario,
  fault?: `secondary-order` | `null-placement`,
  record?: (checkpoint: string, value: unknown) => void,
  observeInitialPrefixScope?: (cut: NativePrefixScopeCut) => void,
) {
  const mismatches: Array<{ law: string; actual: unknown; expected: unknown }> =
    []
  const check = (law: string, actual: unknown, expected: unknown) => {
    if (!isDeepStrictEqual(actual, expected))
      mismatches.push({ law, actual, expected })
  }
  type Sync = Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const finiteValue = (value: number | null) =>
    value === null
      ? null
      : (scenario.rankOffset ?? 0) + (scenario.rankStep ?? 1) * value
  const truth: Array<Row> = (
    scenario.nullable ? [1, 2, 3, 4, 5, 6, 7, 8, 9] : [1, 2, 3, 4, 5]
  ).map((id) => ({
    id,
    version: 1,
    secondary: scenario.nullable
      ? finiteValue([null, 2, -2][(id - 1) % 3]!)
      : 0,
    rank: scenario.nullable
      ? finiteValue([null, -2, 2][Math.floor((id - 1) / 3)]!)
      : (scenario.rankOffset ?? 0) +
        (scenario.rankStep ?? 1) *
          (scenario.acquisitionPath === `boundary` && id === 2 ? 1 : id),
  }))
  const primary =
    scenario.nullable?.primary ??
    ({ direction: `asc`, nulls: `first` } as const)
  const secondary =
    scenario.nullable?.secondary ??
    ({ direction: `asc`, nulls: `first` } as const)
  const referenceWindow = (limit: number) =>
    [...truth]
      .sort(
        (a, b) =>
          compareNullable(a.rank, b.rank, primary) ||
          (scenario.nullable
            ? compareNullable(a.secondary, b.secondary, secondary)
            : 0) ||
          a.id - b.id,
      )
      .slice(0, limit)
  const providerResponse = createDeferred<void>()
  const failure =
    scenario.outcome === `abort-error`
      ? Object.assign(new Error(`target canceled`), { name: `AbortError` })
      : new Error(`target rejected`)
  const requests: Array<{
    options: LoadSubsetOptions
    syncRunGeneration: number
    ids: Array<number>
    indexed: boolean
    applied: boolean
    // Opt-in observer only: the actual adapter result remains unchanged.
    completion?: {
      result?: Promise<void>
      outcome: `pending` | `fulfilled` | `rejected`
      gated: boolean
      appliedReceipt: boolean
      error?: unknown
    }
  }> = []
  const released: Array<LoadSubsetOptions> = []
  const initialPrefixReleases: Array<NativePrefixScopeRelease> = []
  const sourceCleanups: Array<number> = []
  const publications: Array<Array<Row>> = []
  const deliveredRows = new Map<string | number, Row>()
  let syncRunGeneration = 0
  let activeSync!: Sync
  let activeInstalled!: Set<number>
  let targetOutcome: string | undefined
  let target: (typeof requests)[number] | undefined
  let targetWrites = 0
  let appliedBeforeResponse = false
  let replayStarted = false
  let repaired = false
  let allowTarget = scenario.barrier === `initial`
  let providerResponseReleased = false
  let completedWithoutTarget = false
  let beforeReplayAdmission = true
  // Capture receipt/result facts when the event happens. Reading the mutable
  // request records after replay or cleanup would invent historical coverage.
  const prefixScopeAcquisitions = (): Array<NativePrefixScopeAcquisition> =>
    requests.map((request, index) => {
      const { options, completion } = request
      const fromStart =
        options.cursor === undefined && options.where === undefined
      return {
        index,
        ordered: options.orderBy !== undefined,
        filtered: options.where !== undefined,
        cursor: options.cursor !== undefined,
        prefixLimit:
          fromStart && options.orderBy !== undefined
            ? options.limit
            : undefined,
        fullSource:
          fromStart &&
          options.orderBy === undefined &&
          options.limit === undefined,
        applied: completion?.appliedReceipt === true,
        fulfilled: completion?.outcome === `fulfilled`,
        indexed: request.indexed,
        syncRunGeneration: request.syncRunGeneration,
        active:
          !released.includes(options) && !(options.signal?.aborted ?? false),
      }
    })
  const source = createCollection<Row, number>({
    id: `ordered-history-source-${JSON.stringify(scenario)}`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    autoIndex: scenario.acquisitionPath === `prefix` ? `off` : `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (sync: Sync) => {
        activeSync = sync
        const requestSyncRunGeneration = ++syncRunGeneration
        const installed = new Set<number>()
        activeInstalled = installed
        sync.markReady()
        return {
          loadSubset: (options) => {
            if (requests.length >= 30)
              throw new Error(`ordered history exceeded source work bound`)
            let rows = truth.filter(
              (row) =>
                !options.where ||
                evaluateReferenceExpression(options.where, row) === true,
            )
            if (options.cursor)
              rows = rows.filter(
                (row) =>
                  evaluateReferenceExpression(
                    options.cursor!.whereFrom,
                    row,
                  ) === true,
              )
            if (options.orderBy)
              rows.sort((a, b) => {
                for (const term of options.orderBy!) {
                  const compared = compareNullable(
                    evaluateReferenceExpression(term.expression, a),
                    evaluateReferenceExpression(term.expression, b),
                    term.compareOptions,
                  )
                  if (compared) return compared
                }
                // Choose physical order only after ALL actual terms tie,
                // and before offset/limit chooses the first physical page.
                return (
                  (a.id - b.id) *
                  (scenario.providerTieOrder === `descending-key` ? -1 : 1)
                )
              })
            const offset = options.cursor ? 0 : (options.offset ?? 0)
            rows = rows.slice(
              offset,
              options.limit === undefined ? undefined : offset + options.limit,
            )
            const request: (typeof requests)[number] = {
              options,
              syncRunGeneration: requestSyncRunGeneration,
              ids: rows.map(({ id }) => id),
              indexed: source.indexes.size > 0,
              applied: false,
            }
            requests.push(request)
            const matchesRoute =
              scenario.acquisitionPath === `boundary`
                ? options.orderBy === undefined && options.where !== undefined
                : scenario.acquisitionPath === `full-source`
                  ? options.limit === undefined && options.where === undefined
                  : options.orderBy !== undefined && options.limit !== undefined
            const gated = allowTarget && !target && matchesRoute
            if (scenario.providerTieOrder !== undefined)
              request.completion = {
                outcome: `pending`,
                gated,
                appliedReceipt: false,
              }
            if (gated) target = request
            const apply = async () => {
              if (
                options.signal?.aborted ||
                requestSyncRunGeneration !== syncRunGeneration
              )
                return
              request.applied = true
              const recordApplied = () => {
                if (request.completion) request.completion.appliedReceipt = true
                if (!record) return
                const leading = referenceWindow(5)
                const tie = leading.filter(
                  (row) => row.rank === leading[0]?.rank,
                )
                record(`lifecycle acquisition applied`, {
                  ordered: options.orderBy !== undefined,
                  filtered: options.where !== undefined,
                  cursor: options.cursor !== undefined,
                  limit: options.limit,
                  selected: rows.map((row) => ({ ...row })),
                  leadingTie: tie,
                  source: source.toArray.map(
                    ({ id, rank, secondary: secondaryValue, version }) => ({
                      id,
                      rank,
                      secondary: secondaryValue,
                      version,
                    }),
                  ),
                  firstOrderedIds: requests.find(
                    (entry) => entry.options.orderBy !== undefined,
                  )?.ids,
                })
              }
              const fresh = rows.filter(({ id }) => !installed.has(id))
              if (fresh.length === 0) {
                recordApplied()
                return
              }
              sync.begin()
              for (const value of fresh) {
                installed.add(value.id)
                sync.write({ type: `insert`, value })
                if (gated) targetWrites++
              }
              const receipt = sync.commit()
              if (receipt !== true) await receipt
              recordApplied()
            }
            const result = (async () => {
              if (gated && scenario.delivery === `before-provider-response`)
                await apply()
              if (gated)
                await providerResponse.promise.then(
                  () => {
                    targetOutcome = `resolve`
                  },
                  (error: unknown) => {
                    targetOutcome =
                      error === failure ? scenario.outcome : `unexpected`
                    throw error
                  },
                )
              if (!gated || scenario.delivery === `after-provider-response`)
                await apply()
            })()
            if (request.completion) {
              const completion = request.completion
              completion.result = result
              void result.then(
                () => {
                  completion.outcome = `fulfilled`
                  record?.(`lifecycle adapter result fulfilled`, {
                    request: requests.indexOf(request),
                    ids: request.ids,
                    gated,
                    appliedReceipt: completion.appliedReceipt,
                  })
                },
                (error: unknown) => {
                  completion.outcome = `rejected`
                  completion.error = error
                  record?.(`lifecycle adapter result rejected`, {
                    request: requests.indexOf(request),
                    ids: request.ids,
                    gated,
                    appliedReceipt: completion.appliedReceipt,
                    error,
                  })
                },
              )
            }
            return result
          },
          unloadSubset: (options) => {
            if (observeInitialPrefixScope && beforeReplayAdmission) {
              initialPrefixReleases.push({
                released: requests.findIndex(
                  (request) => request.options === options,
                ),
                syncRunGeneration,
                beforeReplayAdmission,
                acquisitions: prefixScopeAcquisitions(),
              })
            }
            released.push(options)
          },
          cleanup: () => {
            sourceCleanups.push(requestSyncRunGeneration)
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) => {
    const from = q.from({ row: source })
    const ordered = (
      scenario.acquisitionPath === `full-source` && !scenario.nullable
        ? from.distinct()
        : from
    ).orderBy(
      ({ row }) => row.rank,
      fault === `null-placement`
        ? { ...primary, nulls: primary.nulls === `first` ? `last` : `first` }
        : primary,
    )
    const query = scenario.nullable
      ? ordered.orderBy(
          ({ row }) => row.secondary,
          fault === `secondary-order`
            ? {
                ...secondary,
                direction: secondary.direction === `asc` ? `desc` : `asc`,
              }
            : secondary,
        )
      : ordered
    return query.limit(1).select(({ row }) => ({
      id: row.id,
      rank: row.rank,
      secondary: row.secondary,
      version: row.version,
    }))
  })
  const read = () =>
    live.toArray.map(({ id, rank, secondary: secondaryValue, version }) => ({
      id,
      rank,
      secondary: secondaryValue,
      version,
    }))
  const subscription = live.subscribeChanges(
    (batch) => {
      // subscribeChanges also sends an empty initial-snapshot completion callback.
      // Count row publications only when there are row deltas.
      if (batch.length === 0) return
      for (const change of batch) {
        const value = {
          id: change.value.id,
          rank: change.value.rank,
          secondary: change.value.secondary,
          version: change.value.version,
        }
        if (change.type === `delete`) {
          check(`delete-payload`, value, deliveredRows.get(change.key))
          deliveredRows.delete(change.key)
        } else {
          if (change.type === `update`)
            check(
              `update-previous`,
              change.previousValue && {
                id: change.previousValue.id,
                rank: change.previousValue.rank,
                secondary: change.previousValue.secondary,
                version: change.previousValue.version,
              },
              deliveredRows.get(change.key),
            )
          else check(`insert-new-key`, deliveredRows.has(change.key), false)
          deliveredRows.set(change.key, value)
        }
      }
      const byId = (rows: Array<Row>) =>
        rows.slice().sort((a, b) => a.id - b.id)
      check(`message-snapshot`, byId([...deliveredRows.values()]), byId(read()))
      publications.push(read())
    },
    { includeInitialState: false },
  )
  // Opt-in adjunct observer: no old generated stream or model changes.
  let fulfillmentFailure: unknown
  const recordFulfillment = () => {
    if (scenario.providerTieOrder === undefined) return
    const observed = {
      rows: read(),
      window: live.utils.getWindow(),
      status: live.status,
    }
    record?.(`lifecycle preload fulfilled`, observed)
    try {
      compareAt(`initial preload fulfillment`, () => {
        expect(observed.rows).toEqual(referenceWindow(1))
        expect(observed.window).toEqual({ offset: 0, limit: 1 })
        expect(observed.status).toBe(`ready`)
      })
    } catch (error) {
      // Preserve the exact assertion and original runtime errors. Keep this
      // observer promise fulfilled; the enclosing driver throws the stored
      // error before a later route-reach assertion can replace it.
      try {
        if (error instanceof Error && error.name === `AssertionError`)
          rejectAt(
            `initial preload fulfillment`,
            error,
            `ordered lifecycle public window`,
          )
        throw error
      } catch (marked) {
        fulfillmentFailure ??= marked
      }
    }
  }
  const observe = (
    promise: Promise<unknown> | true,
    preloadOperation = false,
  ) => {
    const state: { settled: boolean; error?: unknown } = { settled: false }
    const done = Promise.resolve(promise).then(
      () => {
        state.settled = true
        if (preloadOperation) recordFulfillment()
      },
      (error: unknown) => {
        state.settled = true
        state.error = error
      },
    )
    return { state, done }
  }
  const throwFulfillmentFailure = () => {
    if (fulfillmentFailure !== undefined) throw fulfillmentFailure
  }
  const currentTarget = () => target
  const preload = observe(live.preload(), true)
  // This observer joins actual self-contained source work. A Promise from the
  // deliberate external providerResponse gate remains open until this driver
  // releases it; it cannot supply a false quiescence premise. Every other
  // successful adapter path consists only of source commit receipts and native
  // Promise reactions. Graph scheduling is immediate or publication-scoped
  // (graph-scheduler.ts; scheduler.ts), so the next timer turn after joining all
  // current results crosses those queued reactions without forcing a graph run.
  const joinSettledSourceWork = async (): Promise<boolean> => {
    if (scenario.providerTieOrder === undefined) return false
    for (;;) {
      const batch = [...requests]
      if (
        batch.some(
          (request) => request.completion?.gated && !providerResponseReleased,
        )
      )
        return false
      const results = batch.map((request) => request.completion?.result)
      if (results.some((result) => result === undefined))
        throw new Error(
          `opt-in source observer missed an actual adapter result`,
        )
      await Promise.allSettled(results as Array<Promise<void>>)
      await flushPromises()
      // A fulfilled result may have registered the next finite request. Join
      // that real work too; the existing source-work bound detects a loop.
      if (requests.length !== batch.length) continue
      const settled =
        batch.length > 0 &&
        batch.every(
          (request) =>
            request.completion?.outcome === `fulfilled` &&
            request.completion.appliedReceipt &&
            request.syncRunGeneration === syncRunGeneration &&
            !request.options.signal?.aborted,
        )
      record?.(`lifecycle source fixed point`, {
        noExternalProviderGate: !batch.some(
          (request) => request.completion?.gated && !providerResponseReleased,
        ),
        newRequestsAfterJoinedResults: requests.length - batch.length,
        requests: batch.map((request) => ({
          ids: request.ids,
          outcome: request.completion?.outcome,
          appliedReceipt: request.completion?.appliedReceipt,
          gated: request.completion?.gated,
          aborted: request.options.signal?.aborted ?? false,
          currentSyncRun: request.syncRunGeneration === syncRunGeneration,
        })),
        preload: { ...preload.state },
        rows: read(),
        window: live.utils.getWindow(),
        status: live.status,
      })
      if (settled)
        record?.(`lifecycle source work settled`, { requests: batch.length })
      return settled
    }
  }
  let move: ReturnType<typeof observe> | undefined
  let baseline: Array<Row> = []
  let primaryFailure: CapturedOracleFailure | undefined
  try {
    if (scenario.barrier === `replay`) {
      await preload.done
      if (observeInitialPrefixScope)
        observeInitialPrefixScope({
          beforeReplayAdmission,
          preloadFulfilled:
            preload.state.settled && preload.state.error === undefined,
          syncRunGeneration,
          acquisitions: prefixScopeAcquisitions(),
          releases: initialPrefixReleases.map((release) => ({
            ...release,
            acquisitions: release.acquisitions.map((entry) => ({ ...entry })),
          })),
        })
      beforeReplayAdmission = false
      compareAt(`ordered-lifecycle-oracle.property.test.ts:486`, () =>
        expect(preload.state).toEqual({ settled: true }),
      )
      compareAt(`ordered-lifecycle-oracle.property.test.ts:487`, () =>
        expect(read()).toEqual(referenceWindow(1)),
      )
      baseline = read()
      publications.length = 0
      allowTarget = true
      for (let index = 0; index < truth.length; index++)
        truth[index] = { ...truth[index]!, version: 2 }
      activeInstalled.clear()
      activeSync.begin()
      activeSync.truncate()
      activeSync.commit()
      replayStarted = true
    }
    for (let turn = 0; turn < 8 && !target; turn++) await flushPromises()
    throwFulfillmentFailure()
    if (scenario.providerTieOrder !== undefined && !target) {
      const settled = await joinSettledSourceWork()
      throwFulfillmentFailure()
      if (!currentTarget() && settled) {
        // No expected boundary request is required here. A correct alternative
        // may already have fulfilled preload. Conversely, all available source
        // work is complete and no timer/provider/input can advance the query:
        // initial readiness cannot remain stranded at this source fixed point.
        try {
          compareAt(`initial readiness after settled source work`, () => {
            expect(preload.state).toEqual({ settled: true })
            expect(read()).toEqual(referenceWindow(1))
            expect(live.utils.getWindow()).toEqual({ offset: 0, limit: 1 })
            expect(live.status).toBe(`ready`)
          })
        } catch (error) {
          if (error instanceof Error && error.name === `AssertionError`)
            rejectAt(
              `initial readiness after settled source work`,
              error,
              `ordered lifecycle initial progress`,
            )
          throw error
        }
        await preload.done
        completedWithoutTarget = true
      }
    }
    if (!completedWithoutTarget) {
      compareAt(`ordered-lifecycle-oracle.property.test.ts:500`, () =>
        expect(
          target,
          JSON.stringify({
            scenario,
            requests: requests.map(({ ids, options }) => ({
              ids,
              limit: options.limit,
              ordered: options.orderBy !== undefined,
              filtered: options.where !== undefined,
            })),
          }),
        ).toBeDefined(),
      )
      compareAt(`ordered-lifecycle-oracle.property.test.ts:512`, () =>
        expect(target!.syncRunGeneration).toBe(1),
      )
      compareAt(`ordered-lifecycle-oracle.property.test.ts:513`, () =>
        expect(target!.ids.length).toBeGreaterThan(0),
      )
      await flushPromises()
      if (scenario.barrier === `initial`)
        compareAt(`ordered-lifecycle-oracle.property.test.ts:516`, () =>
          expect(preload.state.settled).toBe(false),
        )
      compareAt(`ordered-lifecycle-oracle.property.test.ts:517`, () =>
        expect(read()).toEqual(baseline),
      )
      check(`pending-window`, live.utils.getWindow(), { offset: 0, limit: 1 })
      compareAt(`ordered-lifecycle-oracle.property.test.ts:519`, () =>
        expect(publications).toEqual([]),
      )
      compareAt(`ordered-lifecycle-oracle.property.test.ts:520`, () =>
        expect(target!.applied).toBe(
          scenario.delivery === `before-provider-response`,
        ),
      )
      appliedBeforeResponse = target!.applied
      if (scenario.delivery === `before-provider-response`) {
        // A replay peer may have installed the same rows already. The provider
        // still completed this read; its whole selected subset must be present.
        compareAt(`ordered-lifecycle-oracle.property.test.ts:527`, () =>
          expect(target!.ids.every((id) => source.has(id))).toBe(true),
        )
      } else
        compareAt(`ordered-lifecycle-oracle.property.test.ts:528`, () =>
          expect(targetWrites).toBe(0),
        )
      if (scenario.window === `widen`) {
        move = observe(live.utils.setWindow({ offset: 0, limit: 3 }))
        await flushPromises()
        compareAt(`ordered-lifecycle-oracle.property.test.ts:532`, () =>
          expect(move!.state.settled).toBe(false),
        )
        check(`pending-move-window`, live.utils.getWindow(), {
          offset: 0,
          limit: 1,
        })
        compareAt(`ordered-lifecycle-oracle.property.test.ts:537`, () =>
          expect(publications).toEqual([]),
        )
      }
      if (scenario.syncRun === `restart`) {
        allowTarget = false
        await live.cleanup()
        await source.cleanup()
        compareAt(`ordered-lifecycle-oracle.property.test.ts:543`, () =>
          expect(target!.options.signal?.aborted).toBe(true),
        )
        compareAt(`ordered-lifecycle-oracle.property.test.ts:544`, () =>
          expect(sourceCleanups).toEqual([1]),
        )
        await preload.done
        if (scenario.barrier === `initial`)
          check(
            `cleanup-preload`,
            preload.state.error instanceof Error
              ? preload.state.error.name
              : `resolved`,
            `AbortError`,
          )
        if (move) {
          await move.done
          check(
            `cleanup-window`,
            move.state.error instanceof Error
              ? move.state.error.name
              : `resolved`,
            `AbortError`,
          )
        }
        await live.preload()
        compareAt(`ordered-lifecycle-oracle.property.test.ts:565`, () =>
          expect(syncRunGeneration).toBe(2),
        )
        check(`restarted-window`, read(), referenceWindow(1))
        check(`restarted-window-options`, live.utils.getWindow(), {
          offset: 0,
          limit: 1,
        })
      }
      const prior = read()
      const priorStatus = live.status
      const priorError = live.utils.lastSubsetError
      const callbacksBeforeResponse = publications.length
      providerResponseReleased = true
      if (scenario.outcome === `resolve`) providerResponse.resolve()
      else providerResponse.reject(failure)
      for (let turn = 0; turn < 8; turn++) await flushPromises()
      if (scenario.providerTieOrder !== undefined) {
        await joinSettledSourceWork()
        throwFulfillmentFailure()
      }
      compareAt(`ordered-lifecycle-oracle.property.test.ts:579`, () =>
        expect(targetOutcome).toBe(scenario.outcome),
      )
      // Deferred application follows provider-response fulfillment in the current
      // sync run. A failed or obsolete response must not apply rows.
      compareAt(`ordered-lifecycle-oracle.property.test.ts:582`, () =>
        expect(target!.applied).toBe(
          scenario.delivery === `before-provider-response` ||
            (scenario.outcome === `resolve` && scenario.syncRun === `retain`),
        ),
      )
      if (scenario.syncRun === `restart`) {
        check(`obsolete-status`, live.status, priorStatus)
        check(`obsolete-error`, live.utils.lastSubsetError === priorError, true)
        check(`obsolete-rows`, read(), prior)
        check(
          `obsolete-publication`,
          publications.length,
          callbacksBeforeResponse,
        )
        const first = referenceWindow(1)[0]!
        const firstIndex = truth.findIndex((row) => row.id === first.id)
        truth[firstIndex] = scenario.nullable
          ? { ...first, version: first.version + 1 }
          : { ...first, rank: first.rank! - 1 }
        activeSync.begin()
        activeSync.write({ type: `update`, value: truth[firstIndex] })
        activeSync.commit()
        for (let turn = 0; turn < 4; turn++) await flushPromises()
        check(`restart-reactivity`, read(), referenceWindow(1))
        check(
          `restart-callback`,
          publications.length,
          callbacksBeforeResponse + 1,
        )
      } else if (scenario.outcome === `resolve`) {
        check(`success-preload`, preload.state, { settled: true })
        check(`success-window-options`, live.utils.getWindow(), {
          offset: 0,
          limit: scenario.window === `widen` ? 3 : 1,
        })
        if (move) check(`success-window`, move.state, { settled: true })
        check(
          `success-rows`,
          read(),
          referenceWindow(scenario.window === `widen` ? 3 : 1),
        )
        const finalWindow = referenceWindow(scenario.window === `widen` ? 3 : 1)
        // A move queued behind replay may follow publication of the complete old
        // window, or coalesce with it. Neither path may expose a partial window.
        const legalPublications = [[finalWindow]]
        if (scenario.barrier === `replay` && scenario.window === `widen`) {
          legalPublications.push([referenceWindow(1), finalWindow])
        }
        check(
          `success-publication`,
          legalPublications.some((trace) =>
            isDeepStrictEqual(publications, trace),
          )
            ? `valid`
            : publications,
          `valid`,
        )
      } else {
        if (scenario.barrier === `initial`)
          check(
            `failure-preload`,
            {
              settled: preload.state.settled,
              error:
                preload.state.error === failure
                  ? `target`
                  : preload.state.error === undefined
                    ? `none`
                    : `other`,
            },
            { settled: true, error: `target` },
          )
        else check(`replay-error`, live.utils.lastSubsetError === failure, true)
        if (move)
          check(
            `failure-window`,
            {
              settled: move.state.settled,
              error:
                move.state.error === failure
                  ? `target`
                  : move.state.error === undefined
                    ? `none`
                    : `other`,
            },
            { settled: true, error: `target` },
          )
        check(`failure-rows`, read(), baseline)
        check(`failed-window-options`, live.utils.getWindow(), {
          offset: 0,
          limit: 1,
        })
        check(`failure-publication`, publications, [])
        if (scenario.repair) {
          const beforeRetry = requests.length
          // A failed source replacement is not an ordered-request failure.
          // Window work cannot reopen it even when the source itself is ready.
          await compareAt(`ordered-lifecycle-oracle.property.test.ts:678`, () =>
            expect(live.utils.setWindow({ offset: 0, limit: 3 })).rejects.toBe(
              failure,
            ),
          )
          compareAt(`ordered-lifecycle-oracle.property.test.ts:681`, () =>
            expect(requests).toHaveLength(beforeRetry),
          )
          compareAt(`ordered-lifecycle-oracle.property.test.ts:682`, () =>
            expect(read()).toEqual(baseline),
          )
          compareAt(`ordered-lifecycle-oracle.property.test.ts:683`, () =>
            expect(live.utils.getWindow()).toEqual({ offset: 0, limit: 1 }),
          )
          compareAt(`ordered-lifecycle-oracle.property.test.ts:684`, () =>
            expect(live.utils.lastSubsetError).toBe(failure),
          )
          compareAt(`ordered-lifecycle-oracle.property.test.ts:685`, () =>
            expect(source.status).toBe(`ready`),
          )
          activeInstalled.clear()
          activeSync.begin()
          activeSync.truncate()
          const repairReceipt = activeSync.commit()
          if (repairReceipt !== true) await repairReceipt
          for (let turn = 0; turn < 8; turn++) await flushPromises()
          await live.utils.setWindow({ offset: 0, limit: 3 })
          const retry = requests.slice(beforeRetry)
          check(
            `repair-authoritative-request`,
            retry.some(
              ({ options }) =>
                options.limit === undefined &&
                options.cursor === undefined &&
                options.where === undefined,
            ),
            true,
          )
          check(`repair-window`, read(), referenceWindow(3))
          check(`repair-window-options`, live.utils.getWindow(), {
            offset: 0,
            limit: 3,
          })
          repaired = true
        }
      }
    }
  } catch (error) {
    primaryFailure = { error }
  }
  if (
    fulfillmentFailure !== undefined &&
    primaryFailure?.error !== fulfillmentFailure
  ) {
    primaryFailure = {
      error: primaryFailure
        ? new AggregateError(
            [fulfillmentFailure, primaryFailure.error],
            `Fulfilled window mismatch preceded a later driver failure`,
            { cause: fulfillmentFailure },
          )
        : fulfillmentFailure,
    }
  }
  if (mismatches.length > 0) {
    let mismatchError: unknown
    try {
      compareAt(`ordered-lifecycle-oracle.property.test.ts:718`, () =>
        expect(mismatches).toEqual([]),
      )
    } catch (error) {
      mismatchError = error
    }
    primaryFailure = {
      error: primaryFailure
        ? new AggregateError(
            [mismatchError, primaryFailure.error],
            `Ordered lifecycle mismatch preceded a driver failure`,
            { cause: mismatchError },
          )
        : mismatchError,
    }
  }
  allowTarget = false
  beforeReplayAdmission = false
  await finishOracleCleanup(
    primaryFailure,
    [
      () => providerResponse.resolve(),
      () => subscription.unsubscribe(),
      () => live.cleanup(),
      () => source.cleanup(),
      () => preload.done,
      ...(move ? [() => move.done] : []),
    ],
    `Ordered lifecycle oracle cleanup failed`,
  )
  compareAt(`ordered-lifecycle-oracle.property.test.ts:745`, () =>
    expect(new Set(released).size).toBe(released.length),
  )
  for (const { options } of requests)
    compareAt(`ordered-lifecycle-oracle.property.test.ts:747`, () =>
      expect(released.filter((release) => release === options)).toHaveLength(1),
    )
  compareAt(`ordered-lifecycle-oracle.property.test.ts:748`, () =>
    expect(sourceCleanups).toEqual(
      scenario.syncRun === `restart` ? [1, 2] : [1],
    ),
  )
  compareAt(`ordered-lifecycle-oracle.property.test.ts:749`, () =>
    expect(requests.every(({ options }) => options.signal?.aborted)).toBe(true),
  )
  // Only the opt-in adjacency can finish through a different acquisition.
  // Preserve its actual route instead of inventing the missing boundary call.
  const observedAcquisition = target ?? requests[0]!
  const acquisitionPath =
    observedAcquisition.options.orderBy !== undefined
      ? observedAcquisition.indexed
        ? `page`
        : `prefix`
      : observedAcquisition.options.where !== undefined
        ? `boundary`
        : `full-source`
  return {
    acquisitionPath,
    completedWithoutTarget,
    authority:
      observedAcquisition.options.limit === undefined &&
      observedAcquisition.options.where === undefined
        ? `full`
        : `finite`,
    syncRunGeneration,
    repaired,
    orderedRequests: requests.filter(
      ({ options }) => options.orderBy !== undefined,
    ).length,
    tieRequests: requests.filter(
      ({ options, ids }) =>
        options.orderBy === undefined &&
        options.where !== undefined &&
        ids.length > 1,
    ).length,
    fullSourceRequests: requests.filter(
      ({ options }) =>
        options.limit === undefined && options.where === undefined,
    ).length,
    coordinates: [
      acquisitionPath,
      appliedBeforeResponse
        ? `before-provider-response`
        : `after-provider-response`,
      move ? `widen` : `keep`,
      targetOutcome,
      syncRunGeneration === 2 ? `restart` : `retain`,
      replayStarted ? `replay` : `initial`,
    ],
    mismatches,
  }
}

async function assertHistory(
  scenario: Scenario,
  fault?: `secondary-order` | `null-placement`,
  record?: (checkpoint: string, value: unknown) => void,
) {
  const result = await observeHistory(scenario, fault, record)
  // The additive tie adjacency judges the independent public result when a
  // legal alternate acquisition already completed initial readiness. Old
  // lifecycle cells retain their physical-route assertions unchanged.
  if (scenario.providerTieOrder !== undefined && result.completedWithoutTarget)
    return result
  compareAt(`ordered-lifecycle-oracle.property.test.ts:798`, () =>
    expect(result.acquisitionPath).toBe(scenario.acquisitionPath),
  )
  compareAt(`ordered-lifecycle-oracle.property.test.ts:799`, () =>
    expect(result.authority).toBe(
      scenario.acquisitionPath === `full-source` ? `full` : `finite`,
    ),
  )
  compareAt(`ordered-lifecycle-oracle.property.test.ts:802`, () =>
    expect(result.syncRunGeneration).toBe(
      scenario.syncRun === `restart` ? 2 : 1,
    ),
  )
  compareAt(`ordered-lifecycle-oracle.property.test.ts:803`, () =>
    expect(result.mismatches).toEqual([]),
  )
  return result
}

type InitialAcquisitionPath = `page` | `prefix`

function observeInitialAcquisitionPath(
  requests: ReadonlyArray<LoadSubsetOptions>,
): InitialAcquisitionPath {
  const initial = requests[0]
  if (initial?.orderBy?.length !== 1 || initial.limit !== 2) {
    throw new Error(`Expected one ordered initial request with limit 2`)
  }
  if (initial.offset === 0) return `page`
  if (initial.offset === undefined) return `prefix`
  throw new Error(`Unexpected initial ordered offset: ${initial.offset}`)
}

function assertInitialBoundaryContinuation(
  requests: ReadonlyArray<LoadSubsetOptions>,
): void {
  const continuation = requests[1]
  if (
    requests.length !== 2 ||
    continuation?.where === undefined ||
    continuation.orderBy !== undefined ||
    continuation.limit !== undefined ||
    continuation.cursor !== undefined ||
    continuation.offset !== undefined
  ) {
    throw new Error(`Expected one predicate-only boundary continuation`)
  }
}

async function observeInitialSettlement(
  settlement: InitialSettlementShape,
  autoIndex: `eager` | `off`,
  record?: (checkpoint: string, value: unknown) => void,
) {
  type InitialRow = { id: number; rank: number }
  const rows: Array<InitialRow> = [
    { id: 1, rank: 1 },
    { id: 2, rank: 2 },
  ]
  const delivered = new Set<number>()
  const requests: Array<LoadSubsetOptions> = []
  const releases: Array<LoadSubsetOptions> = []
  const resultObservation = createInitialLoadObservation()
  let sync!: Parameters<SyncConfig<InitialRow, number>[`sync`]>[0]
  const source = createCollection<InitialRow, number>({
    id: `ordered-initial-settlement-${settlement}-${autoIndex}`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    autoIndex,
    defaultIndexType: autoIndex === `eager` ? BTreeIndex : undefined,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: (options) => {
            const request = requests.push(options)
            const fresh = rows.filter(({ id }) => !delivered.has(id))
            if (fresh.length > 0) {
              sync.begin()
              for (const value of fresh) {
                delivered.add(value.id)
                sync.write({ type: `insert`, value })
              }
              const receipt = sync.commit()
              resultObservation.result(`receipt`, receipt, request)
              expect(receipt).toBe(true)
            }
            const result =
              settlement === `synchronous` ? true : Promise.resolve()
            resultObservation.result(`adapter`, result, request)
            return result
          },
          unloadSubset: (options) => releases.push(options),
        }
      },
    },
  })
  const live = createLiveQueryCollection({
    startSync: false,
    query: (q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.rank)
        .limit(2),
  })
  const loaderCold = autoIndex === `off` && !getLoadedOnDemandRuntime()
  const subscription = live.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  const observeCurrent = (): InitialSettlementObservation => ({
    rows: live.toArray.map(({ id }) => id),
    status: live.status,
  })

  let observation:
    | {
        loaderCold: boolean
        immediate: InitialSettlementObservation
        settled: InitialSettlementObservation
        requests: Array<LoadSubsetOptions>
        releases: Array<LoadSubsetOptions>
      }
    | undefined
  let primaryFailure: CapturedOracleFailure | undefined
  try {
    // Subscription startup may have recorded a collaborator-side observer fault.
    resultObservation.rethrowFailure()
    const preload = live.preload()
    resultObservation.rethrowFailure()
    const immediate = observeCurrent()
    resultObservation.result(`preload`, preload)
    resultObservation.rethrowFailure()
    record?.(`initial ordered settlement: at initiating call`, {
      loaderCold,
      immediate: { rows: [...immediate.rows], status: immediate.status },
      requests: snapshotInitialRequests(requests),
      results: resultObservation.snapshot(),
    })
    assertInitialSettlementObservation(immediate, settlement, {
      allowColdLoaderAsync: loaderCold,
    })
    await preload
    resultObservation.rethrowFailure()
    const settled = observeCurrent()
    record?.(`initial ordered settlement: preload fulfilled`, {
      settled: { rows: [...settled.rows], status: settled.status },
      requests: snapshotInitialRequests(requests),
      results: resultObservation.snapshot(),
    })
    compareAt(`initial ordered settlement: public window after preload`, () =>
      expect(settled).toEqual({ rows: [1, 2], status: `ready` }),
    )
    expect(observeInitialAcquisitionPath(requests)).toBe(
      autoIndex === `eager` ? `page` : `prefix`,
    )
    assertInitialBoundaryContinuation(requests)
    observation = { loaderCold, immediate, settled, requests, releases }
  } catch (error) {
    primaryFailure = { error }
  }
  await finishOracleCleanup(
    primaryFailure,
    [
      () => subscription.unsubscribe(),
      () => live.cleanup(),
      () => source.cleanup(),
    ],
    `Initial-settlement oracle cleanup failed`,
  )
  return observation!
}

describe(`synchronous initial settlement refinement`, () => {
  // The production driver of one initial-settlement cell, compared with
  // `expectedInitialSettlementObservation` at the synchronous checkpoint.
  async function runInitialSettlementCell(
    { settlement, autoIndex }: (typeof initialSettlementCells)[number],
    record?: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const observed = await observeInitialSettlement(
      settlement,
      autoIndex,
      record,
    )
    assertInitialSettlementObservation(observed.immediate, settlement, {
      allowColdLoaderAsync: observed.loaderCold,
    })
    expect(observed.settled).toEqual({
      rows: [1, 2],
      status: `ready`,
    })
    expect(observeInitialAcquisitionPath(observed.requests)).toBe(
      autoIndex === `eager` ? `page` : `prefix`,
    )
    assertInitialBoundaryContinuation(observed.requests)
    expect(observed.releases).toHaveLength(observed.requests.length)
    observed.requests.forEach((request, index) => {
      expect(observed.releases[index]).toBe(request)
    })
  }
  oracleProperty({
    id: `ordered-work.lifecycle-initial-settlement`,
    law: {
      statement: `An initial ordered load whose adapter returns literal true installs its completed window before the initiating call stack returns (allowing one cold loader microtask for unindexed on-demand sources); Promise settlement stays asynchronous.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, atomic window publication, and the 2026-11-28 lazy on-demand loader decision.`,
      limits: `The four indexed or prefix, synchronous or Promise cells.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: initialSettlementCells,
    label: ({ settlement, autoIndex }) =>
      `publishes the complete initial window at the ${settlement} checkpoint with ${autoIndex} indexing`,
    ...lifecycleJudgment(runInitialSettlementCell),
    check: (_plan, _observations, verdict) => verdict,
  })
})

// A product cell's coordinate tuple, in the order observeHistory reports
// the coordinates it reached.
const coordinatesOf = (scenario: Scenario): Array<string> => [
  scenario.acquisitionPath,
  scenario.delivery,
  scenario.window,
  scenario.outcome,
  scenario.syncRun,
  scenario.barrier,
]

describe(`ordered lifecycle product`, () => {
  // Every cell must perform physical work and reach terminal cleanup at its
  // own coordinates. Its coordinate tuple is its reach state, so the reach
  // test requires all 192 tuples of the product, as the old census of 192
  // distinct observed coordinates did.
  oracleProperty({
    id: `ordered-work.lifecycle-product`,
    law: {
      statement: `Ordered histories match the finite lifecycle reference`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The 192-cell product of acquisition path, delivery, window change, outcome, sync run, and barrier.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: {
      enumerated: lifecycleProductCells,
      states: lifecycleProductCells.map((cell) =>
        JSON.stringify(coordinatesOf(cell)),
      ),
    },
    label: (scenario) =>
      `${scenario.acquisitionPath} / ${scenario.delivery} / ${scenario.window} / ${scenario.outcome} / ${scenario.syncRun} / ${scenario.barrier}`,
    resolve: (history) => ({ history }),
    model: (plan, observations) => recordedComparison(plan, observations),
    driver: async (plan, observe) => {
      let coordinates: ReadonlyArray<string | undefined> | undefined
      await observeComparison(plan, observe, async () => {
        const result = await assertHistory(plan.history)
        coordinates = result.coordinates
      })
      if (coordinates) observe(`reach`, JSON.stringify(coordinates))
    },
    check: (_plan, _observations, verdict) => verdict,
  })
  // Additive legal provider freedom; existing grammars omit providerTieOrder.
  const tieRefinementHistory = fc.record({
    delivery: fc.constantFrom(
      `before-provider-response` as const,
      `after-provider-response` as const,
    ),
    providerTieOrder: fc.constantFrom(
      `ascending-key` as const,
      `descending-key` as const,
    ),
    rankOffset: fc.integer({ min: -1000, max: 1000 }),
    rankStep: fc.integer({ min: 1, max: 10 }),
  })
  type TieRefinementHistory =
    typeof tieRefinementHistory extends fc.Arbitrary<infer H> ? H : never
  const tieRoutes = (
    [`before-provider-response`, `after-provider-response`] as const
  ).flatMap((delivery) =>
    ([`ascending-key`, `descending-key`] as const).map((providerTieOrder) => ({
      delivery,
      providerTieOrder,
    })),
  )
  const tieState = (
    history: Pick<TieRefinementHistory, `delivery` | `providerTieOrder`>,
    cut: `source work settled` | `preload fulfilled`,
  ) => `${history.providerTieOrder}, ${history.delivery}: ${cut}`
  const tieStates = (
    history: Pick<TieRefinementHistory, `delivery` | `providerTieOrder`>,
  ) =>
    ([`source work settled`, `preload fulfilled`] as const).map((cut) =>
      tieState(history, cut),
    )
  oracleProperty({
    id: `ordered-work.lifecycle-tie-refinement`,
    law: {
      statement: `Initial preload fulfills with the independent ordered window under every legal physical permutation of rows equal under all actual provider order terms.`,
      authority: `Existing ordered lifecycle window model; ARCHITECTURE.md Ordered requests, Initial demand and Atomic window publication.`,
      limits: `One numeric ascending rank term, implicit ascending key, width1/offset0, a two-row first tie, positive generated rank spacing, both physical tie orders and before/after provider-response delivery. Actual source-work settlement and public fulfillment are measured; a particular physical boundary request is not required. No provider, work-cost or framework-host claim.`,
    },
    owns: [
      'src/query/live/ordered-source-loader.ts',
      'src/query/live/collection-subscriber.ts',
    ],
    histories: {
      arbitrary: tieRefinementHistory,
      runs: 25,
      fixedSeeds: [20261130],
      states: tieRoutes.flatMap(tieStates),
      constructed: tieRoutes.map((route) => ({
        name: `${route.providerTieOrder}, ${route.delivery}`,
        enters: tieStates(route),
        build: (base: TieRefinementHistory): TieRefinementHistory => ({
          ...base,
          ...route,
        }),
      })),
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) => {
      const facts: Array<Observation> = []
      const record = (checkpoint: string, value: unknown) => {
        facts.push({ checkpoint, value })
        observe(checkpoint, value)
      }
      await observeComparison(history, observe, async () => {
        await assertHistory(
          {
            ...history,
            acquisitionPath: `boundary`,
            window: `keep`,
            outcome: `resolve`,
            syncRun: `retain`,
            barrier: `initial`,
          },
          undefined,
          record,
        )
      })
      if (
        facts.some(
          ({ checkpoint }) => checkpoint === `lifecycle source work settled`,
        )
      )
        observe(`reach`, tieState(history, `source work settled`))
      if (
        facts.some(
          ({ checkpoint }) => checkpoint === `lifecycle preload fulfilled`,
        )
      )
        observe(`reach`, tieState(history, `preload fulfilled`))
    },
    check: (history, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const missing = tieStates(history).filter(
        (state) =>
          !observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` && value === state,
          ),
      )
      return missing.length
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `tie refinement reach`,
            difference: `Missing generated construction states: ${missing.join(`, `)}`,
          }
        : verdict
    },
    calibrations: tieRoutes.flatMap((route) =>
      tieStates(route).map((state) => ({
        name: `rejects missing ${state}`,
        history: {
          constructed: `${route.providerTieOrder}, ${route.delivery}`,
        },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            ({ checkpoint, value }) =>
              checkpoint !== `reach` || value !== state,
          ),
      })),
    ),
  })

  const arbitrary = fc.record({
    acquisitionPath: fc.constantFrom(...acquisitionPaths),
    delivery: fc.constantFrom(
      `before-provider-response` as const,
      `after-provider-response` as const,
    ),
    window: fc.constantFrom(`keep` as const, `widen` as const),
    outcome: fc.constantFrom(
      `resolve` as const,
      `reject` as const,
      `abort-error` as const,
    ),
    syncRun: fc.constantFrom(`retain` as const, `restart` as const),
    barrier: fc.constantFrom(`initial` as const, `replay` as const),
    rankOffset: fc.integer({ min: -1000, max: 1000 }),
    rankStep: fc.integer({ min: 1, max: 10 }),
  })
  const { multiplier } = readOracleRunConfig()

  oracleProperty({
    id: `ordered-work.lifecycle`,
    law: {
      statement: `Ordered histories match the finite lifecycle reference`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The existing bounded history grammar and controlled-provider observations, plus paired indexed on-demand cleanup/restart receivers with generated finite source values and bounded partial windows. No real provider cancellation, framework timing, or exact cleanup-error identity.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: {
      arbitrary,
      runs: 20,
      fixedSeeds: [93471],
      states: deferredWindowRestartStates,
      constructed: deferredWindowRestartConstructions,
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) => {
      const reached: Array<string> = []
      const reports: Array<unknown> = []
      const comparison = { judged: false }
      try {
        await observeComparison(
          history,
          (checkpoint, value) => {
            comparison.judged = true
            observe(checkpoint, value)
          },
          async () => {
            // Preserve the original judgment and generated inputs. Each history
            // also receives the cleanup/restart schedule on two fresh queries.
            // The first orientation varies without dropping either receiver.
            await assertHistory(history)
            const failures: Array<unknown> = []
            const orientations =
              history.window === `keep`
                ? ([`limit`, `offset`] as const)
                : ([`offset`, `limit`] as const)
            for (const omitted of orientations) {
              const plan = deferredWindowRestartPlan(history, omitted)
              const expected = deferredWindowRestartExpectation(plan)
              const actual = await observeDeferredWindowRestart(plan)
              reports.push({ omitted, plan, actual })
              const replacementAdmission = actual.events.findIndex(
                ({ event }) => event === `replacement admission`,
              )
              const oldRejection = actual.events.findIndex(
                ({ event, name }) =>
                  event === `rejected` && name === `old deferred`,
              )
              const partialAdmission = actual.events.findIndex(
                ({ event }) => event === `partial admission`,
              )
              const genuineDeferred =
                actual.deferred.sourceRecovery &&
                actual.deferred.actualReplayCompletions > 0 &&
                actual.deferred.replayStatuses.every(
                  (status) => status === `pending`,
                ) &&
                actual.deferred.heldReplayLoads > 0 &&
                actual.deferred.loadsAfterAdmission === 0 &&
                actual.deferred.receipt.kind === `promise` &&
                actual.deferred.receipt.status === `pending`
              const replacementHeld =
                actual.afterOldRejection.heldReplacementLoads > 0 &&
                actual.afterOldRejection.replacement.kind === `promise` &&
                actual.afterOldRejection.replacement.status === `pending`
              const orderedReceipts =
                replacementAdmission >= 0 &&
                oldRejection > replacementAdmission &&
                partialAdmission > oldRejection
              if (
                genuineDeferred &&
                replacementHeld &&
                orderedReceipts &&
                plan.replacement[omitted] !== plan.initial[omitted]
              )
                reached.push(
                  deferredWindowRestartStates[omitted === `limit` ? 0 : 1],
                )
              try {
                compareAt(
                  `deferred window restart: actual replay deferral`,
                  () => {
                    expect(genuineDeferred).toBe(true)
                    expect(orderedReceipts).toBe(true)
                    expect(actual.errors).toEqual([])
                    expect(actual.initial).toEqual({
                      window: plan.initial,
                      rows: expected.initialRows,
                    })
                    expect(actual.afterOldRejection.old.status).toBe(`rejected`)
                  },
                )
                compareAt(
                  `deferred window restart: requested ${omitted}`,
                  () => {
                    expect(actual.final).toEqual({
                      window: expected.window,
                      rows: expected.rows,
                    })
                    for (const name of [
                      `replacement`,
                      `partial`,
                      `restart preload`,
                      `cleanup`,
                    ])
                      expect(actual.receipts[name]?.status).toBe(`fulfilled`)
                  },
                )
              } catch (error) {
                // Both receiving paths run even when the first detects a fault.
                failures.push(error)
              }
            }
            if (failures.length)
              throw new AggregateError(
                failures,
                `Deferred window restart violated atomic publication`,
                { cause: failures[0] },
              )
          },
        )
      } finally {
        // recordedComparison reads observation zero as its verdict. Reach and
        // diagnostics follow that verdict, including when comparison rejects.
        // An unmarked driver error must retain its empty observation prefix.
        if (comparison.judged) {
          for (const state of reached) observe(`reach`, state)
          for (const report of reports)
            observe(`deferred restart diagnostics`, report)
        }
      }
    },
    check: (_history, _observations, verdict) => verdict,
    timeout: Math.max(10000, multiplier * 1500),
  })
})

/**
 * ## Initial locale-string fallback
 *
 * The architecture's initial synchronous cut covers the whole first-window
 * request chain. An ordered prefix ending at a locale string cannot express
 * its boundary as a cursor, so a full-source acquisition completes that same
 * initial chain. Distinct ISO dates select row 2. Equal dates select row 1 by
 * the public-key tie-breaker, even when the provider's first page contains
 * only row 2. The independent reference predicts `ready` with that singleton
 * when both acquisitions return literal `true`, and `loading` with no rows
 * when the fallback returns a Promise. Neither result claims source exhaustion
 * from the ordered prefix alone.
 *
 * The finite grammar crosses indexed and unindexed ordered requests, distinct
 * and tied rows, and synchronous and Promise full-source fallbacks. The
 * controlled on-demand adapter delivers only row 2 for the ordered request,
 * then row 1 for the unfiltered full-source request. It honors request
 * predicates so a tie request cannot masquerade as that fallback. The real
 * live-query Collection is observed at fallback entry, immediately after
 * preload starts its sync run, and after preload settles.
 * An offset of zero identifies the indexed first page; no offset identifies
 * the unindexed prefix, so the two index cells cannot collapse to one path.
 * The request trace must reach both acquisitions by the immediate checkpoint;
 * a deferred acquisition or a test that checks before preload cannot pass.
 * A subscriber registered by the controlled provider before its first row
 * write observes the same preload history. It must receive one nonempty insert
 * of the model's final singleton, after the fallback result settles, and read
 * that complete window in its callback. Empty readiness callbacks are not row
 * publications.
 * This owner does not establish React's render timing or adapter-specific
 * cache behavior.
 */
type InitialFallbackRow = { id: number; at: string }
type InitialFallbackOrder = `distinct` | `tied`
type InitialFallbackPublication = {
  changes: Array<{
    type: `insert` | `update` | `delete`
    key: string | number
    value: InitialFallbackRow
  }>
  rows: Array<InitialFallbackRow>
  afterFallbackResult: boolean
}

function initialFallbackRows(
  order: InitialFallbackOrder,
): ReadonlyArray<InitialFallbackRow> {
  return [
    { id: 1, at: order === `tied` ? `2026-10-02` : `2026-10-01` },
    { id: 2, at: `2026-10-02` },
  ]
}

function expectedInitialFallback(
  settlement: InitialSettlementShape,
  order: InitialFallbackOrder,
): InitialSettlementObservation {
  return settlement === `synchronous`
    ? { rows: [order === `tied` ? 1 : 2], status: `ready` }
    : { rows: [], status: `loading` }
}

async function observeInitialFallback(
  autoIndex: `eager` | `off`,
  settlement: InitialSettlementShape,
  order: InitialFallbackOrder,
  recordEvents = false,
  record?: (checkpoint: string, value: unknown) => void,
) {
  const requests: Array<LoadSubsetOptions> = []
  const delivered = new Set<number>()
  const resultObservation = createInitialLoadObservation()
  const rows = initialFallbackRows(order)
  const publications: Array<InitialFallbackPublication> = []
  const commitReturnedImmediately: Array<boolean> = []
  let fallbackResultSettled = false
  let atFallbackEntry: InitialSettlementObservation | undefined
  const source = createCollection<InitialFallbackRow, number>({
    id: `initial-locale-fallback-${autoIndex}-${settlement}-${order}`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    autoIndex,
    defaultIndexType: autoIndex === `eager` ? BTreeIndex : undefined,
    defaultStringCollation: { stringSort: `locale` },
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        markReady()
        return {
          loadSubset: (options) => {
            const request = requests.push(options)
            if (!options.orderBy) atFallbackEntry = observeCurrent()
            const matching = options.where
              ? rows.filter(
                  (row) =>
                    evaluateReferenceExpression(options.where!, row) === true,
                )
              : rows
            const served = options.orderBy ? matching.slice(1) : matching
            const fresh = served.filter(({ id }) => !delivered.has(id))
            if (fresh.length > 0) {
              if (recordEvents && !observer)
                observer = live.subscribeChanges(
                  (changes) => {
                    if (changes.length === 0) return
                    publications.push({
                      changes: changes.map((change) => ({
                        type: change.type,
                        key: change.key,
                        value: {
                          id: change.value.id,
                          at: change.value.at,
                        },
                      })),
                      rows: live.toArray.map(({ id, at }) => ({ id, at })),
                      afterFallbackResult: fallbackResultSettled,
                    })
                  },
                  { includeInitialState: false },
                )
              begin()
              for (const row of fresh) {
                delivered.add(row.id)
                write({ type: `insert`, value: row })
              }
              // Assertions here would be caught as provider failures. Compare
              // the receipt at the oracle checkpoint instead.
              const receipt = commit()
              resultObservation.result(`receipt`, receipt, request)
              commitReturnedImmediately.push(receipt === true)
            }
            const result =
              options.orderBy || settlement === `synchronous`
                ? true
                : Promise.resolve()
            resultObservation.result(`adapter`, result, request)
            if (recordEvents && !options.orderBy) {
              if (result === true) fallbackResultSettled = true
              else void result.then(() => (fallbackResultSettled = true))
            }
            return result
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection({
    startSync: false,
    query: (q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.at, `desc`)
        .findOne(),
  })
  function observeCurrent(): InitialSettlementObservation {
    return {
      rows: live.toArray.map(({ id }) => id),
      status: live.status,
    }
  }
  let observer: ReturnType<typeof live.subscribeChanges> | undefined
  let observation:
    | {
        loaderCold: boolean
        immediate: InitialSettlementObservation
        settled: InitialSettlementObservation
        atFallbackEntry: InitialSettlementObservation | undefined
        requests: Array<LoadSubsetOptions>
        requestsAtCut: Array<LoadSubsetOptions>
        publicationsAtCut: Array<InitialFallbackPublication>
        publications: Array<InitialFallbackPublication>
        commitReturnedImmediately: Array<boolean>
      }
    | undefined
  let primaryFailure: CapturedOracleFailure | undefined
  try {
    const loaderCold = autoIndex === `off` && !getLoadedOnDemandRuntime()
    const preload = live.preload()
    resultObservation.rethrowFailure()
    const immediate = observeCurrent()
    const requestsAtCut = [...requests]
    const publicationsAtCut = [...publications]
    resultObservation.result(`preload`, preload)
    resultObservation.rethrowFailure()
    const resultsAtCut = resultObservation.snapshot()
    record?.(`initial locale fallback: at initiating call`, {
      loaderCold,
      immediate: { rows: [...immediate.rows], status: immediate.status },
      requests: snapshotInitialRequests(requestsAtCut),
      results: resultsAtCut,
      commitReturnedImmediately: [...commitReturnedImmediately],
      publications: publicationsAtCut,
    })
    const expectedWindowRows = expectedInitialFallback(
      `synchronous`,
      order,
    ).rows
    const callbackRowsAtCut = publicationsAtCut.map(
      ({ rows: publicationRows }) => publicationRows.map(({ id }) => id),
    )
    if (recordEvents)
      compareAt(
        `initial locale fallback: callback windows at initiating call`,
        () =>
          expect(callbackRowsAtCut).toEqual(
            callbackRowsAtCut.map(() => expectedWindowRows),
          ),
      )
    const coldAsync =
      loaderCold &&
      requestsAtCut.length === 0 &&
      isDeepStrictEqual(immediate, { rows: [], status: `loading` })
    const expectedImmediate = expectedInitialFallback(settlement, order)
    const actualPromiseAcquisition = resultsAtCut.some(
      (result) => result.boundary === `adapter` && result.result === `promise`,
    )
    if (!coldAsync) {
      // Keep the old expectation raw when its configured async route did not
      // issue a Promise. That premise conflict needs review, not timing credit.
      const compareImmediate = () =>
        expect(immediate).toEqual(expectedImmediate)
      if (settlement === `promise` && !actualPromiseAcquisition) {
        record?.(`initial locale fallback: configured Promise premise absent`, {
          immediate: { rows: [...immediate.rows], status: immediate.status },
          expected: expectedImmediate,
          requests: snapshotInitialRequests(requestsAtCut),
          results: resultsAtCut,
        })
        compareImmediate()
      } else {
        compareAt(
          `initial locale fallback: public window at initiating call`,
          compareImmediate,
        )
      }
    }
    await preload
    resultObservation.rethrowFailure()
    const settled = observeCurrent()
    record?.(`initial locale fallback: preload fulfilled`, {
      settled: { rows: [...settled.rows], status: settled.status },
      requests: snapshotInitialRequests(requests),
      results: resultObservation.snapshot(),
      commitReturnedImmediately: [...commitReturnedImmediately],
      publications: [...publications],
    })
    const expectedSettled = expectedInitialFallback(`synchronous`, order)
    compareAt(`initial locale fallback: public window after preload`, () =>
      expect(settled).toEqual(expectedSettled),
    )
    const callbackRows = publications.map(({ rows: publicationRows }) =>
      publicationRows.map(({ id }) => id),
    )
    if (recordEvents)
      compareAt(`initial locale fallback: callback windows after preload`, () =>
        expect(callbackRows).toEqual(
          callbackRows.map(() => expectedWindowRows),
        ),
      )
    observation = {
      loaderCold,
      immediate,
      settled,
      atFallbackEntry,
      requests: [...requests],
      requestsAtCut,
      publicationsAtCut,
      publications: [...publications],
      commitReturnedImmediately: [...commitReturnedImmediately],
    }
  } catch (error) {
    primaryFailure = { error }
  }
  await finishOracleCleanup(
    primaryFailure,
    [
      () => observer?.unsubscribe(),
      () => live.cleanup(),
      () => source.cleanup(),
    ],
    `Initial locale fallback oracle cleanup failed`,
  )
  return observation!
}

describe(`initial locale-string fallback oracle`, () => {
  async function runInitialFallbackCell(
    { autoIndex, settlement, order }: (typeof initialFallbackCells)[number],
    record?: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const observed = await observeInitialFallback(
      autoIndex,
      settlement,
      order,
      false,
      record,
    )
    expect(observed.commitReturnedImmediately).toEqual([true, true])
    const coldAsync =
      observed.loaderCold &&
      observed.requestsAtCut.length === 0 &&
      isDeepStrictEqual(observed.immediate, { rows: [], status: `loading` })
    const checkedRequests = coldAsync
      ? observed.requests
      : observed.requestsAtCut
    expect(checkedRequests).toHaveLength(2)
    expect(checkedRequests[0]).toMatchObject({ limit: 1 })
    expect(checkedRequests[0]?.orderBy).toHaveLength(1)
    expect(checkedRequests[0]?.offset).toBe(
      autoIndex === `eager` ? 0 : undefined,
    )
    expect(checkedRequests[1]?.orderBy).toBeUndefined()
    expect(checkedRequests[1]?.limit).toBeUndefined()
    expect(checkedRequests[1]?.where).toBeUndefined()
    expect(checkedRequests[1]?.cursor).toBeUndefined()
    expect(checkedRequests[1]?.offset).toBeUndefined()
    expect(observed.atFallbackEntry).toEqual({
      rows: [],
      status: `loading`,
    })
    if (!coldAsync) {
      expect(observed.immediate).toEqual(
        expectedInitialFallback(settlement, order),
      )
    }
    expect(observed.settled).toEqual({
      rows: [order === `tied` ? 1 : 2],
      status: `ready`,
    })
  }
  oracleProperty({
    id: `ordered-work.lifecycle-initial-fallback`,
    law: {
      statement: `An ordered prefix ending at a locale string completes its initial chain with a full-source acquisition, and the public window equals the independent reference at each cut.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The eight index, settlement, and row-order cells.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: initialFallbackCells,
    label: ({ autoIndex, settlement, order }) =>
      `publishes the ${autoIndex} ${order} locale-string singleton at the ${settlement} checkpoint`,
    ...lifecycleJudgment(runInitialFallbackCell),
    check: (_plan, _observations, verdict) => verdict,
  })

  async function runInitialFallbackPublicationCell(
    { autoIndex, order, settlement }: (typeof initialFallbackCells)[number],
    record?: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const observed = await observeInitialFallback(
      autoIndex,
      settlement,
      order,
      true,
      record,
    )
    expect(observed.commitReturnedImmediately).toEqual([true, true])
    const id = order === `tied` ? 1 : 2
    const coldAsync =
      observed.loaderCold &&
      observed.requestsAtCut.length === 0 &&
      isDeepStrictEqual(observed.immediate, { rows: [], status: `loading` })
    expect(coldAsync ? observed.requests : observed.requestsAtCut).toHaveLength(
      2,
    )
    expect(observed.atFallbackEntry).toEqual({
      rows: [],
      status: `loading`,
    })
    if (!coldAsync) {
      expect(observed.immediate).toEqual(
        expectedInitialFallback(settlement, order),
      )
    }
    if (settlement === `promise`) expect(observed.publicationsAtCut).toEqual([])
    expect(observed.settled).toEqual({ rows: [id], status: `ready` })
    const winner = { id, at: `2026-10-02` }
    expect(observed.publications).toEqual([
      {
        changes: [{ type: `insert`, key: id, value: winner }],
        rows: [winner],
        afterFallbackResult: true,
      },
    ])
  }
  oracleProperty({
    id: `ordered-work.lifecycle-initial-fallback-publication`,
    law: {
      statement: `A subscriber of the locale-string fallback receives one nonempty insert of the model's final singleton after the fallback result settles.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The eight index, settlement, and row-order cells.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: initialFallbackCells,
    label: ({ autoIndex, order, settlement }) =>
      `emits one completed ${autoIndex} ${order} initial window change with ${settlement} fallback`,
    ...lifecycleJudgment(runInitialFallbackPublicationCell),
    check: (_plan, _observations, verdict) => verdict,
  })
})

/**
 * ## Full-source fallback after the first window publishes
 *
 * Publication and Collection readiness are separate facts. An indexed root
 * can publish its first joined window while an on-demand child keeps the
 * live-query Collection `loading`. Removing that window row's join match
 * needs another ordered page. Here the page ends at null, which cannot form a
 * continuation cursor, so the loader requests the full source. The contract
 * owes a coherent result and change events after that request's rows apply;
 * it does not give the later request an initial synchronous timing cut.
 *
 * The finite history grammar removes the first marker or retargets it to an
 * absent root, crossed with a literal-true response, a Promise response after
 * applied writes, or a response held on the establishing applied receipt. The
 * held receipt also runs after the child demand settles, so the live-query
 * Collection's public loading flag isolates the root fallback. In the held
 * Promise history, the provider applies root 3, then marker 2 retargets from
 * root 3 to root 2 before the provider settles. In the late-write history,
 * marker 2 instead targets root 4, which the provider writes after the held
 * gate opens. The independent model joins marker IDs to the finite root rows,
 * sorts eligible roots with null last, and takes one winner. The provider
 * honors predicates, cursor, order, offset, and limit: its first page delivers
 * root 1, its next page delivers ineligible root 2 at a null boundary, and the
 * unfiltered fallback delivers eligible root 3. The held-receipt case parks
 * root 3's sync transaction behind an unrelated optimistic update, then
 * releases that update so the accepted root write becomes visible. The driver
 * records requests, public snapshots, and callback-visible rows. The
 * comparison requires the published first window while status is still
 * `loading`, reaches the later fallback, and checks every public event against
 * its callback snapshot and the model's final delta. It permits coherent
 * intermediate publications and assigns no synchronous cut to later work. The
 * Promise overlap checks the public window before and after its second marker
 * action, then checks every callback and the final model result after provider
 * settlement. The late-write history also checks the adapter's acquisition
 * lease: the cursor page remains owned while the full-source provider Promise
 * is pending, and retires after successful settlement. A separate
 * cleanup-failure pair requires that retiring the first acquisition still
 * leaves the successful replacement and reports the adapter error.
 */
type LaterFallbackMutation = `delete-marker` | `retarget-marker`
type LaterFallbackResponse =
  | `literal-true`
  | `promise`
  | `held-receipt`
  | `held-promise`
  | `held-promise-late-write`
type LaterFallbackChildDemand = `pending` | `settled`
type LaterFallbackRoot = { id: number; at: number | null; note: string }
type LaterFallbackMarker = { id: number; rootId: number }
type LaterFallbackChild = { id: number; rootId: number }
type LaterFallbackRow = { id: number; children: Array<number> }
type LaterFallbackResult = { key: number; row: LaterFallbackRow }
type LaterFallbackChange = {
  type: `insert` | `update` | `delete`
  key: string | number
  value: LaterFallbackRow
}
type LaterFallbackPublication = {
  changes: Array<LaterFallbackChange>
  rows: Array<LaterFallbackRow>
}
type LaterFallbackObservation = {
  response: LaterFallbackResponse
  childDemand: LaterFallbackChildDemand
  releaseError: boolean
  releaseFailures: number
  initial: { rows: Array<LaterFallbackRow>; status: string }
  initialChildLoads: number
  initialChildPending: boolean
  readyChildCut:
    | {
        rows: Array<LaterFallbackRow>
        status: string
        rootLoading: boolean
        liveLoading: boolean
      }
    | undefined
  beforeMutation: Array<LoadSubsetOptions>
  afterMutation: Array<{ options: LoadSubsetOptions; served: Array<number> }>
  fallbackEntry: { rows: Array<LaterFallbackRow>; status: string } | undefined
  heldCut:
    | {
        rows: Array<LaterFallbackRow>
        status: string
        sourceHasRoot3: boolean
        blockerStarted: boolean
        blockerPending: boolean
        receiptPending: boolean
        rootLoading: boolean
        liveLoading: boolean
      }
    | undefined
  heldPromiseCut:
    | {
        sourceHasRoot3: boolean
        sourceHasRoot4: boolean
        providerPending: boolean
        rootLoading: boolean
        cursorPageReleased: boolean
        rowsBeforeOverlap: Array<LaterFallbackRow>
        rowsAfterOverlap: Array<LaterFallbackRow>
        publicationsBeforeOverlap: number
        overlapCommitImmediate: boolean
      }
    | undefined
  final: {
    rows: Array<LaterFallbackRow>
    status: string
    rootLoading: boolean
    liveLoading: boolean
  }
  publications: Array<LaterFallbackPublication>
  commitReceipts: Array<{
    served: Array<number>
    fullSource: boolean
    immediate: boolean
  }>
  markerCommitImmediate: boolean
  cursorPageReleasedAfterSettlement: boolean
  finalWait: {
    publication: `public rows` | `diagnostic timer`
    settlement: `public idle` | `diagnostic timer`
  }
}

const laterFallbackRoots: ReadonlyArray<LaterFallbackRoot> = [
  { id: 1, at: 1, note: `base` },
  { id: 2, at: null, note: `base` },
  { id: 3, at: null, note: `base` },
]
const laterFallbackLateRoot: LaterFallbackRoot = {
  id: 4,
  at: null,
  note: `late`,
}
const laterFallbackInitialMarkers: ReadonlyArray<LaterFallbackMarker> = [
  { id: 1, rootId: 1 },
  { id: 2, rootId: 3 },
]

// This finite recomputation knows no acquisition kind or loader state. A
// missing child response gives each visible parent an empty child array.
function expectedLaterFallbackWindow(
  markers: ReadonlyArray<LaterFallbackMarker>,
  roots: ReadonlyArray<LaterFallbackRoot> = laterFallbackRoots,
): Array<LaterFallbackResult> {
  return roots
    .flatMap((root) =>
      markers
        .filter((marker) => marker.rootId === root.id)
        .map((marker) => ({ root, marker })),
    )
    .sort(
      (left, right) =>
        (left.root.at === null ? 1 : 0) - (right.root.at === null ? 1 : 0) ||
        (left.root.at ?? 0) - (right.root.at ?? 0) ||
        left.root.id - right.root.id,
    )
    .slice(0, 1)
    .map(({ root }) => ({
      // The fixture gives the live-query Collection this public key rule.
      // Its two histories have at most one joined result per root.
      key: root.id,
      row: { id: root.id, children: [] },
    }))
}

function laterFallbackMarkersAfter(
  mutation: LaterFallbackMutation,
): Array<LaterFallbackMarker> {
  return mutation === `delete-marker`
    ? [{ id: 2, rootId: 3 }]
    : [
        { id: 1, rootId: 99 },
        { id: 2, rootId: 3 },
      ]
}

function laterFallbackMarkersAfterOverlap(
  mutation: LaterFallbackMutation,
  response: LaterFallbackResponse = `held-promise`,
): Array<LaterFallbackMarker> {
  return laterFallbackMarkersAfter(mutation).map((marker) =>
    marker.id === 2
      ? { id: 2, rootId: response === `held-promise-late-write` ? 4 : 2 }
      : marker,
  )
}

async function observeLaterFallback(
  mutation: LaterFallbackMutation,
  response: LaterFallbackResponse,
  childDemand: LaterFallbackChildDemand,
  assertObservation: (observed: LaterFallbackObservation) => void,
  releaseError = false,
): Promise<void> {
  type RootSync = Parameters<SyncConfig<LaterFallbackRoot, number>[`sync`]>[0]
  type MarkerSync = Parameters<
    SyncConfig<LaterFallbackMarker, number>[`sync`]
  >[0]
  const childGate = createDeferred<void>()
  const blockerGate = createDeferred<void>()
  const providerGate = createDeferred<void>()
  const fallbackEntered = createDeferred<void>()
  const finalPublication = createDeferred<void>()
  const loadSettled = createDeferred<void>()
  const delivered = new Set<number>()
  const unloaded = new Set<LoadSubsetOptions>()
  const lateWrite = response === `held-promise-late-write`
  const sourceRows = lateWrite
    ? [...laterFallbackRoots, laterFallbackLateRoot]
    : laterFallbackRoots
  const requests: Array<{ options: LoadSubsetOptions; served: Array<number> }> =
    []
  const publications: Array<LaterFallbackPublication> = []
  const commitReceipts: LaterFallbackObservation[`commitReceipts`] = []
  const releaseFailure = new Error(`first ordered acquisition release failed`)
  let releaseFailures = 0
  let childLoads = 0
  let markerSync!: MarkerSync
  let markerCommitImmediate = false
  let blockerStarted = false
  let blockerSettlement: Promise<unknown> | undefined
  let receiptPending = false
  let fallbackEntry:
    { rows: Array<LaterFallbackRow>; status: string } | undefined
  let observer: ReturnType<typeof live.subscribeChanges> | undefined
  let unsubscribeRootLoading: (() => void) | undefined
  let unsubscribeLiveLoading: (() => void) | undefined
  const rootCollection = createCollection<LaterFallbackRoot, number>({
    id: `later-null-fallback-root-${mutation}`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    onUpdate: () => {
      blockerStarted = true
      return blockerGate.promise
    },
    sync: {
      sync: (sync: RootSync) => {
        sync.markReady()
        return {
          loadSubset: (options) => {
            if (requests.length >= 12)
              throw new Error(`later null fallback exceeded request bound`)
            let page = sourceRows.filter(
              (row) =>
                (!options.where ||
                  evaluateReferenceExpression(options.where, row) === true) &&
                (!options.cursor ||
                  evaluateReferenceExpression(options.cursor.whereFrom, row) ===
                    true),
            )
            if (options.orderBy) {
              page = [...page].sort((left, right) => {
                for (const term of options.orderBy!) {
                  const compared = compareNullable(
                    evaluateReferenceExpression(term.expression, left),
                    evaluateReferenceExpression(term.expression, right),
                    term.compareOptions,
                  )
                  if (compared) return compared
                }
                return left.id - right.id
              })
              if (!options.cursor) page = page.slice(options.offset ?? 0)
              if (options.limit !== undefined)
                page = page.slice(0, options.limit)
            }
            requests.push({ options, served: page.map(({ id }) => id) })
            const isFullSource =
              !options.orderBy &&
              !options.where &&
              !options.cursor &&
              options.limit === undefined &&
              options.offset === undefined
            if (isFullSource && !fallbackEntry) {
              fallbackEntry = {
                rows: live.toArray.map(({ id, children }) => ({
                  id,
                  children: children.map(({ id: childId }) => childId),
                })),
                status: live.status,
              }
            }
            const fresh = page.filter(
              ({ id }) =>
                !delivered.has(id) && (!lateWrite || !isFullSource || id !== 4),
            )
            if (fresh.length > 0) {
              sync.begin()
              for (const row of fresh) {
                delivered.add(row.id)
                sync.write({ type: `insert`, value: row })
              }
              const receipt = sync.commit()
              commitReceipts.push({
                served: fresh.map(({ id }) => id),
                fullSource: isFullSource,
                immediate: receipt === true,
              })
              if (isFullSource && response === `held-receipt`) {
                receiptPending = receipt !== true
                if (receipt !== true)
                  void receipt.then(
                    () => (receiptPending = false),
                    () => (receiptPending = false),
                  )
                fallbackEntered.resolve()
                return receipt
              }
              if (
                response === `held-receipt` &&
                options.orderBy &&
                options.cursor &&
                page.some(({ id }) => id === 2)
              ) {
                // The page's own receipt applied. Only the later full-source
                // transaction waits behind this unrelated optimistic update.
                const blocker = rootCollection
                  .update(1, (draft) => {
                    draft.note = `pending`
                  })
                  .when(`settled`)
                blockerSettlement = blocker
                void blocker.catch(() => {})
              }
            }
            if (isFullSource) {
              fallbackEntered.resolve()
              if (response === `promise`) return Promise.resolve()
              if (response === `held-promise`) return providerGate.promise
              if (lateWrite)
                return providerGate.promise.then(() => {
                  sync.begin()
                  delivered.add(4)
                  sync.write({ type: `insert`, value: laterFallbackLateRoot })
                  const receipt = sync.commit()
                  commitReceipts.push({
                    served: [4],
                    fullSource: true,
                    immediate: receipt === true,
                  })
                  return receipt === true ? undefined : receipt
                })
            }
            return true
          },
          unloadSubset: (options) => {
            unloaded.add(options)
            if (releaseError && options === requests[0]?.options) {
              releaseFailures++
              throw releaseFailure
            }
          },
        }
      },
    },
  })
  const markerCollection = createCollection<LaterFallbackMarker, number>({
    id: `later-null-fallback-markers-${mutation}`,
    getKey: ({ id }) => id,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (sync: MarkerSync) => {
        markerSync = sync
        sync.begin()
        for (const marker of laterFallbackInitialMarkers)
          sync.write({ type: `insert`, value: marker })
        markerCommitImmediate = sync.commit() === true
        sync.markReady()
      },
    },
  })
  const childCollection = createCollection<LaterFallbackChild, number>({
    id: `later-null-fallback-child-${mutation}`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: ({ markReady }) => {
        markReady()
        return {
          loadSubset: () => {
            childLoads++
            return childGate.promise
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection({
    startSync: false,
    getKey: ({ id }) => id,
    query: (q) =>
      q
        .from({ root: rootCollection })
        .leftJoin({ marker: markerCollection }, ({ root, marker }) =>
          eq(root.id, marker.rootId),
        )
        .where(({ marker }) => not(isUndefined(marker.id)))
        .orderBy(({ root }) => root.at, {
          direction: `asc`,
          nulls: `last`,
        })
        .limit(1)
        .select(({ root }) => ({
          id: root.id,
          children: toArray(
            q
              .from({ child: childCollection })
              .where(({ child }) => eq(child.rootId, root.id)),
          ),
        })),
  })
  const publicRows = (): Array<LaterFallbackRow> =>
    live.toArray.map(({ id, children }) => ({
      id,
      children: children.map(({ id: childId }) => childId),
    }))
  let afterFinalPublication = false
  let publicationWait:
    LaterFallbackObservation[`finalWait`][`publication`] | undefined
  let settlementWait:
    LaterFallbackObservation[`finalWait`][`settlement`] | undefined
  const maybeResolveLoadSettled = () => {
    if (
      afterFinalPublication &&
      !rootCollection.isLoadingSubset &&
      (childDemand === `pending` || !live.isLoadingSubset)
    ) {
      settlementWait ??= `public idle`
      loadSettled.resolve()
    }
  }
  let primaryFailure: CapturedOracleFailure | undefined
  let heldCut: LaterFallbackObservation[`heldCut`]
  let heldPromiseCut: LaterFallbackObservation[`heldPromiseCut`]
  let readyChildCut: LaterFallbackObservation[`readyChildCut`]
  try {
    const preload = live.preload()
    void preload.catch(() => {})
    await flushPromises()
    const initial = { rows: publicRows(), status: live.status }
    const initialChildLoads = childLoads
    const initialChildPending = childGate.isPending()
    if (childDemand === `settled`) {
      childGate.resolve()
      await preload
      await flushPromises()
      readyChildCut = {
        rows: publicRows(),
        status: live.status,
        rootLoading: rootCollection.isLoadingSubset,
        liveLoading: live.isLoadingSubset,
      }
    }
    const beforeMutation = requests.map(({ options }) => options)
    unsubscribeRootLoading = rootCollection.on(
      `loadingSubset:change`,
      maybeResolveLoadSettled,
    )
    unsubscribeLiveLoading = live.on(
      `loadingSubset:change`,
      maybeResolveLoadSettled,
    )
    observer = live.subscribeChanges(
      (changes) => {
        if (changes.length === 0) return
        const rows = publicRows()
        publications.push({
          changes: changes.map((change) => ({
            type: change.type,
            key: change.key,
            value: {
              id: change.value.id,
              children: change.value.children.map(({ id }) => id),
            },
          })),
          rows,
        })
        const finalId = lateWrite ? 4 : response === `held-promise` ? 2 : 3
        if (rows.length === 1 && rows[0]?.id === finalId) {
          publicationWait ??= `public rows`
          finalPublication.resolve()
        }
      },
      { includeInitialState: false },
    )
    markerSync.begin()
    if (mutation === `delete-marker`)
      markerSync.write({ type: `delete`, key: 1 })
    else
      markerSync.write({
        type: `update`,
        value: { id: 1, rootId: 99 },
      })
    expect(markerSync.commit()).toBe(true)
    if (response === `held-receipt`) {
      const entryLimit = setTimeout(() => fallbackEntered.resolve(), 1500)
      try {
        await fallbackEntered.promise
      } finally {
        clearTimeout(entryLimit)
      }
      await flushPromises()
      heldCut = {
        rows: publicRows(),
        status: live.status,
        sourceHasRoot3: rootCollection.get(3) !== undefined,
        blockerStarted,
        blockerPending: blockerGate.isPending(),
        receiptPending,
        rootLoading: rootCollection.isLoadingSubset,
        liveLoading: live.isLoadingSubset,
      }
      blockerGate.resolve()
    }
    if (response === `held-promise` || lateWrite) {
      const entryLimit = setTimeout(() => fallbackEntered.resolve(), 1500)
      try {
        await fallbackEntered.promise
      } finally {
        clearTimeout(entryLimit)
      }
      await flushPromises()
      const rowsBeforeOverlap = publicRows()
      const publicationsBeforeOverlap = publications.length
      const sourceHasRoot3 = rootCollection.get(3) !== undefined
      const rootLoading = rootCollection.isLoadingSubset
      markerSync.begin()
      markerSync.write({
        type: `update`,
        value: { id: 2, rootId: lateWrite ? 4 : 2 },
      })
      const overlapCommitImmediate = markerSync.commit() === true
      await flushPromises()
      heldPromiseCut = {
        sourceHasRoot3,
        sourceHasRoot4: rootCollection.get(4) !== undefined,
        providerPending: providerGate.isPending(),
        rootLoading,
        cursorPageReleased: requests.some(
          ({ options }) =>
            options.orderBy && options.cursor && unloaded.has(options),
        ),
        rowsBeforeOverlap,
        rowsAfterOverlap: publicRows(),
        publicationsBeforeOverlap,
        overlapCommitImmediate,
      }
      providerGate.resolve()
    }
    // The later full-source cut has no synchronous scheduling promise. Wait
    // for its public change. The timer bounds a missing-event failure; the
    // final model check diagnoses it.
    const waitLimit = setTimeout(() => {
      publicationWait ??= `diagnostic timer`
      finalPublication.resolve()
    }, 1500)
    try {
      await finalPublication.promise
    } finally {
      clearTimeout(waitLimit)
    }
    // Row publication can precede provider settlement. A public idle read or
    // loading change establishes the existing cut; the timer only bounds waiting.
    afterFinalPublication = true
    maybeResolveLoadSettled()
    const settlementLimit = setTimeout(() => {
      settlementWait ??= `diagnostic timer`
      loadSettled.resolve()
    }, 1500)
    try {
      await loadSettled.promise
    } finally {
      clearTimeout(settlementLimit)
    }
    await flushPromises()
    const final = {
      rows: publicRows(),
      status: live.status,
      rootLoading: rootCollection.isLoadingSubset,
      liveLoading: live.isLoadingSubset,
    }
    const observation: LaterFallbackObservation = {
      response,
      childDemand,
      releaseError,
      releaseFailures,
      initial,
      initialChildLoads,
      initialChildPending,
      readyChildCut,
      beforeMutation,
      afterMutation: requests.slice(beforeMutation.length),
      fallbackEntry,
      heldCut,
      heldPromiseCut,
      final,
      publications: [...publications],
      commitReceipts: [...commitReceipts],
      markerCommitImmediate,
      cursorPageReleasedAfterSettlement: requests.some(
        ({ options }) =>
          options.orderBy && options.cursor && unloaded.has(options),
      ),
      finalWait: {
        publication: publicationWait!,
        settlement: settlementWait!,
      },
    }
    assertObservation(observation)
  } catch (error) {
    primaryFailure = { error }
  }
  blockerGate.resolve()
  providerGate.resolve()
  childGate.resolve()
  // A settlement failure is a distinct cleanup diagnostic if the public
  // comparison already failed. Bound the wait so cleanup still reports it.
  const awaitBlockerSettlement = async () => {
    if (!blockerSettlement) return
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        blockerSettlement,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () =>
              reject(new Error(`Later null fallback blocker did not settle`)),
            1500,
          )
        }),
      ])
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  }
  await finishOracleCleanup(
    primaryFailure,
    [
      awaitBlockerSettlement,
      () => observer?.unsubscribe(),
      () => unsubscribeRootLoading?.(),
      () => unsubscribeLiveLoading?.(),
      () => live.cleanup(),
      () => markerCollection.cleanup(),
      () => childCollection.cleanup(),
      () => rootCollection.cleanup(),
    ],
    `Later null fallback oracle cleanup failed`,
  )
}

// Record the finite fixture's data before a comparison or cleanup can fail.
// Requests contain only numeric/null constants and built-in order settings.
// structuredClone projects their data properties; live handles are summarized.
// The comparison below still receives the original request objects.
function checkLaterFallbackObservation(
  mutation: LaterFallbackMutation,
  observed: LaterFallbackObservation,
  observe?: (checkpoint: string, value: unknown) => void,
): void {
  const requestData = ({
    signal,
    subscription,
    ...data
  }: LoadSubsetOptions) => ({
    ...data,
    signalAborted: signal?.aborted,
    hasSubscription: subscription !== undefined,
  })
  observe?.(
    `post-fallback observation`,
    structuredClone({
      ...observed,
      beforeMutation: observed.beforeMutation.map(requestData),
      afterMutation: observed.afterMutation.map(({ options, served }) => ({
        options: requestData(options),
        served,
      })),
    }),
  )
  assertLaterFallbackObservation(mutation, observed)
}

function assertLaterFallbackObservation(
  mutation: LaterFallbackMutation,
  observed: LaterFallbackObservation,
): void {
  const lateWrite = observed.response === `held-promise-late-write`
  const heldPromise = observed.response === `held-promise` || lateWrite
  const initial = expectedLaterFallbackWindow(laterFallbackInitialMarkers)
  const afterFirst = expectedLaterFallbackWindow(
    laterFallbackMarkersAfter(mutation),
  )
  const final = expectedLaterFallbackWindow(
    heldPromise
      ? laterFallbackMarkersAfterOverlap(mutation, observed.response)
      : laterFallbackMarkersAfter(mutation),
    lateWrite
      ? [...laterFallbackRoots, laterFallbackLateRoot]
      : laterFallbackRoots,
  )
  // A diagnostic timer establishes no settlement. Judge the final public
  // loading read before retirement, including when no new event was needed.
  try {
    expect(observed.final.rootLoading).toBe(false)
    if (observed.childDemand === `settled`)
      expect(observed.final.liveLoading).toBe(false)
  } catch (error) {
    if (error instanceof Error && error.name === `AssertionError`)
      rejectAt(
        `post-fallback public settlement`,
        error,
        `root and settled child demand are idle`,
      )
    throw error
  }
  expect(observed.releaseFailures).toBe(observed.releaseError ? 1 : 0)
  expect(observed.markerCommitImmediate).toBe(true)
  const expectedReceipts = [
    { served: [1], fullSource: false, immediate: true },
    { served: [2], fullSource: false, immediate: true },
    {
      served: [3],
      fullSource: true,
      immediate: observed.response !== `held-receipt`,
    },
  ]
  if (lateWrite)
    expectedReceipts.push({ served: [4], fullSource: true, immediate: true })
  expect(observed.commitReceipts).toEqual(expectedReceipts)
  expect(observed.initial).toEqual({
    rows: initial.map(({ row }) => row),
    status: `loading`,
  })
  expect(observed.initialChildLoads).toBeGreaterThan(0)
  expect(observed.initialChildPending).toBe(true)
  if (observed.childDemand === `settled`) {
    expect(observed.readyChildCut).toEqual({
      rows: initial.map(({ row }) => row),
      status: `ready`,
      rootLoading: false,
      liveLoading: false,
    })
  } else expect(observed.readyChildCut).toBeUndefined()
  expect(observed.beforeMutation[0]?.orderBy).toHaveLength(1)
  expect(observed.beforeMutation[0]?.limit).toBe(1)
  expect(observed.beforeMutation[0]?.offset).toBe(0)
  expect(observed.beforeMutation[0]?.cursor).toBeUndefined()
  expect(
    observed.beforeMutation.some(
      (request) =>
        !request.orderBy &&
        !request.where &&
        !request.cursor &&
        request.limit === undefined,
    ),
  ).toBe(false)
  expect(
    observed.beforeMutation[0]?.orderBy?.[0]?.compareOptions,
  ).toMatchObject({ direction: `asc`, nulls: `last` })
  const orderedPageIndex = observed.afterMutation.findIndex(
    ({ options }) => options.orderBy && options.cursor,
  )
  expect(orderedPageIndex).toBeGreaterThanOrEqual(0)
  expect(observed.afterMutation[orderedPageIndex]?.served).toEqual([2])
  expect(
    observed.afterMutation[orderedPageIndex]?.options.orderBy?.[0]
      ?.compareOptions,
  ).toMatchObject({ direction: `asc`, nulls: `last` })
  const fullSource = observed.afterMutation.filter(
    ({ options }) =>
      !options.orderBy &&
      !options.where &&
      !options.cursor &&
      options.limit === undefined &&
      options.offset === undefined,
  )
  if (heldPromise) expect(fullSource.length).toBeGreaterThanOrEqual(1)
  else expect(fullSource).toHaveLength(1)
  expect(fullSource[0]?.served).toEqual(lateWrite ? [1, 2, 3, 4] : [1, 2, 3])
  expect(observed.afterMutation.indexOf(fullSource[0]!)).toBeGreaterThan(
    orderedPageIndex,
  )
  // The old window can remain until the later load settles, or a coherent
  // empty window can publish when its marker disappears. Neither is an
  // initial-load timing promise; callback replay checks either publication.
  const allowedIntermediateRows = [initial.map(({ row }) => row), []]
  expect(allowedIntermediateRows).toContainEqual(observed.fallbackEntry?.rows)
  expect([`loading`, `ready`]).toContain(observed.fallbackEntry?.status)
  if (observed.response === `held-receipt`) {
    expect(allowedIntermediateRows).toContainEqual(observed.heldCut?.rows)
    expect(observed.heldCut).toMatchObject({
      sourceHasRoot3: false,
      blockerStarted: true,
      blockerPending: true,
      receiptPending: true,
      rootLoading: true,
      liveLoading: true,
    })
    expect([`loading`, `ready`]).toContain(observed.heldCut?.status)
  } else expect(observed.heldCut).toBeUndefined()
  if (heldPromise) {
    expect(observed.heldPromiseCut).toMatchObject({
      sourceHasRoot3: true,
      sourceHasRoot4: false,
      providerPending: true,
      rootLoading: true,
      overlapCommitImmediate: true,
    })
    if (lateWrite) {
      expect(observed.heldPromiseCut?.cursorPageReleased).toBe(false)
      try {
        expect(observed.cursorPageReleasedAfterSettlement).toBe(true)
      } catch (error) {
        if (error instanceof Error && error.name === `AssertionError`)
          rejectAt(
            `post-fallback finite retirement`,
            error,
            `settled full-source recovery retires finite cursor demand`,
          )
        throw error
      }
    }
    const beforeOverlap = observed.heldPromiseCut?.rowsBeforeOverlap
    const afterOverlap = observed.heldPromiseCut?.rowsAfterOverlap
    expect([
      initial.map(({ row }) => row),
      [],
      afterFirst.map(({ row }) => row),
    ]).toContainEqual(beforeOverlap)
    const allowedAfterOverlap = [initial.map(({ row }) => row), []]
    if (!lateWrite) allowedAfterOverlap.push(final.map(({ row }) => row))
    if (beforeOverlap?.[0]?.id === afterFirst[0]?.row.id)
      allowedAfterOverlap.push(afterFirst.map(({ row }) => row))
    expect(allowedAfterOverlap).toContainEqual(afterOverlap)
  } else expect(observed.heldPromiseCut).toBeUndefined()
  expect(observed.final.rows).toEqual(final.map(({ row }) => row))
  // A throwing release is an adapter bug that fails no load, so it leaves
  // the status to the load results.
  expect([`loading`, `ready`]).toContain(observed.final.status)
  // Changes may be split across publications. At each callback, applying
  // its changes to the prior public snapshot must match the rows a reader
  // sees there; the flattened delta must match the finite join model.
  const visible = new Map<string | number, LaterFallbackRow>(
    initial.map(({ key, row }) => [key, row]),
  )
  const changes = observed.publications.flatMap(({ changes: batch, rows }) => {
    for (const change of batch) {
      if (change.type === `delete`) visible.delete(change.key)
      else visible.set(change.key, change.value)
    }
    expect(rows.length).toBeLessThanOrEqual(1)
    expect(rows).toEqual([...visible.values()])
    return batch
  })
  const expectedChanges: Array<LaterFallbackChange> = [
    { type: `delete`, key: initial[0]!.key, value: initial[0]!.row },
    { type: `insert`, key: final[0]!.key, value: final[0]!.row },
  ]
  if (heldPromise) {
    const firstReplacement = afterFirst[0]!
    const earlyChanges = observed.publications
      .slice(0, observed.heldPromiseCut?.publicationsBeforeOverlap)
      .flatMap(({ changes: batch }) => batch)
    const firstReplacementPublished =
      observed.heldPromiseCut?.rowsBeforeOverlap[0]?.id ===
      firstReplacement.row.id
    const firstInsert: LaterFallbackChange = {
      type: `insert`,
      key: firstReplacement.key,
      value: firstReplacement.row,
    }
    expect(
      earlyChanges.filter(({ key }) => key === firstReplacement.key),
    ).toEqual(firstReplacementPublished ? [firstInsert] : [])
    if (firstReplacementPublished) {
      expectedChanges.push(firstInsert, {
        type: `delete`,
        key: firstReplacement.key,
        value: firstReplacement.row,
      })
    }
  }
  const byKey = (left: LaterFallbackChange, right: LaterFallbackChange) =>
    Number(left.key) - Number(right.key)
  expect([...changes].sort(byKey)).toEqual(expectedChanges.sort(byKey))
  expect([...visible.values()]).toEqual(final.map(({ row }) => row))
}

describe(`post-publication null fallback oracle`, () => {
  const cases: Array<{
    mutation: LaterFallbackMutation
    response: LaterFallbackResponse
    childDemand: LaterFallbackChildDemand
  }> = ([`delete-marker`, `retarget-marker`] as const).flatMap((mutation) => [
    { mutation, response: `literal-true`, childDemand: `pending` },
    { mutation, response: `promise`, childDemand: `pending` },
    { mutation, response: `held-receipt`, childDemand: `pending` },
    { mutation, response: `held-receipt`, childDemand: `settled` },
    { mutation, response: `held-promise`, childDemand: `pending` },
    { mutation, response: `held-promise`, childDemand: `settled` },
    { mutation, response: `held-promise-late-write`, childDemand: `pending` },
    { mutation, response: `held-promise-late-write`, childDemand: `settled` },
  ])
  async function runLaterFallbackCase(
    { mutation, response, childDemand }: (typeof cases)[number],
    observe?: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    await observeLaterFallback(mutation, response, childDemand, (observed) =>
      checkLaterFallbackObservation(mutation, observed, observe),
    )
  }
  oracleProperty({
    id: `ordered-work.lifecycle-later-fallback`,
    law: {
      statement: `A null-boundary full-source fallback that starts after first publication keeps the public window and change events coherent with the independent window.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Two marker actions crossed with literal, Promise, held-receipt, held-Promise, and late-write responses, and pending or settled child demand.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: cases,
    label: ({ mutation, response, childDemand }) =>
      `keeps the public window and change events coherent after ${mutation} with ${response} and ${childDemand} child demand`,
    ...lifecycleJudgment(runLaterFallbackCase),
    check: (_plan, _observations, verdict) => verdict,
    // A wrong observation that leaves the final rows correct, but publishes
    // the obsolete winner and then retracts it, must fail the comparison on
    // the held-promise history its old witness used.
    calibrations: [
      ...[
        {
          name: `attributes missing cursor retirement after public settlement`,
          law: `settled full-source recovery retires finite cursor demand at post-fallback finite retirement`,
          rootLoading: false,
        },
        {
          name: `checks public settlement before cursor retirement`,
          law: `root and settled child demand are idle at post-fallback public settlement`,
          rootLoading: true,
        },
      ].map(({ name, law, rootLoading }) => ({
        name,
        law,
        history: { enumerated: 6 },
        driver: (
          plan: { history: (typeof cases)[number] },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          observeComparison(plan, observe, () =>
            observeLaterFallback(
              plan.history.mutation,
              plan.history.response,
              plan.history.childDemand,
              (observed) => {
                checkLaterFallbackObservation(
                  plan.history.mutation,
                  observed,
                  observe,
                )
                checkLaterFallbackObservation(
                  plan.history.mutation,
                  {
                    ...observed,
                    final: { ...observed.final, rootLoading },
                    cursorPageReleasedAfterSettlement: false,
                  },
                  observe,
                )
              },
            ),
          ),
      })),
      {
        name: `rejects a stale window event after an overlapping held provider result`,
        law: `calibration: stale window event`,
        driver: (
          plan: { history: (typeof cases)[number] },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          observeComparison(plan, observe, async () => {
            if (
              !isDeepStrictEqual(plan.history, {
                mutation: `delete-marker`,
                response: `held-promise`,
                childDemand: `settled`,
              })
            )
              return runLaterFallbackCase(plan.history, observe)
            await observeLaterFallback(
              `delete-marker`,
              `held-promise`,
              `settled`,
              (observed) => {
                checkLaterFallbackObservation(
                  `delete-marker`,
                  observed,
                  observe,
                )
                const final = expectedLaterFallbackWindow(
                  laterFallbackMarkersAfterOverlap(`delete-marker`),
                )[0]!
                const stale = expectedLaterFallbackWindow(
                  laterFallbackMarkersAfter(`delete-marker`),
                )[0]!
                // This wrong result leaves the final rows correct, but publishes the
                // obsolete winner and then retracts it after the overlap.
                const wrong: LaterFallbackObservation = {
                  ...observed,
                  publications: [
                    ...observed.publications,
                    {
                      changes: [
                        { type: `delete`, key: final.key, value: final.row },
                        { type: `insert`, key: stale.key, value: stale.row },
                      ],
                      rows: [stale.row],
                    },
                    {
                      changes: [
                        { type: `delete`, key: stale.key, value: stale.row },
                        { type: `insert`, key: final.key, value: final.row },
                      ],
                      rows: [final.row],
                    },
                  ],
                }
                // Exactly the old matcher: any thrown value is the check rejecting
                // the wrong observation.
                try {
                  checkLaterFallbackObservation(`delete-marker`, wrong, observe)
                } catch (error) {
                  rejectAt(
                    `calibration: stale window event`,
                    error instanceof Error ? error : new Error(String(error)),
                  )
                }
              },
            )
          }),
      },
    ],
  })

  // The first lease's throwing release is reported uncaught, once, after the
  // fallback publishes its replacement.
  async function runLaterFallbackCleanupFailure(
    mutation: LaterFallbackMutation,
    observe?: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    // The subscription reports the throwing release uncaught, once: it is
    // an adapter bug, not a load result.
    const uncaught = captureMicrotaskErrors()
    try {
      await observeLaterFallback(
        mutation,
        `literal-true`,
        `pending`,
        (observed) =>
          checkLaterFallbackObservation(mutation, observed, observe),
        true,
      )
      await flushPromises()
    } finally {
      uncaught.restore()
    }
    expect(uncaught.errors.map(String)).toEqual([
      `Error: first ordered acquisition release failed`,
    ])
  }
  oracleProperty({
    id: `ordered-work.lifecycle-later-fallback-cleanup`,
    law: {
      statement: `A throwing release of the first ordered lease is reported uncaught once, and the later fallback still publishes a coherent replacement window.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The delete-marker and retarget-marker actions with a literal-true response and pending child demand.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: [`delete-marker`, `retarget-marker`] as const,
    label: (mutation) =>
      `reports the first lease's cleanup failure after the ${mutation} fallback publishes its replacement`,
    ...lifecycleJudgment(runLaterFallbackCleanupFailure),
    check: (_plan, _observations, verdict) => verdict,
  })
})

describe(`nullable multi-term lifecycle product`, () => {
  async function runNullableCell(scenario: Scenario): Promise<void> {
    const result = await assertHistory(scenario)
    expect(result.orderedRequests).toBeGreaterThan(0)
    expect(
      scenario.nullable!.primary.nulls === `first`
        ? result.fullSourceRequests
        : result.tieRequests,
    ).toBeGreaterThan(0)
    expect(result.repaired).toBe(scenario.repair)
  }
  oracleProperty({
    id: `ordered-work.lifecycle-nullable-cells`,
    law: {
      statement: `Nullable multi-term histories match the finite lifecycle reference, with ordered work and the tie or full-source acquisition that their null placement requires.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The 22 nullable lifecycle cells.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: nullableLifecycleCells,
    label: (scenario) =>
      `observes nullable tie and lifecycle coordinates: ${JSON.stringify(scenario)}`,
    ...lifecycleJudgment(runNullableCell),
    check: (_plan, _observations, verdict) => verdict,
    // A wrong secondary order or null placement in the live loader output must
    // fail an assertion on the first cell, the history its old witness used.
    calibrations: ([`secondary-order`, `null-placement`] as const).map(
      (fault) => ({
        name: `rejects a wrong ${fault} through live loader output`,
        law: `calibration: ${fault}`,
        driver: (
          plan: { history: Scenario },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          observeComparison(plan, observe, async () => {
            if (!isDeepStrictEqual(plan.history, nullableLifecycleCells[0]))
              return runNullableCell(plan.history)
            await assertHistory(plan.history)
            try {
              await assertHistory(plan.history, fault)
            } catch (error) {
              // Exactly the old matcher: only an assertion failure counts as
              // the check rejecting the wrong output.
              if (error instanceof Error && error.name === `AssertionError`)
                rejectAt(`calibration: ${fault}`, error)
              throw error
            }
          }),
      }),
    ),
  })
  async function runNullableDirectionCell({
    primaryDirection,
    secondaryDirection,
  }: (typeof nullableDirectionCells)[number]): Promise<void> {
    const representative = nullableLifecycleCells[0]!
    await assertHistory({
      ...representative,
      nullable: {
        primary: {
          ...representative.nullable!.primary,
          direction: primaryDirection,
        },
        secondary: {
          ...representative.nullable!.secondary,
          direction: secondaryDirection,
        },
      },
    })
  }
  oracleProperty({
    id: `ordered-work.lifecycle-nullable-directions`,
    law: {
      statement: `The primary and secondary directions of a nullable multi-term order are independent: each overlay of the first nullable cell matches the finite lifecycle reference.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The four direction overlays of the first nullable lifecycle cell.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: nullableDirectionCells,
    label: ({ primaryDirection, secondaryDirection }) =>
      `keeps primary ${primaryDirection} and secondary ${secondaryDirection} direction independent`,
    ...lifecycleJudgment(runNullableDirectionCell),
    check: (_plan, _observations, verdict) => verdict,
  })

  const { multiplier } = readOracleRunConfig()
  const assertNullableHistory = async (scenario: Scenario) => {
    const result = await assertHistory(scenario)
    compareAt(`ordered-lifecycle-oracle.property.test.ts:2467`, () =>
      expect(result.orderedRequests).toBeGreaterThan(0),
    )
    compareAt(`ordered-lifecycle-oracle.property.test.ts:2468`, () =>
      expect(result.repaired).toBe(scenario.repair),
    )
    compareAt(`ordered-lifecycle-oracle.property.test.ts:2469`, () =>
      expect(
        scenario.nullable!.primary.nulls === `first`
          ? result.fullSourceRequests
          : result.tieRequests,
      ).toBeGreaterThan(0),
    )
  }
  const nullableTimeout = Math.max(10000, multiplier * 1500)

  oracleProperty({
    id: `ordered-work.nullable-lifecycle`,
    law: {
      statement: `Nullable multi-term histories match the finite lifecycle reference`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The existing bounded history grammar and controlled-provider observations; this registration preserves the existing independent judgment.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: {
      arbitrary: nullableLifecycleArbitrary,
      runs: 20,
      fixedSeeds: [93472],
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) =>
      observeComparison(history, observe, async () => {
        const scenario = history

        await assertNullableHistory(scenario)
      }),
    check: (_history, _observations, verdict) => verdict,
    timeout: nullableTimeout,
  })
})

describe(`synchronous initial full-source settlement refinement`, () => {
  async function runFullSourceSettlementCell({
    feature,
    settlement,
  }: (typeof fullSourceSettlementCells)[number]): Promise<void> {
    const observed = await observeFullSourceSettlement(feature, settlement)
    assertFullSourceRequest(observed.requests[0])
    assertInitialSettlementObservation(observed.immediate, settlement, {
      allowColdLoaderAsync: observed.loaderCold,
    })
    expect(observed.settled).toEqual({ rows: [1, 2], status: `ready` })
  }
  oracleProperty({
    id: `ordered-work.lifecycle-full-source`,
    law: {
      statement: `A requiresFullSource plan's first full-source request completes the initial window at the synchronous checkpoint when the adapter returns literal true (allowing one cold loader microtask on unindexed on-demand sources).`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, atomic window publication, and the 2026-11-28 lazy on-demand loader decision.`,
      limits: `The full-source features crossed with synchronous and Promise settlement.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: fullSourceSettlementCells,
    label: ({ feature, settlement }) =>
      `publishes the complete initial ${feature} window at the ${settlement} checkpoint`,
    ...lifecycleJudgment(runFullSourceSettlementCell),
    check: (_plan, _observations, verdict) => verdict,
  })

  async function runEagerFullSourceSettlement(
    feature: (typeof fullSourceFeatures)[number],
  ): Promise<void> {
    // An eager source answers every local snapshot synchronously.
    assertInitialSettlementObservation(
      await observeEagerFullSourceSettlement(feature),
      `synchronous`,
    )
  }
  oracleProperty({
    id: `ordered-work.lifecycle-eager-full-source`,
    law: {
      statement: `Over an eager source, every full-source feature publishes its complete initial window at the synchronous checkpoint.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Each full-source feature over an eager source.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: fullSourceFeatures,
    label: (feature) =>
      `publishes the complete initial ${feature} window over an eager source at the synchronous checkpoint`,
    ...lifecycleJudgment(runEagerFullSourceSettlement),
    check: (_plan, _observations, verdict) => verdict,
  })
})

// The refinement checks compare production observations with the models they
// name. observeHistory compares each history with its finite reference inside
// the driver. compareNullable is the nullable-order model; the palette table is
// its authority, and expectNullableOrderMatchesPalette anchors the model to it.

/**
 * A fulfilled initial prefix cannot retire itself before replay starts.
 *
 * The primary request oracle owns the release-scope relation. This native
 * receiver supplies actual starts, applied receipts, adapter-result fulfillment
 * and unloads to that same relation. It compares their immutable snapshots
 * before replay-route prerequisites, so a later route failure cannot mask an
 * earlier release violation. Cleanup, replay and cancellation are distinct
 * phases; their releases are outside this quiet initial-prefix observation.
 *
 * The generated grammar varies physical page/prefix paths, later response
 * delivery, numeric translation and positive scaling. Both physical tie-order
 * configurations remain legal. These ranks are distinct, so this grammar
 * claims no tie-permutation distinction. The delivery choice
 * controls the replay acquisition, not the initial prefix. Each declared state
 * therefore combines the earlier scope cut with a later observed coordinate;
 * it does not claim two initial-prefix delivery schedules. Width1/offset0 and
 * one ascending numeric order remain this receiver's bounded domain. Other
 * owners vary window shapes and directions.
 *
 * Four constructors preserve all drawn numeric and physical-tie-order axes.
 * Every built history must enter both of its route-qualified states, giving
 * five measured histories per state in each normal fixed/random campaign.
 * Generated draws are additional. Zero spacing, missing scope observations and
 * an unobserved replay route are not admitted as receiving evidence. The fixed
 * histories reconstruct the earlier diagnostic traces through this same
 * production driver and comparison, without their own expected result.
 */
type NativePrefixReleaseHistory = {
  acquisitionPath: `page` | `prefix`
  delivery: `before-provider-response` | `after-provider-response`
  providerTieOrder: `ascending-key` | `descending-key`
  rankOffset: number
  rankStep: number
}
const nativePrefixReleaseArbitrary = fc.record<NativePrefixReleaseHistory>(
  {
    acquisitionPath: fc.constantFrom(`page` as const, `prefix` as const),
    delivery: fc.constantFrom(
      `before-provider-response` as const,
      `after-provider-response` as const,
    ),
    providerTieOrder: fc.constantFrom(
      `ascending-key` as const,
      `descending-key` as const,
    ),
    rankOffset: fc.integer({ min: -1000, max: 1000 }),
    rankStep: fc.integer({ min: 1, max: 10 }),
  },
  { noNullPrototype: true },
)
const nativePrefixReleaseRoutes = ([`page`, `prefix`] as const).flatMap(
  (acquisitionPath) =>
    ([`before-provider-response`, `after-provider-response`] as const).map(
      (delivery) => ({ acquisitionPath, delivery }),
    ),
)
const nativePrefixReleaseCuts = [
  `initial prefix scope before replay admission`,
  `replay response after initial prefix scope`,
] as const
const nativePrefixReleaseState = (
  route: Pick<NativePrefixReleaseHistory, `acquisitionPath` | `delivery`>,
  cut: (typeof nativePrefixReleaseCuts)[number],
) => `${route.acquisitionPath}, ${route.delivery}: ${cut}`
const nativePrefixReleaseStates = (
  route: Pick<NativePrefixReleaseHistory, `acquisitionPath` | `delivery`>,
) => nativePrefixReleaseCuts.map((cut) => nativePrefixReleaseState(route, cut))
const nativePrefixReleaseConstruction = (
  route: Pick<NativePrefixReleaseHistory, `acquisitionPath` | `delivery`>,
) => `${route.acquisitionPath}, ${route.delivery}: initial-prefix release scope`
const nativePrefixScopeCheckpoint = `native prefix release scope cut`

// Wrong-observation controls use the same native release record and shared
// primary scope check. They do not make the adapter actually release a lease.
// Larger-prefix/full-source permission controls remain with the primary shared
// relation; this property adds no native fallback or broad-coverage claim.
function corruptNativePrefixRelease(
  observations: ReadonlyArray<Observation>,
  allegedCoverage: `self` | `pending-prefix` | `cursor`,
): ReadonlyArray<Observation> {
  return observations.map((entry) => {
    if (entry.checkpoint !== nativePrefixScopeCheckpoint) return entry
    const cut = structuredClone(entry.value) as NativePrefixScopeCut
    const member = [...cut.acquisitions]
      .reverse()
      .find(
        (request) =>
          request.prefixLimit !== undefined &&
          request.applied &&
          request.fulfilled &&
          request.syncRunGeneration === cut.syncRunGeneration,
      )
    if (!member)
      throw new Error(`Native scope calibration has no applied prefix`)
    const released = { ...member, active: false }
    const candidates: Array<NativePrefixScopeAcquisition> = [released]
    if (allegedCoverage !== `self`)
      candidates.push({
        ...member,
        index: member.index + 1,
        active: true,
        prefixLimit:
          allegedCoverage === `cursor` ? undefined : member.prefixLimit! + 1,
        cursor: allegedCoverage === `cursor`,
        fulfilled: allegedCoverage !== `pending-prefix`,
      })
    cut.releases.push({
      released: member.index,
      syncRunGeneration: cut.syncRunGeneration,
      beforeReplayAdmission: true,
      acquisitions: candidates,
    })
    return { ...entry, value: cut }
  })
}

oracleProperty({
  id: `ordered-work.lifecycle-prefix-release-scope`,
  law: {
    statement: `An initial fulfilled prefix remains acquired until a distinct later applied read covers it; a later replay-route prerequisite cannot hide an earlier release violation.`,
    authority: `ARCHITECTURE.md: Ordered requests, continuation, and recovery (ordinary prefix retirement); Source cancellation and applied settlement. The shared primary ordinary-prefix scope relation supplies the judgment.`,
    limits: `One real on-demand Collection and live-query Collection, ascending finite numeric rank, width1/offset0, page/prefix acquisition and both later replay-answer delivery schedules. Initial-prefix scope is compared before replay admission; cleanup and replay releases retain their existing laws. No real provider, framework, new fallback, equal-prefix retirement requirement or native broader-coverage claim.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
    'src/query/live/ordered-source-loader.ts',
  ],
  histories: {
    arbitrary: nativePrefixReleaseArbitrary,
    runs: 24,
    fixedSeeds: [20261203],
    states: nativePrefixReleaseRoutes.flatMap(nativePrefixReleaseStates),
    bases: 5,
    constructed: nativePrefixReleaseRoutes.map((route) => ({
      name: nativePrefixReleaseConstruction(route),
      enters: nativePrefixReleaseStates(route),
      build: (
        base: NativePrefixReleaseHistory,
      ): NativePrefixReleaseHistory => ({ ...base, ...route }),
    })),
    fixed: ([`page`, `prefix`] as const).map((acquisitionPath) => ({
      name: `${acquisitionPath}: fulfilled initial prefix before replay`,
      history: {
        acquisitionPath,
        delivery: `before-provider-response` as const,
        providerTieOrder: `ascending-key` as const,
        rankOffset: 0,
        rankStep: 1,
      },
    })),
  },
  model: (history, observations) => recordedComparison(history, observations),
  driver: async (history, observe) => {
    const initialCuts: Array<NativePrefixScopeCut> = []
    await observeComparison(history, observe, async () => {
      const result = await observeHistory(
        {
          ...history,
          window: `keep`,
          outcome: `resolve`,
          syncRun: `retain`,
          barrier: `replay`,
        },
        undefined,
        (checkpoint, value) => observe(checkpoint, structuredClone(value)),
        (value) => {
          const cut = structuredClone(value)
          initialCuts.push(cut)
          observe(nativePrefixScopeCheckpoint, cut)
          const verdict = nativePrefixScopeVerdict(cut)
          if (verdict.kind === `violation`)
            rejectAt(
              verdict.checkpoint,
              new Error(verdict.difference),
              verdict.law,
            )
        },
      )
      // Coordinates come from actual native requests, applied writes and the
      // provider-response gate. History labels do not certify their delivery.
      observe(`native prefix release history completed`, {
        coordinates: [...result.coordinates],
      })
      const cut = initialCuts.at(-1)
      const [acquisitionPath, delivery] = result.coordinates
      if (
        !cut ||
        (acquisitionPath !== `page` && acquisitionPath !== `prefix`) ||
        (delivery !== `before-provider-response` &&
          delivery !== `after-provider-response`)
      )
        return
      const route: Pick<
        NativePrefixReleaseHistory,
        `acquisitionPath` | `delivery`
      > = { acquisitionPath, delivery }
      const initialPrefix = cut.acquisitions.find(
        (request) =>
          request.prefixLimit !== undefined &&
          request.applied &&
          request.fulfilled &&
          request.syncRunGeneration === cut.syncRunGeneration &&
          request.indexed === (acquisitionPath === `page`),
      )
      if (
        cut.beforeReplayAdmission &&
        cut.preloadFulfilled &&
        initialPrefix !== undefined
      )
        observe(
          `reach`,
          nativePrefixReleaseState(
            route,
            `initial prefix scope before replay admission`,
          ),
        )
      if (
        initialPrefix !== undefined &&
        result.coordinates[3] === `resolve` &&
        result.coordinates[4] === `retain` &&
        result.coordinates[5] === `replay`
      )
        observe(
          `reach`,
          nativePrefixReleaseState(
            route,
            `replay response after initial prefix scope`,
          ),
        )
    })
  },
  check: (history, observations, verdict) => {
    const cut = observations.find(
      ({ checkpoint }) => checkpoint === nativePrefixScopeCheckpoint,
    )?.value as NativePrefixScopeCut | undefined
    if (cut) {
      const scope = nativePrefixScopeVerdict(cut)
      if (scope.kind === `violation`)
        return {
          ...scope,
          ...(verdict.kind === `violation` ? { cause: verdict.cause } : {}),
        }
    }
    if (verdict.kind === `violation`) return verdict
    // Let an original setup, runtime or cleanup error decide. Only a complete
    // native history owes its route states; none is inferred from a short trace.
    if (
      !observations.some(
        ({ checkpoint }) =>
          checkpoint === `native prefix release history completed`,
      )
    )
      return verdict
    const missing = nativePrefixReleaseStates(history).filter(
      (state) =>
        !observations.some(
          ({ checkpoint, value }) => checkpoint === `reach` && value === state,
        ),
    )
    return missing.length
      ? {
          kind: `violation`,
          law: `constructed reach`,
          checkpoint: `native initial-prefix release scope receiving facts`,
          difference: `Missing composed native states: ${missing.join(`, `)}`,
        }
      : verdict
  },
  calibrations: [
    ...nativePrefixReleaseRoutes.flatMap((route) =>
      nativePrefixReleaseStates(route).map((state) => ({
        name: `rejects missing ${state}`,
        history: { constructed: nativePrefixReleaseConstruction(route) },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            ({ checkpoint, value }) =>
              checkpoint !== `reach` || value !== state,
          ),
      })),
    ),
    ...([`self`, `pending-prefix`, `cursor`] as const).map((coverage) => ({
      name: `rejects native prefix release with ${coverage} alleged coverage`,
      history: {
        constructed: nativePrefixReleaseConstruction(
          nativePrefixReleaseRoutes[0]!,
        ),
      },
      law: `ordinary prefix replacement scope`,
      corrupt: (observations: ReadonlyArray<Observation>) =>
        corruptNativePrefixRelease(observations, coverage),
    })),
  ],
  timeout: 120_000,
})
