/**
 * # Does ordered acquisition do only the work its result requires?
 *
 * This oracle owns the work promise of ordered acquisition: an ordered live
 * query or Effect does only the source work its result requires, checked on
 * its rows, publications and adapter requests after each step. It owns
 * `src/query/live/ordered-source-loader.ts`, `src/query/subset-dedupe.ts`,
 * `src/indexes/btree-index.ts`, `createLiveQueryCollection`, `createEffect`,
 * `compileQuery`, and the ordered snapshot and subscription code in
 * `src/collection/`.
 *
 * ```ts
 * createLiveQueryCollection(orderedQuery) // → rows equal to an independent filter, sort and window recomputation
 *                                         // → one complete initial publication, after joined demand settles
 *                                         // → no duplicate finite request, within the per-row request bound
 * createEffect({ query: orderedQuery })   // → the same rows and publications as that live Collection
 * live.utils.setWindow({ offset, limit }) // → the settled window stays public until the complete new window publishes
 * ```
 *
 * Row truth and work truth are different laws. An ordered query must match an
 * independent filter/sort/window recomputation. It must also avoid duplicate
 * finite requests, partial initial publications, and cross-source suppression
 * when joined loads overlap or replay.
 * `pagination-oracle.property.test.ts` owns general ordered-window rows and
 * publication.
 * This file checks rows again at eager indexed and joined work cuts so a work
 * bound cannot pass by dropping required rows.
 * Direct LEFT-joined filters require a finite indexed root prefix, settlement
 * of child demand before continuation, and one complete initial publication.
 * Custom collation uses one full-source request. An underfilled unindexed
 * prefix grows by bounded doubling while growth adds rows, then stays short
 * when growth adds none. Both wait for joined demand before publishing an
 * anti-join result.
 * Demand for a separate include cannot hold the ordered root continuation.
 * An empty joined replay still wakes held Effect deltas.
 * An initial Effect with skipInitial waits for joined demand before it starts
 * publishing callbacks. Only joined-source readiness rechecks that demand.
 * If another source changes an ordered source during Effect startup, the
 * buffered change still invalidates its settled prefix before callbacks run.
 * A window move started during existing joined demand waits for its later root
 * refill and publication. Joined demand cannot discard a repair continuation.
 * A root replay that finishes during joined demand can still owe a refill.
 * The preceding repair window stays public until that refill settles.
 * The authority is `packages/db/src/query/live/ARCHITECTURE.md`, especially
 * "Ordered requests, continuation, and recovery", "Atomic window publication",
 * and the initial-readiness law. This owner checks the local, controlled
 * adapter boundary for these laws. It does not establish provider collation,
 * remote relation-hint evaluation, or arbitrary source scheduling.
 *
 * The value model is a plain sorted array. The work recorder captures normalized
 * request shapes with and without order hints, graph schedules, publications,
 * and errors.
 * Live Collections and Effects receive the same scenario and must agree with
 * each other and the model. Exhaustive small domains cover ties, eligibility,
 * direction, and middle-row count; generated runs vary the same grammar.
 * The driver starts a real live-query Collection or Effect over controlled
 * source Collections. It compares complete public rows and callback-visible
 * publications after initial preload/demand settlement and after each named
 * mutation or repair checkpoint. Adapter requests and work counts are separate
 * observations; they are not public rows or evidence of remote provider work.
 *
 * Counts are contract bounds, not timing benchmarks. They check established
 * request and graph-scheduling behavior only where the test names that promise.
 * These scenarios exercise local evaluation; they do not model a remote adapter
 * applying a relation hint.
 */
import { isDeepStrictEqual } from 'node:util'
import { fc } from '@fast-check/vitest'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  vi,
} from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { localOnlyCollectionOptions } from '../../src/local-only.js'
import { createDeferred } from '../../src/deferred.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { INDEX_RUNTIME } from '../../src/indexes/index-runtime.js'
import { createEffect } from '../../src/query/effect.js'
import { getLoadSubsetDemandKey } from '../../src/query/ir-stable-identity.js'
import { DeduplicatedLoadSubset } from '../../src/query/subset-dedupe.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { include } from '../../src/query/index.js'
import {
  and,
  eq,
  gt,
  gte,
  isNull,
  isUndefined,
  lte,
  not,
  or,
} from '../../src/query/builder/functions.js'
import { Func, PropRef, Value } from '../../src/query/ir.js'
import { optimizeExpressionWithIndexes } from '../../src/utils/index-optimization.js'
import { getQueryIR } from '../../src/query/builder/index.js'
import {
  differs,
  isGeneratedOracleCampaign,
  oracleFixedSeed,
  oracleProperty,
  oracleReplayRequested,
  pass,
  readOracleRunConfig,
  violation,
} from '../oracle-config.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { flushPromises } from '../utils.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import {
  compareAt,
  observeComparison,
  recordedComparison,
  rejectAt,
} from './ordered-comparison-oracle.js'
import { receiveOrderedCompilerCacheHistory } from './ordered-compiler-cache-driver.js'
import { registerOrderedDateAccessorHistories } from './ordered-date-accessor-oracle.js'
import { registerOrderedDateReportHistories } from './ordered-date-report-oracle.js'
import { registerIndexedWindowMoveWorkHistories } from './ordered-window-move-work-oracle.js'
import { createDateMoveObservation } from './ordered-date-move-observation.js'
import { createPrimitivePrefixObservation } from './ordered-primitive-prefix-observation.js'
import { registerPrefixTransitionHistories } from './ordered-prefix-transition-oracle.js'
import { registerNullishStartupHistories } from './ordered-nullish-startup-oracle.js'
import { receiveNullishStartup } from './ordered-nullish-startup-driver.js'
import { registerStaleCursorWindowHistories } from './ordered-stale-cursor-window-oracle.js'
import {
  dateBoundaryRange,
  registerDateIndexedWorkHistories,
} from './ordered-date-work-oracle.js'
import { receiveOrderedJoinedPlanHistory } from './ordered-joined-plan-driver.js'
import { receiveJoinedReplay } from './ordered-joined-replay-driver.js'
import {
  ProviderEntryProbe,
  entryVerdict,
} from './ordered-provider-entry-oracle.js'
import {
  compareRows,
  expectDistinctRequests,
  expectInitialWindows,
  expectNoProviderStart,
  expectRawWindow,
  requestFingerprint,
  rowsForScenario,
} from './ordered-work-support.js'
import { copiedRow } from './ordered-work-fixtures.js'
import {
  FULL_JOIN_SEED,
  MAX_OPTIMISTIC_WINDOW_REQUESTS,
  OPTIMISTIC_ACQUISITION_OBSERVATION_TURNS,
  boundaryRanks,
  boundedRepairCostViolations,
  copyOptimisticWindowPublication,
  deleteVisibleCommand,
  eagerCase,
  eagerFullJoinCase,
  eagerHeldCase,
  eagerJoinedCase,
  eagerJoinedGapCase,
  eagerOrder,
  eagerProvenReportCase,
  eagerWindow,
  eagerWindowMatches,
  exhaustiveScenarios,
  expectEagerWindow,
  fillerRows,
  heldEagerWindowVerdict,
  isJoinedFilter,
  optimisticWindowViolations,
  prefixLeavesWindowShort,
  referenceOptimisticWindow,
  scenarioArbitrary,
} from './ordered-work-model-oracle.js'
import type { Marker, Row, Scenario } from './ordered-work-support.js'
import type {
  EntryRules,
  ProviderEntry,
} from './ordered-provider-entry-oracle.js'
import type {
  ClosedEagerWindow,
  EagerCase,
  EagerCommand,
  HeldEagerWindowObservation,
  OptimisticWindowCase,
  OptimisticWindowExtent,
  OptimisticWindowObservation,
  OptimisticWindowPublication,
} from './ordered-work-model-oracle.js'
import type {
  PrefixAdapterAnswer,
  PrefixAdapterAttempt,
  PrefixBoundarySelection,
  PrefixTransitionEvent,
  PrefixTransitionObservation,
} from './ordered-prefix-transition-oracle.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { IndexReader } from '../../src/indexes/base-index.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type {
  JoinedReplayHistory,
  JoinedReplayTrace,
} from './ordered-joined-replay-driver.js'
import type {
  JoinedWindowProbe,
  OrderedJoinedPlanHistory,
} from './ordered-joined-plan-driver.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { DateIndexedWorkObservation } from './ordered-date-work-oracle.js'
import type { IndexedWindowMoveObservation } from './ordered-window-move-work-oracle.js'
import type { BasicExpression } from '../../src/query/ir.js'

// A joined filter's marker in the eager harness. `rowId` is the join key,
// matched against a root row's `link`; `key` identifies the marker.
type JoinMarker = { key: number; rowId: number }
// Result-row ids at or above this name a matched (root row, marker) pair.
const PAIR_ID = 1_000_000

type JoinFilter = `two-alias` | `joined-only` | `some` | `none` | `to-one`

// These recorder categories describe only the presence of adapter orderBy.
// With-order combines indexed pages and unindexed prefixes. Without-order
// combines tie-boundary requests and filtered or unfiltered full-source loads;
// it does not describe the local query order.
type RequestObservation = {
  kind: `with-order` | `without-order`
  key: string | undefined
  fingerprint: string
  hasCursor: boolean
  limit: number | undefined
  offset: number | undefined
  lastKey: string | number | undefined
}

type ConsumerObservation = {
  rows: Array<Row>
  requests: Array<RequestObservation>
  compareRequestTrace: boolean
  publications: Array<Array<Row>>
  errors: Array<string>
  live: boolean
}

// The joined provider selects keys. The model can compute the complete window
// from that set and the root provider's rows without any acquisition bookkeeping.
// A complete replacement prefix checks that the hold ends once its result is
// proven. Short prefixes force a refill, including an empty one-row window or
// a partially filled two-row window. An explicit truncate also tests a replay
// that supersedes the original repair before the repair reaches retirement.
const joinedReplaySchedules = ([`collection`, `effect`] as const).flatMap(
  (receiver) =>
    ([1, 2] as const).flatMap((limit) =>
      ([`explicit`, `retirement`] as const).flatMap((trigger) =>
        [true, false].flatMap((holdJoined) =>
          ([`complete`, `refill`, `refill-rejection`] as const).map(
            (answer) => ({
              receiver,
              limit,
              trigger,
              answer,
              holdJoined,
              initial: Array.from({ length: 8 }, (_, index) => ({
                id: index + 1,
                rank: index + 1,
              })),
              replacement: Array.from({ length: 8 }, (_, index) => ({
                id: index + 11,
                rank: index + 1,
              })),
              eligible: [
                1,
                2,
                3,
                4,
                6,
                7,
                15,
                16,
                ...Array.from(
                  { length: answer === `complete` ? limit : limit - 1 },
                  (_, index) => index + 11,
                ),
              ],
            }),
          ),
        ),
      ),
    ),
)

const joinedReplayHistories: Array<JoinedReplayHistory> = [false, true].flatMap(
  (indexed) => [
    ...joinedReplaySchedules.map((schedule) => ({ ...schedule, indexed })),
    ...joinedReplaySchedules
      .filter(
        ({ trigger, answer }) =>
          trigger === `explicit` && answer !== `complete`,
      )
      .map((schedule) => ({
        ...schedule,
        indexed,
        trigger: `reload` as const,
      })),
    ...joinedReplaySchedules
      .filter(({ answer, limit }) => answer !== `complete` && limit === 2)
      .map((schedule) => ({
        ...schedule,
        indexed,
        literalRoot: true,
        eligible: [1, 2, 3, 4, 6, 7, 11, 18],
      })),
    ...joinedReplaySchedules
      .filter(
        ({ trigger, answer, holdJoined }) =>
          trigger === `retirement` && answer === `complete` && holdJoined,
      )
      .flatMap((schedule) => {
        const { replacement, limit } = schedule
        const backgroundKey = replacement.at(-1)!.id
        return [
          undefined,
          ...replacement.slice(0, limit).map(({ id }) => id),
        ].map((deleteKey) => ({
          ...schedule,
          indexed,
          eligible: [
            ...schedule.eligible,
            ...replacement.slice(limit + 1).map(({ id }) => id),
          ],
          retirementWrite: { backgroundKey, deleteKey },
        }))
      }),
    ...joinedReplaySchedules
      .filter(({ answer, holdJoined }) => answer === `refill` && holdJoined)
      .flatMap((schedule) => {
        const rows = schedule.replacement.map(({ id, rank }) => ({
          id: id + 10,
          rank,
        }))
        const writes = [
          { type: `update`, value: { ...rows[0]!, rank: rows.length + 1 } },
          { type: `delete`, key: rows[0]!.id },
        ] as const
        const settlements = [`fulfills`, `rejects`] as const
        return settlements.flatMap((outcome) =>
          settlements.flatMap((obsoleteRefill) =>
            (outcome === `fulfills` ? writes : [undefined]).map(
              (subsequentWrite) => ({
                ...schedule,
                indexed,
                laterReplay: { rows, subsequentWrite, outcome, obsoleteRefill },
                eligible: [...schedule.eligible, ...rows.map(({ id }) => id)],
              }),
            ),
          ),
        )
      }),
    // Move while the replay is held. The positive windows all need a row
    // beyond the replayed prefix. A zero limit needs no replacement rows.
    ...joinedReplaySchedules
      .filter(
        ({ receiver, limit, holdJoined }) =>
          receiver === `collection` && limit === 2 && holdJoined,
      )
      .flatMap((schedule) =>
        (schedule.answer === `complete`
          ? [{ offset: 0, limit: 0 }]
          : [
              { offset: 0, limit: 1 },
              { offset: 0, limit: 3 },
              { offset: 1, limit: 2 },
            ]
        ).map((move) => ({
          ...schedule,
          indexed,
          move,
          eligible: [1, 2, 3, 4, 6, 7, 15, 16, 17, 18],
        })),
      ),
  ],
)

function matchesJoinFilter(row: Row, joinFilter: JoinFilter): boolean {
  return joinFilter === `none` ? !row.eligible : row.eligible
}

// The existing initial model: authored rows are already in query order. An
// index or acquired prefix never supplies expected membership to this model.
function referenceInitialConsumerRows(
  truth: ReadonlyArray<Row>,
  joinFilter: JoinFilter,
  width = 2,
): Array<Row> {
  return truth
    .filter((row) => matchesJoinFilter(row, joinFilter))
    .slice(0, width)
}

let harnessId = 0

// New histories supply the same source contract through independent row truth
// and provider tie order. These are fixture parameters, not loader state.
type InitialTieKeyInput = { id: number; key: string | number }
type InitialTiePublicCut = {
  phase: `target` | `reference`
  cut: `attached` | `callback` | `settled`
  rows: Array<Row>
  sourceRows: Array<Row>
  markerRows: Array<Marker>
  keys: Array<InitialTieKeyInput>
  ready: boolean
  synchronous: boolean
}

type JoinedContinuationFixture = {
  observe: (checkpoint: string, value: unknown) => void
}

type InitialTieFixture = {
  rows: ReadonlyArray<Row>
  width: 1 | 2
  permutation: `ascending public key` | `descending public key`
  response: `literal true` | `promise`
  observe: (checkpoint: string, value: unknown) => void
}

// Provider order follows the actual received terms. A key term, if supplied,
// wins before the fixture permutation; only values equal under every term
// may use a different provider tie order. The public model never calls this.
function compareInitialTieRequest(
  order: NonNullable<LoadSubsetOptions[`orderBy`]>,
  left: Row,
  right: Row,
): number {
  for (const term of order) {
    const a = evaluateReferenceExpression(term.expression, left)
    const b = evaluateReferenceExpression(term.expression, right)
    if (
      typeof a !== `number` ||
      typeof b !== `number` ||
      !Number.isFinite(a) ||
      !Number.isFinite(b)
    )
      throw new Error(
        `The initial-tie provider received an unsupported nonnumeric order term`,
      )
    const value = term.compareOptions.direction === `desc` ? b - a : a - b
    if (value !== 0) return value
  }
  return 0
}

async function observeConsumer(
  kind: `collection` | `effect`,
  scenario: Scenario,
  joinFilter: JoinFilter = `two-alias`,
  delayJoinedDemand = false,
  removeJoinedMarker = false,
  loadingMode: `indexed` | `unindexed` | `custom` = `indexed`,
  entryProbe?: ProviderEntryProbe,
  initialTie?: InitialTieFixture,
  joinedContinuation?: JoinedContinuationFixture,
): Promise<ConsumerObservation> {
  type Sync = Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const truth = (
    initialTie
      ? initialTie.rows.map((row) => ({ ...row }))
      : rowsForScenario(scenario)
  ).sort(compareRows(scenario.direction))
  const sourceSize = truth.length
  // The reference evaluates relation existence from authoritative marker
  // membership. It does not use the compiler's predicate classifier.
  const matchingTruth = truth.filter((row) =>
    matchesJoinFilter(row, joinFilter),
  )
  const rowToDelete =
    !removeJoinedMarker &&
    matchingTruth.length >= 3 &&
    matchingTruth[0]!.rank !== matchingTruth[1]!.rank
      ? matchingTruth[0]
      : undefined
  const delivered = new Set<number>()
  const requests: Array<RequestObservation> = []
  const errors: Array<string> = []
  const effectRows = new Map<number, Row>()
  const joinedLoadGate = createDeferred<void>()
  let joinedRequests = 0
  const deliveredMarkers = new Set<number>()
  const joinedMarkerWork: Array<Promise<void>> = []
  let joinedObserverFailed = false
  let joinedObserverFailure: unknown
  const observeJoined = (checkpoint: string, value: unknown) => {
    if (joinedObserverFailed) throw joinedObserverFailure
    try {
      joinedContinuation?.observe(checkpoint, value)
    } catch (error) {
      joinedObserverFailed = true
      joinedObserverFailure = error
      throw error
    }
  }
  let sync!: Sync
  let markerSync!: Parameters<SyncConfig<Marker, number>[`sync`]>[0]

  const apply = async (rows: ReadonlyArray<Row>, sequence?: number) => {
    const fresh = rows.filter((row) => !delivered.has(row.id))
    if (fresh.length === 0) return
    sync.begin()
    for (const row of fresh) {
      delivered.add(row.id)
      sync.write({ type: `insert`, value: { ...row } })
    }
    const receipt = sync.commit()
    entryProbe?.receipt(sequence, receipt === true)
    if (receipt !== true) await receipt
  }

  // Optional entry observation preserves each default provider answer.
  // Invocation return is recorded outside this existing asynchronous answer.
  const completeLoadSubset = async (
    options: LoadSubsetOptions,
    sequence?: number,
  ) => {
    const hasOrderHint = options.orderBy !== undefined
    requests.push({
      kind: hasOrderHint ? `with-order` : `without-order`,
      key: getLoadSubsetDemandKey(options),
      fingerprint: requestFingerprint(options),
      hasCursor: options.cursor !== undefined,
      limit: options.limit,
      offset: options.offset,
      lastKey: options.cursor?.lastKey,
    })
    if (requests.length > truth.length * 3 + 4) {
      throw new Error(`ordered loading did not reach a fixed point`)
    }

    const matching = options.where
      ? truth.filter(
          (row) => evaluateReferenceExpression(options.where!, row) === true,
        )
      : truth

    if (!hasOrderHint) {
      if (sequence !== undefined)
        entryProbe?.answer(
          sequence,
          matching.map(({ id }) => id),
        )
      await apply(
        matching.filter((row) => !delivered.has(row.id)),
        sequence,
      )
      entryProbe?.applied(
        sequence,
        matching.map(({ id }) => id),
      )
      return
    }

    const candidates = options.cursor
      ? matching.filter(
          (row) =>
            evaluateReferenceExpression(options.cursor!.whereFrom, row) ===
            true,
        )
      : matching.slice(options.offset ?? 0)
    const page = candidates.slice(0, options.limit)
    if (sequence !== undefined)
      entryProbe?.answer(
        sequence,
        page.map(({ id }) => id),
      )
    if (page.length > 0) {
      await apply(page, sequence)
    }
    entryProbe?.applied(
      sequence,
      page.map(({ id }) => id),
    )
  }

  // This optional receiving path is confined to the new initial-window law.
  // Default callers retain their existing complete ordered/predicate answers.
  // Complete answer rows are selected before duplicate-suppressed writes. A
  // Promise never claims success before its actual establishing receipt.
  const initialTieApplied = new Set<number>()
  let initialTiePhase: `target` | `reference` = `target`
  let initialTieAnswers = 0
  let initialTieSynchronous = true
  const initialTieMissing: Array<{ supplied: number; missing: number }> = []
  const completeInitialTieSubset = (
    options: LoadSubsetOptions,
    sequence?: number,
  ): true | Promise<void> => {
    if (!initialTie) throw new Error(`Missing initial-tie fixture`)
    const ordered = options.orderBy !== undefined
    requests.push({
      kind: ordered ? `with-order` : `without-order`,
      key: getLoadSubsetDemandKey(options),
      fingerprint: requestFingerprint(options),
      hasCursor: options.cursor !== undefined,
      limit: options.limit,
      offset: options.offset,
      lastKey: options.cursor?.lastKey,
    })
    // The existing finite apparatus guard remains unmarked. It is not a Work
    // law or a semantic mutant rejection for this new geometry.
    if (requests.length > truth.length * 3 + 4)
      throw new Error(`initial tie fixture did not reach a fixed point`)
    const matching = options.where
      ? truth.filter(
          (row) => evaluateReferenceExpression(options.where!, row) === true,
        )
      : [...truth]
    const candidates = options.cursor
      ? matching.filter(
          (row) =>
            evaluateReferenceExpression(options.cursor!.whereFrom, row) ===
            true,
        )
      : matching
    const providerRows = options.orderBy
      ? [...candidates].sort(
          (left, right) =>
            compareInitialTieRequest(options.orderBy!, left, right) ||
            (initialTie.permutation === `ascending public key`
              ? left.id - right.id
              : right.id - left.id),
        )
      : candidates
    const page = ordered
      ? (options.cursor
          ? providerRows
          : providerRows.slice(options.offset ?? 0)
        ).slice(0, options.limit)
      : providerRows
    const pageKeys = new Set(page.map(({ id }) => id))
    // An explicit later key term is honored above. This fact records actual
    // comparison equality, rather than assuming authored rank-only hints.
    const missingEqualOrder =
      options.orderBy !== undefined && options.limit !== undefined
        ? page.flatMap((row) =>
            row.eligible
              ? matching
                  .filter(
                    (other) =>
                      other.eligible &&
                      !pageKeys.has(other.id) &&
                      !source.has(other.id) &&
                      compareInitialTieRequest(options.orderBy!, other, row) ===
                        0,
                  )
                  .map((other) => ({ supplied: row.id, missing: other.id }))
              : [],
          )
        : []
    if (initialTiePhase === `target`)
      initialTieMissing.push(...missingEqualOrder)
    initialTie.observe(`initial tie actual request terms`, {
      sequence,
      // The existing recorder tags supported same-copy IR as plain request
      // data. Selection and application still use the original request.
      phase: initialTiePhase,
      fingerprint: requestFingerprint(options),
    })
    initialTie.observe(`initial tie complete authored answer`, {
      phase: initialTiePhase,
      sequence,
      rows: page.map(({ id }) => id),
      missingEqualOrder,
    })
    if (sequence !== undefined)
      entryProbe?.answer(
        sequence,
        page.map(({ id }) => id),
      )
    const fresh = page.filter((row) => !delivered.has(row.id))
    let receipt: true | Promise<void> = true
    if (fresh.length > 0) {
      sync.begin()
      for (const row of fresh) {
        delivered.add(row.id)
        sync.write({ type: `insert`, value: { ...row } })
      }
      const applied = sync.commit()
      entryProbe?.receipt(sequence, applied === true)
      receipt = applied === true ? true : applied.then(() => undefined)
    } else if (page.some(({ id }) => !initialTieApplied.has(id))) {
      // A duplicate-only literal success cannot bypass an earlier pending
      // establishing receipt. Such fixture reentry needs an explicit path.
      throw new Error(`Initial-tie duplicate rows have no applied receipt`)
    }
    const applied = () => {
      for (const row of page) initialTieApplied.add(row.id)
      entryProbe?.applied(
        sequence,
        page.map(({ id }) => id),
      )
      initialTie.observe(`initial tie authored input applied`, {
        phase: initialTiePhase,
        sequence,
        rows: page.map(({ id }) => id),
      })
    }
    if (receipt !== true) return receipt.then(applied)
    applied()
    return initialTie.response === `literal true` ? true : Promise.resolve()
  }

  const source = createCollection<Row, number>({
    id: `ordered-consumer-${kind}-${harnessId++}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    startSync: true,
    autoIndex: loadingMode === `unindexed` ? `off` : `eager`,
    defaultIndexType: loadingMode === `unindexed` ? undefined : BTreeIndex,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: (options) => {
            const answer = initialTie
              ? completeInitialTieSubset
              : completeLoadSubset
            return entryProbe
              ? entryProbe.invoke(options, (sequence) => {
                  const result = answer(options, sequence)
                  if (initialTie && initialTiePhase === `target`) {
                    initialTieAnswers++
                    initialTieSynchronous &&= result === true
                  }
                  initialTie?.observe(`initial tie answer actually returned`, {
                    phase: initialTiePhase,
                    sequence,
                    kind: result === true ? `literal true` : `promise`,
                  })
                  return result
                })
              : answer(options)
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const markers = truth
    .filter(({ eligible }) => eligible)
    .map(({ id }) => ({ id, rowId: id }))
  const markerSource = createCollection<Marker, number>({
    id: `ordered-marker-${kind}-${harnessId++}`,
    getKey: ({ id }) => id,
    syncMode: delayJoinedDemand || joinedContinuation ? `on-demand` : `eager`,
    startSync: true,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        markerSync = operations
        const { begin, write, commit, markReady } = operations
        if (delayJoinedDemand) {
          markReady()
          return {
            loadSubset: async ({ where, signal }) => {
              joinedRequests++
              await joinedLoadGate.promise
              const fresh = markers.filter(
                (marker) =>
                  !deliveredMarkers.has(marker.id) &&
                  (!where ||
                    evaluateReferenceExpression(where, marker) === true),
              )
              if (fresh.length === 0) return
              begin()
              for (const marker of fresh) {
                deliveredMarkers.add(marker.id)
                write({ type: `insert`, value: marker })
              }
              const receipt = commit(signal)
              if (receipt !== true) await receipt
            },
            unloadSubset: () => {},
          }
        }
        if (joinedContinuation) {
          markReady()
          return {
            loadSubset: (options) => {
              const sequence = joinedRequests++
              observeJoined(`joined marker adapter entry`, {
                sequence,
                fingerprint: requestFingerprint(options),
              })
              const answer = async () => {
                // This receiving path owes no particular acquisition shape.
                const complete = markers.filter(
                  (marker) =>
                    !options.where ||
                    evaluateReferenceExpression(options.where, marker) === true,
                )
                observeJoined(`joined marker complete answer`, {
                  sequence,
                  rows: complete.map((marker) => ({ ...marker })),
                })
                const fresh = complete.filter(
                  (marker) => !deliveredMarkers.has(marker.id),
                )
                if (fresh.length > 0) {
                  begin()
                  for (const marker of fresh) {
                    deliveredMarkers.add(marker.id)
                    write({ type: `insert`, value: marker })
                  }
                  const receipt = commit(options.signal)
                  observeJoined(`joined marker commit receipt`, {
                    sequence,
                    immediate: receipt === true,
                    freshKeys: fresh.map(({ id }) => id),
                  })
                  if (receipt !== true) await receipt
                }
                // An empty complete answer is distinct from a duplicate-only
                // answer. Installed rows record application, not model truth.
                observeJoined(`joined marker answer applied`, {
                  sequence,
                  rows: complete.map((marker) => ({ ...marker })),
                  installed: [...markerSource.values()].map(
                    ({ id, rowId }) => ({
                      id,
                      rowId,
                    }),
                  ),
                })
              }
              const result = answer()
              const tracked = result.then(
                () => {
                  observeJoined(`joined marker adapter answer fulfilled`, {
                    sequence,
                  })
                },
                (error: unknown) => {
                  observeJoined(`joined marker adapter answer rejected`, {
                    sequence,
                  })
                  throw error
                },
              )
              joinedMarkerWork.push(tracked)
              return tracked
            },
            unloadSubset: () => {},
          }
        }
        begin()
        for (const marker of markers) {
          write({ type: `insert`, value: marker })
        }
        commit()
        markReady()
        return undefined
      },
    },
  })

  let live: ReturnType<typeof createLiveQueryCollection> | undefined
  let effect: ReturnType<typeof createEffect> | undefined
  const publications: Array<Array<Row>> = []
  const rawPublications: Array<Array<Row>> = []
  const initialTieCuts: Array<InitialTiePublicCut> = []
  const initialTieTargetKeys: Array<InitialTieKeyInput> = []
  const initialTieReferenceKeys: Array<InitialTieKeyInput> = []
  let initialTieExposure:
    { id: number; keys: Array<string | number> } | undefined
  const recordInitialTieCut = (cut: InitialTiePublicCut[`cut`]) => {
    if (!initialTie) return
    // These reads occur inside the callback, not after commit() returns: a
    // publishing source transaction can be visible before its receipt ledger.
    const value: InitialTiePublicCut = {
      phase: initialTiePhase,
      cut,
      rows: (live ? [...live.values()] : [...effectRows.values()]).map(
        copiedRow,
      ),
      sourceRows: [...source.values()].map(copiedRow),
      markerRows: [...markerSource.values()].map(({ id, rowId }) => ({
        id,
        rowId,
      })),
      keys: live
        ? [...live.values()].map((row) => ({
            id: row.id as number,
            key: row.$key,
          }))
        : [...effectRows].map(([key, row]) => ({ id: row.id, key })),
      ready: live ? live.status === `ready` : false,
      synchronous: initialTieAnswers > 0 && initialTieSynchronous,
    }
    initialTieCuts.push(value)
    initialTie.observe(`initial tie public cut`, value)
  }
  let referenceSubscription:
    ReturnType<typeof source.subscribeChanges> | undefined
  let subscription:
    ReturnType<NonNullable<typeof live>[`subscribeChanges`]> | undefined
  const query = (q: InitialQueryBuilder) => {
    const joined = q
      .from({ row: source })
      .leftJoin({ marker: markerSource }, ({ row, marker }) =>
        eq(row.id, joinFilter === `to-one` ? marker.id : marker.rowId),
      )
      .where(({ row, marker }) => {
        switch (joinFilter) {
          case `joined-only`:
          case `to-one`:
            return gte(marker.rowId, 0)
          case `some`:
            return not(isUndefined(marker.rowId))
          case `none`:
            return isUndefined(marker.rowId)
          case `two-alias`:
            return eq(row.id, marker.rowId)
        }
      })
    const labelRanks = new Map(truth.map(({ label, rank }) => [label, rank]))
    const ordered =
      loadingMode === `custom`
        ? joined.orderBy(({ row }) => row.label, {
            direction: scenario.direction,
            stringSort: `custom`,
            compare: (a, b) => labelRanks.get(a)! - labelRanks.get(b)!,
          })
        : joined.orderBy(({ row }) => row.rank, scenario.direction)
    return (rowToDelete ? ordered.orderBy(({ row }) => row.id, `asc`) : ordered)
      .limit(initialTie?.width ?? 2)
      .select(({ row }) => ({
        id: row.id,
        rank: row.rank,
        eligible: row.eligible,
        label: row.label,
      }))
  }

  const visibleRows = () =>
    (live ? [...live.values()] : [...effectRows.values()])
      .map(({ id, rank, eligible, label }) => ({ id, rank, eligible, label }))
      .sort(compareRows(scenario.direction))

  return withHistoryCleanup(
    async () => {
      // This receiver supplies a real native rank index before query startup. Its
      // presence is a fixture premise, not an assertion about cursor strategy.
      if (joinedContinuation) {
        const index = source.createIndex((row) => row.rank, {
          indexType: BTreeIndex,
          options: {
            compareOptions: {
              direction: scenario.direction,
              nulls: `first`,
              stringSort: `locale`,
            },
          },
        })
        observeJoined(`joined continuation native root index`, {
          native: index instanceof BTreeIndex,
          rank: index.matchesField([`rank`]),
          ordered: index.supportsOrderOptimization === true,
        })
      }
      let preload: Promise<void> | undefined
      if (kind === `collection`) {
        live = createLiveQueryCollection(query)
        subscription = live.subscribeChanges(() => {
          publications.push(visibleRows())
          rawPublications.push([...live!.values()].map(copiedRow))
          recordInitialTieCut(`callback`)
        })
        recordInitialTieCut(`attached`)
        preload = live.preload()
      } else {
        effect = createEffect<Row, number>({
          query,
          onBatch: (events) => {
            for (const event of events) {
              if (event.type === `exit`) effectRows.delete(event.key)
              else effectRows.set(event.key, { ...event.value })
              if (initialTie && event.type !== `exit`) {
                if (initialTiePhase === `target`)
                  initialTieTargetKeys.push({
                    id: event.value.id,
                    key: event.key,
                  })
                else {
                  initialTieReferenceKeys.push({
                    id: event.value.id,
                    key: event.key,
                  })
                  if (
                    event.type === `enter` &&
                    initialTieExposure?.id === event.value.id
                  )
                    initialTieExposure.keys.push(event.key)
                }
              }
            }
            publications.push(visibleRows())
            if (initialTie)
              initialTie.observe(`initial tie Effect events`, {
                phase: initialTiePhase,
                events: events.map(({ type, key, value }) => ({
                  type,
                  key,
                  value: copiedRow(value),
                })),
              })
            recordInitialTieCut(`callback`)
          },
          onSourceError: (error) => errors.push(error.message),
        })
      }

      if (delayJoinedDemand) {
        await vi.waitFor(() => expect(joinedRequests).toBeGreaterThan(0))
        for (let turn = 0; turn < sourceSize * 3 + 6; turn++) {
          await flushPromises()
        }
        if (loadingMode === `indexed`)
          expect(
            requests.filter(
              ({ kind: requestKind }) => requestKind === `with-order`,
            ),
          ).toHaveLength(1)
        else if (loadingMode === `custom`) expect(requests).toHaveLength(1)
        else
          expect(requests.some(({ limit }) => limit === undefined)).toBe(true)
        joinedLoadGate.resolve()
      }
      if (entryProbe) {
        const completeInitial = async () => {
          await preload
          for (let turn = 0; turn < truth.length * 3 + 6; turn++)
            await flushPromises()
        }
        const cut = await entryProbe.initialCut(completeInitial())
        if (cut === `entry violation`) {
          // The new companion judges actual entry Work before unpublished rows.
          // Existing callers never enter this branch or lose a row comparison.
          return {
            rows: visibleRows(),
            requests: requests.map((request) => ({ ...request })),
            compareRequestTrace: false,
            publications: publications.map((rows) => rows.map(copiedRow)),
            errors: [...errors],
            live: live ? live.status === `ready` : effect?.disposed === false,
          }
        }
      } else {
        await preload
        for (let turn = 0; turn < truth.length * 3 + 6; turn++)
          await flushPromises()
      }

      if (joinedObserverFailed) throw joinedObserverFailure
      const rows = visibleRows()
      if (joinFilter === `none` && !delayJoinedDemand) {
        expect(
          [...markerSource.values()].map(({ rowId }) => rowId).sort(),
        ).toEqual(markers.map(({ rowId }) => rowId).sort())
      }
      if (initialTie) {
        recordInitialTieCut(`settled`)
        // Freeze every target observation and Work fact before reference work.
        // The reference may make missing inputs arrive; those later rows must
        // never repair the copied target that the independent model judges.
        const target = {
          rows: (live ? [...live.values()] : [...effectRows.values()]).map(
            copiedRow,
          ),
          requests: requests.map((request) => ({ ...request })),
          compareRequestTrace: false,
          publications: publications.map((values) => values.map(copiedRow)),
          errors: [...errors],
          live: live ? live.status === `ready` : effect?.disposed === false,
        }
        initialTie.observe(`initial tie public snapshots`, {
          consumer: kind,
          // Qualify the first attachment cut from the entire frozen target
          // chain. Deferring every acquisition until preload cannot erase a
          // synchronous obligation merely because none returned at attachment.
          synchronous: initialTieAnswers > 0 && initialTieSynchronous,
          cuts: initialTieCuts.filter(({ phase }) => phase === `target`),
        })
        initialTie.observe(`completed initial tie rows`, target.rows)
        initialTie.observe(`completed initial tie health`, {
          errors: target.errors,
          live: target.live,
        })
        initialTie.observe(`initial tie target frozen`, target)
        initialTiePhase = `reference`
        initialTie.observe(`initial tie phase`, { phase: initialTiePhase })
        entryProbe?.setEpoch({
          authoredWindowEpoch: 1,
          authoredDataEpoch: 0,
          phase: `settled`,
        })
        const expectedMembers = truth.filter(({ eligible }) => eligible)
        const sameMembers = (
          actual: ReadonlyArray<Row>,
          expected: ReadonlyArray<Row>,
        ) =>
          isDeepStrictEqual(
            [...actual].sort((a, b) => a.id - b.id).map(copiedRow),
            [...expected].sort((a, b) => a.id - b.id).map(copiedRow),
          )
        const keys = new Map<number, string | number>()
        const retainKey = (id: number, key: string | number) => {
          if (
            !expectedMembers.some((row) => row.id === id) ||
            (typeof key !== `string` && typeof key !== `number`) ||
            (keys.has(id) && !sameInitialTiePublicKey(keys.get(id)!, key)) ||
            [...keys].some(
              ([other, value]) =>
                other !== id && sameInitialTiePublicKey(value, key),
            )
          )
            throw new Error(
              `Initial-tie reference supplied incomplete, duplicate or unstable public keys`,
            )
          keys.set(id, key)
        }
        const drainReference = async () => {
          for (let turn = 0; turn < truth.length * 3 + 6; turn++)
            await flushPromises()
          if (errors.length || effect?.disposed)
            throw new Error(`Initial-tie public-key reference failed`)
        }
        // Every reference first establishes complete root input independently
        // of the target loader's continuation. This is a separate public source
        // subscription; its exact normalized result waits for applied receipts.
        // The @internal result observer is driver evidence, never model truth.
        let completeInputResult: true | Promise<void> | undefined
        initialTie.observe(`initial tie reference complete root demand`, {
          phase: initialTiePhase,
        })
        referenceSubscription = source.subscribeChanges(() => {}, {
          includeInitialState: true,
          onLoadSubsetResult: (result, options) => {
            if (
              options.where !== undefined ||
              options.limit !== undefined ||
              options.cursor !== undefined ||
              (options.offset !== undefined && options.offset !== 0)
            )
              throw new Error(
                `Initial-tie reference did not request the complete root scope`,
              )
            completeInputResult = result
            initialTie.observe(`initial tie reference complete root result`, {
              phase: initialTiePhase,
              kind: result === true ? `literal true` : `promise`,
              fingerprint: requestFingerprint(options),
            })
          },
        })
        if (completeInputResult === undefined)
          throw new Error(
            `Initial-tie complete root reference supplied no result`,
          )
        if (completeInputResult !== true) await completeInputResult
        initialTie.observe(`initial tie reference complete root settled`, {
          phase: initialTiePhase,
          kind: completeInputResult === true ? `literal true` : `promise`,
        })
        await drainReference()
        const completeRoot = [...source.values()].map(copiedRow)
        if (!sameMembers(completeRoot, truth))
          throw new Error(
            `Initial-tie reference lacks full authored root input`,
          )
        initialTie.observe(`initial tie reference root input`, {
          rows: completeRoot,
        })
        if (live) {
          // One receiving Collection, widened only after the target freeze.
          // Membership/value validation precedes using its opaque key input;
          // its returned order never supplies the model's expected order.
          for (let repeat = 0; repeat < 2; repeat++) {
            await live.utils.setWindow({ offset: 0, limit: truth.length })
            await drainReference()
            const referenceRows = [...live.values()]
            if (!sameMembers(referenceRows.map(copiedRow), expectedMembers))
              throw new Error(
                `Initial-tie widened Collection reference omitted authored members`,
              )
            for (const row of referenceRows)
              retainKey(row.id as number, row.$key)
            initialTie.observe(`initial tie reference Collection read`, {
              repeat,
              rows: referenceRows.map(copiedRow),
              keys: referenceRows.map((row) => ({ id: row.id, key: row.$key })),
            })
          }
        } else {
          // Keep the original Effect graph. Each marker exposure starts from
          // empty and forces a fresh singleton enter, twice for each eligible
          // pair. Target output never seeds the key input.
          const replaceMarkers = async (next: ReadonlyArray<Marker>) => {
            initialTie.observe(`initial tie reference marker input`, {
              rows: next.map((row) => ({ ...row })),
            })
            markerSync.begin()
            for (const value of markerSource.values())
              markerSync.write({
                type: `delete`,
                value: { id: value.id, rowId: value.rowId },
              })
            for (const value of next)
              markerSync.write({ type: `insert`, value: { ...value } })
            const receipt = markerSync.commit()
            if (receipt !== true) await receipt
            await drainReference()
            const actualMarkers = [...markerSource.values()]
              .map(({ id, rowId }) => ({ id, rowId }))
              .sort((a, b) => a.id - b.id)
            if (
              !isDeepStrictEqual(
                actualMarkers,
                [...next].sort((a, b) => a.id - b.id),
              )
            )
              throw new Error(
                `Initial-tie Effect reference marker input did not apply`,
              )
          }
          await replaceMarkers([])
          if (effectRows.size)
            throw new Error(`Initial-tie Effect reference did not become empty`)
          for (let repeat = 0; repeat < 2; repeat++) {
            for (const row of expectedMembers) {
              initialTieExposure = { id: row.id, keys: [] }
              await replaceMarkers([{ id: row.id, rowId: row.id }])
              if (
                !sameMembers([...effectRows.values()], [row]) ||
                !initialTieExposure.keys.length
              )
                throw new Error(
                  `Initial-tie Effect reference did not expose its authored singleton`,
                )
              for (const key of initialTieExposure.keys) retainKey(row.id, key)
              initialTie.observe(`initial tie reference Effect singleton`, {
                repeat,
                row: copiedRow(row),
                keys: [...initialTieExposure.keys],
              })
              initialTieExposure = undefined
              await replaceMarkers([])
              if (effectRows.size)
                throw new Error(
                  `Initial-tie Effect reference retained a departed singleton`,
                )
            }
          }
          await replaceMarkers(markers)
          if (
            !sameMembers(
              [...effectRows.values()],
              referenceInitialTieWindowForKeys(
                truth,
                initialTie.width,
                scenario.direction,
                keys,
              ),
            )
          )
            throw new Error(
              `Initial-tie Effect reference did not restore its complete keyed window`,
            )
          for (const { id, key } of [
            ...initialTieTargetKeys,
            ...initialTieReferenceKeys,
          ])
            if (!keys.has(id) || !sameInitialTiePublicKey(keys.get(id)!, key))
              throw new Error(
                `Initial-tie Effect key changed between target, repeated exposure and restoration`,
              )
        }
        if (keys.size !== expectedMembers.length)
          throw new Error(`Initial-tie public-key reference is incomplete`)
        const keyInput = [...keys].map(([id, key]) => ({ id, key }))
        initialTie.observe(`initial tie public key reference`, {
          consumer: kind,
          rows: expectedMembers.map(copiedRow),
          keys: keyInput,
        })
        initialTie.observe(`initial tie missing eligible ordered tie`, {
          pairs: initialTieMissing,
          earlierEligibleTieMissing: initialTieMissing.some(
            ({ supplied, missing }) =>
              compareInitialTiePublicKeys(
                keys.get(missing)!,
                keys.get(supplied)!,
              ) < 0,
          ),
        })
        return target
      }

      const expected = referenceInitialConsumerRows(truth, joinFilter)
      // Freeze the actual semantic-comparison input before cleanup can join
      // any later marker work. Later observations cannot establish this cut.
      if (joinedContinuation)
        observeJoined(`joined continuation comparison input frozen`, {
          rows: rows.map(copiedRow),
        })
      // Forward the existing row judgment at its original settlement cut.
      compareAt(`completed ordered source rows`, () =>
        expect(
          rows,
          JSON.stringify({ kind, scenario, requests, publications }),
        ).toEqual(expected),
      )
      if (live) {
        expectRawWindow(
          [...live.values()].map(copiedRow),
          expected,
          scenario.direction,
          rowToDelete !== undefined,
        )
        expectInitialWindows(
          rawPublications,
          expected,
          scenario.direction,
          rowToDelete !== undefined,
        )
      }
      for (const publication of publications) {
        expect(publication).toEqual(expected.slice(0, publication.length))
      }
      const semanticPublications = publications.filter(
        (publication, index) =>
          index === 0 ||
          JSON.stringify(publication) !==
            JSON.stringify(publications[index - 1]),
      )
      for (let index = 1; index < semanticPublications.length; index++) {
        expect(semanticPublications[index]!.length).toBeGreaterThan(
          semanticPublications[index - 1]!.length,
        )
      }
      // Single-term bootstrap demand should be identical across entry points.
      // Multi-term loading may schedule a different bounded number of prefix
      // and tie refinements, so compare that path by rows and work bounds.
      let finalRows = rows
      const publicationsBeforeMutation = publications.length
      if (removeJoinedMarker) {
        const removed = markers[0]!
        markerSync.begin()
        markerSync.write({ type: `delete`, value: removed })
        const receipt = markerSync.commit()
        if (receipt !== true) await receipt
        for (let turn = 0; turn < sourceSize * 3 + 6; turn++) {
          await flushPromises()
        }
        finalRows = visibleRows()
        expect(finalRows).toEqual(
          truth
            .filter((row) => row.eligible && row.id !== removed.id)
            .slice(0, 2),
        )
      }
      if (rowToDelete) {
        truth.splice(truth.indexOf(rowToDelete), 1)
        delivered.delete(rowToDelete.id)
        sync.begin()
        sync.write({ type: `delete`, value: { ...rowToDelete } })
        const receipt = sync.commit()
        if (receipt !== true) await receipt
        for (let turn = 0; turn < sourceSize * 3 + 6; turn++) {
          await flushPromises()
        }
        finalRows = visibleRows()
        expect(finalRows, JSON.stringify({ kind, scenario, requests })).toEqual(
          truth.filter((row) => matchesJoinFilter(row, joinFilter)).slice(0, 2),
        )
        if (live)
          expectRawWindow(
            [...live.values()].map(copiedRow),
            truth
              .filter((row) => matchesJoinFilter(row, joinFilter))
              .slice(0, 2),
            scenario.direction,
            true,
          )
        expect(
          publications.length - publicationsBeforeMutation,
        ).toBeLessThanOrEqual(1)
      }
      expect(publications.at(-1) ?? []).toEqual(finalRows)
      // The explicit source deletion can publish without another provider call.
      expect(publications.length).toBeLessThanOrEqual(
        requests.length +
          1 +
          Number(rowToDelete !== undefined) +
          Number(removeJoinedMarker),
      )
      expect(requests.length).toBeLessThanOrEqual(sourceSize * 3 + 2)
      expect(
        requests.every(
          (request) =>
            request.kind === `without-order` || request.limit !== undefined,
        ),
      ).toBe(true)

      return {
        rows: finalRows,
        requests: requests.map((request) => ({ ...request })),
        compareRequestTrace: rowToDelete === undefined,
        publications: publications.map((publication) =>
          publication.map(copiedRow),
        ),
        errors: [...errors],
        live: live ? live.status === `ready` : effect?.disposed === false,
      }
    },
    () => {
      entryProbe?.stop()
      joinedLoadGate.resolve()
      const requestCount = requests.length
      return [
        () => subscription?.unsubscribe(),
        () => effect?.dispose(),
        () => live?.cleanup(),
        () => {
          if (!referenceSubscription) return
          referenceSubscription.unsubscribe()
          initialTie?.observe(
            `initial tie reference subscription unsubscribed`,
            { phase: initialTiePhase },
          )
        },
        () => markerSource.cleanup(),
        () => source.cleanup(),
        () => entryProbe?.join(),
        ...(joinedContinuation
          ? [
              async () => {
                const settled = await Promise.allSettled(joinedMarkerWork)
                observeJoined(`joined marker cleanup joined`, {
                  outcomes: settled.map(({ status }) => status),
                })
              },
            ]
          : []),
        () => {
          expectNoProviderStart(requestCount, requests.length)
        },
      ]
    },
  )
}

async function assertConsumerParity(scenario: Scenario): Promise<void> {
  const [collection, effect] = await Promise.all([
    observeConsumer(`collection`, scenario),
    observeConsumer(`effect`, scenario),
  ])
  compareAt(`ordered-work-oracle.property.test.ts:555`, () =>
    expect(effect.rows).toEqual(collection.rows),
  )
  compareAt(`ordered-work-oracle.property.test.ts:556`, () =>
    expect(effect.errors).toEqual(collection.errors),
  )
  compareAt(`ordered-work-oracle.property.test.ts:557`, () =>
    expect(effect.live).toBe(collection.live),
  )
  const semanticRequests = (requests: ReadonlyArray<RequestObservation>) =>
    requests.map(({ kind, hasCursor, limit, offset }) => ({
      kind,
      hasCursor,
      limit,
      // Once a cursor is present, the original offset no longer changes the
      // provider slice. Live collections retain it in the exact demand while
      // Effects omit it, so compare the adapter-visible operation instead.
      offset: hasCursor ? 0 : offset,
    }))
  if (effect.compareRequestTrace && collection.compareRequestTrace) {
    compareAt(`ordered-work-oracle.property.test.ts:569`, () =>
      expect(semanticRequests(effect.requests)).toEqual(
        semanticRequests(collection.requests),
      ),
    )
  }
}

async function observeLaterOrderTermMutation(
  kind: `collection` | `effect`,
): Promise<{ rows: Array<number>; requests: Array<string | undefined> }> {
  const truth: Array<Row> = [
    { id: 1, rank: 0, eligible: true, label: `a` },
    { id: 2, rank: 0, eligible: true, label: `b` },
    { id: 3, rank: 0, eligible: true, label: `c` },
  ]
  const delivered = new Set<number>()
  const requests: Array<string | undefined> = []
  const fingerprints: Array<string> = []
  const effectRows = new Map<number, Row>()
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]

  const source = createCollection<Row, number>({
    id: `ordered-later-term-${kind}-${harnessId++}`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    startSync: true,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: async (options) => {
            requests.push(getLoadSubsetDemandKey(options))
            fingerprints.push(requestFingerprint(options))
            let selected = options.where
              ? truth.filter(
                  (row) =>
                    evaluateReferenceExpression(options.where!, row) === true,
                )
              : [...truth]
            selected.sort(
              (left, right) =>
                left.rank - right.rank ||
                left.label.localeCompare(right.label) ||
                left.id - right.id,
            )
            if (options.cursor) {
              selected = selected.filter(
                (row) =>
                  evaluateReferenceExpression(
                    options.cursor!.whereFrom,
                    row,
                  ) === true,
              )
            } else if (options.offset) {
              selected = selected.slice(options.offset)
            }
            if (options.limit !== undefined) {
              selected = selected.slice(0, options.limit)
            }
            const fresh = selected.filter(({ id }) => !delivered.has(id))
            if (fresh.length === 0) return
            operations.begin()
            for (const row of fresh) {
              delivered.add(row.id)
              operations.write({ type: `insert`, value: { ...row } })
            }
            const receipt = operations.commit()
            if (receipt !== true) await receipt
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const query = (q: InitialQueryBuilder) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.rank)
      .orderBy(({ row }) => row.label)
      .limit(2)
  const live =
    kind === `collection` ? createLiveQueryCollection({ query }) : undefined
  const effect =
    kind === `effect`
      ? createEffect<Row, number>({
          query,
          onBatch: (events) => {
            for (const event of events) {
              if (event.type === `exit`) effectRows.delete(event.key)
              else effectRows.set(event.key, { ...event.value })
            }
          },
        })
      : undefined

  const visibleIds = () =>
    (live ? live.toArray : [...effectRows.values()])
      .sort(
        (left, right) =>
          left.rank - right.rank ||
          left.label.localeCompare(right.label) ||
          left.id - right.id,
      )
      .map(({ id }) => id)

  return withHistoryCleanup(
    async () => {
      if (live) await live.preload()
      else await vi.waitFor(() => expect(visibleIds()).toEqual([1, 2]))
      expect(visibleIds()).toEqual([1, 2])
      if (live) expect([...live.values()].map(({ id }) => id)).toEqual([1, 2])

      const first = { ...source.get(1)!, label: `z` }
      sync.begin()
      sync.write({ type: `update`, value: { ...first } })
      const receipt = sync.commit()
      if (receipt !== true) await receipt
      await vi.waitFor(() => expect(visibleIds()).toEqual([2, 3]))
      if (live) expect([...live.values()].map(({ id }) => id)).toEqual([2, 3])

      expect(requests.length).toBeLessThanOrEqual(6)
      expect(fingerprints).toHaveLength(requests.length)
      return { rows: visibleIds(), requests: [...requests] }
    },
    () => {
      const requestCount = requests.length
      return [
        () => effect?.dispose(),
        () => live?.cleanup(),
        () => source.cleanup(),
        () => {
          expectNoProviderStart(requestCount, requests.length)
        },
      ]
    },
  )
}

async function observeFinitePrefixMutation(
  kind: `collection` | `effect`,
  mutation: `move` | `delete`,
): Promise<{
  rows: Array<number>
  requests: number
  publications: Array<Array<number>>
}> {
  const truth = new Map<number, Row>([
    [1, { id: 1, rank: 0, eligible: true, label: `visible` }],
    [2, { id: 2, rank: 1, eligible: true, label: `hidden` }],
  ])
  const delivered = new Set<number>()
  const effectRows = new Map<number, Row>()
  const publications: Array<Array<number>> = []
  let requests = 0
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]

  const source = createCollection<Row, number>({
    id: `ordered-finite-prefix-${kind}-${harnessId++}`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    startSync: true,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        const deduplicated = new DeduplicatedLoadSubset({
          loadSubset: async (options) => {
            requests++
            let selected = [...truth.values()].sort(
              (left, right) => left.rank - right.rank || left.id - right.id,
            )
            if (options.where) {
              selected = selected.filter(
                (row) =>
                  evaluateReferenceExpression(options.where!, row) === true,
              )
            }
            if (options.cursor) {
              selected = selected.filter(
                (row) =>
                  evaluateReferenceExpression(
                    options.cursor!.whereFrom,
                    row,
                  ) === true,
              )
            } else if (options.offset) {
              selected = selected.slice(options.offset)
            }
            if (options.limit !== undefined) {
              selected = selected.slice(0, options.limit)
            }
            const fresh = selected.filter(({ id }) => !delivered.has(id))
            if (fresh.length === 0) return
            operations.begin()
            for (const row of fresh) {
              delivered.add(row.id)
              operations.write({ type: `insert`, value: { ...row } })
            }
            const receipt = operations.commit()
            if (receipt !== true) await receipt
          },
        })
        return {
          loadSubset: deduplicated.loadSubset,
          unloadSubset: () => {},
        }
      },
    },
  })
  const query = (q: InitialQueryBuilder) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.rank)
      .limit(1)
  const live =
    kind === `collection` ? createLiveQueryCollection({ query }) : undefined
  const effect =
    kind === `effect`
      ? createEffect<Row, number>({
          query,
          onBatch: (events) => {
            for (const event of events) {
              if (event.type === `exit`) effectRows.delete(event.key)
              else effectRows.set(event.key, { ...event.value })
            }
            publications.push(
              [...effectRows.values()]
                .sort((left, right) => left.rank - right.rank)
                .map(({ id }) => id),
            )
          },
        })
      : undefined
  const visibleIds = () =>
    (live ? live.toArray : [...effectRows.values()])
      .sort((left, right) => left.rank - right.rank)
      .map(({ id }) => id)

  return withHistoryCleanup(
    async () => {
      if (live) {
        live.subscribeChanges(() => publications.push(visibleIds()))
        await live.preload()
      } else {
        await vi.waitFor(() => expect(visibleIds()).toEqual([1]))
      }
      if (live) expect([...live.values()].map(({ id }) => id)).toEqual([1])
      const requestsBeforeMutation = requests
      const moved = { ...truth.get(1)!, rank: 10 }
      if (mutation === `delete`) truth.delete(1)
      else truth.set(1, moved)
      sync.begin()
      sync.write({
        type: mutation === `delete` ? `delete` : `update`,
        value: { ...moved },
      })
      const receipt = sync.commit()
      if (receipt !== true) await receipt
      await vi.waitFor(() =>
        expect(
          visibleIds(),
          JSON.stringify({ kind, requests, source: source.toArray }),
        ).toEqual([2]),
      )

      expect(requests).toBeGreaterThan(requestsBeforeMutation)
      if (live) expect([...live.values()].map(({ id }) => id)).toEqual([2])
      return {
        rows: visibleIds(),
        requests,
        publications: publications.map((rows) => [...rows]),
      }
    },
    () => {
      const requestCount = requests
      return [
        () => effect?.dispose(),
        () => live?.cleanup(),
        () => source.cleanup(),
        () => {
          expectNoProviderStart(requestCount, requests)
        },
      ]
    },
  )
}

// Registration transports an existing judgment. The named function runs
// production with its authored comparisons and models; observeComparison
// forwards only a comparison marked with compareAt as a verdict, and keeps any
// other error as a driver error. Each history is wrapped in a plan object,
// which keys that judgment.
function orderedWorkJudgment<THistory>(
  judge: (history: THistory) => Promise<void | ReadonlyArray<string>>,
) {
  return {
    resolve: (history: THistory) => ({ history }),
    model: (
      plan: { history: THistory },
      observations: ReadonlyArray<Observation>,
    ) => recordedComparison(plan, observations),
    driver: async (
      plan: { history: THistory },
      observe: (checkpoint: string, value: unknown) => void,
    ) => {
      let reached: ReadonlyArray<string> = []
      await observeComparison(plan, observe, async () => {
        const states = await judge(plan.history)
        if (Array.isArray(states)) reached = states
      })
      // recordedComparison reads the first observation. Keep the original
      // judgment first, and append reach only after that judgment completes.
      for (const state of reached) observe(`reach`, state)
    },
  }
}

describe(`ordered source work oracle`, () => {
  oracleProperty({
    id: `ordered-work.joined-replay-refill`,
    law: {
      statement: `An ordered repair retains the prior public window until replay and any joined refill establish the complete window. A newer replay supersedes an aborted refill, whose late settlement has no authority.`,
      authority: `query/live/ARCHITECTURE.md: Atomic window publication, Ordered requests, continuation, and recovery, and Replay participants and failure.`,
      limits: `One ascending root source with one lazy joined filter, controlled adapter answers, at most two truncate replays or one replay with one Collection window move.`,
    },
    owns: [
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/live/collection-subscriber.ts',
    ],
    histories: {
      enumerated: joinedReplayHistories,
      states: [
        `collection held refill after joined replay`,
        `effect held refill after joined replay`,
        `window move held through joined replay and refill`,
        `collection supersedes an aborted but unresolved refill`,
        `effect supersedes an aborted but unresolved refill`,
        `collection literal-true refill followed by held repair`,
        `effect literal-true refill followed by held repair`,
        `ordinary delete after replay retirement`,
        `collection held refill after reload replay`,
        `effect held refill after reload replay`,
        `collection retirement deletes a replayed prefix with a locally installed tail`,
        `effect retirement deletes a replayed prefix with a locally installed tail`,
      ],
    },
    label: ({
      receiver,
      trigger,
      indexed,
      limit,
      answer,
      holdJoined,
      move,
      laterReplay,
      literalRoot,
      retirementWrite,
    }) =>
      `${receiver} ${trigger} ${indexed ? `indexed` : `unindexed`} window ${limit} with ${answer} and ${holdJoined ? `held` : `immediate`} joined demand${move ? ` moved to ${move.offset}+${move.limit}` : ``}${laterReplay ? ` superseded before obsolete refill ${laterReplay.obsoleteRefill} and the new replay ${laterReplay.outcome}${laterReplay.subsequentWrite ? ` before a new ${laterReplay.subsequentWrite.type}` : ``}` : ``}${literalRoot ? ` after a literal-true root answer` : ``}${retirementWrite ? (retirementWrite.deleteKey === undefined ? ` with a background tail` : ` deleting replayed prefix key ${retirementWrite.deleteKey}`) : ``}`,
    model: ({
      initial,
      replacement,
      eligible,
      limit,
      answer,
      move,
      laterReplay,
      retirementWrite,
    }) => {
      const priorWindow = { offset: 0, limit }
      const window = (
        rows: JoinedReplayHistory[`initial`],
        {
          offset,
          limit: width,
        }: { offset: number; limit: number } = priorWindow,
      ) =>
        rows
          .filter(({ id }) => eligible.includes(id))
          .sort((left, right) => left.rank - right.rank)
          .slice(offset, offset + width)
      const failed =
        answer === `refill-rejection` || laterReplay?.outcome === `rejects`
      const next = failed
        ? window(initial)
        : window(
            laterReplay?.rows ??
              replacement.filter(({ id }) => id !== retirementWrite?.deleteKey),
            move,
          )
      const write = laterReplay?.subsequentWrite
      return {
        prior: window(initial),
        next,
        publications: failed ? [] : [next],
        priorWindow,
        nextWindow: failed ? priorWindow : (move ?? priorWindow),
        nextRepair:
          laterReplay && write
            ? window(
                write.type === `delete`
                  ? laterReplay.rows.filter(({ id }) => id !== write.key)
                  : laterReplay.rows.map((row) =>
                      row.id === write.value.id ? write.value : row,
                    ),
              )
            : undefined,
        error: failed ? `originating error` : `none`,
      }
    },
    driver: async (history, observe) => {
      const trace = await receiveJoinedReplay(history)
      if (trace.rootReadyWhileJoined && trace.heldRefill)
        observe(`reach`, `${history.receiver} held refill after joined replay`)
      if (
        trace.heldRefill &&
        trace.afterReplayAnswers.moveOutcome === `pending` &&
        trace.waitingForRefill.moveOutcome === `pending`
      ) {
        observe(`reach`, `window move held through joined replay and refill`)
      }
      if (
        trace.laterReplay?.started &&
        trace.laterReplay.obsoleteAborted &&
        trace.laterReplay.obsoleteStillPending
      ) {
        observe(
          `reach`,
          `${history.receiver} supersedes an aborted but unresolved refill`,
        )
      }
      if (trace.firstRefillReturnedTrue && trace.heldRefill) {
        observe(
          `reach`,
          `${history.receiver} literal-true refill followed by held repair`,
        )
      }
      if (
        history.laterReplay?.subsequentWrite?.type === `delete` &&
        trace.laterReplay?.nextRepair
      ) {
        observe(`reach`, `ordinary delete after replay retirement`)
      }
      if (history.trigger === `reload` && trace.heldRefill) {
        observe(`reach`, `${history.receiver} held refill after reload replay`)
      }
      if (
        trace.retirementDelete?.applied &&
        trace.retirementDelete.before.some(
          ({ id }) => id === history.retirementWrite?.backgroundKey,
        )
      ) {
        observe(
          `reach`,
          `${history.receiver} retirement deletes a replayed prefix with a locally installed tail`,
        )
      }
      observe(`joined replay trace`, trace)
    },
    // The replay's raw writes and root subscription readiness establish reach.
    // The publication comparison keeps the preceding window at every held cut.
    // The complete-prefix control can publish as soon as joined demand ends.
    check: (history, observations, expected) => {
      const trace = observations.find(
        ({ checkpoint }) => checkpoint === `joined replay trace`,
      )?.value as JoinedReplayTrace | undefined
      if (!trace)
        return violation(`joined replay trace`, `missing receiver observations`)

      const short = history.answer !== `complete`
      const held: Array<[string, JoinedReplayTrace[`waitingForReplay`]]> = [
        [`held replay`, trace.waitingForReplay],
      ]
      if (history.holdJoined)
        held.push([`held joined demand`, trace.afterReplayAnswers])
      const deletedPrefixKey = history.retirementWrite?.deleteKey
      if (short || deletedPrefixKey !== undefined)
        held.push([`held refill`, trace.waitingForRefill])
      const requiredRefill =
        trace.waitingForRefill.installed.filter(({ id }) =>
          history.eligible.includes(id),
        ).length <
        (history.move?.offset ?? 0) + (history.move?.limit ?? history.limit)
      // Judge the public continuation cut before asking which physical refill
      // route ran. Source ownership, rows and publications are different facts:
      // a missing acquisition must not hide a partial public replacement.
      const continuation = trace.waitingForRefill
      const completeWindowIsInstalled = expected.next.every((row) =>
        continuation.installed.some(
          (installed) => installed.id === row.id && installed.rank === row.rank,
        ),
      )
      // A complete answer already held locally may legitimately need no new
      // acquisition. Derive that permission from the full provider model and
      // actual installed values, never from an acquisition-started flag alone.
      // A still-held provider answer retains the publication barrier even if
      // it already applied some or all of those rows.
      const mayHaveCompleted =
        expected.error === `none` &&
        !trace.heldRefill &&
        completeWindowIsInstalled
      const actualPublication = [continuation.rows, continuation.publications]
      const priorPublication = [expected.prior, []]
      const completePublication = [expected.next, expected.publications]
      if (
        !isDeepStrictEqual(actualPublication, priorPublication) &&
        !(
          mayHaveCompleted &&
          isDeepStrictEqual(actualPublication, completePublication)
        )
      )
        return violation(
          `joined continuation publication`,
          `the joined continuation exposed a public window before the complete provider-model window was available`,
          `complete-window publication`,
          {
            actual: actualPublication,
            expected: mayHaveCompleted
              ? [priorPublication, completePublication]
              : priorPublication,
          },
        )
      const comparisons: Array<[string, unknown, unknown]> = [
        [`prior window`, trace.initial, expected.prior],
        [`bounded repair started`, trace.repairStarted, true],
        [`replay started`, trace.replayRequests > 0, true],
        [
          `replay installed source rows`,
          trace.afterReplayAnswers.installed.length > 0,
          true,
        ],
      ]
      if (history.trigger === `reload`) {
        const retained = trace.waitingForReplay.installed
        comparisons.push([
          `reload preserves the old source until provider writes`,
          retained.length > 0 &&
            retained.every(({ id }) =>
              history.initial.some((row) => row.id === id),
            ),
          true,
        ])
      } else {
        comparisons.push([
          `raw truncate applied`,
          trace.waitingForReplay.installed,
          [],
        ])
      }
      if (history.holdJoined)
        comparisons.push([`joined load was held`, trace.joinedDemandHeld, true])
      if (history.literalRoot) {
        comparisons.push(
          [
            `first refill returned literal true`,
            trace.firstRefillReturnedTrue,
            true,
          ],
          [
            `later repair demand is issued`,
            trace.postReplayRequests.length > 1,
            true,
          ],
        )
      }
      if (short) {
        comparisons.push(
          [`refill acquisition held`, trace.heldRefill, true],
          [`installed replay cannot fill the window`, requiredRefill, true],
        )
        if (history.trigger === `retirement` && history.holdJoined)
          comparisons.push([
            `root replay settled during joined demand`,
            trace.rootReadyWhileJoined,
            true,
          ])
      }
      for (const [name, cut] of held) {
        comparisons.push(
          [`${name} reads`, cut.rows, expected.prior],
          [`${name} publications`, cut.publications, []],
        )
      }
      if (short) {
        comparisons.push(
          [
            `repair refill revalidates its demand`,
            trace.postReplayRequests.length > 0 &&
              trace.postReplayRequests.every(({ refetch }) => refetch),
            true,
          ],
          [
            `short window refills without a full-source read`,
            trace.postReplayRequests.filter(
              ({ cursor, tie, limit }) =>
                !cursor && !tie && limit === undefined,
            ),
            [],
          ],
        )
      }
      if (deletedPrefixKey !== undefined) {
        const deleted = trace.retirementDelete
        const newRequests = trace.postReplayRequests.slice(
          deleted?.requestIndex,
        )
        comparisons.push(
          [
            `retirement deletes an installed prefix row`,
            deleted?.applied &&
              deleted.before.some(({ id }) => id === deletedPrefixKey),
            true,
          ],
          [
            `retirement deletion revalidates an ordered prefix`,
            newRequests.some(
              ({ refetch, cursor, tie, limit }) =>
                refetch && !cursor && !tie && limit !== undefined,
            ),
            true,
          ],
          [
            `retirement deletion avoids a full-source read`,
            newRequests.filter(
              ({ cursor, tie, limit }) =>
                !cursor && !tie && limit === undefined,
            ),
            [],
          ],
          [`retirement deletion holds its repair`, trace.heldRefill, true],
        )
      }
      if (!short && !history.move && deletedPrefixKey === undefined) {
        // An explicit truncate can invalidate the old repair and require one
        // current prefix and its tie. Once both are covered, a complete
        // joined window needs no cursor or larger prefix.
        const { postReplayRequests } = trace
        comparisons.push(
          [
            `complete window needs no forward refill`,
            postReplayRequests.filter(
              ({ cursor, tie, limit }) =>
                cursor || (!tie && limit !== history.limit),
            ),
            [],
          ],
          [
            `complete window reads at most one current prefix and tie`,
            postReplayRequests.filter(({ tie }) => tie).length <= 1 &&
              postReplayRequests.filter(({ tie }) => !tie).length <= 1,
            true,
          ],
        )
      }
      if (history.move) {
        const pending = [
          [`held joined demand`, trace.afterReplayAnswers],
          ...(short ? [[`held refill`, trace.waitingForRefill] as const] : []),
        ] as const
        for (const [name, cut] of pending) {
          comparisons.push(
            [`${name} move outcome`, cut.moveOutcome, `pending`],
            [`${name} settled options`, cut.window, expected.priorWindow],
          )
        }
        const failed = history.answer === `refill-rejection`
        comparisons.push(
          [
            `settled move outcome`,
            trace.settled.moveOutcome,
            failed ? `rejected` : `fulfilled`,
          ],
          [`settled move options`, trace.settled.window, expected.nextWindow],
          [
            `move fulfillment rows`,
            trace.rowsAtMoveFulfillment,
            failed ? undefined : expected.next,
          ],
          [
            `move fulfillment options`,
            trace.windowAtMoveFulfillment,
            failed ? undefined : expected.nextWindow,
          ],
        )
      }
      if (history.laterReplay) {
        const later = trace.laterReplay
        if (!later)
          return violation(
            `second replay trace`,
            `missing receiver observations`,
          )
        comparisons.push(
          [`second replay started`, later.started, true],
          [`second raw truncate applied`, later.held.installed, []],
          [`old refill aborted`, later.obsoleteAborted, true],
          [
            `old refill transport remains unresolved`,
            later.obsoleteStillPending,
            true,
          ],
          [`second replay held reads`, later.held.rows, expected.prior],
          [`second replay held publications`, later.held.publications, []],
          [
            `second replay error before obsolete settlement`,
            later.settledError,
            expected.error,
          ],
          [
            `second replay installed source rows`,
            trace.settled.installed.length > 0,
            true,
          ],
          [
            `obsolete refill settlement reads`,
            later.afterObsoleteSettlement.rows,
            expected.next,
          ],
          [
            `obsolete refill settlement publications`,
            later.afterObsoleteSettlement.publications,
            expected.publications,
          ],
        )
      }
      comparisons.push(
        [`settled window`, trace.settled.rows, expected.next],
        [
          `settled publications`,
          trace.settled.publications,
          expected.publications,
        ],
        [`refill error identity`, trace.reportedError, expected.error],
      )
      if (expected.nextRepair) {
        const nextRepair = trace.laterReplay?.nextRepair
        comparisons.push(
          [`next repair starts bounded`, nextRepair?.bounded, true],
          [
            `next repair avoids a full-source read`,
            nextRepair?.unbounded,
            false,
          ],
          [`next repair rows`, nextRepair?.rows, expected.nextRepair],
        )
      }
      for (const [checkpoint, actual, expectedValue] of comparisons) {
        if (!isDeepStrictEqual(actual, expectedValue))
          return violation(
            checkpoint,
            `the receiver diverged from the complete-window model`,
            undefined,
            { actual, expected: expectedValue },
          )
      }
      return { kind: `pass` }
    },
  })

  async function runOrderTermParity(): Promise<void> {
    const [collection, effect] = await Promise.all([
      observeLaterOrderTermMutation(`collection`),
      observeLaterOrderTermMutation(`effect`),
    ])
    expect(effect.rows).toEqual(collection.rows)
    // The two graph entry points may take a different bounded number of
    // refinement passes, but they must exercise the same demand forms.
    expect(new Set(effect.requests)).toEqual(new Set(collection.requests))
  }
  oracleProperty({
    id: `ordered-work.work-order-term-parity`,
    law: {
      statement: `A live Collection and an Effect keep equal rows and exercise the same demand forms after a later order-term invalidation.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `One fixed history through the controlled on-demand adapter.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: [`keeps later order-term invalidation equal across consumers`],
    label: (name) => name,
    ...orderedWorkJudgment(runOrderTermParity),
    check: (_plan, _observations, verdict) => verdict,
  })

  const finitePrefixParityHistories = [`move`, `delete`] as const
  async function runFinitePrefixParity(
    mutation: (typeof finitePrefixParityHistories)[number],
  ): Promise<void> {
    const [collection, effect] = await Promise.all([
      observeFinitePrefixMutation(`collection`, mutation),
      observeFinitePrefixMutation(`effect`, mutation),
    ])

    expect(effect.rows).toEqual(collection.rows)
    expect(effect.publications.at(-1)).toEqual(collection.publications.at(-1))
  }
  oracleProperty({
    id: `ordered-work.work-finite-prefix-parity`,
    law: {
      statement: `A live Collection and an Effect recover a finite source prefix to equal rows and an equal final publication after a move or a delete.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The move and delete histories through the controlled on-demand adapter.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: finitePrefixParityHistories,
    label: (mutation) =>
      `recovers a finite source prefix equally across consumers after ${mutation}`,
    ...orderedWorkJudgment(runFinitePrefixParity),
    check: (_plan, _observations, verdict) => verdict,
  })

  const valueUpdateHistories = ([`collection`, `effect`] as const).flatMap(
    (consumer) =>
      [2, 5].flatMap((limit) =>
        ([`first`, `last`] as const).flatMap((position) =>
          ([`asc`, `desc`] as const).map((direction) => ({
            consumer,
            limit,
            position,
            direction,
          })),
        ),
      ),
  )
  async function runValueUpdate({
    consumer,
    limit,
    position,
    direction,
  }: (typeof valueUpdateHistories)[number]): Promise<void> {
    let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
    let loads = 0
    const rows = rowsForScenario({
      middleCount: 1,
      middleEligible: true,
      lastEligible: true,
      tied: false,
      direction,
    })
    const source = createCollection<Row, number>({
      id: `ordered-value-update`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      startSync: true,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
      sync: {
        sync: (operations) => {
          sync = operations
          operations.markReady()
          return {
            loadSubset: async () => {
              loads++
              if (loads > 1) return
              operations.begin()
              for (const row of rows) {
                operations.write({ type: `insert`, value: { ...row } })
              }
              const receipt = operations.commit()
              if (receipt !== true) await receipt
            },
          }
        },
      },
    })
    const query = (q: InitialQueryBuilder) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.rank, direction)
        .limit(limit)
    const effectRows = new Map<number, Row>()
    const live =
      consumer === `collection` ? createLiveQueryCollection(query) : undefined
    const effect =
      consumer === `effect`
        ? createEffect<Row, number>({
            query,
            onBatch: (events) => {
              for (const event of events) {
                if (event.type === `exit`) effectRows.delete(event.key)
                else effectRows.set(event.key, event.value)
              }
            },
          })
        : undefined
    const readRows = () =>
      (live ? [...live.values()] : [...effectRows.values()])
        .map(({ id, rank, eligible, label }) => ({
          id,
          rank,
          eligible,
          label,
        }))
        .sort(compareRows(direction))

    try {
      if (live) await live.preload()
      await flushPromises()
      const expected = expectedVisibleWindow(rows, direction, limit)
      expect(readRows()).toEqual(expected)
      const loadCount = loads
      const row = position === `first` ? expected[0]! : expected.at(-1)!
      sync.begin()
      sync.write({ type: `update`, value: { ...row, label: `changed` } })
      sync.commit()
      await flushPromises()

      expect(readRows()).toEqual(
        expected.map((value) =>
          value.id === row.id ? { ...value, label: `changed` } : value,
        ),
      )
      expect(loads).toBe(loadCount)
    } finally {
      if (effect) await effect.dispose()
      if (live) await live.cleanup()
      await source.cleanup()
    }
  }
  oracleProperty({
    id: `ordered-work.work-value-update`,
    law: {
      statement: `A value change outside the ordering key keeps the visible window equal to the model window with the changed value and starts no request.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Both consumers, limits 2 and 5, the first and last window row, and both directions.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: valueUpdateHistories,
    label: (history) =>
      `does not refetch when a visible row changes outside the ordering key: ${JSON.stringify(history)}`,
    ...orderedWorkJudgment(runValueUpdate),
    check: (_plan, _observations, verdict) => verdict,
  })

  const antiJoinExistingRowHistories = [
    {
      name: `keeps the collection anti-join result when the joined row exists`,
      consumer: `collection`,
    },
    {
      name: `removes a matched parent from the anti-join Effect`,
      consumer: `effect`,
    },
  ] as const
  async function runAntiJoinExistingRow({
    consumer,
  }: (typeof antiJoinExistingRowHistories)[number]): Promise<void> {
    const observed = await observeConsumer(
      consumer,
      exhaustiveScenarios[0]!,
      `none`,
    )
    expect(observed.rows.map(({ id }) => id)).toEqual([2])
  }
  oracleProperty({
    id: `ordered-work.work-anti-join-existing-row`,
    law: {
      statement: `A none-filtered anti-join keeps only the unmatched row when the joined row exists, for a live Collection and an Effect.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The first exhaustive scenario through the shared consumer driver and its window model, for both consumers.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: antiJoinExistingRowHistories,
    label: ({ name }) => name,
    ...orderedWorkJudgment(runAntiJoinExistingRow),
    check: (_plan, _observations, verdict) => verdict,
  })

  async function runNoneFilterBound(): Promise<void> {
    for (const scenario of exhaustiveScenarios) {
      const observed = await observeConsumer(`collection`, scenario, `none`)
      expect(observed.requests.length).toBeGreaterThan(0)
      expect(observed.requests[0]?.kind).toBe(`with-order`)
      expect(observed.requests[0]?.limit).toBeGreaterThan(0)
    }
  }
  oracleProperty({
    id: `ordered-work.work-none-filter-bound`,
    law: {
      statement: `A direct LEFT-joined none filter keeps finite ordered root acquisition across the exhaustive small domain.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The 64 exhaustive scenarios in one history, through the shared consumer driver and its window model.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: [`bounds ordered root acquisition for a none left-join filter`],
    label: (name) => name,
    ...orderedWorkJudgment(runNoneFilterBound),
    check: (_plan, _observations, verdict) => verdict,
  })

  const leftJoinBoundHistories = [`joined-only`, `some`, `to-one`] as const
  async function runLeftJoinBound(
    joinFilter: (typeof leftJoinBoundHistories)[number],
  ): Promise<void> {
    for (const scenario of exhaustiveScenarios) {
      const [collection, effect] = await Promise.all([
        observeConsumer(`collection`, scenario, joinFilter),
        observeConsumer(`effect`, scenario, joinFilter),
      ])
      expect(collection.rows).toEqual(effect.rows)
      expect(collection.errors).toEqual([])
      expect(effect.errors).toEqual([])

      // A direct LEFT-joined filter retains finite root acquisition.
      for (const observation of [collection, effect]) {
        expect(observation.requests.length).toBeGreaterThan(0)
        expect(observation.requests[0]?.kind).toBe(`with-order`)
        expect(observation.requests[0]?.limit).toBeGreaterThan(0)
      }
    }
  }
  oracleProperty({
    id: `ordered-work.work-left-join-bound`,
    law: {
      statement: `A direct LEFT-joined filter keeps finite ordered root acquisition, equal rows across consumers, and no errors across the exhaustive small domain.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The joined-only, some, and to-one filters, each over the 64 exhaustive scenarios.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: leftJoinBoundHistories,
    label: (joinFilter) =>
      `bounds ordered root acquisition for a ${joinFilter} left-join filter`,
    ...orderedWorkJudgment(runLeftJoinBound),
    check: (_plan, _observations, verdict) => verdict,
  })

  const joinedDemandSettlesHistories = (
    [`collection`, `effect`] as const
  ).flatMap((consumer) =>
    ([`unindexed`, `custom`] as const).map((loadingMode) => ({
      consumer,
      loadingMode,
    })),
  )
  async function runJoinedDemandSettles({
    consumer,
    loadingMode,
  }: (typeof joinedDemandSettlesHistories)[number]): Promise<void> {
    const observed = await observeConsumer(
      consumer,
      {
        middleCount: 1,
        middleEligible: false,
        lastEligible: true,
        tied: false,
        direction: `asc`,
      },
      `none`,
      true,
      false,
      loadingMode,
    )
    expect(observed.rows.map(({ id }) => id)).toEqual([3])
    expect(observed.errors).toEqual([])
    if (loadingMode === `custom`) {
      // The full-source acquisition uses the without-order request shape.
      expect(observed.requests).toHaveLength(1)
      expect(observed.requests[0]?.kind).toBe(`without-order`)
      expect(observed.requests[0]?.limit).toBeUndefined()
      expect(observed.requests[0]?.hasCursor).toBe(false)
      expect(observed.requests[0]?.offset).toBeUndefined()
    } else {
      expect(observed.requests[0]?.kind).toBe(`with-order`)
      expect(observed.requests.some(({ limit }) => limit === undefined)).toBe(
        true,
      )
    }
  }
  oracleProperty({
    id: `ordered-work.work-joined-demand-settles`,
    law: {
      statement: `Unindexed and custom-collation loading settle joined demand before one complete window publishes.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Both consumers and both loading modes over one fixed scenario.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: joinedDemandSettlesHistories,
    label: (history) =>
      `settles joined demand and publishes a complete ${history.loadingMode} ${history.consumer} window`,
    ...orderedWorkJudgment(runJoinedDemandSettles),
    check: (_plan, _observations, verdict) => verdict,
  })

  const joinedDemandWaitsHistories = (
    [`collection`, `effect`] as const
  ).flatMap((consumer) =>
    ([`some`, `none`] as const).map((joinFilter) => ({
      consumer,
      joinFilter,
    })),
  )
  async function runJoinedDemandWaits({
    consumer,
    joinFilter,
  }: (typeof joinedDemandWaitsHistories)[number]): Promise<void> {
    const observed = await observeConsumer(
      consumer,
      {
        middleCount: 1,
        middleEligible: false,
        lastEligible: true,
        tied: false,
        direction: `asc`,
      },
      joinFilter,
      true,
    )
    expect(observed.errors).toEqual([])
    expect(observed.requests[0]?.kind).toBe(`with-order`)
  }
  oracleProperty({
    id: `ordered-work.work-joined-demand-waits`,
    law: {
      statement: `Joined demand settles before the ordered root requests another page.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Both consumers and the some and none filters over one fixed scenario.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: joinedDemandWaitsHistories,
    label: (history) =>
      `waits for a ${history.joinFilter} joined demand before requesting another root page in a ${history.consumer}`,
    ...orderedWorkJudgment(runJoinedDemandWaits),
    check: (_plan, _observations, verdict) => verdict,
  })

  const joinedFilterRefillHistories = [`collection`, `effect`] as const
  async function runJoinedFilterRefill(
    consumer: (typeof joinedFilterRefillHistories)[number],
  ): Promise<void> {
    const observed = await observeConsumer(
      consumer,
      {
        middleCount: 1,
        middleEligible: true,
        lastEligible: true,
        tied: false,
        direction: `asc`,
      },
      `some`,
      false,
      true,
    )
    expect(observed.rows.map(({ id }) => id)).toEqual([3, 2])
    expect(observed.requests.some(({ hasCursor }) => hasCursor)).toBe(true)
  }
  oracleProperty({
    id: `ordered-work.work-joined-filter-refill`,
    law: {
      statement: `A joined-filter window refills through a cursor after a child leaves.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Both consumers over one fixed scenario.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: joinedFilterRefillHistories,
    label: (consumer) =>
      `refills a joined-filter ${consumer} window after a child leaves`,
    ...orderedWorkJudgment(runJoinedFilterRefill),
    check: (_plan, _observations, verdict) => verdict,
  })

  const joinedFilterStopsHistories = [`collection`, `effect`] as const
  async function runJoinedFilterStops(
    consumer: (typeof joinedFilterStopsHistories)[number],
  ): Promise<void> {
    const observed = await observeConsumer(
      consumer,
      {
        middleCount: 40,
        middleEligible: true,
        lastEligible: true,
        tied: false,
        direction: `asc`,
      },
      `some`,
    )
    expect(observed.requests.length).toBeLessThan(10)
    expect(
      observed.requests.every(
        ({ kind, key }) => kind === `with-order` || key !== undefined,
      ),
    ).toBe(true)
  }
  oracleProperty({
    id: `ordered-work.work-joined-filter-stops`,
    law: {
      statement: `A joined-filter window stops acquisition after the root prefix that its result needs.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Both consumers over one fixed 40-row scenario.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: joinedFilterStopsHistories,
    label: (consumer) =>
      `stops a joined-filter ${consumer} after the needed root prefix`,
    ...orderedWorkJudgment(runJoinedFilterStops),
    check: (_plan, _observations, verdict) => verdict,
  })

  const underfilledSourceHistories = [0, 1, 2, 3, 4].flatMap((middleCount) =>
    ([`asc`, `desc`] as const).flatMap((direction) =>
      [false, true].map((tied) => ({ middleCount, direction, tied })),
    ),
  )
  async function runUnderfilledSource({
    middleCount,
    direction,
    tied,
  }: (typeof underfilledSourceHistories)[number]): Promise<void> {
    const scenario: Scenario = {
      middleCount,
      middleEligible: false,
      lastEligible: false,
      tied,
      direction,
    }
    const [collection, effect] = await Promise.all([
      observeConsumer(`collection`, scenario),
      observeConsumer(`effect`, scenario),
    ])

    expect(collection.rows.map(({ id }) => id)).toEqual([1])
    expect(effect.rows).toEqual(collection.rows)
    expect(effect.errors).toEqual(collection.errors)
    expect(effect.live).toBe(collection.live)
    for (const observation of [collection, effect]) {
      expect(observation.errors).toEqual([])
      expect(observation.live).toBe(true)
      // At most one page and one tie-boundary load per source row, including
      // the final empty page. A fixed cap mistakes longer finite walks for loops.
      const sourceSize = rowsForScenario(scenario).length
      expect(
        observation.requests.length,
        JSON.stringify(observation.requests),
      ).toBeLessThanOrEqual(2 * sourceSize)
      expect(
        observation.requests.filter(({ kind }) => kind === `with-order`).length,
      ).toBeLessThanOrEqual(sourceSize)
      expect(
        observation.requests.filter(({ kind }) => kind === `without-order`)
          .length,
      ).toBeLessThanOrEqual(sourceSize)
      expect(
        new Set(observation.requests.map(({ key }) => key)).size,
        JSON.stringify(observation.requests),
      ).toBe(observation.requests.length)
      expectDistinctRequests(observation.requests)
    }
  }
  oracleProperty({
    id: `ordered-work.work-underfilled-source`,
    law: {
      statement: `An underfilled source settles to equal rows across consumers without repeating a continuation, within the per-row request bound.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Zero to four middle rows, both directions, and tied or distinct ranks.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: underfilledSourceHistories,
    label: (history) =>
      `settles an underfilled source without repeating a continuation: ${JSON.stringify(history)}`,
    ...orderedWorkJudgment(runUnderfilledSource),
    check: (_plan, _observations, verdict) => verdict,
  })

  oracleProperty({
    id: `ordered-work.consumer-parity`,
    law: {
      statement: `keeps rows, request traces, batches, errors, and liveness equal for a random or replayed seed`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The existing bounded history grammar and controlled-provider observations; this registration preserves the existing independent judgment.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: {
      arbitrary: scenarioArbitrary,
      runs: 20,
      fixedSeeds: [17801],
      // The exhaustive small domain: every legal scenario, replayed through
      // the same consumer-parity judgment.
      fixed: exhaustiveScenarios.map((scenario) => ({
        name: `keeps live collections and Effects equal across the exhaustive small domain: ${JSON.stringify(scenario)}`,
        history: scenario,
      })),
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) =>
      observeComparison(history, observe, async () => {
        const scenario = history

        await assertConsumerParity(scenario)
      }),
    check: (_history, _observations, verdict) => verdict,
  })
})

/**
 * ## Does an eager indexed window refine from its source in bounded work?
 *
 * An eager source installs every row before and during the query, so its local
 * state is the complete source. When an ordered, limited query reads that
 * source through an index on its leading order term, the loader sends D2 only
 * the rows the window needs. A visible delete or an order change can then make
 * a row that D2 has not seen belong in the window, so the loader reacquires the
 * ordered prefix (ARCHITECTURE.md, "Ordered requests, continuation, and
 * recovery").
 *
 * Two laws hold after every source change:
 *
 * - **Rows:** the visible window equals the first `limit` rows after `offset`
 *   of the eligible source rows, sorted by rank and then id. The model is a
 *   plain array of the current source rows, filtered and sorted here; it shares
 *   no code with the loader or the index. The guide orders rows only by the
 *   query's `orderBy` terms, so a joined plan, whose ties follow the joined
 *   result key, may return any rows that tie on rank: its window must have the
 *   model's ranks in sequence, each from a distinct eligible row. A full window
 *   is not evidence by itself: a filter that drops rows after the source's
 *   limit can leave a row an earlier live update sent in place of an eligible
 *   row the bounded read never sent.
 * - **Work:** with an index on a single order term, the source delivers at
 *   most a bounded number of rows per change, independent of the source size.
 *   The bound is `2 * (offset + limit) + boundary ties + 1`: one reacquired
 *   prefix of the window, the rows tied with a boundary value, one refill of
 *   at most the window, and the changed row itself. A boundary value is the
 *   rank of the last window row or the first row after the window, before or
 *   after the change. The source holds 200 eligible filler rows outside every
 *   window, and its domain holds up to 20 more. A loader that resends every
 *   eligible row on each repair, or every domain row, exceeds the bound and
 *   fails. The initial load has the same bound. A joined or function filter
 *   keeps the full read, so the work law covers source-predicate plans. Without
 *   an index, or when a
 *   boundary value is NaN or null (such a
 *   boundary cannot be expressed as a cursor), the loader legitimately reads
 *   the full source, so only the rows law and the scan law apply there.
 * - **Scan:** for a source-predicate plan, a change visits each installed
 *   source row at most once. A second order term keeps the loader on its full
 *   read, which is one pass; a bounded read that then sorts the whole source in
 *   memory makes a second pass and fails. A joined plan reads its full source
 *   twice per change on `main` too, so the scan law does not cover it.
 * - **Full join:** the result holds every root row, and one rootless row for
 *   each marker whose id names no root row. A rootless row sorts with the null
 *   ranks. Its window is the first result rows in that order. The plan reads
 *   its full source, because a marker looks unmatched until its root row has
 *   loaded; a bounded root prefix showed such markers as rootless rows. Only
 *   the rows law applies.
 *
 * The grammar crosses the sync path (sync writes, or local-only direct writes),
 * the filter (a predicate on the source, a function filter, or a filter on a
 * LEFT-joined marker per eligible row; the last two drop rows after the
 * source's limit), the index (present or absent), the direction, one or two
 * order terms (rank, then ascending id), limit 1..3, offset 0..1, and a history
 * of upserts, deletes, deletes of the first visible row, and label-only
 * touches over ids 0..29 and ranks 0..15, NaN, null, or undefined, so ties, deletes
 * inside and at the edge of the window, rank changes across its boundary, and
 * distant rows the query has already received all occur. A second campaign
 * fixes the premise of the joined law: a joined filter, an index and one order
 * term. Null ranks sort first or last, with a matching index. Joined filters
 * also run as anti-joins and change eligibility through the marker or the root
 * row's join key, and an Effect runs the same query beside the Collection.
 * A third campaign fixes the full-join premise: few or no filler rows, a
 * matched root row with a null rank, and at least one orphan marker, so a
 * window can reach the null group where rootless rows and null-ranked root
 * rows tie. A reconstruction check samples the cases that campaign executes
 * and requires such windows. A joined step can
 * change a row and its marker in two commits; each
 * commit publishes at most once, and the last publication shows the final
 * window. The observation point is after each change and a flush. Work is
 * counted twice, and both counts are bounded: rows a local snapshot returns
 * from the Collection's `currentStateAsChanges`, and rows the source delivers
 * to the query's subscription, which include index refills. Scan is counted
 * as the rows the Collection's `entries()` yields.
 * The sync path also runs against an on-demand source.
 *
 * Model terms (glossary, model alignment rule). The test provider combines a
 * sync adapter and its provider: it accepts each `loadSubset` call as a
 * physical acquisition, owns the model's source rows, and writes sync
 * transactions. A held request is a physical acquisition whose provider
 * answer is delayed until an `answer` step. A served range is a model
 * abstraction: the prefix and boundary that one answer establishes, up to
 * the last order value a nonempty limited answer returned. A short answer
 * does not prove source exhaustion. The ledger is the model's record of the
 * rows the provider has sent. The peer is a second live-query Collection
 * over the same source Collections.
 *
 * The provider answers each request from the rows: filtered with the
 * reference evaluator, sorted by the requested order, with the offset only
 * when there is no cursor, up to the limit. Its load fulfills when the
 * commit's applied receipt fulfills, and rejects if it rejects. A forwarding provider sends live changes
 * only for rows it sent or rows that match a subset it served; the rows law
 * holds after each step, and the work law bounds the rows it serves. A
 * refetching provider, like query-db-collection, sends nothing until a
 * `refetch` step. The LoadSubset contract gives a refetch two ways to stay
 * correct, and the oracle has a provider for each. A whole-range refetch
 * keeps every served range whole: it sends every row from the start of the
 * order through the range's boundary, so a row that moves between two
 * answers still arrives, and rows in no served range leave. A signalling
 * refetch re-runs each request alone, as query-db-collection does, so a row
 * can fall between two answers; when any answer changed, it then calls
 * `invalidateLoadedSubsets()`, and each ordered loader must re-establish its
 * window with a bounded repair. Until then the Collection may
 * lag the rows, so the rows law over the model applies only once no change
 * is pending, and every refetching history ends with a refetch. On either
 * provider, after every step the Collection holds exactly the rows in the
 * ledger, and the query and the Effect show their window over those rows.
 *
 * A joined or anti-joined filter over an on-demand source must not request
 * the whole source at its initial load when the first window's worth of
 * source rows all pass the join and no boundary value is null or NaN, and
 * each consumer (query or Effect) is served at most the prefix, its
 * boundary ties and a refill in total, so a repeated request for the same
 * prefix counts against that bound, and at most the source's size in
 * distinct rows.
 *
 * A holding provider answers a held request only at an `answer` step, from
 * the rows at that moment, so live changes and other loads can arrive while
 * it is in flight. It counts a request as served only once it answers it.
 * An abort (or an adapter unload) of a held request follows
 * `LoadSubsetOptions.signal`: a cooperative provider installs none of its
 * rows and its load fulfills at once; a provider that cannot cancel
 * in-flight work (`late` cancellation) answers it anyway at its `answer`
 * step, and its load fulfills after those rows become visible. Neither is
 * counted as served. Every holding history ends by
 * answering all held requests, and every window-move promise it made must
 * then have fulfilled. While a load is in flight, the Collection must still
 * hold exactly the ledger, and a query and its peer either keep the window
 * they showed at the previous checkpoint or show distinct ledger rows that
 * pass the query, in its order. This is weaker than the architecture's
 * barrier rule (a repair or window move keeps the last public snapshot
 * until it settles), which on-demand joined plans break today (#2131). The
 * Effect is not checked while a load is in flight. For an imperative move's
 * actual live unanswered target acquisitions, the stronger atomic publication
 * law below retains the last independently accepted complete snapshot. A recent
 * weak in-flight vector cannot replace it; completed publication before a caller
 * Promise handler runs remains legal. Other unassociated pending loads retain
 * the existing partial judgment. A campaign fixed to that
 * premise uses a forwarding provider and an indexed source filter or a
 * joined filter that refills from it, deletes three visible rows, then
 * upserts an eligible row with an unshared id; a reconstruction check, in
 * the same test as the fixed-seed campaign, reads its per-case counts and
 * requires every case that issues a held request to change rows while it is
 * in flight. Loading must
 * reach a fixed point: past a request budget the provider rejects and
 * records it, and every checkpoint asserts it did not. A bounded step makes
 * at most four provider requests. On either provider a step may publish one
 * intermediate window per provider request it made, and only its last
 * publication must show the final window (#2131).
 *
 * A `move` step changes the first query's window with `setWindow`; its laws
 * then follow the moved window. On an adapter unload, a refetching
 * provider drops the request and removes the rows that no
 * remaining request's last answer holds, as query-db-collection does. The
 * per-step work law applies only to forwarding, immediate, single-consumer
 * cases; it skips refetching, holding and peer cases, and move steps.
 * One case in four adds a peer with its own window, the first
 * `offset + limit + 1` rows. Its rows law holds beside the first query's at
 * every checkpoint; the work laws count one consumer, so they do not apply
 * to those cases. A peer over a refetching provider with a joined filter is
 * excluded from the grammar until #2155 is fixed: an indexed trace is kept as a
 * fixed history, but an unindexed peer still keeps a short joined window after
 * a refetch. A peer over a source filter stays in the grammar.
 *
 * `null` and `undefined` ranks are both nullish, so they tie: either may
 * come first, and neither is an expressible cursor value.
 *
 * - **Proven report:** a signalling refetch can report a shift that changes
 *   nothing the first query's own first page proves. Its page and the tie
 *   of the page's end answer the same rows, the page ends on a plain number,
 *   and the model's next row sorts strictly after that end and is
 *   installed, as a peer's longer page installs it. The refetch also deletes
 *   and reorders no installed row the first query received, because such a
 *   change starts the repair path by itself. Then the report starts no
 *   request for the first query, and until a step that can change source
 *   ordering, the first query issues no repair (`refetch: true`) request.
 *   A campaign fixed to that premise must reach it, and a loader that
 *   repairs every report fails it.
 * Joined filters can match a row through several markers, by `dup`, so a
 * LEFT-joined filter and a full join keep one result row per matched
 * (row, marker) pair, and an anti-join keeps a row once.
 */

// Properties take this as their predicate, which must return nothing;
// runEagerWindow also returns the held-load reach counts.
async function checkEagerWindow(testCase: EagerCase): Promise<void> {
  await runEagerWindow(testCase)
}

type EagerScanObservation = DateIndexedWorkObservation & {
  orderTerms: number
  indexedSource: boolean
  sourceExit?: {
    key: number
    kind: `delete` | `predicate exit`
    wasPublic: boolean
    leftSourcePredicate: boolean
    leftPublicWindow: boolean
    refilledWindow: boolean
  }
}

// These receiving facts describe actual adapter answers and public cuts. They
// supply reach; the existing finite truth/window model still supplies rows.
type EagerReportObservation =
  | {
      kind: `refetch-applied`
      refetch: number
      changed: boolean
      signals: boolean
      truth: Array<Row>
      installedBefore: Array<Row>
      installedAfter: Array<Row>
      requests: Array<{
        target: boolean
        ordered: boolean
        cursor: boolean
        limit: number | undefined
        fulfilled: boolean
        before: Array<number>
        after: Array<number>
      }>
    }
  | { kind: `report-delivered`; refetch: number | undefined }
  | {
      kind: `step-compared`
      operation: DateIndexedWorkObservation[`operation`]
      step: number
      truth: Array<Row>
      ids: Array<number>
      window: { offset: number; limit: number }
      status: string
    }

/** Runs one case and returns its held-load reach counts. */
async function runEagerWindow(
  testCase: EagerCase,
  observeReadyScan?: (scan: EagerScanObservation) => void,
  dateBaseMilliseconds?: number,
  observeMove?: (move: IndexedWindowMoveObservation) => void,
  observeReport?: (fact: EagerReportObservation) => void,
  observePrefix?: (fact: PrefixTransitionObservation) => void,
  observePrefixEvent?: (event: PrefixTransitionEvent) => void,
): Promise<{
  heldChanges: number
  heldRequests: number
  cooperativeCancels: number
  lateAnswers: number
  ignoredProvenReports: number
  unindexedRefetchChecks: number
  shortUnindexedRefills: number
}> {
  let prefixStep = -1
  const primitivePrefix = observePrefix
    ? createPrimitivePrefixObservation({
        target: () => moveTargetSubscription,
        count: (entry, phase) =>
          observePrefixEvent?.({ kind: `count`, phase, entry }),
        write: (write) => observePrefixEvent?.({ kind: `write`, write }),
        starting: (start) =>
          observePrefixEvent?.({ kind: `write-start`, start }),
      })
    : undefined
  if (primitivePrefix) onTestFinished(() => primitivePrefix.restore())
  const dateMove = testCase.dateMove
    ? createDateMoveObservation(
        dateBaseMilliseconds!,
        testCase.dateMove.accessor,
        () => measuringMove,
      )
    : undefined
  if (dateMove) onTestFinished(() => dateMove.restore())
  // Date histories keep the numeric timestamp model and work bounds. Only
  // rows crossing into production change representation. Nullish rows retain
  // their value, so the physical index also contains its nulls-last group.
  const productionRow = (row: Row): Row => {
    // Row's numeric model abstraction also carries the grammar's nullish ranks.
    const rank = row.rank as number | null | undefined
    if (dateMove && dateBaseMilliseconds === undefined)
      throw new Error(`Date move receiving requires a timestamp base`)
    if (dateMove && rank != null && !Number.isFinite(rank))
      throw new Error(`Date move histories require finite model timestamps`)
    if (dateMove)
      return {
        ...row,
        rank:
          rank == null
            ? (rank as unknown as number)
            : (new Date(dateBaseMilliseconds! + rank) as unknown as number),
        dateOrder: dateMove.makeOrderData(rank),
      }
    if (dateBaseMilliseconds === undefined || rank == null) return row
    if (!Number.isFinite(rank))
      throw new Error(`Date work histories require finite model timestamps`)
    return {
      ...row,
      rank: new Date(dateBaseMilliseconds + rank) as unknown as number,
    }
  }
  const dateBoundaryRanges: Array<{ lower: number; upper: number }> = []
  let physicalNullsLast = false
  const joined = isJoinedFilter(testCase)
  const fullJoin = testCase.filter === `full-joined`
  const viaLink = joined && testCase.via === `link`
  // A marker admits its row in a joined plan and excludes it in an anti-joined
  // one. Under `link`, every row id has a marker and a row's join key points
  // at its own (matched) or at a negative key (unmatched).
  const admitsWhenMatched = testCase.filter !== `anti-joined`
  const linkFor = (id: number, eligible: boolean) =>
    !viaLink || eligible === admitsWhenMatched ? id : -1 - id
  const rows = new Map<number, Row>()
  for (const row of [
    ...fillerRows(testCase.direction, testCase.fillers, testCase.fillerKind),
    ...testCase.initial,
  ]) {
    rows.set(row.id, {
      label: `row`,
      ...row,
      link: linkFor(row.id, row.eligible),
    })
  }
  let syncControls:
    | {
        begin: () => void
        write: (message: {
          type: `insert` | `update` | `delete`
          value: Row
        }) => void
        commit: Parameters<SyncConfig<Row, number>[`sync`]>[0][`commit`]
        invalidateLoadedSubsets: () => void
      }
    | undefined
  const id = `eager-window-${Math.random()}`
  const source =
    testCase.path === `local-only`
      ? createCollection(
          localOnlyCollectionOptions<Row, number>({
            id,
            getKey: (row) => row.id,
            initialData: [...rows.values()].map(productionRow),
          }),
        )
      : createCollection<Row, number>({
          id,
          getKey: (row) => row.id,
          syncMode: testCase.path === `on-demand` ? `on-demand` : `eager`,
          startSync: true,
          sync: {
            sync: ({
              begin,
              write,
              commit,
              markReady,
              invalidateLoadedSubsets,
            }) => {
              syncControls = { begin, write, commit, invalidateLoadedSubsets }
              if (testCase.path === `on-demand`) {
                markReady()
                return {
                  loadSubset: (options) => servePage(options),
                  unloadSubset: (options) => unload(options),
                }
              }
              begin()
              for (const row of rows.values()) {
                write({ type: `insert`, value: productionRow(row) })
              }
              commit()
              markReady()
              return undefined
            },
          },
        })
  // The on-demand provider: a page is the rows matching the request's
  // predicate and cursor, in the model's order, after the offset when there
  // is no cursor, up to the limit. It sends each page row it has not sent, or
  // whose value changed since it sent it, and keeps its own ledger of sent
  // values, so its behavior never depends on the Collection under test. It
  // evaluates predicates with the reference evaluator, not production's.
  const refetching =
    testCase.path === `on-demand` &&
    (testCase.provider === `refetch` || testCase.provider === `refetch-signal`)
  const signalsRefetch = refetching && testCase.provider === `refetch-signal`
  let providerRequests = 0
  const dateMoveResults: Array<{
    target: boolean
    result: `literal` | `promise`
    appliedReceipt: `literal` | `promise`
  }> = []
  let datePhysicalOptionsMatched = false
  let datePhysicalDirectionMatched = false
  const sent = new Map<number, Row>()
  const reportFulfillments = new Set<LoadSubsetOptions>()
  let reportRefetch = 0
  let deliveringReportRefetch: number | undefined
  // Copy at the observation cut. Later refetches mutate both the provider's
  // answer sets and installed rows; a retained reference would lose timing.
  const reportFact = (fact: EagerReportObservation) =>
    observeReport?.(structuredClone(fact))
  const stopReportObservation = observeReport
    ? source.on(`loadedSubsets:invalidated`, () =>
        reportFact({
          kind: `report-delivered`,
          refetch: deliveringReportRefetch,
        }),
      )
    : undefined
  // Rows the provider returns, the on-demand transfer the work law bounds,
  // in total and per consumer subscription (the query and its Effect load
  // separately).
  let served = 0
  const servedBy = new Map<unknown, number>()
  const servedIdsBy = new Map<unknown, Set<number>>()
  // The requests the provider has served. A request without a predicate
  // covers every row.
  const servedRequests: Array<LoadSubsetOptions> = []
  // Loader requests per consumer subscription. The first query starts its
  // sync run before any peer, so the first request is its own.
  const requestsBy = new Map<unknown, number>()
  let firstSubscription: unknown
  // The first query constructs its source subscription before the Effect.
  // The Effect can acquire first while that query still defers acquisition.
  let moveTargetSubscription: unknown
  let localUnsentReplay = false
  const deliveredSourceKeys = new WeakMap<object, Set<string | number>>()
  // A refetching provider has skipped a change since its last refetch, so
  // the Collection may lag the rows and the window laws wait for a refetch.
  let stale = false
  // Read through a call: the provider's callbacks assign `stale`, which the
  // step loop's control flow cannot see.
  const lagging = () => stale
  // Finite Dates represent numeric model ranks. Normalize actual request
  // constants to that same abstraction before the independent evaluator runs;
  // its number equality then also models distinct equal-timestamp Dates.
  const modelExpression = (expression: BasicExpression): BasicExpression => {
    if (dateBaseMilliseconds === undefined) return expression
    if (
      dateMove &&
      expression.type === `ref` &&
      expression.path.join(`.`) === `dateOrder.rank`
    )
      return new PropRef([`rank`])
    if (expression.type === `val` && expression.value instanceof Date)
      return new Value(expression.value.getTime() - dateBaseMilliseconds)
    if (expression.type === `func`)
      return { ...expression, args: expression.args.map(modelExpression) }
    return expression
  }
  const matches = (expression: unknown, row: Row) =>
    evaluateReferenceExpression(
      modelExpression(expression as BasicExpression),
      row,
    ) === true
  const matchesServedSubset = (row: Row) =>
    servedRequests.some(
      ({ where }) => where === undefined || matches(where, row),
    )
  const sameRow = (left: Row | undefined, right: Row) =>
    left !== undefined &&
    Object.is(left.rank, right.rank) &&
    left.eligible === right.eligible &&
    left.label === right.label &&
    left.link === right.link
  // One commit that sends the changed rows and removes the given sent rows.
  // A load settles only after its writes apply, so this returns the commit's
  // applied receipt, which is a promise while the transaction is queued.
  function send(
    page: Array<Row>,
    removed: Array<number> = [],
  ): true | Promise<void> {
    const changed = page.filter((row) => !sameRow(sent.get(row.id), row))
    if (changed.length === 0 && removed.length === 0) return true
    syncControls!.begin()
    for (const row of changed) {
      syncControls!.write({
        type: sent.has(row.id) ? `update` : `insert`,
        value: productionRow({ ...row }),
      })
      sent.set(row.id, { ...row })
    }
    for (const rowId of removed) {
      syncControls!.write({
        type: `delete`,
        value: productionRow(sent.get(rowId)!),
      })
      sent.delete(rowId)
    }
    const applied = syncControls!.commit()
    return applied === true ? true : applied.then(() => undefined)
  }
  // The last row of each nonempty, limited, ordered answer: the boundary
  // of its served range. A short answer does not prove source exhaustion
  // (glossary), so its range also ends at its last row.
  const rangeEnds = new Map<LoadSubsetOptions, Row>()
  // A fixture move identity associates only acquisitions started by that
  // public move or its still-open continuation. It persists independently of
  // fulfillment, so a premature success cannot disable the publication law.
  type WindowMove = {
    step: number
    result?: `literal` | `promise`
    outcome:
      | { kind: `pending` }
      | { kind: `fulfilled` }
      | { kind: `rejected`; reason: unknown }
  }
  let currentWindowMove: WindowMove | undefined
  // Requests a holding provider has not answered yet, oldest first. Holding
  // starts after the initial load.
  const heldRequests: Array<{
    prefixAttemptId?: number
    windowMove?: WindowMove
    options: LoadSubsetOptions
    resolve: () => void
    reject: (error: unknown) => void
    // Aborted or unloaded, but answered anyway: its rows install and its
    // load fulfills after they become visible.
    answeredAfterAbort?: boolean
  }> = []
  let holding = false
  const inFlight = () => heldRequests.length > 0
  // Whether the current step changed rows while a held load was in flight,
  // and how many steps of this case did.
  let stepChangedInFlight = false
  let caseHeldChanges = 0
  let caseHeldRequests = 0
  // Held requests a late provider answered after their abort.
  let lateAnswers = 0
  // Held requests a cooperative provider cancelled (once each: the unload
  // after an abort finds the request already gone).
  let cooperativeCancels = 0
  const noteChange = () => {
    if (holding && inFlight()) stepChangedInFlight = true
  }
  // Read through a call, as `lagging` is: the write callbacks assign it.
  const changedInFlight = () => stepChangedInFlight
  const ledgerHasRoot = (rowId: number) =>
    [...sent.values()].some((row) => (row.link ?? row.id) === rowId)
  // An abort (or an adapter unload) of a held request. Cancellation is
  // cooperative (LoadSubsetOptions.signal): a cooperative provider installs
  // none of its rows and fulfills its load at once. A provider that cannot
  // cancel in-flight work answers it anyway at its `answer` step, installing
  // its rows, and fulfills the load after they become visible. Neither
  // counts the request as served.
  const dropHeld = (options: LoadSubsetOptions): boolean => {
    const index = heldRequests.findIndex((entry) => entry.options === options)
    if (index === -1) return false
    const prefixAttemptId = heldRequests[index]!.prefixAttemptId
    const attempt =
      prefixAttemptId === undefined
        ? undefined
        : prefixAttempts[prefixAttemptId]
    if (attempt) {
      attempt.cancelled = true
      emitAttempt(attempt, `cancelled`)
    }
    if (testCase.cancellation === `late`) {
      heldRequests[index]!.answeredAfterAbort = true
      return true
    }
    cooperativeCancels++
    heldRequests.splice(index, 1)[0]!.resolve()
    return true
  }
  // A loader that keeps asking never reaches a fixed point. The provider
  // stops answering and records it; every step asserts that it did not.
  let runaway = false
  // Requests for the whole source: no predicate, cursor, or limit.
  let fullSourceRequests = 0
  // The rows each served request last returned, at its answer or at the
  // latest refetch. A refetching provider keeps exactly these rows.
  const lastAnswered = new Map<LoadSubsetOptions, Set<number>>()
  let refetchedAnswers = new Map<LoadSubsetOptions, Set<number>>()
  // Bounded pages that ended on a null or NaN rank. Neither can be
  // expressed as a cursor (canExpressCursorOrder), so the loader then takes
  // the documented full-source fallback.
  let unexpressiblePageEnds = 0
  // Reports that the first query's own page proved, so it owed no request,
  // and the first query's request count before the latest such report.
  let ignoredProvenReports = 0
  // Signalling refetches of an unindexed plan where the full-source law
  // applied, and where the documented short-prefix fallback excused it.
  let unindexedRefetchChecks = 0
  let shortUnindexedRefills = 0
  let provenReportRequestsBefore: number | undefined
  // Set by such a report until a step that can change source ordering, and
  // the first repair request the first query issued meanwhile.
  let provenSinceOrderingChange = false
  let repairAfterProvenReport: string | undefined
  const requestJournal: IndexedWindowMoveObservation[`requests`] = []
  // Answer facts belong to the honest adapter, not to the loader. Completion
  // follows the original send receipt; selecting one never reads private
  // loader state or changes the independently recomputed row model.
  const prefixAttempts: Array<
    Omit<PrefixAdapterAttempt, `target`> & { subscription: unknown }
  > = []
  const attemptFact = ({
    subscription,
    ...attempt
  }: (typeof prefixAttempts)[number]): PrefixAdapterAttempt => ({
    ...attempt,
    target: subscription === moveTargetSubscription,
  })
  const emitAttempt = (
    attempt: (typeof prefixAttempts)[number],
    phase: `issued` | `held` | `cancelled`,
  ) =>
    primitivePrefix?.record(() =>
      observePrefixEvent?.({
        kind: `adapter-attempt`,
        phase,
        attempt: attemptFact(attempt),
      }),
    )
  const activeHeldAttemptIds = () =>
    heldRequests.flatMap(({ prefixAttemptId }) => {
      const attempt =
        prefixAttemptId === undefined
          ? undefined
          : prefixAttempts[prefixAttemptId]
      return attempt &&
        attempt.subscription === moveTargetSubscription &&
        attempt.held &&
        !attempt.cancelled
        ? [attempt.attemptId]
        : []
    })
  const prefixAnswers: Array<
    Omit<PrefixAdapterAnswer, `target`> & { subscription: unknown }
  > = []
  const prefixSelections: Array<PrefixBoundarySelection> = []
  let selectedAnswerBoundary:
    | { answerId: number; key: number; rank: number; leadingRank: number }
    | undefined
  const answerFact = ({
    subscription,
    ...answerRecord
  }: (typeof prefixAnswers)[number]): PrefixAdapterAnswer => ({
    ...answerRecord,
    keys: [...answerRecord.keys],
    target: subscription === moveTargetSubscription,
  })
  const emitAdapterAnswer = (
    answerRecord: (typeof prefixAnswers)[number],
    phase: `answered` | `applied` | `rejected`,
  ) =>
    primitivePrefix?.record(() =>
      observePrefixEvent?.({
        kind: `adapter-answer`,
        phase,
        answer: answerFact(answerRecord),
      }),
    )
  function servePage(options: LoadSubsetOptions): true | Promise<void> {
    if (options.subscription === moveTargetSubscription)
      localUnsentReplay = false
    firstSubscription ??= options.subscription
    // A repair marks its requests `refetch: true`. After a report the first
    // query's own page proved, it owes none until ordering changes again.
    if (
      provenSinceOrderingChange &&
      options.subscription === firstSubscription &&
      options.refetch === true
    ) {
      repairAfterProvenReport ??= `request ${providerRequests + 1}`
    }
    requestsBy.set(
      options.subscription,
      (requestsBy.get(options.subscription) ?? 0) + 1,
    )
    providerRequests++
    if (providerRequests > 4 * rows.size + 100) {
      // A rejected load is a provider failure the loader must handle, so it
      // stops a loader that asks synchronously; the flag reports it.
      runaway = true
      return Promise.reject(new Error(`ordered loading did not stop`))
    }
    const attempt: (typeof prefixAttempts)[number] | undefined = primitivePrefix
      ? {
          attemptId: prefixAttempts.length,
          step: prefixStep,
          subscription: options.subscription,
          ordered: options.orderBy !== undefined,
          cursor: options.cursor !== undefined,
          limit: options.limit,
          held: false,
          cancelled: false,
        }
      : undefined
    if (attempt) {
      prefixAttempts.push(attempt)
      emitAttempt(attempt, `issued`)
    }
    if (!options.where && !options.cursor && options.limit === undefined) {
      fullSourceRequests++
    }
    if (!holding) {
      const result = answer(options, attempt?.attemptId)
      const supplied =
        testCase.dateMove?.result === `promise`
          ? Promise.resolve(result === true ? undefined : result)
          : result
      if (dateMove && measuringMove)
        dateMoveResults.push({
          target: options.subscription === moveTargetSubscription,
          result: supplied === true ? `literal` : `promise`,
          appliedReceipt: result === true ? `literal` : `promise`,
        })
      return supplied
    }
    // A request whose signal is already aborted starts no work: it installs
    // no rows and its load fulfills.
    if (options.signal?.aborted) {
      if (attempt) {
        attempt.cancelled = true
        emitAttempt(attempt, `cancelled`)
      }
      return true
    }
    caseHeldRequests++
    if (attempt) {
      attempt.held = true
      emitAttempt(attempt, `held`)
    }
    return new Promise((resolve, reject) => {
      heldRequests.push({
        options,
        resolve,
        reject,
        prefixAttemptId: attempt?.attemptId,
        windowMove: currentWindowMove,
      })
      options.signal?.addEventListener(`abort`, () => dropHeld(options))
    })
  }
  // Answers one held request from the current rows and fulfills its load
  // once the rows apply.
  // The held load fulfills when the applied receipt fulfills, and rejects
  // if it rejects; a rejection also fails the step.
  async function answerOldest(): Promise<void> {
    const { options, resolve, reject, answeredAfterAbort, prefixAttemptId } =
      heldRequests.shift()!
    if (answeredAfterAbort) lateAnswers++
    const applied = answeredAfterAbort
      ? send(pageFor(options))
      : answer(options, prefixAttemptId)
    try {
      if (applied !== true) await applied
      resolve()
    } catch (error) {
      // No signal or cleanup rejects a receipt here, so a rejection is an
      // invariant violation: reject the held load and fail the step.
      reject(error)
      throw error
    }
  }
  // A request counts as served once it is answered.
  function answer(
    options: LoadSubsetOptions,
    prefixAttemptId?: number,
  ): true | Promise<void> {
    servedRequests.push(options)
    const page = pageFor(options)
    if (observeMove)
      requestJournal.push({
        target: options.subscription === moveTargetSubscription,
        ordered: options.orderBy !== undefined,
        cursor: options.cursor !== undefined,
        offset: options.offset,
        limit: options.limit,
        keys: page.map((row) => row.id),
      })
    lastAnswered.set(options, new Set(page.map((row) => row.id)))
    if (options.orderBy && options.limit !== undefined && page.length > 0) {
      rangeEnds.set(options, { ...page.at(-1)! })
      // Generated rows may carry a null rank behind the `number` row type.
      const end = page.at(-1)!.rank as number | null
      if (end == null || Number.isNaN(end)) unexpressiblePageEnds++
    }
    served += page.length
    servedBy.set(
      options.subscription,
      (servedBy.get(options.subscription) ?? 0) + page.length,
    )
    const ids = servedIdsBy.get(options.subscription) ?? new Set<number>()
    for (const row of page) ids.add(row.id)
    servedIdsBy.set(options.subscription, ids)
    const result = send(page)
    if (primitivePrefix) {
      const last = page.at(-1)
      const fact: (typeof prefixAnswers)[number] = {
        answerId: prefixAnswers.length,
        attemptId: prefixAttemptId,
        step: prefixStep,
        subscription: options.subscription,
        ordered: options.orderBy !== undefined,
        cursor: options.cursor !== undefined,
        limit: options.limit,
        keys: page.map((row) => row.id),
        boundaryKey: last?.id,
        boundaryRank: last?.rank,
        applied: result === true,
        rejected: false,
      }
      prefixAnswers.push(fact)
      emitAdapterAnswer(fact, `answered`)
      if (result !== true)
        void result.then(
          () => {
            fact.applied = true
            emitAdapterAnswer(fact, `applied`)
          },
          () => {
            fact.rejected = true
            emitAdapterAnswer(fact, `rejected`)
          },
        )
    }
    if (observeReport) {
      if (result === true) reportFulfillments.add(options)
      else
        void result.then(
          () => reportFulfillments.add(options),
          () => {},
        )
    }
    return result
  }
  // A refetch keeps every served ordered range whole, as the LoadSubset
  // contract requires: it sends every row that now sorts from the start of
  // the order through the last order value a limited page returned, so a
  // row that moves between two pages still arrives. A request without a
  // limit or an order re-runs as it is. Rows in no range leave, as a
  // query-db-collection refetch removes rows no query holds. (query-db
  // re-runs each page alone and reports the shift instead; the signalling
  // provider below models that.)
  const coverage = (options: LoadSubsetOptions): Array<Row> => {
    const end = rangeEnds.get(options)
    if (end === undefined) return pageFor(options)
    const { direction, nulls } = options.orderBy![0]!.compareOptions
    // A sentinel at the end value sorts after every row tied with it. It
    // bypasses the predicate, which may reject its id or eligibility.
    const sentinel = { ...end, id: Number.MAX_SAFE_INTEGER, eligible: true }
    const ordered = eagerOrder(
      new Map(
        [
          ...[...rows.values()].filter(
            (row) => !options.where || matches(options.where, row),
          ),
          sentinel,
        ].map((row) => [row.id, { ...row, eligible: true }]),
      ),
      { ...testCase, direction, nulls },
    )
    const endIndex = ordered.findIndex((row) => row.id === sentinel.id)
    if (endIndex === -1) throw new Error(`coverage sentinel missing`)
    return ordered.slice(0, endIndex).map((row) => rows.get(row.id)!)
  }
  // On an adapter unload, a refetching provider (like query-db-collection)
  // drops the request and removes the rows that no
  // remaining request's last answer holds. It sends nothing new. A
  // forwarding provider keeps what it sent.
  function unload(options: LoadSubsetOptions): void {
    if (dropHeld(options)) return
    const index = servedRequests.indexOf(options)
    if (!refetching || index === -1) return
    servedRequests.splice(index, 1)
    rangeEnds.delete(options)
    lastAnswered.delete(options)
    const kept = new Set(
      [...lastAnswered.values()].flatMap((rowIds) => [...rowIds]),
    )
    const removed = [...sent.keys()].filter((rowId) => !kept.has(rowId))
    if (removed.length > 0) void send([], removed)
  }
  // A signalling refetch re-runs each served request alone, so a row that
  // now sorts between two answers is in neither. It reports the shift once
  // the rows apply, and only when some answer changed; the contract lets a
  // sync adapter report whenever its pages may have shifted, so this
  // provider judges the loader's response, not query-db's gate.
  async function refetch(): Promise<boolean> {
    const refetchRevision = ++reportRefetch
    const installedBefore = observeReport
      ? [...sent.values()].map((row) => ({ ...row }))
      : []
    const beforeAnswers = observeReport
      ? new Map([...lastAnswered].map(([request, ids]) => [request, [...ids]]))
      : undefined
    const current = new Map<number, Row>()
    let changed = false
    for (const request of servedRequests) {
      const covered = signalsRefetch ? pageFor(request) : coverage(request)
      const ids = new Set(covered.map((row) => row.id))
      const before = lastAnswered.get(request)
      if (
        !before ||
        before.size !== ids.size ||
        [...ids].some((rowId) => !before.has(rowId))
      ) {
        changed = true
      }
      lastAnswered.set(request, ids)
      for (const row of covered) current.set(row.id, row)
    }
    // The answers as this refetch produced them, before a report's repair
    // can retire the requests that gave them.
    refetchedAnswers = new Map(
      [...lastAnswered].map(([request, ids]) => [request, new Set(ids)]),
    )
    const applied = send(
      [...current.values()],
      [...sent.keys()].filter((rowId) => !current.has(rowId)),
    )
    if (applied !== true) await applied
    stale = false
    if (observeReport)
      reportFact({
        kind: `refetch-applied`,
        refetch: refetchRevision,
        changed,
        signals: signalsRefetch,
        truth: [...rows.values()].map((row) => ({ ...row })),
        installedBefore,
        installedAfter: [...sent.values()].map((row) => ({ ...row })),
        requests: [...beforeAnswers!].map(([request, before]) => ({
          target: request.subscription === firstSubscription,
          ordered: request.orderBy !== undefined,
          cursor: request.cursor !== undefined,
          limit: request.limit,
          fulfilled: reportFulfillments.has(request),
          before,
          after: [...(refetchedAnswers.get(request) ?? [])],
        })),
      })
    if (signalsRefetch && changed) {
      deliveringReportRefetch = refetchRevision
      try {
        syncControls!.invalidateLoadedSubsets()
        // Core reports in a microtask; the repair then runs its requests.
        await flushPromises()
      } finally {
        deliveringReportRefetch = undefined
      }
    }
    return signalsRefetch && changed
  }
  // The first query's own served requests, when they are only its first
  // page and one tie request: the answers a report could change for it.
  function firstPageAnswers():
    | {
        page: LoadSubsetOptions
        tie: LoadSubsetOptions
        pageIds: Set<number>
        tieIds: Set<number>
      }
    | undefined {
    if (testCase.filter !== `source` || inFlight()) return
    const own = servedRequests.filter(
      (options) => options.subscription === firstSubscription,
    )
    const size = shown.offset + shown.limit
    const page = own.find(
      (options) =>
        options.orderBy !== undefined &&
        options.cursor === undefined &&
        options.limit === size,
    )
    const tie = own.find(
      (options) => options.where !== undefined && options.orderBy === undefined,
    )
    const pageIds = page && lastAnswered.get(page)
    const tieIds = tie && lastAnswered.get(tie)
    if (own.length !== 2 || !page || !tie || !pageIds || !tieIds) return
    return { page, tie, pageIds: new Set(pageIds), tieIds: new Set(tieIds) }
  }
  // After a refetch, the first query's window is proven by its own page
  // alone when the refetch left its page and tie answers unchanged, the page
  // holds the model's first rows through a plain numeric end, the tie reads
  // that end, and the model's next row sorts strictly after the end and is
  // installed. Then a report has nothing to repair for it.
  function provenFirstPage(
    before: NonNullable<ReturnType<typeof firstPageAnswers>>,
  ): boolean {
    // Read the answers of the requests judged before the refetch. Requests
    // the step added, such as a repair, must not hide the premise.
    const pageIds = refetchedAnswers.get(before.page)
    const tieIds = refetchedAnswers.get(before.tie)
    if (!pageIds || !tieIds) return false
    const after = { ...before, pageIds, tieIds }
    const sameIds = (left: Set<number>, right: Set<number>) =>
      left.size === right.size && [...left].every((key) => right.has(key))
    const size = shown.offset + shown.limit
    const ordered = eagerOrder(rows, shown)
    const end = ordered[size - 1]
    const next = ordered[size]
    const endRank = end?.rank as number | null | undefined
    return (
      sameIds(before.pageIds, after.pageIds) &&
      sameIds(before.tieIds, after.tieIds) &&
      end !== undefined &&
      next !== undefined &&
      endRank != null &&
      !Number.isNaN(endRank) &&
      !Object.is(next.rank, endRank) &&
      sent.has(next.id) &&
      after.pageIds.size === size &&
      ordered.slice(0, size).every((row) => after.pageIds.has(row.id)) &&
      // The tie admits the end's rank and nothing on either side of it.
      matches(after.tie.where, end) &&
      !matches(after.tie.where, { ...end, rank: endRank + 0.5 }) &&
      !matches(after.tie.where, { ...end, rank: endRank - 0.5 })
    )
  }
  function pageFor(options: LoadSubsetOptions): Array<Row> {
    const usesOffset = testCase.continuationTransport === `offset`
    let page = [...rows.values()].filter(
      (row) =>
        (!options.where || matches(options.where, row)) &&
        (usesOffset ||
          !options.cursor ||
          matches(options.cursor.whereFrom, row)),
    )
    if (options.orderBy) {
      // Serve the order the request names, not the query's: a loader that
      // asks for the wrong direction or null placement gets the wrong rows.
      const { direction, nulls } = options.orderBy[0]!.compareOptions
      const order = eagerOrder(
        new Map(page.map((row) => [row.id, { ...row, eligible: true }])),
        { ...testCase, direction, nulls },
      ).map((row) => row.id)
      const pageRows = new Map(page.map((row) => [row.id, row]))
      page = order.map((rowId) => pageRows.get(rowId)!)
      // `offset` is the alternative to `cursor` (LoadSubsetOptions), so a
      // provider applies it only to a request without a cursor.
      if (usesOffset || !options.cursor) page = page.slice(options.offset ?? 0)
      if (options.limit !== undefined) page = page.slice(0, options.limit)
    }
    return page
  }
  // A live source write. A forwarding provider sends changes for rows it
  // has sent, and for rows that now match a subset it has served (inserted);
  // it writes nothing for any other row. A refetching provider writes
  // nothing until its next refetch.
  const datePreparationWrites: Array<{
    type: string
    key: number
    receipt: `literal` | `promise`
  }> = []
  const sourceWrite = (type: `insert` | `update` | `delete`, value: Row) => {
    if (refetching) {
      stale = true
      return
    }
    const installed = sent.has(value.id)
    if (
      testCase.path === `on-demand` &&
      !installed &&
      (type === `delete` || !matchesServedSubset(value))
    ) {
      return
    }
    noteChange()
    if (type === `delete`) sent.delete(value.id)
    else sent.set(value.id, { ...value })
    primitivePrefix?.starting(type, value, activeHeldAttemptIds())
    syncControls!.begin()
    syncControls!.write({
      type:
        type === `delete`
          ? `delete`
          : testCase.path === `on-demand`
            ? installed
              ? `update`
              : `insert`
            : type,
      value: productionRow(value),
    })
    const receipt = syncControls!.commit()
    primitivePrefix?.write(type, value, receipt)
    if (dateMove)
      datePreparationWrites.push({
        type,
        key: value.id,
        receipt: receipt === true ? `literal` : `promise`,
      })
  }
  let measuringMove = false
  let indexRangeResults: IndexedWindowMoveObservation[`indexRangeResults`] = []
  let equalityBucketReads: IndexedWindowMoveObservation[`equalityBucketReads`] =
    []
  let nativeReaderCalls: IndexedWindowMoveObservation[`nativeReaderCalls`] = []
  let logicalReaderCalls: IndexedWindowMoveObservation[`logicalReaderCalls`] =
    []
  let activeReaderCall: number | undefined
  let nextReaderCall = 0
  let moveReadEvent = 0
  let equalityObserverPreservesExactBucket = false
  let installIndexObservations: (() => void) | undefined
  const indexObservationCleanup: Array<() => void> = []
  if (testCase.indexed) {
    const index = source.createIndex(
      (row) => (dateMove ? row.dateOrder!.rank : row.rank),
      {
        indexType: BTreeIndex,
        options: {
          compareOptions: {
            direction: testCase.dateMove?.physicalDirection ?? `asc`,
            nulls: testCase.nulls ?? `first`,
            stringSort: `locale`,
          },
        },
      },
    )
    physicalNullsLast = index.matchesCompareOptions({
      direction: testCase.dateMove?.physicalDirection ?? `asc`,
      nulls: `last`,
      stringSort: `locale`,
    })
    if (dateMove) {
      // Compare-option compatibility permits reversal, so it cannot witness
      // the physical index direction. Record that native predicate separately.
      datePhysicalDirectionMatched = index.matchesDirection(
        testCase.dateMove!.physicalDirection,
      )
      datePhysicalOptionsMatched = index.matchesCompareOptions({
        direction: testCase.dateMove!.physicalDirection,
        nulls: testCase.nulls ?? `first`,
        stringSort: `locale`,
      })
    }
    if (observeMove) {
      // Each resolved reader gets its own call scope. This instance-owned
      // runtime facade observes factory outputs without changing their class
      // or any native equality-admission identity. Setup remains unmeasured.
      const runtimeDescriptor = Object.getOwnPropertyDescriptor(
        index,
        INDEX_RUNTIME,
      )
      const runtime = index[INDEX_RUNTIME]
      const wrappedReaders = new WeakSet<object>()
      const readerRestores: Array<() => void> = []
      const observeReader = (reader: IndexReader<number> | undefined) => {
        if (!reader || wrappedReaders.has(reader)) return reader
        wrappedReaders.add(reader)
        for (const method of [`take`, `takeFromStart`] as const) {
          const descriptor = Object.getOwnPropertyDescriptor(reader, method)
          const original = reader[method]
          readerRestores.push(() => {
            if (descriptor) Object.defineProperty(reader, method, descriptor)
            else Reflect.deleteProperty(reader, method)
          })
          Object.defineProperty(reader, method, {
            configurable: true,
            writable: true,
            value(...args: Array<unknown>) {
              const requested = args[0]
              const call:
                | IndexedWindowMoveObservation[`logicalReaderCalls`][number]
                | undefined =
                measuringMove && typeof requested === `number`
                  ? {
                      id: nextReaderCall++,
                      event: moveReadEvent++,
                      method,
                      requested,
                      localUnsentReplay,
                      returnedKeys: [],
                    }
                  : undefined
              const previous = activeReaderCall
              if (call) {
                logicalReaderCalls.push(call)
                activeReaderCall = call.id
              }
              try {
                const result = Reflect.apply(original, reader, args)
                if (call && Array.isArray(result))
                  call.returnedKeys.push(...(result as Array<string | number>))
                return result
              } finally {
                activeReaderCall = previous
              }
            },
          })
        }
        return reader
      }
      let runtimeRestored = false
      const restoreRuntime = () => {
        if (runtimeRestored) return
        runtimeRestored = true
        for (const restore of readerRestores) restore()
        if (runtimeDescriptor)
          Object.defineProperty(index, INDEX_RUNTIME, runtimeDescriptor)
        else Reflect.deleteProperty(index, INDEX_RUNTIME)
      }
      indexObservationCleanup.push(restoreRuntime)
      onTestFinished(restoreRuntime)
      Object.defineProperty(index, INDEX_RUNTIME, {
        configurable: true,
        value: {
          ...runtime,
          ...(dateMove
            ? {
                OrderedSourceLoader: dateMove.wrap(runtime.OrderedSourceLoader),
              }
            : primitivePrefix
              ? {
                  OrderedSourceLoader: primitivePrefix.wrap(
                    runtime.OrderedSourceLoader,
                  ),
                }
              : {}),
          findIndexForField: ((
            ...args: Parameters<typeof runtime.findIndexForField>
          ) =>
            observeReader(
              Reflect.apply(runtime.findIndexForField, runtime, args) as
                IndexReader<number> | undefined,
            )) as typeof runtime.findIndexForField,
        },
      })
      installIndexObservations = () => {
        // The builtin equalityLookup copies this native iterable. Recording
        // its actual yields preserves constructor/lookup/equalityLookup identity
        // and the guarded exact-bucket path. The recorder never consumes it.
        const descriptor = Object.getOwnPropertyDescriptor(
          index,
          `exactBucketKeys`,
        )
        const exactKeys = Reflect.get(index, `exactBucketKeys`) as (
          value: unknown,
        ) => Iterable<number> | undefined
        const originalLookup = index.lookup
        const originalEquality = index.equalityLookup
        const nativeDescriptors = (
          [`takeReversed`, `takeReversedFromEnd`] as const
        ).map((method) => ({
          method,
          previous: Object.getOwnPropertyDescriptor(index, method),
          original: Reflect.get(index, method) as (
            ...args: Array<unknown>
          ) => unknown,
        }))
        let restored = false
        const restore = () => {
          if (restored) return
          restored = true
          for (const { method, previous } of nativeDescriptors) {
            if (previous) Object.defineProperty(index, method, previous)
            else Reflect.deleteProperty(index, method)
          }
          if (descriptor)
            Object.defineProperty(index, `exactBucketKeys`, descriptor)
          else Reflect.deleteProperty(index, `exactBucketKeys`)
        }
        indexObservationCleanup.push(restore)
        // A timed-out history may never enter its asynchronous finally block.
        // This fallback owns only this concrete index, with no prototype state.
        onTestFinished(restore)
        Object.defineProperty(index, `exactBucketKeys`, {
          configurable: true,
          value(value: unknown) {
            const keys = exactKeys.call(index, value)
            if (keys === undefined) return undefined
            return (function* () {
              if (!measuringMove) {
                yield* keys
                return
              }
              const bucketRead: IndexedWindowMoveObservation[`equalityBucketReads`][number] =
                {
                  event: moveReadEvent++,
                  readerCall: activeReaderCall,
                  kind:
                    value === null
                      ? `null`
                      : value === undefined
                        ? `undefined`
                        : `other`,
                  keys: [],
                }
              equalityBucketReads.push(bucketRead)
              for (const key of keys) {
                bucketRead.keys.push(key)
                yield key
              }
            })()
          },
        })
        equalityObserverPreservesExactBucket =
          Reflect.get(index, `constructor`) === BTreeIndex &&
          index.lookup === originalLookup &&
          index.equalityLookup === originalEquality
        for (const { method, original } of nativeDescriptors) {
          Object.defineProperty(index, method, {
            configurable: true,
            writable: true,
            value(...args: Array<unknown>) {
              const requested = args[0]
              const call:
                | IndexedWindowMoveObservation[`nativeReaderCalls`][number]
                | undefined =
                measuringMove && typeof requested === `number`
                  ? {
                      event: moveReadEvent++,
                      method,
                      requested,
                      returnedKeys: [],
                    }
                  : undefined
              if (call) nativeReaderCalls.push(call)
              const result = Reflect.apply(original, index, args)
              if (call && Array.isArray(result))
                call.returnedKeys.push(...(result as Array<string | number>))
              return result
            },
          })
        }
      }
    }
    // Returned keys are public call-output facts. The recorder's iteration
    // copies that materialized result; it is not counted as producer work.
    const range = index.rangeQuery.bind(index)
    index.rangeQuery = (options) => {
      dateMove?.range(options)
      primitivePrefix?.range(options)
      const result = range(options)
      if (measuringMove)
        indexRangeResults.push({ reversed: false, keys: [...result] })
      return result
    }
    const reversedRange = index.rangeQueryReversed.bind(index)
    index.rangeQueryReversed = (options) => {
      dateMove?.range(options)
      primitivePrefix?.range(options)
      const result = reversedRange(options)
      if (measuringMove)
        indexRangeResults.push({ reversed: true, keys: [...result] })
      return result
    }
  }
  let fillerPeer: ReturnType<typeof source.subscribeChanges> | undefined
  let excludedPeer: ReturnType<typeof source.subscribeChanges> | undefined
  // A joined filter keeps eligibility on markers. A marker has its own key;
  // its `rowId` is the join key, so several markers can match one row.
  // The model keeps its own copy of every marker it writes, so the expected
  // rows never come from the Collection under test.
  let nextMarkerKey = 100_000
  const markerModel = new Map<number, JoinMarker>()
  const makeMarker = (rowId: number): JoinMarker => {
    const entry = { key: nextMarkerKey++, rowId }
    markerModel.set(entry.key, entry)
    return { ...entry }
  }
  const markers = createCollection(
    localOnlyCollectionOptions<JoinMarker, number>({
      id: `${id}-markers`,
      getKey: (entry) => entry.key,
      initialData: !(joined || fullJoin)
        ? []
        : viaLink
          ? [
              ...Array.from({ length: 30 }, (_, rowId) => rowId),
              ...[...rows.keys()].filter((rowId) => rowId >= 1000),
            ].map(makeMarker)
          : [...rows.values()]
              // A full join's markers are sparse: fillers have none, so a
              // window can need far fewer root rows than the source holds.
              .filter(
                (row) =>
                  row.eligible === admitsWhenMatched &&
                  !(fullJoin && row.id >= 1000),
              )
              .map((row) => makeMarker(row.id))
              .concat((testCase.orphans ?? []).map(makeMarker)),
    }),
  )
  // Source changes committed by the current step. A joined step can change a
  // row and its marker in two commits, and each commit may publish.
  let commits = 0
  const setMarker = async (rowId: number, eligible: boolean) => {
    // Under `link`, the root write already moved the row's join key.
    if (!(joined || fullJoin) || viaLink) return
    const matched = eligible === admitsWhenMatched
    const current = markersOf(rowId)
    if (matched === current.length > 0) return
    commits++
    // A marker changes a result row only while the Collection holds a root
    // row it matches (the ledger).
    if (ledgerHasRoot(rowId)) noteChange()
    if (!matched) for (const { key } of current) markerModel.delete(key)
    await (
      matched
        ? markers.insert(makeMarker(rowId))
        : markers.delete(current.map(({ key }) => key))
    ).when(`settled`)
  }
  const markersOf = (rowId: number) =>
    [...markerModel.values()].filter((entry) => entry.rowId === rowId)
  // One result row's identity: a matched pair is its marker, a root row
  // without a marker is the row, and a rootless row is -1 - its marker.
  const resultId = (row: Row | undefined, match: JoinMarker | undefined) =>
    row && match ? PAIR_ID + match.key : row ? row.id : -1 - match!.key
  // Work has two counts: rows a local snapshot reads for the query, and rows
  // the source delivers to it, which include index refills. Both are bounded.
  let read = 0
  let unorderedSnapshots = 0
  let snapshotKeys: Array<string | number> = []
  let iteratorKeys: Array<string | number> = []
  let getterKeys: Array<string | number> = []
  // Only the production operation owns this interval. The driver's later
  // full provider-ledger comparison uses source.values(), which calls get().
  const getSourceRow = source.get.bind(source)
  source.get = (key) => {
    if (measuringMove) getterKeys.push(key)
    return getSourceRow(key)
  }
  const readSnapshot = source.currentStateAsChanges.bind(source)
  source.currentStateAsChanges = ((...args) => {
    if (!args[0]?.orderBy) unorderedSnapshots++
    const result = readSnapshot(...args)
    read += result?.length ?? 0
    if (measuringMove && result)
      snapshotKeys.push(...result.map((change) => change.key))
    if (dateBaseMilliseconds !== undefined && !args[0]?.orderBy) {
      const range = dateBoundaryRange(args[0]?.where)
      if (range) dateBoundaryRanges.push(range)
    }
    return result
  }) as typeof source.currentStateAsChanges
  let delivered = 0
  const subscribe = source.subscribeChanges.bind(source)
  source.subscribeChanges = ((callback, options) => {
    const received = new Set<string | number>()
    const subscription = subscribe((changes) => {
      for (const change of changes) {
        if (change.type === `delete`) received.delete(change.key)
        else received.add(change.key)
      }
      delivered += changes.length
      callback(changes)
    }, options)
    deliveredSourceKeys.set(subscription, received)
    moveTargetSubscription ??= subscription
    return subscription
  }) as typeof source.subscribeChanges
  // Scan: installed rows a change visits.
  let scanned = 0
  const entries = source.entries.bind(source)
  source.entries = function* () {
    for (const entry of entries()) {
      scanned++
      if (measuringMove) iteratorKeys.push(entry[0])
      yield entry
    }
  } as typeof source.entries
  // A stored-field predicate can scan synced rows before virtual-field
  // enrichment, bypassing Collection.entries(). Count each examined row at
  // that existing traversal too; forward the original predicate unchanged.
  const storedEntries = source._state.visitEntriesPassing.bind(source._state)
  source._state.visitEntriesPassing = function (prefilter, visit) {
    storedEntries((row) => {
      scanned++
      return prefilter(row)
    }, visit)
  }
  let configuredOrderTerms = 0
  let configuredNullsLast = false
  const buildQuery = (
    q: InitialQueryBuilder,
    { offset, limit }: { offset: number; limit: number } = testCase,
  ) => {
    const joinedRows = q
      .from({ row: source })
      .leftJoin({ marker: markers }, ({ row, marker: joinedMarker }) =>
        eq(row.link, joinedMarker.rowId),
      )
    const filtered = fullJoin
      ? // Same aliases as the LEFT join; only the join kind differs.
        (q
          .from({ row: source })
          .fullJoin({ marker: markers }, ({ row, marker: joinedMarker }) =>
            eq(row.link, joinedMarker.rowId),
          ) as unknown as typeof joinedRows)
      : joined
        ? admitsWhenMatched
          ? joinedRows.where(({ marker: joinedMarker }) =>
              not(isUndefined(joinedMarker.rowId)),
            )
          : joinedRows.where(({ marker: joinedMarker }) =>
              isUndefined(joinedMarker.rowId),
            )
        : testCase.filter === `function`
          ? q.from({ row: source }).fn.where(({ row }) => row.eligible)
          : testCase.sourcePredicate === `none`
            ? q.from({ row: source })
            : q.from({ row: source }).where(({ row }) => eq(row.eligible, true))
    const comparison = {
      direction: testCase.direction,
      nulls: testCase.nulls ?? `first`,
    } as const
    const ordered = dateMove
      ? filtered.orderBy(({ row }) => row.dateOrder!.rank, comparison)
      : filtered.orderBy(({ row }) => row.rank, comparison)
    const result = (
      testCase.terms === 2 ? ordered.orderBy(({ row }) => row.id) : ordered
    )
      .offset(offset)
      .limit(limit)
    // The authored production query, rather than a history label, witnesses
    // how many order terms this receiving path actually compiled.
    configuredOrderTerms = getQueryIR(result).orderBy?.length ?? 0
    configuredNullsLast =
      getQueryIR(result).orderBy?.[0]?.compareOptions.nulls === `last`
    return result
  }
  const query = createLiveQueryCollection({
    startSync: true,
    query: (q) => buildQuery(q),
  })
  // The first query's current window, which `move` changes.
  let shown: EagerCase = testCase
  const peerCase: EagerCase = {
    ...testCase,
    offset: 0,
    limit: testCase.offset + testCase.limit + 1,
  }
  let peer = testCase.peer
    ? createLiveQueryCollection({
        startSync: true,
        query: (q) => buildQuery(q, peerCase),
      })
    : undefined
  // Read through a call: `release-peer` clears it inside the step loop.
  const currentPeer = () => peer
  // An Effect runs the same joined query through its own graph loop, so the
  // window law must hold for both consumers. It holds its rows by result key.
  const effectRows = new Map<string | number, number>()
  const effect =
    joined || fullJoin
      ? createEffect({
          query: (q) => buildQuery(q),
          onBatch: (events) => {
            for (const event of events) {
              if (event.type === `exit`) {
                effectRows.delete(event.key)
                continue
              }
              const { row, marker: match } = event.value as {
                row?: Row
                marker?: JoinMarker
              }
              effectRows.set(event.key, resultId(row, match))
            }
          },
        })
      : undefined
  // Effect events carry no position; order its rows as the model orders all
  // rows, so a row that should not be visible still shows its rank.
  const effectIds = (sourceRows: ReadonlyMap<number, Row> = rows) => {
    const everyRow = new Map(
      [...modelRows(sourceRows)].map(([rowId, row]) => [
        rowId,
        { ...row, eligible: true },
      ]),
    )
    const order = eagerOrder(everyRow, testCase).map((row) => row.id)
    return [...effectRows.values()].sort(
      (left, right) => order.indexOf(left) - order.indexOf(right),
    )
  }
  // A joined query's rows nest the source row and its marker under their
  // aliases; resultId names each one.
  const visibleIds = (collection: typeof query = query) =>
    collection.toArray.map((result) => {
      if (!(joined || fullJoin)) return (result as Row).id
      const { row, marker: match } = result as unknown as {
        row?: Row
        marker?: JoinMarker
      }
      return resultId(row, match)
    })
  // The query's result rows, from the fixture inputs alone (root rows'
  // `link` and markers' `rowId`), as join semantics define them:
  // - a LEFT-join filter keeps one row per matched (root row, marker) pair;
  // - an anti-join keeps each root row that no marker matches, once;
  // - a full join keeps every pair, each unmatched root row once, and each
  //   unmatched marker as a rootless row, which sorts with the null ranks.
  // The expected result rows over the given source rows: the rows the
  // model holds by default, or the provider's ledger of what it sent.
  const modelRows = (
    sourceRows: ReadonlyMap<number, Row> = rows,
  ): ReadonlyMap<number, Row> => {
    if (!(joined || fullJoin)) return sourceRows
    const model = new Map<number, Row>()
    const matchedRoots = new Set<number>()
    for (const entry of markerModel.values()) {
      const roots = [...sourceRows.values()].filter(
        (row) => row.link === entry.rowId,
      )
      for (const row of roots) {
        matchedRoots.add(row.id)
        if (testCase.filter === `anti-joined`) continue
        model.set(PAIR_ID + entry.key, {
          ...row,
          id: PAIR_ID + entry.key,
          eligible: true,
        })
      }
      if (fullJoin && roots.length === 0) {
        model.set(-1 - entry.key, {
          id: -1 - entry.key,
          rank: null as unknown as number,
          eligible: true,
          label: `marker`,
        })
      }
    }
    if (testCase.filter === `anti-joined` || fullJoin) {
      for (const row of sourceRows.values()) {
        if (!matchedRoots.has(row.id))
          model.set(row.id, { ...row, eligible: true })
      }
    }
    return model
  }
  // On demand, the Collection holds exactly the rows the provider sent, and
  // a live query shows its window over those rows. This holds after every
  // step, also while a refetching provider lags the model's rows.
  const ledgerRows = (rowsToList: Iterable<Row>) =>
    [...rowsToList]
      .map((row) => [
        row.id,
        dateBaseMilliseconds !== undefined &&
        (row.rank as unknown) instanceof Date
          ? (row.rank as unknown as Date).getTime() - dateBaseMilliseconds
          : row.rank,
        row.eligible,
        row.label,
        row.link,
      ])
      .sort(([left], [right]) => Number(left) - Number(right))
  const expectProviderLedger = (label: string) => {
    if (testCase.path !== `on-demand`) return
    compareAt(`ordered-work-oracle.property.test.ts:5032`, () =>
      expect(ledgerRows(source.values()), `${label}: Collection rows`).toEqual(
        ledgerRows(sent.values()),
      ),
    )
    // While a load is in flight, a query may keep its last public snapshot.
    if (inFlight()) return
    expectEagerWindow(
      visibleIds(),
      modelRows(sent),
      shown,
      `${label}: rows over the provider ledger`,
    )
    const ledgerPeer = currentPeer()
    if (ledgerPeer) {
      expectEagerWindow(
        visibleIds(ledgerPeer),
        modelRows(sent),
        peerCase,
        `${label}: peer rows over the provider ledger`,
      )
    }
    if (effect) {
      expectEagerWindow(
        effectIds(sent),
        modelRows(sent),
        testCase,
        `${label}: Effect rows over the provider ledger`,
      )
    }
  }
  const window = testCase.offset + testCase.limit
  // A prefix, the rows in a tie group (two or more equal ranks) at a
  // boundary value, a refill, and the changed row.
  const prefixBound = (boundary: Array<number | null>, size: number) => {
    const all = [...rows.values()]
    const ties = all.filter(
      (row) =>
        boundary.some((rank) => Object.is(rank, row.rank)) &&
        all.some(
          (other) => other.id !== row.id && Object.is(other.rank, row.rank),
        ),
    ).length
    return 2 * size + ties + 1
  }
  // The bound for one load: a prefix, the boundary ties, a refill, and the
  // changed row. Null when a boundary value cannot be expressed as a cursor.
  const workBound = (boundary: Array<number | null>): number | undefined => {
    // A joined or function filter drops rows after the source's limit, so a
    // bounded prefix cannot prove the window is the first eligible rows; the
    // loader reads the full source and only the rows law applies.
    if (!testCase.indexed || testCase.terms !== 1) return undefined
    // A full join reads its full source too: a rootless row cannot be shown
    // unmatched until every root row has loaded.
    if (testCase.filter !== `source`) return undefined
    if (boundary.some((rank) => rank == null || Number.isNaN(rank))) return
    return prefixBound(boundary, shown.offset + shown.limit)
  }
  // Publication: a change publishes its window once. Each batch a subscriber
  // receives must already show the window the change produces.
  const published: Array<Array<number>> = []
  let unsubscribe: (() => void) | undefined
  return withHistoryCleanup(
    async () => {
      await query.preload()
      await peer?.preload()
      const initialIds = visibleIds()
      expectEagerWindow(initialIds, modelRows(), testCase, `initial rows`)
      let closedWindow: ClosedEagerWindow = {
        step: -1,
        window: { offset: testCase.offset, limit: testCase.limit },
        ids: [...initialIds],
      }
      if (peer) {
        expectEagerWindow(
          visibleIds(peer),
          modelRows(),
          peerCase,
          `initial peer rows`,
        )
      }
      expectProviderLedger(`initial`)
      compareAt(`ordered-work-oracle.property.test.ts:5105`, () =>
        expect(
          runaway,
          `loading reached a fixed point at the initial load`,
        ).toBe(false),
      )
      if (effect) {
        await flushPromises()
        expectEagerWindow(
          effectIds(),
          modelRows(),
          testCase,
          `initial Effect rows`,
        )
      }
      // The subscriber starts with every visible key, so it receives each
      // later change to them, including a removal.
      const subscription = query.subscribeChanges(
        () => {
          published.push(visibleIds())
        },
        { includeInitialState: true },
      )
      unsubscribe = () => subscription.unsubscribe()
      // A joined filter needs the whole on-demand source only when the first
      // window's worth of source rows, in query order, cannot prove the
      // window: one fails the join, or a boundary value is null or NaN and
      // cannot be a cursor. When every such row passes, the initial load
      // must not request the whole source.
      if (testCase.path === `on-demand` && joined && !peer) {
        const sourceOrder = eagerOrder(
          new Map(
            [...rows].map(([rowId, row]) => [
              rowId,
              { ...row, eligible: true },
            ]),
          ),
          testCase,
        )
        const prefix = sourceOrder.slice(0, window + 1)
        const passesJoin = (row: Row) =>
          markersOf(row.link ?? row.id).length > 0 === admitsWhenMatched
        const proven =
          prefix.slice(0, window).every(passesJoin) &&
          // Generated rows may carry a null rank behind the `number` row type.
          prefix.every(
            (row) =>
              (row.rank as number | null) != null && !Number.isNaN(row.rank),
          )
        if (proven) {
          compareAt(`ordered-work-oracle.property.test.ts:5149`, () =>
            expect(
              fullSourceRequests,
              `full-source requests by the initial load of a proven prefix`,
            ).toBe(0),
          )
          // A bounded but oversized read also fails: each consumer (the query
          // and its Effect load separately) receives at most the prefix, its
          // boundary ties, and a refill, and never more distinct rows than the
          // source holds.
          const consumerBound = prefixBound(
            prefix.map((row): number | null => row.rank).slice(-2),
            window,
          )
          for (const [consumer, consumerServed] of servedBy) {
            compareAt(`ordered-work-oracle.property.test.ts:5162`, () =>
              expect(
                consumerServed,
                `rows one consumer is served by the initial load of a proven prefix`,
              ).toBeLessThanOrEqual(consumerBound),
            )
            compareAt(`ordered-work-oracle.property.test.ts:5166`, () =>
              expect(
                servedIdsBy.get(consumer)!.size,
                `distinct rows one consumer is served by the initial load`,
              ).toBeLessThanOrEqual(Math.min(consumerBound, rows.size)),
            )
          }
        }
      }
      // The work laws count one consumer, so a peer query turns them off.
      const initialBound = peer
        ? undefined
        : workBound(boundaryRanks(rows, testCase))
      // On demand, the provider's transfer is bounded; the local snapshot
      // delivers every installed row, so read and delivered counts are not.
      if (initialBound !== undefined && testCase.path === `on-demand`) {
        compareAt(`ordered-work-oracle.property.test.ts:5180`, () =>
          expect(served, `rows served by the initial load`).toBeLessThanOrEqual(
            initialBound,
          ),
        )
      } else if (initialBound !== undefined) {
        compareAt(`ordered-work-oracle.property.test.ts:5184`, () =>
          expect(read, `rows read by the initial load`).toBeLessThanOrEqual(
            initialBound,
          ),
        )
        compareAt(`ordered-work-oracle.property.test.ts:5187`, () =>
          expect(
            delivered,
            `rows delivered by the initial load`,
          ).toBeLessThanOrEqual(initialBound),
        )
      }
      if (testCase.retainedFillerPeer) {
        fillerPeer = source.subscribeChanges(() => {}, {
          includeInitialState: false,
        })
        const boundary = testCase.retainedFillerPeer.fromRank
        const value =
          dateBaseMilliseconds === undefined
            ? boundary
            : new Date(dateBaseMilliseconds + boundary)
        const result: { value?: true | Promise<void> } = {}
        const later = (testCase.direction === `asc` ? gte : lte)(
          new PropRef([`rank`]),
          new Value(value),
        )
        fillerPeer.requestSnapshot({
          where:
            testCase.fillerKind === `nullish`
              ? or(
                  later,
                  isNull(new PropRef([`rank`])),
                  isUndefined(new PropRef([`rank`])),
                )
              : later,
          onLoadSubsetResult: (loadResult) => {
            result.value = loadResult
          },
        })
        if (result.value instanceof Promise) await result.value
        // The target's initial rows and work were judged before this independent
        // acquisition. Its installed suffix and lease remain through the move.
      }
      if (testCase.retainedExcludedPeer) {
        excludedPeer = source.subscribeChanges(() => {}, {
          includeInitialState: false,
        })
        const result: { value?: true | Promise<void> } = {}
        excludedPeer.requestSnapshot({
          where: eq(new PropRef([`eligible`]), new Value(false)),
          onLoadSubsetResult: (loadResult) => {
            result.value = loadResult
          },
        })
        if (result.value instanceof Promise) await result.value
      }
      installIndexObservations?.()
      if (observeMove && typeof moveTargetSubscription === `object`) {
        const target = moveTargetSubscription!
        const descriptor = Object.getOwnPropertyDescriptor(
          target,
          `requestLimitedSnapshot`,
        )
        const original = Reflect.get(target, `requestLimitedSnapshot`) as (
          ...args: Array<unknown>
        ) => unknown
        let restored = false
        const restore = () => {
          if (restored) return
          restored = true
          if (descriptor)
            Object.defineProperty(target, `requestLimitedSnapshot`, descriptor)
          else Reflect.deleteProperty(target, `requestLimitedSnapshot`)
        }
        indexObservationCleanup.push(restore)
        onTestFinished(restore)
        Object.defineProperty(target, `requestLimitedSnapshot`, {
          configurable: true,
          value(...args: Array<unknown>) {
            const previous = localUnsentReplay
            localUnsentReplay = true
            try {
              return Reflect.apply(original, target, args)
            } finally {
              localUnsentReplay = previous
            }
          },
        })
      }
      // While a load is in flight, a query may hold the window it showed at
      // the previous checkpoint. A window that changes shows only distinct rows
      // from the provider's ledger that pass the query, in the query's order.
      let previousShown = visibleIds()
      let previousPeerShown = peer ? visibleIds(peer) : []
      const expectInFlightWindow = (
        shownIds: Array<number>,
        previous: Array<number>,
        windowCase: EagerCase,
        label: string,
      ) => {
        if (JSON.stringify(shownIds) === JSON.stringify(previous)) return
        const ledger = modelRows(sent)
        const position = new Map(
          eagerOrder(ledger, windowCase).map((row, index) => [row.id, index]),
        )
        compareAt(`ordered-work-oracle.property.test.ts:5208`, () =>
          expect(
            shownIds.filter((rowId) => !position.has(rowId)),
            `${label}: rows the ledger does not admit`,
          ).toEqual([]),
        )
        compareAt(`ordered-work-oracle.property.test.ts:5212`, () =>
          expect(new Set(shownIds).size, `${label}: distinct rows`).toBe(
            shownIds.length,
          ),
        )
        for (const [index, rowId] of shownIds.slice(1).entries()) {
          const predecessor = shownIds[index]!
          // `null` and `undefined` ranks tie, so either may come first.
          const sameRank = Object.is(
            ledger.get(predecessor)?.rank ?? null,
            ledger.get(rowId)?.rank ?? null,
          )
          compareAt(`ordered-work-oracle.property.test.ts:5222`, () =>
            expect(
              sameRank || position.get(predecessor)! < position.get(rowId)!,
              `${label}: rows in query order`,
            ).toBe(true),
          )
        }
      }
      // Moves on a holding provider settle after `drain`.
      const heldMoves: Array<WindowMove> = []
      // A refetching provider ends with a refetch, so the last step shows
      // the rows.
      // A holding provider ends by answering every held request.
      const held = testCase.path === `on-demand` && testCase.latency === `held`
      holding = held
      const history: Array<EagerCommand> = [
        ...testCase.history,
        ...(refetching ? [{ type: `refetch` as const }] : []),
        ...(held ? [{ type: `drain` as const }] : []),
      ]
      for (const [step, generated] of history.entries()) {
        if (generated.type === `refetch` && !refetching) continue
        if (
          (generated.type === `answer` || generated.type === `drain`) &&
          !held
        ) {
          continue
        }
        if (generated.type === `answer` && !inFlight()) continue
        if (generated.type === `release-peer` && !held) continue
        // Resolve a visible-row delete against the model's current window.
        const visibleId = eagerWindow(rows, shown)[0]
        if (generated.type === `delete-visible` && visibleId === undefined) {
          continue
        }
        prefixStep = step
        primitivePrefix?.step(step, generated.type)
        type ResolvedCommand =
          | Exclude<
              EagerCommand,
              {
                type:
                  | `delete-visible`
                  | `select-answer-boundary`
                  | `write-answer-boundary`
              }
            >
          | { type: `answer-boundary-selected` }
        let command: ResolvedCommand
        if (generated.type === `select-answer-boundary`) {
          const completedAnswer = [...prefixAnswers]
            .reverse()
            .find(
              (fact) =>
                fact.subscription === moveTargetSubscription &&
                fact.applied &&
                !fact.rejected &&
                fact.ordered &&
                fact.cursor &&
                fact.limit !== undefined &&
                fact.boundaryKey !== undefined &&
                typeof fact.boundaryRank === `number` &&
                Number.isFinite(fact.boundaryRank) &&
                (testCase.direction === `asc`
                  ? fact.boundaryRank > generated.leadingRank
                  : fact.boundaryRank < generated.leadingRank),
            )
          if (
            !completedAnswer ||
            completedAnswer.boundaryKey === undefined ||
            typeof completedAnswer.boundaryRank !== `number`
          )
            rejectAt(
              `source-prefix boundary selection premise`,
              new Error(
                `No completed finite strict-successor target adapter answer`,
              ),
              `source-prefix boundary selection premise`,
            )
          selectedAnswerBoundary = {
            answerId: completedAnswer.answerId,
            key: completedAnswer.boundaryKey,
            rank: completedAnswer.boundaryRank,
            leadingRank: generated.leadingRank,
          }
          const selection: PrefixBoundarySelection = {
            step,
            phase: `selected`,
            answerId: completedAnswer.answerId,
            key: completedAnswer.boundaryKey,
            originalRank: completedAnswer.boundaryRank,
            leadingRank: generated.leadingRank,
            before: { kind: `number`, value: completedAnswer.boundaryRank },
          }
          prefixSelections.push(selection)
          primitivePrefix?.record(() =>
            observePrefixEvent?.({
              kind: `boundary-selection`,
              selection: { ...selection, before: { ...selection.before } },
            }),
          )
          command = { type: `answer-boundary-selected` }
        } else if (generated.type === `write-answer-boundary`) {
          const selected = selectedAnswerBoundary
          const prior = selected ? rows.get(selected.key) : undefined
          if (!selected || !prior)
            rejectAt(
              `source-prefix boundary selection premise`,
              new Error(`Selected adapter boundary row is unavailable`),
              `source-prefix boundary selection premise`,
            )
          const beforeRank = prior.rank as number | null | undefined
          const selection: PrefixBoundarySelection = {
            step,
            phase:
              generated.destination === `original`
                ? `restore-finite`
                : `write-nullish`,
            answerId: selected.answerId,
            key: selected.key,
            originalRank: selected.rank,
            leadingRank: selected.leadingRank,
            before:
              beforeRank === undefined
                ? { kind: `undefined` }
                : beforeRank === null
                  ? { kind: `null` }
                  : { kind: `number`, value: beforeRank },
          }
          prefixSelections.push(selection)
          primitivePrefix?.record(() =>
            observePrefixEvent?.({
              kind: `boundary-selection`,
              selection: { ...selection, before: { ...selection.before } },
            }),
          )
          command = {
            type: `upsert`,
            id: selected.key,
            eligible: prior.eligible,
            rank: (generated.destination === `original`
              ? selected.rank
              : generated.destination === `null`
                ? null
                : undefined) as unknown as number,
          }
        } else
          command =
            generated.type === `delete-visible`
              ? { type: `delete`, id: visibleId! }
              : generated
        const before = `id` in command ? rows.get(command.id) : undefined
        const boundaryBefore = boundaryRanks(rows, shown)
        const sizeBefore = rows.size
        const readyBeforeMove = query.status === `ready`
        const installedSourceKeys = observeMove ? [...source.base.keys()] : []
        const previouslyDeliveredSourceKeys =
          observeMove && typeof moveTargetSubscription === `object`
            ? [...(deliveredSourceKeys.get(moveTargetSubscription!) ?? [])]
            : []
        const installedFillerKeys = observeMove
          ? [...source.base.keys()].filter(
              (key) => typeof key === `number` && key >= 1000,
            )
          : []
        const installedNullishFillerKeys = installedFillerKeys.filter(
          (key) => source.base.get(key)?.rank == null,
        )
        const installedNullishSourceKeys = installedSourceKeys.filter(
          (key) => source.base.get(key)?.rank == null,
        )
        read = 0
        delivered = 0
        scanned = 0
        snapshotKeys = []
        iteratorKeys = []
        getterKeys = []
        indexRangeResults = []
        equalityBucketReads = []
        nativeReaderCalls = []
        logicalReaderCalls = []
        nextReaderCall = 0
        moveReadEvent = 0
        const requestJournalBefore = requestJournal.length
        const unorderedSnapshotsBefore = unorderedSnapshots
        const dateBoundariesBefore = dateBoundaryRanges.length
        served = 0
        published.length = 0
        commits = 1
        const requestsBefore = providerRequests
        const publicIdsBefore = visibleIds()
        const visibleBefore = JSON.stringify(publicIdsBefore)
        const sourceExit =
          before?.eligible &&
          (command.type === `delete` || command.type === `flip`)
            ? {
                key: command.id,
                kind:
                  command.type === `delete`
                    ? (`delete` as const)
                    : (`predicate exit` as const),
              }
            : undefined
        stepChangedInFlight = false
        // Only a window move keeps a proven report's no-repair premise; any
        // other step can change source ordering.
        if (command.type !== `move`) provenSinceOrderingChange = false
        if (command.type === `refetch`) {
          const fullSourceBefore = fullSourceRequests
          const unexpressibleBefore = unexpressiblePageEnds
          const firstAnswers = firstPageAnswers()
          const firstRequestsBefore = requestsBy.get(firstSubscription) ?? 0
          const installedBefore = new Map(sent)
          const reported = await refetch()
          // A delete or rank change of an installed row that the first query's
          // subscription received starts the repair path by itself
          // (ARCHITECTURE.md), so only a refetch that changes neither is judged.
          // A source-filter subscription receives every eligible row.
          const keptInstalledRows = [...installedBefore.values()]
            .filter((row) => row.eligible)
            .every((row) => {
              const now = sent.get(row.id)
              return now !== undefined && Object.is(now.rank, row.rank)
            })
          // A report that changes nothing the first query's own page proves
          // starts no request for it (ARCHITECTURE.md: a window inside the
          // loader's own first page needs no repair).
          // The report's repair would start on a later pass, so the step's
          // checkpoint judges it.
          if (
            reported &&
            keptInstalledRows &&
            firstAnswers &&
            provenFirstPage(firstAnswers)
          ) {
            provenReportRequestsBefore = firstRequestsBefore
          }
          // The repair a report starts reads each window's bounded prefix,
          // tie, and refill; a whole-source read would be the cost the report
          // exists to avoid. One documented fallback reads the full source
          // instead: a page that ends on a null or NaN rank. An unindexed plan
          // whose bounded prefix leaves the window short grows the prefix
          // (ARCHITECTURE.md, "an underfilled unindexed prefix grows").
          const shortRefill =
            !testCase.indexed && prefixLeavesWindowShort(rows, shown)
          if (signalsRefetch && unexpressiblePageEnds === unexpressibleBefore) {
            if (!testCase.indexed) {
              if (shortRefill) shortUnindexedRefills++
              else unindexedRefetchChecks++
            }
          }
          if (signalsRefetch && unexpressiblePageEnds === unexpressibleBefore) {
            compareAt(`ordered-work-oracle.property.test.ts:5319`, () =>
              expect(
                boundedRepairCostViolations(
                  fullSourceRequests - fullSourceBefore,
                ),
                `full-source requests after a signalling refetch at step ${step}`,
              ).toEqual([]),
            )
          }
        } else if (command.type === `move`) {
          const move: WindowMove = { step, outcome: { kind: `pending` } }
          currentWindowMove = move
          heldMoves.push(move)
          shown = { ...testCase, offset: command.offset, limit: command.limit }
          // A held load can block the move's settlement, so a holding history
          // moves without waiting; `drain` settles it.
          dateMove?.beginMove()
          dateMoveResults.length = 0
          measuringMove = observeMove !== undefined
          primitivePrefix?.record(() =>
            observePrefixEvent?.({
              kind: `window-request`,
              step,
              offset: command.offset,
              limit: command.limit,
              heldAttemptIds: activeHeldAttemptIds(),
            }),
          )
          const settled = query.utils.setWindow({
            offset: command.offset,
            limit: command.limit,
          })
          move.result = settled === true ? `literal` : `promise`
          if (settled === true) move.outcome = { kind: `fulfilled` }
          else if (!held) {
            try {
              await settled
              move.outcome = { kind: `fulfilled` }
            } catch (reason) {
              move.outcome = { kind: `rejected`, reason }
              throw reason
            }
          } else {
            settled.then(
              () => {
                move.outcome = { kind: `fulfilled` }
              },
              (reason: unknown) => {
                move.outcome = { kind: `rejected`, reason }
              },
            )
          }
          measuringMove = false
        } else if (command.type === `answer-boundary-selected`) {
          // Selection is a fixture-only action. Native rows and demand are
          // unchanged; all ordinary comparisons below still run.
        } else if (command.type === `release-peer`) {
          const released = currentPeer()
          if (!released) continue
          peer = undefined
          await released.cleanup()
        } else if (command.type === `answer`) {
          await answerOldest()
        } else if (command.type === `drain`) {
          commits = 0
          while (inFlight()) {
            commits++
            await answerOldest()
            await flushPromises()
          }
          // No load fails here, so every held move must settle successfully.
          compareAt(`ordered-work-oracle.property.test.ts:5361`, () =>
            expect(
              heldMoves.filter((move) => move.outcome.kind !== `fulfilled`),
              `window moves unsettled or rejected after drain`,
            ).toEqual([]),
          )
        } else if (command.type === `delete`) {
          if (!before) continue
          rows.delete(command.id)
          if (testCase.path !== `local-only`) {
            sourceWrite(`delete`, before)
          } else {
            await source.delete(command.id).when(`settled`)
          }
          // A full join keeps the marker, which becomes a rootless row. An
          // anti-join's deleted row needs no marker change.
          if (!fullJoin && admitsWhenMatched) {
            await setMarker(command.id, false)
          }
        } else if (command.type === `flip`) {
          if (!before) continue
          const eligible = !before.eligible
          const next = {
            ...before,
            eligible,
            link: linkFor(command.id, eligible),
          }
          rows.set(command.id, next)
          if (testCase.path !== `local-only`) {
            sourceWrite(`update`, next)
          } else {
            await source
              .update(command.id, (draft) => {
                draft.eligible = next.eligible
                draft.link = next.link
              })
              .when(`settled`)
          }
          await setMarker(command.id, eligible)
        } else if (command.type === `dup`) {
          if (!(joined || fullJoin) || viaLink || !before) continue
          if (markersOf(before.link ?? before.id).length === 0) continue
          if (ledgerHasRoot(before.link ?? before.id)) noteChange()
          await markers
            .insert(makeMarker(before.link ?? before.id))
            .when(`settled`)
        } else if (command.type === `touch`) {
          if (!before) continue
          const next = { ...before, label: `touched-${step}` }
          rows.set(command.id, next)
          if (testCase.path !== `local-only`) {
            sourceWrite(`update`, next)
          } else {
            await source
              .update(command.id, (draft) => {
                draft.label = next.label
              })
              .when(`settled`)
          }
        } else {
          const next = {
            id: command.id,
            rank: command.rank,
            eligible: command.eligible,
            label: `row`,
            link: linkFor(command.id, command.eligible),
          }
          rows.set(command.id, next)
          if (testCase.path !== `local-only`) {
            sourceWrite(before ? `update` : `insert`, next)
          } else if (before) {
            await source
              .update(command.id, (draft) => {
                draft.rank = productionRow(next).rank
                draft.eligible = next.eligible
                draft.link = next.link
              })
              .when(`settled`)
          } else {
            await source.insert(productionRow(next)).when(`settled`)
          }
          await setMarker(command.id, next.eligible)
        }
        await flushPromises()
        // While a refetching provider lags the rows, the Collection holds an
        // older state, so the window is checked over the provider's ledger
        // until the next refetch.
        compareAt(`ordered-work-oracle.property.test.ts:5444`, () =>
          expect(runaway, `loading reached a fixed point by step ${step}`).toBe(
            false,
          ),
        )
        if (changedInFlight()) caseHeldChanges++
        expectProviderLedger(`after step ${step}`)
        if (provenReportRequestsBefore !== undefined) {
          ignoredProvenReports++
          compareAt(`ordered-work-oracle.property.test.ts:5451`, () =>
            expect(
              (requestsBy.get(firstSubscription) ?? 0) -
                provenReportRequestsBefore!,
              `requests the first query issued for a report its own page proves, at step ${step}`,
            ).toBe(0),
          )
          provenReportRequestsBefore = undefined
          provenSinceOrderingChange = true
        }
        compareAt(`ordered-work-oracle.property.test.ts:5458`, () =>
          expect(
            repairAfterProvenReport,
            `a repair the first query issued after a report its own page proved, by step ${step}`,
          ).toBeUndefined(),
        )
        // Queue identity supplies the target and its actual cancellation/
        // answer lifetime. A peer, retired acquisition, or delayed Promise
        // handler cannot manufacture a publication hold. This controlled
        // history has no target restart/truncate; later source writes while
        // the move stays open join that move's replacement by the same law.
        const targetHeld = heldRequests.filter(
          ({ options, answeredAfterAbort }) =>
            options.subscription === moveTargetSubscription &&
            !options.signal?.aborted &&
            !answeredAfterAbort,
        )
        // Superseding moves can join earlier required work without starting a
        // new acquisition. Keep every public move since the closed snapshot
        // in that same barrier, including a falsely fulfilled joiner.
        const moves = targetHeld.some(
          ({ windowMove }) => windowMove !== undefined,
        )
          ? heldMoves.filter((move) => move.step > closedWindow.step)
          : []
        const heldWindow: HeldEagerWindowObservation = {
          step,
          closed: {
            ...closedWindow,
            window: { ...closedWindow.window },
            ids: [...closedWindow.ids],
          },
          requested: { offset: shown.offset, limit: shown.limit },
          moves: moves.map((move) => ({
            step: move.step,
            result: move.result,
            outcome: move.outcome.kind,
          })),
          targetHeldRequests: targetHeld.length,
          targetHeldAttemptIds: activeHeldAttemptIds(),
          ids: visibleIds(),
          publications: published.map((ids) => [...ids]),
        }
        primitivePrefix?.record(() =>
          observePrefixEvent?.({ kind: `held-window`, fact: heldWindow }),
        )
        const heldVerdict = heldEagerWindowVerdict(heldWindow)
        if (heldVerdict.kind === `violation`)
          rejectAt(
            heldVerdict.checkpoint,
            new Error(heldVerdict.difference, { cause: heldWindow }),
            heldVerdict.law,
          )
        if (inFlight()) {
          expectInFlightWindow(
            visibleIds(),
            previousShown,
            shown,
            `in-flight rows after step ${step}`,
          )
          const inFlightPeer = currentPeer()
          if (inFlightPeer) {
            expectInFlightWindow(
              visibleIds(inFlightPeer),
              previousPeerShown,
              peerCase,
              `in-flight peer rows after step ${step}`,
            )
          }
        }
        previousShown = visibleIds()
        const stepPeer = currentPeer()
        previousPeerShown = stepPeer ? visibleIds(stepPeer) : []
        if (!lagging() && !inFlight()) {
          expectEagerWindow(
            visibleIds(),
            modelRows(),
            shown,
            `rows after step ${step}`,
          )
          if (observeReport)
            reportFact({
              kind: `step-compared`,
              operation: command.type,
              step,
              truth: [...rows.values()].map((row) => ({ ...row })),
              ids: visibleIds(),
              window: { offset: shown.offset, limit: shown.limit },
              status: query.status,
            })
          if (stepPeer) {
            expectEagerWindow(
              visibleIds(stepPeer),
              modelRows(),
              peerCase,
              `peer rows after step ${step}`,
            )
          }
        }
        if (effect && !lagging() && !inFlight()) {
          expectEagerWindow(
            effectIds(),
            modelRows(),
            testCase,
            `Effect rows after step ${step}`,
          )
        }
        // Each commit publishes at most once, and the commit that completes
        // the step publishes the final window. With one commit, every batch
        // shows it. A step that changes the visible rows (their keys or order)
        // publishes at least once; the subscriber holds every visible key, so
        // no change is filtered away. An on-demand repair or refill can publish
        // an intermediate window after each provider round trip (#2131), so a
        // step allows one more publication per provider request it made, and
        // only its last must show the final window.
        if (JSON.stringify(visibleIds()) !== visibleBefore) {
          compareAt(`ordered-work-oracle.property.test.ts:5515`, () =>
            expect(
              published.length,
              `publications by step ${step}`,
            ).toBeGreaterThan(0),
          )
        }
        const requests = providerRequests - requestsBefore
        const onDemand = requests > 0
        compareAt(`ordered-work-oracle.property.test.ts:5522`, () =>
          expect(
            published.length,
            `publications by step ${step}`,
          ).toBeLessThanOrEqual(commits + requests),
        )
        for (const publishedWindow of lagging() || inFlight()
          ? []
          : commits === 1 && !onDemand
            ? published
            : published.slice(-1)) {
          expectEagerWindow(
            publishedWindow,
            modelRows(),
            shown,
            `published window at step ${step}`,
          )
        }
        // A post-limit filter plan reads its full source more than once per
        // change on main too (402 of 201 rows here), so the scan law covers
        // source-filter plans, whose bounded read could add a second pass.
        if (
          testCase.filter === `source` &&
          testCase.path !== `on-demand` &&
          !peer &&
          // A window move is not a row change; a two-term move can scan the
          // source four times, which no law here bounds.
          command.type !== `move`
        ) {
          observeReadyScan?.({
            visited: scanned,
            maximumVisits: Math.max(sizeBefore, rows.size),
            unorderedSnapshots: unorderedSnapshots - unorderedSnapshotsBefore,
            operation: command.type,
            orderTerms: configuredOrderTerms,
            indexedSource: source.indexes.size > 0,
            sourceExit: sourceExit && {
              ...sourceExit,
              wasPublic: publicIdsBefore.includes(sourceExit.key),
              leftSourcePredicate:
                source.base.get(sourceExit.key)?.eligible !== true,
              leftPublicWindow: !visibleIds().includes(sourceExit.key),
              refilledWindow: visibleIds().length === shown.limit,
            },
            dateBoundaryRanges: dateBoundaryRanges.slice(dateBoundariesBefore),
            physicalNullsLast,
            storedDateFillers:
              dateBaseMilliseconds === undefined
                ? 0
                : [...source.base.values()].filter(
                    (row) =>
                      row.label === `filler` &&
                      (row.rank as unknown) instanceof Date,
                  ).length,
          })
          compareAt(`ordered-work-oracle.property.test.ts:5549`, () =>
            expect(scanned, `rows scanned by step ${step}`).toBeLessThanOrEqual(
              Math.max(sizeBefore, rows.size),
            ),
          )
        }
        // A NaN or null boundary cannot be expressed as a cursor
        // (canExpressCursorOrder), so the loader takes the documented
        // full-source fallback; only the rows and scan laws apply then.
        // A refetching provider's loads follow the Collection's older state,
        // so the work law applies only to a forwarding provider.
        const bound =
          refetching || held || peer || command.type === `move`
            ? undefined
            : workBound([...boundaryBefore, ...boundaryRanks(rows, shown)])
        // A bounded step makes at most two loads, each a page and its tie
        // request.
        if (bound !== undefined) {
          compareAt(`ordered-work-oracle.property.test.ts:5565`, () =>
            expect(
              requests,
              `provider requests by step ${step}`,
            ).toBeLessThanOrEqual(4),
          )
        }
        if (bound !== undefined && testCase.path === `on-demand`) {
          compareAt(`ordered-work-oracle.property.test.ts:5571`, () =>
            expect(served, `rows served by step ${step}`).toBeLessThanOrEqual(
              bound,
            ),
          )
        } else if (bound !== undefined) {
          compareAt(`ordered-work-oracle.property.test.ts:5573`, () =>
            expect(read, `rows read by step ${step}`).toBeLessThanOrEqual(
              bound,
            ),
          )
          compareAt(`ordered-work-oracle.property.test.ts:5574`, () =>
            expect(
              delivered,
              `rows delivered by step ${step}`,
            ).toBeLessThanOrEqual(bound),
          )
          // A bounded read walks the index; it never scans the source.
          compareAt(`ordered-work-oracle.property.test.ts:5578`, () =>
            expect(
              scanned,
              `rows scanned by bounded step ${step}`,
            ).toBeLessThanOrEqual(bound),
          )
        }
        if (observeMove && command.type === `move`) {
          observeMove({
            indexed: source.indexes.size > 0,
            sourceMode: source.config.syncMode ?? `eager`,
            orderTerms: configuredOrderTerms,
            initiallyReady: readyBeforeMove,
            requested: { offset: command.offset, limit: command.limit },
            settled: query.utils.getWindow(),
            installedSourceKeys,
            previouslyDeliveredSourceKeys,
            installedFillerKeys,
            installedNullishFillerKeys,
            installedNullishSourceKeys,
            queryNullsLast: configuredNullsLast,
            physicalNullsLast,
            retainedFillerPeer: fillerPeer !== undefined,
            retainedExcludedPeer: excludedPeer !== undefined,
            iteratorKeys: [...iteratorKeys],
            getterKeys: [...getterKeys],
            snapshotKeys: [...snapshotKeys],
            indexRangeResults: indexRangeResults.map((range) => ({
              ...range,
              keys: [...range.keys],
            })),
            equalityBucketReads: equalityBucketReads.map((bucketRead) => ({
              ...bucketRead,
              keys: [...bucketRead.keys],
            })),
            nativeReaderCalls: nativeReaderCalls.map((call) => ({
              ...call,
              returnedKeys: [...call.returnedKeys],
              returnedNonNull: call.returnedKeys.filter(
                (key) =>
                  typeof key === `number` && source.base.get(key)?.rank != null,
              ).length,
            })),
            equalityObserverPreservesExactBucket,
            logicalReaderCalls: logicalReaderCalls.map((call) => ({
              ...call,
              returnedKeys: [...call.returnedKeys],
            })),
            requests: requestJournal.slice(requestJournalBefore),
            ...(dateMove
              ? {
                  dateAccessor: testCase.dateMove!.accessor,
                  physicalDirection: testCase.dateMove!.physicalDirection,
                  resultMode: testCase.dateMove!.result,
                  countEntries: dateMove.snapshot(moveTargetSubscription),
                  preparationWrites: [...datePreparationWrites],
                  providerResults: [...dateMoveResults],
                  physicalOptionsMatched: datePhysicalOptionsMatched,
                  physicalDirectionMatched: datePhysicalDirectionMatched,
                }
              : {}),
          })
        }
        // Admit a closed snapshot only with no unanswered barrier work and a
        // complete independent window judgment. Barrier work is what a window
        // move's chain or an authoritative repair holds: a move's own
        // acquisitions (`windowMove`) or a repair acquisition (`refetch: true`,
        // ARCHITECTURE "Every acquisition in this chain uses
        // `refetch: true`"). An ordinary finite refill is not barrier work:
        // a source change outside the barrier publishes synchronously
        // (ARCHITECTURE "Ordinary source mutations stay synchronous except
        // while ... owns this publication barrier"), and the refill it starts
        // is an "ordinary finite root request" (ARCHITECTURE, finite
        // continuation). A synchronous publication outside the barrier is
        // therefore the next closed snapshot. This is conditional
        // recognition, not a deadline: a nonmatching pending result cannot
        // become the next expected snapshot. Peer-only work or an outstanding
        // caller Promise handler does not invalidate a completed publication.
        const barrierHeld = targetHeld.filter(
          ({ options, windowMove }) =>
            windowMove !== undefined || options.refetch === true,
        )
        if (barrierHeld.length === 0) {
          const actual = visibleIds()
          const reference = modelRows(lagging() ? sent : rows)
          if (eagerWindowMatches(actual, reference, shown)) {
            expectEagerWindow(
              actual,
              reference,
              shown,
              `closed public window at step ${step}`,
            )
            closedWindow = {
              step,
              window: { offset: shown.offset, limit: shown.limit },
              ids: [...actual],
            }
            currentWindowMove = undefined
          }
        }
      }
      compareAt(`ordered-work-oracle.property.test.ts:5584`, () =>
        expect(runaway, `loading reached a fixed point by the end`).toBe(false),
      )
      if (primitivePrefix && observePrefix)
        observePrefix({
          ...primitivePrefix.snapshot(moveTargetSubscription),
          attempts: prefixAttempts.map(attemptFact),
          answers: prefixAnswers.map(answerFact),
          selections: prefixSelections.map((selection) => ({
            ...selection,
            before: { ...selection.before },
          })),
          heldRequests: caseHeldRequests,
          heldChanges: caseHeldChanges,
          settled: query.utils.getWindow(),
          requests: requestJournal.map((request) => ({
            ...request,
            keys: [...request.keys],
          })),
        })
      return {
        heldChanges: caseHeldChanges,
        heldRequests: caseHeldRequests,
        cooperativeCancels,
        lateAnswers,
        ignoredProvenReports,
        unindexedRefetchChecks,
        shortUnindexedRefills,
      }
    },
    () => [
      // Each actual finalizer is independent. A failed cleanup cannot replace
      // the row/Work mismatch or prevent a peer resource from being released.
      () => {
        measuringMove = false
      },
      () => stopReportObservation?.(),
      ...indexObservationCleanup,
      () => dateMove?.restore(),
      () => primitivePrefix?.restore(),
      () => fillerPeer?.unsubscribe(),
      () => excludedPeer?.unsubscribe(),
      () => unsubscribe?.(),
      () => effect?.dispose(),
      () => query.cleanup(),
      () => currentPeer()?.cleanup(),
      () => source.cleanup(),
      () => markers.cleanup(),
    ],
  )
}

async function observeAcquisitionAcrossTaskTurns(
  initialRequests: number,
  currentRequests: () => number,
): Promise<boolean> {
  for (let turn = 0; turn < OPTIMISTIC_ACQUISITION_OBSERVATION_TURNS; turn++) {
    if (currentRequests() > initialRequests) return true
    await flushPromises()
  }
  return currentRequests() > initialRequests
}

// A stalled held event must report its named checkpoint and enter cleanup;
// an outer test timeout would strand the provider and obscure the violated law.
async function awaitOptimisticCheckpoint<T>(
  checkpoint: string,
  pending: Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`optimistic ${checkpoint} stalled`)),
          2000,
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * An optimistic row that leaves an on-demand ordered window is public before
 * its mutation settles. This law does not depend on whether departure comes
 * from a source predicate, a joined or anti-joined predicate, an update, or a
 * delete. It also applies to both live-query Collections and Effects.
 *
 * The independent installed-row model states the public cuts for one
 * six-row base ledger and one pending departure. The legal-history grammar
 * crosses one- and two-row windows, indexed and unindexed loading, all three
 * predicate shapes, both departure operations, both consumers, and
 * acknowledgement or rollback. Two extra histories install replacement extent
 * behind indexed plans, independently of query shape. Production receives each
 * history through a controlled on-demand provider and a real live-query plan.
 *
 * The observation cuts keep distinct responsibilities distinguishable:
 * mutation admission must update rows and callback membership synchronously;
 * missing extent must start one useful acquisition before persistence settles;
 * a provider answer whose real applied receipt is still pending must remain
 * private; and transaction settlement must publish the complete acknowledged
 * window or restore the original rollback window. Later task turns check for
 * immediate repeated work. Collection order and Effect membership are the
 * public observations; exact callback payload coherence remains separately
 * owned.
 */
async function checkOptimisticWindow(
  testCase: OptimisticWindowCase,
): Promise<OptimisticWindowObservation> {
  const { shape, mutation, consumer, outcome, width, indexed, extent } =
    testCase
  const remote = new Map<number, Row>(
    [-1, 0, 1, 2, 3, 4].map((id) => [
      id,
      {
        id,
        rank: testCase.direction === `asc` ? -id : id,
        eligible: id !== 4,
        label: `row`,
        link: id,
      },
    ]),
  )
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const sent = new Map<number, Row>()
  const refillStarted = createDeferred<void>()
  const providerAnswer = createDeferred<void>()
  const answerSubmitted = createDeferred<void>()
  const persistence = createDeferred<void>()
  let holdLaterAcquisition = false
  let settlementPhase = `pending`
  const requestHistory: NonNullable<
    OptimisticWindowObservation[`requestHistory`]
  > = []
  const attempts: Array<{
    submittedRows: Array<number>
    limit: number | undefined
    direction: string | undefined
    bounded: boolean
    appliedReceiptSettled: boolean
    providerSettled: boolean
    provider: Promise<unknown>
  }> = []
  let requests = 0
  const persistAuthoritativeMutation = async () => {
    await persistence.promise
    const previous = remote.get(3)!
    const next = {
      ...previous,
      eligible:
        shape === `source` && (!testCase.rankMove || testCase.rankDeparture)
          ? false
          : previous.eligible,
      link: shape === `source` ? previous.link : -previous.id,
      rank: testCase.rankMove ? 0 : previous.rank,
    }
    if (mutation === `delete`) remote.delete(3)
    else remote.set(3, next)
    sync.begin()
    sync.write({
      type: mutation,
      value: mutation === `delete` ? previous : next,
    })
    // This authoritative echo is queued behind the transaction. Its applied
    // receipt must not be mistaken for optimistic-publication permission.
    sync.commit()
  }
  const source = createCollection<Row, number>({
    id: `optimistic-window-${shape}-${mutation}-${consumer}-${outcome}-${Math.random()}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    onUpdate: persistAuthoritativeMutation,
    onDelete: persistAuthoritativeMutation,
    sync: {
      sync: (controls) => {
        sync = controls
        controls.markReady()
        return {
          loadSubset: (options) => {
            requests++
            if (requests > MAX_OPTIMISTIC_WINDOW_REQUESTS) {
              throw new Error(`optimistic ordered loading did not stop`)
            }
            const attempt = holdLaterAcquisition
              ? {
                  submittedRows: [] as Array<number>,
                  limit: options.limit,
                  direction: options.orderBy?.[0]?.compareOptions.direction,
                  bounded:
                    options.limit !== undefined || options.where !== undefined,
                  appliedReceiptSettled: false,
                  providerSettled: false,
                  provider: Promise.resolve(),
                }
              : undefined
            if (attempt) attempts.push(attempt)
            const requestRecord = holdLaterAcquisition
              ? {
                  identity: JSON.stringify({
                    phase: settlementPhase,
                    where: options.where,
                    orderBy: options.orderBy,
                    cursor: options.cursor,
                    offset: options.offset,
                    limit: options.limit,
                    refetch: options.refetch,
                  }),
                  newRows: 0,
                  phase: settlementPhase,
                  submittedRows: [] as Array<number>,
                  limit: options.limit,
                  direction: options.orderBy?.[0]?.compareOptions.direction,
                  allowsRejectedRoot:
                    !options.where ||
                    evaluateReferenceExpression(options.where, {
                      ...remote.get(2)!,
                      eligible: false,
                    }) === true,
                  selectedRanks: [...remote.values()]
                    .filter(
                      (row) =>
                        (!options.where ||
                          evaluateReferenceExpression(options.where, row) ===
                            true) &&
                        (!options.cursor ||
                          evaluateReferenceExpression(
                            options.cursor.whereFrom,
                            row,
                          ) === true),
                    )
                    .map(({ rank }) => rank),
                }
              : undefined
            if (requestRecord) requestHistory.push(requestRecord)
            const answer = () => {
              try {
                let page = [...remote.values()].filter(
                  (row) =>
                    (!options.where ||
                      evaluateReferenceExpression(options.where, row) ===
                        true) &&
                    (!options.cursor ||
                      evaluateReferenceExpression(
                        options.cursor.whereFrom,
                        row,
                      ) === true),
                )
                if (options.orderBy) {
                  const { compareOptions } = options.orderBy[0]!
                  page.sort((left, right) =>
                    compareOptions.direction === `desc`
                      ? right.rank - left.rank
                      : left.rank - right.rank,
                  )
                  if (!options.cursor) page = page.slice(options.offset ?? 0)
                  if (options.limit !== undefined)
                    page = page.slice(0, options.limit)
                }
                if (requestRecord) {
                  requestRecord.newRows = page.filter(
                    ({ id }) => !sent.has(id),
                  ).length
                  requestRecord.submittedRows.push(...page.map(({ id }) => id))
                }
                controls.begin()
                for (const row of page) {
                  controls.write({
                    type: sent.has(row.id) ? `update` : `insert`,
                    value: { ...row },
                  })
                  sent.set(row.id, { ...row })
                }
                if (attempt)
                  attempt.submittedRows.push(...page.map(({ id }) => id))
                const applied = controls.commit()
                if (attempt) {
                  attempt.appliedReceiptSettled = applied === true
                  if (applied !== true) {
                    void applied.then(
                      () => (attempt.appliedReceiptSettled = true),
                      () => (attempt.appliedReceiptSettled = true),
                    )
                  }
                  answerSubmitted.resolve()
                }
                return applied === true ? true : applied.then(() => undefined)
              } catch (error) {
                if (attempt) answerSubmitted.reject(error)
                throw error
              }
            }
            if (!holdLaterAcquisition) return answer()
            refillStarted.resolve()
            const provider = providerAnswer.promise
              .then(answer)
              .then(() => undefined)
            attempt!.provider = provider
            void provider.then(
              () => (attempt!.providerSettled = true),
              () => (attempt!.providerSettled = true),
            )
            return provider.then(() => undefined)
          },
        }
      },
    },
  })
  if (indexed) {
    source.createIndex((row) => row.rank, {
      indexType: BTreeIndex,
      options: {
        compareOptions: {
          direction: `asc`,
          nulls: `first`,
          stringSort: `locale`,
        },
      },
    })
  }
  const markers = createCollection(
    localOnlyCollectionOptions<Marker, number>({
      id: `optimistic-window-markers-${Math.random()}`,
      getKey: (marker) => marker.id,
      initialData:
        shape === `joined`
          ? [1, 2, 3].map((id) => ({ id, rowId: id }))
          : shape === `anti-joined`
            ? [
                { id: 4, rowId: 4 },
                { id: 3, rowId: -3 },
              ]
            : [],
      onUpdate: async () => {
        await persistence.promise
      },
    }),
  )
  markers.createIndex((marker) => marker.rowId, { indexType: BTreeIndex })
  const buildQuery = (q: InitialQueryBuilder) => {
    const direct = q
      .from({ row: source })
      .where(({ row }) => eq(row.eligible, true))
    const left = q
      .from({ row: source })
      .leftJoin({ marker: markers }, ({ row, marker }) =>
        eq(row.link, marker.rowId),
      )
    const filtered =
      shape === `source`
        ? direct
        : shape === `joined`
          ? left.where(({ marker }) => not(isUndefined(marker.rowId)))
          : left.where(({ marker }) => isUndefined(marker.rowId))
    return filtered
      .orderBy(({ row }) => row.rank, testCase.direction ?? `desc`)
      .limit(width)
  }
  const query =
    consumer === `collection`
      ? createLiveQueryCollection({ query: buildQuery })
      : undefined
  const effectRows = new Map<number, Row>()
  const publications: Array<OptimisticWindowPublication> = []
  const resultRow = (value: unknown): Row => {
    const result = value as Row & { row?: Row }
    return result.row ?? result
  }
  const ids = () => {
    if (query) return query.toArray.map(resultRow).map(({ id }) => id)
    // Effect callbacks expose membership deltas rather than positional
    // changes. Keep their membership deterministic without claiming that the
    // callback API reports an ordered sequence.
    return [...effectRows.values()]
      .sort((left, right) =>
        testCase.direction === `asc`
          ? left.rank - right.rank
          : right.rank - left.rank,
      )
      .map(({ id }) => id)
  }
  const recordPublication = () => {
    publications.push({ rows: ids() })
  }
  const effect =
    consumer === `effect`
      ? createEffect({
          query: buildQuery,
          onBatch: (events) => {
            for (const event of events) {
              const row = resultRow(event.value)
              if (event.type === `exit`) effectRows.delete(row.id)
              else effectRows.set(row.id, row)
            }
            recordPublication()
          },
        })
      : undefined
  let unsubscribe: (() => void) | undefined
  let settled: Promise<void> = Promise.resolve()
  return withHistoryCleanup(
    async () => {
      if (query) await awaitOptimisticCheckpoint(`preload`, query.preload())
      else
        await vi.waitFor(() =>
          expect(ids()).toEqual(referenceOptimisticWindow(testCase, `initial`)),
        )
      const initial = ids()
      expect(initial, `initial rows`).toEqual(
        referenceOptimisticWindow(testCase, `initial`),
      )
      const initialProviderRows = [...sent.keys()]
      expect(
        initialProviderRows,
        `initial provider rows include row 3`,
      ).toContain(3)
      if (shape !== `source`) {
        expect(
          initialProviderRows,
          `initial provider rows include the leading rejected row`,
        ).toContain(4)
      }
      if (extent === `missing` || extent === `non-prefix`) {
        expect(
          initialProviderRows,
          `initial provider rows omit the replacement row`,
        ).not.toContain(width === 1 ? 2 : 1)
      }
      for (const installedId of testCase.installedIds) {
        if (!sent.has(installedId)) {
          const replacement = remote.get(installedId)!
          sync.begin()
          sync.write({ type: `insert`, value: { ...replacement } })
          const applied = sync.commit()
          if (applied !== true) await applied
          sent.set(installedId, { ...replacement })
        }
      }
      const initialRequests = requests
      if (query) {
        const subscription = query.subscribeChanges(
          () => {
            recordPublication()
          },
          { includeInitialState: true },
        )
        unsubscribe = () => subscription.unsubscribe()
        publications.length = 0
      } else publications.length = 0
      holdLaterAcquisition = true

      const transaction =
        testCase.mutationSource === `marker`
          ? markers.update(3, (draft) => {
              draft.rowId = shape === `joined` ? -3 : 3
            })
          : mutation === `delete`
            ? source.delete(3)
            : source.update(3, (draft) => {
                if (testCase.rankMove) draft.rank = 0
                if (
                  shape === `source` &&
                  (!testCase.rankMove || testCase.rankDeparture)
                )
                  draft.eligible = false
                else if (shape !== `source`) draft.link = -draft.id
              })
      let settlementOutcome: `fulfilled` | `rejected` = `fulfilled`
      settled = transaction.when(`settled`).then(
        () => undefined,
        () => {
          settlementOutcome = `rejected`
        },
      )
      const immediate = ids()
      const immediatePublications = publications.map(
        copyOptimisticWindowPublication,
      )
      const acquisitionStarted = await observeAcquisitionAcrossTaskTurns(
        initialRequests,
        () => requests,
      )
      const acquiring = ids()
      let answerQueued = acquiring
      if (acquisitionStarted) {
        await awaitOptimisticCheckpoint(`refill start`, refillStarted.promise)
        if (testCase.answerTiming !== `after-settlement`) {
          providerAnswer.resolve()
          await awaitOptimisticCheckpoint(
            `provider submission`,
            answerSubmitted.promise,
          )
          await flushPromises()
          answerQueued = ids()
        }
      } else providerAnswer.resolve()
      const attemptsAtQueuedAnswer = attempts.map((attempt) => ({
        submittedRows: [...attempt.submittedRows],
        limit: attempt.limit,
        direction: attempt.direction,
        bounded: attempt.bounded,
        appliedReceiptPending: !attempt.appliedReceiptSettled,
        providerPending: !attempt.providerSettled,
      }))
      const preSettlementPublications = publications.map(
        copyOptimisticWindowPublication,
      )

      settlementPhase = outcome
      if (outcome === `acknowledge`) persistence.resolve()
      else persistence.reject(new Error(`rollback`))
      await awaitOptimisticCheckpoint(`settlement`, settled)
      const settledRows = ids()
      const publicationsAtSettlement = publications.map(
        copyOptimisticWindowPublication,
      )
      const publicationCountAtSettlement = publications.length
      if (testCase.answerTiming === `after-settlement` && acquisitionStarted) {
        providerAnswer.resolve()
        await awaitOptimisticCheckpoint(
          `late provider submission`,
          answerSubmitted.promise,
        )
        await awaitOptimisticCheckpoint(
          `late provider completion`,
          Promise.all(attempts.map((attempt) => attempt.provider)),
        )
        await flushPromises()
      }
      const afterAnswer = ids()
      const observedAttempts =
        testCase.answerTiming === `after-settlement`
          ? attempts.map((attempt) => ({
              submittedRows: [...attempt.submittedRows],
              limit: attempt.limit,
              direction: attempt.direction,
              bounded: attempt.bounded,
              appliedReceiptPending: !attempt.appliedReceiptSettled,
              providerPending: !attempt.providerSettled,
            }))
          : attemptsAtQueuedAnswer
      await flushPromises()
      const rowsAfterFirstTurn = ids()
      await flushPromises()
      const rowsAfterSecondTurn = ids()
      await awaitOptimisticCheckpoint(
        `provider completion`,
        Promise.all(attempts.map((attempt) => attempt.provider)),
      )
      const publicationsAfterSettlement = publications
        .slice(publicationCountAtSettlement)
        .map(copyOptimisticWindowPublication)
      let afterRestore: Array<number> | undefined
      let afterRestorePublications:
        Array<OptimisticWindowPublication> | undefined
      if (testCase.mutationSource === `marker` && outcome === `acknowledge`) {
        const beforeRestore = publications.length
        const restoration = markers.update(3, (draft) => {
          draft.rowId = shape === `joined` ? 3 : -3
        })
        afterRestore = ids()
        afterRestorePublications = publications
          .slice(beforeRestore)
          .map(copyOptimisticWindowPublication)
        await awaitOptimisticCheckpoint(
          `marker restoration`,
          restoration.when(`settled`),
        )
      }

      return {
        initial,
        immediate,
        acquiring,
        answerQueued,
        settled: settledRows,
        afterAnswer,
        afterRestore,
        afterRestorePublications,
        rowsAfterFirstTurn,
        rowsAfterSecondTurn,
        immediatePublications,
        preSettlementPublications,
        publicationsAtSettlement,
        publicationsAfterSettlement,
        attempts: observedAttempts,
        acquisitionStartedBeforeSettlement: acquisitionStarted,
        requestHistory: requestHistory.map((entry) => ({ ...entry })),
        settlementOutcome,
      }
    },
    () => [
      () => unsubscribe?.(),
      () => persistence.resolve(),
      () => providerAnswer.resolve(),
      () => awaitOptimisticCheckpoint(`settlement cleanup`, settled),
      () => effect?.dispose(),
      () => query?.cleanup(),
      () => source.cleanup(),
      () => markers.cleanup(),
      () =>
        expect(requests, `bounded refill requests`).toBeLessThanOrEqual(
          MAX_OPTIMISTIC_WINDOW_REQUESTS,
        ),
    ],
  )
}

describe(`eager indexed ordered windows`, () => {
  const { multiplier } = readOracleRunConfig()
  const runs = 40 * multiplier

  // Named eager regressions, each replayed through the same checkEagerWindow
  // driver and its row, work, and scan comparisons. The eager campaign
  // arbitraries end in maps without unmappers, so they cannot take these
  // histories back; they run as one enumerated source.
  type EagerNamedHistory = { name: string; testCase: EagerCase }
  const eagerNamedHistories: Array<EagerNamedHistory> = [
    {
      name: `places null ranks first in an indexed descending window`,
      testCase: {
        path: `sync`,
        filter: `source`,
        indexed: true,
        direction: `desc`,
        terms: 1,
        limit: 1,
        offset: 0,
        initial: [{ id: 0, rank: null as unknown as number, eligible: true }],
        history: [{ type: `upsert`, id: 1, rank: 2, eligible: true }],
      },
    },
    {
      name: `refills after a visible delete without resending the source`,
      testCase: {
        path: `local-only`,
        filter: `source`,
        indexed: true,
        direction: `desc`,
        terms: 1,
        limit: 2,
        offset: 0,
        initial: [
          { id: 0, rank: 3, eligible: true },
          { id: 1, rank: 2, eligible: true },
          { id: 2, rank: 1, eligible: true },
        ],
        history: [
          { type: `upsert`, id: 5, rank: 3, eligible: true },
          { type: `delete`, id: 5 },
          { type: `delete`, id: 0 },
          { type: `upsert`, id: 1, rank: 0, eligible: true },
        ],
      },
    },
    // The bounded prefix ends inside a NaN tie group, which cannot be a
    // cursor, so the repair falls back to a full-source read.
    ...([`sync`, `local-only`] as const).map((path): EagerNamedHistory => ({
      name: `publishes one complete window when a repair reaches a NaN tie group (${path})`,
      testCase: {
        path,
        filter: `source`,
        indexed: true,
        direction: `desc`,
        terms: 1,
        limit: 2,
        offset: 0,
        initial: [1, 2, 3, 4, 5].map((id) => ({
          id,
          rank: Number.NaN,
          eligible: true,
        })),
        history: [
          { type: `delete`, id: 1 },
          { type: `delete`, id: 3 },
          { type: `upsert`, id: 6, rank: Number.NaN, eligible: true },
        ],
      },
    })),
    // Every row the window held changes while the refetching provider lags.
    // The final refetch empties the window, and the loader refills it one
    // page at a time, publishing [], then one row, then the final two (#2131).
    {
      name: `refills a joined window over several pages after a refetch empties it`,
      testCase: {
        path: `on-demand`,
        provider: `refetch`,
        filter: `joined`,
        via: `link`,
        indexed: true,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 2,
        offset: 1,
        initial: [
          { id: 0, rank: 1, eligible: true },
          { id: 1, rank: 2, eligible: true },
          { id: 2, rank: 0, eligible: true },
          { id: 3, rank: 3, eligible: true },
        ],
        history: [
          { type: `upsert`, id: 10, rank: 0, eligible: true },
          { type: `flip`, id: 1 },
          { type: `flip`, id: 3 },
          { type: `delete`, id: 0 },
          { type: `flip`, id: 2 },
        ],
      },
    },
    // The loader pages the top two rows, then one more after a cursor. Rows
    // 10 and 11 arrive while the provider lags; the refetched first page now
    // ends at row 11, so row 10 sorts between the pages. A provider that
    // keeps served ranges whole sends it; one that re-runs each page alone
    // (query-db-collection today) never does, and the window shows [4, 1].
    {
      name: `shows a row that moved between two served pages after a refetch`,
      testCase: {
        path: `on-demand`,
        provider: `refetch`,
        filter: `joined`,
        via: `marker`,
        indexed: true,
        direction: `desc`,
        nulls: `first`,
        terms: 1,
        limit: 2,
        offset: 0,
        initial: [
          { id: 0, rank: Number.NaN, eligible: true },
          { id: 1, rank: 0, eligible: true },
          { id: 2, rank: 4, eligible: true },
          { id: 3, rank: 1, eligible: true },
        ],
        history: [
          { type: `upsert`, id: 10, rank: 5, eligible: true },
          { type: `flip`, id: 0 },
          { type: `upsert`, id: 11, rank: 6, eligible: false },
          { type: `refetch` },
        ],
      },
    },
    // The same trace with a provider that refetches each page alone and then
    // reports the shift. Row 10 is in no answer after the refetch; the
    // report makes the loader re-establish the window with a bounded repair.
    {
      name: `shows a row that moved between two served pages after a signalling refetch`,
      testCase: {
        path: `on-demand`,
        provider: `refetch-signal`,
        filter: `joined`,
        via: `marker`,
        indexed: true,
        direction: `desc`,
        nulls: `first`,
        terms: 1,
        limit: 2,
        offset: 0,
        initial: [
          { id: 0, rank: Number.NaN, eligible: true },
          { id: 1, rank: 0, eligible: true },
          { id: 2, rank: 4, eligible: true },
          { id: 3, rank: 1, eligible: true },
        ],
        history: [
          { type: `upsert`, id: 10, rank: 5, eligible: true },
          { type: `flip`, id: 0 },
          { type: `upsert`, id: 11, rank: 6, eligible: false },
          { type: `refetch` },
        ],
      },
    },
    // An unindexed joined window whose only domain row is ineligible. After a
    // signalling refetch the repair's bounded prefix holds just that row, so
    // the window is short. The refill grows the prefix instead of reading the
    // full source, which the refetch law forbids.
    {
      name: `grows the prefix of a short unindexed window after a signalling refetch`,
      testCase: {
        path: `on-demand`,
        provider: `refetch-signal`,
        latency: `immediate`,
        cancellation: `cooperative`,
        peer: false,
        filter: `joined`,
        via: `marker`,
        indexed: false,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 1,
        offset: 0,
        initial: [],
        history: [
          { type: `upsert`, id: 0, rank: 0, eligible: false },
          { type: `dup`, id: 0 },
          { type: `refetch` },
        ],
      },
    },
    // The trace from #2221. A descending, nulls-first, unindexed window behind
    // an anti-joined marker has a NaN rank, so its boundary has no cursor.
    // After a signalling refetch the loader read the full source twice: the
    // short prefix took the full-source fallback. The prefix now grows, so the
    // refetch law, which allows no full-source read here, holds.
    {
      name: `reads no full source after a signalling refetch past a NaN boundary`,
      testCase: {
        path: `on-demand`,
        provider: `refetch-signal`,
        latency: `immediate`,
        cancellation: `cooperative`,
        peer: false,
        filter: `anti-joined`,
        via: `marker`,
        indexed: false,
        direction: `desc`,
        nulls: `first`,
        terms: 1,
        limit: 2,
        offset: 0,
        initial: [
          { id: 0, rank: 0, eligible: true },
          { id: 2, rank: Number.NaN, eligible: true },
          { id: 1, rank: 0, eligible: false },
        ],
        history: [
          { type: `delete-visible` },
          { type: `move`, offset: 0, limit: 1 },
        ],
      },
    },
    // Trace 1 from a comment on #2221: an ascending unindexed window behind an
    // anti-joined marker whose only row is ineligible. Before prefix growth the
    // short prefix took the full-source fallback, twice, after a signalling
    // refetch; the refetch law allows none.
    {
      name: `reads no full source after a signalling refetch of a short anti-joined window`,
      testCase: {
        path: `on-demand`,
        provider: `refetch-signal`,
        latency: `immediate`,
        cancellation: `cooperative`,
        peer: false,
        filter: `anti-joined`,
        via: `marker`,
        indexed: false,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 1,
        offset: 0,
        initial: [],
        history: [
          { type: `upsert`, id: 0, rank: 0, eligible: false },
          { type: `refetch` },
        ],
      },
    },
    // Found by the unindexed-refetch random campaign. A refetch report moves
    // the page's end onto a null rank, which no cursor can express. Reading
    // that end's tie would take the boundary's full-source fallback, so the
    // loader repairs with its bounded prefix instead; a loader that read the
    // tie broke the refetch law.
    {
      name: `repairs instead of reading an unexpressible end's tie after a signalling refetch`,
      testCase: {
        path: `on-demand`,
        provider: `refetch-signal`,
        latency: `immediate`,
        cancellation: `cooperative`,
        peer: false,
        filter: `joined`,
        via: `marker`,
        indexed: false,
        direction: `desc`,
        nulls: `first`,
        terms: 1,
        limit: 2,
        offset: 1,
        initial: [
          { id: 0, rank: null as unknown as number, eligible: true },
          { id: 2, rank: Number.NaN, eligible: true },
          { id: 1, rank: 0, eligible: true },
          { id: 3, rank: 0, eligible: true },
        ],
        history: [
          {
            type: `upsert`,
            id: 10,
            rank: null as unknown as number,
            eligible: false,
          },
          { type: `dup`, id: 0 },
        ],
      },
    },
    // A peer's tie answer changes, so the provider reports, but the first
    // query's page and tie answers stay the same and the peer installed the
    // row after its page. That page proves the window, so the report must
    // start no request for the first query and leave it owing no repair: the
    // window move that follows continues from its boundary instead.
    {
      name: `starts no request for a window its own first page still proves after a report`,
      testCase: {
        path: `on-demand`,
        provider: `refetch-signal`,
        latency: `immediate`,
        cancellation: `cooperative`,
        peer: true,
        filter: `source`,
        via: `marker`,
        indexed: true,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 1,
        offset: 0,
        initial: [
          { id: 0, rank: 1, eligible: true },
          { id: 1, rank: 2, eligible: true },
          { id: 2, rank: 3, eligible: true },
        ],
        history: [
          { type: `upsert`, id: 10, rank: 2, eligible: true },
          { type: `refetch` },
          { type: `move`, offset: 0, limit: 3 },
        ],
      },
    },
    // A signalling refetch moves the first page's end earlier, to a rank that
    // a row the provider never sent ties with. The window is still inside the
    // page, but the rank-2 row past it is local only because the old tie
    // request read it, so it proves nothing about the rows that now tie with
    // the end. The loader must read the new end's tie; ignoring the report
    // made a later window move read the local rows and skip row 11.
    {
      name: `repairs a signalling refetch before a window move reads past its page`,
      testCase: {
        path: `on-demand`,
        provider: `refetch-signal`,
        latency: `immediate`,
        cancellation: `cooperative`,
        peer: false,
        filter: `joined`,
        via: `marker`,
        indexed: true,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 2,
        offset: 0,
        initial: [
          { id: 0, rank: null as unknown as number, eligible: true },
          { id: 1, rank: 2, eligible: true },
          { id: 2, rank: 3, eligible: true },
          { id: 3, rank: Number.NaN, eligible: true },
        ],
        history: [
          { type: `upsert`, id: 10, rank: 0, eligible: true },
          { type: `flip`, id: 2 },
          { type: `upsert`, id: 11, rank: 0, eligible: true },
          { type: `refetch` },
          { type: `move`, offset: 0, limit: 3 },
          { type: `delete`, id: 0 },
        ],
      },
    },
    // A page with no later page whose end moves earlier. Two rank-0 rows
    // arrive while the provider lags; the refetched page ends at rank 0, but
    // the tie request still holds the rank-1 row, so the loader sees no
    // delete. The report repairs the window.
    {
      name: `repairs a signalling refetch whose page now ends before its tie`,
      testCase: {
        path: `on-demand`,
        provider: `refetch-signal`,
        filter: `anti-joined`,
        via: `marker`,
        indexed: true,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 3,
        offset: 0,
        initial: [
          { id: 0, rank: 0, eligible: true },
          { id: 1, rank: 0, eligible: true },
          { id: 2, rank: 1, eligible: true },
          { id: 5, rank: 13, eligible: false },
        ],
        history: [
          { type: `upsert`, id: 10, rank: 0, eligible: false },
          { type: `upsert`, id: 11, rank: 0, eligible: true },
          { type: `refetch` },
        ],
      },
    },
    // A second live-query Collection over a refetched on-demand source kept a
    // short joined window (#2155): after the refetch the peer showed ranks
    // [0, 0] where the model shows [0, 0, 100]. The loader fix that resumes a
    // staged continuation after a synchronous answer the graph already
    // processed closed this trace.
    {
      name: `shows a peer's full joined window after a refetch removes a tied row`,
      testCase: {
        path: `on-demand`,
        provider: `refetch`,
        latency: `immediate`,
        peer: true,
        filter: `joined`,
        via: `link`,
        indexed: true,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 2,
        offset: 0,
        initial: [
          { id: 9, rank: 0, eligible: true },
          { id: 0, rank: 0, eligible: true },
          { id: 1, rank: 0, eligible: true },
          { id: 2, rank: 1, eligible: false },
        ],
        history: [
          { type: `upsert`, id: 10, rank: 1, eligible: false },
          { type: `flip`, id: 0 },
        ],
      },
    },
    // The delete leaves fewer result rows than the offset, so the window
    // only loses its row. A subscriber that did not start with that key
    // receives no removal; this one starts with every visible key and must
    // receive the change.
    {
      name: `publishes a full-join window that only loses a row`,
      testCase: {
        path: `sync`,
        filter: `full-joined`,
        via: `marker`,
        indexed: true,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 1,
        offset: 1,
        initial: [
          { id: 0, rank: 0, eligible: false },
          { id: 1, rank: Number.NaN, eligible: false },
        ],
        history: [
          { type: `delete`, id: 0 },
          { type: `flip`, id: 0 },
        ],
        fillers: 0,
        orphans: [],
      },
    },
    // The plan pages without an index; the anti-join drops row 0 after the
    // provider's limit. Before the compiler counted the rows this window
    // needs, the window stayed empty after the delete instead of reading the
    // full source.
    {
      name: `refills an unindexed on-demand anti-join window after a visible delete`,
      testCase: {
        path: `on-demand`,
        filter: `anti-joined`,
        via: `marker`,
        indexed: false,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 1,
        offset: 0,
        initial: [],
        history: [
          { type: `upsert`, id: 0, rank: 0, eligible: false },
          { type: `delete-visible` },
          { type: `dup`, id: 0 },
        ],
      },
    },
    // Nulls last. Row 2 and the marker of row 3 tie on rank in the null
    // group. A full join reads its full source, so row 3's marker is
    // matched. A loader that paged this plan and ended its prefix inside
    // the null group would leave row 3 unloaded and could show its marker
    // as a rootless row; restoring the old join rule fails this case.
    ...(
      [
        [`sync`, 1],
        [`local-only`, 1],
        [`sync`, 2],
        [`local-only`, 2],
      ] as const
    ).map(([path, terms]): EagerNamedHistory => ({
      name: `shows no rootless full-join row for a null-ranked root past the prefix (${path}, ${terms} terms)`,
      testCase: {
        path,
        filter: `full-joined`,
        via: `marker`,
        indexed: true,
        direction: `asc`,
        nulls: `last`,
        fillers: 0,
        terms,
        limit: 2,
        offset: 0,
        initial: [
          { id: 1, rank: 1, eligible: false },
          { id: 2, rank: null as unknown as number, eligible: false },
          { id: 3, rank: null as unknown as number, eligible: true },
        ],
        history: [{ type: `touch`, id: 1 }],
      },
    })),
    // Every domain row has a marker, and nulls sort first. A bounded root
    // prefix of one row would leave the other markers unmatched in the
    // graph, and their null-ranked rootless rows would take the window
    // from the first root row.
    ...([`sync`, `local-only`] as const).map((path): EagerNamedHistory => ({
      name: `shows no rootless full-join row whose root row is past the prefix (${path})`,
      testCase: {
        path,
        filter: `full-joined`,
        via: `marker`,
        indexed: true,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 1,
        offset: 0,
        initial: [0, 1, 2, 3, 4, 5].map((id) => ({
          id,
          rank: id,
          eligible: true,
        })),
        history: [{ type: `delete-visible` }],
      },
    })),
    // The bounded prefix holds rows 3 and 1; row 0 then enters the query's
    // input past it. Row 3 loses its marker without a root delete, so row 0
    // must not stand in for row 4, which the prefix never sent.
    // Shrunk from seed -1253945411.
    ...([`sync`, `local-only`] as const).map((path): EagerNamedHistory => ({
      name: `refills a joined-filter window when a row leaves only through the join (${path})`,
      testCase: {
        path,
        filter: `joined`,
        indexed: true,
        direction: `asc`,
        terms: 1,
        limit: 1,
        offset: 1,
        initial: [
          { id: 1, rank: 0, eligible: true },
          { id: 3, rank: null as unknown as number, eligible: true },
          { id: 4, rank: 1, eligible: true },
        ],
        history: [
          { type: `upsert`, id: 0, rank: 2, eligible: true },
          {
            type: `upsert`,
            id: 3,
            rank: null as unknown as number,
            eligible: false,
          },
        ],
      },
    })),
    // A label update brings eligible row 10 into the query's input. After
    // row 2 leaves, a prefix of one root row (row 1) fails the joined
    // filter, and row 10 must not stand in for row 4.
    ...([`sync`, `local-only`] as const).map((path): EagerNamedHistory => ({
      name: `refills a joined-filter window past a retained distant row (${path})`,
      testCase: {
        path,
        filter: `joined`,
        indexed: true,
        direction: `asc`,
        terms: 1,
        limit: 1,
        offset: 0,
        initial: Array.from({ length: 10 }, (_, index) => ({
          id: index + 1,
          rank: index + 1,
          eligible: (index + 1) % 2 === 0,
        })),
        history: [
          { type: `touch`, id: 10 },
          { type: `delete`, id: 2 },
        ],
      },
    })),
    ...[false, true].map((indexed): EagerNamedHistory => ({
      name: `revalidates an empty joined prefix after an ineligible insert (indexed: ${indexed})`,
      testCase: {
        path: `on-demand`,
        provider: `refetch-signal`,
        latency: `immediate`,
        cancellation: `cooperative`,
        peer: false,
        filter: `joined`,
        via: `marker`,
        indexed,
        direction: `asc`,
        nulls: `first`,
        terms: 1,
        limit: 1,
        offset: 0,
        initial: [],
        history: [
          { type: `upsert`, id: 0, rank: 0, eligible: false },
          { type: `flip`, id: 1 },
        ],
      },
    })),
    // A local null-ranked row can appear to fill the window while the settled
    // provider prefix ends before a better row. Held answers must not let that
    // local row stand in for source coverage after earlier visible deletes.
    {
      name: `keeps a joined window within its settled source prefix after held answers`,
      testCase: {
        path: `on-demand`,
        provider: `forward`,
        latency: `held`,
        cancellation: `cooperative`,
        peer: false,
        filter: `joined`,
        via: `marker`,
        indexed: false,
        direction: `desc`,
        nulls: `last`,
        terms: 1,
        limit: 2,
        offset: 0,
        initial: [
          { id: 0, rank: 0, eligible: false },
          { id: 1, rank: 0, eligible: true },
          { id: 2, rank: Number.NaN, eligible: true },
        ],
        history: [
          { type: `delete-visible` },
          { type: `delete-visible` },
          { type: `delete-visible` },
          {
            type: `upsert`,
            id: 40,
            rank: null as unknown as number,
            eligible: true,
          },
          { type: `delete-visible` },
          { type: `delete`, id: 1 },
        ],
      },
    },
  ]
  oracleProperty({
    id: `ordered-work.work-eager-fixed`,
    law: {
      statement: `keeps rows and per-change work bounded for each named eager history`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Named regressions outside the generated eager arbitraries, through the same driver and comparisons as the eager campaigns.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: eagerNamedHistories,
    label: ({ name }) => name,
    ...orderedWorkJudgment(({ testCase }: EagerNamedHistory) =>
      checkEagerWindow(testCase),
    ),
    check: (_plan, _observations, verdict) => verdict,
  })

  const baseOptimisticWindowCases = (
    [`source`, `joined`, `anti-joined`] as const
  ).flatMap((shape) =>
    ([`update`, `delete`] as const).flatMap((mutation) =>
      ([`collection`, `effect`] as const).flatMap((consumer) =>
        ([`acknowledge`, `rollback`] as const).flatMap((outcome) =>
          ([1, 2] as const).flatMap((width) =>
            [true, false].map((indexed): OptimisticWindowCase => {
              const extent: OptimisticWindowExtent = indexed
                ? `missing`
                : `installed`
              return {
                shape,
                mutation,
                consumer,
                outcome,
                width,
                indexed,
                extent,
                installedIds: indexed
                  ? shape === `source`
                    ? width === 1
                      ? [3]
                      : [3, 2]
                    : width === 1
                      ? [4, 3]
                      : [4, 3, 2]
                  : [1, 2, 3, 4],
                // An unindexed plan proves rows only up to its bounded
                // prefix, so behind a joined filter it may grow the prefix
                // even when the replacement row is installed (ARCHITECTURE.md,
                // "an underfilled unindexed prefix grows"). A source filter
                // leaves no rows out of the prefix, so it needs no request.
                acquisition:
                  extent === `missing`
                    ? `required`
                    : shape === `source`
                      ? `forbidden`
                      : `allowed`,
              }
            }),
          ),
        ),
      ),
    ),
  )
  const optimisticWindowCases: Array<OptimisticWindowCase> = [
    ...baseOptimisticWindowCases,
    ...([`joined`, `anti-joined`] as const).flatMap((shape) =>
      ([`acknowledge`, `rollback`] as const).flatMap((outcome) =>
        ([`collection`, `effect`] as const).map((consumer) => ({
          shape,
          mutation: `update` as const,
          mutationSource: `marker` as const,
          consumer,
          outcome,
          width: 2 as const,
          indexed: true,
          extent: `missing` as const,
          installedIds: [4, 3, 2],
          acquisition: `required` as const,
          answerTiming: `after-settlement` as const,
        })),
      ),
    ),
    ...([`source`, `joined`] as const).flatMap((shape) =>
      ([`acknowledge`, `rollback`] as const).flatMap((outcome) =>
        ([`collection`, `effect`] as const).map((consumer) => ({
          shape,
          mutation: `delete` as const,
          consumer,
          outcome,
          width: 2 as const,
          indexed: true,
          extent: `missing` as const,
          installedIds: shape === `source` ? [3, 2] : [4, 3, 2],
          acquisition: `required` as const,
          answerTiming: `after-settlement` as const,
        })),
      ),
    ),
    // An unindexed one-row window behind a joined filter installs only the
    // prefix it grew to: the rejected leading row 4 and the window row 3.
    // The departure of row 3 leaves the replacement row 2 missing, so the
    // refill must grow the prefix before persistence settles.
    ...([`joined`, `anti-joined`] as const).flatMap((shape) =>
      ([`update`, `delete`] as const).flatMap((mutation) =>
        ([`acknowledge`, `rollback`] as const).flatMap((outcome) =>
          ([`collection`, `effect`] as const).map((consumer) => ({
            shape,
            mutation,
            consumer,
            outcome,
            width: 1 as const,
            indexed: false,
            extent: `missing` as const,
            installedIds: [4, 3],
            acquisition: `required` as const,
          })),
        ),
      ),
    ),
    {
      shape: `source`,
      mutation: `update`,
      consumer: `collection`,
      outcome: `acknowledge`,
      width: 2,
      indexed: true,
      extent: `installed`,
      installedIds: [3, 2, 1],
      acquisition: `allowed`,
    },
    {
      shape: `joined`,
      mutation: `delete`,
      consumer: `collection`,
      outcome: `acknowledge`,
      width: 2,
      indexed: true,
      extent: `installed`,
      installedIds: [4, 3, 2, 1],
      acquisition: `allowed`,
    },
    {
      shape: `source`,
      mutation: `delete`,
      consumer: `collection`,
      outcome: `acknowledge`,
      width: 1,
      indexed: true,
      extent: `non-prefix`,
      installedIds: [3, 1],
      acquisition: `required`,
    },
  ]

  // Every optimistic-window history replays through the same production
  // driver and the independent public-window check.
  type OptimisticNamedHistory = {
    name: string
    testCase: OptimisticWindowCase
  }
  const optimisticNamedHistories: Array<OptimisticNamedHistory> = [
    ...optimisticWindowCases.map((testCase) => ({
      name: `characterizes a width-${testCase.width} ${testCase.indexed} indexed optimistic ${testCase.shape} ${testCase.mutation} from ${testCase.mutationSource} with ${testCase.extent} replacement extent for a ${testCase.consumer} before ${testCase.outcome} (${testCase.answerTiming})`,
      testCase,
    })),
    // Moving the leading row below a missing source row does not shrink the
    // installed window. A local row-count check alone cannot discover that
    // the remote ordered prefix now contains row 1.
    {
      name: `refills an optimistic rank move that leaves a full installed window`,
      testCase: {
        shape: `source`,
        mutation: `update`,
        consumer: `collection`,
        outcome: `acknowledge`,
        width: 2,
        indexed: true,
        extent: `missing`,
        installedIds: [3, 2],
        acquisition: `required`,
        rankMove: true,
      },
    },
    // This is a membership departure, so the short-window law applies even
    // though its source row also changes order. Rollback must remove both
    // overlay effects at the same public cut.
    {
      name: `restores an optimistic membership departure with a rank change on rollback`,
      testCase: {
        shape: `source`,
        mutation: `update`,
        consumer: `collection`,
        outcome: `rollback`,
        width: 2,
        indexed: true,
        extent: `missing`,
        installedIds: [3, 2],
        acquisition: `required`,
        rankMove: true,
        rankDeparture: true,
      },
    },
    // Negated ranks make row 3 the ascending head and row 2 its provider
    // successor. The leading rejected row 4 remains ahead of both.
    ...([`joined`, `anti-joined`] as const)
      .flatMap((shape) =>
        ([`acknowledge`, `rollback`] as const).map((outcome) => ({
          shape,
          outcome,
        })),
      )
      .map(({ shape, outcome }): OptimisticNamedHistory => ({
        name: `publishes an ascending ${shape} limit-one optimistic delete before ${outcome}`,
        testCase: {
          shape,
          mutation: `delete`,
          consumer: `collection`,
          outcome,
          width: 1,
          indexed: true,
          extent: `missing`,
          installedIds: [4, 3],
          acquisition: `required`,
          direction: `asc`,
        },
      })),
  ]
  async function judgeOptimisticWindow({
    testCase,
  }: OptimisticNamedHistory): Promise<void> {
    const observation = await checkOptimisticWindow(testCase)
    const actual = optimisticWindowViolations(observation, testCase)
    // Each legal history must refine the independent public-window model.
    expect(actual).toEqual([])
  }
  oracleProperty({
    id: `ordered-work.work-optimistic-window`,
    law: {
      statement: `An optimistic departure from an on-demand ordered window is public before settlement, starts one useful bounded acquisition when extent is missing, keeps a pending answer private, and settles to the acknowledged or restored window.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The finite optimistic-window grammar and named histories over one six-row ledger; callback payload coherence is owned elsewhere.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: optimisticNamedHistories,
    label: ({ name }) => name,
    ...orderedWorkJudgment(judgeOptimisticWindow),
    check: (_plan, _observations, verdict) => verdict,
    calibrations: [
      {
        name: `rejects a source refill that omits eligibility or adds broad work`,
        law: `calibration: source refill eligibility and broad work`,
        // The old calibration ran this exact case; any other history runs
        // the clean judgment alone. Its matchers stay as they were: only when
        // they all hold has the check rejected the corrupted observation.
        driver: (
          plan: { history: OptimisticNamedHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          observeComparison(plan, observe, async () => {
            const { testCase } = plan.history
            const observation = await checkOptimisticWindow(testCase)
            expect(optimisticWindowViolations(observation, testCase)).toEqual(
              [],
            )
            if (
              !isDeepStrictEqual(testCase, {
                shape: `source`,
                mutation: `delete`,
                consumer: `collection`,
                outcome: `acknowledge`,
                width: 2,
                indexed: true,
                extent: `missing`,
                installedIds: [3, 2],
                acquisition: `required`,
              })
            )
              return
            const refill = observation.requestHistory!.find(
              ({ phase, submittedRows }) =>
                phase === `pending` && submittedRows?.includes(1),
            )!

            // A finite, ordered request that drops the source predicate still returns
            // the needed row, but a rejected peer at the same rank exposes the omission.
            const missingPredicate: OptimisticWindowObservation = {
              ...observation,
              requestHistory: observation.requestHistory!.map((request) =>
                request === refill
                  ? { ...request, allowsRejectedRoot: true }
                  : request,
              ),
            }
            expect(
              optimisticWindowViolations(missingPredicate, testCase),
            ).toContain(`source refill omitted the source predicate`)

            // Useful progress from the first page cannot license a later, unrelated
            // full-source fetch while the optimistic transaction remains pending.
            const extraBroadRequest: OptimisticWindowObservation = {
              ...observation,
              requestHistory: [
                ...observation.requestHistory!,
                {
                  identity: `distinct full-source request`,
                  phase: `pending`,
                  newRows: 0,
                  submittedRows: [4, 3, 2, 1, 0, -1],
                  selectedRanks: [4, 3, 2, 1, 0, -1],
                  allowsRejectedRoot: true,
                },
              ],
            }
            expect(
              optimisticWindowViolations(extraBroadRequest, testCase),
            ).toContain(`optimistic acquisition used a broad provider request`)
            rejectAt(
              `calibration: source refill eligibility and broad work`,
              new Error(
                `the optimistic window check reported the corrupted observation`,
              ),
            )
          }),
      },
      {
        name: `rejects acquisition deferred until after optimistic settlement`,
        law: `calibration: acquisition deferred until settlement`,
        // The old calibration ran this exact case; any other history runs
        // the clean judgment alone. Its matchers stay as they were: only when
        // they all hold has the check rejected the corrupted observation.
        driver: (
          plan: { history: OptimisticNamedHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          observeComparison(plan, observe, async () => {
            const { testCase } = plan.history
            const observation = await checkOptimisticWindow(testCase)
            expect(optimisticWindowViolations(observation, testCase)).toEqual(
              [],
            )
            if (
              !isDeepStrictEqual(testCase, {
                shape: `source`,
                mutation: `delete`,
                consumer: `collection`,
                outcome: `acknowledge`,
                width: 2,
                indexed: true,
                extent: `missing`,
                installedIds: [3, 2],
                acquisition: `required`,
              })
            )
              return
            expect(
              optimisticWindowViolations(
                { ...observation, acquisitionStartedBeforeSettlement: false },
                testCase,
              ),
            ).toContain(`refill acquisition did not start before settlement`)
            rejectAt(
              `calibration: acquisition deferred until settlement`,
              new Error(
                `the optimistic window check reported the corrupted observation`,
              ),
            )
          }),
      },
    ],
  })

  /**
   * These complete-local-extent histories isolate the immediate publication
   * law from provider timing. The reference filters one deleted key from a
   * plain row list, orders it, then takes the requested slice. A tie deletes
   * whichever equal-ranked key the initial window selected; the remaining
   * peer is then the only valid top row, independent of tie-breaking policy.
   */
  const installedDepartureHistories = [
    {
      name: `ascending head`,
      ranks: [1, 2, 3],
      direction: `asc` as const,
      offset: 0,
      limit: 1,
    },
    {
      name: `descending offset`,
      ranks: [1, 2, 3, 4],
      direction: `desc` as const,
      offset: 1,
      limit: 1,
    },
    {
      name: `tied head`,
      ranks: [2, 3, 3],
      direction: `desc` as const,
      offset: 0,
      limit: 1,
    },
    {
      name: `exhausted window`,
      ranks: [1, 2, 3],
      direction: `desc` as const,
      offset: 0,
      limit: 4,
    },
  ].flatMap((window) =>
    ([`acknowledge`, `rollback`] as const).map((outcome) => ({
      ...window,
      outcome,
    })),
  )
  async function runInstalledDeparture({
    ranks,
    direction,
    offset,
    limit,
    outcome,
  }: (typeof installedDepartureHistories)[number]): Promise<void> {
    const persistence = createDeferred<void>()
    const rows = ranks.map((rank, index) => ({ id: index + 1, rank }))
    const source = createCollection(
      localOnlyCollectionOptions({
        id: `optimistic-installed-${Math.random()}`,
        getKey: (row) => row.id,
        initialData: rows,
        onDelete: async () => {
          await persistence.promise
        },
      }),
    )
    source.createIndex((row) => row.rank, { indexType: BTreeIndex })
    const query = createLiveQueryCollection({
      query: (q) =>
        q
          .from({ row: source })
          .orderBy(({ row }) => row.rank, direction)
          .offset(offset)
          .limit(limit),
    })
    const ids = () => query.toArray.map(({ id }) => id)
    const order = (removed?: number) =>
      expectedInstalledWindow(rows, { direction, offset, limit }, removed)
    let unsubscribe: (() => void) | undefined
    try {
      await query.preload()
      const initial = ids()
      if (ranks[1] !== ranks[2])
        compareAt(`initial installed window`, () =>
          expect(initial).toEqual(order()),
        )
      const departed = initial[0]!
      const publications: Array<Array<number>> = []
      const subscription = query.subscribeChanges(
        () => publications.push(ids()),
        { includeInitialState: true },
      )
      unsubscribe = () => subscription.unsubscribe()
      publications.length = 0

      const transaction = source.delete(departed)
      const expected = order(departed)
      // Read public rows before marking the matcher: a read failure remains
      // a production-driver error rather than an ordered-window verdict.
      const immediate = ids()
      compareAt(`immediate installed rows`, () =>
        expect(immediate, `immediate installed rows`).toEqual(expected),
      )
      compareAt(`synchronous installed publication`, () =>
        expect(publications, `synchronous installed publication`).toEqual([
          expected,
        ]),
      )
      if (outcome === `acknowledge`) persistence.resolve()
      else persistence.reject(new Error(`rollback`))
      await transaction.when(`settled`).catch(() => undefined)
      const settled = ids()
      compareAt(`settled installed rows`, () =>
        expect(settled, `settled installed rows`).toEqual(
          outcome === `acknowledge` ? expected : initial,
        ),
      )
    } finally {
      persistence.resolve()
      unsubscribe?.()
      await query.cleanup()
      await source.cleanup()
    }
  }
  oracleProperty({
    id: `ordered-work.work-installed-departure`,
    law: {
      statement: `An optimistic departure from a complete installed window publishes the model window at once, and settlement keeps it or restores the initial window.`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `Four installed windows crossed with acknowledgement and rollback.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: installedDepartureHistories,
    label: (history) =>
      `publishes an optimistic departure in an installed ${history.name} before ${history.outcome}`,
    ...orderedWorkJudgment(runInstalledDeparture),
    check: (_plan, _observations, verdict) => verdict,
  })

  // This construction extends the existing per-source-change scan law. Start
  // ready with a numeric prefix, then change its visible rows to a nullish
  // rank. Once the whole prefix is nullish, its continuation cannot express
  // that boundary and the same native loader reads the full source. Counting
  // the stored-row prefilter keeps that read visible to the shared scan check.
  // This adds no initial-load scan bound or exact loader-call requirement.
  const readyFallbackScan = fc.record({
    path: fc.constantFrom(`sync` as const, `local-only` as const),
    direction: fc.constantFrom(`asc` as const, `desc` as const),
    undefinedRank: fc.boolean(),
    width: fc.integer({ min: 1, max: 3 }),
    fillers: fc.integer({ min: 24, max: 80 }),
  })
  type ReadyFallbackScan =
    typeof readyFallbackScan extends fc.Arbitrary<infer H> ? H : never
  const readyFallbackState = (
    h: Pick<ReadyFallbackScan, `path` | `direction` | `undefinedRank`>,
  ) =>
    `${h.path} ${h.direction} ready ${h.undefinedRank ? `undefined` : `null`} fallback scan`
  const readyFallbackRoutes = ([`sync`, `local-only`] as const).flatMap(
    (path) =>
      ([`asc`, `desc`] as const).flatMap((direction) =>
        [false, true].map((undefinedRank) => ({
          path,
          direction,
          undefinedRank,
        })),
      ),
  )
  oracleProperty({
    id: `ordered-work.ready-fallback-scan`,
    law: {
      statement: `After a source-row change, an eager indexed source-predicate window visits each installed source row at most once, including a nullish full-source fallback.`,
      authority: `The existing eager-window Scan law above; ARCHITECTURE.md Work and Ordered requests, continuation, and recovery.`,
      limits: `One consumer, sync/local-only source, one indexed homogeneous numeric/nullish order, widths1..3 and24..80 filler rows. Existing row/publication and per-change scan checks; no initial scan or exact request-count bound.`,
    },
    owns: [
      'src/query/live/ordered-source-loader.ts',
      'src/collection/subscription.ts#CollectionSubscription.readOrderedSnapshot',
      'src/collection/ordered-snapshots.ts#readOrderedSnapshot',
    ],
    histories: {
      arbitrary: readyFallbackScan,
      runs: 20,
      fixedSeeds: [20261201],
      states: readyFallbackRoutes.map(readyFallbackState),
      constructed: readyFallbackRoutes.map((route) => ({
        name: readyFallbackState(route),
        enters: [readyFallbackState(route)],
        build: (drawn: ReadyFallbackScan): ReadyFallbackScan => ({
          ...drawn,
          ...route,
        }),
      })),
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (h, observe) =>
      observeComparison(h, observe, async () => {
        const rank = (h.undefinedRank ? undefined : null) as unknown as number
        const sourceRank = (id: number) => (h.direction === `asc` ? id : -id)
        await runEagerWindow(
          {
            path: h.path,
            direction: h.direction,
            indexed: true,
            filter: `source`,
            terms: 1,
            nulls: `first`,
            offset: 0,
            limit: h.width,
            fillers: h.fillers,
            initial: Array.from({ length: h.width + 1 }, (_, id) => ({
              id,
              rank: sourceRank(id),
              eligible: true,
            })),
            history: Array.from({ length: h.width }, (_, id) => ({
              type: `upsert` as const,
              id,
              rank,
              eligible: true,
            })),
          },
          (scan) => {
            observe(`ready source scan`, scan)
            if (scan.unorderedSnapshots > 0)
              observe(`reach`, readyFallbackState(h))
          },
        )
      }),
    check: (h, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      return observations.some(
        (o) => o.checkpoint === `reach` && o.value === readyFallbackState(h),
      )
        ? verdict
        : {
            kind: `violation` as const,
            law: `constructed reach`,
            checkpoint: `ready source scan`,
            difference: `No actual unordered snapshot after a ready source change for ${readyFallbackState(h)}`,
          }
    },
    calibrations: readyFallbackRoutes.map((route) => ({
      name: `rejects missing ${readyFallbackState(route)}`,
      history: { constructed: readyFallbackState(route) },
      law: `constructed reach`,
      corrupt: (observations) =>
        observations.filter((o) => o.checkpoint !== `reach`),
    })),
    timeout: 60_000,
  })

  oracleProperty({
    id: `ordered-work.eager-indexed-window`,
    law: {
      statement: `keeps rows and per-change work bounded for a random or replayed seed`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The existing bounded history grammar and controlled-provider observations; this registration preserves the existing independent judgment.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: {
      arbitrary: eagerCase,
      runs: 40,
      fixedSeeds: [2044],
      fixed: [
        {
          name: `two-term visible deletion scans the eager source once`,
          history: {
            path: `sync`,
            provider: `forward`,
            latency: `immediate`,
            cancellation: `cooperative`,
            peer: false,
            filter: `source`,
            via: `marker`,
            indexed: true,
            direction: `asc`,
            nulls: `first`,
            terms: 2,
            limit: 1,
            offset: 0,
            initial: [],
            history: [deleteVisibleCommand, { type: `flip`, id: 0 }],
          } satisfies EagerCase,
        },
      ],
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) =>
      observeComparison(history, observe, async () => {
        const scenario = history

        await checkEagerWindow(scenario)
      }),
    check: (_history, _observations, verdict) => verdict,
  })

  // One source-predicate departure must leave the existing scan law intact
  // when a secondary order keeps the local prefix read unbounded. One-term
  // neighbors retain the stronger indexed-work check. The independent row,
  // publication and work judgments all remain in runEagerWindow above.
  const sourceExitWork = fc.record({
    path: fc.constantFrom(`sync` as const, `local-only` as const),
    direction: fc.constantFrom(`asc` as const, `desc` as const),
    terms: fc.constantFrom(1 as const, 2 as const),
    exit: fc.constantFrom(`delete` as const, `predicate exit` as const),
    nulls: fc.constantFrom(`first` as const, `last` as const),
    width: fc.integer({ min: 1, max: 3 }),
    fillers: fc.integer({ min: 24, max: 200 }),
    emptyInitial: fc.boolean(),
  })
  type SourceExitWork =
    typeof sourceExitWork extends fc.Arbitrary<infer H> ? H : never
  const sourceExitState = (
    h: Pick<SourceExitWork, `path` | `direction` | `terms` | `exit`>,
  ) => `${h.path} ${h.direction} ${h.terms}-term ${h.exit} refilled`
  const sourceExitRoutes = ([`sync`, `local-only`] as const).flatMap((path) =>
    ([`asc`, `desc`] as const).flatMap((direction) =>
      ([1, 2] as const).flatMap((terms) =>
        ([`delete`, `predicate exit`] as const).map((exit) => ({
          path,
          direction,
          terms,
          exit,
        })),
      ),
    ),
  )
  const sourceExitConstructions = sourceExitRoutes.map((route) => ({
    name: sourceExitState(route),
    enters: [sourceExitState(route)],
    build: (base: SourceExitWork): SourceExitWork => ({ ...base, ...route }),
  }))
  oracleProperty({
    id: `ordered-work.source-predicate-exit-refill`,
    law: {
      statement: `Every eager source-predicate departure preserves the shared ordered window and publication laws while visiting each installed source row at most once, including a secondary order and its refill.`,
      authority: `The eager indexed-window Rows and Scan laws above; ARCHITECTURE.md Ordered requests, continuation, and recovery and normative Work law12.`,
      limits: `Native sync/local-only source Collections, one source-predicate consumer, one or two order terms, asc/desc leading order followed by ascending key, nulls first/last, widths1–3 and24–200 filler rows. Visible deletion or eligibility exit, empty or populated authored rows. Reuses all shared row/publication/work checks; no on-demand provider, joined filter, arbitrary secondary expression, optimistic-hold, initial-scan or window-move-work claim.`,
    },
    owns: [
      'src/query/live/ordered-source-loader.ts',
      'src/collection/subscription.ts#CollectionSubscription.requestSnapshot',
      'src/collection/subscription.ts#CollectionSubscription.readOrderedSnapshot',
      'src/collection/ordered-snapshots.ts#readOrderedSnapshot',
      'src/collection/change-events.ts#currentStateAsChanges',
    ],
    histories: {
      arbitrary: sourceExitWork,
      runs: 25,
      fixedSeeds: [20261201],
      states: sourceExitRoutes.map(sourceExitState),
      constructed: sourceExitConstructions,
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (h, observe) =>
      observeComparison(h, observe, async () => {
        const key = h.emptyInitial ? 1000 : 0
        await runEagerWindow(
          {
            path: h.path,
            direction: h.direction,
            filter: `source`,
            indexed: true,
            terms: h.terms,
            nulls: h.nulls,
            offset: 0,
            limit: h.width,
            fillers: h.fillers,
            initial: h.emptyInitial
              ? []
              : Array.from({ length: h.width + 2 }, (_, id) => ({
                  id,
                  rank: h.direction === `asc` ? id : 15 - id,
                  eligible: true,
                })),
            history:
              h.exit === `delete`
                ? [{ type: `delete-visible` }]
                : [{ type: `flip`, id: key }],
          },
          (scan) => {
            observe(`source-predicate exit scan`, scan)
            const exit = scan.sourceExit
            if (
              scan.indexedSource &&
              scan.orderTerms === h.terms &&
              exit?.kind === h.exit &&
              exit.wasPublic &&
              exit.leftSourcePredicate &&
              exit.leftPublicWindow &&
              exit.refilledWindow
            )
              observe(`reach`, sourceExitState(h))
          },
        )
      }),
    check: (h, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      return observations.some(
        (item) =>
          item.checkpoint === `reach` && item.value === sourceExitState(h),
      )
        ? verdict
        : {
            kind: `violation` as const,
            law: `constructed reach`,
            checkpoint: `source-predicate exit scan`,
            difference: `No actual indexed source departure and complete refill for ${sourceExitState(h)}`,
          }
    },
    calibrations: sourceExitConstructions.map(({ name, enters }) => ({
      name: `rejects missing ${name}`,
      history: { constructed: name },
      law: `constructed reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (item) =>
            item.checkpoint !== `reach` ||
            !enters.includes(item.value as string),
        ),
    })),
    timeout: 60_000,
  })

  oracleProperty({
    id: `ordered-work.eager-full-join`,
    law: {
      statement: `keeps a full-join window to the first result rows for a random or replayed seed`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The existing bounded history grammar and controlled-provider observations; this registration preserves the existing independent judgment.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: {
      arbitrary: eagerFullJoinCase,
      runs: 40,
      fixedSeeds: [FULL_JOIN_SEED],
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) =>
      observeComparison(history, observe, async () => {
        const scenario = history

        await checkEagerWindow(scenario)
      }),
    check: (_history, _observations, verdict) => verdict,
  })

  // The fixed-seed held campaign and its reconstruction run in one test, so
  // the reach check always reads the cases that test just executed. Reach is
  // keyed by case, so rerunning an identical case overwrites its entry;
  // shrinking runs only after a failure, which ends the test first.
  // Reconstruction: the fixed campaign must reach the proven-report law, so
  // a loader that repairs every report fails it.
  describe(`proven report campaign reach`, () => {
    let reached = 0
    beforeEach(() => {
      reached = 0
    })
    afterEach(({ task }) => {
      if (
        isGeneratedOracleCampaign(task.name) &&
        task.result?.state !== `fail` &&
        !oracleReplayRequested()
      )
        expect(reached, `reports a first page proved`).toBeGreaterThan(0)
    })
    oracleProperty({
      id: `ordered-work.eager-proven-report`,
      law: {
        statement: `Ordered windows preserve the existing independent row, request, and publication judgment.`,
        authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
        limits: `The existing bounded eager history grammar and controlled provider; no new reach or provider coverage.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/local-only.ts#localOnlyCollectionOptions',
        'src/query/compiler/index.ts#compileQuery',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
        'src/query/subset-dedupe.ts',
      ],
      histories: {
        arbitrary: eagerProvenReportCase,
        runs: 40,
        fixedSeeds: [2091],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, async () => {
          const observed = await runEagerWindow(history)
          if (observed.ignoredProvenReports > 0) reached++
        }),
      check: (_history, _observations, verdict) => verdict,
    })
  })

  // The refetch law over unindexed joined windows behind a signalling
  // provider. A repair must not read the full source, including the refill
  // of an unindexed plan whose bounded prefix leaves the window short, which
  // grows the prefix. The campaign must reach windows the prefix fills and
  // windows it leaves short.
  // Ineligible rows crowd the bounded prefix and leave the window short, so
  // half the cases start with every row eligible, where the law applies.
  const eagerUnindexedRefetchCase = fc
    .tuple(eagerJoinedCase, fc.boolean())
    .map(([testCase, allEligible]) => ({
      ...testCase,
      path: `on-demand` as const,
      provider: `refetch-signal` as const,
      indexed: false,
      peer: false,
      initial: allEligible
        ? testCase.initial.map((row) => ({ ...row, eligible: true }))
        : testCase.initial,
    }))
  describe(`unindexed refetch campaign reach`, () => {
    const states = [`unindexedRefetchChecks`, `shortUnindexedRefills`] as const
    let counts = new Map<(typeof states)[number], number>()
    beforeEach(() => {
      counts = new Map(states.map((state) => [state, 0]))
    })
    afterEach(({ task }) => {
      if (
        isGeneratedOracleCampaign(task.name) &&
        task.result?.state !== `fail` &&
        !oracleReplayRequested()
      )
        for (const state of states)
          expect(
            counts.get(state),
            `${state} history minimum`,
          ).toBeGreaterThanOrEqual(5)
    })
    oracleProperty({
      id: `ordered-work.eager-unindexed-refetch`,
      law: {
        statement: `Ordered windows preserve the existing independent row, request, and publication judgment.`,
        authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
        limits: `The existing bounded eager history grammar and controlled provider; no new reach or provider coverage.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/local-only.ts#localOnlyCollectionOptions',
        'src/query/compiler/index.ts#compileQuery',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
        'src/query/subset-dedupe.ts',
      ],
      // Keep the existing seed and five-history minima, without changing the grammar.
      // 687020980 is the campaign seed whose failure exposed the closed-snapshot
      // readmission gap (barrier work only), kept as a fixed regression.
      histories: {
        arbitrary: eagerUnindexedRefetchCase,
        runs: 40,
        fixedSeeds: [2094, 687020980],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, async () => {
          const observed = await runEagerWindow(history)
          for (const state of states)
            if (observed[state] > 0) counts.set(state, counts.get(state)! + 1)
        }),
      check: (_history, _observations, verdict) => verdict,
    })
  })

  describe(`held-load campaign reconstruction`, () => {
    const HELD_SEED = 2083
    let fixedCampaign = false
    let heldReach = new Map<
      string,
      Awaited<ReturnType<typeof runEagerWindow>>
    >()
    beforeEach(({ task }) => {
      fixedCampaign = task.name === `fixed seed ${HELD_SEED}: generated`
      heldReach = new Map()
    })
    afterEach(({ task }) => {
      if (!fixedCampaign || task.result?.state === `fail`) return
      // Reconstruction: sampling the arbitrary with the same seed and run
      // count yields the executed cases.
      const executed = new Set(
        fc
          .sample(eagerHeldCase, oracleFixedSeed(HELD_SEED, { numRuns: runs }))
          .map((testCase) => fc.stringify(testCase)),
      )
      expect(
        [...executed].filter((key) => !heldReach.has(key)),
        `executed held cases without recorded reach`,
      ).toEqual([])
      const reach = [...executed].map((key) => heldReach.get(key)!)
      // A case whose deletes refill from rows the query already holds issues
      // no held request; at one times the run count, 33 of 40 cases issue one.
      expect(
        reach.filter((count) => count.heldRequests > 0).length,
        `held cases that issue a held request`,
      ).toBeGreaterThanOrEqual(Math.ceil(runs * 0.75))
      expect(
        reach.filter(
          (count) => count.heldRequests > 0 && count.heldChanges === 0,
        ),
        `held cases with a held request but no in-flight change`,
      ).toEqual([])
      // `release-peer` aborts held requests: at one times the run count, a
      // cooperative provider cancels 6 and a late provider answers 4 anyway.
      expect(
        reach.reduce((sum, count) => sum + count.cooperativeCancels, 0),
        `held requests a cooperative provider cancelled`,
      ).toBeGreaterThanOrEqual(3)
      expect(
        reach.reduce((sum, count) => sum + count.lateAnswers, 0),
        `aborted held requests a late provider answered`,
      ).toBeGreaterThanOrEqual(1)
    })
    oracleProperty({
      id: `ordered-work.eager-held-load`,
      law: {
        statement: `Ordered windows preserve the existing independent row, request, and publication judgment.`,
        authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
        limits: `The existing bounded eager history grammar and controlled provider; no new reach or provider coverage.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/local-only.ts#localOnlyCollectionOptions',
        'src/query/compiler/index.ts#compileQuery',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
        'src/query/subset-dedupe.ts',
      ],
      histories: {
        arbitrary: eagerHeldCase,
        runs: 40,
        fixedSeeds: [HELD_SEED],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, async () => {
          if (fixedCampaign)
            heldReach.set(fc.stringify(history), await runEagerWindow(history))
          else await checkEagerWindow(history)
        }),
      check: (_history, _observations, verdict) => verdict,
    })
  })

  oracleProperty({
    id: `ordered-work.eager-joined-gap`,
    law: {
      statement: `keeps a joined-filter window whose row leaves only through the join for a random or replayed seed`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The existing bounded history grammar and controlled-provider observations; this registration preserves the existing independent judgment.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: { arbitrary: eagerJoinedGapCase, runs: 40, fixedSeeds: [2063] },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) =>
      observeComparison(history, observe, async () => {
        const scenario = history

        await checkEagerWindow(scenario)
      }),
    check: (_history, _observations, verdict) => verdict,
  })

  oracleProperty({
    id: `ordered-work.eager-joined-window`,
    law: {
      statement: `keeps a joined-filter window to the first eligible rows for a random or replayed seed`,
      authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
      limits: `The existing bounded history grammar and controlled-provider observations; this registration preserves the existing independent judgment.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/local-only.ts#localOnlyCollectionOptions',
      'src/query/compiler/index.ts#compileQuery',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
      'src/query/subset-dedupe.ts',
    ],
    histories: { arbitrary: eagerJoinedCase, runs: 40, fixedSeeds: [2059] },
    model: (history, observations) => recordedComparison(history, observations),
    driver: async (history, observe) =>
      observeComparison(history, observe, async () => {
        const scenario = history

        await checkEagerWindow(scenario)
      }),
    check: (_history, _observations, verdict) => verdict,
  })
})

/**
 * A visible ordered window after a change that leaves the ordering key alone:
 * the first `limit` authored rows in `orderBy` order. The law is that a value
 * change outside the key does not move rows, so this prediction also holds
 * after such a change.
 */
function expectedVisibleWindow(
  rows: ReadonlyArray<Row>,
  direction: Scenario[`direction`],
  limit: number,
): Array<Row> {
  return [...rows].sort(compareRows(direction)).slice(0, limit)
}

/**
 * The installed window after one optimistic departure: the requested slice of
 * the authored rows without the departed key, in rank order. The departure
 * removes one key from a plain row list before the window is taken.
 */
function expectedInstalledWindow(
  rows: ReadonlyArray<{ id: number; rank: number }>,
  {
    direction,
    offset,
    limit,
  }: { direction: `asc` | `desc`; offset: number; limit: number },
  removed?: number,
): Array<number> {
  return rows
    .filter(({ id }) => id !== removed)
    .sort((left, right) =>
      direction === `asc` ? left.rank - right.rank : right.rank - left.rank,
    )
    .slice(offset, offset + limit)
    .map(({ id }) => id)
}

/** A source's ordered acquisition must serve every compiled window that reads
 * that lexical source. Authored/source metadata modes may have separate result
 * streams; overwriting one window's demand with the other's cannot change the
 * independent sorted slice. Authority: ordered acquisition and window laws in
 * ARCHITECTURE.md. The exported compiler plus real loader is a controlled core
 * receiving cut; the existing live Collection/Effect histories supply the host
 * gate. These finite histories do not promise a universal operator-count bound.
 */
const compilerCacheWindows = (
  [`authored-first`, `callback-first`] as const
).flatMap((order) =>
  ([`shared`, `separate`] as const).flatMap((cache) =>
    ([`query-ref`, `joined-source`, `union-branch`] as const).flatMap((path) =>
      ([`structured`, `functional`] as const).flatMap((shape) =>
        ([`asc`, `desc`] as const).flatMap((direction) =>
          [
            {
              initial: { limit: 1, offset: 0 },
              moved: { limit: 3, offset: 0 },
            },
            {
              initial: { limit: 3, offset: 0 },
              moved: { limit: 1, offset: 0 },
            },
            {
              initial: { limit: 1, offset: 0 },
              moved: { limit: 2, offset: 1 },
            },
          ].map((window) => ({
            order,
            cache,
            path,
            shape,
            direction,
            ...window,
          })),
        ),
      ),
    ),
  ),
)
const compilerWindowCuts = [`initial`, `moved`, `returned`] as const
const compilerWindowKey = (history: (typeof compilerCacheWindows)[number]) =>
  JSON.stringify(history)
// Every matrix history owes all three receiver cuts. Keep each obligation
// local to its case, then let enumerated reach check the complete matrix.
const compilerWindowStates = compilerCacheWindows.flatMap((history) =>
  compilerWindowCuts.map((cut) => `${compilerWindowKey(history)}/${cut}`),
)
async function runCompilerCacheWindow(
  history: (typeof compilerCacheWindows)[number],
): Promise<ReadonlyArray<string>> {
  const entered = new Set<string>()
  const rows = [
    { id: 1, rank: 1 },
    { id: 2, rank: 2 },
    { id: 3, rank: 3 },
  ]
  const failures: Array<unknown> = []
  const traces: Array<unknown> = []
  await receiveOrderedCompilerCacheHistory(history, rows, (cut, actual) => {
    const window = cut === `moved` ? history.moved : history.initial
    const expected = {
      authored: expectedInstalledWindow(rows, {
        ...window,
        direction: history.direction,
      }),
      callback: expectedInstalledWindow(rows, {
        ...history.initial,
        direction: history.direction,
      }),
    }
    // Compare signed-bag occurrences, not D2 output delivery order. Rank order
    // is independently exercised by the enclosing ordered-work owner.
    const byId = (ids: Array<number>) => [...ids].sort((a, b) => a - b)
    try {
      expect(
        { authored: byId(actual.authored), callback: byId(actual.callback) },
        `${compilerWindowKey(history)}/${cut}`,
      ).toStrictEqual({
        authored: byId(expected.authored),
        callback: byId(expected.callback),
      })
    } catch (error) {
      failures.push(error)
      traces.push({ cut, actual, expected })
    }
    const state = `${compilerWindowKey(history)}/${cut}`
    if (!compilerWindowStates.includes(state))
      throw new Error(`Undeclared compiled window cut: ${state}`)
    entered.add(state)
  })
  if (failures.length)
    throw new AggregateError(
      failures,
      `ordered compiler cache window mismatch: ${JSON.stringify(traces)}`,
      { cause: failures[0] },
    )
  compareAt(`compiled ordered cache windows`, () =>
    expect(
      compilerWindowCuts
        .map((cut) => `${compilerWindowKey(history)}/${cut}`)
        .filter((state) => !entered.has(state)),
      `compiled ordered cache windows`,
    ).toEqual([]),
  )
  return [...entered]
}
oracleProperty({
  id: `ordered-work.work-compiler-cache`,
  law: {
    statement: `An ordered source acquisition serves every compiled window that reads that lexical source, as the independent sorted slice.`,
    authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
    limits: `The finite compiler-cache window grammar through the exported compiler and real loader; no universal operator-count bound.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/indexes/btree-index.ts',
    'src/local-only.ts#localOnlyCollectionOptions',
    'src/query/compiler/index.ts#compileQuery',
    'src/query/effect.ts#createEffect',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
    'src/query/live/ordered-source-loader.ts',
    'src/query/subset-dedupe.ts',
  ],
  histories: { enumerated: compilerCacheWindows, states: compilerWindowStates },
  label: (history) =>
    `serves every metadata-mode window of one ordered source: ${JSON.stringify(history)}`,
  ...orderedWorkJudgment(runCompilerCacheWindow),
  check: (_plan, _observations, verdict) => verdict,
})

/** Ordered publication waits for every joined dependency that any retained
 * source plan requires (ARCHITECTURE.md, atomic window publication). A QueryRef
 * adds ordering without removing its child's lazy join. Another ordered join
 * adds a dependency rather than replacing it. The model filters complete source
 * rows, then sorts and slices. While required adapter loads are held, every
 * public read and callback retains the preceding complete result.
 *
 * This finite history grammar varies receiving host, join polarity, nested
 * plan composition, window width, direction and which joined source answers
 * first. Direct plans are controls. It uses actual Collection/Effect receivers
 * with controlled adapters, not a provider or framework timing claim.
 */
const joinedPlanHistories = ([`collection`, `effect`] as const).flatMap(
  (receiver) =>
    ([`asc`, `desc`] as const).flatMap((direction) =>
      ([`some`, `none`] as const).flatMap((filter) =>
        ([`direct`, `wrapped`, `two-filters`] as const).flatMap((placement) =>
          ([1, 2] as const).flatMap((width) =>
            ([`first`, `second`] as const).flatMap((releaseFirst) =>
              (placement === `two-filters`
                ? ([`first`, `second`] as const)
                : ([`first`] as const)
              ).map((blocker) => ({
                receiver,
                direction,
                filter,
                placement,
                width,
                releaseFirst,
                blocker,
              })),
            ),
          ),
        ),
      ),
    ),
)
function expectedJoinedPlanWindow(
  history: (typeof joinedPlanHistories)[number],
  added: boolean,
  window?: { offset: number; limit: number; emptyRoot?: boolean },
) {
  const rows = (window?.emptyRoot ? [] : [1, 2, 3]).map((id) => ({
    id,
    rank: id,
  }))
  if (added && !window?.emptyRoot)
    rows.push({ id: 4, rank: history.direction === `asc` ? 0 : 4 })
  const markers =
    history.placement === `two-filters`
      ? [
          history.blocker === `first` ? [1, 4] : [1],
          history.blocker === `second` ? [1, 4] : [1],
        ]
      : [[1, 4]]
  const accepted = rows.filter(({ id }) =>
    markers.every((marked) =>
      history.filter === `some` ? marked.includes(id) : !marked.includes(id),
    ),
  )
  return expectedInstalledWindow(accepted, {
    direction: history.direction,
    offset: window?.offset ?? 0,
    limit: window?.limit ?? history.width,
  })
}
// The held and settled premises belong to each complete matrix history;
// another invocation, determinism run, or filtered case cannot supply them.
const joinedPlanStates = joinedPlanHistories.flatMap((history) => [
  `${JSON.stringify(history)}/held`,
  `${JSON.stringify(history)}/settled`,
])
async function runJoinedPlan(
  history: (typeof joinedPlanHistories)[number],
): Promise<ReadonlyArray<string>> {
  const entered = new Set<string>()
  const reach = (state: string) => {
    if (!joinedPlanStates.includes(state))
      throw new Error(`Undeclared joined plan cut: ${state}`)
    entered.add(state)
  }
  const failures: Array<unknown> = []
  const traces: Array<unknown> = []
  await receiveOrderedJoinedPlanHistory(history, (observation) => {
    const added = observation.cut !== `initial` && observation.pending === 0
    const expected = expectedJoinedPlanWindow(history, added)
    try {
      expect(
        observation.rows,
        `${JSON.stringify(history)}/${observation.cut}`,
      ).toEqual(expected)
      // Ordinary Effect startup may deliver progressive callbacks
      // (ARCHITECTURE.md, atomic window publication). This history starts its
      // publication claim after readiness; the initial settled rows establish
      // the preceding complete result.
      if (observation.cut !== `initial`)
        for (const publication of observation.publications)
          expect(
            publication,
            `complete ${observation.cut} publication`,
          ).toEqual(expected)
    } catch (error) {
      failures.push(error)
      traces.push({ ...observation, expected })
    }
    if (observation.cut === `held` && observation.pending > 0)
      reach(`${JSON.stringify(history)}/held`)
    if (observation.cut === `settled` && observation.pending === 0)
      reach(`${JSON.stringify(history)}/settled`)
  })
  if (failures.length)
    throw new AggregateError(
      failures,
      `ordered joined plan publication mismatch: ${JSON.stringify(traces)}`,
      { cause: failures[0] },
    )
  compareAt(`ordered joined plan publication`, () =>
    expect(
      [
        `${JSON.stringify(history)}/held`,
        `${JSON.stringify(history)}/settled`,
      ].filter((state) => !entered.has(state)),
      `ordered joined plan publication`,
    ).toEqual([]),
  )
  return [...entered]
}
oracleProperty({
  id: `ordered-work.work-joined-plan`,
  law: {
    statement: `Ordered publication waits for every joined dependency that a retained source plan requires, and each public read and callback keeps the preceding complete result.`,
    authority: `query/live/ARCHITECTURE.md: ordered requests, continuation, and atomic window publication.`,
    limits: `The finite joined-plan grammar with controlled adapters; no provider or framework timing claim.`,
  },
  owns: [
    'src/collection/index.ts#createCollection',
    'src/indexes/btree-index.ts',
    'src/local-only.ts#localOnlyCollectionOptions',
    'src/query/compiler/index.ts#compileQuery',
    'src/query/effect.ts#createEffect',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
    'src/query/live/ordered-source-loader.ts',
    'src/query/subset-dedupe.ts',
  ],
  histories: { enumerated: joinedPlanHistories, states: joinedPlanStates },
  label: (history) =>
    `retains every joined dependency through ordered plans: ${JSON.stringify(history)}`,
  ...orderedWorkJudgment(runJoinedPlan),
  check: (_plan, _observations, verdict) => verdict,
})

// This adjunct supplies the setWindow cut absent from the initial joined-wait
// driver and unmasked by replay/root participants. It reuses the existing plain
// source-table join/sort/slice reference above, not another expected-row model.
const joinedWindowSetups = [
  `held-lazy`,
  `eager-marker`,
  `empty-lazy`,
  `eager-computed-marker`,
] as const
type JoinedWindowHistory = OrderedJoinedPlanHistory & {
  setup: JoinedWindowProbe[`setup`]
}
const joinedWindowArbitrary: fc.Arbitrary<JoinedWindowHistory> = fc.record(
  {
    receiver: fc.constant(`collection` as const),
    direction: fc.constantFrom(`asc` as const, `desc` as const),
    filter: fc.constantFrom(`some` as const, `none` as const),
    placement: fc.constant(`direct` as const),
    width: fc.constantFrom(1 as const, 2 as const),
    releaseFirst: fc.constant(`first` as const),
    blocker: fc.constant(`first` as const),
    setup: fc.constantFrom(...joinedWindowSetups),
  },
  { noNullPrototype: true },
)
const joinedWindowCuts = (setup: JoinedWindowProbe[`setup`]) => [
  `${setup}: unmasked window entry`,
  `${setup}: chosen window fulfilled`,
]
const joinedWindowConstructions = joinedWindowSetups.flatMap((setup) =>
  Array.from({ length: 4 }, (_, base) => ({
    name: `${setup}, base ${base}`,
    enters: joinedWindowCuts(setup),
    build: (drawn: JoinedWindowHistory): JoinedWindowHistory => ({
      ...drawn,
      setup,
    }),
  })),
)
oracleProperty({
  id: `ordered-work.preexisting-joined-window`,
  law: {
    statement: `A Collection window move joins pre-existing required lazy demand, keeps its settled window until completion, and fulfills with the independently joined/sorted chosen window. Eager or absent joined demand cannot make the operation fail.`,
    authority: `query/live/ARCHITECTURE.md: Atomic window publication; Ordered requests, continuation, and recovery.`,
    limits: `One eager root, one direct LEFT-joined eager/on-demand marker, some/none filters, ascending/descending numeric order, widths1/2 growing by one; held required demand, eager-marker/no-pending-participant, empty-root/no-active-demand, and eager computed joined-key/no-callback controls. Controlled core Collection receiver only.`,
  },
  owns: [
    'src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow',
    'src/query/live/collection-subscriber.ts',
    'src/query/live/ordered-source-loader.ts',
  ],
  histories: {
    arbitrary: joinedWindowArbitrary,
    runs: 24,
    fixedSeeds: [20261130],
    states: joinedWindowSetups.flatMap(joinedWindowCuts),
    constructed: joinedWindowConstructions,
  },
  model: (history, observations) => recordedComparison(history, observations),
  driver: async (history, observe) => {
    const requested = { offset: 0, limit: history.width + 1 }
    const initialWindow: { offset: number; limit: number } = {
      offset: 0,
      limit: history.width,
    }
    const emptyRoot = history.setup === `empty-lazy`
    const expected = (added: boolean, window = initialWindow) =>
      expectedJoinedPlanWindow(history, added, { ...window, emptyRoot })
    await observeComparison(history, observe, () =>
      receiveOrderedJoinedPlanHistory(
        history,
        (cut) => {
          observe(`joined window observation`, {
            ...cut,
            history: { ...history },
          })
          if (cut.cut === `window-entry`) {
            const p = cut.windowPremises
            if (
              p &&
              p.rootIsEager &&
              p.rootParticipants === 0 &&
              (history.setup === `held-lazy`
                ? cut.pending > 0 && p.pendingParticipants > 0
                : history.setup === `eager-marker`
                  ? // Eager delivery can still have a compiled lazy plan. This
                    // control measures real mode and settled work, not callback
                    // record absence.
                    p.markerIsEager &&
                    p.pendingParticipants === 0 &&
                    cut.pending === 0
                  : history.setup === `eager-computed-marker`
                    ? p.markerIsEager &&
                      p.joinedFilterSources > 0 &&
                      p.callbackRecords === 0 &&
                      p.plans === 0 &&
                      p.pendingParticipants === 0 &&
                      cut.pending === 0
                    : p.plans > 0 &&
                      p.missingActiveDemands === p.plans &&
                      cut.pending === 0)
            )
              observe(`reach`, `${history.setup}: unmasked window entry`)
          }
          if (cut.cut === `window-held`) {
            compareAt(
              `pre-existing joined demand: public window operation`,
              () => {
                if (history.setup === `held-lazy`) {
                  expect(cut.windowOperation?.outcome).toBe(`pending`)
                  expect(cut.window).toEqual(initialWindow)
                  expect(cut.rows).toEqual(expected(false))
                  expect(cut.publications).toEqual([])
                } else {
                  expect(cut.windowOperation?.outcome).toBe(`fulfilled`)
                  expect(cut.windowOperation?.rowsAtFulfillment).toEqual(
                    expected(true, requested),
                  )
                  expect(cut.windowOperation?.windowAtFulfillment).toEqual(
                    requested,
                  )
                  expect(cut.rows).toEqual(expected(true, requested))
                }
              },
            )
          }
          if (cut.cut === `window-settled`) {
            compareAt(
              `pre-existing joined demand: chosen window at fulfillment`,
              () => {
                expect(cut.windowOperation?.outcome).toBe(`fulfilled`)
                expect(cut.windowOperation?.rowsAtFulfillment).toEqual(
                  expected(true, requested),
                )
                expect(cut.windowOperation?.windowAtFulfillment).toEqual(
                  requested,
                )
                expect(cut.window).toEqual(requested)
                expect(cut.rows).toEqual(expected(true, requested))
                for (const publication of cut.publications)
                  expect(publication).toEqual(expected(true, requested))
              },
            )
            if (
              cut.windowOperation?.outcome === `fulfilled` &&
              cut.pending === 0
            )
              observe(`reach`, `${history.setup}: chosen window fulfilled`)
          }
        },
        { setup: history.setup, requested },
      ),
    )
  },
  check: (history, observations, verdict) => {
    if (verdict.kind === `violation`) return verdict
    const missing = joinedWindowCuts(history.setup).filter(
      (state) =>
        !observations.some(
          ({ checkpoint, value }) => checkpoint === `reach` && value === state,
        ),
    )
    return missing.length
      ? {
          kind: `violation`,
          law: `constructed reach`,
          checkpoint: `unmasked joined window premises`,
          difference: `Missing actual joined-window states: ${missing.join(`, `)}`,
        }
      : verdict
  },
  calibrations: joinedWindowConstructions.flatMap(({ name, enters }) =>
    enters.map((state) => ({
      name: `rejects missing ${state} in ${name}`,
      history: { constructed: name },
      law: `constructed reach`,
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.filter(
          ({ checkpoint, value }) => checkpoint !== `reach` || value !== state,
        ),
    })),
  ),
  timeout: 120_000,
})

registerStaleCursorWindowHistories({
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/query/live/collection-config-builder.ts',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
  ],
})

registerOrderedDateAccessorHistories({
  owns: ['src/query/live/ordered-source-loader.ts'],
})

registerOrderedDateReportHistories({
  owns: ['src/query/live/ordered-source-loader.ts'],
})

registerDateIndexedWorkHistories({
  run: runEagerWindow,
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/utils/index-optimization.ts',
    'src/collection/change-events.ts#currentStateAsChanges',
  ],
})

registerPrefixTransitionHistories({
  // The shared driver keeps all existing array/publication/work comparisons.
  // A move callback enables its existing native target-subscription recorder.
  run: (input, observe, observeEvent) =>
    runEagerWindow(
      input,
      undefined,
      undefined,
      () => undefined,
      undefined,
      observe,
      observeEvent,
    ),
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts#CollectionSubscription.countSourceRows',
    'src/collection/ordered-snapshots.ts#countSourceRows',
    'src/utils/index-optimization.ts#readOrderedPrefixKeys',
    'src/utils/index-optimization.ts#countOrderedPrefixRows',
  ],
})

registerNullishStartupHistories({
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts#CollectionSubscription.countSourceRows',
    'src/collection/ordered-snapshots.ts#countSourceRows',
    'src/utils/index-optimization.ts#readOrderedPrefixKeys',
    'src/utils/index-optimization.ts#countOrderedPrefixRows',
  ],
  run: receiveNullishStartup,
})

registerIndexedWindowMoveWorkHistories({
  run: runEagerWindow,
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts#CollectionSubscription.countSourceRows',
    'src/collection/ordered-snapshots.ts#countSourceRows',
    'src/utils/index-optimization.ts#readOrderedPrefixKeys',
    'src/utils/index-optimization.ts#countOrderedPrefixRows',
    'src/indexes/reverse-index.ts#ReverseIndex.read',
  ],
})

/**
 * A refetch can move a first page's end before its previously acquired tie.
 * Installed old tie rows do not prove that the new end's tie is complete.
 * ARCHITECTURE.md, Ordered requests and Atomic window publication, requires the
 * next settled window to include every needed page/tie/refill result. This
 * adjunct reaches that case without a delete or rank update independently
 * starting repair. `runEagerWindow` remains the provider, independent full-sort
 * model, production driver and row/work/publication comparison.
 *
 * The grammar retains whole-range refetch and already-proven-page neighbors.
 * Translation, positive spacing and key placement vary values without changing
 * the causal shape. Removing the changed end or omitted equal-rank row loses
 * the report premise; a rank update of an installed row is deliberately not a
 * member of this grammar. It would exercise the direct invalidation path.
 */
const currentEndReportHistory = fc.record({
  provider: fc.constantFrom(`refetch-signal` as const, `refetch` as const),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  offset: fc.constantFrom(0 as const, 1 as const),
  width: fc.constantFrom(1 as const, 2 as const),
  translation: fc.integer({ min: -1000, max: 1000 }),
  spacing: fc.integer({ min: 1, max: 10 }),
  firstKey: fc.integer({ min: -200, max: 200 }),
  tieCount: fc.constantFrom(2 as const, 3 as const),
  reverseInput: fc.boolean(),
  mode: fc.constantFrom(
    `moved-end` as const,
    `current-end` as const,
    `broader-prefix` as const,
  ),
})
type CurrentEndReportHistory =
  typeof currentEndReportHistory extends fc.Arbitrary<infer H> ? H : never
const currentEndReportRoutes = ([`refetch-signal`, `refetch`] as const).flatMap(
  (provider) =>
    ([`asc`, `desc`] as const).flatMap((direction) =>
      ([0, 1] as const).flatMap((offset) =>
        ([1, 2] as const).map((width) => ({
          provider,
          direction,
          offset,
          width,
        })),
      ),
    ),
)
const currentEndReportState = (
  h: Pick<
    CurrentEndReportHistory,
    `provider` | `direction` | `offset` | `width`
  >,
) =>
  `${h.provider} ${h.direction} offset${h.offset} width${h.width}: changed end compared without direct invalidation`
const currentEndReportConstructions = currentEndReportRoutes.map((route) => ({
  name: currentEndReportState(route),
  enters: [currentEndReportState(route)],
  build: (base: CurrentEndReportHistory): CurrentEndReportHistory => ({
    ...base,
    ...route,
    mode: `moved-end`,
  }),
}))

// This function constructs legal input only. It computes no expected result.
// Source truth and public window truth remain the existing eager-window model.
function currentEndReportCase(h: CurrentEndReportHistory): EagerCase {
  const p = h.offset + h.width
  const sign = h.direction === `asc` ? 1 : -1
  const rank = (position: number) => h.translation + sign * h.spacing * position
  const oldRows = Array.from({ length: p + 2 }, (_, index) => ({
    id: h.firstKey + 100 + index,
    rank: rank(h.mode === `current-end` ? 2 * index : 0),
    eligible: true,
  }))
  const ties = Array.from({ length: h.tieCount }, (_, index) => ({
    type: `upsert` as const,
    id: h.firstKey + 1 + index,
    rank: rank(-1),
    eligible: true,
  }))
  if (h.reverseInput) ties.reverse()
  const changes: Array<EagerCommand> =
    h.mode === `current-end`
      ? [
          {
            type: `upsert`,
            id: h.firstKey + 200,
            rank: rank(2 * p - 1),
            eligible: true,
          },
        ]
      : [
          ...Array.from({ length: p - 1 }, (_, index) => ({
            type: `upsert` as const,
            id: h.firstKey + 10 + index,
            rank: rank(-2),
            eligible: true,
          })),
          ...ties,
        ]
  return {
    path: `on-demand`,
    provider: h.provider,
    latency: `immediate`,
    cancellation: `cooperative`,
    peer: h.mode === `current-end`,
    filter: `source`,
    indexed: true,
    direction: h.direction,
    nulls: `first`,
    terms: 1,
    fillers: 0,
    offset: h.offset,
    limit: h.width + (h.mode === `broader-prefix` ? 1 : 0),
    initial: h.reverseInput ? oldRows.reverse() : oldRows,
    history: [
      ...(h.mode === `broader-prefix`
        ? [{ type: `move` as const, offset: h.offset, limit: h.width }]
        : []),
      ...changes,
      { type: `refetch` },
      { type: `move`, offset: h.offset, limit: h.width + 1 },
    ],
  }
}

// This is a receiving-premise predicate, not a result classifier. Its inputs
// are snapshots taken at adapter application, actual report delivery and the
// existing settled public comparison. No loader flag supplies the answer.
function enteredCurrentEndReport(
  h: CurrentEndReportHistory,
  facts: ReadonlyArray<EagerReportObservation>,
): boolean {
  const applied = facts.find(
    (
      fact,
    ): fact is Extract<EagerReportObservation, { kind: `refetch-applied` }> =>
      fact.kind === `refetch-applied` && fact.refetch === 1,
  )
  if (!applied || !applied.changed) return false
  const own = applied.requests.filter((request) => request.target)
  const page = own.find(
    (request) =>
      request.ordered &&
      !request.cursor &&
      request.limit === h.offset + h.width,
  )
  const tie = own.find(
    (request) =>
      !request.ordered && !request.cursor && request.limit === undefined,
  )
  if (!page?.fulfilled || !tie?.fulfilled) return false
  const kept = applied.installedBefore.every((before) =>
    applied.installedAfter.some(
      (after) =>
        after.id === before.id &&
        Object.is(after.rank, before.rank) &&
        after.eligible === before.eligible,
    ),
  )
  const widened = facts.some(
    (fact) =>
      fact.kind === `step-compared` &&
      fact.operation === `move` &&
      fact.status === `ready` &&
      fact.window.offset === h.offset &&
      fact.window.limit === h.width + 1,
  )
  if (!kept || !widened) return false
  if (h.provider === `refetch`) {
    // The whole-range rival may complete without a report or bounded repair.
    return (
      !applied.signals &&
      applied.truth.every(
        (row) =>
          !row.eligible ||
          applied.installedAfter.some((installed) => installed.id === row.id),
      )
    )
  }
  const end = applied.truth.find((row) => row.id === page.after.at(-1))
  const oldTieRows = applied.installedBefore.filter((row) =>
    tie.before.includes(row.id),
  )
  const sign = h.direction === `asc` ? 1 : -1
  return (
    applied.signals &&
    facts.some(
      (fact) => fact.kind === `report-delivered` && fact.refetch === 1,
    ) &&
    end !== undefined &&
    oldTieRows.length > 0 &&
    oldTieRows.every((row) => sign * (end.rank - row.rank) < 0) &&
    applied.truth.some(
      (row) =>
        row.eligible &&
        Object.is(row.rank, end.rank) &&
        !applied.installedAfter.some((installed) => installed.id === row.id),
    )
  )
}

const currentEndReportControlState = (
  h: Pick<CurrentEndReportHistory, `mode` | `provider`>,
) => `${h.provider} ${h.mode}: covering-result control compared`
function enteredCurrentEndReportControl(
  h: CurrentEndReportHistory,
  facts: ReadonlyArray<EagerReportObservation>,
): boolean {
  const applied = facts.find(
    (
      fact,
    ): fact is Extract<EagerReportObservation, { kind: `refetch-applied` }> =>
      fact.kind === `refetch-applied` && fact.refetch === 1,
  )
  if (!applied || !applied.changed) return false
  const p = h.offset + h.width
  const page = applied.requests.find(
    (request) =>
      request.target &&
      request.ordered &&
      !request.cursor &&
      request.fulfilled &&
      request.limit === p + (h.mode === `broader-prefix` ? 1 : 0),
  )
  if (!page) return false
  const ordered = eagerOrder(
    new Map(applied.truth.map((row) => [row.id, row])),
    currentEndReportCase(h),
  )
  const needed = ordered.slice(0, p)
  const widened = facts.some(
    (fact) =>
      fact.kind === `step-compared` &&
      fact.operation === `move` &&
      fact.window.offset === h.offset &&
      fact.window.limit === h.width + 1,
  )
  if (!widened || !needed.every((row) => page.after.includes(row.id)))
    return false
  if (h.mode === `broader-prefix`) return true
  const end = needed.at(-1)
  const next = ordered[p]
  return (
    end !== undefined &&
    next !== undefined &&
    !Object.is(end.rank, next.rank) &&
    applied.installedAfter.some((row) => row.id === next.id) &&
    isDeepStrictEqual(page.before, page.after) &&
    applied.requests.some(
      (request) =>
        request.target &&
        !request.ordered &&
        !request.cursor &&
        request.fulfilled &&
        isDeepStrictEqual(request.before, request.after) &&
        request.after.includes(end.id),
    )
  )
}

const currentEndReportFixed = {
  provider: `refetch-signal` as const,
  direction: `asc` as const,
  offset: 0 as const,
  width: 1 as const,
  translation: 0,
  spacing: 1,
  firstKey: 0,
  tieCount: 2 as const,
  reverseInput: false,
  mode: `moved-end` as const,
}
oracleProperty({
  id: `ordered-work.report-current-end`,
  law: {
    statement: `A changed loaded-subsets report and later widening publish the complete independent ordered window, including rows equal to the page's current end.`,
    authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
    limits: `One real indexed numeric on-demand source/live-query Collection, complete controlled adapter answers, widths1/2, offsets0/1, both directions, finite translated/scaled ranks and numeric keys. The current-end neighbor additionally keeps one wider peer. No provider server, framework host, optimistic hold, rank update, delete or arbitrary concurrent repair.`,
  },
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/query/live/collection-config-builder.ts',
    'src/query/live/collection-subscriber.ts',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
  ],
  histories: {
    arbitrary: currentEndReportHistory,
    runs: 24,
    fixedSeeds: [20261203],
    states: currentEndReportRoutes.map(currentEndReportState),
    measured: ([`refetch-signal`, `refetch`] as const).flatMap((provider) =>
      ([`current-end`, `broader-prefix`] as const).map((mode) =>
        currentEndReportControlState({ provider, mode }),
      ),
    ),
    constructed: currentEndReportConstructions,
    bases: 5,
    fixed: [
      {
        name: `changed first page end before its old tie`,
        history: currentEndReportFixed,
      },
      {
        name: `current-end tie already proves the first page beside a wider peer`,
        history: { ...currentEndReportFixed, mode: `current-end` as const },
      },
      {
        name: `a broader own prefix proves the smaller window`,
        history: { ...currentEndReportFixed, mode: `broader-prefix` as const },
      },
    ],
  },
  model: (history, observations) => recordedComparison(history, observations),
  driver: async (history, observe) => {
    const facts: Array<EagerReportObservation> = []
    await observeComparison(history, observe, () =>
      runEagerWindow(
        currentEndReportCase(history),
        undefined,
        undefined,
        undefined,
        (fact) => {
          facts.push(fact)
          observe(`native current-end report fact`, fact)
        },
      ),
    )
    if (history.mode === `moved-end` && enteredCurrentEndReport(history, facts))
      observe(`reach`, currentEndReportState(history))
    if (
      history.mode !== `moved-end` &&
      enteredCurrentEndReportControl(history, facts)
    )
      observe(`reach`, currentEndReportControlState(history))
  },
  check: (history, observations, verdict) => {
    if (verdict.kind === `violation`) return verdict
    const facts = observations
      .filter(
        ({ checkpoint }) => checkpoint === `native current-end report fact`,
      )
      .map(({ value }) => value as EagerReportObservation)
    // The receiving path already ran this same independent eager-window model.
    // Reapplying it to recorded public cuts lets calibration corrupt an actual
    // observation without changing either source truth or production execution.
    for (const fact of facts) {
      if (fact.kind !== `step-compared`) continue
      const expected = eagerWindow(
        new Map(fact.truth.map((row) => [row.id, row])),
        { ...currentEndReportCase(history), ...fact.window },
      )
      if (!isDeepStrictEqual(fact.ids, expected))
        return {
          kind: `violation`,
          law: `complete report window`,
          checkpoint: `settled native current-end report window`,
          difference: `The recorded public window differs from the existing independent full-sort window.`,
          values: { actual: fact.ids, expected, step: fact.step },
        }
    }
    if (
      history.mode === `moved-end` &&
      !observations.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === currentEndReportState(history),
      )
    )
      return {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint: `native current-end report receiving facts`,
        difference: `The report/refetch receiving route or its widened public comparison did not occur.`,
      }
    if (
      history.mode !== `moved-end` &&
      !observations.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` &&
          value === currentEndReportControlState(history),
      )
    )
      return {
        kind: `violation`,
        law: `receiving control reach`,
        checkpoint: `native current-end report covering control`,
        difference: `The control did not prove its current-end tie or broader prefix before the shared public comparison.`,
      }
    return verdict
  },
  calibrations: [
    ...currentEndReportConstructions.map(({ name }) => ({
      name: `rejects missing actual current-end report route in ${name}`,
      history: { constructed: name },
      law: `constructed reach`,
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects an omitted row at the recorded public window cut`,
      history: { constructed: currentEndReportConstructions[0]!.name },
      law: `complete report window`,
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.map((entry) => {
          if (entry.checkpoint !== `native current-end report fact`)
            return entry
          const fact = entry.value as EagerReportObservation
          return fact.kind === `step-compared`
            ? { ...entry, value: { ...fact, ids: fact.ids.slice(1) } }
            : entry
        }),
    },
  ],
  timeout: 120_000,
})

/**
 * Companion to work-underfilled-source. The old enumerated grammar and budget
 * remain above. This generated dimension observes the same root provider before
 * its safety guard, so real excessive Work has a finite comparison cut.
 * A far eligible final row uses only the existing general driver bound. Neither
 * a missing cursor nor a pending-request count is a violation here.
 */
const providerEntryArbitrary = fc.record({
  middleCount: fc.integer({ min: 0, max: 4 }),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  tied: fc.boolean(),
  lastEligible: fc.boolean(),
  consumer: fc.constantFrom(`collection` as const, `effect` as const),
})
type ProviderEntryHistory =
  typeof providerEntryArbitrary extends fc.Arbitrary<infer H> ? H : never
const providerEntryRoutes = ([`collection`, `effect`] as const).flatMap(
  (consumer) =>
    ([`asc`, `desc`] as const).flatMap((direction) =>
      [false, true].flatMap((tied) =>
        [false, true].map((lastEligible) => ({
          consumer,
          direction,
          tied,
          lastEligible,
        })),
      ),
    ),
)
const providerEntryState = (h: Omit<ProviderEntryHistory, 'middleCount'>) =>
  `${h.consumer} ${h.direction} ${h.tied ? 'tied' : 'distinct'} ${h.lastEligible ? 'complete' : 'underfilled'} root answer supplied`
const providerEntryConstructions = providerEntryRoutes.map((route) => ({
  name: providerEntryState(route),
  enters: [providerEntryState(route)],
  build: (base: ProviderEntryHistory): ProviderEntryHistory => ({
    ...base,
    ...route,
  }),
}))
const providerEntryScenario = (h: ProviderEntryHistory): Scenario => ({
  middleCount: h.middleCount,
  direction: h.direction,
  tied: h.tied,
  middleEligible: false,
  lastEligible: h.lastEligible,
})
function providerEntryRules(h: ProviderEntryHistory): EntryRules {
  const size = rowsForScenario(providerEntryScenario(h)).length
  return h.lastEligible
    ? { distinct: false, total: 3 * size + 2 }
    : { distinct: true, total: 2 * size, ordered: size, unordered: size }
}
const replaceEntryFacts = (
  trace: ReadonlyArray<Observation>,
  entries: Array<ProviderEntry>,
): Array<Observation> => [
  ...trace.filter((entry) => entry.checkpoint !== `actual root adapter entry`),
  ...entries.map((value) => ({
    checkpoint: `actual root adapter entry`,
    value,
  })),
]

// This optional plan field selects a receiving fixture. The independent
// expected rows and root-entry rules remain the original computation.
type ProviderEntryPlan = {
  history: ProviderEntryHistory
  joinedContinuation?: boolean
}
type ProviderEntryExpected = {
  work: ReturnType<typeof entryVerdict>
  judgment: ReturnType<typeof recordedComparison>
  rows: Array<Row>
}
const joinedContinuationState = (
  h: Pick<ProviderEntryHistory, `consumer` | `direction`>,
) =>
  `${h.consumer} ${h.direction} indexed far eligible joined on-demand receiver compared`
const providerEntryReachState = (plan: ProviderEntryPlan) =>
  plan.joinedContinuation
    ? joinedContinuationState(plan.history)
    : providerEntryState(plan.history)

// This model-only receiving predicate combines actual fixture index creation,
// root application, marker application/fulfillment and completed comparison.
// It neither reads loader state nor mandates a page, cursor or request count.
function joinedContinuationReceived(
  plan: ProviderEntryPlan,
  trace: ReadonlyArray<Observation>,
): boolean {
  const at = (checkpoint: string, sequence?: number) =>
    trace.findIndex(
      (entry) =>
        entry.checkpoint === checkpoint &&
        (sequence === undefined ||
          (entry.value as { sequence?: number }).sequence === sequence),
    )
  const indexAt = at(`joined continuation native root index`)
  const index = trace[indexAt]?.value as
    { native: boolean; rank: boolean; ordered: boolean } | undefined
  const comparedAt = at(`joined continuation comparison input frozen`)
  const publicAt = at(`completed root consumer rows`)
  const judgmentAt = at(`existing comparison`)
  if (
    !index?.native ||
    !index.rank ||
    !index.ordered ||
    comparedAt < 0 ||
    indexAt >= comparedAt ||
    publicAt <= comparedAt ||
    judgmentAt <= publicAt
  )
    return false
  const frozen = trace[comparedAt]!.value as { rows: Array<Row> }
  if (JSON.stringify(frozen.rows) !== JSON.stringify(trace[publicAt]!.value))
    return false
  const root = trace.filter(
    ({ checkpoint }) => checkpoint === `actual root adapter entry`,
  )
  const rootApplied = root.some(({ value }) => {
    const { sequence } = value as { sequence: number }
    const receipt = at(`root answer commit receipt`, sequence)
    const applied = at(`complete root answer applied`, sequence)
    const fulfilled = at(`root adapter load settled`, sequence)
    return (
      receipt >= 0 &&
      applied > receipt &&
      fulfilled > applied &&
      fulfilled < comparedAt &&
      (trace[fulfilled]!.value as { outcome: string }).outcome === `fulfilled`
    )
  })
  if (!rootApplied || at(`joined marker commit receipt`) < 0) return false
  // Only established marker answers needed by authored eligibility must have
  // fulfilled. An obsolete or redundant acquisition is not a readiness debt.
  const established = new Set<number>()
  for (const { value } of trace.filter(
    ({ checkpoint }) => checkpoint === `joined marker adapter entry`,
  )) {
    const { sequence } = value as { sequence: number }
    const entry = at(`joined marker adapter entry`, sequence)
    const answer = at(`joined marker complete answer`, sequence)
    const applied = at(`joined marker answer applied`, sequence)
    const fulfilled = at(`joined marker adapter answer fulfilled`, sequence)
    const rejected = at(`joined marker adapter answer rejected`, sequence)
    if (
      entry < 0 ||
      answer <= entry ||
      applied <= answer ||
      fulfilled <= applied ||
      fulfilled >= comparedAt ||
      rejected >= 0
    )
      continue
    const complete = trace[answer]!.value as { rows: Array<Marker> }
    const installed = trace[applied]!.value as {
      rows: Array<Marker>
      installed: Array<Marker>
    }
    const receipt = at(`joined marker commit receipt`, sequence)
    if (
      JSON.stringify(complete.rows) !== JSON.stringify(installed.rows) ||
      (receipt >= 0 && (receipt <= answer || receipt >= applied))
    )
      continue
    for (const marker of complete.rows)
      if (
        installed.installed.some(
          (row) => marker.id === row.id && marker.rowId === row.rowId,
        )
      )
        established.add(marker.rowId)
  }
  return rowsForScenario(providerEntryScenario(plan.history))
    .filter(({ eligible }) => eligible)
    .every(({ id }) => established.has(id))
}

function modelProviderEntry(
  plan: ProviderEntryPlan,
  observations: ReadonlyArray<Observation>,
): ProviderEntryExpected {
  return {
    work: entryVerdict(observations, providerEntryRules(plan.history)),
    judgment: recordedComparison(plan, observations),
    rows: referenceInitialConsumerRows(
      rowsForScenario(providerEntryScenario(plan.history)).sort(
        compareRows(plan.history.direction),
      ),
      `two-alias`,
    ),
  }
}

async function receiveProviderEntry(
  plan: ProviderEntryPlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const joinedObservations: Array<Observation> = []
  const record = plan.joinedContinuation
    ? (checkpoint: string, value: unknown) => {
        joinedObservations.push({ checkpoint, value })
        observe(checkpoint, value)
      }
    : observe
  const receiving = { entered: false, supplied: false }
  let cut: string | undefined
  const probe = new ProviderEntryProbe((checkpoint, value) => {
    record(checkpoint, value)
    receiving.entered ||= checkpoint === `actual root adapter entry`
    receiving.supplied ||= checkpoint === `authored complete root answer`
    if (checkpoint === `selected initial provider cut`)
      cut = (value as { kind: string }).kind
  }, providerEntryRules(plan.history))
  record(`provider entry law context`, {
    sourceSize: rowsForScenario(providerEntryScenario(plan.history)).length,
    rules: providerEntryRules(plan.history),
  })
  await observeComparison(plan, record, async () => {
    const observed = await observeConsumer(
      plan.history.consumer,
      providerEntryScenario(plan.history),
      `two-alias`,
      false,
      false,
      `indexed`,
      probe,
      undefined,
      plan.joinedContinuation ? { observe: record } : undefined,
    )
    if (cut === `settled`) {
      record(`completed root consumer rows`, observed.rows)
      record(`completed root consumer health`, {
        errors: observed.errors,
        live: observed.live,
      })
    }
  })
  if (plan.joinedContinuation) {
    if (joinedContinuationReceived(plan, joinedObservations))
      record(`reach`, joinedContinuationState(plan.history))
  } else if (receiving.entered && receiving.supplied)
    record(`reach`, providerEntryState(plan.history))
}

function checkProviderEntry(
  plan: ProviderEntryPlan,
  observations: ReadonlyArray<Observation>,
  expected: ProviderEntryExpected,
): ReturnType<typeof recordedComparison> {
  if (expected.work) return expected.work
  if (expected.judgment.kind === `violation`) return expected.judgment
  const rows = observations.find(
    (entry) => entry.checkpoint === `completed root consumer rows`,
  )
  if (JSON.stringify(rows?.value) !== JSON.stringify(expected.rows))
    return {
      kind: `violation`,
      law: `complete fixed-source window`,
      checkpoint: `completed root consumer rows`,
      difference: `Expected ${JSON.stringify(expected.rows)}, observed ${JSON.stringify(rows?.value)}`,
    }
  const health = observations.find(
    (entry) => entry.checkpoint === `completed root consumer health`,
  )?.value as { errors: Array<string>; live: boolean } | undefined
  if (!health || health.errors.length || !health.live)
    return {
      kind: `violation`,
      law: `fixed-source consumer health`,
      checkpoint: `completed root consumer health`,
      difference: `Expected a live consumer without errors, observed ${JSON.stringify(health)}`,
    }
  if (
    plan.joinedContinuation &&
    !joinedContinuationReceived(plan, observations)
  )
    return {
      kind: `violation`,
      law: `joined receiving evidence`,
      checkpoint: `joined continuation receiving facts`,
      difference: `The controlled receiver did not prove its native rank index, complete applied root answer, and applied/fulfilled on-demand marker answers before the completed comparison.`,
    }
  if (
    !observations.some(
      (entry) =>
        entry.checkpoint === `reach` &&
        entry.value === providerEntryReachState(plan),
    )
  )
    return {
      kind: `violation`,
      law: `constructed receiving reach`,
      checkpoint: `reach`,
      difference: `No actual root entry and complete authored answer for ${providerEntryState(plan.history)}`,
    }
  return { kind: `pass` }
}

oracleProperty({
  id: `ordered-work.fixed-source-provider-entry`,
  law: {
    statement: `Fixed-source initial acquisition obeys its existing distinct-demand and per-row Work bounds at actual adapter entry, and settles the independently recomputed complete window.`,
    authority: `ordered-work.work-underfilled-source; observeConsumer's existing general request bound; ARCHITECTURE.md Ordered requests, continuation, and recovery.`,
    limits: `Numeric root rows, middle depth zero through four, width two, eager joined markers, both consumers/directions, tied/distinct ranks. The far-eligible companion uses only the general bound. No mutation, move, replay, overlap or transport-count law.`,
  },
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
    'src/query/effect.ts',
    'src/query/live-query-collection.ts',
  ],
  histories: {
    arbitrary: providerEntryArbitrary,
    runs: 8,
    fixedSeeds: [20261203],
    states: providerEntryRoutes.map(providerEntryState),
    constructed: providerEntryConstructions,
  },
  resolve: (history) => ({ history }),
  model: modelProviderEntry,
  driver: receiveProviderEntry,
  check: checkProviderEntry,
  calibrations: [
    {
      name: `rejects a repeated actual semantic demand`,
      history: { constructed: providerEntryConstructions[0]!.name },
      law: `distinct ordered source demand`,
      corrupt: (trace) => {
        const first = trace.find(
          (entry) => entry.checkpoint === `actual root adapter entry`,
        )!.value as ProviderEntry
        return [
          ...trace,
          {
            checkpoint: `actual root adapter entry`,
            value: { ...first, sequence: 1_000 },
          },
        ]
      },
    },
    ...([`total`, `ordered`, `unordered`] as const).map((measure) => ({
      name: `rejects excessive ${measure} actual entry work`,
      history: { constructed: providerEntryConstructions[0]!.name },
      law:
        measure === `total`
          ? `bounded fixed-source adapter work`
          : `bounded ${measure} adapter work`,
      corrupt: (trace: ReadonlyArray<Observation>) => {
        const first = trace.find(
          (entry) => entry.checkpoint === `actual root adapter entry`,
        )!.value as ProviderEntry
        const context = trace.find(
          (entry) => entry.checkpoint === `provider entry law context`,
        )!.value as { sourceSize: number }
        const count =
          measure === `total`
            ? 2 * context.sourceSize + 1
            : context.sourceSize + 1
        return replaceEntryFacts(
          trace,
          Array.from({ length: count }, (_, index) => ({
            ...first,
            sequence: index,
            fingerprint: `calibrated unique demand ${index}`,
            ordered:
              measure === `total` ? index % 2 === 0 : measure === `ordered`,
          })),
        )
      },
    })),
    {
      name: `rejects wrong completed rows with legal work`,
      history: { constructed: providerEntryConstructions[0]!.name },
      law: `complete fixed-source window`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `completed root consumer rows`
            ? { ...entry, value: [] }
            : entry,
        ),
    },
    {
      name: `rejects a stopped consumer with correct rows`,
      history: { constructed: providerEntryConstructions[0]!.name },
      law: `fixed-source consumer health`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `completed root consumer health`
            ? { ...entry, value: { errors: [], live: false } }
            : entry,
        ),
    },
    ...providerEntryConstructions.map(({ name }) => ({
      name: `rejects missing receiving state ${name}`,
      history: { constructed: name },
      law: `constructed receiving reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) => entry.checkpoint !== `reach` || entry.value !== name,
        ),
    })),
  ],
  timeout: 30_000,
})

/**
 * A complete limited reply need not finish a leading tie. At initial-query
 * readiness, core still owes the complete window over authored backend truth.
 * Provider permutation is legal only among values equal under the ACTUAL
 * received order terms; the numeric driver honors every term before using it.
 *
 * This geometry imports no optimistic-input rule, numeric work quota or
 * initial absence premise.
 * An empty authored window may publish no changes. Repeated unchanged public
 * snapshots do not violate the initial-publication promise. Attached reads,
 * delivered callbacks and settled reads remain distinct observations. Ordinary
 * Effect startup is judged against its validated callback-visible inputs.
 *
 * Joined keys represent pairs; their format is implementation freedom. After
 * freezing the target, a separate unlimited source snapshot establishes full
 * root input before the same Collection widens or the same Effect exposes
 * authored singleton pairs. Only those validated opaque public keys enter the
 * independent rank/key model. The reference's order never supplies an answer.
 */
const initialTieArbitrary = fc.record({
  consumer: fc.constantFrom(`collection` as const, `effect` as const),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  width: fc.constantFrom(1 as const, 2 as const),
  response: fc.constantFrom(`literal true` as const, `promise` as const),
  geometry: fc.constantFrom(
    `after rejected prefix` as const,
    `whole source tie` as const,
  ),
  permutation: fc.constantFrom(
    `ascending public key` as const,
    `descending public key` as const,
  ),
  membership: fc.constantFrom(
    `both tied eligible` as const,
    `smaller only` as const,
    `larger only` as const,
    `neither tied eligible` as const,
  ),
  keyBase: fc.integer({ min: 1, max: 30 }),
  keyGap: fc.integer({ min: 1, max: 5 }),
})
type InitialTieHistory =
  typeof initialTieArbitrary extends fc.Arbitrary<infer H> ? H : never

// Four authored roles suffice: a rejected leading group, two boundary ties,
// and a rejected forward row. Whole-source ties are a positive neighboring
// grammar. Keys remain numeric and distinct; at most two rows are eligible,
// so this initial-only fixture cannot enter the legacy later-delete branch.
function initialTieRows(history: InitialTieHistory): Array<Row> {
  const { keyBase: lower, keyGap: gap } = history
  const rank = (group: number) => (history.direction === `asc` ? group : -group)
  const group = (value: number) =>
    history.geometry === `whole source tie` ? 0 : value
  return [
    {
      id: lower + 2 * gap,
      rank: rank(group(0)),
      eligible: false,
      label: `rejected prefix`,
    },
    {
      id: lower + gap,
      rank: rank(group(1)),
      eligible:
        history.membership === `both tied eligible` ||
        history.membership === `larger only`,
      label: `larger tied key`,
    },
    {
      id: lower,
      rank: rank(group(1)),
      eligible:
        history.membership === `both tied eligible` ||
        history.membership === `smaller only`,
      label: `smaller tied key`,
    },
    {
      id: lower + 3 * gap,
      rank: rank(group(2)),
      eligible: false,
      label: `rejected forward row`,
    },
  ]
}

// This is the existing plain initial-window model with an explicit width.
// It reads the complete authored backend, not provider order, installed rows,
// continuation fields, claimed coverage or the optional missing-tie measure.
function sameInitialTiePublicKey(
  a: string | number,
  b: string | number,
): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b))
}
function compareInitialTiePublicKeys(
  a: string | number,
  b: string | number,
): number {
  if (typeof a !== typeof b) return typeof a === `string` ? -1 : 1
  if (sameInitialTiePublicKey(a, b)) return 0
  if (Number.isNaN(a)) return 1
  if (Number.isNaN(b)) return -1
  return a < b ? -1 : 1
}

// Pair-key format remains implementation freedom. A complete post-target
// public reference supplies only opaque key identity, not ordering or truth.
// Authored rows and the stable-key comparison independently compute the window.
function referenceInitialTieWindowForKeys(
  rows: ReadonlyArray<Row>,
  width: number,
  direction: Scenario[`direction`],
  keys: ReadonlyMap<number, string | number>,
  markerIds?: ReadonlySet<number>,
): Array<Row> {
  return rows
    .filter((row) => row.eligible && (!markerIds || markerIds.has(row.id)))
    .sort(
      (a, b) =>
        (direction === `asc` ? a.rank - b.rank : b.rank - a.rank) ||
        compareInitialTiePublicKeys(keys.get(a.id)!, keys.get(b.id)!),
    )
    .slice(0, width)
    .map(copiedRow)
}
function referenceInitialTieWindow(
  history: InitialTieHistory,
  keys: ReadonlyMap<number, string | number>,
): Array<Row> {
  return referenceInitialTieWindowForKeys(
    initialTieRows(history),
    history.width,
    history.direction,
    keys,
  )
}

const initialTieRoutes = ([`collection`, `effect`] as const).flatMap(
  (consumer) =>
    ([`asc`, `desc`] as const).flatMap((direction) =>
      ([1, 2] as const).flatMap((width) =>
        ([`literal true`, `promise`] as const).map((response) => ({
          consumer,
          direction,
          width,
          response,
        })),
      ),
    ),
)
const initialTieState = (
  h: Pick<InitialTieHistory, `consumer` | `direction` | `width` | `response`>,
) =>
  `${h.consumer} ${h.direction} width ${h.width} ${h.response} complete initial tie receiver`
const initialTieConstructions = initialTieRoutes.map((route) => ({
  name: initialTieState(route),
  enters: [initialTieState(route)],
  build: (base: InitialTieHistory): InitialTieHistory => ({
    ...base,
    ...route,
    geometry: `after rejected prefix`,
    permutation: `descending public key`,
    membership: `both tied eligible`,
  }),
}))
const initialTieMissingMeasure = `a complete finite reply left an earlier eligible equal-order key unapplied`
const initialTiePositive: InitialTieHistory = {
  consumer: `collection`,
  direction: `asc`,
  width: 1,
  response: `literal true`,
  geometry: `after rejected prefix`,
  permutation: `ascending public key`,
  membership: `both tied eligible`,
  keyBase: 2,
  keyGap: 1,
}
const initialTieWidthOne = initialTieConstructions.find(
  (entry) =>
    entry.name ===
    initialTieState({
      consumer: `collection`,
      direction: `asc`,
      width: 1,
      response: `literal true`,
    }),
)!
const initialTieWidthTwo = initialTieConstructions.find(
  (entry) =>
    entry.name ===
    initialTieState({
      consumer: `collection`,
      direction: `asc`,
      width: 2,
      response: `literal true`,
    }),
)!
const initialTieEffectWidthTwo = initialTieConstructions.find(
  (entry) =>
    entry.name ===
    initialTieState({
      consumer: `effect`,
      direction: `asc`,
      width: 2,
      response: `literal true`,
    }),
)!
const initialTieEmptyState = `complete empty authored initial window received`
// Empty output is a legal neighbor, including a Collection with no changes to
// publish. Enter it constructively instead of depending on a random mask draw.
const initialTieEmptyConstruction = {
  name: initialTieEmptyState,
  enters: [initialTieWidthOne.name, initialTieEmptyState],
  build: (base: InitialTieHistory): InitialTieHistory => ({
    ...initialTieWidthOne.build(base),
    membership: `neither tied eligible`,
  }),
}

oracleProperty({
  id: `ordered-work.initial-tie-prefix`,
  law: {
    statement: `A conforming ordered source may permute an equal-order leading tie within a complete finite reply; the completed initial public window still equals the full authored filter, sort and window result.`,
    authority: `LoadSubsetOptions/CursorExpressions; ordered-subset-fulfillment-2026-11-24; ARCHITECTURE.md Ordered requests, continuation, and recovery, Nested materialization and Atomic window publication.`,
    limits: `Four numeric authored roles with original keys1..45, eager joined eligibility, widths one/two, both directions and native Collection/Effect receivers. A post-freeze reference on the same receiver supplies only validated opaque pair keys; authored values and independent rank/key comparison supply expected windows. Collection attached/callback/settled cuts and Effect callback-visible input membership are distinct. The cursor provider honors all actual received numeric order terms before its tie permutation. No key encoding, reference-order, new Work quota, overlap restriction or optimistic-model rule.`,
  },
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
    'src/query/effect.ts',
    'src/query/live-query-collection.ts',
  ],
  histories: {
    arbitrary: initialTieArbitrary,
    runs: 8,
    fixedSeeds: [20261203],
    states: [...initialTieRoutes.map(initialTieState), initialTieEmptyState],
    constructed: [...initialTieConstructions, initialTieEmptyConstruction],
    bases: 5,
    measured: [initialTieMissingMeasure],
    fixed: [
      {
        name: `provider ties align with public keys`,
        history: initialTiePositive,
      },
      {
        name: `complete whole-source tie`,
        history: {
          ...initialTiePositive,
          geometry: `whole source tie`,
          permutation: `descending public key`,
        },
      },
      {
        name: `empty authored initial window`,
        history: { ...initialTiePositive, membership: `neither tied eligible` },
      },
    ],
  },
  resolve: (history) => ({ history }),
  model: (plan, observations) => {
    const keys = (
      observations.find(
        (entry) => entry.checkpoint === `initial tie public key reference`,
      )?.value as
        | {
            keys: Array<InitialTieKeyInput>
          }
        | undefined
    )?.keys
    return {
      judgment: recordedComparison(plan, observations),
      keys,
      rows: keys
        ? referenceInitialTieWindow(
            plan.history,
            new Map(keys.map(({ id, key }) => [id, key])),
          )
        : undefined,
    }
  },
  driver: async (plan, observe) => {
    const receiving = {
      entered: false,
      supplied: false,
      settled: false,
      received: false,
      receivedEmpty: false,
      missingTieMeasured: false,
    }
    let referenceStarted = false
    const returned = new Set<string>()
    const entries = new ProviderEntryProbe(
      (checkpoint, value) => {
        observe(checkpoint, value)
        if (referenceStarted) return
        receiving.entered ||= checkpoint === `actual root adapter entry`
        receiving.supplied ||= checkpoint === `authored complete root answer`
        if (checkpoint === `selected initial provider cut`)
          receiving.settled ||= (value as { kind: string }).kind === `settled`
      },
      { distinct: false },
    )
    // Entry facts remain diagnostic in the new geometry. The old B property's
    // exact-demand/per-row rules and all16 constructions remain unchanged.
    const fixtureObserve = (checkpoint: string, value: unknown) => {
      observe(checkpoint, value)
      if (
        checkpoint === `initial tie phase` &&
        (value as { phase: string }).phase === `reference`
      )
        referenceStarted = true
      if (
        checkpoint === `initial tie answer actually returned` &&
        (value as { phase: string }).phase === `target`
      )
        returned.add((value as { kind: string }).kind)
      if (checkpoint === `initial tie missing eligible ordered tie`)
        receiving.missingTieMeasured ||= (
          value as { earlierEligibleTieMissing: boolean }
        ).earlierEligibleTieMissing
    }
    observe(`initial tie authored history`, plan.history)
    observe(`initial tie phase`, { phase: `target` })
    await observeComparison(plan, observe, async () => {
      const result = await observeConsumer(
        plan.history.consumer,
        {
          middleCount: 2,
          middleEligible: false,
          lastEligible: true,
          tied: true,
          direction: plan.history.direction,
        },
        `two-alias`,
        false,
        false,
        `indexed`,
        entries,
        {
          rows: initialTieRows(plan.history),
          width: plan.history.width,
          permutation: plan.history.permutation,
          response: plan.history.response,
          observe: fixtureObserve,
        },
      )
      receiving.received = true
      receiving.receivedEmpty =
        result.rows.length === 0 && result.errors.length === 0 && result.live
      // The receiver copied and recorded these target facts before its key
      // reference tail. Receiving reach requires that reference to succeed too.
    })
    // Receiving minima do not mandate a particular acquisition strategy. A
    // complete full-source first read may avoid the optional finite-tie fact.
    if (
      receiving.received &&
      receiving.entered &&
      receiving.supplied &&
      receiving.settled &&
      returned.has(plan.history.response)
    ) {
      observe(`reach`, initialTieState(plan.history))
      if (
        plan.history.membership === `neither tied eligible` &&
        receiving.receivedEmpty
      )
        observe(`reach`, initialTieEmptyState)
    }
    if (receiving.missingTieMeasured) observe(`reach`, initialTieMissingMeasure)
  },
  check: (plan, observations, expected) => {
    if (expected.judgment.kind === `violation`) return expected.judgment
    const reference = observations.find(
      (entry) => entry.checkpoint === `initial tie public key reference`,
    )?.value as
      | {
          rows: Array<Row>
          keys: Array<InitialTieKeyInput>
        }
      | undefined
    const authored = initialTieRows(plan.history)
    const eligibleRows = authored.filter(({ eligible }) => eligible)
    const byId = (rows: ReadonlyArray<Row>) =>
      [...rows].sort((a, b) => a.id - b.id)
    const invalidReference =
      !reference ||
      !expected.keys ||
      !isDeepStrictEqual(byId(reference.rows), byId(eligibleRows)) ||
      reference.keys.length !== eligibleRows.length ||
      new Set(reference.keys.map(({ id }) => id)).size !==
        eligibleRows.length ||
      new Set(reference.keys.map(({ key }) => key)).size !==
        eligibleRows.length ||
      reference.keys.some(
        ({ id, key }) =>
          !eligibleRows.some((row) => row.id === id) ||
          (typeof key !== `string` && typeof key !== `number`),
      )
    if (invalidReference)
      return {
        kind: `violation`,
        law: `initial tie public key input`,
        checkpoint: `initial tie public key reference`,
        difference: `The post-target public reference did not establish every authored eligible pair's distinct opaque key`,
      }
    const keys = new Map(expected.keys!.map(({ id, key }) => [id, key]))
    const wanted = expected.rows!
    const rows = observations.find(
      (entry) => entry.checkpoint === `completed initial tie rows`,
    )
    const sameWindow = (actual: unknown, expectedRows: ReadonlyArray<Row>) =>
      Array.isArray(actual) &&
      isDeepStrictEqual(
        plan.history.consumer === `effect` ? byId(actual) : actual,
        plan.history.consumer === `effect` ? byId(expectedRows) : expectedRows,
      )
    if (!sameWindow(rows?.value, wanted))
      return {
        kind: `violation`,
        law: `complete initial tie window`,
        checkpoint: `completed initial tie rows`,
        difference: `Expected ${JSON.stringify(wanted)}, observed ${JSON.stringify(rows?.value)}`,
      }
    const snapshots = observations.find(
      (entry) => entry.checkpoint === `initial tie public snapshots`,
    )?.value as
      | {
          consumer: `collection` | `effect`
          synchronous: boolean
          cuts: Array<InitialTiePublicCut>
        }
      | undefined
    const publicationViolation = (difference: string) => ({
      kind: `violation` as const,
      law: `complete initial tie publication`,
      checkpoint: `initial tie public snapshots`,
      difference,
    })
    if (
      !snapshots ||
      !Array.isArray(snapshots.cuts) ||
      !snapshots.cuts.some(({ cut }) => cut === `settled`) ||
      (plan.history.consumer === `collection` &&
        !snapshots.cuts.some(({ cut }) => cut === `attached`))
    )
      return publicationViolation(
        `A required attached or settled public snapshot was not recorded`,
      )
    let complete = wanted.length === 0
    for (const cut of snapshots.cuts) {
      if (cut.phase !== `target`)
        return publicationViolation(
          `Reference work entered the frozen target trace`,
        )
      if (
        cut.keys.length !== cut.rows.length ||
        new Set(cut.keys.map(({ id }) => id)).size !== cut.rows.length ||
        cut.keys.some(
          ({ id, key }) =>
            !cut.rows.some((row) => row.id === id) ||
            !keys.has(id) ||
            !sameInitialTiePublicKey(keys.get(id)!, key),
        )
      )
        return publicationViolation(
          `A target public key differs from its same-receiver reference identity`,
        )
      if (snapshots.consumer === `collection`) {
        // Every nonempty startup read is already atomic. An attached complete
        // read forbids a later empty callback even if no earlier callback ran.
        const owesComplete =
          complete ||
          cut.rows.length > 0 ||
          cut.cut === `settled` ||
          (cut.cut === `attached` && snapshots.synchronous)
        if (owesComplete && !sameWindow(cut.rows, wanted))
          return publicationViolation(
            `A public Collection read differs from its complete initial window`,
          )
        if (cut.cut === `attached` && snapshots.synchronous && !cut.ready)
          return publicationViolation(
            `Literal-true initial acquisition did not reach the synchronous readiness cut`,
          )
        complete ||= sameWindow(cut.rows, wanted)
      } else {
        // Ordinary startup may replace membership. Its expected value comes
        // from actual public inputs visible inside that callback, independently
        // validated against authored rows; Map/event iteration order is free.
        const validSource =
          new Set(cut.sourceRows.map(({ id }) => id)).size ===
            cut.sourceRows.length &&
          cut.sourceRows.every((row) =>
            authored.some((truth) => isDeepStrictEqual(row, truth)),
          )
        const validMarkers =
          new Set(cut.markerRows.map(({ id }) => id)).size ===
            cut.markerRows.length &&
          cut.markerRows.every(
            (row) =>
              row.id === row.rowId &&
              eligibleRows.some(({ id }) => id === row.id),
          )
        if (!validSource || !validMarkers)
          return publicationViolation(
            `An Effect callback's public input facts contradict authored truth`,
          )
        const current = referenceInitialTieWindowForKeys(
          cut.sourceRows,
          plan.history.width,
          plan.history.direction,
          keys,
          new Set(cut.markerRows.map(({ rowId }) => rowId)),
        )
        if (!sameWindow(cut.rows, current))
          return publicationViolation(
            `An Effect callback differs from its validated publicly visible inputs`,
          )
      }
    }
    const health = observations.find(
      (entry) => entry.checkpoint === `completed initial tie health`,
    )?.value as { errors: Array<string>; live: boolean } | undefined
    if (!health || health.errors.length > 0 || !health.live)
      return {
        kind: `violation`,
        law: `initial tie consumer health`,
        checkpoint: `completed initial tie health`,
        difference: `Expected a live consumer without errors, observed ${JSON.stringify(health)}`,
      }
    if (
      !observations.some(
        (entry) =>
          entry.checkpoint === `reach` &&
          entry.value === initialTieState(plan.history),
      )
    )
      return {
        kind: `violation`,
        law: `constructed receiving reach`,
        checkpoint: `reach`,
        difference: `No actual complete initial-tie receiver for ${initialTieState(plan.history)}`,
      }
    if (
      plan.history.membership === `neither tied eligible` &&
      !observations.some(
        (entry) =>
          entry.checkpoint === `reach` && entry.value === initialTieEmptyState,
      )
    )
      return {
        kind: `violation`,
        law: `constructed receiving reach`,
        checkpoint: `reach`,
        difference: `No actual complete empty initial-tie receiver`,
      }
    return { kind: `pass` }
  },
  calibrations: [
    ...[initialTieWidthOne, initialTieWidthTwo].map(({ name }) => ({
      name: `rejects a missing earlier eligible tie key in ${name}`,
      history: { constructed: name },
      law: `complete initial tie window`,
      corrupt: (
        trace: ReadonlyArray<Observation>,
        plan: { history: InitialTieHistory },
      ) => {
        const lower = plan.history.keyBase
        const keyInput = trace.find(
          (entry) => entry.checkpoint === `initial tie public key reference`,
        )?.value as { keys: Array<InitialTieKeyInput> }
        const correct = referenceInitialTieWindow(
          plan.history,
          new Map(keyInput.keys.map(({ id, key }) => [id, key])),
        )
        const omitted = correct[0]?.id ?? lower
        const wrong = correct.filter(({ id }) => id !== omitted)
        if (plan.history.width === 1)
          wrong.push(
            initialTieRows(plan.history).find(
              (row) => row.eligible && row.id !== omitted,
            )!,
          )
        // The wrong public result wins over a simultaneously absent receiving
        // label, calibrating result-before-reach judgment with the same model.
        return trace
          .filter((entry) => entry.checkpoint !== `reach`)
          .map((entry) =>
            entry.checkpoint === `completed initial tie rows`
              ? { ...entry, value: wrong }
              : entry,
          )
      },
    })),
    {
      name: `rejects an earlier wrong-key public window even when final rows are correct`,
      history: { constructed: initialTieWidthOne.name },
      law: `complete initial tie publication`,
      corrupt: (trace, plan) => {
        const keyInput = trace.find(
          (entry) => entry.checkpoint === `initial tie public key reference`,
        )?.value as { keys: Array<InitialTieKeyInput> }
        const correct = referenceInitialTieWindow(
          plan.history,
          new Map(keyInput.keys.map(({ id, key }) => [id, key])),
        )
        const wrong = initialTieRows(plan.history).find(
          (row) => row.eligible && row.id !== correct[0]!.id,
        )!
        return trace.map((entry) => {
          if (entry.checkpoint !== `initial tie public snapshots`) return entry
          const value = entry.value as {
            consumer: `collection`
            cuts: Array<InitialTiePublicCut>
          }
          return {
            ...entry,
            value: {
              ...value,
              cuts: value.cuts.map((cut) =>
                cut.cut === `attached` ? { ...cut, rows: [wrong] } : cut,
              ),
            },
          }
        })
      },
    },
    ...[`missing attached snapshot`, `empty after complete`].map(
      (corruption) => ({
        name: `rejects ${corruption} for a nonempty initial Collection window`,
        history: { constructed: initialTieWidthOne.name },
        law: `complete initial tie publication`,
        corrupt: (trace: ReadonlyArray<Observation>) => {
          return trace.map((entry) => {
            if (entry.checkpoint !== `initial tie public snapshots`)
              return entry
            const value = entry.value as {
              consumer: `collection`
              cuts: Array<InitialTiePublicCut>
            }
            const attached = value.cuts.find(({ cut }) => cut === `attached`)!
            const cuts =
              corruption === `missing attached snapshot`
                ? value.cuts.filter(({ cut }) => cut !== `attached`)
                : [
                    attached,
                    { ...attached, cut: `callback`, rows: [] },
                    ...value.cuts.filter(({ cut }) => cut !== `attached`),
                  ]
            return { ...entry, value: { ...value, cuts } }
          })
        },
      }),
    ),
    {
      name: `rejects an Effect callback unsupported by its public inputs`,
      history: { constructed: initialTieEffectWidthTwo.name },
      law: `complete initial tie publication`,
      corrupt: (trace) => {
        return trace.map((entry) => {
          if (entry.checkpoint !== `initial tie public snapshots`) return entry
          const value = entry.value as {
            consumer: `effect`
            cuts: Array<InitialTiePublicCut>
          }
          const settled = value.cuts.find(({ cut }) => cut === `settled`)!
          return {
            ...entry,
            value: {
              ...value,
              cuts: [...value.cuts, { ...settled, cut: `callback`, rows: [] }],
            },
          }
        })
      },
    },
    {
      name: `rejects a missing complete empty receiving state`,
      history: { constructed: initialTieEmptyState },
      law: `constructed receiving reach`,
      corrupt: (trace) =>
        trace.filter(
          (entry) =>
            entry.checkpoint !== `reach` ||
            entry.value !== initialTieEmptyState,
        ),
    },
    ...initialTieConstructions.map(({ name }) => ({
      name: `rejects missing initial-tie receiving route ${name}`,
      history: { constructed: name },
      law: `constructed receiving reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) => entry.checkpoint !== `reach` || entry.value !== name,
        ),
    })),
  ],
  timeout: 30_000,
})

/**
 * A real on-demand marker source can reject two or more distinct root ranks
 * before the second eligible endpoint. Both sources answer their received scope
 * completely. The same authored filter/sort/window and general root-entry bound
 * apply; an early full-source answer remains legal. This strengthens receiving
 * histories, not the product contract or the underfilled quota domain.
 */
const joinedContinuationArbitrary = fc.record({
  middleCount: fc.integer({ min: 2, max: 4 }),
  consumer: fc.constantFrom(`collection` as const, `effect` as const),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
})
type JoinedContinuationHistory =
  typeof joinedContinuationArbitrary extends fc.Arbitrary<infer H> ? H : never
const joinedContinuationRoutes = ([`collection`, `effect`] as const).flatMap(
  (consumer) =>
    ([`asc`, `desc`] as const).map((direction) => ({
      consumer,
      direction,
    })),
)
const joinedContinuationConstructions = joinedContinuationRoutes.map(
  (route) => ({
    name: joinedContinuationState(route),
    enters: [joinedContinuationState(route)],
    build: (base: JoinedContinuationHistory): JoinedContinuationHistory => ({
      ...base,
      ...route,
    }),
  }),
)

oracleProperty({
  id: `ordered-work.fixed-source-joined-continuation`,
  law: {
    statement: `Fixed-source initial acquisition with on-demand joined eligibility settles the independently recomputed complete ordered window after its reachable root and marker answers apply and fulfill, within the existing general root-entry Work bound.`,
    authority: `ordered-work.fixed-source-provider-entry's complete far-eligible window and general 3*N+2 request bound; ARCHITECTURE.md Ordered requests, continuation, and recovery, Atomic window publication and Initial readiness; normative laws 7, 9 and 10.`,
    limits: `Controlled core Collection/Effect receivers with native numeric rank indexes, width two, distinct ranks, two eligible endpoints and two through four rejected middle rows. Marker adapter entries do not count toward root Work. No required cursor, page shape, request strategy, exact first-page count, overlap, mutation, move, replay, transport, external provider or real-host claim. Eager/full-source alternatives remain legal.`,
  },
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
    'src/query/effect.ts',
    'src/query/live-query-collection.ts',
  ],
  histories: {
    arbitrary: joinedContinuationArbitrary,
    runs: 8,
    fixedSeeds: [20261203],
    bases: 5,
    states: joinedContinuationRoutes.map(joinedContinuationState),
    constructed: joinedContinuationConstructions,
  },
  resolve: (history): ProviderEntryPlan => ({
    history: { ...history, tied: false, lastEligible: true },
    joinedContinuation: true,
  }),
  model: modelProviderEntry,
  driver: receiveProviderEntry,
  check: checkProviderEntry,
  calibrations: [
    ...[
      [`joined marker adapter answer fulfilled`],
      [
        `joined marker answer applied`,
        `joined marker adapter answer fulfilled`,
      ],
    ].map((checkpoints) => ({
      name: `rejects joined facts established after the actual comparison cut: ${checkpoints.join(` and `)}`,
      history: { constructed: joinedContinuationConstructions[0]!.name },
      law: `joined receiving evidence`,
      corrupt: (trace: ReadonlyArray<Observation>) => {
        const moved = trace.filter((entry) =>
          checkpoints.includes(entry.checkpoint),
        )
        const kept = trace.filter(
          (entry) => !checkpoints.includes(entry.checkpoint),
        )
        const cut = kept.findIndex(
          (entry) =>
            entry.checkpoint === `joined continuation comparison input frozen`,
        )
        return [...kept.slice(0, cut + 1), ...moved, ...kept.slice(cut + 1)]
      },
    })),
    {
      name: `rejects missing far eligible rows with legal root work`,
      history: { constructed: joinedContinuationConstructions[0]!.name },
      law: `complete fixed-source window`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `completed root consumer rows`
            ? { ...entry, value: (entry.value as Array<Row>).slice(0, 1) }
            : entry,
        ),
    },
    {
      name: `rejects a stopped joined receiver with correct rows`,
      history: { constructed: joinedContinuationConstructions[0]!.name },
      law: `fixed-source consumer health`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `completed root consumer health`
            ? { ...entry, value: { errors: [], live: false } }
            : entry,
        ),
    },
    ...joinedContinuationConstructions.map(({ name }) => ({
      name: `rejects missing joined receiving state ${name}`,
      history: { constructed: name },
      law: `constructed receiving reach`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          (entry) => entry.checkpoint !== `reach` || entry.value !== name,
        ),
    })),
    ...[
      `joined continuation native root index`,
      `joined continuation comparison input frozen`,
      `root answer commit receipt`,
      `complete root answer applied`,
      `joined marker adapter entry`,
      `joined marker complete answer`,
      `joined marker commit receipt`,
      `joined marker answer applied`,
      `joined marker adapter answer fulfilled`,
    ].map((checkpoint) => ({
      name: `rejects missing actual joined premise ${checkpoint}`,
      history: { constructed: joinedContinuationConstructions[0]!.name },
      law: `joined receiving evidence`,
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter((entry) => entry.checkpoint !== checkpoint),
    })),
  ],
  timeout: 30_000,
})

// --- Eager intra-prefix leading-order update stability ---
// On an eager indexed ordered live query (sourceHoldsAllRows), every row is
// already local. Once a finite prefix boundary is settled, an authoritative
// update whose old and new leading sort values stay strictly before that
// boundary preserves prefix coverage without local repair reads (Law 12).
// Boundary-crossing updates, boundary-row moves, and in-window deletes still
// trigger local repair and match the independent array-sort reference model.
type EagerOrdIssue = {
  id: number
  status: `open` | `closed`
  createdAt: number
  tie: number
}
type EagerOrdComment = {
  id: number
  issueId: number
  createdAt: number
}
type EagerOrdStep =
  | { kind: `intraPrefixUpward`; rank: number; delta: number }
  | { kind: `intraPrefixDownward`; rank: number }
  | { kind: `boundaryCrossing`; rank: number; lowCreatedAt: number }
  | { kind: `inWindowDelete`; rank: number }
  | { kind: `boundaryRowMove`; lowCreatedAt: number }

type EagerOrdPlan = {
  rowCount: number
  multiColumn: boolean
  steps: Array<EagerOrdStep>
}

type EagerOrdStepObs = {
  stepIndex: number
  kind: EagerOrdStep[`kind`]
  snapshotCalls: number
  window: Array<{ id: number; createdAt: number; comments: Array<number> }>
}

type EagerOrdStepExp = {
  kind: EagerOrdStep[`kind`]
  expectZeroSnapshots: boolean
  expectRepairSnapshots: boolean
  window: Array<{ id: number; createdAt: number; comments: Array<number> }>
}

const eagerOrdStepArb: fc.Arbitrary<EagerOrdStep> = fc.oneof(
  fc.record({
    kind: fc.constant(`intraPrefixUpward` as const),
    rank: fc.integer({ min: 0, max: 4 }),
    delta: fc.integer({ min: 1, max: 5 }),
  }),
  fc.record({
    kind: fc.constant(`intraPrefixDownward` as const),
    rank: fc.integer({ min: 0, max: 3 }),
  }),
  fc.record({
    kind: fc.constant(`boundaryCrossing` as const),
    rank: fc.integer({ min: 0, max: 4 }),
    lowCreatedAt: fc.integer({ min: 1, max: 15 }),
  }),
  fc.record({
    kind: fc.constant(`inWindowDelete` as const),
    rank: fc.integer({ min: 0, max: 4 }),
  }),
  fc.record({
    kind: fc.constant(`boundaryRowMove` as const),
    lowCreatedAt: fc.integer({ min: 1, max: 15 }),
  }),
)

const eagerOrdPlanArb: fc.Arbitrary<EagerOrdPlan> = fc.record({
  rowCount: fc.integer({ min: 50, max: 90 }),
  multiColumn: fc.boolean(),
  steps: fc.array(eagerOrdStepArb, { minLength: 1, maxLength: 6 }),
})

const EAGER_ORD_WINDOW = 10

function sortEagerOrd(
  rows: Iterable<EagerOrdIssue>,
  multiColumn: boolean,
): Array<EagerOrdIssue> {
  return [...rows]
    .filter((r) => r.status === `open`)
    .sort((a, b) => {
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt
      if (multiColumn && a.tie !== b.tie) return a.tie - b.tie
      return a.id - b.id
    })
}

function modelEagerOrderedUpdates(plan: EagerOrdPlan): Array<EagerOrdStepExp> {
  const issues = new Map<number, EagerOrdIssue>()
  for (let i = 1; i <= plan.rowCount; i++) {
    issues.set(i, {
      id: i,
      status: i % 3 === 0 ? `closed` : `open`,
      createdAt: i * 10,
      tie: (i * 7) % 5,
    })
  }
  const projectWindow = () =>
    sortEagerOrd(issues.values(), plan.multiColumn)
      .slice(0, EAGER_ORD_WINDOW)
      .map((r) => ({ id: r.id, createdAt: r.createdAt, comments: [r.id] }))

  const expected: Array<EagerOrdStepExp> = []
  for (const step of plan.steps) {
    const sortedOpen = sortEagerOrd(issues.values(), plan.multiColumn)
    if (sortedOpen.length <= EAGER_ORD_WINDOW + 2) break
    const boundaryRow = sortedOpen[EAGER_ORD_WINDOW - 1]!
    const boundaryCreatedAt = boundaryRow.createdAt

    if (step.kind === `intraPrefixUpward`) {
      const target = sortedOpen[step.rank % (EAGER_ORD_WINDOW - 2)]!
      const strictlyInside = target.createdAt > boundaryCreatedAt
      const nextCreatedAt = strictlyInside
        ? target.createdAt + step.delta
        : sortedOpen[0]!.createdAt + step.delta
      issues.set(target.id, { ...target, createdAt: nextCreatedAt })
      expected.push({
        kind: step.kind,
        expectZeroSnapshots: strictlyInside,
        expectRepairSnapshots: false,
        window: projectWindow(),
      })
    } else if (step.kind === `intraPrefixDownward`) {
      const target = sortedOpen[step.rank % (EAGER_ORD_WINDOW - 3)]!
      const strictlyInside = target.createdAt > boundaryCreatedAt + 1
      const nextCreatedAt = strictlyInside
        ? boundaryCreatedAt + 1
        : target.createdAt + 1
      issues.set(target.id, { ...target, createdAt: nextCreatedAt })
      expected.push({
        kind: step.kind,
        expectZeroSnapshots: strictlyInside,
        expectRepairSnapshots: false,
        window: projectWindow(),
      })
    } else if (step.kind === `boundaryCrossing`) {
      const target = sortedOpen[step.rank % (EAGER_ORD_WINDOW - 2)]!
      issues.set(target.id, { ...target, createdAt: step.lowCreatedAt })
      expected.push({
        kind: step.kind,
        expectZeroSnapshots: false,
        expectRepairSnapshots: true,
        window: projectWindow(),
      })
    } else if (step.kind === `inWindowDelete`) {
      const target = sortedOpen[step.rank % (EAGER_ORD_WINDOW - 2)]!
      issues.delete(target.id)
      expected.push({
        kind: step.kind,
        expectZeroSnapshots: false,
        expectRepairSnapshots: true,
        window: projectWindow(),
      })
    } else {
      issues.set(boundaryRow.id, {
        ...boundaryRow,
        createdAt: step.lowCreatedAt,
      })
      expected.push({
        kind: step.kind,
        expectZeroSnapshots: false,
        expectRepairSnapshots: true,
        window: projectWindow(),
      })
    }
  }
  return expected
}

async function driveEagerOrderedUpdates(
  plan: EagerOrdPlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  function makeManual<T extends object>(id: string, getKey: (r: T) => number) {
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

  const issues = makeManual<EagerOrdIssue>(
    `ow-eager-issues-${plan.rowCount}`,
    (r) => r.id,
  )
  const comments = makeManual<EagerOrdComment>(
    `ow-eager-comments-${plan.rowCount}`,
    (r) => r.id,
  )
  issues.createIndex((r) => r.status)
  issues.createIndex((r) => r.createdAt)
  comments.createIndex((r) => r.issueId)
  comments.createIndex((r) => r.createdAt)

  const liveIssues = new Map<number, EagerOrdIssue>()
  issues.utils.begin()
  comments.utils.begin()
  for (let i = 1; i <= plan.rowCount; i++) {
    const row: EagerOrdIssue = {
      id: i,
      status: i % 3 === 0 ? `closed` : `open`,
      createdAt: i * 10,
      tie: (i * 7) % 5,
    }
    liveIssues.set(i, row)
    issues.utils.write({ type: `insert`, value: row })
    comments.utils.write({
      type: `insert`,
      value: { id: i, issueId: i, createdAt: i },
    })
  }
  issues.utils.commit()
  issues.utils.markReady()
  comments.utils.commit()
  comments.utils.markReady()

  const query = createLiveQueryCollection((q) => {
    const base = q
      .from({ issue: issues })
      .where(({ issue }) => eq(issue.status, `open`))
      .orderBy(({ issue }) => issue.createdAt, `desc`)
    const ordered = plan.multiColumn
      ? base.orderBy(({ issue }) => issue.tie, `asc`)
      : base
    return ordered.limit(EAGER_ORD_WINDOW).select(({ issue }) => ({
      id: issue.id,
      createdAt: issue.createdAt,
      recentComments: include(
        q
          .from({ comment: comments })
          .where(({ comment }) => eq(comment.issueId, issue.id))
          .orderBy(({ comment }) => comment.createdAt, `desc`)
          .limit(2)
          .select(({ comment }) => ({ id: comment.id })),
      ),
    }))
  })

  try {
    await query.preload()
    await flushPromises()

    let snapshotCalls = 0
    const origSnap = issues.currentStateAsChanges.bind(issues)
    issues.currentStateAsChanges = (opts) => {
      snapshotCalls++
      return origSnap(opts)
    }

    for (let stepIndex = 0; stepIndex < plan.steps.length; stepIndex++) {
      const step = plan.steps[stepIndex]!
      const sortedOpen = sortEagerOrd(liveIssues.values(), plan.multiColumn)
      if (sortedOpen.length <= EAGER_ORD_WINDOW + 2) break
      const boundaryRow = sortedOpen[EAGER_ORD_WINDOW - 1]!
      const boundaryCreatedAt = boundaryRow.createdAt
      snapshotCalls = 0

      if (step.kind === `intraPrefixUpward`) {
        const target = sortedOpen[step.rank % (EAGER_ORD_WINDOW - 2)]!
        const strictlyInside = target.createdAt > boundaryCreatedAt
        const nextCreatedAt = strictlyInside
          ? target.createdAt + step.delta
          : sortedOpen[0]!.createdAt + step.delta
        const next: EagerOrdIssue = { ...target, createdAt: nextCreatedAt }
        liveIssues.set(target.id, next)
        issues.utils.begin()
        issues.utils.write({ type: `update`, value: next })
        issues.utils.commit()
        await flushPromises()
        if (strictlyInside) observe(`reach`, `eager intra-prefix upward update`)
        if (strictlyInside && plan.multiColumn) {
          observe(`reach`, `eager multi-column intra-prefix update`)
        }
      } else if (step.kind === `intraPrefixDownward`) {
        const target = sortedOpen[step.rank % (EAGER_ORD_WINDOW - 3)]!
        const strictlyInside = target.createdAt > boundaryCreatedAt + 1
        const nextCreatedAt = strictlyInside
          ? boundaryCreatedAt + 1
          : target.createdAt + 1
        const next: EagerOrdIssue = { ...target, createdAt: nextCreatedAt }
        liveIssues.set(target.id, next)
        issues.utils.begin()
        issues.utils.write({ type: `update`, value: next })
        issues.utils.commit()
        await flushPromises()
        if (strictlyInside)
          observe(`reach`, `eager intra-prefix downward update`)
      } else if (step.kind === `boundaryCrossing`) {
        const target = sortedOpen[step.rank % (EAGER_ORD_WINDOW - 2)]!
        const next: EagerOrdIssue = { ...target, createdAt: step.lowCreatedAt }
        liveIssues.set(target.id, next)
        issues.utils.begin()
        issues.utils.write({ type: `update`, value: next })
        issues.utils.commit()
        await flushPromises()
        observe(`reach`, `eager boundary-crossing update`)
      } else if (step.kind === `inWindowDelete`) {
        const target = sortedOpen[step.rank % (EAGER_ORD_WINDOW - 2)]!
        liveIssues.delete(target.id)
        issues.utils.begin()
        issues.utils.write({ type: `delete`, value: target })
        issues.utils.commit()
        await flushPromises()
        observe(`reach`, `eager in-window delete`)
      } else {
        const next: EagerOrdIssue = {
          ...boundaryRow,
          createdAt: step.lowCreatedAt,
        }
        liveIssues.set(boundaryRow.id, next)
        issues.utils.begin()
        issues.utils.write({ type: `update`, value: next })
        issues.utils.commit()
        await flushPromises()
        observe(`reach`, `eager boundary-row move`)
      }

      observe(`step`, {
        stepIndex,
        kind: step.kind,
        snapshotCalls,
        window: query.toArray.map((r) => ({
          id: r.id,
          createdAt: r.createdAt,
          comments: r.recentComments.toArray.map((c) => c.id),
        })),
      } satisfies EagerOrdStepObs)
    }
  } finally {
    await Promise.all([query.cleanup(), issues.cleanup(), comments.cleanup()])
  }
}

function checkEagerOrderedUpdates(
  _plan: EagerOrdPlan,
  trace: ReadonlyArray<Observation>,
  expected: Array<EagerOrdStepExp>,
): Verdict {
  const stepObs = trace
    .filter((entry) => entry.checkpoint === `step`)
    .map((entry) => entry.value as EagerOrdStepObs)
  const lenDiff = differs(
    `steps`,
    `eager ordered step count`,
    stepObs.length,
    expected.length,
  )
  if (lenDiff) return lenDiff
  for (let i = 0; i < expected.length; i++) {
    const actual = stepObs[i]!
    const exp = expected[i]!
    const winDiff = differs(
      `step[${i}].window`,
      `eager ordered window`,
      actual.window,
      exp.window,
    )
    if (winDiff) return winDiff
    if (exp.expectZeroSnapshots && actual.snapshotCalls !== 0) {
      return violation(
        `step[${i}].snapshotCalls`,
        `expected 0 source snapshot calls on ${exp.kind}, observed ${actual.snapshotCalls}`,
        `eager intra-prefix zero-repair work`,
      )
    }
    if (exp.expectRepairSnapshots && actual.snapshotCalls === 0) {
      return violation(
        `step[${i}].snapshotCalls`,
        `expected repair snapshot call(s) on ${exp.kind}, observed 0`,
        `eager ordered repair work`,
      )
    }
  }
  return pass
}

oracleProperty<EagerOrdPlan, Array<EagerOrdStepExp>, EagerOrdPlan>({
  id: `ordered-work.eager-intra-prefix-update`,
  law: {
    statement: `On an eager indexed ordered live query (including with correlated include() children and single- or multi-column order), authoritative updates whose old and new leading sort values stay strictly before the settled prefix boundary trigger zero source snapshot repair reads while preserving exact top-K output; boundary-crossing updates, boundary-row moves, and in-window deletes still repair and match the independent array-sort reference model.`,
    authority: `packages/db/src/query/live/ARCHITECTURE.md Law 12 (Work) and docs/contributing/oracle-reviews/2026-11-25-ordered-sort-invalidation.md, approved by maintainer (2026-12-14).`,
    limits: `Eager indexed BTreeIndex collections of 50..90 rows with desc createdAt orderBy, optional secondary tie column, limit(10), and correlated include(); on-demand sources intentionally retain bounded repair.`,
  },
  owns: [`src/query/live/ordered-source-loader.ts`],
  histories: {
    arbitrary: eagerOrdPlanArb,
    runs: 30,
    fixedSeeds: [20261214],
    states: [
      `eager intra-prefix upward update`,
      `eager intra-prefix downward update`,
      `eager multi-column intra-prefix update`,
      `eager boundary-crossing update`,
      `eager in-window delete`,
      `eager boundary-row move`,
    ],
    constructed: [
      {
        name: `single-column intra-prefix upward/downward, crossing, boundary move, and delete`,
        enters: [
          `eager intra-prefix upward update`,
          `eager intra-prefix downward update`,
          `eager boundary-crossing update`,
          `eager boundary-row move`,
          `eager in-window delete`,
        ],
        build: (base): EagerOrdPlan => ({
          ...base,
          multiColumn: false,
          steps: [
            { kind: `intraPrefixUpward`, rank: 0, delta: 2 },
            { kind: `intraPrefixDownward`, rank: 1 },
            { kind: `boundaryCrossing`, rank: 0, lowCreatedAt: 5 },
            { kind: `boundaryRowMove`, lowCreatedAt: 4 },
            { kind: `inWindowDelete`, rank: 0 },
          ],
        }),
      },
      {
        name: `multi-column intra-prefix update`,
        enters: [`eager multi-column intra-prefix update`],
        build: (base): EagerOrdPlan => ({
          ...base,
          multiColumn: true,
          steps: [
            { kind: `intraPrefixUpward`, rank: 0, delta: 3 },
            { kind: `boundaryCrossing`, rank: 1, lowCreatedAt: 5 },
          ],
        }),
      },
    ],
  },
  resolve: (plan) => plan,
  model: modelEagerOrderedUpdates,
  driver: driveEagerOrderedUpdates,
  check: checkEagerOrderedUpdates,
  calibrations: [
    {
      name: `rejects wrong top-K window output`,
      history: {
        constructed: `single-column intra-prefix upward/downward, crossing, boundary move, and delete`,
      },
      law: `eager ordered window`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `step` &&
          (entry.value as EagerOrdStepObs).stepIndex === 0
            ? {
                ...entry,
                value: {
                  ...(entry.value as EagerOrdStepObs),
                  window: (entry.value as EagerOrdStepObs).window.slice(1),
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects unnecessary repair snapshots on eager intra-prefix update`,
      history: {
        constructed: `single-column intra-prefix upward/downward, crossing, boundary move, and delete`,
      },
      law: `eager intra-prefix zero-repair work`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `step` &&
          (entry.value as EagerOrdStepObs).stepIndex === 0
            ? {
                ...entry,
                value: {
                  ...(entry.value as EagerOrdStepObs),
                  snapshotCalls: 3,
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects missing repair snapshots on boundary-crossing update`,
      history: {
        constructed: `single-column intra-prefix upward/downward, crossing, boundary move, and delete`,
      },
      law: `eager ordered repair work`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `step` &&
          (entry.value as EagerOrdStepObs).stepIndex === 2
            ? {
                ...entry,
                value: {
                  ...(entry.value as EagerOrdStepObs),
                  snapshotCalls: 0,
                },
              }
            : entry,
        ),
    },
  ],
})

/**
 * Logical index combination (`and` / `or` in `src/utils/index-optimization.ts`)
 * must stay independent of conjunct order and avoid intermediate bucket copies:
 * intersecting a broad indexed conjunct (N rows) with a selective conjunct (S
 * rows) visits O(min(N, S)) keys regardless of order, and unioning K indexed
 * `eq` arms borrows each exact bucket directly instead of copying K sets.
 *
 * ```ts
 * and(gt(row.rank, 1), eq(row.sel, 1)) // → reads S keys, when all but one of N rows pass the range
 * and(eq(row.tenth, 0), lte(row.rank, 12)) // → reads 12 keys, when N / 10 rows pass the equality
 * collection.currentStateAsChanges({ where }) // → exactly the rows that pass both, in each case
 * ```
 *
 * A range has no bucket whose size an index can report, so the optimizer must
 * gather its keys to learn how many there are. An ordered window meets this
 * after a delete: it asks for the rows that tie its boundary, so the loader
 * joins that equality to the query's own filter. When the filter is itself an
 * `and`, its range is one level down.
 *
 * An optimizer that leaves the broad range unread returns candidates, not
 * matches: row 1 passes `sel = 1` and fails `rank > 1`. OptimizationResult
 * then requires `isExact: false`, and the caller tests each candidate. So this
 * oracle also reads the public snapshot, which must hold the matches only.
 * Leaving every range unread is wrong in the other direction: when the
 * range is the small side, the equality's keys are the broad read.
 */
type LogicalIndexWorkHistory = {
  kind: (typeof logicalIndexWorkStates)[number]
  broadCount: number
  selectiveCount: number
  orArms: number
}

type LogicalIndexWorkObs = {
  keys: Array<number>
  isExact: unknown
  rows: Array<number>
  setHasOps: number
  setAddOps: number
}

const logicalIndexWorkStates = [
  `and-broad-first`,
  `and-selective-first`,
  `and-range-first`,
  `and-range-last`,
  `and-nested-range`,
  `and-range-eighth`,
  `and-narrow-range`,
  `and-two-bounds`,
  `and-small-collection`,
  `or-eq-range`,
  `or-eq-arms`,
] as const

const logicalIndexWorkArb: fc.Arbitrary<LogicalIndexWorkHistory> = fc.record({
  kind: fc.constantFrom(...logicalIndexWorkStates),
  broadCount: fc.integer({ min: 150, max: 350 }),
  selectiveCount: fc.integer({ min: 2, max: 8 }),
  orArms: fc.integer({ min: 2, max: 5 }),
})

/**
 * The rows of one history, and how many of them pass `sel = 1`. An eighth is
 * the largest share that this oracle calls selective beside a broad range. The
 * narrow range needs an equality that is broad in rows and small in share, so
 * its collection is larger. In the small collection the equality passes 50
 * rows: few in number, but a seventh of the rows or more, so the range beside
 * it is still the side to read.
 */
function logicalIndexRows(history: LogicalIndexWorkHistory): {
  count: number
  selected: number
} {
  if (history.kind === `and-range-eighth`) {
    const selected = Math.floor(history.broadCount / 8)
    return { count: selected * 8, selected }
  }
  if (history.kind === `and-small-collection`) {
    return { count: history.broadCount, selected: 50 }
  }
  const larger =
    history.kind === `and-narrow-range` || history.kind === `and-two-bounds`
  return {
    count: history.broadCount * (larger ? 5 : 1),
    selected: history.selectiveCount,
  }
}

/**
 * The narrow range passes ids 1 to this bound. With two bounds it passes more
 * rows, so that a second read of the same range would show in the work.
 */
const narrowBound = (history: LogicalIndexWorkHistory) =>
  history.selectiveCount + (history.kind === `and-two-bounds` ? 65 : 10)

/**
 * Counts the Set and Map operations that an index-optimizer call performs.
 * A bucket borrowed from an index is a Map, so every way of reading one counts:
 * `has`, `add`, the iterator protocol (`for...of`, spread, `Array.from`),
 * `keys`, `values`, `entries`, and `forEach` callbacks. A copy of a borrowed
 * bucket therefore costs one yield per entry, whichever read it uses.
 */
function countSetOps<T>(fn: () => T): {
  result: T
  hasOps: number
  addOps: number
  yieldOps: number
} {
  let hasOps = 0
  let addOps = 0
  let yieldOps = 0
  const restore: Array<() => void> = []
  const patch = (
    target: object,
    name: PropertyKey,
    make: (original: (...args: Array<never>) => unknown) => unknown,
  ) => {
    const original = Object.getOwnPropertyDescriptor(target, name)!
    Object.defineProperty(target, name, {
      ...original,
      value: make(original.value as (...args: Array<never>) => unknown),
    })
    restore.push(() => Object.defineProperty(target, name, original))
  }
  const wrapIter = <U>(iter: IterableIterator<U>): IterableIterator<U> => {
    const next = iter.next.bind(iter)
    iter.next = () => {
      const res = next()
      if (!res.done) yieldOps++
      return res
    }
    return iter
  }
  for (const proto of [Map.prototype, Set.prototype]) {
    patch(
      proto,
      `has`,
      (original) =>
        function (this: unknown, ...args: Array<unknown>) {
          hasOps++
          return Reflect.apply(original, this, args)
        },
    )
    patch(
      proto,
      `forEach`,
      (original) =>
        function (this: unknown, cb: unknown, ...rest: Array<unknown>) {
          const counted = (...args: Array<unknown>) => {
            yieldOps++
            return Reflect.apply(
              cb as (...a: Array<unknown>) => unknown,
              rest[0],
              args,
            )
          }
          return Reflect.apply(original, this, [counted, ...rest])
        },
    )
  }
  patch(
    Set.prototype,
    `add`,
    (original) =>
      function (this: unknown, ...args: Array<unknown>) {
        addOps++
        return Reflect.apply(original, this, args)
      },
  )
  for (const proto of [Map.prototype, Set.prototype]) {
    for (const name of [Symbol.iterator, `keys`, `values`, `entries`]) {
      patch(
        proto,
        name,
        (original) =>
          function (this: object) {
            return wrapIter(
              Reflect.apply(original, this, []) as IterableIterator<unknown>,
            )
          },
      )
    }
  }
  try {
    return { result: fn(), hasOps, addOps, yieldOps }
  } finally {
    for (const undo of restore.reverse()) undo()
  }
}

/**
 * Runs one logical-index history and observes its matched keys and Set work.
 * With `copyBroadBucket`, the mutant driver copies the borrowed broad bucket
 * inside the counted call, as a `Array.from(bucket)` before the intersection
 * would. The calibration uses it to show the counter sees that copy.
 */
async function driveLogicalIndexWork(
  history: LogicalIndexWorkHistory,
  observe: (checkpoint: string, value: unknown) => void,
  copyBroadBucket: boolean,
): Promise<void> {
  observe(`reach`, history.kind)
  const col = createCollection(
    localOnlyCollectionOptions<
      {
        id: number
        broad: number
        sel: number
        arm: number
        rank: number
        tenth: number
      },
      number
    >({
      id: `logical-idx-${history.kind}-${history.broadCount}-${history.selectiveCount}`,
      getKey: (row) => row.id,
      defaultIndexType: BTreeIndex,
      autoIndex: `off`,
    }),
  )
  try {
    col.createIndex((r) => r.broad)
    col.createIndex((r) => r.sel)
    col.createIndex((r) => r.arm)
    col.createIndex((r) => r.rank)
    col.createIndex((r) => r.tenth)
    const { count, selected } = logicalIndexRows(history)
    const perArm = Math.floor(history.broadCount / (history.orArms + 1))
    const rows = Array.from({ length: count }, (_, i) => {
      const id = i + 1
      const arm = Math.floor(i / perArm)
      return {
        id,
        broad: 1,
        sel: id <= selected ? 1 : id + 100,
        arm,
        rank: id,
        tenth: id % 10,
      }
    })
    col.insert(rows)

    const broadEq = eq(new PropRef([`broad`]), new Value(1))
    const selEq = eq(new PropRef([`sel`]), new Value(1))
    const broadRange = gt(new PropRef([`rank`]), new Value(1))
    const narrowRange = lte(
      new PropRef([`rank`]),
      new Value(narrowBound(history)),
    )
    const orArmExprs = Array.from({ length: history.orArms }, (_, arm) =>
      eq(new PropRef([`arm`]), new Value(arm)),
    )
    const [firstOrArm, secondOrArm, ...restOrArms] = orArmExprs
    const expr = {
      'and-broad-first': and(broadEq, selEq),
      'and-selective-first': and(selEq, broadEq),
      'and-range-first': and(broadRange, selEq),
      'and-range-last': and(selEq, broadRange),
      'and-nested-range': and(and(broadEq, broadRange), selEq),
      'and-range-eighth': and(broadRange, selEq),
      'and-narrow-range': and(
        eq(new PropRef([`tenth`]), new Value(0)),
        narrowRange,
      ),
      'and-two-bounds': and(
        eq(new PropRef([`tenth`]), new Value(0)),
        broadRange,
        narrowRange,
      ),
      'and-small-collection': and(selEq, narrowRange),
      'or-eq-range': or(selEq, narrowRange),
      'or-eq-arms': or(firstOrArm!, secondOrArm!, ...restOrArms),
    }[history.kind]

    const {
      result,
      hasOps: setHasOps,
      addOps: setAddOps,
      yieldOps,
    } = countSetOps(() => {
      if (copyBroadBucket) {
        const broad = [...col.indexes.values()][0]!.lookup(`eq`, 1)
        Array.from(broad)
      }
      return optimizeExpressionWithIndexes(expr, col)
    })

    const keys = [...result.matchingKeys].sort((a, b) => a - b)
    // Mutate returned result Set and repeat lookup to verify zero internal bucket aliasing.
    result.matchingKeys.add(-999)
    result.matchingKeys.clear()
    const repeatKeys = [
      ...optimizeExpressionWithIndexes(expr, col).matchingKeys,
    ].sort((a, b) => a - b)
    observe(`result`, {
      keys: JSON.stringify(keys) === JSON.stringify(repeatKeys) ? keys : [-999],
      isExact: result.isExact,
      rows: col
        .currentStateAsChanges({ where: expr })!
        .map(({ key }) => key)
        .sort((a, b) => a - b),
      setHasOps: Math.max(setHasOps, yieldOps),
      setAddOps,
    } satisfies LogicalIndexWorkObs)
  } finally {
    await col.cleanup()
  }
}

oracleProperty<
  LogicalIndexWorkHistory,
  {
    rows: Array<number>
    maxKeys: number
    maxSetHasOps: number
    maxSetAddOps: number
  }
>({
  id: `ordered-work.logical-index-work`,
  law: {
    statement: `For every indexed AND intersection regardless of conjunct order, optimizeExpressionWithIndexes visits O(min bucket size) keys, and for every indexed OR of eq arms, unioning borrows exact buckets without copying intermediate Sets.`,
    authority: `AGENTS.md Algorithm Efficiency rule and src/utils/index-optimization.ts.`,
    limits: `Single-collection BTreeIndex lookups with 150..350 broad rows, 2..8 selective rows, and 2..5 OR equality arms. Beside a broad range, also a selective equality of exactly one row in eight; beside a range of 12..18 rows, an equality of one row in ten in 750..1750 rows, or of 50 rows in 150..350. Two bounds that leave 67..73 rows, beside an equality of 75..175 rows. OR of an equality and a range. A larger equality beside a broad range, and two ranges on different fields, carry no bound.`,
  },
  owns: [`src/utils/index-optimization.ts`],
  histories: {
    arbitrary: logicalIndexWorkArb,
    runs: 40,
    fixedSeeds: [20261214],
    states: logicalIndexWorkStates,
    constructed: [
      {
        name: `AND with broad conjunct first`,
        enters: [`and-broad-first`],
        build: (base) => ({
          ...base,
          kind: `and-broad-first`,
          broadCount: 300,
          selectiveCount: 3,
        }),
      },
      {
        name: `AND with selective conjunct first`,
        enters: [`and-selective-first`],
        build: (base) => ({
          ...base,
          kind: `and-selective-first`,
          broadCount: 300,
          selectiveCount: 3,
        }),
      },
      {
        name: `AND with a broad range first`,
        enters: [`and-range-first`],
        build: (base) => ({ ...base, kind: `and-range-first` }),
      },
      {
        name: `AND with a broad range last`,
        enters: [`and-range-last`],
        build: (base) => ({ ...base, kind: `and-range-last` }),
      },
      {
        name: `AND with a broad range in a nested AND`,
        enters: [`and-nested-range`],
        build: (base) => ({ ...base, kind: `and-nested-range` }),
      },
      {
        name: `AND of a broad range and one row in eight`,
        enters: [`and-range-eighth`],
        build: (base) => ({ ...base, kind: `and-range-eighth` }),
      },
      {
        name: `AND of a narrow range and a broad equality`,
        enters: [`and-narrow-range`],
        build: (base) => ({ ...base, kind: `and-narrow-range` }),
      },
      {
        name: `AND of two bounds on one field`,
        enters: [`and-two-bounds`],
        build: (base) => ({ ...base, kind: `and-two-bounds` }),
      },
      {
        name: `AND with a narrow range in a small collection`,
        enters: [`and-small-collection`],
        build: (base) => ({ ...base, kind: `and-small-collection` }),
      },
      {
        name: `OR of an equality and a range`,
        enters: [`or-eq-range`],
        build: (base) => ({ ...base, kind: `or-eq-range` }),
      },
      {
        name: `OR of equality arms`,
        enters: [`or-eq-arms`],
        build: (base) => ({
          ...base,
          kind: `or-eq-arms`,
          broadCount: 250,
          orArms: 4,
        }),
      },
    ],
  },
  model: (history) => {
    const ids = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i)
    if (history.kind === `or-eq-arms`) {
      const perArm = Math.floor(history.broadCount / (history.orArms + 1))
      const totalMatched = perArm * history.orArms
      return {
        rows: ids(1, totalMatched),
        maxKeys: totalMatched,
        maxSetHasOps: totalMatched + 20,
        // Without borrowing, each arm copies its bucket into a Set before
        // unionSets adds every key again (~2 * totalMatched adds).
        maxSetAddOps: totalMatched + 12,
      }
    }
    const { selected } = logicalIndexRows(history)
    const bound = narrowBound(history)
    if (history.kind === `or-eq-range`) {
      // Every row that passes the equality also passes the range, so the
      // union holds the range's rows once each. It reads the equality's
      // bucket in place, and gathers the range's keys before it joins them.
      return {
        rows: ids(1, bound),
        maxKeys: bound,
        maxSetHasOps: selected + bound * 2 + 12,
        maxSetAddOps: selected + bound * 2 + 8,
      }
    }
    // The smaller side of the AND bounds the read, never the broad one.
    const [rows, smaller] = (
      {
        'and-broad-first': [ids(1, selected), selected],
        'and-selective-first': [ids(1, selected), selected],
        // The broad range drops id 1.
        'and-range-first': [ids(2, selected), selected],
        'and-range-last': [ids(2, selected), selected],
        'and-nested-range': [ids(2, selected), selected],
        'and-range-eighth': [ids(2, selected), selected],
        'and-narrow-range': [[10], bound],
        'and-two-bounds': [ids(1, bound).filter((id) => id % 10 === 0), bound],
        'and-small-collection': [ids(1, bound), bound],
      } satisfies Record<string, [Array<number>, number]>
    )[history.kind]
    return {
      rows,
      maxKeys: smaller,
      maxSetHasOps: smaller * 4 + 12,
      // One read of the smaller side, and one fresh Set for the result.
      maxSetAddOps: smaller + rows.length + 8,
    }
  },
  driver: (history, observe) => driveLogicalIndexWork(history, observe, false),
  check: (_history, trace, expected) => {
    const entry = trace.find((item) => item.checkpoint === `result`)
    if (!entry) {
      return violation(`result`, `missing result`, `logical index keys`)
    }
    const actual = entry.value as LogicalIndexWorkObs
    // The snapshot tests every candidate of an inexact result, so it always
    // holds the matches. Candidates may exceed the matches only when the
    // result says so, and never exceed the smaller side.
    const rowDiff = differs(
      `result.rows`,
      `logical index rows`,
      actual.rows,
      expected.rows,
    )
    if (rowDiff) return rowDiff
    if (typeof actual.isExact !== `boolean`) {
      return violation(
        `result.isExact`,
        `expected a boolean, observed ${String(actual.isExact)}`,
        `logical index keys`,
      )
    }
    const keyDiff = differs(
      `result.keys`,
      `logical index keys`,
      actual.isExact
        ? actual.keys
        : actual.keys.filter((key) => expected.rows.includes(key)),
      expected.rows,
    )
    if (keyDiff) return keyDiff
    if (actual.keys.length > expected.maxKeys) {
      return violation(
        `result.keys`,
        `expected at most ${expected.maxKeys} candidates, observed ${actual.keys.length}`,
        `logical index keys`,
      )
    }
    if (actual.setHasOps > expected.maxSetHasOps) {
      return violation(
        `result.setHasOps`,
        `expected at most ${expected.maxSetHasOps} Set.has ops, observed ${actual.setHasOps}`,
        `logical index intersection work`,
      )
    }
    if (actual.setAddOps > expected.maxSetAddOps) {
      return violation(
        `result.setAddOps`,
        `expected at most ${expected.maxSetAddOps} Set.add ops, observed ${actual.setAddOps}`,
        `logical index union work`,
      )
    }
    return pass
  },
  calibrations: [
    {
      name: `rejects wrong matched keys`,
      history: { constructed: `AND with broad conjunct first` },
      law: `logical index keys`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: { ...(entry.value as LogicalIndexWorkObs), keys: [-1] },
              }
            : entry,
        ),
    },
    {
      name: `rejects a snapshot that keeps an unchecked candidate`,
      history: { constructed: `AND with a broad range first` },
      law: `logical index rows`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as LogicalIndexWorkObs),
                  rows: [1, ...(entry.value as LogicalIndexWorkObs).rows],
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects copying the borrowed broad bucket inside the AND work`,
      history: { constructed: `AND with broad conjunct first` },
      law: `logical index intersection work`,
      driver: (history, observe) =>
        driveLogicalIndexWork(history, observe, true),
    },
    {
      name: `rejects iterating broad bucket first in AND`,
      history: { constructed: `AND with broad conjunct first` },
      law: `logical index intersection work`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as LogicalIndexWorkObs),
                  setHasOps: 1000,
                },
              }
            : entry,
        ),
    },
    {
      name: `rejects copying intermediate buckets in OR`,
      history: { constructed: `OR of equality arms` },
      law: `logical index union work`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `result`
            ? {
                ...entry,
                value: {
                  ...(entry.value as LogicalIndexWorkObs),
                  setAddOps: 1000,
                },
              }
            : entry,
        ),
    },
  ],
})

/**
 * ## A foreign range value costs a scan only while it is stored
 *
 * This section owns the index-domain recovery of an unordered WHERE range
 * snapshot, `collection.currentStateAsChanges({ where: gt(row.value, c) })`,
 * over a `BasicIndex` or `BTreeIndex` on a numeric field. It owns the range
 * value domains in `src/indexes/base-index.ts` and the index methods that
 * keep them.
 *
 * ```ts
 * currentStateAsChanges({ where: gt(row.value, c) }) // → the rows the WHERE admits, always
 * // → reads no stored row, when every indexed value is a number
 * // → reads each stored row once, while any row holds a foreign value such as [c + 7]
 * // → reads no stored row again, once that row is deleted or updated to a number
 * index.build(collection.entries()) // → the same, after a rebuild
 * ```
 *
 * Why should one array in a numeric index cost anything after it is gone? A
 * value outside the operand's domain can sort apart from the numbers in the
 * index and still satisfy the WHERE, so a range lookup could omit it. The
 * IndexInterface says callers "must fall back to a full scan" then. The trap
 * is the return: the index must forget the foreign value when its row is
 * deleted, updated back to a number, or rebuilt, or every later snapshot
 * keeps scanning (the old `index-domain-recovery-work` test, adopted into
 * this owner by maintainer decision, 2026-12-15).
 *
 * The parts are the domain census (how many indexed values each value
 * domain holds), the guard (a range lookup is served by the index only when
 * the census holds the operand's domain alone), and the scan (the stored-row
 * traversal that answers when the guard refuses).
 *
 * `index-domain-recovery-rows`: for every history, each snapshot holds
 * exactly the numeric rows whose value exceeds `c`, and exactly the foreign
 * rows that the same WHERE admits without an index. The docs define `gt` for
 * numbers, strings, and dates, not for a number beside an array, so the
 * foreign rows' expected membership is a relation: a second Collection with
 * no index holds only the foreign rows and answers the same snapshot. An
 * index must not change a snapshot's rows.
 * `index-domain-recovery-scan`: for every history, a snapshot reads no stored
 * row while the census holds numbers alone, and reads each stored row exactly
 * once while a foreign value is stored, as the old test required (size + 1
 * for one foreign row).
 *
 * Histories vary the index type, the source size (2 to 10,000 numeric rows
 * with `value = id`), the cut `c` just below the top values, one to three
 * foreign rows of seven shapes (a one-element array, a two-element array, a
 * numeric string, a bigint, a boolean, a Date, a plain object), each retired
 * by a delete or by an update to a number, a rebuild while a foreign value is
 * stored, and one to three snapshots after each retirement. The model reads
 * only the plan. The driver counts every row the indexed Collection's
 * stored-row traversal and `entries()` visit during each snapshot.
 *
 * Limits: one range operator (`gt`) on a top-level numeric field, sync writes
 * only (no optimistic state, which changes the traversal), no ordered or
 * limited snapshot, no live query, and no foreign value that stays after its
 * row is updated (an update to another foreign value). The scan bound is
 * exact for an unordered snapshot; it does not bound ordered reads, whose
 * domain guard is the ordered-plan eligibility that
 * `mixed-index-order-oracle.test.ts` owns.
 */
const foreignShapes = [
  `array`,
  `pair`,
  `string`,
  `bigint`,
  `boolean`,
  `date`,
  `object`,
] as const
type ForeignShape = (typeof foreignShapes)[number]
const domainRecoveryHistory = fc.record({
  index: fc.constantFrom(`basic` as const, `btree` as const),
  size: fc.integer({ min: 2, max: 10_000 }),
  // The cut sits `above` rows below the largest numeric value, so at least
  // one numeric row always matches and the index range is never empty.
  above: fc.integer({ min: 1, max: 6 }),
  foreign: fc.array(
    fc.record({
      shape: fc.constantFrom(...foreignShapes),
      // The foreign value's number, relative to the cut.
      offset: fc.integer({ min: -3, max: 8 }),
      retirement: fc.constantFrom(`delete` as const, `update` as const),
      // An update's numeric value, relative to the cut.
      updateOffset: fc.integer({ min: -10_000, max: 3 }),
    }),
    { minLength: 1, maxLength: 3 },
  ),
  rebuildWhileForeign: fc.boolean(),
  rereads: fc.integer({ min: 1, max: 3 }),
})
type DomainRecoveryHistory =
  typeof domainRecoveryHistory extends fc.Arbitrary<infer H> ? H : never
const domainCut = (h: Pick<DomainRecoveryHistory, `size` | `above`>) =>
  h.size - 1 - h.above

function foreignValue(shape: ForeignShape, value: number): unknown {
  if (shape === `array`) return [value]
  if (shape === `pair`) return [value, 0]
  if (shape === `string`) return String(value)
  if (shape === `bigint`) return BigInt(value)
  if (shape === `boolean`) return value > 0
  if (shape === `date`) return new Date(value)
  return { value }
}

/**
 * The plan's snapshot reads, in order. Each names what is stored when it
 * runs: the numeric rows the WHERE admits by arithmetic, the foreign rows
 * whose membership the unindexed relation decides, and the stored-row count.
 */
type DomainRecoveryRead = {
  label: string
  numericMatches: Array<number>
  foreignKeys: Array<number>
  stored: number
}
function domainRecoveryReads(
  h: DomainRecoveryHistory,
): Array<DomainRecoveryRead> {
  const c = domainCut(h)
  // Rows are a plain Map from key to either a number or `foreign`.
  const rows = new Map<number, number | `foreign`>()
  for (let id = 0; id < h.size; id++) rows.set(id, id)
  const reads: Array<DomainRecoveryRead> = []
  const read = (label: string) =>
    reads.push({
      label,
      numericMatches: [...rows]
        .filter(([, value]) => value !== `foreign` && value > c)
        .map(([key]) => key)
        .sort((a, b) => a - b),
      foreignKeys: [...rows]
        .filter(([, value]) => value === `foreign`)
        .map(([key]) => key)
        .sort((a, b) => a - b),
      stored: rows.size,
    })
  read(`numeric rows only`)
  h.foreign.forEach((_, i) => {
    rows.set(h.size + i, `foreign`)
    read(`foreign row ${i} inserted`)
  })
  if (h.rebuildWhileForeign) read(`rebuilt while foreign`)
  h.foreign.forEach(({ retirement, updateOffset }, i) => {
    if (retirement === `delete`) rows.delete(h.size + i)
    else rows.set(h.size + i, c + updateOffset)
    for (let n = 0; n < h.rereads; n++) read(`foreign row ${i} ${retirement}d`)
  })
  read(`rebuilt after retirement`)
  return reads
}

/** The scan law's owed count: none unless a foreign value is stored. */
const owedScan = (read: DomainRecoveryRead) =>
  read.foreignKeys.length > 0 ? read.stored : 0

const domainRecoveryStates = {
  retired: (index: string, retirement: string) =>
    `${index} ${retirement} retires the last foreign value`,
  rebuilt: (index: string) =>
    `${index} rebuilt while a foreign value is stored`,
  remaining: (index: string) =>
    `${index} retirement leaves another foreign value stored`,
  shape: (shape: ForeignShape) => `${shape} foreign value read`,
}
const domainIndexes = [`basic`, `btree`] as const
const domainRetirements = [`delete`, `update`] as const
const domainRecoveryConstructions = [
  ...domainIndexes.flatMap((index) =>
    domainRetirements.map((retirement) => ({
      name: domainRecoveryStates.retired(index, retirement),
      enters: [domainRecoveryStates.retired(index, retirement)],
      build: (base: DomainRecoveryHistory): DomainRecoveryHistory => ({
        ...base,
        index,
        foreign: base.foreign.map((row) => ({ ...row, retirement })),
      }),
    })),
  ),
  ...domainIndexes.map((index) => ({
    name: domainRecoveryStates.rebuilt(index),
    enters: [domainRecoveryStates.rebuilt(index)],
    build: (base: DomainRecoveryHistory): DomainRecoveryHistory => ({
      ...base,
      index,
      rebuildWhileForeign: true,
    }),
  })),
  ...domainIndexes.map((index) => ({
    name: domainRecoveryStates.remaining(index),
    enters: [domainRecoveryStates.remaining(index)],
    build: (base: DomainRecoveryHistory): DomainRecoveryHistory => ({
      ...base,
      index,
      foreign: [base.foreign[0]!, base.foreign[1] ?? base.foreign[0]!],
    }),
  })),
  ...foreignShapes.map((shape) => ({
    name: domainRecoveryStates.shape(shape),
    enters: [domainRecoveryStates.shape(shape)],
    build: (base: DomainRecoveryHistory): DomainRecoveryHistory => ({
      ...base,
      foreign: [{ ...base.foreign[0]!, shape }, ...base.foreign.slice(1)],
    }),
  })),
]
// The old test's eight cases: one array `[size + 5]` above the cut
// `size - 2`, retired by a delete or by an update to 0, then three snapshots
// and a rebuild.
const domainRecoveryFixed = domainIndexes.flatMap((index) =>
  [100, 10_000].flatMap((size) =>
    domainRetirements.map((retirement) => ({
      name: `${index} restores range lookup after ${retirement} in ${size} rows`,
      history: {
        index,
        size,
        above: 1,
        foreign: [
          {
            shape: `array` as const,
            offset: 7,
            retirement,
            updateOffset: retirement === `update` ? 2 - size : 0,
          },
        ],
        rebuildWhileForeign: false,
        rereads: 3,
      } satisfies DomainRecoveryHistory,
    })),
  ),
)

type DomainRecoverySnapshot = {
  label: string
  keys: Array<number>
  admitted: Array<number>
  scanned: number
}

/**
 * The driver syncs the numeric rows, creates the index, and then applies the
 * plan through sync transactions. A second Collection with no index receives
 * only the foreign rows, so its snapshot is the unindexed answer for them.
 * A row updated back to a number leaves that Collection. Each snapshot records
 * the indexed keys, the unindexed foreign keys, and the rows the indexed
 * Collection visited. Reach names production facts: what
 * `collection.get` holds at each read.
 */
async function receiveDomainRecovery(
  h: DomainRecoveryHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  type DomainRow = { id: number; value: unknown }
  const c = domainCut(h)
  const syncs: Array<Parameters<SyncConfig<DomainRow>[`sync`]>[0]> = []
  const open = (initial: number) =>
    createCollection<DomainRow>({
      getKey: (row) => row.id,
      autoIndex: `off`,
      sync: {
        sync: (context) => {
          syncs.push(context)
          context.begin()
          for (let id = 0; id < initial; id++)
            context.write({ type: `insert`, value: { id, value: id } })
          context.commit()
          context.markReady()
        },
      },
    })
  const indexed = open(h.size)
  const reference = open(0)
  try {
    await indexed.preload()
    await reference.preload()
    const [indexedSync, referenceSync] = syncs as [
      (typeof syncs)[number],
      (typeof syncs)[number],
    ]
    const index = indexed.createIndex((row) => row.value, {
      indexType: h.index === `basic` ? BasicIndex : BTreeIndex,
    })
    let scanned = 0
    const entries = indexed.entries.bind(indexed)
    indexed.entries = function* () {
      for (const entry of entries()) {
        scanned++
        yield entry
      }
    } as typeof indexed.entries
    const storedEntries = indexed._state.visitEntriesPassing.bind(
      indexed._state,
    )
    indexed._state.visitEntriesPassing = function (prefilter, visit) {
      storedEntries((row) => {
        scanned++
        return prefilter(row)
      }, visit)
    }
    const where = new Func<boolean>(`gt`, [
      new PropRef([`value`]),
      new Value(c),
    ])
    // `currentStateAsChanges` is typed `void` for an unready Collection.
    const keysOf = (collection: typeof indexed) =>
      (
        (collection.currentStateAsChanges({ where }) as
          Array<{ key: string | number }> | undefined) ?? []
      )
        .map(({ key }) => Number(key))
        .sort((a, b) => a - b)
    // The foreign rows that production still stores with a non-number value.
    const foreignStored = () =>
      h.foreign.filter((_, i) => {
        const value = indexed.get(h.size + i)?.value
        return value !== undefined && typeof value !== `number`
      })
    const read = (label: string) => {
      for (const { shape } of foreignStored())
        observe(`reach`, domainRecoveryStates.shape(shape))
      scanned = 0
      const keys = keysOf(indexed)
      const visited = scanned
      observe(`range snapshot`, {
        label,
        keys,
        admitted: keysOf(reference),
        scanned: visited,
      } satisfies DomainRecoverySnapshot)
    }
    type DomainChange =
      | { type: `insert` | `update`; value: DomainRow }
      | { type: `delete`; key: number }
    const commit = (context: (typeof syncs)[number], change: DomainChange) => {
      context.begin()
      context.write(change)
      context.commit()
    }
    // The reference holds only the rows that are foreign now, so a row
    // updated back to a number leaves it: its membership is arithmetic.
    const write = (change: DomainChange) => {
      commit(indexedSync, change)
      commit(
        referenceSync,
        change.type === `update`
          ? { type: `delete`, key: change.value.id }
          : change,
      )
    }
    read(`numeric rows only`)
    h.foreign.forEach(({ shape, offset }, i) => {
      write({
        type: `insert`,
        value: { id: h.size + i, value: foreignValue(shape, c + offset) },
      })
      read(`foreign row ${i} inserted`)
    })
    if (h.rebuildWhileForeign) {
      if (foreignStored().length > 0)
        observe(`reach`, domainRecoveryStates.rebuilt(h.index))
      index.build(entries())
      read(`rebuilt while foreign`)
    }
    h.foreign.forEach(({ retirement, updateOffset }, i) => {
      const before = foreignStored().length
      write(
        retirement === `delete`
          ? { type: `delete`, key: h.size + i }
          : {
              type: `update`,
              value: { id: h.size + i, value: c + updateOffset },
            },
      )
      const after = foreignStored().length
      if (before > 0 && after === 0)
        observe(`reach`, domainRecoveryStates.retired(h.index, retirement))
      if (after > 0 && after < before)
        observe(`reach`, domainRecoveryStates.remaining(h.index))
      for (let n = 0; n < h.rereads; n++)
        read(`foreign row ${i} ${retirement}d`)
    })
    index.build(entries())
    read(`rebuilt after retirement`)
  } finally {
    await indexed.cleanup()
    await reference.cleanup()
  }
}

const snapshotsOf = (observations: ReadonlyArray<Observation>) =>
  observations
    .filter((o) => o.checkpoint === `range snapshot`)
    .map((o) => o.value as DomainRecoverySnapshot)
const domainRecoveryHistories = {
  arbitrary: domainRecoveryHistory,
  runs: 30,
  fixedSeeds: [24910015],
  states: [
    ...domainIndexes.flatMap((index) =>
      domainRetirements.map((retirement) =>
        domainRecoveryStates.retired(index, retirement),
      ),
    ),
    ...domainIndexes.map(domainRecoveryStates.rebuilt),
    ...domainIndexes.map(domainRecoveryStates.remaining),
    ...foreignShapes.map(domainRecoveryStates.shape),
  ],
  constructed: domainRecoveryConstructions,
  fixed: domainRecoveryFixed,
}
const domainRecoveryLabel = (read: DomainRecoveryRead, i: number) =>
  `snapshot ${i} (${read.label})`

oracleProperty({
  id: `ordered-work.index-domain-recovery-rows`,
  law: {
    statement: `For every BasicIndex or BTreeIndex history on a numeric field that stores, rebuilds and retires foreign values, each gt range snapshot holds exactly the numeric rows above the cut and exactly the foreign rows that the same WHERE admits without an index.`,
    authority: `IndexInterface.canOptimizeRangeFor and supportsRangeOptimization (an index must not omit matching rows; callers fall back to a full scan); docs/guides/live-queries.md gt for numbers; the old index-domain-recovery-work test, adopted into this owner by maintainer decision, 2026-12-15.`,
    limits: `One gt predicate on a top-level numeric field; sync writes; seven foreign shapes, whose membership is the unindexed relation, not a stated rule; no ordered, limited or optimistic snapshot.`,
  },
  owns: [
    'src/indexes/base-index.ts#BaseIndex.canOptimizeRangeFor',
    'src/indexes/base-index.ts#BaseIndex.addRangeValue',
    'src/indexes/base-index.ts#BaseIndex.removeRangeValue',
    'src/indexes/base-index.ts#BaseIndex.clearRangeValues',
    'src/indexes/basic-index.ts#BasicIndex.add',
    'src/indexes/basic-index.ts#BasicIndex.remove',
    'src/indexes/basic-index.ts#BasicIndex.update',
    'src/indexes/basic-index.ts#BasicIndex.build',
    'src/indexes/basic-index.ts#BasicIndex.clear',
    'src/indexes/btree-index.ts#BTreeIndex.add',
    'src/indexes/btree-index.ts#BTreeIndex.remove',
    'src/indexes/btree-index.ts#BTreeIndex.update',
    'src/indexes/btree-index.ts#BTreeIndex.build',
    'src/indexes/btree-index.ts#BTreeIndex.clear',
  ],
  histories: domainRecoveryHistories,
  model: domainRecoveryReads,
  driver: receiveDomainRecovery,
  // The relation: the indexed keys are the model's numeric matches plus the
  // foreign rows the unindexed Collection admits, which must be stored ones.
  check: (_h, observations, reads) => {
    const snapshots = snapshotsOf(observations)
    for (const [i, read] of reads.entries()) {
      const actual = snapshots[i]
      const checkpoint = domainRecoveryLabel(read, i)
      const strays = (actual?.admitted ?? []).filter(
        (key) => !read.foreignKeys.includes(key),
      )
      const verdict =
        differs(checkpoint, `range snapshot rows`, actual?.label, read.label) ??
        differs(checkpoint, `range snapshot rows`, strays, []) ??
        differs(
          checkpoint,
          `range snapshot rows`,
          actual?.keys,
          [...read.numericMatches, ...(actual?.admitted ?? [])].sort(
            (a, b) => a - b,
          ),
        )
      if (verdict) return verdict
    }
    return (
      differs(
        `range snapshots`,
        `range snapshot rows`,
        snapshots.length,
        reads.length,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: `rejects an indexed snapshot that drops a matching numeric row`,
      history: { fixed: domainRecoveryFixed[0]!.name },
      law: `range snapshot rows`,
      corrupt: (trace) =>
        trace.map((o, i) =>
          o.checkpoint === `range snapshot` &&
          i === trace.findIndex((p) => p.checkpoint === `range snapshot`)
            ? {
                ...o,
                value: {
                  ...(o.value as DomainRecoverySnapshot),
                  keys: (o.value as DomainRecoverySnapshot).keys.slice(1),
                },
              }
            : o,
        ),
    },
    {
      name: `rejects an indexed snapshot that omits an admitted foreign row`,
      history: { fixed: domainRecoveryFixed[0]!.name },
      law: `range snapshot rows`,
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== `range snapshot`) return o
          const snapshot = o.value as DomainRecoverySnapshot
          return {
            ...o,
            value: {
              ...snapshot,
              keys: snapshot.keys.filter(
                (key) => !snapshot.admitted.includes(key),
              ),
            },
          }
        }),
    },
  ],
  timeout: 120_000,
})

oracleProperty({
  id: `ordered-work.index-domain-recovery-scan`,
  law: {
    statement: `For every BasicIndex or BTreeIndex history on a numeric field that stores, rebuilds and retires foreign values, a gt range snapshot reads no stored row while every indexed value is a number, and reads each stored row exactly once while a foreign value is stored.`,
    authority: `IndexInterface.canOptimizeRangeFor and supportsRangeOptimization (a mixed domain falls back to a full scan); the old index-domain-recovery-work test (scan counts 0, size + 1, 0, 0), adopted into this owner by maintainer decision, 2026-12-15.`,
    limits: `Unordered gt snapshots on a top-level numeric field; sync writes; counts rows that the stored-row traversal and entries() visit, not index node visits; no ordered, limited or optimistic snapshot.`,
  },
  owns: [
    'src/indexes/base-index.ts#BaseIndex.canOptimizeRangeFor',
    'src/indexes/base-index.ts#BaseIndex.addRangeValue',
    'src/indexes/base-index.ts#BaseIndex.removeRangeValue',
    'src/indexes/base-index.ts#BaseIndex.clearRangeValues',
    'src/indexes/basic-index.ts#BasicIndex.add',
    'src/indexes/basic-index.ts#BasicIndex.remove',
    'src/indexes/basic-index.ts#BasicIndex.update',
    'src/indexes/basic-index.ts#BasicIndex.build',
    'src/indexes/basic-index.ts#BasicIndex.clear',
    'src/indexes/btree-index.ts#BTreeIndex.add',
    'src/indexes/btree-index.ts#BTreeIndex.remove',
    'src/indexes/btree-index.ts#BTreeIndex.update',
    'src/indexes/btree-index.ts#BTreeIndex.build',
    'src/indexes/btree-index.ts#BTreeIndex.clear',
  ],
  histories: domainRecoveryHistories,
  model: domainRecoveryReads,
  driver: receiveDomainRecovery,
  check: (_h, observations, reads) => {
    const snapshots = snapshotsOf(observations)
    for (const [i, read] of reads.entries()) {
      const verdict = differs(
        domainRecoveryLabel(read, i),
        `range snapshot scan`,
        { label: snapshots[i]?.label, scanned: snapshots[i]?.scanned },
        { label: read.label, scanned: owedScan(read) },
      )
      if (verdict) return verdict
    }
    return (
      differs(
        `range snapshots`,
        `range snapshot scan`,
        snapshots.length,
        reads.length,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: `rejects a snapshot that keeps scanning after the foreign value retires`,
      history: { constructed: domainRecoveryStates.retired(`basic`, `delete`) },
      law: `range snapshot scan`,
      corrupt: (trace, h) => {
        const owed = domainRecoveryReads(h)
        let i = -1
        return trace.map((o) => {
          if (o.checkpoint !== `range snapshot`) return o
          i++
          const read = owed[i]!
          return read.foreignKeys.length === 0 && i > h.foreign.length
            ? {
                ...o,
                value: {
                  ...(o.value as DomainRecoverySnapshot),
                  scanned: read.stored,
                },
              }
            : o
        })
      },
    },
    {
      name: `rejects a snapshot that trusts the index while a foreign value is stored`,
      history: { constructed: domainRecoveryStates.retired(`btree`, `update`) },
      law: `range snapshot scan`,
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === `range snapshot` &&
          (o.value as DomainRecoverySnapshot).label === `foreign row 0 inserted`
            ? {
                ...o,
                value: { ...(o.value as DomainRecoverySnapshot), scanned: 0 },
              }
            : o,
        ),
    },
  ],
  timeout: 120_000,
})
