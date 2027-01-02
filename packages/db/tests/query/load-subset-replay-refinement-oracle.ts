/**
 * # Which ordered window does a truncate replay publish?
 *
 * This oracle owns the public window of an ordered live query across source
 * truncates, replays and adapter faults, checked on the query's rows, status,
 * request errors and `setWindow` results at each history cut. It owns
 * `createCollection`, `createLiveQueryCollection`, the Collection
 * subscription, ordered snapshots, `BTreeIndex` and the ordered source loader.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(({ row }) => row.rank).limit(n))
 *                              // → the source's first n rows by rank, status 'ready', when no load failed
 * truncate()                   // → the rows the query showed, until the replay succeeds, when the query was ready
 *                              // → those rows, status 'ready' and the request error listed, when the replay fails
 * live.utils.setWindow(window) // → literal true or a thenable; a superseded move settles after the newest one
 * unloadSubset(options)        // → its error is reported uncaught and never rejects a window move, when it throws
 * ```
 *
 * Contract: ARCHITECTURE.md, "Ordered requests, continuation, and recovery"
 * and the truncate-replay rules (law 9). A truncate replays the demands that
 * a subscription holds, and a failed replay keeps the prior public rows. The
 * generated ordered-window histories below are checked by `checkOrderedReplay`.
 * The fixed-scenario replay tests that compared literal row sets were moved to
 * load-subset-replay-refinement.test.ts, because their expectations were written
 * values, not a model.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { describe, expect } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import {
  createLiveQueryCollection,
  eq,
  isUndefined,
  not,
  toArray,
} from '../../src/query/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { CollectionSubscription } from '../../src/collection/subscription.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { flushPromises } from '../utils.js'
import { oracleProperty } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter.js'
import {
  observeAllSnapshotResults,
  observeFirstError,
  observeOrderedSnapshotResults,
  observeSnapshotRequests,
  observeWindowAnswer,
  observeWindowCall,
} from './replay-driver-observation.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Observation } from '../oracle-property.js'
import type {
  CapturedError,
  ReplayDriverScope,
  createReplayDriverObservation,
} from './replay-driver-observation.js'

/**
 * # Ordered windows across truncate replays with adapter faults
 *
 * Contract: ARCHITECTURE.md, "Ordered requests, continuation, and recovery"
 * and the truncate-replay rules. An ordered live query shows the source's
 * first `limit` rows by rank. A truncate replays the demands its subscription
 * holds, and a failed replay keeps the prior public rows (law 9). A lease
 * release that throws reports its error, but it does not undo an acquisition
 * and it does not hold back the graph run that publishes a replay.
 *
 * Model: the source rows, with distinct ranks. The expected window sorts them
 * by rank and keeps the first `limit`.
 *
 * Laws, checked once loading is quiet:
 * - **Adapter release:** `unloadSubset` releases only a demand that
 *   `loadSubset` acquired, and no more often than it was acquired.
 * - **Settled window:** when no load failed, the window equals the model.
 *   An unload error is reported uncaught and does not fail the replay or
 *   window move, whether it occurs while replay starts or after loads settle
 *   (ARCHITECTURE.md, subscription cleanup and ordered lease release).
 * - **Retention:** a truncate replay is one publication barrier (law 9 and
 *   "Replay participants and failure"). It rises when a source truncates and
 *   falls when its replay succeeds. Every load the source starts while its
 *   replay is open joins the barrier; a load that a newer truncate aborts or
 *   whose demand retires stops participating, and work an older replay
 *   started still holds the newer one. A participant that fails fails the
 *   replay while its logical demand is held. Once that demand retires, its
 *   failure no longer counts, and demand started meanwhile joins the
 *   replacement, which publishes when it succeeds; otherwise only a later
 *   truncate of that source can replace the failed replay. While
 *   any barrier is up, the query shows exactly the rows it showed when the
 *   first one rose: partly replayed rows, rank moves, and marker changes stay
 *   private, and a failed replay keeps that result instead of ending the
 *   query. The law is checked after every command and once loading is quiet,
 *   for barriers that rise after the query first became ready; before that
 *   there is no complete publication to keep, and initial readiness governs.
 * - **Convergence:** after a final truncate with no faults, and an explicit
 *   window move that revalidates a window whose own move failed, the window
 *   equals the model.
 * - **Newest move wins:** a superseded window move resolves only after the
 *   newest move has settled, so an awaited move reflects the window that
 *   won. A superseded move that fails still rejects with its own error.
 * - **Public window result:** `setWindow` returns literal `true` or a
 *   thenable, as the public LiveQueryCollectionUtils contract declares. The
 *   recorder admits that channel before using it, including ordinary commands
 *   and the final recovery call. The legal synchronous guard errors stay
 *   outside this valid-window command grammar; the failed-replay continuation
 *   separately requires rejection through its returned operation.
 * - **Include children:** wherever the window law holds, each shown row's
 *   included markers equal the model's: its own marker if it is marked, and
 *   none otherwise. A windowed query routes child demand only from the rows
 *   it shows (ARCHITECTURE.md), so this also judges child loads through
 *   holds, failures, and marker truncates.
 * - **Terminal and request errors:** a load that fails before the query
 *   first becomes ready is fatal (an initial load failure), except on a lazy
 *   join source, which owns its demand; the query then stays in `error` and
 *   convergence does not apply. After initial-query readiness no load failure
 *   ends the query (ARCHITECTURE.md law 16): a failed lazy demand load is a
 *   request error on the query's own node, and the query stays `ready`. A
 *   demand load asks for keys (a `where` with no `orderBy`); either side can
 *   be the lazy one, since the planner loads an inner join's root by key when
 *   the marker source is eager. A failed load that belongs to a truncate's
 *   recovery also fails that replay, so the query keeps its last publication
 *   until a later replay of that source (law 9). Two kinds of load belong to
 *   a recovery:
 *   - a replay load, which asks again for a demand the source held before
 *     the truncate; and
 *   - a demand load that the graph starts while the truncate commits. The
 *     commit deletes the source's rows privately, so the query can demand
 *     keys that it never published, such as a row that a LEFT join filter
 *     now keeps.
 *   A load that joins an open replay belongs to it as well, which covers a
 *   demand that the graph starts after the commit while the replay still
 *   loads, from any of the query's subscriptions to that source. The model
 *   judges that only without a peer (see Limits). A load that throws while
 *   it starts, as a synchronous adapter does, is a rejection: a throw inside
 *   an open replay fails that replay. The throw happens while the
 *   subscription registers the demand, so it joins a replay only if that
 *   replay still has a participant, a failure, or no participant yet. So a
 *   query may end in `error` only after a load failed while that query was
 *   still loading. At each history cut, the query lists every request failure
 *   that the request-error account still owes, by its injected error object.
 *   After recovery replays every source, no request error stays.
 * - **Status:** with no failed load, a quiet live query and its peer are
 *   `ready`; a release that throws does not change status.
 * - **Initial readiness:** when the history starts during the initial
 *   preload, that preload has resolved or rejected once loading is quiet. A
 *   failure before the first ready ends the query, so the preload cannot wait
 *   for a later truncate.
 * - **Reported faults:** an injected fault may surface as a rejected load, a
 *   thrown release, a window move rejected by a load failure, or an error the
 *   subscription rethrows from a microtask. A window move whose load a
 *   truncate aborts may also reject with an `AbortError`. A release failure never rejects a
 *   window move. No other error may escape.
 *
 * History grammar: rank moves, holding the next loads, settling the oldest
 * or newest held load with success or failure (optionally keeping later
 * loads held),
 * truncates (optionally arming the next unload once the replay has started),
 * arming the next unload to throw, and arming the next marker load to throw
 * while it starts. An armed throw that no history load consumed expires
 * before the drain, whose loads succeed. A history may start while the initial
 * preload's loads are held. A marker load whose request was aborted either
 * resolves without writing or rejects with `AbortError`, as the source
 * contract asks; an `AbortError` is not a failed load. The driver uses a real on-demand Collection with an index and an
 * ordered live query. At the end, every held load succeeds in order.
 *
 * The joined scenarios cross a LEFT join that keeps marked or unmarked rows
 * and an inner join, over an eager marker source or one that loads markers on
 * demand through the same held and failing loads; markers change and truncate
 * through sync.
 *
 * The include scenarios add a `toArray` child that reads the marker source
 * for each shown row.
 *
 * Limits: one ordered source; no full joins (the ordered-work oracle owns
 * them); includes one level deep; and a provider that reads its rows at the time it
 * answers. A query's subscriptions to one source share one replay barrier,
 * so a load joins it whichever of them issued it. A peer is another query
 * with its own barrier, and the adapter boundary cannot tell which query
 * issued a load, so the retention law skips histories with a peer.
 * Release errors do not exempt a replay from retention or publication.
 * A load that throws acquires nothing, so the adapter never sees its demand
 * retire, and any graph run can retire it. The retention law therefore skips
 * the marker barrier from a throw to the end of its episode (a barrier
 * raised while an earlier one in the episode is ambiguous inherits that). So
 * a design that dropped a thrown demand and let its replay succeed would pass
 * wherever only retention could see it. The request-error account judges a
 * failure in a replay by its own subscription's verdict, using the
 * subscription that each load names; publication retention stays shared
 * across the query's subscriptions to a source. It reads only the query's
 * own node and permits extra listed failures. With a peer, either query's
 * node may list a failure, and the replay-error identity law skips peer
 * histories. The replay-error identity law judges only rejections with a failure of a replay
 * the move waited on; a move that resumes into another failed replay is not
 * judged. Each subscription owns its replay verdict, even when publication
 * is shared with a sibling. Error-order comparisons keep that distinction.
 */
type OrderedFailureState =
  `initiating-keyed-request-failed` | `keyed-reacquisition-failed`

type OrderedRow = { id: number; rank: number }
type OrderedCommand =
  | { type: `move`; id: number; rank: number }
  | { type: `hold` }
  // `keepHolding` leaves later loads held, so a history can settle one load
  // while the next stays pending. `newest` settles the most recently held
  // load instead of the oldest, so a later load can settle before an earlier
  // one, as independent provider requests may.
  | {
      type: `settle`
      ok: boolean
      keepHolding?: boolean
      newest?: boolean
      // Settle a new sibling demand, or drain other adapter work while it stays held.
      target?: `new-sibling` | `other`
    }
  | { type: `truncate`; armAfterStart: boolean }
  | { type: `unloadThrows` }
  | { type: `window`; offset: 0 | 1; limit: 1 | 2 | 3 }
  | { type: `mark`; id: number; on: boolean }
  | { type: `truncateMarkers` }
  // The next marker load throws while it starts, as an adapter that fails
  // synchronously does, instead of returning a promise that rejects.
  | { type: `markerThrows` }
  // Additive receiving commands: settle only work already held, or only root
  // work, so resumed include demand can remain held at an observable cut.
  | { type: `settle-current-wave`; ok: boolean; source?: `rows` | `markers` }
  | { type: `settle-root-work` }
  | { type: `settle-all-held` }
  | { type: `continuation-cut`; cut: ReplayContinuationCut }
  | { type: `release-cut`; cut: `held` | `settled` }

// The query's order and window, whether ranks may tie, and whether a second
// live query reads the same source.
type OrderedScenario = {
  direction: `asc` | `desc`
  offset: 0 | 1
  limit: 1 | 2 | 3
  ties: boolean
  peer: boolean
  // How the query joins a marker source: none, a LEFT join that keeps marked
  // rows (`some`) or unmarked rows (`none`), or an inner join. A LEFT join
  // filter makes the order source filtered by a joined source.
  joined: false | `some` | `none` | `inner`
  // Whether the marker source holds every marker or loads them on demand,
  // sharing the history's held and failing loads.
  markerMode: `eager` | `on-demand`
  // Whether each shown row includes its markers as a `toArray` child.
  includes: boolean
  // How a marker load whose request was aborted settles. The source contract
  // asks a source to reject it with `AbortError` once its accepted rows apply;
  // a source that cannot cancel may also resolve it without writing.
  abortedMarkerLoads: `resolve` | `reject`
  // Whether the history starts while the initial preload is still held.
  historyDuringPreload: boolean
}

const orderedScenario: fc.Arbitrary<OrderedScenario> = fc.record({
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  offset: fc.constantFrom(0 as const, 1 as const),
  limit: fc.constantFrom(1 as const, 2 as const, 3 as const),
  ties: fc.boolean(),
  peer: fc.boolean(),
  joined: fc.constantFrom(
    false as const,
    `some` as const,
    `none` as const,
    `inner` as const,
  ),
  markerMode: fc.constantFrom(`eager` as const, `on-demand` as const),
  includes: fc.boolean(),
  abortedMarkerLoads: fc.constantFrom(`resolve` as const, `reject` as const),
  historyDuringPreload: fc.boolean(),
})

const holdCommand = { type: `hold` as const }
const unloadThrowsCommand = { type: `unloadThrows` as const }
const truncateMarkersCommand = { type: `truncateMarkers` as const }
const markerThrowsCommand = { type: `markerThrows` as const }
const truncateCommand = { type: `truncate` as const, armAfterStart: false }

const orderedCommand: fc.Arbitrary<OrderedCommand> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant(`move` as const),
      id: fc.integer({ min: 1, max: 5 }),
      rank: fc.integer({ min: 1, max: 60 }),
    }),
  },
  { weight: 2, arbitrary: fc.constant(holdCommand) },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant(`settle` as const),
      ok: fc.oneof(
        { weight: 3, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) },
      ),
      keepHolding: fc.boolean(),
      newest: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant(`truncate` as const),
      // Arm the next unload once the replay has started, so it can throw
      // while the replay settles.
      armAfterStart: fc.boolean(),
    }),
  },
  { weight: 2, arbitrary: fc.constant(unloadThrowsCommand) },
  {
    weight: 1,
    arbitrary: fc.constant(truncateMarkersCommand),
  },
  { weight: 1, arbitrary: fc.constant(markerThrowsCommand) },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant(`mark` as const),
      id: fc.integer({ min: 1, max: 5 }),
      on: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant(`window` as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      limit: fc.constantFrom(1 as const, 2 as const, 3 as const),
    }),
  },
)

type OrderedReach = {
  settlementThrows: number
  throwsAfterReplay: number
  replayStartThrows: number
  heldAcrossTruncate: number
  failedLoads: number
  settledWindowChecks: number
  tiedWindows: number
  peerChecks: number
  windowMoves: number
  descendingRuns: number
  joinedRuns: number
  includeChecks: number
  markChanges: number
  antiJoinedRuns: number
  innerJoinedRuns: number
  markerLoads: number
  markerTruncates: number
  terminalErrors: number
  // A failed load after initial-query readiness left a request error on the
  // query's own node, and the query stayed ready (ARCHITECTURE.md law 16).
  requestErrors: number
  // Cuts where the request-error account owed a request error.
  requestErrorChecks: number
  // A subscription's load succeeds while a failure of that subscription is
  // still owed.
  successWhileSubscriptionOwes: number
  // Deferred window moves that rejected with a failure of a replay they
  // waited on.
  deferredMoveRejections: number
  ownReplayFailureComparisons: number
  siblingReplayFailureComparisons: number
  siblingSuccessfulCoverage: number
  // Owed request-error comparisons after another subscription asked for its keys.
  siblingRequestErrorChecks: number
  lateSiblingSettlements: number
  retryWhileSiblingLoads: number
  newSiblingReplayFailures: number
  newSiblingReplayRetirements: number
  newSiblingReplayRecoveries: number
  replayLoads: number
  abortRejections: number
  preloadChecks: number
  heldPublicationChecks: number
  retainedFailedReplays: number
  participantDemandFailures: number
  includeDemandFailures: number
  siblingDemandFailures: number
  failedSiblingDemandFailures: number
  // A sibling settles its own replay while another sibling whose replay
  // already failed still has live work loading behind the shared barrier.
  siblingSettlesDuringFailedSiblingWork: number
  // Lazy demand whose load threw while it started, inside its replay.
  thrownReplayDemands: number
  // A failed demand retires while another failure still holds its barrier.
  partialFailureRetirements: number
  preloadReplayFailures: number
  discardedReplayMoves: number
}

const replayDemandStates = [
  `new-demand-failed-during-marker-replay`,
  `settled-marker-demand-replay-failed`,
] as const
type ReplayDemandState = (typeof replayDemandStates)[number]

// Two demand origins fail behind the marker source's replay barrier: new
// demand that the graph starts while the marker truncate commits, and a
// settled demand that the replay asks for again. After the first ready, the
// barrier keeps the last publication for both, so neither ends the query
// (ARCHITECTURE.md, "Replay participants and failure"). Reach checks
// separately prove each premise ran.
function checkReplayDemandFailure(
  reach: OrderedReach,
  entered: ReadonlySet<ReplayDemandState>,
) {
  if (entered.size > 0)
    oracleAssertion(`a failure behind the replay barrier is nonterminal`, () =>
      expect(
        reach.terminalErrors,
        `a failure behind the replay barrier is nonterminal`,
      ).toBe(0),
    )
  // New demand that fails is a request error on the query's node.
  if (entered.has(replayDemandStates[0]))
    oracleAssertion(`ordinary failure is a request error`, () =>
      expect(reach.requestErrors, `ordinary failure is a request error`).toBe(
        1,
      ),
    )
}

const ordinaryOrderedScenario: OrderedScenario = {
  direction: `asc`,
  offset: 0,
  limit: 2,
  ties: false,
  peer: false,
  joined: false,
  markerMode: `eager`,
  includes: false,
  abortedMarkerLoads: `resolve`,
  historyDuringPreload: false,
}

type ReplayContinuationCut =
  | `replacement replay held`
  | `resumed child held`
  | `resumed window settled`
  | `failed replay established`
  | `fresh move after failed replay`
type ReplayContinuationFault =
  | `early fulfillment`
  | `wrong fulfilled rows`
  | `unknown replay error`
  | `invalid public result`
  | `synchronous public throw`
export type CurrentDeferredWindowHistory = {
  direction: `asc` | `desc`
  offset: 0 | 1
  limit: 2 | 3
}
export type CurrentDeferredWindowControls = {
  // These control only the receiving instrument. Native work remains observed.
  pendingPublicAnswer?: boolean
  withoutReceiver?: boolean
  omitReplayObservation?: boolean
  cleanupBeforeReplaySettles?: boolean
  sourceLoadError?: Error
  sourceCleanupError?: Error
  capture?: (kind: string, value: unknown) => void
}
type CurrentDeferredWindowReceiver = CurrentDeferredWindowControls & {
  observe: (checkpoint: string, value: unknown) => void
}

type ReplayContinuationProbe = {
  indexed: boolean
  reached: (cut: ReplayContinuationCut) => void
  observe?: (checkpoint: string, value: unknown) => void
  fault?: ReplayContinuationFault
}

type ReleaseFaultProbe = {
  reached: (
    state:
      | `actual early release`
      | `move held after release`
      | `move fulfilled after release`,
  ) => void
  compared: () => void
  fault?: `wrong quiet window` | `release error rejects move`
}

type PublicAnswerFault = {
  at: `command` | `recovery` | `escaped`
  value:
    | `undefined`
    | `false`
    | `object`
    | `unknown Error rejection`
    | `unknown undefined rejection`
    | `injected rejection`
}

/**
 * Truncate boundary receiving history. This is a scheduling projection, not a
 * loader stamp or completion-state model. `queued result` truncates inside an
 * observer of an already fulfilled ordered result. `current coverage` waits
 * until that observer returned before truncating. Both use the same provider
 * truth, native applied receipts, and public full-sort window judgment below.
 */
type ResetBoundaryHistory = {
  route: `queued result` | `current coverage`
  direction: `asc` | `desc`
  width: 2 | 3
  translation: number
  spacing: number
}
type ResetBoundaryEvent = {
  sequence: number
  kind:
    | `request issued`
    | `request held`
    | `rows selected`
    | `rows applied`
    | `adapter fulfilled`
    | `adapter rejected`
    | `result provided`
    | `result fulfilled`
    | `result rejected`
    | `truth replaced`
    | `truncate started`
    | `truncate applied`
    | `live row applied`
    | `public window captured`
    | `public window compared`
    | `receipt provided`
    | `adapter result provided`
    | `current prefix nominated`
    | `window move invoked`
    | `acquisition released`
  truncate: number
  request?: number
  resultChannel?: `true` | `promise`
  acquisition?: number
  subscription?: number
  result?: number
  receipt?: number
  acquisitionCount?: number
  expectedRows?: Array<OrderedRow>
  aborted?: boolean
  // Only the test's result observer stack, never the loader's private state.
  inResultObserver?: boolean
  options?: unknown
  error?: unknown
  rows?: Array<OrderedRow>
  held?: Array<number>
  status?: string
  requested?: { offset: number; limit: number }
  reported?: { offset: number; limit: number }
}
type ResetBoundaryProbe = {
  history: ResetBoundaryHistory
  observe: (event: ResetBoundaryEvent) => void
  // These faults corrupt the captured answer supplied to the shared judgment.
  // They never edit the native Collection or provider response.
  fault?: `missing earlier row` | `wrong current rank`
}

type OrderedReplayDriver = (
  ...args: Parameters<typeof checkScopedOrderedReplay> extends [
    unknown,
    ...infer Args,
  ]
    ? Args
    : never
) => ReturnType<typeof checkScopedOrderedReplay>

let checkOrderedReplay: OrderedReplayDriver = () =>
  Promise.reject(new Error(`Ordered replay driver was not installed`))

export function installOrderedReplayDriver(
  observation: ReturnType<typeof createReplayDriverObservation>,
): void {
  checkOrderedReplay = observation.wrap(checkScopedOrderedReplay)
}

async function checkScopedOrderedReplay(
  observationScope: ReplayDriverScope,
  history: Array<OrderedCommand>,
  scenario: OrderedScenario = ordinaryOrderedScenario,
  recordReach: (state: ReplayDemandState) => void = () => {},
  recordFailureReach?: (state: OrderedFailureState) => void,
  continuationProbe?: ReplayContinuationProbe,
  releaseFaultProbe?: ReleaseFaultProbe,
  publicAnswerFault?: PublicAnswerFault,
  resetBoundaryProbe?: ResetBoundaryProbe,
  currentReceiver?: CurrentDeferredWindowReceiver,
): Promise<OrderedReach> {
  const sign = scenario.direction === `asc` ? 1 : -1
  let window = { offset: scenario.offset, limit: scenario.limit }
  // The newest window move wins: an older move that settles later does not
  // restore its window.
  let latestMove = 0
  // The newest call wins, so a superseded move resolves only after the
  // newest move settles: it then reflects the window that won. A superseded
  // move that fails still rejects with its own error.
  const settledMoves = new Set<number>([0])
  // A failed move leaves the window where it was, so the newest move that
  // resolved sets it.
  const failedMoves = new Set<number>()
  const newerMoveResolved = (move: number) => {
    for (let newer = move + 1; newer <= latestMove; newer++) {
      if (settledMoves.has(newer) && !failedMoves.has(newer)) return true
    }
    return false
  }
  let moveOrderViolation: string | undefined
  let moveErrorViolation: string | undefined
  const settleMove = (move: number) => {
    if (move !== latestMove && !settledMoves.has(latestMove)) {
      moveOrderViolation ??= `window move ${move} settled before the newest move ${latestMove}`
    }
    settledMoves.add(move)
  }
  const peerWindow = { offset: scenario.offset, limit: scenario.limit }
  const truth = new Map<number, OrderedRow>(
    [1, 2, 3, 4, 5].map((id) => [id, { id, rank: id * 10 }]),
  )
  if (resetBoundaryProbe) {
    const { translation, spacing } = resetBoundaryProbe.history
    for (const [id] of truth)
      truth.set(id, { id, rank: translation + sign * spacing * (id + 2) })
  }
  // With a joined source, only marked rows qualify; row 2 starts unmarked.
  const marked = new Set([1, 3, 4, 5])
  const eligible = (id: number) =>
    !scenario.joined ||
    (scenario.joined === `none` ? !marked.has(id) : marked.has(id))
  // Ties leave the order among equal ranks open, so the model predicts the
  // window's rank sequence. Each shown row must also carry its current rank,
  // be eligible, and appear once, so a tie cannot hide a row the filter
  // rejects.
  const expectedRanks = (shown: { offset: number; limit: number }) =>
    [...truth.values()]
      .filter(({ id }) => eligible(id))
      .map(({ rank }) => rank)
      .sort((left, right) => sign * (left - right))
      .slice(shown.offset, shown.offset + shown.limit)
  const checkWindow = (
    label: string,
    rows: Array<OrderedRow>,
    shown: { offset: number; limit: number },
  ) => {
    oracleAssertion(label, () =>
      expect(
        rows.map(({ rank }) => rank),
        label,
      ).toEqual(expectedRanks(shown)),
    )
    for (const row of rows) {
      oracleAssertion(`${label}: row ${row.id} rank`, () =>
        expect(row.rank, `${label}: row ${row.id} rank`).toBe(
          truth.get(row.id)?.rank,
        ),
      )
      oracleAssertion(`${label}: row ${row.id} is eligible`, () =>
        expect(eligible(row.id), `${label}: row ${row.id} is eligible`).toBe(
          true,
        ),
      )
    }
    oracleAssertion(`${label}: each row once`, () =>
      expect(
        new Set(rows.map(({ id }) => id)).size,
        `${label}: each row once`,
      ).toBe(rows.length),
    )
    if (new Set(rows.map(({ rank }) => rank)).size < rows.length) {
      reach.tiedWindows++
    }
    if (!scenario.includes) return
    for (const row of rows as Array<OrderedRow & { markers?: Array<number> }>) {
      oracleAssertion(`${label}: row ${row.id} markers`, () =>
        expect(row.markers, `${label}: row ${row.id} markers`).toEqual(
          marked.has(row.id) ? [row.id] : [],
        ),
      )
    }
    reach.includeChecks++
  }
  const installed = new Map<number, OrderedRow>()
  // Each load records the truncate count it was issued after, so a fault can
  // be placed before or after the replay's loads settle.
  type Load = {
    epoch: number
    outcome: `pending` | `ok` | `failed`
    // The error this history injected when the load failed.
    error?: Error
    // Its source, the keys it asked for, and whether it is an ordered read.
    source?: BarrierSource
    // Publication is shared, but each subscription owns its replay verdict.
    subscription: LoadSubsetOptions[`subscription`]
    // This subscription held no acquisition at truncate, then started demand
    // during its sibling replay. Measured only from adapter receipts.
    newSiblingReplay?: boolean
    markerTruncate?: number
    keys?: Set<number>
    ordered?: boolean
  }
  const loads: Array<Load> = []
  const receiptOptions = new Map<Load, LoadSubsetOptions>()
  type MoveObservation = {
    requested: { offset: number; limit: number }
    state: `pending` | `fulfilled` | `rejected` | `invalid` | `threw`
    returned?: unknown
    rows?: Array<OrderedRow>
    window?: { offset: number; limit: number }
    error?: unknown
  }
  // Continuation observations add fulfillment cuts to the shared command
  // recorder, before a later drain can repair an early answer.
  const continuationMoves = new Map<number, MoveObservation>()
  // The optional receiver retains native references for fidelity controls.
  // Public observations use tokens only; these records compute no row answer.
  type ReceivedResult = {
    options: LoadSubsetOptions
    result: true | Promise<void>
    state: `pending` | `fulfilled` | `rejected`
    error?: unknown
    release?: unknown
  }
  const currentResults: Array<ReceivedResult> = []
  type CurrentSourceRead = {
    options: LoadSubsetOptions
    result?: Promise<void>
    state: ReceivedResult[`state`]
    error?: unknown
    receipt?: true | Promise<void>
    applied: boolean
  }
  const currentReads: Array<CurrentSourceRead> = []
  const currentObserverTasks: Array<Promise<void>> = []
  const currentCleanupTasks: Array<Promise<void>> = []
  let currentLiveCleanup: Promise<void> | undefined
  const currentUnobserved: Array<string> = []
  let currentReplay:
    | {
        original: Promise<void>
        state: `pending` | `fulfilled` | `rejected`
        error?: unknown
      }
    | undefined
  let currentWindowCalled = false
  const currentTruncateFact: { applied: boolean } = { applied: false }
  let currentSyncRuns: { source: number; live: number } | undefined
  let currentPendingMove: Promise<void> | undefined
  let currentMoveFact: MoveObservation | undefined
  let currentObservedAnswer: Promise<void> | undefined
  let currentFailedMove: Promise<void> | undefined
  let currentSharedFailure: unknown
  const recordCurrentResult = (
    result: true | Promise<void>,
    options: LoadSubsetOptions,
    release?: unknown,
  ) => {
    const fact: ReceivedResult = {
      result,
      options,
      release,
      state: result === true ? `fulfilled` : `pending`,
    }
    currentResults.push(fact)
    currentReceiver?.capture?.(`native snapshot result`, {
      result,
      options,
      release,
    })
    if (result !== true)
      currentObserverTasks.push(
        result.then(
          () => {
            fact.state = `fulfilled`
          },
          (error: unknown) => {
            fact.state = `rejected`
            fact.error = error
          },
        ),
      )
  }
  let publicReturnFailure: Error | undefined
  let settledWave: Array<Load> = []
  let continuationPriorRows: Array<OrderedRow> = []
  let continuationPriorWindow: { offset: number; limit: number } | undefined
  let initialMarkerKeys = new Set<number>()
  let continuationReplayFailures: Array<Error> = []
  // Retention model. Each source with an open or failed replay has a
  // barrier. `pending` holds the loads that still hold its publication: the
  // loads started while it is up, and work an older replay started. `own`
  // holds the loads this replay started, whose failure fails it. A failure
  // is scoped to its logical demand: once that demand retires, it no longer
  // fails the replay, and demand started meanwhile joins the replacement.
  type BarrierSource = `rows` | `markers`
  type Barrier = {
    failures: Map<Load, LoadSubsetOptions>
    // Every failure of this replay, in failure order, including failures
    // whose demand later retired.
    history: Array<Load>
    // When the barrier rose, on the request-error account's clock.
    raisedAt: number
    // Existing marker-load-start observation limit, independent of release
    // errors. Its origin and episode behavior remain unchanged here.
    ambiguous: boolean
    pending: Map<Load, LoadSubsetOptions>
    own: Set<Load>
  }
  const barriers = new Map<BarrierSource, Barrier>()
  // Every barrier this history raised, in raise order.
  const raisedBarriers: Array<Barrier> = []
  // The rows the query showed when the first barrier rose, if it had
  // published by then. Before the first ready there is no complete
  // publication to keep, and the initial-readiness law governs.
  let retainedRows: string | undefined
  let retainedAfterReady = false
  const raiseBarrier = (source: BarrierSource) => {
    lowerSettledBarriers()
    // A newer truncate discards the replay that a pending window move waits
    // behind.
    if (barriers.size > 0 && !settledMoves.has(latestMove)) {
      reach.discardedReplayMoves++
    }
    if (barriers.size === 0) {
      retainedRows = JSON.stringify(live.toArray)
      retainedAfterReady = live.status === `ready`
    }
    const barrier: Barrier = {
      failures: new Map(),
      history: [],
      raisedAt: ++requestClock,
      // The retained publication dates from the first barrier, so an
      // ambiguous barrier earlier in this episode leaves it ambiguous.
      ambiguous: [...barriers.values()].some(({ ambiguous }) => ambiguous),
      pending: new Map(barriers.get(source)?.pending),
      own: new Set(),
    }
    barriers.set(source, barrier)
    raisedBarriers.push(barrier)
  }
  // A replay whose participants all settled without a failure publishes.
  const lowerSettledBarriers = () => {
    for (const [source, barrier] of barriers) {
      if (barrier.failures.size === 0 && barrier.pending.size === 0) {
        barriers.delete(source)
        recoveries.push({ source, raisedAt: barrier.raisedAt })
      }
    }
    if (barriers.size === 0) retainedRows = undefined
  }
  // Returns whether the load joined a replay.
  const joinBarrier = (
    source: BarrierSource,
    load: Load,
    options: LoadSubsetOptions,
  ) => {
    const barrier = barriers.get(source)
    if (!barrier) return false
    barrier.pending.set(load, options)
    barrier.own.add(load)
    return true
  }
  const settleParticipant = (
    source: BarrierSource,
    load: Load,
    options: LoadSubsetOptions,
    ok: boolean,
  ) => {
    const barrier = barriers.get(source)
    // The replay has not failed, and other participants still load.
    const replayLoading =
      barrier !== undefined &&
      barrier.failures.size === 0 &&
      barrier.pending.has(load) &&
      barrier.pending.size > 1
    // An aborted request is obsolete demand, and a released one no longer
    // participates, so neither fails the replay.
    if (
      !ok &&
      barrier?.pending.has(load) &&
      barrier.own.has(load) &&
      !options.signal?.aborted
    ) {
      barrier.failures.set(load, options)
      barrier.history.push(load)
    }
    // A later load of the replay that loads a failed load's keys, such as
    // the retry the query starts at once, decides those keys, so that
    // failure no longer fails the replay (ARCHITECTURE.md law 17: a failure
    // counts for a key no later held load loaded).
    if (ok && barrier?.pending.has(load) && !options.signal?.aborted) {
      // Sibling success cannot decide another subscription's failure.
      // The public request-error comparison below enforces that distinction;
      // model self-consistency is not production calibration evidence.
      for (const failed of barrier.failures.keys()) {
        if (
          failed.subscription !== load.subscription &&
          loads.indexOf(failed) < loads.indexOf(load) &&
          failed.ordered === load.ordered &&
          failed.keys !== undefined &&
          [...failed.keys].every((key) => load.keys?.has(key))
        )
          reach.siblingSuccessfulCoverage++
        if (
          loads.indexOf(failed) < loads.indexOf(load) &&
          failed.subscription === load.subscription &&
          failed.ordered === load.ordered &&
          failed.keys !== undefined &&
          [...failed.keys].every((key) => load.keys?.has(key))
        ) {
          barrier.failures.delete(failed)
        }
      }
    }
    barrier?.pending.delete(load)
    // A replay completes when its last participant settles, so demand that
    // starts after it does not join it.
    lowerSettledBarriers()
    return replayLoading
  }
  const retireParticipants = (
    source: BarrierSource,
    options: LoadSubsetOptions,
  ) => {
    const barrier = barriers.get(source)
    if (!barrier) return
    const failures = barrier.failures.size
    for (const owned of [barrier.pending, barrier.failures]) {
      for (const [load, held] of owned) {
        if (held === options) {
          owned.delete(load)
        }
      }
    }
    // One failed demand retires while another still holds the barrier.
    if (barrier.failures.size > 0 && barrier.failures.size < failures) {
      reach.partialFailureRetirements++
    }
  }
  // A query's subscriptions to one source share one replay barrier, so a
  // load belongs to it whichever subscription issued it. A peer is another
  // query with its own barrier, and the adapter boundary cannot tell which
  // query issued a load.
  const oneSubscription = (_source: BarrierSource) => !scenario.peer
  const acquired = new Map<LoadSubsetOptions, number>()
  const held: Array<(ok: boolean) => void> = []
  const heldReceipts = new Map<(ok: boolean) => void, Load>()
  const holdLoad = (load: Load) =>
    new Promise<boolean>((resolve) => {
      held.push(resolve)
      heldReceipts.set(resolve, load)
    })
  // Driver receipts at the actual truncate, independent of model membership.
  // These select legal settlement orders and measure reach only.
  let markerSubscriptionsAtTruncate = new Set<
    LoadSubsetOptions[`subscription`]
  >()
  const hasPendingReplaySibling = (
    subscription: LoadSubsetOptions[`subscription`],
  ) =>
    loads.some(
      (load) =>
        load.source === `markers` &&
        load.outcome === `pending` &&
        load.subscription !== subscription &&
        markerSubscriptionsAtTruncate.has(load.subscription) &&
        !receiptOptions.get(load)?.signal?.aborted &&
        (acquired.get(receiptOptions.get(load)!) ?? 0) > 0,
    )
  const isNewSiblingReplayLoad = (options: LoadSubsetOptions) =>
    markerTruncates > 0 &&
    !markerSubscriptionsAtTruncate.has(options.subscription) &&
    ((markerCommitting &&
      [...markerSubscriptionsAtTruncate].some(
        (subscription) => subscription !== options.subscription,
      )) ||
      hasPendingReplaySibling(options.subscription))
  const noteNewSiblingFailure = (load: Load, options: LoadSubsetOptions) => {
    if (
      load.newSiblingReplay &&
      !options.signal?.aborted &&
      hasPendingReplaySibling(options.subscription)
    )
      reach.newSiblingReplayFailures++
  }
  let observingHistory = false
  let holding = false
  let truncates = 0
  const resetEvents: Array<ResetBoundaryEvent> = []
  const resetRequestIds = new WeakMap<LoadSubsetOptions, number>()
  let resetRequestCount = 0
  const resetRequestId = (options: LoadSubsetOptions) => {
    let id = resetRequestIds.get(options)
    if (id === undefined) {
      id = resetRequestCount++
      resetRequestIds.set(options, id)
    }
    return id
  }
  const currentCoverage =
    resetBoundaryProbe?.history.route === `current coverage`
  // Tokens correlate original receiving values; they do not classify authority.
  const resetIdentities = new WeakMap<object, number>()
  let resetIdentityCount = 0
  const resetIdentity = (value: object | undefined): number | undefined => {
    if (value === undefined) return undefined
    let id = resetIdentities.get(value)
    if (id === undefined) {
      id = resetIdentityCount++
      resetIdentities.set(value, id)
    }
    return id
  }
  const resetOptions = (options: LoadSubsetOptions): unknown =>
    JSON.parse(
      JSON.stringify({
        where: options.where,
        orderBy: options.orderBy,
        limit: options.limit,
        offset: options.offset,
        cursor: options.cursor,
        refetch: options.refetch,
      }),
    ) as unknown
  const resetRows = (rows: Iterable<OrderedRow>) =>
    [...rows].map(({ id, rank }) => ({ id, rank }))
  const resetRecord = (
    event: Omit<ResetBoundaryEvent, `sequence` | `truncate`>,
  ) => {
    if (!resetBoundaryProbe) return
    const entry = {
      ...event,
      sequence: resetEvents.length,
      truncate: truncates,
    }
    resetEvents.push(entry)
    resetBoundaryProbe.observe(entry)
  }
  const resetObserverTasks: Array<Promise<void>> = []
  const resetSourceTasks: Array<Promise<void>> = []
  let resetInResultObserver = false
  let resetOriginalResult: number | undefined
  let resetOnOriginalResult: (() => void) | undefined
  let throwNextUnload = false
  // Window moves whose settlement waits on held loads.
  const pendingMoves: Array<Promise<void>> = []
  // The source truncate is committing.
  let truncating = false
  let anyLoadFailed = false
  // The marker truncate is committing, and how many marker truncates ran.
  let markerCommitting = false
  let markerTruncates = 0
  let markerThrowArmed = false
  // A failed initial load is fatal too (error 229). The queries are created
  // below; a load can only fail after they start.
  const queries: Array<{ status: string }> = []
  // The queries that were still loading when a load failed: each may end in
  // an initial load failure.
  const failedWhileLoading = new Set<{ status: string }>()
  const noteLoadingFailure = () => {
    for (const query of queries)
      if (query.status === `loading`) failedWhileLoading.add(query)
  }
  // The driver observes each initiating keyed snapshot request's result
  // receipt and matches only the exact errors this history injected into
  // loads, so it uses no replay state, callback timing, or predicate
  // identity. A request that asks again for an established demand issues no
  // new snapshot request. The two failure premises that the keyed-request
  // campaign declares are measured this way.
  const injectedLoadFaults = new WeakSet<Error>()
  // Exact acquisition receipts, used only to measure the two failure
  // premises; this needs no referential stability of predicate expressions.
  const snapshotAcquisitions = new WeakSet<LoadSubsetOptions>()
  const initiatingRequestRejected = (error: unknown) => {
    if (error instanceof Error && injectedLoadFaults.has(error)) {
      recordFailureReach?.(`initiating-keyed-request-failed`)
    }
  }
  // Lazy join demand asks for keys; ordered and full-source loads do not.
  // An ordered tie request also has a `where` and no `orderBy`, but it asks
  // for rows by rank, so it is not demand.
  const readsRank = (expression: unknown): boolean =>
    Array.isArray(expression)
      ? expression.some(readsRank)
      : typeof expression === `object` && expression !== null
        ? Object.entries(expression).some(([field, value]) =>
            field === `path` && Array.isArray(value)
              ? value.includes(`rank`)
              : readsRank(value),
          )
        : false
  const isDemand = (options: LoadSubsetOptions) =>
    options.where !== undefined &&
    options.orderBy === undefined &&
    !readsRank(options.where)
  // Request-error account (ARCHITECTURE.md law 16; glossary, "request
  // error"). After initial-query readiness, a failed lazy demand load is a
  // request error on the query's own node. The error stays until one of these
  // meets it:
  // - its demand retires, which aborts its request and unloads it;
  // - a later load of the same subscription asks for some of its keys: that newer
  //   request of the demand decides them, and keys it no longer asks for
  //   left the demand (ARCHITECTURE.md law 16: a lazy demand's error clears
  //   when that demand settles or is released; a key's latest load decides
  //   it);
  // - a later load of the same subscription covers its keys;
  // - a replay of its source that rose after the failure completes, since a
  //   replay asks again for every held demand.
  // A failure that joins a replay waits for its subscription's verdict,
  // which comes once that subscription's participants settled, so it owes
  // no error before then. The barrier that holds publication stays shared
  // across the query's subscriptions to the source. A sibling's successful
  // load cannot decide this demand's error. Keys come from evaluating the request's
  // `where` over a small key domain, independent of production's bookkeeping.
  // The account combines the production concepts of a failed request and the
  // replay verdict that decides it; it names no production structure.
  let requestClock = 0
  const keyDomain = Array.from({ length: 14 }, (_, index) => index - 2)
  const requestedKeys = (source: BarrierSource, options: LoadSubsetOptions) =>
    new Set(
      keyDomain.filter(
        (id) =>
          !options.where ||
          evaluateReferenceExpression(
            options.where,
            source === `markers` ? { id, rowId: id } : { id, rank: 0 },
          ) === true,
      ),
    )
  type RequestFailure = {
    // The failed load; its injected error is the failure the node lists.
    load: Load
    source: BarrierSource
    options: LoadSubsetOptions
    keys: Set<number>
    at: number
    // The replay the load joined, whose verdict decides it.
    barrier?: Barrier
  }
  const requestFailures: Array<RequestFailure> = []
  const loadedKeys: Array<{
    source: BarrierSource
    subscription: LoadSubsetOptions[`subscription`]
    keys: Set<number>
    at: number
  }> = []
  const recoveries: Array<{ source: BarrierSource; raisedAt: number }> = []
  const unloaded = new WeakSet<LoadSubsetOptions>()
  const allReady = () => queries.every(({ status }) => status === `ready`)
  const recordLoaded = (
    source: BarrierSource,
    keys: Set<number>,
    options: LoadSubsetOptions,
  ) => {
    // A load of a subscription succeeds while a failure of that subscription
    // that it does not cover is still owed: the state in which a hold that
    // records no failed demand could complete early.
    if (
      requestFailures.some(
        (failure) =>
          failure.source === source &&
          failure.options.subscription === options.subscription &&
          requestErrorOwed(failure) &&
          [...failure.keys].some((key) => !keys.has(key)),
      )
    )
      reach.successWhileSubscriptionOwes++
    // Later successful coverage by this subscription is a recovery control.
    // Coverage by a sibling cannot decide this subscription's failure.
    if (
      loads.some(
        (earlier) =>
          earlier.newSiblingReplay &&
          earlier.outcome === `failed` &&
          earlier.source === source &&
          earlier.subscription === options.subscription &&
          [...(earlier.keys ?? [])].every((key) => keys.has(key)),
      )
    )
      reach.newSiblingReplayRecoveries++
    loadedKeys.push({
      source,
      subscription: options.subscription,
      keys,
      at: ++requestClock,
    })
  }
  const recordRequestFailure = (
    load: Load,
    source: BarrierSource,
    options: LoadSubsetOptions,
    startedReady: boolean,
    participant: boolean,
  ) => {
    if (!startedReady || !allReady() || !isDemand(options)) return
    if (options.signal?.aborted) return
    requestFailures.push({
      load,
      source,
      options,
      keys: requestedKeys(source, options),
      at: ++requestClock,
      barrier: participant ? barriers.get(source) : undefined,
    })
  }
  const requestErrorOwed = (failure: RequestFailure) => {
    if (failure.options.signal?.aborted || unloaded.has(failure.options))
      return false
    // A subscription's replay fails once its own participants settled
    // (ARCHITECTURE.md law 17); only a success also waits for the query's
    // other subscriptions to the source. Each load names the subscription
    // that issued it, so the verdict waits for that subscription's loads.
    const { barrier } = failure
    if (
      barrier &&
      barriers.get(failure.source) === barrier &&
      [...barrier.pending.values()].some(
        ({ subscription }) => subscription === failure.options.subscription,
      )
    )
      return false
    const at = loads.indexOf(failure.load)
    const askedLater = loads.some(
      (later, index) =>
        index > at &&
        later.source === failure.source &&
        later.subscription === failure.options.subscription &&
        !later.ordered &&
        [...failure.keys].some((key) => later.keys?.has(key)),
    )
    if (askedLater) return false
    const covered = loadedKeys.some(
      (loaded) =>
        loaded.source === failure.source &&
        loaded.subscription === failure.options.subscription &&
        loaded.at > failure.at &&
        [...failure.keys].every((key) => loaded.keys.has(key)),
    )
    const recovered = recoveries.some(
      (recovery) =>
        recovery.source === failure.source && recovery.raisedAt > failure.at,
    )
    return !covered && !recovered
  }
  // The truncate count of its source when each request was first issued. A
  // replay asks again for a held demand with the same request data, because
  // request data is immutable (ARCHITECTURE.md), and a new demand builds a
  // new `where`. So a load whose `where` was first issued before its source's
  // latest truncate is a replay load.
  const firstIssued = new WeakMap<object, number>()
  // A load belongs to a recovery when it is a replay load, or when the graph
  // starts it while its source's truncate commits.
  const belongsToRecovery = (
    options: LoadSubsetOptions,
    sourceTruncates: number,
    committing: boolean,
  ) => {
    const where = options.where
    if (!where) return committing
    if (!firstIssued.has(where)) firstIssued.set(where, sourceTruncates)
    const replay = firstIssued.get(where)! < sourceTruncates
    // The campaigns require replay loads, so production that rebuilt request
    // data for a replay fails this witness instead of making every replay
    // load look like new demand.
    if (replay && isDemand(options)) reach.replayLoads++
    return committing || replay
  }
  let violation: string | undefined
  // The faults this history injects. They may surface as rejected loads, as
  // thrown releases, or as errors the subscription rethrows from a microtask,
  // which is how it reports async subscriber errors. Any other escaped error
  // is a broken law.
  const injected = new WeakSet<Error>()
  // Release faults. A cleanup failure does not fail the load it follows
  // (ARCHITECTURE.md), so a window move rejected only by one still moved.
  const cleanupFaults = new WeakSet<Error>()
  const moveRejections: Array<unknown> = []
  const earlyReleaseReceipts: Array<{
    error: Error
    pendingReplay: boolean
    replayUnsettled: boolean
  }> = []
  const checkReleaseMoveRejection = (error: unknown) => {
    oracleAssertion(`release error cannot reject a window move`, () =>
      expect(error instanceof Error && cleanupFaults.has(error)).toBe(false),
    )
  }
  const inject = (error: Error) => {
    injected.add(error)
    return error
  }
  const injectLoad = (error: Error, options: LoadSubsetOptions) => {
    injectedLoadFaults.add(error)
    if (
      options.where !== undefined &&
      options.orderBy === undefined &&
      !snapshotAcquisitions.has(options)
    ) {
      recordFailureReach?.(`keyed-reacquisition-failed`)
    }
    return inject(error)
  }
  let escaped: CapturedError = { kind: `absent` }
  const escapedError = () => escaped
  const recordEscaped = (error: unknown) => {
    escaped = observeFirstError(escaped, error)
  }
  // Adapter callbacks set these flags, so read them through a call.
  const faultExcusesWindow = () => anyLoadFailed
  const anyLoadFailedNow = () => anyLoadFailed
  const reach: OrderedReach = {
    settlementThrows: 0,
    throwsAfterReplay: 0,
    replayStartThrows: 0,
    heldAcrossTruncate: 0,
    failedLoads: 0,
    settledWindowChecks: 0,
    tiedWindows: 0,
    peerChecks: 0,
    windowMoves: 0,
    descendingRuns: scenario.direction === `desc` ? 1 : 0,
    joinedRuns: scenario.joined ? 1 : 0,
    includeChecks: 0,
    markChanges: 0,
    antiJoinedRuns: scenario.joined === `none` ? 1 : 0,
    innerJoinedRuns: scenario.joined === `inner` ? 1 : 0,
    markerLoads: 0,
    markerTruncates: 0,
    terminalErrors: 0,
    requestErrors: 0,
    requestErrorChecks: 0,
    successWhileSubscriptionOwes: 0,
    deferredMoveRejections: 0,
    ownReplayFailureComparisons: 0,
    siblingReplayFailureComparisons: 0,
    siblingSuccessfulCoverage: 0,
    siblingRequestErrorChecks: 0,
    lateSiblingSettlements: 0,
    retryWhileSiblingLoads: 0,
    newSiblingReplayFailures: 0,
    newSiblingReplayRetirements: 0,
    newSiblingReplayRecoveries: 0,
    replayLoads: 0,
    abortRejections: 0,
    preloadChecks: 0,
    heldPublicationChecks: 0,
    retainedFailedReplays: 0,
    participantDemandFailures: 0,
    includeDemandFailures: 0,
    siblingDemandFailures: 0,
    failedSiblingDemandFailures: 0,
    siblingSettlesDuringFailedSiblingWork: 0,
    thrownReplayDemands: 0,
    partialFailureRetirements: 0,
    preloadReplayFailures: 0,
    discardedReplayMoves: 0,
  }
  type Marker = { id: number; rowId: number }
  let markerSync!: Parameters<SyncConfig<Marker, number>[`sync`]>[0]
  const installedMarkers = new Set<number>()
  // The query reads the marker source through a join, an include, or both.
  const readsMarkers = scenario.joined !== false || scenario.includes
  const onDemandMarkers = readsMarkers && scenario.markerMode === `on-demand`
  const markers = createCollection<Marker, number>({
    getKey: (marker) => marker.id,
    ...(onDemandMarkers
      ? { syncMode: `on-demand` as const, autoIndex: `eager` as const }
      : {}),
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        markerSync = operations
        if (!onDemandMarkers) {
          operations.begin()
          for (const id of marked) {
            operations.write({ type: `insert`, value: { id, rowId: id } })
            installedMarkers.add(id)
          }
          operations.commit()
          operations.markReady()
          return
        }
        operations.markReady()
        return {
          // Marker loads share the history's held and failing loads, so
          // joined work can stay pending or fail. An armed load throws while
          // it starts: it joins its source's replay like any load, fails at
          // once, and is judged by the same recovery rule as a rejection.
          loadSubset: (options) => {
            if (markerThrowArmed) {
              markerThrowArmed = false
              // A throw is a rejection (ARCHITECTURE.md): the load holds its
              // owner, whose release unloads it.
              acquired.set(options, (acquired.get(options) ?? 0) + 1)
              const load: Load = {
                subscription: options.subscription,
                epoch: truncates,
                outcome: `failed`,
                source: `markers`,
                keys: requestedKeys(`markers`, options),
              }
              load.markerTruncate = markerTruncates
              load.newSiblingReplay = isNewSiblingReplayLoad(options)
              receiptOptions.set(load, options)
              // This retry premise is measured when the real adapter receives
              // another load of a failed demand while its sibling still loads.
              if (
                load.newSiblingReplay &&
                loads.some(
                  (earlier) =>
                    earlier.subscription === load.subscription &&
                    earlier.outcome === `failed` &&
                    [...(earlier.keys ?? [])].every((key) =>
                      load.keys?.has(key),
                    ),
                )
              )
                reach.retryWhileSiblingLoads++
              loads.push(load)
              reach.markerLoads++
              // The throw happens while the subscription registers the
              // demand, so the barrier here is the replay's state then. One
              // whose participants all retired or settled has completed, and
              // the demand does not join it. A replay that no participant
              // joined yet is still starting its loads, which hold
              // publication (ARCHITECTURE.md), so a throw then joins it.
              const open = barriers.get(`markers`)
              const participant =
                open !== undefined &&
                (open.pending.size > 0 ||
                  open.failures.size > 0 ||
                  open.own.size === 0) &&
                joinBarrier(`markers`, load, options)
              // A throw that joins a replay that is only loading.
              const strict =
                participant && !open.ambiguous && open.failures.size === 0
              const recovery =
                belongsToRecovery(options, markerTruncates, markerCommitting) ||
                (participant && oneSubscription(`markers`))
              noteNewSiblingFailure(load, options)
              settleParticipant(`markers`, load, options, false)
              // A load that threw acquired nothing, so the adapter never sees
              // its demand retire, and any graph run can retire it. The
              // marker barrier's retention is ambiguous from here to the end
              // of its episode (see Limits).
              if (open) open.ambiguous = true
              anyLoadFailed = true
              // A throw inside a replay that is only loading.
              if (recovery && strict && isDemand(options)) {
                reach.thrownReplayDemands++
              }
              noteLoadingFailure()
              reach.failedLoads++
              const thrown = inject(new Error(`marker load threw`))
              load.error = thrown
              injectedLoadFaults.add(thrown)
              throw thrown
            }
            return (async () => {
              const startedReady = allReady()
              acquired.set(options, (acquired.get(options) ?? 0) + 1)
              const load: Load = {
                subscription: options.subscription,
                epoch: truncates,
                outcome: `pending`,
                source: `markers`,
                keys: requestedKeys(`markers`, options),
              }
              load.markerTruncate = markerTruncates
              load.newSiblingReplay = isNewSiblingReplayLoad(options)
              receiptOptions.set(load, options)
              // This retry premise is measured when the real adapter receives
              // another load of a failed demand while its sibling still loads.
              if (
                load.newSiblingReplay &&
                loads.some(
                  (earlier) =>
                    earlier.subscription === load.subscription &&
                    earlier.outcome === `failed` &&
                    [...(earlier.keys ?? [])].every((key) =>
                      load.keys?.has(key),
                    ),
                )
              )
                reach.retryWhileSiblingLoads++
              loads.push(load)
              reach.markerLoads++
              const participant = joinBarrier(`markers`, load, options)
              // Records the request's first truncate count and replay reach.
              belongsToRecovery(options, markerTruncates, markerCommitting)
              // The two demand origins behind the marker barrier: a demand
              // asked for again, while every query is ready, and new demand
              // that the graph starts while the marker truncate commits.
              const reload =
                options.where !== undefined &&
                firstIssued.get(options.where)! < markerTruncates
              const settledReplay =
                reload &&
                isDemand(options) &&
                queries.length > 0 &&
                queries.every(({ status }) => status === `ready`)
              const newDemandDuringReplay =
                !reload && markerCommitting && isDemand(options)
              if (holding) {
                const ok = await holdLoad(load)
                if (!ok) {
                  // The source's replay had already failed and still holds
                  // publication when this load fails.
                  const barrierFailed =
                    (barriers.get(`markers`)?.failures.size ?? 0) > 0
                  noteNewSiblingFailure(load, options)
                  const replayLoading = settleParticipant(
                    `markers`,
                    load,
                    options,
                    false,
                  )
                  load.outcome = `failed`
                  anyLoadFailed = true
                  // A demand the graph started after the commit fails inside
                  // the replay.
                  if (
                    participant &&
                    !options.signal?.aborted &&
                    oneSubscription(`markers`) &&
                    !markerCommitting &&
                    isDemand(options)
                  ) {
                    // While other participants still load.
                    if (replayLoading) {
                      reach.participantDemandFailures++
                      if (scenario.includes) reach.includeDemandFailures++
                    }
                    // The query both joins and includes the marker source, so
                    // two of its subscriptions share the barrier.
                    if (scenario.includes && scenario.joined) {
                      reach.siblingDemandFailures++
                      // After the shared replay failed: the subscription whose
                      // demand fails may have finished its own replay.
                      if (barrierFailed) reach.failedSiblingDemandFailures++
                    }
                  }
                  if (queries.some(({ status }) => status === `loading`)) {
                    // Lazy demand in a replay failed before the first ready.
                    if (participant && isDemand(options)) {
                      reach.preloadReplayFailures++
                    }
                  }
                  noteLoadingFailure()
                  recordRequestFailure(
                    load,
                    `markers`,
                    options,
                    startedReady,
                    participant,
                  )
                  if (!options.signal?.aborted) {
                    if (newDemandDuringReplay)
                      recordReach(`new-demand-failed-during-marker-replay`)
                    if (settledReplay)
                      recordReach(`settled-marker-demand-replay-failed`)
                  }
                  reach.failedLoads++
                  load.error = injectLoad(
                    new Error(`marker load failed`),
                    options,
                  )
                  throw load.error
                }
              } else await Promise.resolve()
              if (options.signal?.aborted) {
                load.outcome = `ok`
                settleParticipant(`markers`, load, options, true)
                if (scenario.abortedMarkerLoads === `resolve`) return
                reach.abortRejections++
                throw inject(
                  Object.assign(new Error(`marker load aborted`), {
                    name: `AbortError`,
                  }),
                )
              }
              operations.begin()
              for (const id of marked) {
                const value = { id, rowId: id }
                if (
                  options.where &&
                  evaluateReferenceExpression(options.where, value) !== true
                ) {
                  continue
                }
                operations.write({
                  type: markers.has(id) ? `update` : `insert`,
                  value,
                })
                installedMarkers.add(id)
              }
              await operations.commit()
              load.outcome = `ok`
              const markerBarrier = barriers.get(`markers`)
              if (
                markerBarrier?.pending.has(load) &&
                ![...markerBarrier.pending.keys()].some(
                  (other) =>
                    other !== load &&
                    other.subscription === load.subscription &&
                    !receiptOptions.get(other)?.signal?.aborted,
                ) &&
                ![...markerBarrier.failures.keys()].some(
                  (failed) => failed.subscription === load.subscription,
                ) &&
                [...markerBarrier.pending.keys()].some(
                  (other) =>
                    other.subscription !== load.subscription &&
                    !receiptOptions.get(other)?.signal?.aborted &&
                    loads.some(
                      (earlier) =>
                        earlier.subscription === other.subscription &&
                        earlier.outcome === `failed` &&
                        earlier.markerTruncate === markerTruncates,
                    ),
                )
              ) {
                reach.siblingSettlesDuringFailedSiblingWork++
              }
              // The load settles once its rows apply.
              settleParticipant(`markers`, load, options, true)
              recordLoaded(
                `markers`,
                requestedKeys(`markers`, options),
                options,
              )
            })()
          },
          unloadSubset: (options) => {
            // During commands, same-truncate unload retires a failed demand;
            // final cleanup and a newer replay's acquisition renewal do not
            // supply this reach witness.
            if (
              observingHistory &&
              loads.some(
                (load) =>
                  receiptOptions.get(load) === options &&
                  load.newSiblingReplay &&
                  load.outcome === `failed` &&
                  load.markerTruncate === markerTruncates,
              )
            )
              reach.newSiblingReplayRetirements++
            unloaded.add(options)
            retireParticipants(`markers`, options)
            const count = acquired.get(options) ?? 0
            if (count === 0) {
              violation ??= `marker unloadSubset released a demand it did not hold`
            }
            acquired.set(options, count - 1)
          },
        }
      },
    },
  })
  let sync!: Parameters<SyncConfig<OrderedRow, number>[`sync`]>[0]
  observationScope.defer(() => {
    const cleanup = markers.cleanup()
    if (currentReceiver) currentCleanupTasks.push(cleanup)
    return cleanup
  })
  const source = createCollection<OrderedRow, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: continuationProbe?.indexed === false ? `off` : `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        sync = operations
        sync.markReady()
        const rootLoader = {
          loadSubset: async (options: LoadSubsetOptions) => {
            const startedReady = allReady()
            acquired.set(options, (acquired.get(options) ?? 0) + 1)
            const load: Load = {
              subscription: options.subscription,
              epoch: truncates,
              outcome: `pending`,
              source: `rows`,
              keys: requestedKeys(`rows`, options),
              ordered: options.orderBy !== undefined,
            }
            if (continuationProbe || resetBoundaryProbe)
              receiptOptions.set(load, options)
            loads.push(load)
            const receiving: CurrentSourceRead | undefined = currentReceiver
              ? { options, state: `pending`, applied: false }
              : undefined
            if (receiving) currentReads.push(receiving)
            if (resetBoundaryProbe)
              resetRecord({
                kind: `request issued`,
                request: resetRequestId(options),
                options: resetOptions(options),
                aborted: options.signal?.aborted ?? false,
                ...(currentCoverage
                  ? {
                      acquisition: resetIdentity(options),
                      subscription: resetIdentity(options.subscription),
                    }
                  : {}),
              })
            const participant = joinBarrier(`rows`, load, options)
            belongsToRecovery(options, truncates, truncating)
            if (holding) {
              if (resetBoundaryProbe)
                resetRecord({
                  kind: `request held`,
                  request: resetRequestId(options),
                  options: resetOptions(options),
                })
              const ok = await holdLoad(load)
              // A held adapter result already exists before this window call.
              // Reject that actual result; a later acquisition is not required.
              const sourceLoadError =
                currentWindowCalled && !options.signal?.aborted
                  ? currentReceiver?.sourceLoadError
                  : undefined
              if (!ok || sourceLoadError) {
                const replayLoading = settleParticipant(
                  `rows`,
                  load,
                  options,
                  false,
                )
                load.outcome = `failed`
                anyLoadFailed = true
                // A demand the graph started after the commit, failing
                // while its replay still loads.
                if (
                  participant &&
                  replayLoading &&
                  !options.signal?.aborted &&
                  oneSubscription(`rows`) &&
                  !truncating &&
                  isDemand(options)
                ) {
                  reach.participantDemandFailures++
                }
                if (queries.some(({ status }) => status === `loading`)) {
                  // Lazy demand in a replay failed before the first ready.
                  if (participant && isDemand(options)) {
                    reach.preloadReplayFailures++
                  }
                }
                noteLoadingFailure()
                recordRequestFailure(
                  load,
                  `rows`,
                  options,
                  startedReady,
                  participant,
                )
                reach.failedLoads++
                load.error = injectLoad(
                  sourceLoadError ?? new Error(`load failed`),
                  options,
                )
                if (sourceLoadError)
                  currentReceiver?.capture?.(
                    `native source load fault`,
                    load.error,
                  )
                throw load.error
              }
            } else await Promise.resolve()
            if (options.signal?.aborted) {
              load.outcome = `ok`
              settleParticipant(`rows`, load, options, true)
              return
            }
            const rows = [...truth.values()]
              .filter(
                (row) =>
                  (!options.where ||
                    evaluateReferenceExpression(options.where, row) === true) &&
                  (!options.cursor ||
                    evaluateReferenceExpression(
                      options.cursor.whereFrom,
                      row,
                    ) === true),
              )
              .sort((left, right) => {
                const direction =
                  options.orderBy?.[0]?.compareOptions.direction === `desc`
                    ? -1
                    : 1
                return (
                  direction * (left.rank - right.rank) || left.id - right.id
                )
              })
            const offset = options.cursor ? 0 : (options.offset ?? 0)
            const selected = rows.slice(
              offset,
              options.limit === undefined ? undefined : offset + options.limit,
            )
            if (resetBoundaryProbe)
              resetRecord({
                kind: `rows selected`,
                request: resetRequestId(options),
                options: resetOptions(options),
                rows: resetRows(selected),
              })
            sync.begin()
            // A provider answers a load with every row it selects; a replay
            // after a truncate must redeliver them.
            for (const value of selected) {
              sync.write({
                type: source.has(value.id) ? `update` : `insert`,
                value,
              })
              installed.set(value.id, value)
            }
            const receipt = sync.commit()
            if (receiving) {
              receiving.receipt = receipt
              currentReceiver?.capture?.(`applied receipt`, receipt)
            }
            if (currentCoverage)
              resetRecord({
                kind: `receipt provided`,
                request: resetRequestId(options),
                receipt: receipt === true ? undefined : resetIdentity(receipt),
                resultChannel: receipt === true ? `true` : `promise`,
                rows: resetRows(selected),
              })
            const applied = () => {
              if (resetBoundaryProbe)
                resetRecord({
                  kind: `rows applied`,
                  request: resetRequestId(options),
                  rows: resetRows(selected),
                  resultChannel: receipt === true ? `true` : `promise`,
                  ...(currentCoverage
                    ? {
                        receipt:
                          receipt === true ? undefined : resetIdentity(receipt),
                      }
                    : {}),
                })
            }
            if (receipt === true) applied()
            await receipt
            if (receipt !== true) applied()
            if (receiving) receiving.applied = true
            load.outcome = `ok`
            // The load settles once its rows apply.
            settleParticipant(`rows`, load, options, true)
            // An ordered load covers the rows it selected; a keyed load, the
            // keys it asked for.
            recordLoaded(
              `rows`,
              options.orderBy
                ? new Set(selected.map(({ id }) => id))
                : requestedKeys(`rows`, options),
              options,
            )
          },
          unloadSubset: (options: LoadSubsetOptions) => {
            unloaded.add(options)
            retireParticipants(`rows`, options)
            const count = acquired.get(options) ?? 0
            if (count === 0) {
              violation ??= `unloadSubset released a demand it did not hold`
            }
            acquired.set(options, count - 1)
            if (currentCoverage)
              resetRecord({
                kind: `acquisition released`,
                request: resetRequestId(options),
                acquisition: resetIdentity(options),
                acquisitionCount: count - 1,
                aborted: options.signal?.aborted ?? false,
              })
            if (!throwNextUnload) return
            throwNextUnload = false
            // Keep the existing timing reach counters; release errors at
            // every cut obey the same no-load/replay/window-failure law.
            const replayUnsettled =
              truncating ||
              (truncates > 0 &&
                loads.some(
                  ({ epoch, outcome }) =>
                    epoch === truncates && outcome === `pending`,
                ))
            if (replayUnsettled) reach.replayStartThrows++
            else if (truncates > 0) reach.throwsAfterReplay++
            else reach.settlementThrows++
            const failure = inject(new Error(`unload failed`))
            if (releaseFaultProbe) {
              earlyReleaseReceipts.push({
                error: failure,
                pendingReplay:
                  options.subscription instanceof CollectionSubscription &&
                  options.subscription.pendingTruncateReplacement !== undefined,
                replayUnsettled,
              })
            }
            cleanupFaults.add(failure)
            throw failure
          },
        }
        if (currentReceiver) {
          const loadSubset = rootLoader.loadSubset
          rootLoader.loadSubset = (options) => {
            const result = loadSubset(options)
            const fact = currentReads[currentReads.length - 1]
            if (!fact || fact.options !== options)
              throw new Error(`Current receiver lost the original source call`)
            fact.result = result
            currentReceiver.capture?.(`original source result`, result)
            currentObserverTasks.push(
              result.then(
                () => {
                  fact.state = `fulfilled`
                },
                (error: unknown) => {
                  fact.state = `rejected`
                  fact.error = error
                },
              ),
            )
            return result
          }
          if (currentReceiver.sourceCleanupError)
            Object.assign(rootLoader, {
              cleanup: () => {
                throw currentReceiver.sourceCleanupError
              },
            })
        }
        if (resetBoundaryProbe) {
          const loadSubset = rootLoader.loadSubset
          rootLoader.loadSubset = (options) => {
            const result = loadSubset(options)
            if (currentCoverage)
              resetRecord({
                kind: `adapter result provided`,
                request: resetRequestId(options),
                resultChannel: `promise`,
                result: resetIdentity(result),
                acquisition: resetIdentity(options),
              })
            resetObserverTasks.push(
              result
                .then(
                  () =>
                    resetRecord({
                      kind: `adapter fulfilled`,
                      request: resetRequestId(options),
                      aborted: options.signal?.aborted ?? false,
                      ...(currentCoverage
                        ? { result: resetIdentity(result) }
                        : {}),
                    }),
                  (error: unknown) => {
                    resetRecord({
                      kind: `adapter rejected`,
                      request: resetRequestId(options),
                      aborted: options.signal?.aborted ?? false,
                      error,
                    })
                  },
                )
                .catch((error: unknown) => observationScope.onError(error)),
            )
            return result
          }
        }
        return rootLoader
      },
    },
  })
  const query = () =>
    createLiveQueryCollection((q) => {
      const from = q.from({ row: source })
      const filtered =
        scenario.joined === `inner`
          ? from.innerJoin({ marker: markers }, ({ row, marker }) =>
              eq(row.id, marker.rowId),
            )
          : scenario.joined
            ? from
                .leftJoin({ marker: markers }, ({ row, marker }) =>
                  eq(row.id, marker.rowId),
                )
                .where(({ marker }) =>
                  scenario.joined === `none`
                    ? isUndefined(marker.rowId)
                    : not(isUndefined(marker.rowId)),
                )
            : from
      return filtered
        .orderBy(({ row }) => row.rank, scenario.direction)
        .offset(scenario.offset)
        .limit(scenario.limit)
        .select(({ row }) =>
          scenario.includes
            ? {
                id: row.id,
                rank: row.rank,
                markers: toArray(
                  q
                    .from({ child: markers })
                    .where(({ child }) => eq(child.rowId, row.id))
                    .select(({ child }) => child.id),
                ),
              }
            : { id: row.id, rank: row.rank },
        )
    })
  observationScope.defer(() => {
    const cleanup = source.cleanup()
    if (currentReceiver) currentCleanupTasks.push(cleanup)
    return cleanup
  })
  const receivedSnapshot = (_result: unknown, acquisition: LoadSubsetOptions) =>
    snapshotAcquisitions.add(acquisition)
  if (currentReceiver) {
    currentReceiver.capture?.(
      `native source subscribe before observer`,
      source.subscribeChanges,
    )
    observeAllSnapshotResults(
      observationScope,
      source,
      (result, options, release) => {
        recordCurrentResult(result, options, release)
        // Preserve the old keyed admission recorder, without stacking two
        // replacements of one method inside the same restoration scope.
        if (options.where !== undefined && options.orderBy === undefined) {
          receivedSnapshot(result, options)
          if (result !== true) void result.catch(initiatingRequestRejected)
        }
      },
      (method) => currentUnobserved.push(method),
    )
  } else
    observeSnapshotRequests(
      observationScope,
      source,
      receivedSnapshot,
      initiatingRequestRejected,
    )
  observeSnapshotRequests(
    observationScope,
    markers,
    receivedSnapshot,
    initiatingRequestRejected,
  )
  if (resetBoundaryProbe) {
    observeOrderedSnapshotResults(
      observationScope,
      source,
      (result, options) => {
        const request = resetRequestId(options)
        const issuedTruncate = truncates
        resetRecord({
          kind: `result provided`,
          request,
          resultChannel: result === true ? `true` : `promise`,
          options: resetOptions(options),
          aborted: options.signal?.aborted ?? false,
          ...(currentCoverage
            ? {
                result: result === true ? undefined : resetIdentity(result),
                acquisition: resetIdentity(options),
                subscription: resetIdentity(options.subscription),
              }
            : {}),
        })
        if (issuedTruncate === 0 && resetOriginalResult === undefined)
          resetOriginalResult = request
        if (result === true) return
        resetObserverTasks.push(
          result
            .then(
              () => {
                resetInResultObserver = true
                try {
                  resetRecord({
                    kind: `result fulfilled`,
                    request,
                    resultChannel: `promise`,
                    aborted: options.signal?.aborted ?? false,
                    ...(currentCoverage
                      ? { result: resetIdentity(result) }
                      : {}),
                  })
                  if (request === resetOriginalResult) resetOnOriginalResult?.()
                } finally {
                  resetInResultObserver = false
                }
              },
              (error: unknown) => {
                resetRecord({
                  kind: `result rejected`,
                  request,
                  aborted: options.signal?.aborted ?? false,
                  error,
                })
                if (!options.signal?.aborted) observationScope.onError(error)
              },
            )
            .catch((error: unknown) => observationScope.onError(error)),
        )
      },
    )
    observationScope.defer(() => Promise.all(resetObserverTasks))
  }
  const live = query()
  observationScope.defer(() => {
    if (currentReceiver && currentLiveCleanup) return currentLiveCleanup
    const cleanup = live.cleanup()
    if (currentReceiver) {
      currentLiveCleanup = cleanup
      currentCleanupTasks.push(cleanup)
    }
    return cleanup
  })
  queries.push(live)
  // A peer reads the same source; its leases must survive the first
  // query's retirements, so its window obeys the same law.
  const peer = scenario.peer ? query() : undefined
  if (peer) observationScope.defer(() => peer.cleanup())
  if (peer) queries.push(peer)
  // After initial-query readiness no load failure ends the query
  // (ARCHITECTURE.md law 16), so a terminal error needs a load that failed
  // while the query was still loading: an initial load failure.
  const checkTerminal = (label: string, shown: { status: string }) => {
    oracleAssertion(`${label}: terminal error`, () =>
      expect(failedWhileLoading.has(shown), `${label}: terminal error`).toBe(
        true,
      ),
    )
  }
  // At a cut, a query that has not ended lists each failure the account
  // owes among its node's open request failures, by the injected error
  // object. With a peer, the adapter cannot tell which query issued a load,
  // so either query's node may list it.
  const checkRequestErrors = (label: string) => {
    if (queries.some(({ status }) => status !== `ready`)) return
    const owed = requestFailures.filter(requestErrorOwed)
    if (owed.length === 0) return
    reach.requestErrorChecks++
    for (const failure of owed) {
      // Reach is measured at the health assertion, after a sibling asked
      // for overlapping keys that cannot decide this subscription's error.
      if (
        loads.some(
          (later, index) =>
            index > loads.indexOf(failure.load) &&
            later.source === failure.source &&
            later.subscription !== failure.options.subscription &&
            !later.ordered &&
            [...failure.keys].some((key) => later.keys?.has(key)),
        )
      )
        reach.siblingRequestErrorChecks++
      oracleAssertion(
        `${label}: request error for "${failure.load.error?.message}" on keys ${[...failure.keys].join()}`,
        () =>
          expect(
            [live, peer].some((candidateQuery) =>
              candidateQuery?.health.error?.errors.some(
                ({ cause }) => cause === failure.load.error,
              ),
            ),
            `${label}: request error for "${failure.load.error?.message}" on keys ${[...failure.keys].join()}`,
          ).toBe(true),
      )
    }
  }
  // Replay error identity (ARCHITECTURE.md, "Replay participants and
  // failure"; maintainer decision): a deferred window move whose replay
  // fails rejects with that replay's own error, its earliest failure that
  // still decides it. Law 17 decides which failures count: one whose demand
  // retired, one that a later failure of the same request replaced, as a
  // retry does, and one whose keys a later load of the replay covers without
  // failing, as a demand's replacement does, no longer count. A failure of a
  // load in no waited replay is the move's own window failure after it
  // resumed, which this law does not judge.
  // The source-wide barrier combines subscriptions only for publication.
  // Their verdicts remain separate: a sibling can fail while another replay
  // still loads. Only failures of the rejecting subscription compete for its
  // earliest error. Subscription identity comes from adapter request data.
  const covers = (later: Load, earlier: Load) =>
    later.subscription === earlier.subscription &&
    later.ordered === earlier.ordered &&
    later.keys !== undefined &&
    earlier.keys !== undefined &&
    [...earlier.keys].every((key) => later.keys!.has(key))
  const stillDecides = (barrier: Barrier, earlier: Load, at: number) =>
    barrier.failures.has(earlier) &&
    barrier.history.slice(at + 1).every((later) => !covers(later, earlier)) &&
    [...barrier.own].every(
      (later) =>
        loads.indexOf(later) < loads.indexOf(earlier) ||
        later === earlier ||
        later.outcome === `failed` ||
        !covers(later, earlier),
    )
  const checkReplayError = (
    move: number,
    error: Error,
    waitedReplays: Array<Barrier>,
  ) => {
    const candidates = waitedReplays.filter(({ history: replayHistory }) =>
      replayHistory.some((load) => load.error === error),
    )
    if (candidates.length === 0) return
    reach.deferredMoveRejections++
    const rejected = loads.find((load) => load.error === error)!
    for (const barrier of candidates) {
      if (
        barrier.history.filter(
          (load) => load.subscription === rejected.subscription,
        ).length > 1
      )
        reach.ownReplayFailureComparisons++
      if (
        barrier.history.some(
          (load) => load.subscription !== rejected.subscription,
        )
      )
        reach.siblingReplayFailureComparisons++
    }
    const earliest = candidates.some((barrier) =>
      barrier.history
        .slice(
          0,
          barrier.history.findIndex((load) => load.error === error),
        )
        .every(
          (earlier, at) =>
            earlier.subscription !== rejected.subscription ||
            !stillDecides(barrier, earlier, at),
        ),
    )
    if (!earliest)
      moveErrorViolation ??= `move ${move} rejected with "${error.message}", not its replay's earliest failure that still decides it`
  }
  // A subscriber keeps each live query from garbage collection while a
  // history waits on held loads.
  // A history during preload starts with every load held, including the
  // loads that the first subscriber starts.
  holding = scenario.historyDuringPreload
  for (const collection of [live, peer]) {
    if (collection) {
      const subscription = collection.subscribeChanges(() => {})
      observationScope.defer(() => subscription.unsubscribe())
    }
  }
  const swallow = (error: unknown) => {
    if (!(error instanceof Error && injected.has(error))) recordEscaped(error)
  }
  const checkEscaped = () => {
    const captured = escapedError()
    if (captured.kind === `error`)
      rejectAt(
        'escaped error',
        new Error(`escaped error: only injected faults may surface`, {
          cause: captured.error,
        }),
      )
  }
  observationScope.onError = swallow
  // After the last authored comparison, only known injected teardown faults
  // may be consumed. Unknown completion microtasks must reach the host.
  observationScope.onTeardownError = (error) => {
    if (!(error instanceof Error && injected.has(error))) throw error
  }
  // Calibrations corrupt the captured answer only after calling the native
  // API. Keep its actual operation observed and owned by cleanup as well.
  const windowAnswer = (raw: unknown, at: `command` | `recovery`) => {
    const actual = observeWindowAnswer(raw)
    if (currentReceiver)
      currentReceiver.capture?.(`native public window answer`, raw)
    if (
      currentReceiver?.pendingPublicAnswer &&
      at === `command` &&
      actual.kind !== `invalid`
    ) {
      if (actual.kind === `promise`)
        pendingMoves.push(actual.operation.catch(swallow))
      currentObservedAnswer = new Promise<void>(() => {})
      currentReceiver.capture?.(
        `observed public window answer`,
        currentObservedAnswer,
      )
      return { kind: `promise` as const, operation: currentObservedAnswer }
    }
    if (currentReceiver && actual.kind === `promise`)
      currentObservedAnswer = actual.operation
    if (publicAnswerFault?.at !== at) return actual
    if (actual.kind === `invalid`) return actual
    if (actual.kind === `promise`)
      pendingMoves.push(actual.operation.catch(swallow))
    if (
      publicAnswerFault.value === `unknown Error rejection` ||
      publicAnswerFault.value === `unknown undefined rejection` ||
      publicAnswerFault.value === `injected rejection`
    ) {
      const error =
        publicAnswerFault.value === `unknown undefined rejection`
          ? undefined
          : new Error(`final recovery rejection control`)
      if (publicAnswerFault.value === `injected rejection`)
        inject(error as Error)
      return {
        kind: `promise` as const,
        operation: Promise.resolve(
          actual.kind === `promise` ? actual.operation : undefined,
        ).then(() => {
          throw error
        }),
      }
    }
    return observeWindowAnswer(
      publicAnswerFault.value === `undefined`
        ? undefined
        : publicAnswerFault.value === `false`
          ? false
          : {},
    )
  }
  observationScope.defer(async () => {
    observingHistory = false
    holding = false
    for (const resolve of held.splice(0)) resolve(true)
    await flushPromises()
    const moves = pendingMoves.splice(0)
    if (!currentReceiver || currentFailedMove === undefined) {
      await Promise.all(moves)
      return
    }
    // Scope.cleanupCompletion has already invoked every registered native
    // cleanup on this stack. Join those exact results, not another cleanup.
    await Promise.allSettled(currentCleanupTasks)
    await Promise.all(currentObserverTasks)
    await Promise.all(moves.filter((move) => move !== currentFailedMove))
    currentReceiver.capture?.(
      `native source subscribe after cleanup`,
      source.subscribeChanges,
    )
    currentReceiver.capture?.(`failed public operation`, {
      operation: currentObservedAnswer,
      state: currentMoveFact?.state,
      primary: currentSharedFailure,
    })
    currentReceiver.observe(`current deferred window cleanup`, {
      pendingFailedOperation: currentMoveFact?.state === `pending`,
      failedOperationState: currentMoveFact?.state,
      liveStatus: live.status,
      sourceStatus: source.status,
      activeAcquisitions: [...acquired.values()].reduce(
        (sum, count) => sum + count,
        0,
      ),
      remainingHeld: held.length,
      sourceResults: currentReads.map(({ state, applied }) => ({
        state,
        applied,
      })),
    })
  })
  // Retention: while a barrier is up, the query shows the rows it showed when
  // the first one rose. A query in `error` is judged by the terminal-error
  // law instead.
  const checkRetention = (label: string) => {
    lowerSettledBarriers()
    if (retainedRows === undefined || !retainedAfterReady) return
    // A source with two subscriptions has two replays, which the adapter
    // boundary cannot tell apart.
    if ([...barriers.keys()].some((barrier) => !oneSubscription(barrier))) {
      return
    }
    const raised = [...barriers.values()]
    if (raised.some(({ ambiguous }) => ambiguous)) return
    if (live.status === `error`) return
    oracleAssertion(
      `${label}; new sibling replay failures: ${reach.newSiblingReplayFailures}`,
      () =>
        expect(
          JSON.parse(JSON.stringify(live.toArray)),
          `${label}; new sibling replay failures: ${reach.newSiblingReplayFailures}`,
        ).toEqual(JSON.parse(retainedRows!)),
    )
    if (raised.some(({ failures }) => failures.size > 0)) {
      reach.retainedFailedReplays++
    } else reach.heldPublicationChecks++
  }
  const settleAll = async () => {
    // Each truncate replays every retained demand of each query, so a long
    // held history can hold hundreds of loads. A load that starts another
    // without end still fails.
    for (let round = 0; round < 1000; round++) {
      await flushPromises()
      const next = held.shift()
      if (!next) return
      heldReceipts.delete(next)
      next(true)
    }
    rejectAt('held loads drain', new Error('held loads did not drain'))
  }
  const truncate = async () => {
    truncates++
    if (currentReceiver) currentTruncateFact.applied = false
    resetRecord({
      kind: `truncate started`,
      inResultObserver: resetInResultObserver,
    })
    if (held.length > 0) reach.heldAcrossTruncate++
    installed.clear()
    raiseBarrier(`rows`)
    truncating = true
    try {
      sync.begin()
      sync.truncate()
      const receipt = sync.commit()
      currentReceiver?.capture?.(`source truncate receipt`, receipt)
      if (receipt === true)
        resetRecord({ kind: `truncate applied`, resultChannel: `true` })
      await receipt
      if (currentReceiver) currentTruncateFact.applied = true
      if (receipt !== true)
        resetRecord({ kind: `truncate applied`, resultChannel: `promise` })
    } catch (error) {
      swallow(error)
    } finally {
      truncating = false
    }
  }
  // An eager marker source rewrites its rows; an on-demand one replays the
  // demand it retains.
  const truncateMarkers = async () => {
    markerSubscriptionsAtTruncate = new Set(
      [...acquired].flatMap(([options, count]) =>
        count > 0 &&
        !options.signal?.aborted &&
        loads.some(
          (load) =>
            load.source === `markers` &&
            load.subscription === options.subscription,
        )
          ? [options.subscription]
          : [],
      ),
    )
    installedMarkers.clear()
    raiseBarrier(`markers`)
    markerSync.begin()
    markerSync.truncate()
    if (!onDemandMarkers) {
      for (const id of marked) {
        markerSync.write({ type: `insert`, value: { id, rowId: id } })
        installedMarkers.add(id)
      }
    }
    markerTruncates++
    markerCommitting = true
    let receipt: true | Promise<void>
    try {
      receipt = markerSync.commit()
    } finally {
      markerCommitting = false
    }
    if (receipt !== true) await receipt
  }
  // The history's commands can interleave with the initial loads.
  let preloadSettled = false
  const preload = Promise.allSettled([live.preload(), peer?.preload()]).then(
    () => (preloadSettled = true),
  )
  try {
    if (!scenario.historyDuringPreload) await preload
    if (resetBoundaryProbe) {
      const { history: boundaryHistory } = resetBoundaryProbe
      const replaceAtTruncate = () => {
        // Two earlier provider rows are necessary. Replay can return the first
        // while the second remains unsent; one earlier row would hide the gap.
        for (const [id, position] of [
          [2, 1],
          [3, 2],
        ] as const)
          truth.set(id, {
            id,
            rank:
              boundaryHistory.translation +
              sign * boundaryHistory.spacing * position,
          })
        resetRecord({ kind: `truth replaced`, rows: resetRows(truth.values()) })
        resetSourceTasks.push(truncate())
      }
      await flushPromises()
      const first = held.find((resolve) => {
        const load = heldReceipts.get(resolve)
        return load?.source === `rows` && load.epoch === 0
      })
      // No fabricated late success: another legal route may never provide the
      // pending ordered result. Its unmet construction is a reach failure.
      if (!first) return reach
      if (boundaryHistory.route === `queued result`) {
        resetOnOriginalResult = replaceAtTruncate
        held.splice(held.indexOf(first), 1)
        heldReceipts.delete(first)
        first(true)
        await flushPromises()
        resetOnOriginalResult = undefined
      } else {
        holding = false
        await settleAll()
        await preload
        await flushPromises()
        holding = true
        replaceAtTruncate()
      }
      await Promise.all(resetSourceTasks)
      await flushPromises()
      if (truncates === 0) return reach
      // Native replay acquisition is deferred beyond the original result
      // observer. Observe an actual current provider gate before the live write;
      // keep that gate unresolved while the write applies.
      const currentHeld = held.find((resolve) => {
        const load = heldReceipts.get(resolve)
        const options = load && receiptOptions.get(load)
        return (
          load?.source === `rows` &&
          load.epoch === truncates &&
          load.outcome === `pending` &&
          options &&
          !options.signal?.aborted
        )
      })
      if (!currentHeld) return reach
      const liveRow = truth.get(1)!
      sync.begin()
      sync.write({
        type: installed.has(1) ? `update` : `insert`,
        value: liveRow,
      })
      installed.set(1, liveRow)
      const receipt = sync.commit()
      const applied = () =>
        resetRecord({
          kind: `live row applied`,
          rows: resetRows([liveRow]),
          held: held.flatMap((resolve) => {
            const load = heldReceipts.get(resolve)
            const options = load && receiptOptions.get(load)
            return load?.source === `rows` &&
              load.epoch === truncates &&
              options &&
              !options.signal?.aborted
              ? [resetRequestId(options)]
              : []
          }),
        })
      if (receipt === true) applied()
      else resetSourceTasks.push(receipt.then(applied))
      await Promise.all(resetSourceTasks)
      const requested = { offset: 0, limit: boundaryHistory.width }
      let currentPrefix: LoadSubsetOptions | undefined
      if (currentCoverage) {
        // The earlier held/live cut is complete. A fresh direct reader now
        // establishes external current coverage before the tested move.
        holding = false
        await settleAll()
        const originalOptions = [...receiptOptions.values()].find(
          (options) => resetRequestIds.get(options) === resetOriginalResult,
        )
        if (!originalOptions?.orderBy) return reach
        const expectedPrefix = expectedRanks(requested).flatMap((rank) =>
          [...truth.values()].filter((row) => row.rank === rank),
        )
        const prefixOptions = {
          orderBy: originalOptions.orderBy,
          limit: boundaryHistory.width,
          refetch: true,
        }
        const reader = source.subscribeChanges(() => {}, {
          includeInitialState: false,
        })
        observationScope.defer(() => reader.unsubscribe())
        const received: {
          value?: {
            result: true | Promise<void>
            options: LoadSubsetOptions
          }
        } = {}
        reader.requestSnapshot({
          ...prefixOptions,
          onLoadSubsetResult: (result, options) => {
            received.value = { result, options }
          },
        })
        if (!received.value) return reach
        const { result, options } = received.value
        currentPrefix = options
        resetRecord({
          kind: `current prefix nominated`,
          request: resetRequestId(options),
          options: resetOptions(prefixOptions),
          expectedRows: resetRows(expectedPrefix),
          resultChannel: result === true ? `true` : `promise`,
          result: result === true ? undefined : resetIdentity(result),
          acquisition: resetIdentity(options),
          subscription: resetIdentity(reader),
          requested: { ...requested },
        })
        if (result !== true) await result
        // This is a measured fixture gate. Its absence remains required reach;
        // it never becomes a product-window verdict or a synthetic fulfillment.
        if (
          !currentPrefixBeforeMove(resetEvents, {
            kind: `window move invoked`,
            sequence: resetEvents.length,
            truncate: truncates,
            request: resetRequestId(options),
            requested: { ...requested },
            acquisitionCount: acquired.get(options) ?? 0,
            aborted: options.signal?.aborted ?? false,
          })
        )
          return reach
      }
      let captured: Array<OrderedRow> | undefined
      let reported: { offset: number; limit: number } | undefined
      const capture = () => {
        captured = resetRows(live.toArray)
        const observedWindow = live.utils.getWindow()
        reported =
          observedWindow === undefined ? undefined : { ...observedWindow }
        resetRecord({
          kind: `public window captured`,
          rows: resetRows(captured),
          requested: { ...requested },
          reported: reported === undefined ? undefined : { ...reported },
          status: live.status,
        })
      }
      const call = observeWindowCall(() => {
        if (currentPrefix)
          resetRecord({
            kind: `window move invoked`,
            request: resetRequestId(currentPrefix),
            requested: { ...requested },
            acquisitionCount: acquired.get(currentPrefix) ?? 0,
            aborted: currentPrefix.signal?.aborted ?? false,
          })
        return live.utils.setWindow(requested)
      })
      oracleAssertion(`truncate boundary: public window call returns`, () =>
        expect(call.kind).toBe(`returned`),
      )
      if (call.kind === `threw`) throw call.error
      const answer = observeWindowAnswer(call.value)
      oracleAssertion(`truncate boundary: public window return channel`, () =>
        expect(answer.kind).not.toBe(`invalid`),
      )
      if (answer.kind === `invalid`) return reach
      const operation =
        answer.kind === `true`
          ? (capture(), Promise.resolve())
          : answer.operation.then(capture)
      pendingMoves.push(operation.catch(swallow))
      holding = false
      await settleAll()
      await operation
      await preload
      await flushPromises()
      checkEscaped()
      oracleAssertion(`truncate boundary: settled public options`, () => {
        expect(reported).toEqual(requested)
        expect(live.utils.getWindow()).toEqual(requested)
        expect(live.status).toBe(`ready`)
      })
      let supplied = resetRows(captured!)
      if (resetBoundaryProbe.fault === `missing earlier row`) {
        const missing = supplied.findIndex(({ id }) => id === 3)
        const replacement = [...truth.values()]
          .filter(({ id }) => supplied.every((row) => row.id !== id))
          .sort((left, right) => sign * (left.rank - right.rank))[0]
        if (missing >= 0 && replacement) {
          supplied[missing] = { ...replacement }
          supplied.sort((left, right) => sign * (left.rank - right.rank))
        }
      } else if (resetBoundaryProbe.fault === `wrong current rank`) {
        supplied = supplied.map((row, index) =>
          index === 0
            ? { ...row, rank: row.rank + (sign * boundaryHistory.spacing) / 2 }
            : row,
        )
      }
      // This is the existing independent truth/sort judgment at fulfillment,
      // before the ordinary driver's final convergence truncate can repair it.
      checkWindow(
        `truncate boundary: fulfilled public window`,
        supplied,
        requested,
      )
      checkWindow(
        `truncate boundary: current public window`,
        live.toArray,
        requested,
      )
      resetRecord({ kind: `public window compared` })
      if (violation)
        rejectAt(`adapter release`, new Error(`adapter release: ${violation}`))
      return reach
    }
    if (publicAnswerFault?.at === `escaped`) {
      // A real microtask throw exercises the same error recorder as native
      // subscription errors. Undefined is an error value, not absence.
      queueMicrotask(() => {
        throw undefined
      })
      await flushPromises()
    }
    if (continuationProbe) {
      oracleAssertion(`replay continuation: actual source index route`, () =>
        expect(
          [...source.indexes.values()].some((index) =>
            index.matchesField([`rank`]),
          ),
        ).toBe(continuationProbe.indexed),
      )
      continuationPriorRows = JSON.parse(
        JSON.stringify(live.toArray),
      ) as Array<OrderedRow>
      continuationPriorWindow = live.utils.getWindow()
      initialMarkerKeys = new Set(
        loads
          .filter(({ source: sourceKind }) => sourceKind === `markers`)
          .flatMap(({ keys }) => [...(keys ?? [])]),
      )
    }
    let sawRequestError = false
    observingHistory = true
    for (const command of history) {
      try {
        switch (command.type) {
          case `move`: {
            const ranks = new Set(
              [...truth.values()]
                .filter(({ id }) => id !== command.id)
                .map(({ rank }) => rank),
            )
            if (!scenario.ties && ranks.has(command.rank)) break
            // With ties, ranks come from the five starting ranks, so moved
            // rows often tie with others.
            const rank = scenario.ties
              ? 10 * (1 + (command.rank % 5))
              : command.rank
            const value = { id: command.id, rank }
            // The provider delivers every source change, as a live sync does.
            truth.set(command.id, value)
            sync.begin()
            sync.write({
              type: installed.has(command.id) ? `update` : `insert`,
              value,
            })
            installed.set(command.id, value)
            await sync.commit()
            break
          }
          case `hold`:
            holding = true
            break
          case `settle`: {
            holding = command.keepHolding === true && holding
            const candidates = held.filter((resolve) => {
              const receipt = heldReceipts.get(resolve)!
              const activeNewSibling =
                receipt.source === `markers` &&
                !markerSubscriptionsAtTruncate.has(receipt.subscription) &&
                !receiptOptions.get(receipt)?.signal?.aborted
              return (
                command.target === undefined ||
                (command.target === `new-sibling`
                  ? activeNewSibling
                  : !activeNewSibling)
              )
            })
            const selected = command.newest ? candidates.at(-1) : candidates[0]
            if (selected) {
              held.splice(held.indexOf(selected), 1)
              const receipt = heldReceipts.get(selected)!
              if (
                receipt.source === `markers` &&
                !markerSubscriptionsAtTruncate.has(receipt.subscription) &&
                !loads.some(
                  (other) =>
                    other !== receipt &&
                    other.source === `markers` &&
                    other.subscription !== receipt.subscription &&
                    other.outcome === `pending` &&
                    !receiptOptions.get(other)?.signal?.aborted,
                ) &&
                !receiptOptions.get(receipt)?.signal?.aborted
              )
                reach.lateSiblingSettlements++
              heldReceipts.delete(selected)
              selected(command.ok)
            }
            break
          }
          case `truncate`:
            await truncate()
            if (command.armAfterStart) throwNextUnload = true
            break
          case `unloadThrows`:
            throwNextUnload = true
            break
          // A row gains or loses its marker in the joined source.
          case `mark`: {
            if (!readsMarkers || marked.has(command.id) === command.on) {
              break
            }
            reach.markChanges++
            if (command.on) marked.add(command.id)
            else marked.delete(command.id)
            // The marker provider delivers every change, as a live sync does.
            markerSync.begin()
            if (command.on) {
              markerSync.write({
                type: `insert`,
                value: { id: command.id, rowId: command.id },
              })
              installedMarkers.add(command.id)
            } else if (installedMarkers.delete(command.id)) {
              markerSync.write({ type: `delete`, key: command.id })
            }
            markerSync.commit()
            break
          }
          // The joined source truncates. An eager source redelivers every
          // marker; an on-demand one replays its loaded demands.
          case `markerThrows`:
            markerThrowArmed = true
            break
          case `truncateMarkers`: {
            if (!readsMarkers) break
            reach.markerTruncates++
            await truncateMarkers()
            break
          }
          case `settle-current-wave`: {
            const wave = held.filter(
              (release) =>
                command.source === undefined ||
                heldReceipts.get(release)?.source === command.source,
            )
            for (const release of wave) held.splice(held.indexOf(release), 1)
            settledWave = wave.map((release) => heldReceipts.get(release)!)
            for (const release of wave) {
              heldReceipts.delete(release)
              release(command.ok)
            }
            break
          }
          case `settle-root-work`: {
            // Replays may resume a root page before the include's new keys.
            // Keep every marker answer held while servicing only root work.
            for (let round = 0; round < 1000; round++) {
              await flushPromises()
              const index = held.findIndex(
                (release) => heldReceipts.get(release)?.source === `rows`,
              )
              if (index < 0) break
              const release = held.splice(index, 1)[0]!
              heldReceipts.delete(release)
              release(true)
              if (round === 999)
                rejectAt(
                  `resumed root work drains`,
                  new Error(`resumed root work did not drain`),
                )
            }
            break
          }
          case `settle-all-held`:
            await settleAll()
            break
          case `release-cut`: {
            if (!releaseFaultProbe)
              throw new Error(`release cut requires its receiving probe`)
            await flushPromises()
            const early = earlyReleaseReceipts.filter(
              ({ pendingReplay, replayUnsettled }) =>
                pendingReplay && replayUnsettled,
            )
            oracleAssertion(
              `release fault: actual pending replay receipt`,
              () => {
                expect(early.length).toBeGreaterThan(0)
                expect(anyLoadFailedNow()).toBe(false)
              },
            )
            releaseFaultProbe.reached(`actual early release`)
            const observed = continuationMoves.get(latestMove)
            oracleAssertion(`release fault: public move exists`, () =>
              expect(observed).toBeDefined(),
            )
            const actual = observed!
            if (command.cut === `held`) {
              oracleAssertion(
                `release fault: move still waits for replay`,
                () => {
                  expect(actual.state).toBe(`pending`)
                  expect(live.toArray).toEqual(continuationPriorRows)
                  expect(live.utils.getWindow()).toEqual(
                    continuationPriorWindow,
                  )
                },
              )
              releaseFaultProbe.reached(`move held after release`)
            } else {
              oracleAssertion(`release fault: successful move outcome`, () => {
                expect(actual.state).toBe(`fulfilled`)
                expect(actual.window).toEqual(actual.requested)
                expect(live.utils.getWindow()).toEqual(actual.requested)
              })
              checkWindow(
                `release fault: fulfilled public window`,
                actual.rows!,
                actual.requested,
              )
              releaseFaultProbe.reached(`move fulfilled after release`)
            }
            break
          }
          case `continuation-cut`: {
            if (!continuationProbe)
              throw new Error(`continuation cut requires its receiving probe`)
            await flushPromises()
            if (command.cut === `failed replay established`) {
              const failed = settledWave.filter(
                (load) => load.outcome === `failed` && load.error !== undefined,
              )
              oracleAssertion(
                `window continuation: failed replay premises`,
                () => {
                  expect(failed.length).toBeGreaterThan(0)
                  expect(
                    failed.some(
                      (load) =>
                        load.subscription instanceof CollectionSubscription &&
                        load.subscription.hasFailedTruncateReplacement,
                    ),
                  ).toBe(true)
                  expect(
                    failed.every(
                      (load) =>
                        load.subscription instanceof CollectionSubscription &&
                        load.subscription.pendingTruncateReplacement ===
                          undefined,
                    ),
                  ).toBe(true)
                  expect(live.toArray).toEqual(continuationPriorRows)
                  expect(live.utils.getWindow()).toEqual(
                    continuationPriorWindow,
                  )
                },
              )
              // Capture before the fresh call: a wrong call that clears the
              // failed replay must not erase its own receiving premise.
              continuationReplayFailures = failed.map((load) => load.error!)
              continuationProbe.reached(command.cut)
              break
            }
            const observed = continuationMoves.get(latestMove)
            oracleAssertion(`window continuation: an actual move exists`, () =>
              expect(observed).toBeDefined(),
            )
            const captured = observed!
            const actual: MoveObservation =
              continuationProbe.fault === `invalid public result`
                ? { ...captured, state: `invalid`, returned: undefined }
                : continuationProbe.fault === `synchronous public throw`
                  ? {
                      ...captured,
                      state: `threw`,
                      error: new Error(`synchronous move failure`),
                    }
                  : captured
            // Judge the actual public return channel before premises that an
            // invalid API result could prevent production from establishing.
            // This rejects undefined/false/object returns and synchronous
            // throws as public outcomes, never as a harness .then failure.
            oracleAssertion(`window continuation: public move result`, () => {
              expect(
                actual,
                `setWindow must return true or a thenable`,
              ).not.toMatchObject({ state: `invalid` })
              expect(
                actual,
                `a replay-failed move must reject through its returned operation`,
              ).not.toMatchObject({ state: `threw` })
            })
            if (command.cut === `replacement replay held`) {
              // The originally waited marker replay has ended, but a root
              // replay that began after the move still holds publication.
              // A same-source truncate can reuse one completion promise, so
              // receipt abort alone would not prove this distinct wait.
              const replacement = loads.filter(
                (load) =>
                  load.source === `rows` &&
                  load.outcome === `pending` &&
                  !receiptOptions.get(load)?.signal?.aborted,
              )
              oracleAssertion(
                `window continuation: replacement replay premises`,
                () => {
                  expect(settledWave.length).toBeGreaterThan(0)
                  expect(
                    settledWave.every(
                      (load) =>
                        load.source === `markers` && load.outcome === `ok`,
                    ),
                  ).toBe(true)
                  expect(
                    settledWave.every(
                      (load) =>
                        load.subscription instanceof CollectionSubscription &&
                        load.subscription.pendingTruncateReplacement ===
                          undefined,
                    ),
                  ).toBe(true)
                  expect(replacement.length).toBeGreaterThan(0)
                  expect(
                    replacement.some(
                      (load) =>
                        load.subscription instanceof CollectionSubscription &&
                        load.subscription.pendingTruncateReplacement !==
                          undefined,
                    ),
                  ).toBe(true)
                },
              )
              oracleAssertion(
                `window continuation: replacement replay still holds move`,
                () => {
                  expect(actual.state).toBe(`pending`)
                  expect(live.toArray).toEqual(continuationPriorRows)
                  expect(live.utils.getWindow()).toEqual(
                    continuationPriorWindow,
                  )
                },
              )
            } else if (command.cut === `resumed child held`) {
              const children = loads.filter(
                (load) =>
                  load.source === `markers` &&
                  load.outcome === `pending` &&
                  !receiptOptions.get(load)?.signal?.aborted &&
                  [...(load.keys ?? [])].some(
                    (key) => !initialMarkerKeys.has(key),
                  ),
              )
              oracleAssertion(
                `window continuation: resumed child premises`,
                () => {
                  expect(settledWave.length).toBeGreaterThan(0)
                  expect(
                    settledWave.every((load) => load.outcome === `ok`),
                  ).toBe(true)
                  expect(children.length).toBeGreaterThan(0)
                  expect(
                    children.every(
                      (load) =>
                        load.subscription instanceof CollectionSubscription &&
                        load.subscription.pendingTruncateReplacement ===
                          undefined,
                    ),
                  ).toBe(true)
                  expect(
                    settledWave.every(
                      (load) =>
                        load.subscription instanceof CollectionSubscription &&
                        load.subscription.pendingTruncateReplacement ===
                          undefined,
                    ),
                  ).toBe(true)
                },
              )
              // Record the real cut before judging its public outcome. Once
              // replay ends, pending child demand can publish the current
              // canonical empty/partial include value (ARCHITECTURE.md,
              // Mutation boundaries and initial readiness). It still holds
              // this move's Promise, while getWindow reports settled options.
              const receiptObservation = (load: Load) => {
                const options = receiptOptions.get(load)
                const subscription = load.subscription
                return {
                  source: load.source,
                  epoch: load.epoch,
                  outcome: load.outcome,
                  keys: [...(load.keys ?? [])],
                  ordered: load.ordered,
                  request: JSON.parse(
                    JSON.stringify({
                      where: options?.where,
                      orderBy: options?.orderBy,
                      limit: options?.limit,
                      offset: options?.offset,
                      cursor: options?.cursor,
                      refetch: options?.refetch,
                    }),
                  ) as unknown,
                  aborted: options?.signal?.aborted ?? false,
                  pendingReplayCompletion:
                    subscription instanceof CollectionSubscription &&
                    subscription.pendingTruncateReplacement !== undefined,
                  failedReplayReplacement:
                    subscription instanceof CollectionSubscription &&
                    subscription.hasFailedTruncateReplacement,
                }
              }
              // Record the same public fields the window/include judgment
              // checks. Generated Collection IDs are separate metadata laws.
              const windowFields = (rows: Array<OrderedRow>) =>
                rows.map((row) => ({
                  id: row.id,
                  rank: row.rank,
                  ...(scenario.includes
                    ? {
                        markers: (
                          row as OrderedRow & { markers?: Array<number> }
                        ).markers?.slice(),
                      }
                    : {}),
                }))
              continuationProbe.observe?.(
                `window continuation: resumed child held observation`,
                {
                  rows: windowFields(live.toArray),
                  window: { ...live.utils.getWindow() },
                  operation: {
                    requested: { ...captured.requested },
                    state: captured.state,
                    returnedType: typeof captured.returned,
                    fulfilledRows: captured.rows && windowFields(captured.rows),
                    fulfilledWindow: captured.window,
                    error:
                      captured.error instanceof Error
                        ? {
                            name: captured.error.name,
                            message: captured.error.message,
                          }
                        : undefined,
                  },
                  pendingChildren: children.map(receiptObservation),
                  settledReplayReceipts: settledWave.map(receiptObservation),
                },
              )
              continuationProbe.reached(command.cut)
              oracleAssertion(
                `window continuation: move waits for resumed child`,
                () => {
                  expect(
                    continuationProbe.fault === `early fulfillment`
                      ? `fulfilled`
                      : actual.state,
                  ).toBe(`pending`)
                  expect(live.utils.getWindow()).toEqual(
                    continuationPriorWindow,
                  )
                },
              )
            } else if (command.cut === `fresh move after failed replay`) {
              const failure =
                continuationProbe.fault === `unknown replay error`
                  ? new Error(`synthetic replay failure`)
                  : actual.error
              // Preserve the owner's reported-fault law: only an actual
              // failure of this replay may surface. No precedence is added
              // between several failures of an already-failed replay.
              oracleAssertion(
                `window continuation: fresh move rejects failed replay`,
                () => {
                  expect(actual.state).toBe(`rejected`)
                  expect(continuationReplayFailures.length).toBeGreaterThan(0)
                  expect(continuationReplayFailures).toContain(failure)
                  expect(live.toArray).toEqual(continuationPriorRows)
                  expect(live.utils.getWindow()).toEqual(
                    continuationPriorWindow,
                  )
                },
              )
            } else {
              if (currentReceiver) {
                // Premises are recorded native completions, never queue length,
                // indexed configuration or a later undefined replay getter.
                if (currentReplay?.state === `rejected`)
                  throw currentReplay.error
                const failed = [...currentReads, ...currentResults].find(
                  (fact) => fact.state === `rejected`,
                )
                if (failed) throw failed.error
                if (
                  currentUnobserved.length ||
                  !currentTruncateFact.applied ||
                  currentReplay?.state !== `fulfilled` ||
                  currentReads.length === 0 ||
                  currentResults.length === 0 ||
                  currentSyncRuns?.source !==
                    source._sync.getSyncRunGeneration() ||
                  currentSyncRuns.live !== live._sync.getSyncRunGeneration() ||
                  currentReads.some(
                    (fact) =>
                      fact.result === undefined ||
                      fact.state !== `fulfilled` ||
                      !fact.applied,
                  ) ||
                  currentResults.some((fact) => fact.state !== `fulfilled`)
                )
                  throw new Error(
                    `Current receiver has incomplete native replay/result/application evidence`,
                  )
                currentReceiver.observe(
                  `reach`,
                  `native replay and source results fulfilled before deferred window comparison`,
                )
                currentReceiver.observe(`current deferred native completions`, {
                  originalReplayFulfilled: true,
                  sourceTruncateApplied: currentTruncateFact.applied,
                  sourceResults: currentReads.map(
                    ({ options, state, applied }) => ({
                      ordered: options.orderBy !== undefined,
                      filtered: options.where !== undefined,
                      state,
                      applied,
                    }),
                  ),
                  nativeResults: currentResults.map(({ options, state }) => ({
                    ordered: options.orderBy !== undefined,
                    filtered: options.where !== undefined,
                    state,
                  })),
                })
              }
              try {
                oracleAssertion(
                  `window continuation: resumed move settles`,
                  () => {
                    expect(actual.state).toBe(`fulfilled`)
                    expect(actual.window).toEqual(actual.requested)
                    expect(live.utils.getWindow()).toEqual(actual.requested)
                  },
                )
              } catch (error) {
                // Only this exact authored public comparison can retire its
                // own pending join. A same-named production error cannot.
                if (
                  currentReceiver &&
                  actual.state === `pending` &&
                  currentPendingMove
                ) {
                  currentFailedMove = currentPendingMove
                  currentSharedFailure = error
                  currentReceiver.capture?.(`primary window comparison`, error)
                }
                throw error
              }
              checkWindow(
                `window continuation: fulfilled public window`,
                continuationProbe.fault === `wrong fulfilled rows`
                  ? []
                  : actual.rows!,
                actual.requested,
              )
              checkWindow(
                `window continuation: current public window`,
                live.toArray,
                actual.requested,
              )
            }
            if (command.cut !== `resumed child held`)
              continuationProbe.reached(command.cut)
            break
          }
          // An explicit window move on the first query, which also retries
          // its failed requests.
          // A move that rejects, as one does after a failed source recovery,
          // leaves the window where it was. A release failure never rejects
          // a move.
          case `window`: {
            const requested = { offset: command.offset, limit: command.limit }
            reach.windowMoves++
            const move = ++latestMove
            if (currentReceiver) {
              const subscriptions = new Set(
                loads
                  .filter((load) => load.source === `rows`)
                  .map((load) => load.subscription),
              )
              const active = [...subscriptions].flatMap((subscription) =>
                subscription instanceof CollectionSubscription &&
                subscription.pendingTruncateReplacement
                  ? [subscription.pendingTruncateReplacement]
                  : [],
              )
              if (active.length !== 1)
                throw new Error(
                  `Current receiver requires one actual pending replay before the window call`,
                )
              currentReplay = { original: active[0]!, state: `pending` }
              const replay = currentReplay
              currentReceiver.capture?.(
                `original replay completion`,
                replay.original,
              )
              if (!currentReceiver.omitReplayObservation)
                currentObserverTasks.push(
                  replay.original.then(
                    () => {
                      replay.state = `fulfilled`
                    },
                    (error: unknown) => {
                      replay.state = `rejected`
                      replay.error = error
                    },
                  ),
                )
              currentSyncRuns = {
                source: source._sync.getSyncRunGeneration(),
                live: live._sync.getSyncRunGeneration(),
              }
              currentWindowCalled = true
            }
            const continuation: MoveObservation | undefined = continuationProbe
              ? { requested, state: `pending` }
              : undefined
            if (continuation) {
              continuationMoves.set(move, continuation)
              if (currentReceiver) currentMoveFact = continuation
            }
            const captureFulfillment = () => {
              if (!continuation) return
              continuation.state = `fulfilled`
              continuation.rows = JSON.parse(
                JSON.stringify(live.toArray),
              ) as Array<OrderedRow>
              continuation.window = live.utils.getWindow()
            }
            // A move that starts before a replay's verdict waits for it, and
            // for any replay that rises before it resumes. The identity law
            // judges a move that starts before any failure of the replays it
            // waits on. A move that starts after one already failed may meet
            // a failed replay of the source at once, and that rule
            // (ARCHITECTURE.md: a failed replay rejects the move) names no
            // particular failure.
            const waited = [...barriers.values()].filter(
              ({ pending }) => pending.size > 0,
            )
            // A peer is another query over the same sources, and the adapter
            // cannot tell which query a failed load served, so peer histories
            // are not judged (see Limits).
            const judged =
              !scenario.peer &&
              waited.every(({ failures }) => failures.size === 0)
            const raisedBefore = raisedBarriers.length
            // A load that throws while it starts is a rejection
            // (ARCHITECTURE.md), so a move never throws: a throw here is an
            // escaped error.
            let settled: true | Promise<void>
            if (continuation) {
              const call = observeWindowCall(() =>
                live.utils.setWindow(requested),
              )
              if (call.kind === `threw`) {
                continuation.state = `threw`
                continuation.error = call.error
                break
              }
              const observedResult = call.value
              continuation.returned = observedResult
              const answer = windowAnswer(observedResult, `command`)
              if (answer.kind === `true`) settled = true
              else if (answer.kind === `promise`) settled = answer.operation
              else {
                continuation.state = `invalid`
                break
              }
            } else {
              const call = observeWindowCall(() =>
                live.utils.setWindow(requested),
              )
              if (call.kind === `threw`) {
                recordEscaped(call.error)
                throw call.error
              }
              const answer = windowAnswer(call.value, `command`)
              if (answer.kind === `invalid`) {
                publicReturnFailure = new Error(
                  `setWindow must return true or a thenable; returned ${typeof answer.value}`,
                )
                rejectAt(`window public return type`, publicReturnFailure)
              }
              settled = answer.kind === `true` ? true : answer.operation
            }
            if (settled === true) {
              captureFulfillment()
              settleMove(move)
              window = requested
              break
            }
            const applied = settled.then(
              () => {
                captureFulfillment()
                settleMove(move)
                if (!newerMoveResolved(move)) window = requested
              },
              (error: unknown) => {
                moveRejections.push(error)
                if (continuation) {
                  continuation.state = `rejected`
                  continuation.error = error
                }
                settledMoves.add(move)
                failedMoves.add(move)
                // A release failure does not fail the move, so it must not
                // reject it either.
                if (error instanceof Error && cleanupFaults.has(error)) {
                  recordEscaped(error)
                }
                if (error instanceof Error && injectedLoadFaults.has(error)) {
                  checkReplayError(
                    move,
                    error,
                    waited.length > 0 && judged
                      ? [...waited, ...raisedBarriers.slice(raisedBefore)]
                      : [],
                  )
                }
                // A truncate never aborts a move: the move waits for any
                // replay that holds publication and then applies
                // (ARCHITECTURE.md). Only cleanup rejects a waiting move with
                // `AbortError`, and cleanup runs after the checks, so any
                // other rejection here is an injected fault or a broken law.
                swallow(error)
              },
            )
            // A held load holds the move's settlement; the end settles it.
            if (!holding && held.length === 0) await applied
            else {
              pendingMoves.push(applied)
              if (currentReceiver) currentPendingMove = applied
            }
            if (currentReceiver?.cleanupBeforeReplaySettles) {
              currentLiveCleanup = live.cleanup()
              currentCleanupTasks.push(currentLiveCleanup)
              await currentLiveCleanup
            }
            break
          }
        }
      } catch (error) {
        // An additive observation's failed judgment must stay at its own
        // cut, rather than being reclassified as an escaped provider error.
        if (
          (publicReturnFailure !== undefined &&
            error === publicReturnFailure) ||
          command.type === `continuation-cut` ||
          command.type === `release-cut`
        )
          throw error
        swallow(error)
      }
      if (currentReceiver?.cleanupBeforeReplaySettles && currentLiveCleanup) {
        // This apparatus neighbor ends the native sync run. The ordinary
        // retention/history comparisons no longer apply after that cleanup.
        await currentReplay!.original
        throw new Error(`Cleanup unexpectedly fulfilled the original replay`)
      }
      await flushPromises()
      checkRetention(`retained publication after ${command.type}`)
      checkRequestErrors(`after ${command.type}`)
      // Judge a terminal error at the history cut where it appears, before
      // final recovery can hide an incorrect transition.
      for (const shown of [live, peer]) {
        if (shown?.status === `error`) checkTerminal(`history`, shown)
      }
      // A failed load after initial-query readiness shows as a request error
      // until a later load of its data succeeds.
      if (live.status === `ready` && live.health.error !== null)
        sawRequestError = true
    }
    if (sawRequestError) reach.requestErrors++
    observingHistory = false
    holding = false
    throwNextUnload = false
    // The drain is the checkpoint, where recovery loads succeed, so an
    // armed throw that no history load consumed expires with the history.
    markerThrowArmed = false
    await settleAll()
    await Promise.all(pendingMoves.splice(0))
    await settleAll()
    await flushPromises()
    // Initial readiness: once loading is quiet, the initial preload has
    // settled. It resolves when the first window is covered and rejects when
    // an initial load fails; it does not wait for a later truncate.
    const rejectedMoves = [...moveRejections]
    if (releaseFaultProbe?.fault === `release error rejects move`) {
      const early = earlyReleaseReceipts.find(
        ({ pendingReplay, replayUnsettled }) =>
          pendingReplay && replayUnsettled,
      )
      oracleAssertion(
        `release rejection control has actual early receipt`,
        () => expect(early).toBeDefined(),
      )
      rejectedMoves.push(early!.error)
    }
    for (const error of rejectedMoves) checkReleaseMoveRejection(error)
    if (scenario.historyDuringPreload) {
      reach.preloadChecks++
      oracleAssertion(`initial preload settles`, () =>
        expect(preloadSettled, `initial preload settles`).toBe(true),
      )
    }
    if (violation)
      rejectAt('adapter release', new Error(`adapter release: ${violation}`))
    if (moveOrderViolation) {
      rejectAt(
        'newest move wins',
        new Error(`newest move wins: ${moveOrderViolation}`),
      )
    }
    if (moveErrorViolation) {
      rejectAt(
        'replay error identity',
        new Error(`replay error identity: ${moveErrorViolation}`),
      )
    }
    checkEscaped()
    checkRetention(`retained publication once loading is quiet`)
    // Status: a release that throws is reported, but it fails no load, so a
    // quiet query with no failed load stays ready.
    if (!anyLoadFailedNow()) {
      oracleAssertion(`status`, () =>
        expect(live.status, `status`).toBe(`ready`),
      )
      if (peer)
        oracleAssertion(`peer status`, () =>
          expect(peer.status, `peer status`).toBe(`ready`),
        )
    }
    if (!faultExcusesWindow()) {
      reach.settledWindowChecks++
      checkWindow(
        `settled window`,
        releaseFaultProbe?.fault === `wrong quiet window` ? [] : live.toArray,
        window,
      )
      releaseFaultProbe?.compared()
      if (peer) {
        reach.peerChecks++
        checkWindow(`settled peer window`, peer.toArray, peerWindow)
      }
    }
    // A failed replay keeps the last complete publication until a later
    // authoritative replay of that source (ARCHITECTURE.md), so recovery
    // replays every source.
    await truncate()
    if (readsMarkers) await truncateMarkers()
    await settleAll()
    await flushPromises()
    if (violation)
      rejectAt('adapter release', new Error(`adapter release: ${violation}`))
    checkEscaped()
    // A failed window operation stays private until a later explicit move
    // revalidates it (ARCHITECTURE.md), so recovery ends with one.
    const recoveryCall = observeWindowCall(() => live.utils.setWindow(window))
    if (recoveryCall.kind === `threw`) {
      swallow(recoveryCall.error)
      checkEscaped()
      throw recoveryCall.error
    }
    const revalidated = windowAnswer(recoveryCall.value, `recovery`)
    oracleAssertion(`recovery window public return type`, () =>
      expect(
        revalidated.kind,
        `setWindow must return true or a thenable`,
      ).not.toBe(`invalid`),
    )
    if (revalidated.kind === `promise`)
      await revalidated.operation.catch(swallow)
    await settleAll()
    checkEscaped()
    for (const [shown, label, expected] of [
      [live, `convergence`, window],
      ...(peer ? [[peer, `peer convergence`, peerWindow] as const] : []),
    ] as const) {
      if (shown.status === `error`) {
        checkTerminal(label, shown)
        reach.terminalErrors++
      } else {
        checkWindow(label, shown.toArray, expected)
        // Recovery replayed every source and revalidated the window, and each
        // success decides the request errors before it, so none stays.
        oracleAssertion(`${label}: stale request error`, () =>
          expect(
            shown.health.error,
            `${label}: stale request error`,
          ).toBeNull(),
        )
      }
    }
  } finally {
    observationScope.finish()
  }
  return reach
}

// The check is `checkOrderedReplay`: it runs each generated history of
// ordered-window commands and adapter faults through a live query, and compares
// the published window at each checkpoint with the expectation that the history
// implies. Its expectation is computed inside the function body, not by a named
// model part yet.

type GeneratedValue<T> = T extends fc.Arbitrary<infer Value> ? Value : never
const orderedReplayLaw = {
  statement: `Ordered public windows, window-operation return channels, replay retention, readiness, lease balance and request errors follow the independent account at each history cut, quiet settlement and recovery.`,
  authority: `ARCHITECTURE.md ordered requests, atomic window publication, replay participants and laws9,10,16,17 stated above; LiveQueryCollectionUtils.setWindow public true | Promise<void> return contract.`,
  limits: `The original bounded commands, scenarios, one ordered source, one include level, adapter faults and per-subscription observations stated above.`,
}
const preloadStates = [
  `preloadReplayFailures`,
  `discardedReplayMoves`,
  `preloadChecks`,
] as const
const failedReplayStates = [
  `retainedFailedReplays`,
  `heldPublicationChecks`,
  `participantDemandFailures`,
  `includeDemandFailures`,
  `siblingDemandFailures`,
  `failedSiblingDemandFailures`,
  `siblingSettlesDuringFailedSiblingWork`,
  `thrownReplayDemands`,
  `partialFailureRetirements`,
  `requestErrorChecks`,
  `deferredMoveRejections`,
  `successWhileSubscriptionOwes`,
] as const
const keyedFailureStates = [
  `initiating-keyed-request-failed`,
  `keyed-reacquisition-failed`,
] as const

type ReplayEntry = {
  history: Array<OrderedCommand>
  scenario: OrderedScenario
  fresh?: boolean
}
type ReplayPlan = {
  entries: ReadonlyArray<ReplayEntry>
  states: ReadonlyArray<keyof OrderedReach>
  demand?: boolean
  keyed?: boolean
}
async function driveReplayPlan(
  plan: ReplayPlan,
  observe: Parameters<typeof recordAssertionJudgment>[2],
): Promise<void> {
  await recordAssertionJudgment(
    `ordered replay refinement`,
    plan,
    observe,
    async () => {
      for (const { history, scenario, fresh } of plan.entries) {
        const entered = new Set<ReplayDemandState>()
        const reach = await checkOrderedReplay(
          history,
          scenario,
          (state) => {
            entered.add(state)
            if (plan.demand) observe(`reach`, state)
          },
          plan.keyed ? (state) => observe(`reach`, state) : undefined,
        )
        for (const state of plan.states)
          if (reach[state] > 0) observe(`reach`, state)
        if (plan.demand) checkReplayDemandFailure(reach, entered)
        if (fresh) {
          oracleAssertion(`fresh request failure: terminal`, () =>
            expect(reach.terminalErrors, `fresh request failure`).toBe(0),
          )
          oracleAssertion(`fresh request failure: request`, () =>
            expect(reach.requestErrors, `fresh request failure`).toBe(1),
          )
        }
      }
    },
  )
}

function canonicalCommand(command: OrderedCommand): OrderedCommand {
  switch (command.type) {
    case `hold`:
      return holdCommand
    case `unloadThrows`:
      return unloadThrowsCommand
    case `truncateMarkers`:
      return truncateMarkersCommand
    case `markerThrows`:
      return markerThrowsCommand
    case `truncate`:
      return command.armAfterStart ? command : truncateCommand
    default:
      return command
  }
}

type ReplayWitness = {
  states: ReadonlyArray<keyof OrderedReach>
  history: Array<OrderedCommand>
  scenario: OrderedScenario
}
// These process prefixes are existing grammar histories witnessed by the old
// campaigns. Construction keeps their relative rank relations, varies ranks
// from the generated input and appends its existing hold commands. No expected
// product value comes from these premises; checkOrderedReplay still judges it.
function varyReplayWitness(
  witness: ReplayWitness,
  generated: [Array<OrderedCommand>, OrderedScenario],
  broad: boolean,
): [Array<OrderedCommand>, OrderedScenario] {
  const salt =
    generated[0].find((command) => command.type === `move`)?.rank ??
    generated[1].limit
  const vary = (command: OrderedCommand): OrderedCommand => {
    if (command.type !== `move`) return { ...command }
    const rank = witness.scenario.ties
      ? 5 * (salt % 12) + (command.rank % 5) || 60
      : command.rank % 10 === 0
        ? command.rank
        : Math.floor(command.rank / 10) * 10 + 1 + (salt % 9)
    return { ...command, rank }
  }
  const history = witness.history.map(vary)
  const tailStart = broad ? 0 : history[2]?.type === `settle` ? 3 : 4
  for (let index = tailStart; index < history.length; index++) {
    const command = history[index]!
    if (command.type === `settle`)
      history[index] = {
        ...command,
        keepHolding: command.keepHolding ?? false,
        newest: command.newest ?? false,
      }
  }
  const room = Math.min(
    12 - history.length,
    broad ? 12 : 8 - (history.length - tailStart),
  )
  history.push(
    ...generated[0].filter((command) => command.type === `hold`).slice(0, room),
  )
  return [
    history.map(canonicalCommand),
    {
      ...witness.scenario,
      abortedMarkerLoads: witness.states.includes(`abortRejections`)
        ? `reject`
        : generated[1].abortedMarkerLoads,
    },
  ]
}
const broadReplayWitnesses: ReadonlyArray<ReplayWitness> = [
  {
    states: ['settlementThrows'],
    history: [
      { type: 'unloadThrows' },
      { type: 'move', id: 2, rank: 1 },
      { type: 'unloadThrows' },
    ],
    scenario: { ...ordinaryOrderedScenario },
  },
  {
    states: ['throwsAfterReplay'],
    history: [{ type: 'truncate', armAfterStart: true }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 3,
      markerMode: 'on-demand',
      includes: true,
    },
  },
  {
    states: ['replayStartThrows'],
    history: [
      { type: 'truncate', armAfterStart: false },
      { type: 'truncate', armAfterStart: true },
      { type: 'truncate', armAfterStart: true },
    ],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      ties: true,
      peer: true,
      abortedMarkerLoads: 'reject',
    },
  },
  {
    states: ['heldAcrossTruncate'],
    history: [{ type: 'truncate', armAfterStart: false }],
    scenario: {
      ...ordinaryOrderedScenario,
      offset: 1,
      ties: true,
      joined: 'none',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['failedLoads'],
    history: [{ type: 'settle', ok: false, keepHolding: true, newest: false }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      ties: true,
      peer: true,
      joined: 'some',
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['settledWindowChecks'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 1,
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['tiedWindows'],
    history: [{ type: 'move', id: 1, rank: 58 }],
    scenario: {
      ...ordinaryOrderedScenario,
      offset: 1,
      ties: true,
      joined: 'inner',
      includes: true,
      abortedMarkerLoads: 'reject',
    },
  },
  {
    states: ['peerChecks'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      limit: 3,
      peer: true,
      joined: 'inner',
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['windowMoves'],
    history: [{ type: 'window', offset: 1, limit: 2 }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      ties: true,
      joined: 'some',
      markerMode: 'on-demand',
    },
  },
  {
    states: ['descendingRuns'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 1,
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['joinedRuns'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      limit: 3,
      peer: true,
      joined: 'inner',
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['includeChecks'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 1,
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['markChanges'],
    history: [{ type: 'mark', id: 3, on: false }],
    scenario: {
      ...ordinaryOrderedScenario,
      offset: 1,
      limit: 1,
      joined: 'some',
      markerMode: 'on-demand',
    },
  },
  {
    states: ['antiJoinedRuns'],
    history: [{ type: 'settle', ok: true, keepHolding: true, newest: false }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 1,
      ties: true,
      joined: 'none',
      markerMode: 'on-demand',
    },
  },
  {
    states: ['innerJoinedRuns'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      limit: 3,
      peer: true,
      joined: 'inner',
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['markerLoads'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 1,
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['markerTruncates'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 1,
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['replayLoads'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 1,
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['abortRejections'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 1,
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['preloadChecks'],
    history: [{ type: 'truncateMarkers' }],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      offset: 1,
      limit: 1,
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['heldPublicationChecks'],
    history: [
      { type: 'hold' },
      { type: 'move', id: 3, rank: 1 },
      { type: 'truncateMarkers' },
    ],
    scenario: {
      ...ordinaryOrderedScenario,
      limit: 1,
      joined: 'some',
      markerMode: 'on-demand',
    },
  },
]
function broadConstructions(states: ReadonlyArray<keyof OrderedReach>) {
  return broadReplayWitnesses.map((witness) => ({
    name: `existing ${witness.states.join(`, `)} premise`,
    enters: witness.states.filter((state) => states.includes(state)),
    build: (generated: [Array<OrderedCommand>, OrderedScenario]) =>
      varyReplayWitness(witness, generated, true),
  }))
}
const failedReplayWitnesses: ReadonlyArray<ReplayWitness> = [
  {
    states: ['retainedFailedReplays', 'heldPublicationChecks'],
    history: [
      { type: 'hold' },
      { type: 'truncate', armAfterStart: false },
      { type: 'settle', ok: false, keepHolding: false },
    ],
    scenario: {
      ...ordinaryOrderedScenario,
      direction: 'desc',
      joined: 'none',
      markerMode: 'on-demand',
      includes: true,
    },
  },
  {
    states: [
      'participantDemandFailures',
      'includeDemandFailures',
      'requestErrorChecks',
    ],
    history: [
      { type: 'hold' },
      { type: 'truncateMarkers' },
      { type: 'move', id: 3, rank: 1 },
      { type: 'settle', ok: false, newest: true },
    ],
    scenario: {
      ...ordinaryOrderedScenario,
      markerMode: 'on-demand',
      includes: true,
    },
  },
  {
    states: ['siblingDemandFailures', 'successWhileSubscriptionOwes'],
    history: [
      { type: 'hold' },
      { type: 'truncateMarkers' },
      { type: 'settle', ok: false, keepHolding: true },
      { type: 'move', id: 1, rank: 29 },
    ],
    scenario: {
      ...ordinaryOrderedScenario,
      offset: 1,
      ties: true,
      joined: 'some',
      markerMode: 'on-demand',
      includes: true,
    },
  },
  {
    states: ['failedSiblingDemandFailures', 'partialFailureRetirements'],
    history: [
      { type: 'hold' },
      { type: 'truncateMarkers' },
      { type: 'window', offset: 0, limit: 2 },
      { type: 'settle', ok: false, newest: true },
      { type: 'settle', ok: false, newest: false, keepHolding: false },
    ],
    scenario: {
      ...ordinaryOrderedScenario,
      joined: 'some',
      markerMode: 'on-demand',
      includes: true,
    },
  },
  {
    states: ['thrownReplayDemands'],
    history: [
      { type: 'hold' },
      { type: 'truncateMarkers' },
      { type: 'move', id: 5, rank: 6 },
      { type: 'settle', ok: false, newest: true },
      { type: 'move', id: 4, rank: 58 },
      { type: 'markerThrows' },
      { type: 'truncateMarkers' },
    ],
    scenario: {
      ...ordinaryOrderedScenario,
      limit: 3,
      markerMode: 'on-demand',
      includes: true,
      abortedMarkerLoads: 'reject',
      historyDuringPreload: true,
    },
  },
  {
    states: ['deferredMoveRejections'],
    history: [
      { type: 'hold' },
      { type: 'truncateMarkers' },
      { type: 'window', offset: 1, limit: 1 },
      { type: 'settle', ok: false, newest: true },
    ],
    scenario: {
      ...ordinaryOrderedScenario,
      limit: 3,
      ties: true,
      joined: 'some',
      markerMode: 'on-demand',
      abortedMarkerLoads: 'reject',
    },
  },
]
// Five separately generated constructions retain the original minimum of
// five histories for every failed-replay state, without counting fixed replays.
function failedReplayConstructions() {
  return [
    ...failedReplayWitnesses.flatMap((witness) =>
      Array.from({ length: 5 }, (_, index) => ({
        name: `${witness.states.join(`, `)} premise ${index + 1}`,
        enters: witness.states,
        build: (generated: [Array<OrderedCommand>, OrderedScenario]) =>
          varyReplayWitness(witness, generated, false),
      })),
    ),
    {
      name: `siblingSettlesDuringFailedSiblingWork premise`,
      enters: [
        `siblingSettlesDuringFailedSiblingWork` as const,
        `heldPublicationChecks` as const,
      ],
      build: ([history, scenario]: [Array<OrderedCommand>, OrderedScenario]): [
        Array<OrderedCommand>,
        OrderedScenario,
      ] => {
        const salt =
          history.find((command) => command.type === `move`)?.rank ??
          scenario.limit
        const rank = 1 + (salt % 9)
        return [
          [
            { type: `hold` },
            { type: `truncateMarkers` },
            { type: `settle`, ok: true, keepHolding: true, newest: false },
            { type: `settle`, ok: false, newest: true, keepHolding: true },
            { type: `move`, id: 1, rank },
            { type: `settle`, ok: false, newest: false, keepHolding: true },
            { type: `mark`, id: 4, on: false },
            { type: `settle`, ok: true, newest: true, keepHolding: true },
            { type: `settle`, ok: true, keepHolding: true, newest: false },
            { type: `settle`, ok: true, keepHolding: true, newest: false },
          ],
          {
            ...scenario,
            direction: `desc`,
            offset: 0,
            limit: 2,
            ties: false,
            peer: false,
            joined: `some`,
            markerMode: `on-demand`,
            includes: true,
            historyDuringPreload: false,
          },
        ]
      },
    },
  ]
}
// The existing preload grammar can express both prefixes. Five constructions
// for each preserve its minimum5; direction, ties and later commands still vary.
function preloadConstructions() {
  return ([`failure`, `discard`] as const).flatMap((kind) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `preload ${kind} premise ${index + 1}`,
      enters:
        kind === `failure`
          ? [`preloadReplayFailures`, `preloadChecks`]
          : [`discardedReplayMoves`, `preloadChecks`],
      build: ([history, scenario]: [Array<OrderedCommand>, OrderedScenario]): [
        Array<OrderedCommand>,
        OrderedScenario,
      ] => [
        [
          ...(kind === `failure`
            ? [
                {
                  type: `settle` as const,
                  ok: true,
                  keepHolding: true,
                  newest: false,
                },
                truncateMarkersCommand,
                {
                  type: `settle` as const,
                  ok: false,
                  keepHolding: false,
                  newest: true,
                },
              ]
            : [
                truncateCommand,
                {
                  type: `window` as const,
                  offset: scenario.offset,
                  limit: scenario.limit,
                },
                truncateCommand,
              ]),
          ...history.filter((command) => command.type === `hold`).slice(0, 9),
        ],
        {
          ...scenario,
          peer: false,
          joined: false,
          includes: true,
          limit: 2,
          markerMode: `on-demand`,
          historyDuringPreload: true,
        },
      ],
    })),
  )
}

const orderedReplayProperty = `replay.ordered-window-faults`
const orderedFailureProperty = `replay.keyed-request-failures`

type OrderedReplayRegression = {
  name: string
  history: Array<OrderedCommand>
  scenario?: OrderedScenario
  reaches?: keyof OrderedReach
  // A fixed history that the law places in a recovery. The history also
  // holds where the model cannot tell which subscription issued a load
  // (see Limits).
  recovers?: true
  failureState?: ReplayDemandState
}

// One named replay regression: `checkOrderedReplay` judges it, and the
// regression's own reach and recovery premises must hold.
async function runOrderedReplayRegression(
  { history, scenario, ...replay }: OrderedReplayRegression,
  publicAnswerFault?: PublicAnswerFault,
): Promise<void> {
  const entered = new Set<ReplayDemandState>()
  const reach = await checkOrderedReplay(
    history,
    scenario,
    (state) => entered.add(state),
    undefined,
    undefined,
    undefined,
    publicAnswerFault,
  )
  checkReplayDemandFailure(reach, entered)
  if (`failureState` in replay) expect(entered).toContain(replay.failureState)
  const reaches: keyof OrderedReach | undefined =
    `reaches` in replay ? replay.reaches : undefined
  if (reaches) expect(reach[reaches], reaches).toBeGreaterThan(0)
  if (`recovers` in replay) {
    expect(reach.terminalErrors, `recovery failure ends the query`).toBe(0)
  }
}

const registerOrderedWindowReplay = () => {
  describe(`Ordered windows across truncate replays`, () => {
    // Traces the campaigns found, kept as replays. Each failed before its fix:
    // - an unload that throws while a successful repair retires an older
    //   lease (the rejected participant counted as a failed load, so the
    //   builder held the window on the old rows);
    // - an unload that throws while a truncate replay settles (the replay's
    //   graph run was never scheduled, so the window kept the old rows);
    // - an unload that throws during a window move whose load succeeded (the
    //   builder recorded the cleanup error as the move's failure, so the
    //   window stayed private until another move);
    // - an on-demand joined source that truncates while a marker load is held
    //   (its loads finished without delivering a new row, and nothing ran the
    //   graph that the pending joined work had held, so the window stayed on
    //   old rows until an unrelated write);
    // - a window move whose joined load a truncate aborts (the model counted
    //   the move's AbortError as an escaped fault; the move now waits for the
    //   newer replay and applies, so this replay checks the moved window);
    // - a window move that retires lazy joined demand whose release throws (the
    //   subscription reported the release failure as a load error, so the move
    //   rejected with it; core now reports it uncaught);
    // - a held marker demand load that fails (after initial-query readiness a
    //   failed lazy join demand is a request error on the query's node, and the
    //   window still converges; this replay keeps that branch reached);
    // - two window moves while a load is held (the model let the older move,
    //   which settled later, restore its window; the newest move wins);
    // - an inner join whose lazy root demand load fails (either side can be
    //   lazy, and either side's failure is a request error);
    // - a window move that a deferred newer move supersedes (it resolved when
    //   its own load settled, before the newer move resumed, so awaiting it
    //   showed neither window);
    // - two window moves that a pending source recovery defers (both resumed
    //   after recovery, the older one last, so it replaced the newer window).
    const orderedReplayRegressions: Array<OrderedReplayRegression> = [
      {
        name: `a release that throws after a successful repair`,
        history: [
          { type: `unloadThrows` },
          { type: `move`, id: 2, rank: 1 },
          { type: `unloadThrows` },
        ],
      },
      {
        name: `a release that throws while a replay settles`,
        history: [
          { type: `unloadThrows` },
          { type: `truncate`, armAfterStart: false },
          { type: `move`, id: 1, rank: 21 },
          { type: `truncate`, armAfterStart: true },
        ],
      },
      {
        name: `a release that throws during a successful window move`,
        history: [
          { type: `unloadThrows` },
          { type: `hold` },
          { type: `move`, id: 1, rank: 1 },
          { type: `window`, offset: 0, limit: 1 },
          { type: `settle`, ok: true },
          { type: `move`, id: 1, rank: 41 },
          { type: `settle`, ok: true },
        ],
        scenario: { ...ordinaryOrderedScenario, limit: 1 },
      },
      {
        name: `an on-demand joined source that truncates while a marker load is held`,
        history: [
          { type: `hold` },
          { type: `move`, id: 3, rank: 1 },
          { type: `truncateMarkers` },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `some`,
          markerMode: `on-demand`,
        },
      },
      {
        name: `a window move whose joined load a truncate aborts`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `window`, offset: 0, limit: 1 },
          { type: `truncate`, armAfterStart: false },
          { type: `move`, id: 1, rank: 1 },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
        },
        reaches: `settledWindowChecks`,
      },
      {
        name: `a window move that retires lazy joined demand whose release throws`,
        history: [
          { type: `unloadThrows` },
          { type: `truncate`, armAfterStart: true },
          { type: `truncateMarkers` },
          { type: `window`, offset: 0, limit: 1 },
          { type: `truncate`, armAfterStart: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `inner`,
          markerMode: `on-demand`,
        },
      },
      {
        name: `a held marker demand load that fails`,
        history: [
          { type: `hold` },
          { type: `move`, id: 1, rank: 1 },
          { type: `move`, id: 5, rank: 1 },
          // A failure settles the demand and the query retries the data at
          // once; the held retry keeps the request error visible until it
          // settles.
          { type: `settle`, ok: false, keepHolding: true },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          direction: `desc`,
          limit: 1,
          ties: true,
          joined: `some`,
          markerMode: `on-demand`,
        },
        reaches: `requestErrors`,
      },
      {
        // The marker truncate's commit moves the private window, and the
        // include starts new demand inside the marker barrier, which then
        // fails. The barrier holds it, so the query keeps its last publication.
        name: `a new include demand during another subscription's replay`,
        history: [
          { type: `hold` },
          { type: `move`, id: 1, rank: 1 },
          { type: `truncateMarkers` },
          { type: `settle`, ok: true },
          { type: `settle`, ok: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
          includes: true,
        },
        failureState: replayDemandStates[0],
        recovers: true,
      },
      {
        name: `a failed replay of settled joined demand`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `settle`, ok: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `some`,
          markerMode: `on-demand`,
        },
        failureState: replayDemandStates[1],
        recovers: true,
      },
      {
        name: `two window moves while a load is held`,
        history: [
          { type: `hold` },
          { type: `window`, offset: 1, limit: 2 },
          { type: `window`, offset: 0, limit: 1 },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          offset: 1,
          limit: 1,
          joined: `none`,
        },
      },
      {
        name: `an inner join whose lazy root demand load fails`,
        history: [
          { type: `hold` },
          { type: `mark`, id: 2, on: true },
          { type: `settle`, ok: false },
          { type: `move`, id: 1, rank: 1 },
        ],
        scenario: { ...ordinaryOrderedScenario, limit: 1, joined: `inner` },
        reaches: `requestErrors`,
      },
      {
        name: `a window move that a deferred newer move supersedes`,
        history: [
          { type: `hold` },
          { type: `move`, id: 1, rank: 1 },
          { type: `window`, offset: 0, limit: 1 },
          { type: `truncate`, armAfterStart: false },
          { type: `window`, offset: 0, limit: 1 },
        ],
        scenario: { ...ordinaryOrderedScenario, limit: 1 },
      },
      {
        name: `two window moves that a pending source recovery defers`,
        history: [
          { type: `hold` },
          { type: `truncate`, armAfterStart: false },
          { type: `window`, offset: 1, limit: 1 },
          { type: `move`, id: 1, rank: 1 },
          { type: `truncateMarkers` },
          { type: `window`, offset: 0, limit: 1 },
          { type: `truncateMarkers` },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
        },
      },
      {
        // The random campaign's trace from #2224 (also reported as #2239). With
        // includes and no joined source, the failed load is new include demand
        // that the marker truncate's commit starts inside the marker barrier.
        name: `a failed include demand that a marker truncate starts`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `settle`, ok: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
          includes: true,
        },
        reaches: `failedLoads`,
        failureState: replayDemandStates[0],
        recovers: true,
      },
      {
        name: `a failed include demand started from no prior demand`,
        history: [
          { type: `mark`, id: 2, on: true },
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `settle`, ok: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
          includes: true,
        },
        reaches: `failedLoads`,
      },
      {
        name: `a failed include replay before the first ready`,
        history: [
          { type: `settle`, ok: true, keepHolding: true },
          { type: `truncateMarkers` },
          { type: `settle`, ok: true, keepHolding: true },
          { type: `settle`, ok: true, keepHolding: true },
          { type: `settle`, ok: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          markerMode: `on-demand`,
          includes: true,
          abortedMarkerLoads: `reject`,
          historyDuringPreload: true,
        },
        reaches: `abortRejections`,
      },
      {
        name: `an aborted marker load that rejects after its replay succeeds`,
        history: [
          { type: `settle`, ok: true, keepHolding: true },
          { type: `settle`, ok: true, keepHolding: false },
          { type: `truncateMarkers` },
          { type: `unloadThrows` },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          peer: true,
          joined: `some`,
          markerMode: `on-demand`,
          abortedMarkerLoads: `reject`,
          historyDuringPreload: true,
        },
        reaches: `abortRejections`,
      },
      {
        name: `a replaced include segment whose aborted load rejects`,
        history: [
          { type: `hold` },
          { type: `truncate`, armAfterStart: false },
          { type: `move`, id: 1, rank: 1 },
          { type: `move`, id: 2, rank: 31 },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          markerMode: `on-demand`,
          includes: true,
          abortedMarkerLoads: `reject`,
        },
        reaches: `abortRejections`,
      },
      {
        name: `an include demand that fails while its replay still loads`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `move`, id: 3, rank: 1 },
          { type: `settle`, ok: false, newest: true },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          markerMode: `on-demand`,
          includes: true,
        },
        reaches: `failedLoads`,
        recovers: true,
      },
      {
        // A move during the initial load waits behind a marker replay that the
        // source truncate then discards. The newer move must wait for the
        // replay that still holds publication and then apply. Before the fix,
        // the discarded replay rejected it, so the older move's window won.
        name: `a newer window move deferred behind a discarded replay`,
        history: [
          { type: `move`, id: 1, rank: 1 },
          { type: `window`, offset: 0, limit: 2 },
          { type: `truncateMarkers` },
          { type: `window`, offset: 0, limit: 1 },
          { type: `truncate`, armAfterStart: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          markerMode: `on-demand`,
          includes: true,
          historyDuringPreload: true,
        },
        reaches: `settledWindowChecks`,
      },
      {
        // A query that joins and includes the marker source has two marker
        // subscriptions. The truncate's commit deletes the markers privately,
        // so the join filter drops row 1 and the graph demands markers for
        // the next rows. One subscription's replay loads settle first, and
        // the new demand then fails while the other's replay still loads.
        // With one replay per subscription, that demand fell outside every
        // replay and ended the query; the source's barrier owns it.
        name: `a demand that fails while a sibling subscription's replay still loads`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `settle`, ok: true, keepHolding: true },
          { type: `settle`, ok: false, newest: true, keepHolding: true },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `some`,
          markerMode: `on-demand`,
          includes: true,
        },
        reaches: `siblingDemandFailures`,
        recovers: true,
      },
      {
        // Found by the failed-replay random campaign. One subscription's
        // replay fails, the other's finishes once it settles, and a rank move
        // starts demand on that other subscription, which then fails. Its own
        // replay had finished, so a per-subscription judgment ended the query,
        // while the source's shared barrier still held the failed replay.
        name: `a demand that fails after the sibling subscription's replay failed`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `settle`, ok: true, keepHolding: true, newest: false },
          { type: `settle`, ok: false, newest: true, keepHolding: true },
          { type: `move`, id: 2, rank: 1 },
          { type: `settle`, ok: false, keepHolding: false, newest: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `some`,
          markerMode: `on-demand`,
          includes: true,
        },
        reaches: `failedSiblingDemandFailures`,
        recovers: true,
      },
      {
        // Found by the broad random campaign at five times its run count. A
        // window move's marker load throws while the move starts, after an
        // older move that still waits. The older move's settlement returned
        // the latest request, which was still itself: a chaining cycle. A
        // throw is now a rejection, so the newer move rejects instead.
        name: `a window move whose load throws while an older move waits`,
        history: [
          { type: `window`, offset: 0, limit: 1 },
          { type: `settle`, ok: true, keepHolding: true, newest: false },
          { type: `markerThrows` },
          { type: `window`, offset: 0, limit: 2 },
          { type: `mark`, id: 1, on: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 3,
          joined: false,
          markerMode: `on-demand`,
          includes: true,
          historyDuringPreload: true,
        },
        reaches: `failedLoads`,
      },
      {
        // Trace 2 from a comment on #2221. The window grows to three rows while
        // loads are held, shrinks to one behind a marker replay, and a source
        // truncate then discards that replay. The deferred one-row move was
        // dropped with it, so the settled window kept three rows.
        name: `a window shrink deferred behind a replay that a truncate discards`,
        history: [
          { type: `hold` },
          { type: `window`, offset: 0, limit: 3 },
          { type: `truncateMarkers` },
          { type: `window`, offset: 0, limit: 1 },
          { type: `truncate`, armAfterStart: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: false,
          markerMode: `on-demand`,
          includes: true,
        },
      },
      {
        // A marker truncate replays the include's demand, and its load throws
        // while it starts. The throw fails the replay as a rejection does, so
        // it keeps the last publication; it used to end the query.
        name: `a replay load that throws while it starts`,
        history: [{ type: `markerThrows` }, { type: `truncateMarkers` }],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
          includes: true,
        },
        recovers: true,
      },
      {
        // A row move starts join demand inside an open marker replay, and its
        // load throws while it starts. The subscription dropped that demand,
        // so its failure did not fail the replay, and the query ended.
        name: `a demand whose load throws inside its open replay`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `markerThrows` },
          { type: `move`, id: 3, rank: 1 },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
        },
        reaches: `thrownReplayDemands`,
        recovers: true,
      },
      {
        name: `a fresh include request that fails during marker truncate`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `settle`, ok: false },
          { type: `move`, id: 1, rank: 1 },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
          includes: true,
        },
        reaches: `failedLoads`,
        failureState: replayDemandStates[0],
        recovers: true,
      },
      {
        name: `an established include replay that fails`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `settle`, ok: false },
          { type: `move`, id: 1, rank: 1 },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          markerMode: `on-demand`,
          includes: true,
        },
        reaches: `failedLoads`,
      },
      {
        // A window move waits behind a source replay whose two loads then
        // fail. The move rejects with the replay's own error, its earliest
        // failure (maintainer decision). It rejected with the later failure,
        // which the query had last recorded.
        name: `a window move behind a replay with two failed loads`,
        history: [
          { type: `hold` },
          { type: `truncate`, armAfterStart: false },
          { type: `window`, offset: 0, limit: 1 },
          { type: `settle`, ok: false, newest: true },
          { type: `settle`, ok: false, keepHolding: false, newest: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          offset: 1,
          limit: 1,
          joined: `none`,
          markerMode: `eager`,
        },
        reaches: `deferredMoveRejections`,
      },
      {
        name: `an established marker replay after a fresh include succeeds`,
        history: [
          { type: `hold` },
          { type: `truncateMarkers` },
          { type: `settle`, ok: true },
          { type: `settle`, ok: false },
          { type: `move`, id: 1, rank: 1 },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
          includes: true,
        },
        reaches: `failedLoads`,
      },
      {
        name: `a pending include whose initiating load succeeds before replay fails`,
        history: [
          { type: `hold` },
          { type: `mark`, id: 1, on: false },
          { type: `truncateMarkers` },
          { type: `settle`, ok: true },
          { type: `settle`, ok: true },
          { type: `settle`, ok: true },
          { type: `settle`, ok: false },
        ],
        scenario: {
          ...ordinaryOrderedScenario,
          limit: 1,
          joined: `none`,
          markerMode: `on-demand`,
          includes: true,
        },
        reaches: `failedLoads`,
      },
    ]
    oracleProperty({
      id: `replay.ordered-window-regressions`,
      law: {
        ...orderedReplayLaw,
        limits: `The named replay regressions above, which the generated command grammar cannot take back; each replays through checkOrderedReplay with the same reach and recovery checks.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/indexes/btree-index.ts',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
      ],
      histories: orderedReplayRegressions,
      label: ({ name }) =>
        `keeps the ordered window for ${name} (generated replay)`,
      resolve: (regression) => ({ regression }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `ordered replay refinement`,
          plan,
          observe,
          () => runOrderedReplayRegression(plan.regression),
        ),
      check: forwardAssertionJudgment,
      calibrations: [
        ...([`command`, `recovery`] as const).flatMap((at) =>
          ([`undefined`, `false`, `object`] as const).map((value) => ({
            name: `rejects ${value} at the actual ${at} public-return comparison`,
            history: {
              enumerated: orderedReplayRegressions.findIndex(
                ({ name }) =>
                  name === `a window move whose joined load a truncate aborts`,
              ),
            },
            law: `ordered replay refinement`,
            driver: (
              plan: { regression: OrderedReplayRegression },
              observe: (checkpoint: string, value: unknown) => void,
            ) =>
              recordAssertionJudgment(
                `ordered replay refinement`,
                plan,
                observe,
                () =>
                  runOrderedReplayRegression(plan.regression, { at, value }),
              ),
          })),
        ),
        {
          name: `rejects an actual escaped undefined microtask value`,
          history: { enumerated: 4 },
          law: `ordered replay refinement`,
          driver: (
            plan: { regression: OrderedReplayRegression },
            observe: (checkpoint: string, value: unknown) => void,
          ) =>
            recordAssertionJudgment(
              `ordered replay refinement`,
              plan,
              observe,
              () =>
                runOrderedReplayRegression(plan.regression, {
                  at: `escaped`,
                  value: `undefined`,
                }),
            ),
        },
        ...(
          [`unknown Error rejection`, `unknown undefined rejection`] as const
        ).map((value) => ({
          name: `rejects ${value} after actual final recovery`,
          history: { enumerated: 4 },
          law: `ordered replay refinement`,
          driver: async (
            plan: { regression: OrderedReplayRegression },
            observe: (checkpoint: string, value: unknown) => void,
          ) => {
            // The known-injected neighbor must pass first. A failure keeps
            // its own law, so it cannot satisfy the unknown-error calibration.
            await recordAssertionJudgment(
              `injected recovery neighbor`,
              plan,
              observe,
              () =>
                runOrderedReplayRegression(plan.regression, {
                  at: `recovery`,
                  value: `injected rejection`,
                }),
            )
            if (recordedAssertionJudgment(plan, []).kind === `violation`) return
            await recordAssertionJudgment(
              `ordered replay refinement`,
              plan,
              observe,
              () =>
                runOrderedReplayRegression(plan.regression, {
                  at: `recovery`,
                  value,
                }),
            )
          },
        })),
      ],
    })

    // Found by the failed-replay random campaign at five times its run count.
    // A join and an include share the marker source. One subscription's replay
    // fails; the other's finishes, and a row move starts demand on it whose
    // load fails too, which the shared barrier keeps from ending the query. A
    // marker change then retires the first replay's failed demand, which
    // discarded that replay and published an empty window while the second
    // failure held nothing; that failure now holds its own subscription.
    oracleProperty({
      id: `replay.ordered-window-fixed`,
      law: {
        ...orderedReplayLaw,
        limits: `One named regression that the generated command grammar cannot take back; it replays through checkOrderedReplay.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/indexes/btree-index.ts',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
      ],
      histories: [
        {
          name: `keeps the last publication when a marker change follows two failed replay loads`,
          history: [
            { type: `hold` },
            { type: `truncateMarkers` },
            { type: `settle`, ok: true, keepHolding: true, newest: false },
            { type: `settle`, ok: false, newest: true, keepHolding: true },
            { type: `move`, id: 1, rank: 1 },
            { type: `settle`, ok: false, newest: false },
            { type: `hold` },
            { type: `mark`, id: 4, on: false },
          ] satisfies Array<OrderedCommand>,
          scenario: {
            ...ordinaryOrderedScenario,
            direction: `desc`,
            offset: 1,
            limit: 1,
            joined: `some`,
            markerMode: `on-demand`,
            includes: true,
          } satisfies OrderedScenario,
        },
      ],
      label: ({ name }) => name,
      resolve: (regression) => ({ regression }),
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `ordered replay refinement`,
          plan,
          observe,
          async () => {
            await checkOrderedReplay(
              plan.regression.history,
              plan.regression.scenario,
            )
          },
        ),
      check: forwardAssertionJudgment,
    })

    // A window with no initial include demand can activate its first include
    // acquisition while a sibling join replay is still loading. Failure of that
    // demand belongs to the shared publication barrier (law 9), even though its
    // subscription had no replay of its own at the truncate. Adapter receipts
    // prove both premises. This bounded grammar varies order, width, prior
    // settlements and later demand changes; it reuses every ordinary observation
    // and the independent retention account above. A move can retire the failed
    // demand; a later truncate can replace it with successful own coverage.
    oracleProperty({
      id: 'replay.new-sibling-demand',
      law: orderedReplayLaw,
      owns: [
        'src/collection/index.ts#createCollection',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/indexes/btree-index.ts',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
      ],
      histories: [{ matrix: 'new-sibling-demand' }],
      resolve: (history) => history,
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          'replay.new-sibling-demand',
          plan,
          observe,
          () => runNewSiblingMatrix(observe),
        ),
      check: forwardAssertionJudgment,
    })

    // Law 9 keeps late include demand private after its sibling settles.
    // A waiting move distinguishes publication retention from replay verdicts:
    // Atomic window publication allows rejection despite a later retry.
    oracleProperty({
      id: 'replay.sibling-settlement-order',
      law: orderedReplayLaw,
      owns: [
        'src/collection/index.ts#createCollection',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/indexes/btree-index.ts',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
      ],
      histories: [{ matrix: 'sibling-settlement-order' }],
      resolve: (history) => history,
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          'replay.sibling-settlement-order',
          plan,
          observe,
          () => runSiblingSettlementMatrix(observe),
        ),
      check: forwardAssertionJudgment,
    })

    // This finite history grammar varies which source replays, the order of
    // two load failures, join form, direction and window width. Join plus include
    // gives sibling subscriptions; the root replay gives same-subscription
    // failures. The same comparison checks both, without an expected error
    // copied from production or a source-wide error order.
    oracleProperty({
      id: 'replay.subscription-error-order',
      law: {
        ...orderedReplayLaw,
        limits: `${orderedReplayLaw.limits} The error-order matrix also varies the window offset (0 and 1). It is a legal route to the sibling-replay reach state: removing a parent with a retained acquisition now narrows its logical request, so the earlier route, a replay of the removed key, is gone (ARCHITECTURE, lazy-demand contraction).`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/indexes/btree-index.ts',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
      ],
      histories: [{ matrix: 'subscription-error-order' }],
      resolve: (history) => history,
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          'replay.subscription-error-order',
          plan,
          observe,
          () => runErrorOrderMatrix(observe),
        ),
      check: forwardAssertionJudgment,
    })

    // Failure followed by successful coverage is the neighboring regime of
    // the two-failure grammar above. Real adapter subscriptions supply identity;
    // the shared account comparison requires a sibling's failure to survive.
    oracleProperty({
      id: 'replay.subscription-success-scope',
      law: orderedReplayLaw,
      owns: [
        'src/collection/index.ts#createCollection',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/indexes/btree-index.ts',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
      ],
      histories: [{ matrix: 'subscription-success-scope' }],
      resolve: (history) => history,
      model: recordedAssertionJudgment,
      driver: (plan, observe) =>
        recordAssertionJudgment(
          'replay.subscription-success-scope',
          plan,
          observe,
          () => runSuccessScopeMatrix(observe),
        ),
      check: forwardAssertionJudgment,
    })

    const total: OrderedReach = {
      settlementThrows: 0,
      throwsAfterReplay: 0,
      replayStartThrows: 0,
      heldAcrossTruncate: 0,
      failedLoads: 0,
      settledWindowChecks: 0,
      tiedWindows: 0,
      peerChecks: 0,
      windowMoves: 0,
      descendingRuns: 0,
      joinedRuns: 0,
      includeChecks: 0,
      markChanges: 0,
      antiJoinedRuns: 0,
      innerJoinedRuns: 0,
      markerLoads: 0,
      markerTruncates: 0,
      terminalErrors: 0,
      requestErrors: 0,
      requestErrorChecks: 0,
      successWhileSubscriptionOwes: 0,
      deferredMoveRejections: 0,
      ownReplayFailureComparisons: 0,
      siblingReplayFailureComparisons: 0,
      siblingSuccessfulCoverage: 0,
      siblingRequestErrorChecks: 0,
      lateSiblingSettlements: 0,
      retryWhileSiblingLoads: 0,
      newSiblingReplayFailures: 0,
      newSiblingReplayRetirements: 0,
      newSiblingReplayRecoveries: 0,
      replayLoads: 0,
      abortRejections: 0,
      preloadChecks: 0,
      heldPublicationChecks: 0,
      retainedFailedReplays: 0,
      participantDemandFailures: 0,
      includeDemandFailures: 0,
      siblingDemandFailures: 0,
      failedSiblingDemandFailures: 0,
      siblingSettlesDuringFailedSiblingWork: 0,
      thrownReplayDemands: 0,
      partialFailureRetirements: 0,
      preloadReplayFailures: 0,
      discardedReplayMoves: 0,
    }
    // Reach witnesses: releases throw without a truncate, while a replay
    // starts, and while it settles; loads fail and stay held across a
    // truncate; truncates ask again for held demand; and the settled-window
    // law is checked.
    // A terminal error needs a failed first load, and a request error a held
    // demand load that fails after readiness; the named replays above reach
    // both. A failed replay that the retention law can
    // judge, a demand that fails while its replay is open, a replay that
    // fails before the first ready, and a window move behind a discarded
    // replay are rare here; the campaigns below declare them.
    const ownedElsewhere = new Set<keyof OrderedReach>([
      `terminalErrors`,
      `requestErrors`,
      `retainedFailedReplays`,
      `participantDemandFailures`,
      `includeDemandFailures`,
      `siblingDemandFailures`,
      `failedSiblingDemandFailures`,
      `siblingSettlesDuringFailedSiblingWork`,
      `thrownReplayDemands`,
      `partialFailureRetirements`,
      `preloadReplayFailures`,
      `discardedReplayMoves`,
      `requestErrorChecks`,
      `deferredMoveRejections`,
      `ownReplayFailureComparisons`,
      `siblingReplayFailureComparisons`,
      `siblingSuccessfulCoverage`,
      `siblingRequestErrorChecks`,
      // The constructive settlement-order grammar declares these premises.
      `lateSiblingSettlements`,
      `retryWhileSiblingLoads`,
      // The constructive new-sibling grammar declares these rare premises.
      `newSiblingReplayFailures`,
      `newSiblingReplayRetirements`,
      `newSiblingReplayRecoveries`,
      `successWhileSubscriptionOwes`,
    ])
    // Counts are histories, rather than repeated events in one trace.
    const broadStates = (
      Object.keys(total) as Array<keyof OrderedReach>
    ).filter((dimension) => !ownedElsewhere.has(dimension))

    oracleProperty({
      id: orderedReplayProperty,
      law: orderedReplayLaw,
      owns: [
        'src/collection/index.ts#createCollection',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/indexes/btree-index.ts',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
      ],
      histories: {
        arbitrary: fc.tuple(
          fc.array(orderedCommand, { minLength: 1, maxLength: 12 }),
          orderedScenario,
        ),
        runs: 300,
        fixedSeeds: [20261021],
        states: broadStates,
        constructed: broadConstructions(broadStates),
      },
      resolve: ([history, scenario]) => ({
        entries: [{ history, scenario }],
        states: broadStates,
      }),
      model: recordedAssertionJudgment,
      driver: driveReplayPlan,
      check: forwardAssertionJudgment,
    })

    // The retention law needs a replay that fails while the query holds its
    // last publication. Each history here starts by holding the next loads and
    // truncating a source, so the replay's loads stay held. It may then change
    // a rank, a marker, or the window, which starts demand while the replay is
    // open. It then fails a held load: the oldest is a replay load, and the
    // newest is the demand just started. Random commands follow, so later
    // moves, marks, window moves, and truncates act on a failed replay. Peers
    // stay out because the retention law does not judge them.
    const failedReplayTruncate = fc.constantFrom(
      truncateCommand,
      truncateMarkersCommand,
    )
    const failedReplayHistoryInput = fc.tuple(
      failedReplayTruncate,
      fc.option(
        fc.oneof(
          fc.record({
            type: fc.constant(`move` as const),
            id: fc.integer({ min: 1, max: 5 }),
            rank: fc.integer({ min: 1, max: 60 }),
          }),
          fc.record({
            type: fc.constant(`mark` as const),
            id: fc.integer({ min: 1, max: 5 }),
            on: fc.boolean(),
          }),
          fc.record({
            type: fc.constant(`window` as const),
            offset: fc.constantFrom(0 as const, 1 as const),
            limit: fc.constantFrom(1 as const, 2 as const, 3 as const),
          }),
        ),
        { nil: undefined },
      ),
      fc.boolean(),
      fc.array(orderedCommand, { maxLength: 8 }),
    )
    const resolveFailurePrefix = ([
      truncate,
      change,
      keepHolding,
      rest,
    ]: GeneratedValue<typeof failedReplayHistoryInput>) => [
      { type: `hold` as const },
      truncate,
      ...(change
        ? [change, { type: `settle` as const, ok: false, newest: true }]
        : [{ type: `settle` as const, ok: false, keepHolding }]),
      ...rest,
    ]
    const failedReplayHistory = failedReplayHistoryInput.map(
      resolveFailurePrefix,
      (value) => {
        if (!Array.isArray(value))
          throw new Error('expected failed replay history')
        const history = value as Array<OrderedCommand>
        const changed = history[2]?.type !== 'settle'
        const input = [
          history[1],
          changed ? history[2] : undefined,
          !changed && history[2]?.type === 'settle'
            ? !!history[2].keepHolding
            : false,
          history.slice(changed ? 4 : 3),
        ] as GeneratedValue<typeof failedReplayHistoryInput>
        if (
          !failedReplayHistoryInput.canShrinkWithoutContext(input) ||
          JSON.stringify(resolveFailurePrefix(input)) !== JSON.stringify(value)
        )
          throw new Error('not a failed replay prefix')
        return input
      },
    )
    const failedReplayScenario = orderedScenario.map(
      (scenario) => ({ ...scenario, peer: false }),
      (value) => {
        if (!orderedScenario.canShrinkWithoutContext(value) || value.peer)
          throw new Error('expected peer-free scenario')
        return value
      },
    )
    // An include demand that fails while its replay still loads needs an
    // include over on-demand markers and a move that brings a row into the
    // window during the marker replay; this branch builds that start. The
    // window starts at offset 0 without ties, and the moved row starts past
    // it, so moving it before every other row shows it.
    const includeDemandCase = failedReplayScenario.chain((scenario) => {
      const included = {
        ...scenario,
        offset: 0 as const,
        ties: false,
        joined: false as const,
        includes: true,
        markerMode: `on-demand` as const,
      }
      const ascending = included.direction === `asc`
      return fc
        .tuple(
          fc.integer({ min: 1, max: 9 }),
          fc.array(orderedCommand, { maxLength: 8 }),
        )
        .map(([rank, rest]): [Array<OrderedCommand>, OrderedScenario] => [
          [
            { type: `hold` },
            { type: `truncateMarkers` },
            {
              type: `move`,
              id: ascending ? 5 : 1,
              rank: ascending ? rank : 61 - rank,
            },
            { type: `settle`, ok: false, newest: true },
            ...rest,
          ],
          included,
        ])
    })
    // A query that joins and includes the marker source has two marker
    // subscriptions under one barrier. Settling some held loads can finish one
    // subscription's own replay loads while the other's still load; the graph
    // then demands markers for rows the commit privately exposed, and the
    // newest load fails.
    // After the failing load, half the histories move a row, which starts
    // demand once the shared replay has failed, and then fail the oldest held
    // load: the other subscription may have finished its own replay by then.
    const siblingDemandCase = fc
      .tuple(
        failedReplayScenario,
        fc.constantFrom(`some` as const, `none` as const, `inner` as const),
        fc.integer({ min: 1, max: 2 }),
        fc.boolean(),
        fc.option(
          fc.record({
            type: fc.constant(`move` as const),
            id: fc.integer({ min: 1, max: 5 }),
            rank: fc.integer({ min: 1, max: 60 }),
          }),
        ),
        fc.array(orderedCommand, { maxLength: 6 }),
        // The failed demand's retry, which the query starts at once, may stay
        // held, so later commands act while that demand is still unloaded.
        fc.boolean(),
      )
      .map(
        ([scenario, joined, settles, newest, move, rest, retryHeld]): [
          Array<OrderedCommand>,
          OrderedScenario,
        ] => [
          [
            { type: `hold` },
            { type: `truncateMarkers` },
            ...Array.from({ length: settles }, () => ({
              type: `settle` as const,
              ok: true,
              keepHolding: true,
              newest,
            })),
            { type: `settle`, ok: false, newest: true, keepHolding: true },
            ...(move
              ? [
                  move,
                  {
                    type: `settle` as const,
                    ok: false,
                    newest: false,
                    keepHolding: retryHeld,
                  },
                ]
              : []),
            ...rest,
          ],
          { ...scenario, joined, includes: true, markerMode: `on-demand` },
        ],
      )
    // A marker replay is open when a change starts marker demand whose load
    // throws while it starts. The throw fails the replay, like a rejection,
    // so it must not end the query.
    const thrownDemandCase = fc
      .tuple(
        failedReplayScenario,
        fc.boolean(),
        fc.oneof(
          fc.record({
            type: fc.constant(`move` as const),
            id: fc.integer({ min: 1, max: 5 }),
            rank: fc.integer({ min: 1, max: 60 }),
          }),
          fc.record({
            type: fc.constant(`mark` as const),
            id: fc.integer({ min: 1, max: 5 }),
            on: fc.boolean(),
          }),
        ),
        fc.array(orderedCommand, { maxLength: 6 }),
      )
      .map(
        ([scenario, settleFirst, change, rest]): [
          Array<OrderedCommand>,
          OrderedScenario,
        ] => [
          [
            { type: `hold` },
            { type: `truncateMarkers` },
            ...(settleFirst
              ? [{ type: `settle` as const, ok: true, keepHolding: true }]
              : []),
            { type: `markerThrows` },
            change,
            ...rest,
          ],
          { ...scenario, markerMode: `on-demand` },
        ],
      )
    // A demand fails behind a sibling's failed replay, and its retry stays
    // held. A later command starts another demand of the same source, whose
    // load then succeeds, so a replay's success, publication, and request
    // errors are judged while a failed demand is still unloaded. Declared
    // reach: a subscription's load succeeds while a failure of that
    // subscription is still owed.
    const heldRetryInput = fc.tuple(
      failedReplayScenario,
      fc.constantFrom(`some` as const, `none` as const, `inner` as const),
      fc.record({
        type: fc.constant(`move` as const),
        id: fc.integer({ min: 1, max: 5 }),
        rank: fc.integer({ min: 1, max: 60 }),
      }),
      fc.oneof(
        fc.record({
          type: fc.constant(`move` as const),
          id: fc.integer({ min: 1, max: 5 }),
          rank: fc.integer({ min: -5, max: 99 }),
        }),
        fc.record({
          type: fc.constant(`mark` as const),
          id: fc.integer({ min: 1, max: 5 }),
          on: fc.boolean(),
        }),
        fc.record({
          type: fc.constant(`window` as const),
          offset: fc.constantFrom(0 as const, 1 as const),
          limit: fc.constantFrom(1 as const, 2 as const, 3 as const),
        }),
      ) as fc.Arbitrary<OrderedCommand>,
      fc.array(orderedCommand, { maxLength: 3 }),
    )
    const resolveHeldRetry = ([
      scenario,
      joined,
      move,
      change,
      rest,
    ]: GeneratedValue<typeof heldRetryInput>): [
      Array<OrderedCommand>,
      OrderedScenario,
    ] => [
      [
        { type: `hold` },
        { type: `truncateMarkers` },
        { type: `settle`, ok: true, keepHolding: true, newest: false },
        { type: `settle`, ok: false, newest: true, keepHolding: true },
        move,
        { type: `settle`, ok: false, newest: false, keepHolding: true },
        change,
        { type: `settle`, ok: true, newest: true, keepHolding: true },
        ...rest,
      ],
      {
        ...scenario,
        limit: scenario.limit === 1 ? 2 : scenario.limit,
        joined,
        includes: true,
        markerMode: `on-demand`,
      },
    ]
    const heldRetryCase = heldRetryInput.map(resolveHeldRetry, (value) => {
      if (!Array.isArray(value) || value.length !== 2)
        throw new Error(`expected held retry case`)
      const [history, scenario] = value as [
        Array<OrderedCommand>,
        OrderedScenario,
      ]
      if (
        history.length < 8 ||
        history[4]?.type !== `move` ||
        (scenario.joined !== `some` &&
          scenario.joined !== `none` &&
          scenario.joined !== `inner`) ||
        !scenario.includes ||
        scenario.markerMode !== `on-demand` ||
        scenario.limit === 1
      )
        throw new Error(`not a held retry case`)
      const input = [
        scenario,
        scenario.joined,
        history[4],
        history[6]!,
        history.slice(8),
      ] as GeneratedValue<typeof heldRetryInput>
      if (
        !heldRetryInput.canShrinkWithoutContext(input) ||
        !isDeepStrictEqual(resolveHeldRetry(input), value)
      )
        throw new Error(`not a held retry case`)
      return input
    })
    const failedReplayCase = fc.oneof(
      {
        weight: 3,
        arbitrary: fc.tuple(failedReplayHistory, failedReplayScenario),
      },
      { weight: 1, arbitrary: includeDemandCase },
      { weight: 2, arbitrary: siblingDemandCase },
      { weight: 2, arbitrary: thrownDemandCase },
      { weight: 2, arbitrary: heldRetryCase },
    )
    const failedReplayProperty = `replay.ordered-failed-replay`
    // Recovery during the initial preload. A history starts while the first
    // loads are held, over on-demand markers that the query includes or joins.
    // Its grammar settles held loads one at a time, truncates either source,
    // moves the window, and fails a held load, so replays start, fail, and are
    // discarded before the query first becomes ready, with window moves
    // waiting behind them.
    const preloadCommand: fc.Arbitrary<OrderedCommand> = fc.oneof(
      {
        weight: 4,
        arbitrary: fc.record({
          type: fc.constant(`settle` as const),
          ok: fc.oneof(
            { weight: 3, arbitrary: fc.constant(true) },
            { weight: 1, arbitrary: fc.constant(false) },
          ),
          keepHolding: fc.oneof(
            { weight: 3, arbitrary: fc.constant(true) },
            { weight: 1, arbitrary: fc.constant(false) },
          ),
          newest: fc.boolean(),
        }),
      },
      { weight: 2, arbitrary: fc.constant(truncateMarkersCommand) },
      {
        weight: 1,
        arbitrary: fc.constant(truncateCommand),
      },
      {
        weight: 2,
        arbitrary: fc.record({
          type: fc.constant(`window` as const),
          offset: fc.constantFrom(0 as const, 1 as const),
          limit: fc.constantFrom(1 as const, 2 as const, 3 as const),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          type: fc.constant(`move` as const),
          id: fc.integer({ min: 1, max: 5 }),
          rank: fc.integer({ min: 1, max: 60 }),
        }),
      },
      { weight: 1, arbitrary: fc.constant(holdCommand) },
    )
    const preloadScenario = orderedScenario.map(
      (scenario) => ({
        ...scenario,
        markerMode: `on-demand` as const,
        includes: scenario.includes || !scenario.joined,
        historyDuringPreload: true,
      }),
      (value) => {
        if (
          !orderedScenario.canShrinkWithoutContext(value) ||
          value.markerMode !== 'on-demand' ||
          !value.historyDuringPreload ||
          (!value.joined && !value.includes)
        )
          throw new Error('expected preload scenario')
        return value
      },
    )
    // A replay of include demand that fails before the first ready: initial
    // loads settle one at a time, so the order source delivers rows and the
    // include demands them; the marker source truncates; more held loads
    // settle; and the oldest or newest held load fails. The oldest is often
    // a load the truncate aborted, and the newest a replay load.
    const settleHeld = { type: `settle` as const, ok: true, keepHolding: true }
    const preloadDemandFailure = fc
      .tuple(
        preloadScenario,
        fc.integer({ min: 1, max: 2 }),
        fc.integer({ min: 0, max: 3 }),
        fc.boolean(),
        fc.array(preloadCommand, { maxLength: 6 }),
      )
      .map(
        ([scenario, before, after, newest, rest]): [
          Array<OrderedCommand>,
          OrderedScenario,
        ] => [
          [
            ...Array.from({ length: before }, () => settleHeld),
            { type: `truncateMarkers` },
            ...Array.from({ length: after }, () => settleHeld),
            { type: `settle`, ok: false, newest },
            ...rest,
          ],
          { ...scenario, joined: false, includes: true },
        ],
      )
    const preloadCase = fc.oneof(
      {
        weight: 2,
        arbitrary: fc.tuple(
          fc.array(preloadCommand, { minLength: 1, maxLength: 12 }),
          preloadScenario,
        ),
      },
      { weight: 1, arbitrary: preloadDemandFailure },
    )
    const preloadProperty = `replay.ordered-preload-recovery`
    oracleProperty({
      id: preloadProperty,
      law: orderedReplayLaw,
      owns: [
        'src/collection/index.ts#createCollection',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/indexes/btree-index.ts',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
      ],
      histories: {
        arbitrary: preloadCase,
        runs: 300,
        fixedSeeds: [20261027],
        states: preloadStates,
        constructed: preloadConstructions(),
      },
      resolve: ([history, scenario]) => ({
        entries: [{ history, scenario }],
        states: preloadStates,
      }),
      model: recordedAssertionJudgment,
      driver: driveReplayPlan,
      check: forwardAssertionJudgment,
    })

    oracleProperty({
      id: failedReplayProperty,
      law: orderedReplayLaw,
      owns: [
        'src/collection/index.ts#createCollection',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/indexes/btree-index.ts',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
      ],
      histories: {
        arbitrary: failedReplayCase,
        runs: 600,
        fixedSeeds: [20261023],
        states: failedReplayStates,
        constructed: failedReplayConstructions(),
        fixed: [
          {
            name: `keeps retained publication when sibling settles during failed sibling retry work`,
            enters: [
              `siblingSettlesDuringFailedSiblingWork`,
              `heldPublicationChecks`,
            ],
            history: [
              [
                { type: `hold` },
                { type: `truncateMarkers` },
                { type: `settle`, ok: true, keepHolding: true, newest: false },
                { type: `settle`, ok: false, newest: true, keepHolding: true },
                { type: `move`, id: 1, rank: 1 },
                { type: `settle`, ok: false, newest: false, keepHolding: true },
                { type: `mark`, id: 4, on: false },
                { type: `settle`, ok: true, newest: true, keepHolding: true },
                { type: `settle`, ok: true, keepHolding: true, newest: false },
                { type: `settle`, ok: true, keepHolding: true, newest: false },
              ],
              {
                direction: `desc`,
                offset: 0,
                limit: 2,
                ties: false,
                peer: false,
                joined: `some`,
                markerMode: `on-demand`,
                includes: true,
                abortedMarkerLoads: `resolve`,
                historyDuringPreload: false,
              },
            ],
          },
        ],
      },
      resolve: ([history, scenario]) => ({
        entries: [{ history, scenario }],
        states: failedReplayStates,
      }),
      model: recordedAssertionJudgment,
      driver: driveReplayPlan,
      check: forwardAssertionJudgment,
    })
  })
}

/**
 * The broad grammar can legally reach these states, but its normal campaigns
 * did not each reach both states in the audit. This process grammar keeps marker replay
 * and held failure adjacent while varying prior replay count, the moved row,
 * its rank and the failure origin. It uses the same driver,
 * independent classification and observation cuts as the broad property.
 *
 * An include may start new demand while the marker truncate commits, inside
 * the marker barrier; a settled joined owner renews its own demand. After the
 * first ready, the barrier keeps the last publication for both failures
 * (ARCHITECTURE.md, "Replay participants and failure"). The adapter must
 * witness each failed acquisition in normal fixed and random campaigns.
 * Aborted work does not count. Named neighbors above calibrate both witnesses.
 */
const replayDemandProperty = `replay.subscription-demand-origin`
const replayDemandHistory = fc.record({
  origin: fc.constantFrom(`new-demand` as const, `renewal` as const),
  previousReplays: fc.integer({ min: 0, max: 3 }),
  move: fc.record({
    id: fc.constantFrom(1, 3, 4, 5),
    rank: fc.integer({ min: 1, max: 9 }),
  }),
})

// Direct replay registers only the selected property campaign.
const registerReplayDemand = () => {
  oracleProperty({
    id: replayDemandProperty,
    law: orderedReplayLaw,
    owns: [
      'src/collection/index.ts#createCollection',
      'src/collection/subscription.ts',
      'src/collection/ordered-snapshots.ts',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: {
      arbitrary: replayDemandHistory,
      runs: 75,
      fixedSeeds: [2233],
      states: replayDemandStates,
      constructed: replayDemandStates.map((state, index) => ({
        name: state,
        enters: [state],
        build: (generated: GeneratedValue<typeof replayDemandHistory>) => ({
          ...generated,
          origin: index === 0 ? ('new-demand' as const) : ('renewal' as const),
          move: { ...generated.move, id: index === 0 ? 1 : generated.move.id },
        }),
      })),
    },
    resolve: (
      generated: GeneratedValue<typeof replayDemandHistory>,
    ): ReplayPlan => {
      const history: Array<OrderedCommand> = [
        ...Array.from({ length: generated.previousReplays }, () => ({
          type: `truncateMarkers` as const,
        })),
        { type: `hold` },
        ...(generated.origin === `new-demand`
          ? [{ type: `move` as const, ...generated.move }]
          : []),
        { type: `truncateMarkers` },
        ...Array.from(
          { length: generated.origin === `new-demand` ? 1 : 0 },
          () => ({
            type: `settle` as const,
            ok: true,
          }),
        ),
        { type: `settle`, ok: false },
      ]

      return {
        entries: [
          {
            history,
            scenario: {
              ...ordinaryOrderedScenario,
              limit: 1,
              joined: generated.origin === `new-demand` ? `none` : `some`,
              markerMode: `on-demand`,
              includes: generated.origin === `new-demand`,
            },
          },
        ],
        states: [],
        demand: true,
      }
    },
    model: recordedAssertionJudgment,
    driver: driveReplayPlan,
    check: forwardAssertionJudgment,
  })
}

// The broad grammar may miss the low-frequency interaction between a
// truncate's private window change and fresh child demand. These generated
// histories vary the marked head's rank and two other markers before
// placing failure on either side of that boundary. Reacquisition failures
// additionally explore later rank, marker, window, replay, release, and
// settlement actions before recovery; fresh-failure histories need no suffix.
// A new include fails in the first prefix. In the second it succeeds, and
// failure instead reaches the already established marker reacquisition.
const registerOrderedFailure = () => {
  oracleProperty({
    id: orderedFailureProperty,
    law: orderedReplayLaw,
    owns: [
      'src/collection/index.ts#createCollection',
      'src/collection/subscription.ts',
      'src/collection/ordered-snapshots.ts',
      'src/indexes/btree-index.ts',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: {
      arbitrary: fc.tuple(
        fc.array(orderedCommand, { minLength: 0, maxLength: 6 }),
        fc.constantFrom('asc' as const, 'desc' as const),
        fc.integer({ min: 1, max: 9 }),
        fc.boolean(),
        fc.boolean(),
      ),
      runs: 40,
      fixedSeeds: [20261026],
      states: keyedFailureStates,
      constructed: [
        {
          name: 'both keyed failure origins',
          enters: keyedFailureStates,
          build: (generated) => generated,
        },
      ],
    },
    resolve: ([
      suffix,
      direction,
      rank,
      markThird,
      markFourth,
    ]): ReplayPlan => ({
      entries: [true, false].map((fresh): ReplayEntry => {
        const history: Array<OrderedCommand> = [
          {
            type: `move`,
            id: direction === `asc` ? 1 : 5,
            rank: direction === `asc` ? -rank : 100 + rank,
          },
          { type: `mark`, id: 3, on: markThird },
          { type: `mark`, id: 4, on: markFourth },
          { type: `hold` },
          { type: `truncateMarkers` },
          ...(fresh ? [] : [{ type: `settle` as const, ok: true }]),
          { type: `settle`, ok: false },
          ...(fresh ? [] : suffix),
        ]

        return {
          history,
          scenario: {
            ...ordinaryOrderedScenario,
            direction,
            limit: 1,
            joined: `none`,
            markerMode: `on-demand`,
            includes: true,
          },
          fresh,
        }
      }),
      states: [],
      keyed: true,
    }),
    model: recordedAssertionJudgment,
    driver: driveReplayPlan,
    check: forwardAssertionJudgment,
  })
}

async function runNewSiblingMatrix(
  observe: Parameters<typeof recordAssertionJudgment>[2],
): Promise<void> {
  const states = [
    `newSiblingReplayFailures`,
    `newSiblingReplayRetirements`,
    `newSiblingReplayRecoveries`,
  ] as const
  const counts = new Map<keyof OrderedReach, number>(
    states.map((state) => [state, 0]),
  )
  const record = (state: keyof OrderedReach) => {
    counts.set(state, (counts.get(state) ?? 0) + 1)
    observe('reach', state)
  }
  for (const direction of [`desc`, `asc`] as const) {
    for (const limit of [2, 1, 3] as const) {
      for (const settles of [2, 1]) {
        for (const change of [`mark`, `none`, `move`, `replay`] as const) {
          const observed = await checkOrderedReplay(
            [
              { type: `hold` },
              { type: `truncateMarkers` },
              ...Array.from({ length: settles }, () => ({
                type: `settle` as const,
                ok: true,
                keepHolding: true,
                newest: false,
              })),
              { type: `settle`, ok: false, newest: true, keepHolding: true },
              ...(change === `none`
                ? []
                : change === `replay`
                  ? [{ type: `truncateMarkers` as const }]
                  : change === `mark`
                    ? [{ type: `mark` as const, id: 1, on: false }]
                    : [
                        {
                          type: `move` as const,
                          id: 1,
                          rank: direction === `desc` ? 60 : 1,
                        },
                      ]),
            ],
            {
              ...ordinaryOrderedScenario,
              direction,
              offset: 1,
              limit,
              joined: `none`,
              includes: true,
              markerMode: `on-demand`,
            },
          )
          for (const state of states) {
            if (observed[state] > 0) record(state)
          }
        }
      }
    }
  }
  console.info(`replay.new-sibling-demand`, Object.fromEntries(counts))
  for (const [state, count] of counts)
    oracleAssertion(`matrix reach: ${state}`, () =>
      expect(count, state).toBeGreaterThanOrEqual(1),
    )
}

async function runSiblingSettlementMatrix(
  observe: Parameters<typeof recordAssertionJudgment>[2],
): Promise<void> {
  const states = [`lateSiblingSettlements`, `retryWhileSiblingLoads`] as const
  const counts = new Map<keyof OrderedReach, number>(
    states.map((state) => [state, 0]),
  )
  const failures: Array<unknown> = []
  const record = (state: keyof OrderedReach) => {
    counts.set(state, (counts.get(state) ?? 0) + 1)
    observe('reach', state)
  }
  for (const direction of [`asc`, `desc`] as const) {
    for (const limit of [1, 2, 3] as const) {
      for (const includeFirst of [false, true]) {
        for (const ok of [false, true]) {
          for (const waitingMove of [false, true]) {
            try {
              const receipt = await checkOrderedReplay(
                [
                  { type: `hold` },
                  { type: `truncateMarkers` },
                  { type: `move`, id: 6, rank: direction === `asc` ? 60 : 1 },
                  {
                    type: `settle`,
                    ok: true,
                    keepHolding: true,
                    target: `other`,
                  },
                  ...(waitingMove
                    ? [{ type: `window` as const, offset: 0 as const, limit }]
                    : []),
                  ...(includeFirst
                    ? [
                        {
                          type: `settle` as const,
                          ok,
                          keepHolding: true,
                          target: `new-sibling` as const,
                        },
                      ]
                    : []),
                  // Twelve settlements exceed the other receipts in this
                  // six-row domain; selected new demand stays held throughout.
                  ...Array.from({ length: 12 }, () => ({
                    type: `settle` as const,
                    ok: true,
                    keepHolding: true,
                    target: `other` as const,
                  })),
                  ...(!includeFirst
                    ? [
                        {
                          type: `settle` as const,
                          ok,
                          keepHolding: true,
                          target: `new-sibling` as const,
                        },
                      ]
                    : []),
                ],
                {
                  ...ordinaryOrderedScenario,
                  direction,
                  offset: 1,
                  limit,
                  joined: `none`,
                  includes: true,
                  markerMode: `on-demand`,
                },
              )
              for (const state of states) if (receipt[state] > 0) record(state)
            } catch (error) {
              failures.push(error)
            }
          }
        }
      }
    }
  }
  console.info(`replay.sibling-settlement-order`, Object.fromEntries(counts))
  if (failures.length)
    throw new AggregateError(
      failures,
      `${failures.length} settlement histories violated shared publication`,
      { cause: failures[0] },
    )
  for (const [state, count] of counts)
    oracleAssertion(`matrix reach: ${state}`, () =>
      expect(count, state).toBeGreaterThanOrEqual(1),
    )
}

async function runErrorOrderMatrix(
  observe: Parameters<typeof recordAssertionJudgment>[2],
): Promise<void> {
  const counts = new Map<keyof OrderedReach, number>(
    (
      [
        `ownReplayFailureComparisons`,
        `siblingReplayFailureComparisons`,
      ] as const
    ).map((state) => [state, 0]),
  )
  const record = (state: keyof OrderedReach) => {
    counts.set(state, (counts.get(state) ?? 0) + 1)
    observe('reach', state)
  }
  for (const direction of [`asc`, `desc`] as const) {
    for (const joined of [false, `some`, `none`, `inner`] as const) {
      for (const limit of [1, 2, 3] as const) {
        for (const offset of [0, 1] as const) {
          for (const markers of [false, true]) {
            for (const newest of [false, true]) {
              const observed = await checkOrderedReplay(
                [
                  { type: `hold` },
                  markers
                    ? { type: `truncateMarkers` }
                    : { type: `truncate`, armAfterStart: false },
                  { type: `window`, offset, limit },
                  { type: `settle`, ok: false, newest },
                  {
                    type: `settle`,
                    ok: false,
                    newest: !newest,
                    keepHolding: false,
                  },
                ],
                {
                  ...ordinaryOrderedScenario,
                  direction,
                  joined,
                  limit,
                  markerMode: `on-demand`,
                  includes: true,
                },
              )
              for (const state of [
                `ownReplayFailureComparisons`,
                `siblingReplayFailureComparisons`,
              ] as const) {
                if (observed[state] > 0) record(state)
              }
            }
          }
        }
      }
    }
  }
  console.info(`replay.subscription-error-order`, Object.fromEntries(counts))
  for (const [state, count] of counts)
    oracleAssertion(`matrix reach: ${state}`, () =>
      expect(count, state).toBeGreaterThanOrEqual(5),
    )
}

async function runSuccessScopeMatrix(
  observe: Parameters<typeof recordAssertionJudgment>[2],
): Promise<void> {
  const counts = new Map<keyof OrderedReach, number>(
    ([`siblingSuccessfulCoverage`, `siblingRequestErrorChecks`] as const).map(
      (state) => [state, 0],
    ),
  )
  const record = (state: keyof OrderedReach) => {
    counts.set(state, (counts.get(state) ?? 0) + 1)
    observe('reach', state)
  }
  for (const direction of [`asc`, `desc`] as const) {
    for (const joined of [false, `some`, `none`, `inner`] as const) {
      for (const limit of [1, 2, 3] as const) {
        for (const markers of [false, true]) {
          for (const newest of [false, true]) {
            const observed = await checkOrderedReplay(
              [
                { type: `hold` },
                markers
                  ? { type: `truncateMarkers` }
                  : { type: `truncate`, armAfterStart: false },
                { type: `window`, offset: 0, limit },
                { type: `settle`, ok: false, newest, keepHolding: true },
                {
                  type: `settle`,
                  ok: true,
                  newest: !newest,
                  keepHolding: false,
                },
              ],
              {
                ...ordinaryOrderedScenario,
                direction,
                joined,
                limit,
                markerMode: `on-demand`,
                includes: true,
              },
            )
            for (const state of [
              `siblingSuccessfulCoverage`,
              `siblingRequestErrorChecks`,
            ] as const) {
              if (observed[state] > 0) record(state)
            }
          }
        }
      }
    }
  }
  console.info(`replay.subscription-success-scope`, Object.fromEntries(counts))
  for (const [state, count] of counts)
    oracleAssertion(`matrix reach: ${state}`, () =>
      expect(count, state).toBeGreaterThanOrEqual(1),
    )
}

/**
 * The replay verdict and the resumed window are distinct waits. The old
 * campaigns drained both before their settled-window comparison. This
 * additive grammar releases only the replay's current receipts, services root
 * work while holding new child demand, and observes the public move there.
 * It uses checkOrderedReplay's same source truth, full-sort window/include
 * judgment, retention account and injected-error judgment throughout. At the
 * held-child cut it judges the pending operation and settled getWindow only:
 * ARCHITECTURE.md permits canonical empty/partial include values once replay
 * ends. It records that public materialization without requiring the previous
 * rows. At fulfillment it compares the complete window and include values.
 * Intermediate progressive materialization belongs to the includes contracts.
 */
type ReplayContinuationHistory = {
  kind: `child` | `replacement` | `failed`
  indexed: boolean
  direction: `asc` | `desc`
  offset: 0 | 1
  limit: 2 | 3
  replacements: number
}
const replayContinuationArbitrary: fc.Arbitrary<ReplayContinuationHistory> =
  fc.record(
    {
      kind: fc.constantFrom(`child`, `replacement`, `failed`),
      indexed: fc.boolean(),
      direction: fc.constantFrom(`asc`, `desc`),
      offset: fc.constantFrom(0 as const, 1 as const),
      limit: fc.constantFrom(2 as const, 3 as const),
      replacements: fc.integer({ min: 1, max: 3 }),
    },
    { noNullPrototype: true },
  )
function continuationCuts(
  kind: ReplayContinuationHistory[`kind`],
): Array<ReplayContinuationCut> {
  return kind === `failed`
    ? [`failed replay established`, `fresh move after failed replay`]
    : [
        ...(kind === `replacement` ? [`replacement replay held` as const] : []),
        `resumed child held`,
        `resumed window settled`,
      ]
}
function continuationState(
  history: Pick<ReplayContinuationHistory, `kind` | `indexed`>,
  cut: ReplayContinuationCut,
): string {
  return `${history.indexed ? `indexed` : `unindexed`} ${history.kind}: ${cut}`
}
function continuationHistory(
  history: ReplayContinuationHistory,
): Array<OrderedCommand> {
  const requested = {
    type: `window` as const,
    offset: history.offset,
    limit: history.limit,
  }
  if (history.kind === `failed`)
    return [
      { type: `hold` },
      { type: `truncateMarkers` },
      { type: `settle-current-wave`, ok: false },
      { type: `continuation-cut`, cut: `failed replay established` },
      requested,
      { type: `continuation-cut`, cut: `fresh move after failed replay` },
    ]
  return [
    { type: `hold` },
    { type: `truncateMarkers` },
    requested,
    ...(history.kind === `replacement`
      ? [
          ...Array.from(
            { length: history.replacements },
            (): OrderedCommand => ({ type: `truncateMarkers` }),
          ),
          { type: `truncate` as const, armAfterStart: false },
          {
            type: `settle-current-wave` as const,
            ok: true,
            source: `markers` as const,
          },
          {
            type: `continuation-cut` as const,
            cut: `replacement replay held` as const,
          },
        ]
      : [{ type: `settle-current-wave` as const, ok: true }]),
    { type: `settle-root-work` },
    { type: `continuation-cut`, cut: `resumed child held` },
    { type: `settle-all-held` },
    { type: `continuation-cut`, cut: `resumed window settled` },
  ]
}
const replayContinuationProperty = `replay.ordered-window-continuation`
const replayContinuationConstructions = ([false, true] as const).flatMap(
  (indexed) =>
    ([`child`, `replacement`, `failed`] as const).map((kind) => ({
      name: `${indexed ? `indexed` : `unindexed`} ${kind}`,
      enters: continuationCuts(kind).map((cut) =>
        continuationState({ kind, indexed }, cut),
      ),
      build: (
        history: ReplayContinuationHistory,
      ): ReplayContinuationHistory => ({ ...history, kind, indexed }),
    })),
)
async function driveReplayContinuation(
  plan: { history: ReplayContinuationHistory },
  observe: (checkpoint: string, value: unknown) => void,
  fault?: ReplayContinuationFault,
): Promise<void> {
  await recordAssertionJudgment(
    replayContinuationProperty,
    plan,
    observe,
    async () => {
      await checkOrderedReplay(
        continuationHistory(plan.history),
        {
          ...ordinaryOrderedScenario,
          direction: plan.history.direction,
          offset: plan.history.offset,
          limit: 1,
          includes: true,
          markerMode: `on-demand`,
        },
        () => {},
        undefined,
        {
          indexed: plan.history.indexed,
          reached: (cut) =>
            observe(`reach`, continuationState(plan.history, cut)),
          observe,
          fault,
        },
      )
    },
  )
}
const registerReplayContinuation = () => {
  oracleProperty({
    id: replayContinuationProperty,
    law: {
      ...orderedReplayLaw,
      statement: `A window deferred behind replay still waits for its resumed child acquisition, follows replacement replay, and a fresh move rejects an already-failed replay without changing the public window.`,
      authority: `ARCHITECTURE.md: Atomic window publication; Replay participants and failure; Mutation boundaries and initial readiness (pending demand permits canonical empty/partial include values). setWindow API: its Promise waits for triggered subset loading. Existing full-sort, include and injected-fault judgments in checkOrderedReplay.`,
      limits: `One controlled real Collection/include path, indexed or unindexed ordered root, on-demand marker child, distinct numeric source ranks, widths1 then2/3, offsets0/1, both directions, one to three marker truncates followed by an overlapping root replay, or a failed marker replay. The held-child cut checks operation settlement and settled options, records progressive public materialization, and leaves its intermediate values to the includes contracts; full window/include values are judged at fulfillment. No provider server, framework timing, reload/cleanup product or generic fallback-error identity claim.`,
    },
    owns: [
      'src/query/live/collection-config-builder.ts',
      'src/query/live/collection-subscriber.ts',
      'src/query/live/ordered-source-loader.ts',
      'src/collection/subscription.ts',
      'src/collection/ordered-snapshots.ts',
    ],
    histories: {
      arbitrary: replayContinuationArbitrary,
      runs: 30,
      fixedSeeds: [20261130],
      states: replayContinuationConstructions.flatMap(({ enters }) => enters),
      constructed: replayContinuationConstructions,
      bases: 5,
      fixed: [
        {
          name: `replacement replay releases into an unindexed held child`,
          history: {
            kind: `replacement`,
            indexed: false,
            direction: `asc`,
            offset: 0,
            limit: 3,
            replacements: 2,
          },
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: driveReplayContinuation,
    check: (plan, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const missing = continuationCuts(plan.history.kind).find(
        (cut) =>
          !observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` &&
              value === continuationState(plan.history, cut),
          ),
      )
      return missing
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `actual replay continuation`,
            difference: `Missing ${continuationState(plan.history, missing)}`,
          }
        : verdict
    },
    calibrations: [
      ...replayContinuationConstructions.flatMap(({ name, enters }) =>
        enters.map((state) => ({
          name: `rejects missing ${state}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              ({ checkpoint, value }) =>
                checkpoint !== `reach` || value !== state,
            ),
        })),
      ),
      ...(
        [
          { fault: `early fulfillment`, kind: `child` },
          { fault: `wrong fulfilled rows`, kind: `child` },
          { fault: `unknown replay error`, kind: `failed` },
          { fault: `invalid public result`, kind: `failed` },
          { fault: `synchronous public throw`, kind: `failed` },
        ] as const
      ).map(({ fault, kind }) => ({
        name: `rejects ${fault} through the shared public move judgment`,
        history: { constructed: `indexed ${kind}` },
        law: replayContinuationProperty,
        driver: (
          plan: { history: ReplayContinuationHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) => driveReplayContinuation(plan, observe, fault),
      })),
    ],
    timeout: 120_000,
  })
}

/**
 * R01: release errors have no replay-start exception. These receiving histories
 * keep the old source/order model and command grammar. They force a real
 * unload callback while its subscription's replay completion is pending,
 * retain a window operation through that hold, and change the provider truth
 * so retaining the old publication would be observably wrong after success.
 */
type ReleasePublicationHistory = {
  direction: `asc` | `desc`
  offset: 0 | 1
  initialLimit: 1 | 2
  requestedLimit: 2 | 3
  shift: number
}
const releasePublicationArbitrary: fc.Arbitrary<ReleasePublicationHistory> =
  fc.record(
    {
      direction: fc.constantFrom(`asc`, `desc`),
      offset: fc.constantFrom(0 as const, 1 as const),
      initialLimit: fc.constantFrom(1 as const, 2 as const),
      requestedLimit: fc.constantFrom(2 as const, 3 as const),
      shift: fc.integer({ min: 1, max: 9 }),
    },
    { noNullPrototype: true },
  )
const releasePublicationStates = [
  `actual early release`,
  `move held after release`,
  `move fulfilled after release`,
] as const
const releasePublicationName = `early release during held root replay`
const releasePublicationProperty = `replay.release-error-publication`
async function driveReleasePublication(
  plan: { history: ReleasePublicationHistory },
  observe: (checkpoint: string, value: unknown) => void,
  fault?: ReleaseFaultProbe[`fault`],
): Promise<void> {
  const { history } = plan
  await recordAssertionJudgment(releasePublicationProperty, plan, observe, () =>
    checkOrderedReplay(
      [
        { type: `hold` },
        { type: `unloadThrows` },
        { type: `truncate`, armAfterStart: false },
        {
          type: `move`,
          id: history.direction === `asc` ? 1 : 5,
          rank:
            history.direction === `asc` ? 60 + history.shift : -history.shift,
        },
        {
          type: `window`,
          offset: history.offset === 0 ? 1 : 0,
          limit: history.requestedLimit,
        },
        { type: `release-cut`, cut: `held` },
        { type: `settle-all-held` },
        { type: `release-cut`, cut: `settled` },
      ],
      {
        ...ordinaryOrderedScenario,
        direction: history.direction,
        offset: history.offset,
        limit: history.initialLimit,
      },
      () => {},
      undefined,
      { indexed: true, reached: () => {} },
      {
        reached: (state) => observe(`reach`, state),
        compared: () =>
          observe(`R01 shared quiet comparison`, { compared: true }),
        fault,
      },
    ).then(() => undefined),
  )
}
const registerReleasePublication = () => {
  oracleProperty({
    id: releasePublicationProperty,
    law: {
      statement: `An unload error during replay is reported as cleanup failure and cannot reject a window move, excuse the full-sort result, or disable coherent publication.`,
      authority: `ARCHITECTURE.md: subscription cleanup (unload errors fail no replay/window) and ordered lease release (no publication or loader-state change); existing checkOrderedReplay result/retention/error judgments.`,
      limits: `One actual indexed numeric root, no peer, include or injected load fault; release while replay completion is pending, a held deferred window, and a changed source rank. Existing other-origin error rules remain separate. No external provider or framework timing claim.`,
    },
    owns: [
      'src/collection/subscription.ts',
      'src/collection/ordered-snapshots.ts',
      'src/query/live/collection-config-builder.ts',
      'src/query/live/ordered-source-loader.ts',
    ],
    histories: {
      arbitrary: releasePublicationArbitrary,
      runs: 20,
      fixedSeeds: [20261130],
      states: releasePublicationStates,
      constructed: [
        {
          name: releasePublicationName,
          enters: releasePublicationStates,
          build: (history: ReleasePublicationHistory) => ({ ...history }),
        },
      ],
      bases: 5,
      fixed: [
        {
          name: `a startup release error cannot strand a changed window`,
          history: {
            direction: `asc`,
            offset: 0,
            initialLimit: 1,
            requestedLimit: 3,
            shift: 1,
          },
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: driveReleasePublication,
    check: (_plan, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const missing = releasePublicationStates.find(
        (state) =>
          !observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` && value === state,
          ),
      )
      return missing
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `actual early release publication`,
            difference: `Missing ${missing}`,
          }
        : verdict
    },
    calibrations: [
      ...releasePublicationStates.map((state) => ({
        name: `rejects missing ${state}`,
        history: { constructed: releasePublicationName },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            ({ checkpoint, value }) =>
              checkpoint !== `reach` || value !== state,
          ),
      })),
      ...([`wrong quiet window`, `release error rejects move`] as const).map(
        (fault) => ({
          name: `rejects ${fault} at the actual early release state`,
          history: { constructed: releasePublicationName },
          law: releasePublicationProperty,
          driver: (
            plan: { history: ReleasePublicationHistory },
            observe: (checkpoint: string, value: unknown) => void,
          ) => driveReleasePublication(plan, observe, fault),
        }),
      ),
    ],
    timeout: 120_000,
  })
}

/**
 * A successful current replay can supply one new earlier row while another
 * remains unsent. A later live row can then make local rows look full. The
 * shared full-sort judgment must still see the complete chosen public window.
 *
 * These histories schedule a native truncate in the original result's first
 * fulfillment observer, or after that observer returned. They record only
 * external request/result/application events. No observation claims that the
 * loader entered complete, accepted a stamp, or stored a particular boundary.
 * Distinct numeric ranks, an indexed root, offset0, and widths1 to2/3 bound
 * this receiver. A native path that cannot provide the scheduled result is a
 * construction gap, not evidence of a wrong public window.
 *
 * The current-coverage route additionally retains a direct native refetch of
 * the complete needed prefix before invoking the move. Its selected keyed
 * rows, original receipt/result identities and active lease supply G1's
 * external coverage premise. This does not claim query-loader adoption.
 */
const resetBoundaryProperty = `replay.truncate-boundary-provenance`
const resetBoundaryArbitrary: fc.Arbitrary<ResetBoundaryHistory> = fc.record({
  route: fc.constantFrom(`queued result`, `current coverage`),
  direction: fc.constantFrom(`asc`, `desc`),
  width: fc.constantFrom(2 as const, 3 as const),
  translation: fc.integer({ min: -30, max: 30 }),
  spacing: fc.integer({ min: 1, max: 7 }),
})
const resetBoundaryCuts = [
  `original result before reset`,
  `replacement held with live row`,
  `current earlier row applied`,
  `public window compared`,
] as const
const currentPrefixCut = `current prefix fulfilled before move`
type ResetBoundaryCut =
  (typeof resetBoundaryCuts)[number] | typeof currentPrefixCut
const requiredResetBoundaryCuts = (
  route: ResetBoundaryHistory[`route`],
): ReadonlyArray<ResetBoundaryCut> =>
  route === `current coverage`
    ? [...resetBoundaryCuts, currentPrefixCut]
    : resetBoundaryCuts
const resetBoundaryState = (
  history: ResetBoundaryHistory,
  cut: ResetBoundaryCut,
) => `${history.route}/${history.direction}/${cut}`
const resetBoundaryConstructions = (
  [`queued result`, `current coverage`] as const
).flatMap((route) =>
  ([`asc`, `desc`] as const).map((direction) => ({
    name: `${route} ${direction}`,
    enters: requiredResetBoundaryCuts(route).map((cut) =>
      resetBoundaryState(
        {
          route,
          direction,
          width: 2,
          translation: 0,
          spacing: 1,
        },
        cut,
      ),
    ),
    build: (history: ResetBoundaryHistory): ResetBoundaryHistory => ({
      ...history,
      route,
      direction,
    }),
  })),
)

// G1 is a receiving premise over one original direct acquisition. Its expected
// keyed prefix comes from the existing independent full-sort account, before
// the read. Neither local row count nor a private loader boundary is evidence.
function currentPrefixBeforeMove(
  events: ReadonlyArray<ResetBoundaryEvent>,
  move: ResetBoundaryEvent,
): boolean {
  const nominated = events.find(
    (event) =>
      event.kind === `current prefix nominated` &&
      event.request === move.request &&
      event.truncate === move.truncate,
  )
  if (
    !nominated ||
    move.request === undefined ||
    move.aborted ||
    (move.acquisitionCount ?? 0) < 1 ||
    !nominated.expectedRows ||
    nominated.expectedRows.length !== nominated.requested?.limit ||
    JSON.stringify(move.requested) !== JSON.stringify(nominated.requested)
  )
    return false
  const sameRequest = (event: ResetBoundaryEvent) =>
    event.request === move.request && event.truncate === move.truncate
  const issued = events.find(
    (event) => sameRequest(event) && event.kind === `request issued`,
  )
  const selected = events.find(
    (event) => sameRequest(event) && event.kind === `rows selected`,
  )
  const receipt = events.find(
    (event) => sameRequest(event) && event.kind === `receipt provided`,
  )
  const applied = events.find(
    (event) => sameRequest(event) && event.kind === `rows applied`,
  )
  const adapter = events.find(
    (event) => sameRequest(event) && event.kind === `adapter result provided`,
  )
  const adapterFulfilled = events.find(
    (event) => sameRequest(event) && event.kind === `adapter fulfilled`,
  )
  const provided = events.find(
    (event) => sameRequest(event) && event.kind === `result provided`,
  )
  const fulfilled =
    provided?.resultChannel === `true`
      ? provided
      : events.find(
          (event) => sameRequest(event) && event.kind === `result fulfilled`,
        )
  const truncate = events.find(
    (event) =>
      event.kind === `truncate applied` && event.truncate === move.truncate,
  )
  if (
    !issued ||
    !selected ||
    !receipt ||
    !applied ||
    !adapter ||
    !adapterFulfilled ||
    !provided ||
    !fulfilled ||
    !truncate
  )
    return false
  const sameRows = (rows: Array<OrderedRow> | undefined) =>
    JSON.stringify(rows) === JSON.stringify(nominated.expectedRows)
  const originalIdentity =
    nominated.resultChannel === `true`
      ? nominated.result === undefined &&
        adapter.result === undefined &&
        provided.result === undefined
      : nominated.result !== undefined &&
        adapter.result === nominated.result &&
        provided.result === nominated.result &&
        fulfilled.result === nominated.result &&
        adapterFulfilled.result === nominated.result
  return (
    issued.acquisition !== undefined &&
    issued.acquisition === nominated.acquisition &&
    provided.acquisition === nominated.acquisition &&
    adapter.acquisition === nominated.acquisition &&
    issued.subscription !== undefined &&
    issued.subscription === nominated.subscription &&
    provided.subscription === nominated.subscription &&
    !issued.aborted &&
    !provided.aborted &&
    !fulfilled.aborted &&
    !adapterFulfilled.aborted &&
    JSON.stringify(issued.options) === JSON.stringify(nominated.options) &&
    sameRows(selected.rows) &&
    sameRows(receipt.rows) &&
    sameRows(applied.rows) &&
    adapter.resultChannel === nominated.resultChannel &&
    provided.resultChannel === nominated.resultChannel &&
    originalIdentity &&
    receipt.resultChannel === applied.resultChannel &&
    (receipt.resultChannel === `true`
      ? receipt.receipt === undefined && applied.receipt === undefined
      : receipt.resultChannel === `promise` &&
        receipt.receipt !== undefined &&
        receipt.receipt === applied.receipt) &&
    truncate.sequence < issued.sequence &&
    issued.sequence < selected.sequence &&
    selected.sequence < receipt.sequence &&
    receipt.sequence < applied.sequence &&
    adapter.sequence < adapterFulfilled.sequence &&
    provided.sequence < nominated.sequence &&
    nominated.sequence < move.sequence &&
    applied.sequence < adapterFulfilled.sequence &&
    adapterFulfilled.sequence < move.sequence &&
    fulfilled.sequence < move.sequence &&
    events.every(
      (event) =>
        !sameRequest(event) ||
        event.kind !== `acquisition released` ||
        event.sequence > move.sequence,
    )
  )
}

// This reach projection checks observed driver events, not loader states.
// An applied row comes only from the native receipt, and fulfillment comes
// from the original adapter Promise. A configured schedule alone counts none.
function enteredResetBoundaryStates(
  history: ResetBoundaryHistory,
  events: ReadonlyArray<ResetBoundaryEvent>,
): Set<string> {
  const entered = new Set<string>()
  const enter = (cut: ResetBoundaryCut) =>
    entered.add(resetBoundaryState(history, cut))
  const original = events.find(
    (event) =>
      event.kind === `result provided` &&
      event.truncate === 0 &&
      event.resultChannel === `promise`,
  )
  const fulfilled =
    original &&
    events.find(
      (event) =>
        event.kind === `result fulfilled` &&
        event.request === original.request &&
        !event.aborted,
    )
  const reset = events.find((event) => event.kind === `truncate started`)
  const originalApplied =
    original &&
    events.some(
      (event) =>
        event.kind === `rows applied` &&
        event.truncate === 0 &&
        event.request === original.request &&
        fulfilled !== undefined &&
        event.sequence < fulfilled.sequence,
    )
  if (
    originalApplied &&
    fulfilled &&
    reset &&
    fulfilled.sequence < reset.sequence &&
    reset.inResultObserver === (history.route === `queued result`)
  )
    enter(`original result before reset`)
  const changed = events.find((event) => {
    if (event.kind !== `truth replaced`) return false
    const later = event.rows?.find(({ id }) => id === 1)
    const earlier = event.rows?.filter(({ id }) => id === 2 || id === 3) ?? []
    const sign = history.direction === `asc` ? 1 : -1
    return (
      later !== undefined &&
      earlier.length === 2 &&
      earlier[0]!.rank !== earlier[1]!.rank &&
      earlier.every((row) => sign * (row.rank - later.rank) < 0)
    )
  })
  const replacementApplied = events.find(
    (event) =>
      event.kind === `truncate applied` &&
      event.truncate === 1 &&
      reset !== undefined &&
      event.sequence > reset.sequence,
  )
  const live = events.find(
    (event) =>
      event.kind === `live row applied` &&
      changed !== undefined &&
      replacementApplied !== undefined &&
      changed.sequence < replacementApplied.sequence &&
      replacementApplied.sequence < event.sequence &&
      event.truncate === 1 &&
      event.rows?.some(({ id }) => id === 1) &&
      event.held?.some((request) =>
        events.some(
          (held) =>
            held.kind === `request held` &&
            held.truncate === 1 &&
            held.request === request &&
            held.sequence < event.sequence,
        ),
      ),
  )
  if (live) enter(`replacement held with live row`)
  const captured = events.find(
    (event) => event.kind === `public window captured`,
  )
  const applied = events.find(
    (event) =>
      event.kind === `rows applied` &&
      event.truncate === 1 &&
      event.rows?.some(({ id }) => id === 3) &&
      captured !== undefined &&
      event.sequence < captured.sequence &&
      events.some(
        (issued) =>
          issued.kind === `request issued` &&
          issued.request === event.request &&
          issued.truncate === 1 &&
          !issued.aborted &&
          issued.sequence < event.sequence,
      ) &&
      events.some(
        (result) =>
          result.kind === `adapter fulfilled` &&
          result.request === event.request &&
          !result.aborted &&
          result.sequence > event.sequence &&
          result.sequence < captured.sequence,
      ),
  )
  if (applied) enter(`current earlier row applied`)
  if (
    captured &&
    events.some(
      (event) =>
        event.kind === `public window compared` &&
        event.sequence > captured.sequence,
    )
  )
    enter(`public window compared`)
  if (history.route === `current coverage`) {
    const move = events.find((event) => event.kind === `window move invoked`)
    const compared = events.find(
      (event) => event.kind === `public window compared`,
    )
    if (
      move &&
      captured &&
      compared &&
      currentPrefixBeforeMove(events, move) &&
      move.sequence < captured.sequence &&
      captured.sequence < compared.sequence &&
      events.every(
        (event) =>
          event.request !== move.request ||
          event.kind !== `acquisition released` ||
          event.sequence > compared.sequence,
      )
    )
      enter(currentPrefixCut)
  }
  return entered
}

async function driveResetBoundary(
  plan: { history: ResetBoundaryHistory },
  observe: (checkpoint: string, value: unknown) => void,
  fault?: ResetBoundaryProbe[`fault`],
): Promise<void> {
  const events: Array<ResetBoundaryEvent> = []
  await recordAssertionJudgment(
    resetBoundaryProperty,
    plan,
    observe,
    async () => {
      await checkOrderedReplay(
        [],
        {
          ...ordinaryOrderedScenario,
          direction: plan.history.direction,
          offset: 0,
          limit: 1,
          historyDuringPreload: true,
        },
        () => {},
        undefined,
        undefined,
        undefined,
        undefined,
        {
          history: plan.history,
          fault,
          observe: (event) => {
            events.push(event)
            observe(`truncate boundary chronology`, event)
          },
        },
      )
      for (const state of enteredResetBoundaryStates(plan.history, events))
        observe(`reach`, state)
    },
  )
}

const registerResetBoundary = () => {
  oracleProperty({
    id: resetBoundaryProperty,
    law: {
      ...orderedReplayLaw,
      statement: `The public window after a source truncate and an older ordered result equals the current provider's full-sort window, including earlier rows that replay did not acquire.`,
      authority: `ARCHITECTURE.md: Loading handoffs; Source cancellation and applied settlement; Ordered requests, continuation, and recovery; Atomic window publication; Replay participants and failure; laws6,7,9,10. Existing checkOrderedReplay full-sort window judgment.`,
      limits: `Controlled native core Collection/live-query receiver; distinct finite numeric ranks, indexed root, offset0, initial width1 and requested width2/3, both directions. Records only original result observers, actual adapter requests, complete selected rows and native applied receipts. No private loader completion/stamp observation, cursor-shape law, real server, framework, tie, join/include or unindexed claim. An unavailable native scheduling premise remains a declared construction gap.`,
    },
    owns: [
      'src/query/live/ordered-source-loader.ts',
      'src/query/live/collection-config-builder.ts',
      'src/query/live/collection-subscriber.ts',
      'src/collection/subscription.ts',
      'src/collection/ordered-snapshots.ts',
    ],
    histories: {
      arbitrary: resetBoundaryArbitrary,
      runs: 30,
      fixedSeeds: [20261203],
      states: resetBoundaryConstructions.flatMap(({ enters }) => enters),
      constructed: resetBoundaryConstructions,
      // Four route/direction constructions each enter all their states over
      // five generated bases, enforcing five entries per state per campaign.
      bases: 5,
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: driveResetBoundary,
    check: (plan, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const events = observations.flatMap(({ checkpoint, value }) =>
        checkpoint === `truncate boundary chronology`
          ? [value as ResetBoundaryEvent]
          : [],
      )
      const entered = enteredResetBoundaryStates(plan.history, events)
      const missing = requiredResetBoundaryCuts(plan.history.route).find(
        (cut) => !entered.has(resetBoundaryState(plan.history, cut)),
      )
      return missing
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `actual truncate boundary chronology`,
            difference: `Missing ${resetBoundaryState(plan.history, missing)}`,
          }
        : verdict
    },
    calibrations: [
      ...resetBoundaryConstructions.flatMap(({ name }) =>
        resetBoundaryCuts.map((cut) => ({
          name: `rejects missing ${name} ${cut}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(({ checkpoint, value }) => {
              if (checkpoint !== `truncate boundary chronology`) return true
              const event = value as ResetBoundaryEvent
              return cut === `original result before reset`
                ? event.kind !== `result fulfilled`
                : cut === `replacement held with live row`
                  ? event.kind !== `live row applied`
                  : cut === `current earlier row applied`
                    ? event.kind !== `rows applied` || event.truncate !== 1
                    : event.kind !== `public window compared`
            }),
        })),
      ),
      ...resetBoundaryConstructions.flatMap(({ name }) =>
        ([`missing earlier row`, `wrong current rank`] as const).map(
          (fault) => ({
            name: `rejects ${fault} with ${name} chronology through the shared window judgment`,
            history: { constructed: name },
            law: resetBoundaryProperty,
            driver: (
              plan: { history: ResetBoundaryHistory },
              observe: (checkpoint: string, value: unknown) => void,
            ) => driveResetBoundary(plan, observe, fault),
          }),
        ),
      ),
      // Each control leaves the recorded independent public verdict and actual
      // rows untouched; only one G1 receiving premise is removed from its trace.
      ...([`asc`, `desc`] as const).flatMap((direction) =>
        (
          [
            `request issue`,
            `complete selection`,
            `native receipt`,
            `original result fulfillment`,
            `active lease`,
            `before move order`,
          ] as const
        ).map((premise) => ({
          name: `rejects missing current coverage ${direction} ${premise}`,
          history: { constructed: `current coverage ${direction}` },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) => {
            const nominated = observations.find(
              ({ checkpoint, value }) =>
                checkpoint === `truncate boundary chronology` &&
                (value as ResetBoundaryEvent).kind ===
                  `current prefix nominated`,
            )?.value as ResetBoundaryEvent | undefined
            return observations.flatMap((observation) => {
              if (observation.checkpoint !== `truncate boundary chronology`)
                return [observation]
              const event = observation.value as ResetBoundaryEvent
              if (!nominated || event.request !== nominated.request)
                return [observation]
              // Keep the old issue event for its old reach law; remove G1's exact
              // acquisition association rather than also erasing the older cut.
              if (
                premise === `request issue` &&
                event.kind === `request issued`
              )
                return [
                  {
                    ...observation,
                    value: { ...event, acquisition: undefined },
                  },
                ]
              if (
                (premise === `complete selection` &&
                  event.kind === `rows selected`) ||
                (premise === `native receipt` &&
                  event.kind === `receipt provided`) ||
                (premise === `original result fulfillment` &&
                  event.kind === `result fulfilled`)
              )
                return []
              if (
                event.kind === `window move invoked` &&
                (premise === `active lease` || premise === `before move order`)
              )
                return [
                  {
                    ...observation,
                    value: {
                      ...event,
                      ...(premise === `active lease`
                        ? { acquisitionCount: 0 }
                        : { sequence: nominated.sequence }),
                    },
                  },
                ]
              return [observation]
            })
          },
        })),
      ),
    ],
    timeout: 120_000,
  })
}

export function registerLoadSubsetReplayRefinementOracles(): void {
  registerOrderedWindowReplay()
  registerReplayDemand()
  registerOrderedFailure()
  registerReplayContinuation()
  registerReleasePublication()
  registerResetBoundary()
}

/** A source-only optional receiving path for the existing resumed-window law.
 * Five existing commands reconstruct one current deferred request. This driver
 * records native completion premises before the shared public comparison.
 * The ordinary checker paths receive no receiver and keep their old behavior.
 */
export async function driveCurrentDeferredWindow(
  plan: { history: CurrentDeferredWindowHistory },
  observe: (checkpoint: string, value: unknown) => void,
  controls: CurrentDeferredWindowControls = {},
): Promise<void> {
  await recordAssertionJudgment(
    `replay.current-deferred-window`,
    plan,
    observe,
    () =>
      checkOrderedReplay(
        [
          { type: `hold` },
          { type: `truncate`, armAfterStart: false },
          {
            type: `window`,
            offset: plan.history.offset,
            limit: plan.history.limit,
          },
          { type: `settle-all-held` },
          { type: `continuation-cut`, cut: `resumed window settled` },
        ],
        {
          ...ordinaryOrderedScenario,
          direction: plan.history.direction,
          limit: 1,
        },
        () => {},
        undefined,
        { indexed: true, reached: (cut) => observe(`reach`, cut) },
        undefined,
        undefined,
        undefined,
        controls.withoutReceiver ? undefined : { ...controls, observe },
      ).then(() => undefined),
  )
}
