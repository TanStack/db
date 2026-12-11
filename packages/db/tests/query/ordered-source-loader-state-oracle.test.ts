import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import {
  OrderedLoaderInvariantError,
  OrderedSourceLoader,
} from '../../src/query/live/ordered-source-loader.js'
import { PropRef } from '../../src/query/ir.js'
import { captureMicrotaskErrors, flushPromises } from '../utils.js'
import {
  isGeneratedOracleCampaign,
  oracleProperty,
  oracleReplayRequested,
} from '../oracle-config.js'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryCollection } from '../../src/query/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createEffect } from '../../src/query/effect.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import {
  compareAt,
  observeComparison,
  recordedComparison,
  rejectAt,
} from './ordered-comparison-oracle.js'
import { checkRetirementProgress } from './ordered-source-loader-state-model-oracle.js'
import { receiveFullSourceRetryReplay } from './ordered-full-source-replay-driver.js'
import {
  createDeferred,
  createOrderByInfo,
} from './ordered-source-loader-support.js'
import type { DeltaEvent } from '../../src/query/effect.js'
import type { FullSourceRetryReplayHistory } from './ordered-full-source-replay-driver.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { CollectionSubscription } from '../../src/collection/subscription.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type {
  Observed,
  RequestOptions,
} from './ordered-source-loader-state-support.js'

// The leading order value that a tie request asks for: its `where` is
// `eq(rank, value)`. Other requests have no tie value.
function tieValue(options: RequestOptions): unknown {
  const where = options.where as
    { name?: string; args?: Array<{ value?: unknown }> } | undefined
  return where?.name === `eq` ? where.args?.[1]?.value : undefined
}

/**
 * # Request authority under generated settlement orders
 *
 * ## Contract
 *
 * ARCHITECTURE.md, "Ordered requests, continuation, and recovery", gives the
 * loader authority rules for requests that overlap an ordering invalidation:
 *
 * - **Held:** a successful bounded repair holds the acquisitions it read:
 *   its prefix, its ties, and its refills. Only a later read that covers
 *   them may retire them: a newer repair, a full-source read, or a truncate
 *   replay that covers the source. A prefix read at least as long, issued
 *   after one of the chain's prefixes, may also retire that prefix, but no
 *   tie or cursor page (ARCHITECTURE.md: a successful larger prefix retires
 *   settled smaller prefixes, not ties or cursor suffixes). That prefix counts once it succeeds or once a successful
 *   replay reacquires its demand while it is still in flight. A request
 *   issued before the invalidation proves no current coverage, so it never
 *   retires them.
 * - **No leak:** once loading is quiet and no failure blocks it, the loader
 *   holds nothing issued before its last successful authoritative read.
 *   Otherwise every later refetch would read that request again. A
 *   superseded request that failed is retired once a full-source read issued
 *   after it succeeds, or a replay that covers the source settles after it,
 *   once active replay finishes. An explicit retry may replace failed demand
 *   sooner; covering retirement needs no explicit retry.
 * - **Covering lease:** a full-source lease whose read succeeded, or whose
 *   demand a successful replay reacquired, is never released. A late failure
 *   of its own transport does not undo that coverage.
 * - **Invariant:** the loader's transition table never rejects a move. The
 *   oracle records any `OrderedLoaderInvariantError` the loader throws, so
 *   the generated histories also fuzz that table.
 * - **No stale step:** a repair chain whose ordering epoch moved is replaced
 *   before it issues another tie or refill. That includes a step that a
 *   continuation the chain staged, or a window move that joined work
 *   blocked, resumes after the move: the request it issues must start the
 *   replacement. Its settlement cannot start another replacement for that
 *   same debt. A request failure after it starts raises new full-source debt,
 *   so that settlement must start the covering read instead.
 * - **One start per epoch:** a chain step does not read the chain's start
 *   demand again unless an optimistic departure, a head insert, or a source
 *   delete gave the window new source input since the start. Reading it
 *   again restarts the repair without new debt.
 * - **Error identity:** a request that fails reports its own error through
 *   its participant. Neither a release's cleanup error nor a read the loader
 *   starts while handling it can replace that error. A dead request's failure
 *   belongs to its replay, and one a replay reacquired is absorbed.
 * - **Cost:** once loading is quiet and a bounded repair is available, an
 *   invalidation reads no full source, and it issues at most one chain (in
 *   this fake, a prefix, a tie, and a refill) per ordering epoch within
 *   each source snapshot. A truncate replaces that snapshot.
 * - **Ignored report:** a sync adapter's report that served pages may have
 *   shifted issues no authoritative request before any request settled: a
 *   request in flight still owes an exact result for its own options. The
 *   loader ignores the report, and so issues no request at all, while its
 *   coverage is a held full-source read since the last truncate, whatever
 *   came before (an ordering invalidation owes such coverage nothing), or,
 *   in a quiet history, while its coverage is the loader's own
 *   first ordered prefix of at least `offset + limit` rows, with only that
 *   prefix's tie after it, and a row past the page sorts strictly after its
 *   end with no more rows needed (ARCHITECTURE.md). That row is evidence
 *   only when the page read it, or when the tie the loader read is the tie
 *   of the page's end. The law judges only quiet histories: every earlier
 *   step settled a request successfully, ran a pass, inserted a row,
 *   reported, shrank the window, or changed joined work, and no release
 *   callback has side effects, so no earlier event owes a repair.
 * - **Owed repair:** a report while the loader already owes a repair
 *   repairs instead (ARCHITECTURE.md): the pass that reacts to it reads no
 *   tie or page before the repair's prefix.
 * - **Unexpressible tie:** the loader never reads the tie of a rank that no
 *   cursor can express, such as NaN or an infinity; it reads the full source
 *   or repairs instead (ARCHITECTURE.md; `canExpressCursorOrder`).
 * - **Reset:** a truncate resets ordered loading, so the first finite
 *   request after it starts at the beginning of the order, with no cursor.
 * - **Unproven report:** in such a quiet history, a report over the loader's
 *   own first prefix that no row it read proves starts a repair on its pass,
 *   or reads the tie of the page's end, which completes the proof.
 *   An installed row past the page can come from another request, and a
 *   refetch can move the page's end before the tie the loader read, so the
 *   loader cannot use either as proof.
 * - **One request at a time:** a request issued while another is in flight
 *   starts authority, or an authority start lies between them. A repair
 *   chain that a newer start replaced issues no more steps.
 * - **No strand:** a request that authoritative work superseded can still
 *   fail. Its partial writes need the full-source read that the overlap
 *   replaced, so the loader starts one without an explicit retry. The
 *   loader's own failure (an authoritative request, or a request that
 *   nothing superseded) may block ordinary refills until an explicit retry.
 *   That is the failure law, so it is not a strand.
 * - **Progress:** once loading is quiet, an invalidation and an ordinary pass
 *   issue a read, unless a full-source read covers the source. A throwing
 *   release, a staged repair continuation, or a page that invalidated its
 *   own order must not leave a repair that nothing resumes.
 *
 * These laws came from a TLA+ model of the loader's request authority
 * (#2191). This property checks the real loader against them.
 *
 * The leak and progress laws also judge a truncate replay. A replay owns
 * the requests issued before the truncate. When the subscription still holds
 * a full-source lease, the settled replay covers the source.
 *
 * ## Model
 *
 * The model is a ledger of observed requests, kept outside the loader. Each
 * request is classified from its options alone:
 * - a full-source read has no order and no predicate;
 * - a request is authoritative when it is a full-source read or it carries
 *   `refetch: true` (a bounded repair and its tie and refill);
 * - an authoritative read starts at a full-source read or a repair prefix
 *   (ordered, with no predicate and no cursor); the leak and held laws
 *   measure from the latest successful start;
 * - a repair prefix is a step of a running chain, not a start, when it is
 *   issued while a chain member settles or by the continuation such a
 *   settlement left staged (a synchronous answer) or deferred (joined work),
 *   as an optimistic refill or a shrunk window's prefix is. The chain's start
 *   and its steps are the chain's acquisitions. A graph pass that a release
 *   callback runs does not consume that continuation: the loader blocks
 *   ordered refinement until its release pass unwinds (ARCHITECTURE.md), so
 *   the refinement resumes on a later pass. The one release outside a
 *   release pass is a stale finite request that settles after its repair
 *   finished and is released at once; the ledger sees it as the request
 *   being settled, issued before the current epoch, in this truncate
 *   generation, with no full-source lease. That its graph pass is ordinary
 *   is a stated assumption: ARCHITECTURE.md says only that such a request
 *   is released at once, not whether refinement is blocked meanwhile. If
 *   production later blocks it, the driver may misclassify the next request
 *   and report a false failure;
 * - a request is resumed after an epoch move when it is authoritative and
 *   finite, a continuation was owed, no request was settling, and the
 *   ordering epoch moved since the latest start. That premise
 *   over-approximates a pending continuation, so the no-stale-step law
 *   judges such a request by what its own settlement issues, separating a
 *   full-source read that a later request failure requires from a second
 *   replacement for the same debt;
 * - a truncate replay that settles while the subscription holds a
 *   full-source lease, even a failed one, covers the source and counts as a
 *   successful start after every earlier request; the leases it reacquired
 *   stay held. Requests issued before the truncate belong to the replay, so
 *   the laws judge only later ones;
 * - a request is superseded when an authoritative request was issued while
 *   it was in flight.
 * The ledger records each request's outcome and whether the loader released
 * it. It never reads the loader's fields.
 *
 * ## History grammar
 *
 * A history is up to sixteen steps over a fake subscription whose requests
 * stay in flight until a step settles them:
 * - `settle` resolves or rejects one in-flight request, in any order, and
 *   `failOldest` rejects the oldest one, which is the one most often
 *   superseded;
 * - `settleNewest` resolves the newest in-flight request, as a provider that
 *   answers out of order can, so a repair chain finishes around an older
 *   request;
 * - `invalidateThenFailOldest` invalidates source ordering with the
 *   reaction deferred and rejects the oldest in-flight request before the
 *   loader reacts;
 * - `invalidate` invalidates source ordering, and `report` delivers a
 *   loaded-subset report; either can run an ordinary pass at once or leave
 *   the reaction deferred, as pending joined work or a later graph run can;
 * - `headInsert` delivers a new row that sorts before every installed row,
 *   as a refetch that moved a provider row into the first page does, so the
 *   page's end moves one row earlier. The row's rank may be `-Infinity`,
 *   which no cursor can express;
 * - `pass` runs an ordinary `loadMore()`;
 * - `move` is an explicit window move, which may also widen the window, so
 *   an unindexed loader reads a longer prefix;
 * - `syncInvalidatingPage` runs a pass whose next page's own delivery
 *   invalidates source ordering before the request returns;
 * - `unexpressibleBoundary` makes the last installed row's order value NaN,
 *   or expressible again, so no cursor can continue from it;
 * - `joinedBusy` and `joinedIdle` hold and finish LEFT-joined work, which
 *   defers ordinary loading, and the pass the subscriber runs after it;
 * - `truncate` resets the cursor and holds ordinary passes behind a pending
 *   replay; `replaySucceeds` answers acquisitions started during replay
 *   before completing it, and `replayFails` leaves it pending;
 * - `optimisticDeparture` hides the window's row behind an optimistic
 *   overlay, and `sourceDelete` deletes it from the source;
 * - `timer` runs the bounded backoff retry when that scenario enables it;
 * - `hang` makes the provider never answer the oldest open request, or the
 *   newest when selected; the drain leaves it in flight;
 * - `startThrows` makes the next request throw while it starts, so it
 *   acquires nothing; `failOldestThrowingRecovery` fails a superseded
 *   request (the oldest, if none is) while the recovery read it starts
 *   throws at its start;
 * - `dispose` disposes the loader. After it the loader issues no request and
 *   releases no lease, even as earlier requests settle; the end laws then
 *   judge nothing more.
 * Passes are ordinary graph passes, which the subscriber skips while a
 * truncate replay is pending; an explicit loader retry still runs. Unlike
 * this component call, the public window API waits for replay before moving
 * (ARCHITECTURE.md, "Atomic window publication"). Scenarios cross an
 * indexed loader (pages and ties) with an unindexed one (prefix reads),
 * window limits 1 and 2, whether the first page settles before the history
 * (a bounded repair needs a settled request), whether the first release
 * callback throws, whether a repair's prefix answers at once from installed
 * rows (an eager source), plans that read only the full source, a joined
 * order source, one or three installed rows (three let a report fall inside
 * the loader's own first page), whether the window needs more rows,
 * whether the backoff retry is enabled, whether the first release callback
 * starts a truncate of its own (a reentrant reset), whether the first
 * release callback disposes the loader, whether each release
 * callback runs an ordinary pass synchronously (as a graph run does when a
 * release delivers deletes outside a transaction; inside one the run is
 * deferred, which is the ordinary form), and a window offset of 0 or 1.
 * Truncates can stack on a pending replay, including one that failed.
 *
 * ## Checkpoints
 *
 * Held, one request at a time, and release are checked after every step,
 * and inside the drain after each replay settlement and each request it
 * settles: replay retirement can release a lease that a later read in the
 * same drain covers.
 * A release that throws is an adapter bug: the loader reports it uncaught
 * from a microtask and changes nothing else, so each one must be reported
 * that way exactly once, and no other error may escape a microtask.
 * The release law says each acquisition is released at most once, and that
 * nothing is released while a truncate replay owns it, unless an explicit
 * retry replaces it or a held successful full-source lease covers it. The
 * stronger retention check tracks finite leases acquired inside active replay.
 * Full-source transport success does not permit their retirement. After
 * the history, a drain finishes joined work, answers open acquisitions the
 * provider still serves, and settles replay once its current acquisitions
 * settle. Ordinary passes continue to a fixed point outside replay. No strand
 * is checked after the drain. Outside replay, an explicit window move retries
 * any remaining own failure and the drain runs again. The final leak and
 * progress checks require replay to have completed. Leases observed held
 * during a blocked replay must retire after a later successful replay,
 * including when a newer truncate supersedes it.
 *
 * ## Limits
 *
 * The fake subscription's installed rows move only through the unexpressible
 * boundary and a head insert. Its ordered reads apply a tie's equality, a
 * cursor, and a limit as the subscription's reads do. Publication holds are outside this
 * property; other tests here own them. The laws do not judge requests issued
 * before a truncate, which the replay owns. The loader has no request
 * timeout, so a hung authoritative request may hold its work slot. A hung
 * finite acquisition also holds publication while it participates in the
 * current replay. A newer truncate can replace that acquisition without
 * waiting for its historical transport. The progress check then applies
 * again after replay settles. A failed replay stays pending until the drain
 * settles it. The fake releases an acquisition when the loader calls its
 * release; it does not model an adapter that removes rows later. The
 * no-stale-step law sees an obsolete step only when it succeeds and its
 * settlement then starts the replacement; a hung or failed obsolete step
 * is not judged by it.
 */
type LedgerRequest = {
  index: number
  issuedAt: number
  options: RequestOptions
  acquisition: LoadSubsetOptions
  deferred: ReturnType<typeof createDeferred>
  fullSource: boolean
  authoritative: boolean
  superseded: boolean
  // A refetch prefix issued as a step of a running repair chain, such as an
  // optimistic refill or a shrunk window's prefix, rather than the start of
  // a new chain.
  chainStep: boolean
  outcome: `inflight` | `ok` | `failed`
  released: boolean
  // A successful truncate replay reacquired the request's demand, even while
  // its own transport was still in flight.
  replayed: boolean
  // The provider never answers the request, like a lost segment.
  hung: boolean
  // The error the request failed with, if it failed.
  error: Error | undefined
  // Truncates before the request was issued, and before it failed, and the
  // event clock at its failure. A request that fails after a truncate is
  // dead; the replay, not the loader, owns its lease.
  issuedTruncates: number
  failedTruncates: number
  failedAt: number
  // How the loader asked for it, and the epoch moves before it was issued. A
  // finite request issued before the current epoch is stale.
  method: Observed[`method`]
  issuedEpochMoves: number
  // The repair chain the request belongs to: the ledger index of that chain's
  // start. A full-source read and an ordinary page belong to none.
  chain: number | undefined
  // A pending continuation issued the request after its chain's epoch moved.
  resumedAfterEpochMove: boolean
}

type AuthorityCommand =
  | { type: `settle`; pick: number; ok: boolean }
  | { type: `invalidate`; react: boolean }
  | { type: `report`; react: boolean }
  // `unexpressible` gives the row a rank that no cursor can express.
  | { type: `headInsert`; unexpressible?: boolean }
  | { type: `failOldest` }
  | { type: `settleNewest` }
  | { type: `invalidateThenFailOldest` }
  | { type: `pass` }
  | { type: `move`; delta: -1 | 0 | 1 }
  | { type: `syncInvalidatingPage` }
  | { type: `unexpressibleBoundary` }
  | { type: `joinedBusy` }
  | { type: `joinedIdle` }
  | { type: `truncate` }
  | { type: `replaySucceeds` }
  | { type: `replayFails` }
  | { type: `optimisticDeparture` }
  | { type: `sourceDelete`; react: boolean }
  | { type: `timer` }
  | { type: `hang`; newest?: boolean }
  | { type: `dispose` }
  | { type: `startThrows` }
  | { type: `failOldestThrowingRecovery` }

type AuthorityCase = {
  indexed: boolean
  limit: 1 | 2
  // Settle the first page before the history. A bounded repair needs a
  // settled request; without one an invalidation reads the full source.
  settledFirst: boolean
  // The first release callback throws, as an adapter's cleanup can.
  releaseFault: boolean
  // A bounded repair's prefix answers at once, as an eager indexed source
  // does, and its rows change graph input.
  syncRepair: boolean
  // The plan reads only the full source.
  requiresFullSource: boolean
  // The order source is filtered by a LEFT-joined source, whose pending
  // work defers ordinary loading.
  joined: boolean
  // Installed rows the loader reads locally. Three let a window lie inside
  // its own first page, so a report may skip its repair.
  snapshotRows: 1 | 3
  // Whether the window still needs rows after each read.
  needsMore: boolean
  // A failed authoritative read retries itself after a backoff.
  retryTimer: boolean
  // The first release callback starts a truncate synchronously, as a
  // reentrant reset does.
  releaseTruncates: boolean
  // The window starts after this many rows of the order.
  offset: 0 | 1
  // Each release callback runs an ordinary pass synchronously, as a graph run
  // that reacts to the removed rows does.
  releaseReenters: boolean
  // The first release callback disposes the loader, as adapter cleanup can.
  releaseDisposes: boolean
  // A source-order invalidation reenters the first retirement callback. Unlike a
  // delete caused by retirement itself, it owes a new ordering repair.
  releaseInvalidates?: boolean
  // That invalidation follows the callback's disposal, reentrant pass and
  // truncate instead of preceding them, as cleanup that resets first does.
  releaseInvalidatesLate?: boolean
  history: Array<AuthorityCommand>
}

const truncateCommand = { type: `truncate` } as const
const hangCommand = { type: `hang` } as const
const authorityCommand: fc.Arbitrary<AuthorityCommand> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      type: fc.constant(`settle` as const),
      pick: fc.nat({ max: 7 }),
      // Failures are rarer than successes, so most histories keep the
      // strand law checkable: an own failure needs an explicit retry anyway.
      ok: fc.oneof(
        { weight: 9, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) },
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant(`invalidate` as const),
      react: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant(`report` as const),
      react: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant(`headInsert` as const),
      unexpressible: fc.boolean(),
    }),
  },
  // The oldest in-flight request is the one most often superseded.
  { weight: 1, arbitrary: fc.constant({ type: `failOldest` as const }) },
  // A provider can answer newer requests first, so a repair chain finishes
  // while an older request is still in flight.
  { weight: 3, arbitrary: fc.constant({ type: `settleNewest` as const }) },
  {
    weight: 1,
    arbitrary: fc.constant({ type: `invalidateThenFailOldest` as const }),
  },
  { weight: 1, arbitrary: fc.constant({ type: `pass` as const }) },
  {
    weight: 1,
    arbitrary: fc.constant({ type: `syncInvalidatingPage` as const }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant(`move` as const),
      delta: fc.constantFrom(-1 as const, 0 as const, 1 as const),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.constant({ type: `unexpressibleBoundary` as const }),
  },
  { weight: 1, arbitrary: fc.constant({ type: `joinedBusy` as const }) },
  { weight: 1, arbitrary: fc.constant({ type: `joinedIdle` as const }) },
  { weight: 1, arbitrary: fc.constant(truncateCommand) },
  { weight: 1, arbitrary: fc.constant({ type: `replaySucceeds` as const }) },
  { weight: 1, arbitrary: fc.constant({ type: `replayFails` as const }) },
  {
    weight: 1,
    arbitrary: fc.constant({ type: `optimisticDeparture` as const }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant(`sourceDelete` as const),
      react: fc.boolean(),
    }),
  },
  // The backoff retry needs a failed repair first, so it runs more often.
  { weight: 4, arbitrary: fc.constant({ type: `timer` as const }) },
  { weight: 1, arbitrary: fc.constant(hangCommand) },
  { weight: 1, arbitrary: fc.constant({ type: `dispose` as const }) },
  { weight: 1, arbitrary: fc.constant({ type: `startThrows` as const }) },
  {
    weight: 3,
    arbitrary: fc.constant({ type: `failOldestThrowingRecovery` as const }),
  },
)

// Only an on-demand source answers a release with an adapter unload. A
// synchronous repair answer reads an eager source, whose subset loads and
// releases bypass the adapter (CollectionSyncManager.unloadSubset), so no
// release callback can deliver that source's ordering invalidation.
function legalReleaseInvalidation(testCase: AuthorityCase): AuthorityCase {
  return testCase.syncRepair
    ? { ...testCase, releaseInvalidates: false }
    : testCase
}

const authorityCaseFields = fc.record({
  indexed: fc.boolean(),
  limit: fc.constantFrom(1 as const, 2 as const),
  settledFirst: fc.boolean(),
  releaseFault: fc.boolean(),
  syncRepair: fc.boolean(),
  requiresFullSource: fc.oneof(
    { weight: 5, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  joined: fc.boolean(),
  snapshotRows: fc.constantFrom(1 as const, 3 as const),
  needsMore: fc.oneof(
    { weight: 3, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  retryTimer: fc.boolean(),
  releaseTruncates: fc.oneof(
    { weight: 4, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  offset: fc.constantFrom(0 as const, 1 as const),
  releaseReenters: fc.oneof(
    { weight: 3, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  releaseDisposes: fc.oneof(
    { weight: 5, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  // Rarer than not, like the other release reactions: an invalidating release
  // leaves the quiet report laws, so an even split would halve their reach.
  releaseInvalidates: fc.oneof(
    { weight: 5, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) },
  ),
  history: fc.array(authorityCommand, { minLength: 1, maxLength: 16 }),
})
const authorityCaseArbitrary: fc.Arbitrary<AuthorityCase> =
  authorityCaseFields.map(legalReleaseInvalidation, (value) => {
    const history = value as AuthorityCase & { releaseInvalidates: boolean }
    if (history.syncRepair && history.releaseInvalidates)
      throw new Error(`An eager source cannot deliver a release invalidation`)
    return history
  })

type AuthorityObservation = {
  supersededFailures: number
  // Superseded requests that failed after the repair that superseded them
  // succeeded: the premise of the strand law.
  supersededFailuresAfterRepair: number
  // Such failures where the strand law was checkable: no own failure since
  // the last full-source read.
  checkedStrandPremises: number
  coveringReadHandoffs: number
  // Superseded requests that failed after their repair finished while a
  // newer invalidation's reaction was deferred.
  deferredStrandShapes: number
  staleSettlementsAfterRepair: number
  // Release callbacks that threw, synchronous repair answers, and pages
  // whose own delivery invalidated ordering.
  releaseFaults: number
  syncRepairs: number
  invalidatingPages: number
  // Commands of the later dimensions that changed loader input.
  unexpressibleBoundaries: number
  joinedDeferrals: number
  ignoredReportsBeforeSettle: number
  ignoredReportsInsideFirstPage: number
  ignoredReportsOverFullSource: number
  ignoredReportsOverFallback: number
  repairedReportsOnOwnPage: number
  // Reports after a refetch moved the page's end, while a repair was owed,
  // and while authoritative work was in flight.
  movedEndReports: number
  // Reports whose own first page read past a window that then shrank, and
  // reports to a disposed loader.
  reportsPastWindow: number
  reportsAfterDispose: number
  // Reports whose page's end, moved by a head insert, has no cursor.
  unexpressibleEndReports: number
  reportsOwingRepair: number
  reportsDuringWork: number
  truncates: number
  replayFailures: number
  optimisticDepartures: number
  sourceDeletes: number
  timerRetries: number
  shrinkingMoves: number
  reentrantTruncates: number
  stackedTruncates: number
  truncatesAfterFailedReplay: number
  reentrantPasses: number
  disposals: number
  startThrows: number
  startThrowsDuringFailure: number
  costChecks: number
  costChecksAcrossTruncate: number
  hungRequests: number
  offsetWindows: number
  releaseInvalidations: number
  // Graph passes in the stale self-release, which runs outside a release
  // pass, while a continuation was owed.
  unblockedReleasePasses: number
  epochMovesWithContinuation: number
  retirementSuccessorChains: number
  replayContinuationHandoffs: number
  // Current failed requests whose participant reason reached the identity cut.
  requestErrorChecks: number
}

type RetirementReceiverCase = {
  indexed: boolean
  limit: 1 | 2
  synchronous: boolean
  // `collection-window` moves the live-query Collection's window in the same
  // turn as the ordering write, so the move's operation spans retirement.
  kind: `collection` | `collection-window` | `effect`
  offset: 0 | 1
  holdReplacement: boolean
  replacementOutcome: `success` | `failure` | `superseded`
  // The unload moves the repaired prefix, deletes its rows before the
  // boundary, or deletes the boundary row itself: each is new source
  // information. Or it evicts a sent row past the boundary that only a
  // replaced acquisition held, which is not a source-order change: row 1
  // after it moved, or the boundary's tie.
  // `delete-tie` deletes only a prefix row that ties with the boundary row,
  // which the repair also holds.
  unloadChange:
    | `move`
    | `delete`
    | `delete-boundary`
    | `delete-tie`
    | `evict`
    | `evict-tie`
    | `truncate`
  // A row that ties with the repair's boundary row. Ties order by key
  // (ARCHITECTURE, pooled live queries publish what the live-query Collection
  // would), so row 0 sorts before the boundary row, inside the prefix, and
  // row 9 sorts after it, outside. They differ from the boundary only by key.
  boundaryTie: `none` | `before` | `after`
}

// Both real consumers receive the same legal history and shared judgments.
// The provider keeps the next row uninstalled, then unload moves the repaired
// prefix behind it. No later external graph input is supplied. A held answer
// separates request entry from provider application: reads/callbacks must keep
// the prior complete snapshot until the newer repair completes. A window move
// cannot report success until its chosen window is visible (ARCHITECTURE.md,
// Atomic window publication), so it stays pending behind a held replacement
// and settles with the moved window installed. A newer ordering write
// supersedes a held answer. The next acquisition starts its own prefix
// before any tie or refill. If the held answer rejects after applying writes,
// the raw source can advance and the preceding complete window stays public.
// A truncate inside retirement transfers every unreached demand to replay
// (ARCHITECTURE.md, Ordered requests, continuation, and recovery). The adapter
// ledger distinguishes releasing an old physical acquisition during handoff
// from dropping its logical demand: each demand still owned at the truncate
// must have a fresh, held acquisition before replay can finish. A successful
// replay is followed by another source-order change, judged by the same sort.
async function checkRetirementReceiver(
  scenario: RetirementReceiverCase,
  reached: (
    cut:
      | `release`
      | `held-answer`
      | `failed-after-writes`
      | `superseded-answer`
      | `delete-release`
      | `delete-held-answer`
      | `delete-boundary-release`
      | `tie-delete-boundary`
      | `delete-tie-release`
      | `evict-release`
      | `evict-tie-release`
      | `held-replay`
      | `held-replay-demand`
      | `replay-next-use`,
  ) => void,
): Promise<void> {
  type Row = { id: number; rank: number }
  const windowOffset =
    scenario.kind === `collection-window`
      ? 1 - scenario.offset
      : scenario.offset
  const truth = new Map<number, Row>(
    [1, 2, 3, 4, 5, 6, 7].map((id) => [id, { id, rank: id }]),
  )
  // The repair reads the current window's prefix. After row 1 moves, rows 2
  // onward fill it, so its last row ranks prefixSize + 1, or prefixSize when
  // row 0 joins it before that boundary row.
  const prefixSize = windowOffset + scenario.limit
  if (scenario.boundaryTie === `after`) {
    truth.set(9, { id: 9, rank: prefixSize + 1 })
  }
  if (scenario.boundaryTie === `before`) {
    truth.set(0, { id: 0, rank: prefixSize })
  }
  const byOrder = (left: Row, right: Row) =>
    left.rank - right.rank || left.id - right.id
  const installed = new Map<number, Row>()
  const starts: Array<number> = []
  const publications: Array<{ at: number; rows: Array<Row> }> = []
  const effectRows = new Map<number, Row>()
  const effectEvents: Array<DeltaEvent<Row, number>> = []
  const replacement = createDeferred()
  const successor = createDeferred()
  const replacementError = new Error(`replacement acquisition failed`)
  const effectErrors: Array<Error> = []
  let heldAnswers = 0
  let clock = 0
  let unloaded: number | undefined
  let invalidation: number | undefined
  // Physical options identify a provider acquisition, while request data
  // identifies the demand replay must preserve. Signals belong to physical
  // work and refetch controls an attempt, so neither changes demand identity.
  const requestData = ({
    where,
    orderBy,
    limit,
    cursor,
    offset,
  }: LoadSubsetOptions) => ({
    where,
    orderBy,
    limit,
    cursor,
    offset,
  })
  const acquisitions: Array<{
    options: LoadSubsetOptions
    replay: boolean
    released: boolean
  }> = []
  const replay = {
    started: false,
    retained: [] as Array<LoadSubsetOptions>,
  }
  let supersedingInvalidation: number | undefined
  let firstSuccessorStartsRepair: boolean | undefined
  let armed = false
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: scenario.indexed ? `eager` : `off`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: (options) => {
            const at = ++clock
            acquisitions.push({
              options,
              replay: replay.started,
              released: false,
            })
            // A repair reissues the window's whole prefix. A larger refetch
            // prefix is a step of a running chain, such as unindexed growth,
            // so it cannot start the replacement.
            const startsRepair =
              options.refetch === true &&
              options.where === undefined &&
              options.cursor === undefined &&
              (options.limit === scenario.offset + scenario.limit ||
                options.limit === windowOffset + scenario.limit)
            if (startsRepair) starts.push(at)
            if (supersedingInvalidation !== undefined) {
              firstSuccessorStartsRepair ??= startsRepair
            }
            const deliver = () => {
              if (options.signal?.aborted) return true
              const matching = [...truth.values()]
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
                .sort(byOrder)
              const offset = options.cursor ? 0 : (options.offset ?? 0)
              const rows = matching.slice(
                offset,
                options.limit === undefined
                  ? undefined
                  : offset + options.limit,
              )
              operations.begin()
              for (const value of rows) {
                if (installed.get(value.id) === value) continue
                operations.write({
                  type: installed.has(value.id) ? `update` : `insert`,
                  value: { ...value },
                })
                installed.set(value.id, value)
              }
              return operations.commit()
            }
            if (
              (invalidation !== undefined || replay.started) &&
              scenario.holdReplacement
            ) {
              heldAnswers++
              const gate =
                supersedingInvalidation === undefined ? replacement : successor
              return gate.promise.then(async () => {
                // An adapter may apply rows before a failed acquisition. That
                // advances the raw source but does not establish coverage.
                await deliver()
                if (scenario.replacementOutcome === `failure`)
                  throw replacementError
              })
            }
            return scenario.synchronous
              ? deliver()
              : Promise.resolve().then(async () => {
                  await deliver()
                })
          },
          unloadSubset: (options) => {
            const acquisition = acquisitions.find(
              (request) => request.options === options,
            )
            if (acquisition) acquisition.released = true
            if (!armed || unloaded !== undefined) return
            unloaded = ++clock
            reached(`release`)
            if (scenario.unloadChange === `truncate`) {
              // The source discards its installed baseline while the loader
              // retires superseded acquisitions. The held replay answers
              // serve a different provider snapshot.
              replay.started = true
              replay.retained = acquisitions
                .filter((request) => !request.released)
                .map((request) => request.options)
              const replacementRows = [...truth.values()].map(
                ({ id, rank }) => ({
                  id: id + 20,
                  rank,
                }),
              )
              truth.clear()
              for (const row of replacementRows) truth.set(row.id, row)
              installed.clear()
              operations.begin()
              operations.truncate()
              operations.commit()
              return
            }
            if (
              scenario.unloadChange !== `move` &&
              scenario.unloadChange !== `evict-tie`
            ) {
              reached(`${scenario.unloadChange}-release`)
            }
            if (
              scenario.boundaryTie !== `none` &&
              scenario.unloadChange === `delete-boundary`
            ) {
              reached(`tie-delete-boundary`)
            }
            const prefix = [...truth.values()]
              .sort(byOrder)
              .slice(0, prefixSize)
            const boundary = prefix.at(-1)!
            const ties = [...truth.values()].filter(
              (row) => row !== boundary && row.rank === boundary.rank,
            )
            operations.begin()
            if (
              scenario.unloadChange === `evict` ||
              scenario.unloadChange === `evict-tie`
            ) {
              // Row 1 now ranks after the prefix, and the after-tie after its
              // boundary row; the provider keeps both.
              const evicted =
                scenario.unloadChange === `evict`
                  ? truth.get(1)!
                  : ties.find((row) => !prefix.includes(row))
              if (evicted && installed.delete(evicted.id)) {
                if (scenario.unloadChange === `evict-tie`) {
                  reached(`evict-tie-release`)
                }
                operations.write({ type: `delete`, value: { ...evicted } })
              }
              operations.commit()
              return
            }
            invalidation = unloaded
            const changed =
              scenario.unloadChange === `move`
                ? prefix
                : scenario.unloadChange === `delete`
                  ? prefix.slice(0, -1)
                  : scenario.unloadChange === `delete-boundary`
                    ? [boundary]
                    : ties.filter((row) => prefix.includes(row))
            for (const row of changed) {
              if (scenario.unloadChange !== `move`) {
                truth.delete(row.id)
                installed.delete(row.id)
                operations.write({ type: `delete`, value: { ...row } })
                continue
              }
              const value = { id: row.id, rank: 20 + row.id }
              truth.set(row.id, value)
              installed.set(row.id, value)
              operations.write({ type: `update`, value: { ...value } })
            }
            operations.commit()
          },
        }
      },
    },
  })
  const query = (q: InitialQueryBuilder) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.rank)
      .offset(scenario.offset)
      .limit(scenario.limit)
      .select(({ row }) => ({ id: row.id, rank: row.rank }))
  const live =
    scenario.kind === `effect`
      ? undefined
      : createLiveQueryCollection({ query })
  let move:
    | {
        at: number
        rows: Array<Row>
        window: { offset: number; limit: number } | undefined
      }
    | { error: unknown }
    | `pending`
    | undefined
  const visible = () => {
    const rows = (live ? live.toArray : [...effectRows.values()]).map(
      ({ id, rank }) => ({ id, rank }),
    )
    return live ? rows : rows.sort(byOrder)
  }
  const rawRows = () =>
    source.toArray.map(({ id, rank }) => ({ id, rank })).sort(byOrder)
  const recordPublication = () => {
    if (armed) publications.push({ at: ++clock, rows: visible() })
  }
  const listener = live?.subscribeChanges(recordPublication, {
    includeInitialState: false,
  })
  const effect =
    scenario.kind === `effect`
      ? createEffect<Row, number>({
          query,
          onSourceError: (error) => effectErrors.push(error),
          onBatch: (events) => {
            if (armed) effectEvents.push(...events)
            for (const event of events) {
              if (event.type === `exit`) effectRows.delete(event.key)
              else effectRows.set(event.key, { ...event.value })
            }
            recordPublication()
          },
        })
      : undefined
  const expected = (offset = windowOffset) =>
    [...truth.values()]
      .sort(byOrder)
      .slice(offset, offset + scenario.limit)
      .map((row) => ({ ...row }))
  const settleMove = () => {
    move = { at: ++clock, rows: visible(), window: live?.utils.getWindow() }
  }
  try {
    if (live) await live.preload()
    await flushPromises()
    compareAt(`ordered-source-loader-state-oracle.test.ts:822`, () =>
      expect(visible(), `initial complete window`).toEqual(
        expected(scenario.offset),
      ),
    )
    const prior = visible()
    const priorWindow = live?.utils.getWindow()
    armed = true
    const moved = { id: 1, rank: 10 }
    truth.set(1, moved)
    installed.set(1, moved)
    sync.begin()
    sync.write({ type: `update`, value: moved })
    const committed = sync.commit()
    if (live && scenario.kind === `collection-window`) {
      const settled = live.utils.setWindow({
        offset: windowOffset,
        limit: scenario.limit,
      })
      if (settled === true) settleMove()
      else {
        move = `pending`
        void settled.then(settleMove, (error: unknown) => {
          move = { error }
        })
      }
    }
    await committed
    await flushPromises()
    compareAt(`ordered-source-loader-state-oracle.test.ts:848`, () =>
      expect(
        unloaded,
        `real subscription retirement was reached`,
      ).toBeDefined(),
    )
    const beforeAnswer = rawRows()
    if (
      scenario.holdReplacement &&
      (invalidation !== undefined || replay.started)
    ) {
      compareAt(`ordered-source-loader-state-oracle.test.ts:850`, () =>
        expect(
          heldAnswers,
          `replacement starts without later external graph input`,
        ).toBeGreaterThan(0),
      )
      compareAt(`ordered-source-loader-state-oracle.test.ts:854`, () =>
        expect(
          visible(),
          `held replacement keeps the complete public window`,
        ).toEqual(prior),
      )
      compareAt(`ordered-source-loader-state-oracle.test.ts:858`, () =>
        expect(
          publications,
          `held replacement publishes no partial window`,
        ).toEqual([]),
      )
      if (move !== undefined) {
        compareAt(`ordered-source-loader-state-oracle.test.ts:863`, () =>
          expect(move, `held replacement keeps the window move pending`).toBe(
            `pending`,
          ),
        )
        compareAt(`retirement receiver: window during held replacement`, () =>
          expect(live?.utils.getWindow()).toEqual(priorWindow),
        )
      }
      reached(`held-answer`)
      if (replay.started) {
        compareAt(`retirement receiver: raw truncate applied`, () =>
          expect(rawRows()).toEqual([]),
        )
        reached(`held-replay`)
        // Replay may release every old physical acquisition. It must replace
        // the still-owned demand, rather than letting the interrupted loader
        // retirement pass remove demand before its queued replay can begin.
        const held = acquisitions.filter(
          (request) => request.replay && !request.released,
        )
        compareAt(
          `retirement receiver: replay retains unreached demand`,
          () => {
            for (const options of replay.retained) {
              const replacementIndex = held.findIndex((request) =>
                isDeepStrictEqual(
                  requestData(request.options),
                  requestData(options),
                ),
              )
              expect(
                replacementIndex,
                `replay reacquires each demand transferred by retirement`,
              ).toBeGreaterThanOrEqual(0)
              held.splice(replacementIndex, 1)
            }
          },
        )
        if (replay.retained.length > 0) reached(`held-replay-demand`)
      }
      // Every delete unload owes the replacement this held answer delays.
      if (scenario.unloadChange.startsWith(`delete`)) {
        reached(`delete-held-answer`)
      }
      if (scenario.replacementOutcome === `superseded`) {
        // Row 1 is still sent after a moving or deleting unload. Move it to
        // the head while the successor's prefix answer is held. Its read
        // started before this write and cannot pay the new invalidation.
        const updated = { id: 1, rank: 0 }
        truth.set(1, updated)
        installed.set(1, updated)
        supersedingInvalidation = ++clock
        sync.begin()
        sync.write({ type: `update`, value: updated })
        await sync.commit()
      }
      replacement.resolve()
      await flushPromises()
      if (supersedingInvalidation !== undefined) {
        compareAt(
          `retirement receiver: first acquisition after supersession`,
          () =>
            expect(
              firstSuccessorStartsRepair,
              `the first acquisition after supersession starts the replacement prefix`,
            ).toBe(true),
        )
        checkRetirementProgress(
          supersedingInvalidation,
          starts,
          publications[0]?.at,
        )
        compareAt(`retirement receiver: held successor publication`, () => {
          expect(visible()).toEqual(prior)
          expect(publications).toEqual([])
          if (scenario.kind === `collection-window`) {
            expect(move).toBe(`pending`)
            expect(live?.utils.getWindow()).toEqual(priorWindow)
          }
        })
        reached(`superseded-answer`)
        successor.resolve()
        await flushPromises()
      }
    }
    checkRetirementProgress(invalidation, starts, publications[0]?.at)
    if (scenario.replacementOutcome === `failure`) {
      compareAt(`retirement receiver: failed replacement publication`, () => {
        expect(visible()).toEqual(prior)
        expect(publications).toEqual([])
      })
      compareAt(`retirement receiver: failed replacement outcome`, () => {
        if (effect) {
          expect(effectErrors).toHaveLength(1)
          expect(effectErrors[0]).toBe(replacementError)
          expect(effect.disposed).toBe(true)
        } else {
          expect(live?.utils.lastSubsetError).toBe(replacementError)
          expect(live?.utils.getWindow()).toEqual(priorWindow)
        }
        if (scenario.kind === `collection-window`) {
          expect(
            move && move !== `pending` && `error` in move && move.error,
          ).toBe(replacementError)
        }
      })
      if (!isDeepStrictEqual(rawRows(), beforeAnswer)) {
        reached(`failed-after-writes`)
      }
      return
    }
    if (invalidation === undefined && !replay.started) {
      compareAt(`ordered-source-loader-state-oracle.test.ts:877`, () =>
        expect(
          starts.filter((at) => at > unloaded!),
          `an eviction during retirement keeps the repair's boundary`,
        ).toEqual([]),
      )
    }
    compareAt(`ordered-source-loader-state-oracle.test.ts:882`, () =>
      expect(
        visible(),
        `settled public window after retirement invalidation`,
      ).toEqual(expected()),
    )
    // A change subscription publishes only changed rows: an eviction can leave
    // the moved window's rows equal to the prior window's.
    const changed = JSON.stringify(expected()) !== JSON.stringify(prior)
    compareAt(`ordered-source-loader-state-oracle.test.ts:889`, () =>
      expect(
        publications.map(({ rows }) => rows),
        `one complete replacement publication`,
      ).toEqual(changed ? [expected()] : []),
    )
    if (effect) {
      // Derive net callback events from the two complete windows. Key order
      // within the batch is free, but classification and previous values
      // are observable even when applying the events produces the right rows.
      const before = new Map(prior.map((row) => [row.id, row]))
      const after = new Map(expected().map((row) => [row.id, row]))
      const changes: Array<DeltaEvent<Row, number>> = []
      for (const [key, value] of before) {
        const next = after.get(key)
        if (!next) changes.push({ type: `exit`, key, value })
        else if (next.rank !== value.rank)
          changes.push({
            type: `update`,
            key,
            value: next,
            previousValue: value,
          })
      }
      for (const [key, value] of after) {
        if (!before.has(key)) changes.push({ type: `enter`, key, value })
      }
      const byKey = (a: DeltaEvent<Row, number>, b: DeltaEvent<Row, number>) =>
        a.key - b.key
      compareAt(`retirement receiver: Effect callback deltas`, () =>
        expect(effectEvents.sort(byKey)).toEqual(changes.sort(byKey)),
      )
    }
    if (move !== undefined) {
      compareAt(`ordered-source-loader-state-oracle.test.ts:894`, () =>
        expect(
          move,
          `the window move settles with its chosen window visible`,
        ).toEqual({
          at: expect.any(Number),
          rows: expected(),
          window: { offset: windowOffset, limit: scenario.limit },
        }),
      )
    }
    compareAt(`ordered-source-loader-state-oracle.test.ts:899`, () =>
      expect(effect?.disposed ?? false, `Effect remains active`).toBe(false),
    )
    if (replay.started) {
      // Settlement must leave the consumer able to repair its next ordering
      // change. Move a visible provider row behind the remaining rows, so a
      // stale cursor cannot pass merely by retaining the replay's window.
      const beforeNextUse = visible()
      const first = beforeNextUse[0]!
      const updated = { id: first.id, rank: 40 + first.id }
      truth.set(updated.id, updated)
      installed.set(updated.id, updated)
      publications.length = 0
      effectEvents.length = 0
      sync.begin()
      sync.write({ type: `update`, value: updated })
      await sync.commit()
      await flushPromises()
      compareAt(`retirement receiver: next use after replay settlement`, () => {
        expect(visible()).toEqual(expected())
        expect(effect?.disposed ?? false).toBe(false)
        expect(effectErrors).toEqual([])
        // Every observable publication is a complete answer to this one
        // ordering change, including a receiver whose final rows do not move.
        const nextUseChanged = !isDeepStrictEqual(beforeNextUse, expected())
        expect(publications.map(({ rows }) => rows)).toEqual(
          nextUseChanged ? [expected()] : [],
        )
      })
      reached(`replay-next-use`)
    }
  } finally {
    armed = false
    replacement.resolve()
    successor.resolve()
    listener?.unsubscribe()
    await effect?.dispose()
    await live?.cleanup()
    await source.cleanup()
  }
}

async function checkAuthorityCase(
  testCase: AuthorityCase,
  reached?: (
    state:
      | `release-invalidation`
      | `late-release-invalidation`
      | `completed-repair-release`
      | `deferred-refill`
      | `reset-continuation`
      | `release-pass-continuation`
      | `release-pass-refill-resumed`
      | `release-pass-refill-revalidation`
      | `current-acquisition-before-replay-success`
      | `hung-finite-replay-participant`
      | `replacement-after-hung-finite-participant`
      | `successful-finite-held-during-replay`
      | `failed-finite-held-during-replay`
      | `finite-retired-after-replay`
      | `resumed repair with newer failure`
      | `resumed repair with older-generation failure`,
  ) => void,
  observeRejection?: (reason: unknown) => unknown,
  observeRelease: (released: boolean, request: LedgerRequest) => boolean = (
    released,
  ) => released,
): Promise<AuthorityObservation> {
  const ledger: Array<LedgerRequest> = []
  const participants: Array<Promise<unknown>> = []
  let joinedPending = false
  let truncatePending = false
  let boundaryUnexpressible = false
  // Rows a refetch delivered before every installed row, in rank order.
  const headRows: Array<{ id: number; rank: number }> = []
  // Whether an event since the last authoritative start owes a repair: an
  // ordering invalidation, a visible delete, or an unexpressible boundary.
  let repairOwed = false
  const info = createOrderByInfo({
    limit: testCase.limit,
    ...(testCase.indexed ? {} : { index: undefined }),
    // A synchronous repair answer reads installed rows: an eager source.
    ...(testCase.syncRepair ? { sourceHoldsAllRows: true } : {}),
    requiresFullSource: testCase.requiresFullSource,
    ...(testCase.joined ? { joinedFilterSourceIds: [`markers`] } : {}),
    // A window that needs more always needs one row, as behind a joined
    // filter that drops rows. Otherwise it needs the window's rows that do
    // not sort at or before the loaded boundary.
    dataNeeded: (boundary?: Record<string, unknown>) =>
      testCase.needsMore
        ? 1
        : Math.max(
            0,
            info.offset +
              info.limit -
              (boundary === undefined
                ? 0
                : snapshot().filter(
                    ({ value }) => value.rank <= (boundary.rank as number),
                  ).length),
          ),
    offset: testCase.offset,
  })
  let revision = 0
  // A repair chain's steps run as continuations of its members: while a
  // member settles, or later from the continuation that settlement left
  // staged or deferred. A refetch prefix issued either way is a step, such as
  // an optimistic refill; any other one starts a chain. After the ordering
  // epoch moves, a settling member replaces its chain before it continues, so
  // a continuation's prefix after an epoch move starts the replacement. The
  // oracle counts epoch moves as calls to `invalidateSourceOrdering()`, the
  // one method that moves the epoch, including the loader's own calls.
  let epochMoves = 0
  let epochMovesAtLastStart = -1
  let concurrencyViolation: string | undefined
  // Requests the fake has answered whose participant is not yet reported,
  // and each request's participant with the reason it rejected with.
  const answering: Array<LedgerRequest> = []
  const participantOf = new Map<LedgerRequest, Promise<unknown>>()
  const rejections = new Map<LedgerRequest, unknown>()
  let throwNextStart = false
  let startThrewDuringRetry = false
  let settlingFailure = false
  // A successful repair-chain answer is settling: retirement of the
  // acquisitions that chain replaces runs inside this window.
  let answeringRepair = false
  // An invalidating release arrived during that settlement.
  let releaseDuringAnswer = false
  let startThrowsDuringFailure = 0
  let costChecks = 0
  let costChecksAcrossTruncate = 0
  // The start-throw branch sets the flag, so read it through a call.
  const retryStartThrew = () => startThrewDuringRetry
  let startThrows = 0
  let identityViolation: string | undefined
  let requestErrorChecks = 0
  let coveringReadHandoffs = 0
  // A request may fail, but the loader's own transition table must never
  // reject a move: that is a broken rule, wherever it surfaces.
  let invariantViolation: string | undefined
  function observe(error: unknown) {
    if (error instanceof OrderedLoaderInvariantError) {
      invariantViolation ??= error.message
    }
  }
  let releaseViolation: string | undefined
  let refillAuthorityViolation: string | undefined
  let obsoleteStepViolation: string | undefined
  let restartViolation: string | undefined
  let unexpressibleTieViolation: string | undefined
  let resetViolation: string | undefined
  // A disposed loader owns nothing: it issues no request and releases no
  // lease, even as requests it issued earlier settle.
  let disposed = false
  // A release callback can dispose the loader, so read the flag through a call.
  const isDisposed = () => disposed
  let disposeViolation: string | undefined
  let disposals = 0
  let explicitRetrying = false
  let reentrantTruncates = 0
  let stackedTruncates = 0
  let truncatesAfterFailedReplay = 0
  let replayFailedSinceTruncate = false
  let reentering = false
  let reentrantPasses = 0
  let hungRequests = 0
  let settlingChainMember = false
  // Model-only provenance for classifying the next request, not a loader
  // completion flag. ARCHITECTURE, Ordered requests: a staged graph
  // continuation survives bookkeeping, while cursor reset discards its
  // boundary and every pre-reset request belongs to truncate replay.
  let continuationOwed = false
  // The repair chain of the latest start, the request being settled, and a
  // blocked release pass that ran while a continuation was owed.
  let currentChain: number | undefined
  // The ledger length at the last command that delivered new source input
  // to the window: an optimistic departure, a head insert, or a source
  // delete.
  let lastSourceInputAt = -1
  // Epoch moves while a repair continuation was owed.
  let epochMovesWithContinuation = 0
  let settlingRequest: LedgerRequest | undefined
  let deferredByReleasePass:
    | { epochMoves: number; truncates: number; repairPrefixLimit?: number }
    | undefined
  let settlingReplay = false
  let unblockedReleasePasses = 0
  const sameDemand = (a: LedgerRequest, b: LedgerRequest) =>
    a.method === b.method &&
    isDeepStrictEqual(
      [
        a.options.orderBy,
        a.options.limit,
        a.options.where,
        a.options.minValues,
      ],
      [
        b.options.orderBy,
        b.options.limit,
        b.options.where,
        b.options.minValues,
      ],
    )
  let invalidateNextPage = false
  let releaseFaults = 0
  let releaseInvalidations = 0
  let retirementInvalidation: { at: number; truncates: number } | undefined
  let replayContinuationHandoffs = 0
  let syncRepairs = 0
  let invalidatingPages = 0
  // The rank each continuation's cursor starts after, so a read of its
  // acquisition's rows applies the cursor as the subscription does.
  const cursorStarts = new WeakMap<object, unknown>()
  const record = (method: Observed[`method`], options: RequestOptions) => {
    // Like the real subscription, a continuation's acquisition carries a
    // cursor, so the loader does not take it for a prefix read.
    const cursor =
      options.minValues === undefined
        ? undefined
        : ({
            whereFrom: new PropRef([`row`, `rank`]),
            whereCurrent: new PropRef([`row`, `rank`]),
          } as unknown as NonNullable<LoadSubsetOptions[`cursor`]>)
    if (cursor) cursorStarts.set(cursor, options.minValues![0])
    const acquisition: LoadSubsetOptions = {
      orderBy: options.orderBy,
      limit: options.limit,
      where: options.where,
      ...(cursor ? { cursor } : {}),
    }
    const fullSource =
      method === `snapshot` &&
      options.orderBy === undefined &&
      options.where === undefined
    const authoritative = fullSource || options.refetch === true
    if (authoritative) {
      for (const request of ledger) {
        if (request.outcome === `inflight` && !request.authoritative) {
          request.superseded = true
        }
      }
    }
    const request: LedgerRequest = {
      index: ledger.length,
      issuedAt: ++clock,
      options,
      acquisition,
      deferred: createDeferred(),
      fullSource,
      authoritative,
      superseded: false,
      chainStep:
        options.refetch === true &&
        (settlingChainMember || continuationOwed) &&
        epochMovesAtLastStart === epochMoves,
      outcome: `inflight`,
      released: false,
      replayed: false,
      hung: false,
      error: undefined,
      issuedTruncates: truncates,
      failedTruncates: -1,
      failedAt: -1,
      method,
      issuedEpochMoves: epochMoves,
      chain: undefined,
      // A continuation that the chain staged, or that joined work blocked,
      // issues this request from a later graph pass after the chain's epoch
      // moved. The chain must be replaced first (ARCHITECTURE.md, ordered
      // repair), so this request must start the replacement.
      resumedAfterEpochMove:
        authoritative &&
        !fullSource &&
        continuationOwed &&
        !settlingChainMember &&
        settlingRequest === undefined &&
        epochMovesAtLastStart >= 0 &&
        epochMoves !== epochMovesAtLastStart,
    }
    ledger.push(request)
    // No cursor expresses a NaN or infinite rank, so the loader reads the
    // full source or repairs instead of reading that value's tie
    // (ARCHITECTURE.md; `canExpressCursorOrder`).
    // A truncate resets ordered loading (ARCHITECTURE.md), so the first
    // finite request after it starts at the beginning of the order. A cursor
    // there would continue from a boundary the truncate discarded.
    if (
      truncates > 0 &&
      !fullSource &&
      options.minValues !== undefined &&
      ledger.every(
        (other) =>
          other === request ||
          other.fullSource ||
          other.issuedTruncates !== truncates,
      )
    ) {
      resetViolation ??= `request ${request.index}, the first finite request after a truncate, continued from a cursor`
    }
    const tie = tieValue(options)
    if (typeof tie === `number` && !Number.isFinite(tie)) {
      unexpressibleTieViolation ??= `request ${request.index} read the tie of rank ${tie}, which no cursor can express`
    }
    if (disposed) {
      disposeViolation ??= `request ${request.index} was issued after dispose`
    }
    // A chain whose epoch moved is replaced before it issues another tie or
    // refill (ARCHITECTURE.md, ordered repair).
    if (
      authoritative &&
      !fullSource &&
      !startsAuthority(request) &&
      epochMoves !== epochMovesAtLastStart
    ) {
      concurrencyViolation ??= `request ${request.index}, a step of a repair chain whose epoch moved, was issued before its replacement`
    }
    if (startsAuthority(request)) {
      epochMovesAtLastStart = epochMoves
      repairOwed = false
      currentChain = fullSource ? undefined : request.index
    }
    if (startsAuthority(request) || request.chainStep)
      request.chain = currentChain
    // No obsolete step: a request that a pending continuation issued after
    // its chain's epoch moved must start the replacement. If its own
    // successful settlement starts a repair of the same epoch, the request
    // was a step of the obsolete chain. Its shape alone cannot tell: an
    // unindexed step and a replacement start read the same prefix.
    const resumed = settlingRequest
    // A failure after this replacement began raises new full-source debt
    // (ARCHITECTURE.md, superseded failures). Its covering read says nothing
    // about whether the replacement was an obsolete step when issued.
    const newerFailure =
      resumed !== undefined &&
      ledger.some(
        ({ outcome, failedAt }) =>
          outcome === `failed` && failedAt > resumed.issuedAt,
      )
    if (
      resumed?.resumedAfterEpochMove &&
      resumed.outcome === `ok` &&
      resumed.issuedTruncates === truncates &&
      resumed.issuedEpochMoves === epochMoves &&
      fullSource &&
      newerFailure
    ) {
      reached?.(`resumed repair with newer failure`)
      // A request retained by truncate replay can fail after the new prefix
      // starts. Issue generation does not erase that later failure's debt.
      if (
        ledger.some(
          ({ outcome, failedAt, issuedTruncates }) =>
            outcome === `failed` &&
            failedAt > resumed.issuedAt &&
            issuedTruncates < resumed.issuedTruncates,
        ) &&
        ledger.every(
          ({ outcome, failedAt, issuedTruncates }) =>
            outcome !== `failed` ||
            failedAt <= resumed.issuedAt ||
            issuedTruncates !== resumed.issuedTruncates,
        )
      )
        reached?.(`resumed repair with older-generation failure`)
    }
    if (
      resumed?.resumedAfterEpochMove &&
      resumed.outcome === `ok` &&
      resumed.issuedTruncates === truncates &&
      resumed.issuedEpochMoves === epochMoves &&
      authoritative &&
      // A full-source read proves an obsolete step only when every installed
      // rank is finite: a head insert or an unexpressible boundary sends a
      // genuine replacement start's settlement to a full-source read too.
      // A later failure can require the same covering read under finite ranks.
      ((fullSource &&
        snapshot().every(({ value }) => Number.isFinite(value.rank)) &&
        !newerFailure) ||
        (options.orderBy !== undefined &&
          options.where === undefined &&
          options.minValues === undefined))
    ) {
      obsoleteStepViolation ??= `request ${resumed.index} resumed a repair continuation after its chain's epoch moved, and its settlement started the replacement (request ${request.index}): it was a step of the obsolete chain`
    }
    // One start per epoch: a chain step that reads its chain's start demand
    // again restarts the repair without new debt. Only new source input
    // since the start, an optimistic departure, a head insert, or a source
    // delete, can make that read return more (ARCHITECTURE.md, ordered
    // repair: a prefix, then a tie and refill per new boundary).
    if (
      request.chainStep &&
      request.chain !== undefined &&
      sameDemand(ledger[request.chain]!, request) &&
      lastSourceInputAt <= request.chain
    ) {
      restartViolation ??= `request ${request.index}, a step of repair chain ${request.chain}, read the chain's start demand again with no new source input since`
    }
    // A blocked release pass deferred a pending refill, and a later graph pass
    // resumed it: a refetch step of the same chain, in the same epoch, that
    // reads a demand the chain has not read. Only a staged or blocked
    // continuation issues such a step from a pass; a new start, or a restart
    // inside the chain, would read the chain's first prefix again.
    const afterBlockedReleasePass =
      deferredByReleasePass &&
      settlingRequest === undefined &&
      !settlingChainMember &&
      deferredByReleasePass.epochMoves === epochMoves &&
      deferredByReleasePass.truncates === truncates
    if (afterBlockedReleasePass) {
      // This prefix grows a successful bounded repair whose tie had already
      // settled at replay retirement. A later graph pass cannot turn that
      // owed refill into a cacheable acquisition.
      const prefixLimit = deferredByReleasePass?.repairPrefixLimit
      if (
        prefixLimit !== undefined &&
        options.orderBy !== undefined &&
        options.where === undefined &&
        options.minValues === undefined &&
        (options.limit ?? 0) > prefixLimit
      ) {
        reached?.(`release-pass-refill-revalidation`)
        if (options.refetch !== true)
          refillAuthorityViolation ??= `request ${request.index} grew the repair prefix after replay retirement without revalidation`
      }
      if (
        request.chainStep &&
        ledger.every(
          (other) =>
            other === request ||
            other.chain !== request.chain ||
            !sameDemand(other, request),
        )
      ) {
        reached?.(`release-pass-refill-resumed`)
      }
    }
    deferredByReleasePass = undefined
    // An issued request consumes an owed continuation. An ordinary page also
    // shows the chain finished, since none is issued while a repair runs.
    continuationOwed = false
    // One request at a time: a request issued while another is in flight
    // starts authority, or a start lies between them, so the older one is
    // superseded. The replay owns requests from before the truncate.
    if (!startsAuthority(request)) {
      const overlapped = ledger.find(
        (other) =>
          other !== request &&
          other.outcome === `inflight` &&
          other.index >= replayOwnedBefore &&
          ledger.every(
            (start) =>
              start.index <= other.index ||
              start.index >= request.index ||
              !startsAuthority(start),
          ),
      )
      if (overlapped) {
        concurrencyViolation ??= `request ${request.index} was issued while request ${overlapped.index} of the same authority was in flight`
      }
    }
    // The subscription throws while the request starts, so it acquires
    // nothing: the loader's own failure, with no lease to release.
    if (throwNextStart) {
      throwNextStart = false
      startThrows++
      if (explicitRetrying) startThrewDuringRetry = true
      // A recovery read that throws while the loader handles another failure.
      if (settlingFailure) startThrowsDuringFailure++
      request.outcome = `failed`
      request.released = true
      request.error = new Error(`request ${request.index} failed to start`)
      request.failedTruncates = truncates
      request.failedAt = ++clock
      throw request.error
    }
    const release = () => {
      if (disposed) {
        disposeViolation ??= `request ${request.index} was released after dispose`
      }
      // A full-source lease that covers the source stays held: its read
      // succeeded, or a successful replay reacquired its demand. Its own
      // transport failing later does not undo that coverage.
      if (
        request.fullSource &&
        !request.released &&
        (request.outcome === `ok` || request.replayed)
      ) {
        releaseViolation ??= `request ${request.index}, a full-source lease that covers the source, was released`
      }
      // Every acquisition is released at most once.
      if (request.released) {
        releaseViolation ??= `request ${request.index} was released twice`
      }
      // A pending truncate replay owns every demand the subscription holds.
      // A release is safe only when an explicit retry replaces the demand or
      // a held successful full-source lease covers it. The tracked current
      // replay leases below retain the stronger pending-replay obligation.
      const coveredBySource = ledger.some(
        (other) =>
          other.fullSource &&
          (other.outcome === `ok` || other.replayed) &&
          !other.released,
      )
      if (
        truncatePending &&
        !explicitRetrying &&
        (!coveredBySource ||
          (request.index >= replayOwnedBefore &&
            blockedReplayLeases.has(request)))
      ) {
        releaseViolation ??= `request ${request.index} was released while a truncate replay was pending`
      }
      // Every release the loader makes runs inside a release pass, which
      // blocks ordered refinement until it unwinds, except one: a stale
      // finite request that settles after its repair finished is released at
      // once, from its own settlement (ARCHITECTURE.md, ordered repair). The
      // driver sees that case directly: the request is the one it is
      // settling, it was issued before the current epoch, in this truncate
      // generation, and no full-source lease covers the source.
      const selfRelease =
        request === settlingRequest &&
        !request.authoritative &&
        request.issuedEpochMoves !== epochMoves &&
        request.issuedTruncates === truncates &&
        !coveredBySource
      request.released = true
      const invalidate = () => {
        if (!testCase.releaseInvalidates || releaseInvalidations > 0) return
        releaseInvalidations++
        reached?.(`release-invalidation`)
        if (testCase.releaseInvalidatesLate) {
          reached?.(`late-release-invalidation`)
        }
        repairOwed = true
        // The unload's writes are new graph input: a live-query Collection or
        // Effect graph loop runs its loaders again before it publishes.
        revision++
        loader.invalidateSourceOrdering()
        // Complete full-source coverage absorbs ordering invalidation
        // (ARCHITECTURE, authoritative work/debt coherence). Adapter live
        // updates keep that source complete, so it owes no replacement read.
        const covered = ledger.some(
          (other) =>
            other.fullSource &&
            (other.outcome === `ok` || other.replayed) &&
            !other.released,
        )
        if (!covered) {
          retirementInvalidation = { at: ++clock, truncates }
          if (answeringRepair && !explicitRetrying) releaseDuringAnswer = true
        }
      }
      if (!testCase.releaseInvalidatesLate) invalidate()
      if (testCase.releaseDisposes && !disposed) {
        disposed = true
        disposals++
        loader.dispose()
        invalidate()
        return
      }
      if (testCase.releaseReenters && !reentering) {
        // A release callback runs a graph pass while a repair continuation
        // is still owed: the state where a pass that issues nothing must not
        // be read as consuming that continuation.
        if (continuationOwed && selfRelease) unblockedReleasePasses++
        if (continuationOwed && !selfRelease) {
          reached?.(`release-pass-continuation`)
          deferredByReleasePass = { epochMoves, truncates }
          const settledTie = ledger.at(-1)
          const prefix =
            currentChain === undefined ? undefined : ledger[currentChain]
          if (
            settlingReplay &&
            !testCase.indexed &&
            testCase.needsMore &&
            prefix?.outcome === `ok` &&
            prefix.issuedTruncates === truncates &&
            prefix.issuedEpochMoves === epochMoves &&
            settledTie?.chain === prefix.index &&
            settledTie.outcome === `ok` &&
            tieValue(settledTie.options) !== undefined
          ) {
            deferredByReleasePass.repairPrefixLimit = prefix.options.limit
          }
        }
        reentering = true
        reentrantPasses++
        try {
          // The loader blocks ordered refinement until its release pass
          // unwinds (ARCHITECTURE.md, Ordered requests, continuation, and
          // recovery), so that pass consumes no owed continuation. The
          // refinement it asked for resumes on a later pass as the same chain.
          // The stale self-release runs no pass, so its graph pass is an
          // ordinary one.
          run(() => loader.loadMore(), selfRelease)
        } finally {
          reentering = false
        }
      }
      if (testCase.releaseTruncates && reentrantTruncates === 0) {
        reentrantTruncates++
        truncate()
      }
      invalidate()
      if (testCase.releaseFault && releaseFaults === 0) {
        releaseFaults++
        const failure = new Error(`release ${request.index} failed`)
        thrownReleases.push(failure)
        throw failure
      }
    }
    if (
      testCase.syncRepair &&
      method === `snapshot` &&
      options.refetch === true &&
      options.orderBy !== undefined &&
      options.where === undefined
    ) {
      syncRepairs++
      request.outcome = `ok`
      revision++
      const before = ledger.length
      const settling = settlingChainMember
      settlingChainMember = true
      try {
        answering.push(request)
        options.onLoadSubsetResult?.(true, acquisition, release)
      } finally {
        settlingChainMember = settling
      }
      if (ledger.length === before && request.issuedTruncates === truncates)
        continuationOwed = true
      return
    }
    if (invalidateNextPage && method === `limited` && !authoritative) {
      // The page's own delivery changes source order before it returns.
      invalidateNextPage = false
      invalidatingPages++
      repairOwed = true
      loader.invalidateSourceOrdering()
    }
    answering.push(request)
    options.onLoadSubsetResult?.(request.deferred.promise, acquisition, release)
  }
  // Installed rows in ascending rank. An unexpressible boundary makes the
  // last one NaN, which no cursor can express. A read applies a tie's
  // equality, a cursor (rows strictly after its start), and the limit, as
  // the subscription's ordered read does.
  const snapshot = (options?: LoadSubsetOptions) => {
    const tie = options === undefined ? undefined : tieValue(options)
    const after = options?.cursor && cursorStarts.get(options.cursor)
    return [
      ...headRows.map((row) => ({ type: `insert`, key: row.id, value: row })),
      ...Array.from({ length: testCase.snapshotRows }, (_, index) => ({
        type: `insert`,
        key: index + 1,
        value: {
          id: index + 1,
          rank:
            boundaryUnexpressible && index === testCase.snapshotRows - 1
              ? Number.NaN
              : index + 1,
        },
      })),
    ]
      .filter(
        ({ value }) =>
          (tie === undefined || value.rank === tie) &&
          (after === undefined || value.rank > (after as number)),
      )
      .slice(0, options?.limit)
  }
  const subscription = {
    readOrderedSnapshot: snapshot,
    setOrderByIndex: () => {},
    hasHeldSyncTransaction: false,
    get hasPendingTruncateReplacement() {
      return truncatePending
    },
    requestLimitedSnapshot: (options: RequestOptions) =>
      record(`limited`, options),
    requestSnapshot: (options: RequestOptions) => record(`snapshot`, options),
  } as unknown as CollectionSubscription
  const loader: OrderedSourceLoader = new OrderedSourceLoader(
    info,
    subscription,
    `row`,
    (result) => {
      // The loader reports a request's participant once the request returns;
      // nested requests issued meanwhile report first.
      const request = answering.pop()
      if (!(result instanceof Promise)) return
      participants.push(result.catch(observe))
      if (request) {
        participantOf.set(request, result)
        result.catch((reason: unknown) =>
          rejections.set(
            request,
            observeRejection ? observeRejection(reason) : reason,
          ),
        )
      }
    },
    () => testCase.retryTimer,
    () => revision,
    () => joinedPending,
  )
  // A window operation may resume through a public loadMore call from its
  // asynchronous continuation. Its retry still owns failed-demand retirement;
  // the permission is not confined to the initiating synchronous call stack.
  const loadMore = loader.loadMore.bind(loader)
  loader.loadMore = (
    windowOperationGeneration,
    continuesOrderedPrefixRepair = false,
  ) => {
    const previous = explicitRetrying
    explicitRetrying ||=
      windowOperationGeneration !== undefined && !continuesOrderedPrefixRepair
    try {
      return loadMore(windowOperationGeneration, continuesOrderedPrefixRepair)
    } finally {
      explicitRetrying = previous
    }
  }
  const invalidateSourceOrdering = loader.invalidateSourceOrdering.bind(loader)
  loader.invalidateSourceOrdering = () => {
    if (continuationOwed && currentChain !== undefined)
      epochMovesWithContinuation++
    epochMoves++
    invalidateSourceOrdering()
  }
  const flush = async () => {
    for (let turn = 0; turn < 6; turn++) await Promise.resolve()
  }
  let windowOperation = 0
  // Requests issued before the last truncate belong to its replay, which
  // reacquires and retires them; the leak, held, and strand laws judge only
  // later requests.
  let replayOwnedBefore = 0
  // A replay reacquires every acquisition the subscription still holds. When
  // one of them is a full-source demand, even a failed one, the successful
  // replay covers the source.
  // A covering replay is an authoritative success after every request issued
  // before it: the last ledger index at that point, plus a half. The
  // full-source leases it reacquired are its coverage and stay held.
  let replayAuthority = -1
  // Events in order, so a replay can be placed after a failure.
  let clock = 0
  let replaySettledAt = -1
  let replayCoverage = new Set<LedgerRequest>()
  // Requests begun inside replay join its barrier. Pre-truncate transports
  // may remain in flight because replay reacquires their logical demands.
  const currentReplayRequest = () =>
    ledger.find(
      (request) =>
        request.index >= replayOwnedBefore &&
        request.outcome === `inflight` &&
        !request.released,
    )
  const blockedReplayLeases = new Set<LedgerRequest>()
  const settleReplay = () => {
    if (currentReplayRequest()) return false
    if (continuationOwed) {
      replayContinuationHandoffs++
      reached?.(`deferred-refill`)
    }
    truncatePending = false
    replaySettledAt = ++clock
    for (const request of ledger) {
      if (
        !request.released &&
        (request.outcome !== `failed` || request.fullSource)
      ) {
        request.replayed = true
      }
    }
    replayCoverage = new Set(
      ledger.filter((request) => request.fullSource && !request.released),
    )
    if (replayCoverage.size > 0) replayAuthority = ledger.length - 0.5
    // Replay settlement is not a graph pass. It can finish retirement while
    // joined work still owns a staged continuation; only a pass consumes it.
    settlingReplay = true
    try {
      run(() => loader.settleFullSourceReplay(), false)
    } finally {
      settlingReplay = false
    }
    return true
  }
  let unexpressibleBoundaries = 0
  let joinedDeferrals = 0
  let ignoredReportsBeforeSettle = 0
  let ignoredReportsInsideFirstPage = 0
  let ignoredReportsOverFullSource = 0
  let ignoredReportsOverFallback = 0
  let repairedReportsOnOwnPage = 0
  let movedEndReports = 0
  let reportsPastWindow = 0
  let reportsAfterDispose = 0
  let unexpressibleEndReports = 0
  let reportsOwingRepair = 0
  let reportsDuringWork = 0
  // Steps that settle a request successfully, run a pass, report, or change
  // joined work. None of them owes a repair.
  const quietCommand = (command: AuthorityCommand) =>
    (command.type === `settle` && command.ok) ||
    command.type === `settleNewest` ||
    command.type === `pass` ||
    command.type === `report` ||
    command.type === `headInsert` ||
    // A window that shrinks shows only rows that were already proven.
    (command.type === `move` && command.delta === -1) ||
    command.type === `joinedBusy` ||
    command.type === `joinedIdle`
  // An unproven report whose pass pending joined work deferred: the ledger
  // index at the report and the window size it judged.
  let owedProof:
    { from: number; endRank: unknown; expressible: boolean } | undefined
  // The proof is a bounded repair or the tie of the page's end. With every
  // installed rank expressible, a full-source read is not a repair: the
  // bounded repair is available (ARCHITECTURE.md), and a full-source read is
  // the cost the report path avoids.
  const expectProofRequest = (
    from: number,
    endRank: unknown,
    expressible: boolean,
  ) => {
    const issued = ledger
      .slice(from)
      .some(
        ({ authoritative, fullSource, options }) =>
          (authoritative && (!fullSource || !expressible)) ||
          tieValue(options) === endRank,
      )
    if (!issued) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:1434`,
        new Error(
          `unproven report: a report over a first page that no row it read proves issued no bounded repair and no tie of its end`,
        ),
      )
    }
  }
  let truncates = 0
  let replayFailures = 0
  let optimisticDepartures = 0
  let sourceDeletes = 0
  let timerRetries = 0
  let shrinkingMoves = 0
  const run = (work: () => unknown, consumesContinuation = true) => {
    const before = ledger.length
    try {
      const result = work()
      if (result instanceof Promise) participants.push(result.catch(observe))
    } catch (error) {
      // A rejected request surfaces through its participant.
      observe(error)
    }
    // A pass that issues nothing consumed or finished an owed continuation,
    // unless joined work deferred it or a release pass blocked it.
    if (consumesContinuation && ledger.length === before && !joinedPending) {
      continuationOwed = false
    }
  }
  const inflight = () =>
    ledger.filter(({ outcome, hung }) => outcome === `inflight` && !hung)
  // A truncate resets the cursor; the subscription replays its loaded
  // subsets and holds ordinary loading until the replay settles.
  // A release callback can start a truncate, so read the flag through a call.
  const replayPending = () => truncatePending
  function truncate() {
    truncates++
    currentChain = undefined
    deferredByReleasePass = undefined
    // Reset discards any staged continuation. A later settlement may stage a
    // new one only for a request issued in this replay generation.
    if (continuationOwed) reached?.(`reset-continuation`)
    continuationOwed = false
    // A second truncate while a replay is pending, possibly one that failed.
    if (truncatePending) {
      stackedTruncates++
      if (replayFailedSinceTruncate) truncatesAfterFailedReplay++
    }
    replayFailedSinceTruncate = false
    loader.resetCursor()
    truncatePending = true
    replayOwnedBefore = ledger.length
    replayCoverage = new Set()
  }
  // An ordinary graph pass. The subscriber asks for more only while no
  // truncate replacement is pending.
  const graphPass = () => {
    if (!truncatePending) run(() => loader.loadMore())
  }
  const sentRows = new Map([[1, { id: 1, rank: 1 }]])
  const settle = async (request: LedgerRequest, ok: boolean) => {
    request.outcome = ok ? `ok` : `failed`
    if (!ok) {
      request.failedTruncates = truncates
      request.failedAt = ++clock
    }
    const chainMember = request.authoritative && !request.fullSource
    const before = ledger.length
    const snapshotAtSettlement = truncates
    const chain =
      request.chain === undefined ? undefined : ledger[request.chain]
    // A superseded finite answer can leave partial writes. When the
    // current bounded repair settles, it owes a covering read in this
    // settlement, before a separate graph pass can refine or publish.
    const owesCoveringRead =
      ok &&
      !joinedPending &&
      !truncatePending &&
      chain !== undefined &&
      chain.index === currentChain &&
      request.issuedTruncates === snapshotAtSettlement &&
      ledger.some(
        (older) =>
          older.index < chain.index &&
          older.outcome === `failed` &&
          older.superseded &&
          older.failedAt > chain.issuedAt &&
          older.issuedTruncates === snapshotAtSettlement,
      )
    settlingChainMember = chainMember
    settlingRequest = request
    if (ok) request.deferred.resolve()
    else {
      request.error = new Error(`request ${request.index} failed`)
      request.deferred.reject(request.error)
    }
    settlingFailure = !ok
    answeringRepair = ok && chainMember
    await flush()
    settlingRequest = undefined
    settlingFailure = false
    answeringRepair = false
    if (
      owesCoveringRead &&
      truncates === snapshotAtSettlement &&
      !disposed &&
      !truncatePending
    ) {
      coveringReadHandoffs++
      if (!ledger.slice(before).some(({ fullSource }) => fullSource)) {
        rejectAt(
          `covering read at repair settlement`,
          new Error(
            `The bounded repair settled without starting the covering read owed by the superseded failure`,
          ),
        )
      }
    }
    // The chain completed in this settlement when it issued no further step:
    // the release belonged to its completion-time retirement.
    if (releaseDuringAnswer) {
      releaseDuringAnswer = false
      if (ledger.slice(before).every(({ chainStep }) => !chainStep)) {
        reached?.(`completed-repair-release`)
      }
    }
    // A failed request's participant reports that request's own error; a
    // read the loader starts while handling it cannot replace it.
    if (!ok && participantOf.has(request)) {
      const reason = rejections.get(request)
      if (rejections.has(request)) {
        if (
          request.issuedTruncates === truncates &&
          !request.replayed &&
          !isDisposed()
        )
          requestErrorChecks++
        if (reason !== request.error) {
          identityViolation ??= `request ${request.index} failed with its own error, but its participant rejected with ${String(reason)}`
        }
      } else if (
        // A dead request's failure belongs to the replay, and one a replay
        // reacquired is absorbed by its coverage; any other live failure is
        // reported.
        request.issuedTruncates === truncates &&
        !request.replayed &&
        // Dispose resets the cursor too.
        !isDisposed()
      ) {
        identityViolation ??= `request ${request.index} failed, but its participant did not reject`
      }
    }
    settlingChainMember = false
    // An asynchronous settlement runs its continuation at once unless joined
    // work defers it; a settlement that issues nothing otherwise finished.
    if (
      chainMember &&
      request.issuedTruncates === truncates &&
      ok &&
      ledger.length === before &&
      joinedPending
    ) {
      continuationOwed = true
    }
  }
  // An authoritative read starts at a full-source read or a repair prefix;
  // the repair's tie and refill continue the same chain.
  function startsAuthority(request: LedgerRequest) {
    return (
      request.fullSource ||
      (request.authoritative &&
        !request.chainStep &&
        request.options.orderBy !== undefined &&
        request.options.where === undefined &&
        request.options.minValues === undefined)
    )
  }
  const lastAuthoritativeRead = () =>
    ledger.reduce(
      (last, request) =>
        startsAuthority(request) && request.outcome === `ok`
          ? request.index
          : last,
      -1,
    )
  const lastAuthoritativeSuccess = () =>
    Math.max(lastAuthoritativeRead(), replayAuthority)
  const checkHeld = (checkpoint: string) => {
    if (identityViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:1579`,
        new Error(`error identity ${checkpoint}: ${identityViolation}`),
      )
    }
    if (disposeViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:1582`,
        new Error(`dispose ${checkpoint}: ${disposeViolation}`),
      )
    }
    if (invariantViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:1585`,
        new Error(`invariant ${checkpoint}: ${invariantViolation}`),
      )
    }
    if (releaseViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:1588`,
        new Error(`release ${checkpoint}: ${releaseViolation}`),
      )
    }
    if (refillAuthorityViolation) {
      rejectAt(
        `repair refill after replay retirement`,
        new Error(refillAuthorityViolation),
      )
    }
    if (resetViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:1591`,
        new Error(`reset ${checkpoint}: ${resetViolation}`),
      )
    }
    if (unexpressibleTieViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:1594`,
        new Error(
          `unexpressible tie ${checkpoint}: ${unexpressibleTieViolation}`,
        ),
      )
    }
    if (obsoleteStepViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:obsolete-step`,
        new Error(`no obsolete step ${checkpoint}: ${obsoleteStepViolation}`),
      )
    }
    if (restartViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:restart`,
        new Error(`one start per epoch ${checkpoint}: ${restartViolation}`),
      )
    }
    if (concurrencyViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:1599`,
        new Error(
          `one request at a time ${checkpoint}: ${concurrencyViolation}`,
        ),
      )
    }
    // ARCHITECTURE.md requires finite retirement to await active replay,
    // even after a full-source transport succeeds. Remember those exact leases
    // across a newer truncate so completion cannot erase the release obligation.
    const authority = [...ledger]
      .reverse()
      .find((request) => request.authoritative && !request.released)
    if (truncatePending && currentReplayRequest() && authority) {
      for (const request of ledger) {
        if (
          request.index < replayOwnedBefore ||
          request.index >= authority.index ||
          request.fullSource ||
          request.released ||
          !(
            request.outcome === `ok` ||
            (request.outcome === `failed` && request.superseded)
          )
        )
          continue
        blockedReplayLeases.add(request)
        reached?.(
          request.outcome === `ok`
            ? `successful-finite-held-during-replay`
            : `failed-finite-held-during-replay`,
        )
      }
    }
    const coveredBlockedLeases = [...blockedReplayLeases].filter(
      (request) =>
        replayCoverage.size > 0 ||
        ledger.some(
          (later) =>
            later.fullSource &&
            later.outcome === `ok` &&
            later.index > request.index &&
            !later.released,
        ),
    )
    if (!isDisposed() && !truncatePending && coveredBlockedLeases.length > 0) {
      for (const request of coveredBlockedLeases) {
        if (!observeRelease(request.released, request)) {
          rejectAt(
            `finite retirement after replay`,
            new Error(
              `no leak: request ${request.index} is still held after replay completed`,
            ),
          )
        }
      }
      reached?.(`finite-retired-after-replay`)
    }
    // The latest successful repair prefix, if no later authoritative read
    // has succeeded, must still be held.
    const repair = [...ledger]
      .reverse()
      .find(
        (request) =>
          startsAuthority(request) &&
          !request.fullSource &&
          request.outcome === `ok`,
      )
    if (
      !repair ||
      repair.index < replayOwnedBefore ||
      lastAuthoritativeSuccess() > repair.index
    )
      return
    // Every successful acquisition of that chain stays held: its prefix,
    // ties, and refills (ARCHITECTURE.md: only the new repair acquisitions
    // remain, and a larger prefix does not retire ties or cursor suffixes).
    // A prefix read issued after a prefix member covers that member's rows
    // still inside the window when it reaches as far; it may retire it. One
    // issued before it proves no current coverage and may not.
    const isPrefix = (request: LedgerRequest) =>
      request.options.orderBy !== undefined &&
      request.options.where === undefined &&
      request.options.minValues === undefined
    for (const member of ledger) {
      if (
        member.chain !== repair.index ||
        member.outcome !== `ok` ||
        !member.released
      )
        continue
      // Only a prefix at least as long retires a prefix member: a smaller
      // later prefix that still reaches the window does not hold the
      // member's other rows (ARCHITECTURE.md: a successful larger prefix
      // retires settled smaller prefix acquisitions).
      const coveredByLaterPrefix =
        isPrefix(member) &&
        ledger.some(
          (request) =>
            request.index > member.index &&
            (request.outcome === `ok` || request.replayed) &&
            isPrefix(request) &&
            (request.options.limit ?? 0) >= (member.options.limit ?? 0),
        )
      if (coveredByLaterPrefix) continue
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:1638`,
        new Error(
          member === repair
            ? `held ${checkpoint}: request ${repair.index}, a successful repair prefix, was released before a later authoritative read succeeded`
            : `held ${checkpoint}: request ${member.index}, a successful acquisition of repair chain ${repair.index}, was released before a later authoritative read succeeded`,
        ),
      )
    }
  }
  const drain = async () => {
    joinedPending = false
    for (let round = 0; round < 40; round++) {
      // A release during the drain can start a truncate of its own.
      // A replay publishes only after every acquisition started inside its
      // attempt settles (ARCHITECTURE.md, Replay participants), so the drain
      // settles those first, as the real subscription waits for them.
      const attempt = inflight().find(
        (request) => request.index >= replayOwnedBefore,
      )
      if (truncatePending && attempt) {
        await settle(attempt, true)
        checkHeld(`after the drain settles request ${attempt.index}`)
        continue
      }
      if (truncatePending) {
        const blocked = currentReplayRequest()
        if (!settleReplay()) {
          if (blocked?.hung && !blocked.authoritative)
            reached?.(`hung-finite-replay-participant`)
          return
        }
        // Replay retirement can release leases that a later read in this
        // drain covers, so the held law is checked at each drain event.
        checkHeld(`after the drain's replay settles`)
        if (replayPending()) continue
      }
      const next = inflight()[0]
      if (next) {
        await settle(next, true)
        checkHeld(`after the drain settles request ${next.index}`)
        continue
      }
      const before = ledger.length
      const inputBefore = revision
      graphPass()
      await flush()
      if (
        ledger.length === before &&
        revision === inputBefore &&
        inflight().length === 0 &&
        !truncatePending
      )
        return
    }
    rejectAt(
      `ordered-source-loader-state-oracle.test.ts:1665`,
      new Error(`the loader did not reach a fixed point`),
    )
  }
  const ownFailureSince = (index: number) =>
    ledger.some(
      (request) =>
        request.index > index &&
        request.outcome === `failed` &&
        (request.authoritative || !request.superseded),
    )
  let staleSettlementsAfterRepair = 0
  let supersededFailuresAfterRepair = 0
  let checkedStrandPremises = 0
  let deferredStrandShapes = 0
  // A release that throws is an adapter bug, which the loader reports
  // uncaught from a microtask without changing any result. Each one is
  // reported once, and no other error escapes that way.
  const thrownReleases: Array<Error> = []
  const uncaught = captureMicrotaskErrors()
  if (testCase.retryTimer) {
    vi.useFakeTimers({ toFake: [`setTimeout`, `clearTimeout`] })
  }
  try {
    run(() => loader.start())
    await flush()
    if (testCase.settledFirst && ledger[0]) await settle(ledger[0], true)
    for (const [step, command] of testCase.history.entries()) {
      // An event outside the quiet set, such as a truncate, a failure, a
      // move, or a disposal, can change or end what a deferred report owes.
      if (owedProof && !quietCommand(command)) owedProof = undefined
      switch (command.type) {
        case `settle`: {
          const open = inflight()
          if (open.length === 0) break
          const request = open[command.pick % open.length]!
          if (
            request.superseded &&
            lastAuthoritativeSuccess() > request.index
          ) {
            if (command.ok) staleSettlementsAfterRepair++
            else supersededFailuresAfterRepair++
          }
          await settle(request, command.ok)
          break
        }
        case `settleNewest`: {
          const request = inflight().at(-1)
          if (request) await settle(request, true)
          break
        }
        case `failOldest`: {
          const request = inflight()[0]
          if (!request) break
          if (
            request.superseded &&
            lastAuthoritativeSuccess() > request.index
          ) {
            supersededFailuresAfterRepair++
          }
          await settle(request, false)
          break
        }
        // An invalidation whose reaction is deferred, as pending joined work
        // or a later graph run defers it, while the oldest in-flight request
        // fails before the loader reacts.
        case `invalidateThenFailOldest`: {
          repairOwed = true
          loader.invalidateSourceOrdering()
          const request = inflight()[0]
          if (!request) break
          if (
            request.superseded &&
            inflight().every((open) => open === request || !open.authoritative)
          ) {
            deferredStrandShapes++
          }
          await settle(request, false)
          break
        }
        case `invalidate`:
          repairOwed = true
          loader.invalidateSourceOrdering()
          if (command.react) graphPass()
          await flush()
          break
        case `report`: {
          // The premises come from the case and the ledger alone.
          const quiet =
            !testCase.releaseFault &&
            !testCase.releaseReenters &&
            !testCase.releaseTruncates &&
            !testCase.releaseDisposes &&
            !testCase.releaseInvalidates &&
            !boundaryUnexpressible &&
            testCase.history.slice(0, step).every(quietCommand) &&
            ledger.every(({ outcome }) => outcome !== `failed`)
          const windowSize = testCase.offset + info.limit
          const [first, ...later] = ledger
          const beforeSettle = ledger.every(({ outcome }) => outcome !== `ok`)
          // The page's end is the installed row at the window's last position.
          const ranks = snapshot().map(({ value }) => value.rank)
          const endRank = ranks[windowSize - 1]
          const expressible = ranks.every((rank) => Number.isFinite(rank))
          // The loader's coverage is its own first page with only tie
          // requests after it.
          const ownFirstPage =
            !testCase.requiresFullSource &&
            !testCase.needsMore &&
            ranks.length > windowSize &&
            first !== undefined &&
            first.outcome === `ok` &&
            !first.authoritative &&
            first.options.orderBy !== undefined &&
            first.options.where === undefined &&
            first.options.cursor === undefined &&
            first.options.minValues === undefined &&
            (first.options.limit ?? 0) >= windowSize &&
            later.every(
              ({ options, outcome, authoritative }) =>
                outcome === `ok` &&
                !authoritative &&
                options.where !== undefined &&
                options.cursor === undefined &&
                options.orderBy === undefined,
            )
          // A row past the page proves the source's next row only when the
          // page read it, or when it ties with the page's end and the loader
          // read that tie. Any other installed row can come from another
          // request, so it proves nothing, and neither does a tie of an older
          // end that a head insert moved.
          const insideFirstPage =
            ownFirstPage &&
            ((first.options.limit ?? 0) > windowSize ||
              later.some(({ options }) => tieValue(options) === endRank))
          if (ownFirstPage && (first.options.limit ?? 0) > windowSize) {
            reportsPastWindow++
          }
          if (
            ownFirstPage &&
            later.some(({ options }) => tieValue(options) !== undefined) &&
            !insideFirstPage
          ) {
            movedEndReports++
          }
          // Coverage is a held full-source read since the last truncate. It
          // owes nothing whatever came before, so this premise needs no quiet
          // history.
          const coversSource =
            !replayPending() &&
            !isDisposed() &&
            ledger.some(
              ({ fullSource, outcome, released, issuedTruncates }) =>
                fullSource &&
                outcome === `ok` &&
                !released &&
                issuedTruncates === truncates,
            )
          if (isDisposed()) reportsAfterDispose++
          if (
            ownFirstPage &&
            typeof endRank === `number` &&
            !Number.isFinite(endRank)
          ) {
            unexpressibleEndReports++
          }
          const owesRepair =
            repairOwed && !replayPending() && !isDisposed() && command.react
          if (owesRepair) reportsOwingRepair++
          if (
            ledger.some(
              ({ outcome, authoritative, hung }) =>
                outcome === `inflight` && authoritative && !hung,
            )
          ) {
            reportsDuringWork++
          }
          const before = ledger.length
          loader.revalidateLoadedCoverage()
          if (command.react) graphPass()
          await flush()
          // A report while a repair is owed repairs instead: no tie or page
          // comes before the repair's prefix.
          const firstIssued = ledger[before]
          if (owesRepair && firstIssued && !firstIssued.authoritative) {
            rejectAt(
              `ordered-source-loader-state-oracle.test.ts:1848`,
              new Error(
                `owed repair: request ${firstIssued.index}, an ordinary read, came before the repair a report owed`,
              ),
            )
          }
          // A report the loader cannot prove covers nothing it could change
          // owes a repair, which its next pass starts, or a tie request for
          // the page's end, which completes the proof. Pending joined work
          // defers ordinary loading, so the pass that runs when that work
          // finishes owes the request instead.
          if (
            command.react &&
            quiet &&
            !beforeSettle &&
            ownFirstPage &&
            !insideFirstPage
          ) {
            if (joinedPending && testCase.joined) {
              owedProof = { from: before, endRank, expressible }
            } else {
              expectProofRequest(before, endRank, expressible)
              repairedReportsOnOwnPage++
            }
          }
          if (quiet && beforeSettle) {
            const issued = ledger
              .slice(before)
              .find(({ authoritative }) => authoritative)
            if (issued) {
              rejectAt(
                `ordered-source-loader-state-oracle.test.ts:1876`,
                new Error(
                  `ignored report: request ${issued.index} re-read the source for a report that covers nothing it could change`,
                ),
              )
            }
            ignoredReportsBeforeSettle++
          } else if ((quiet && insideFirstPage) || coversSource) {
            // The loader ignores the report, so it reads nothing for it.
            const issued = ledger[before]
            if (issued) {
              rejectAt(
                `ordered-source-loader-state-oracle.test.ts:1885`,
                new Error(
                  `ignored report: request ${issued.index} was read for a report over coverage that ${coversSource ? `a full-source read` : `the loader's own first page`} proves`,
                ),
              )
            }
            if (!coversSource) ignoredReportsInsideFirstPage++
            else if (testCase.requiresFullSource) ignoredReportsOverFullSource++
            // A paged loader whose boundary fell back to a full-source read.
            else ignoredReportsOverFallback++
          }
          break
        }
        // A refetch delivered a row that sorts before every installed row.
        case `headInsert`: {
          lastSourceInputAt = ledger.length
          // One `-Infinity` row at most: a second would tie with it, which
          // the fake's subtraction order cannot compare.
          const unexpressible =
            command.unexpressible === true &&
            headRows.every(({ rank }) => Number.isFinite(rank))
          const row = {
            id: 1001 + headRows.length,
            rank: unexpressible
              ? Number.NEGATIVE_INFINITY
              : -1 -
                headRows.filter(({ rank }) => Number.isFinite(rank)).length,
          }
          headRows.push(row)
          headRows.sort((left, right) =>
            left.rank === right.rank ? 0 : left.rank < right.rank ? -1 : 1,
          )
          loader.onSourceChanges(
            [{ type: `insert`, key: row.id, value: row }],
            sentRows,
            () => false,
          )
          sentRows.set(row.id, row)
          graphPass()
          await flush()
          break
        }
        case `pass`:
          graphPass()
          await flush()
          break
        case `syncInvalidatingPage`:
          invalidateNextPage = true
          graphPass()
          await flush()
          break
        case `move`: {
          const limit = Math.max(1, Math.min(info.limit + command.delta, 3))
          if (limit < info.limit) shrinkingMoves++
          info.limit = limit
          explicitRetrying = true
          run(() => loader.loadMore(++windowOperation))
          explicitRetrying = false
          await flush()
          break
        }
        // The last installed row's order value becomes unexpressible, or
        // expressible again; the source delivers it as an order change.
        case `unexpressibleBoundary`:
          boundaryUnexpressible = !boundaryUnexpressible
          if (boundaryUnexpressible) unexpressibleBoundaries++
          repairOwed = true
          loader.invalidateSourceOrdering()
          graphPass()
          await flush()
          break
        case `joinedBusy`:
          joinedPending = true
          break
        // Joined work finishes; the subscriber runs the deferred pass.
        case `joinedIdle`:
          if (joinedPending && testCase.joined) joinedDeferrals++
          joinedPending = false
          graphPass()
          await flush()
          if (owedProof) {
            expectProofRequest(
              owedProof.from,
              owedProof.endRank,
              owedProof.expressible,
            )
            owedProof = undefined
            repairedReportsOnOwnPage++
          }
          break
        case `truncate`:
          truncate()
          break
        case `replaySucceeds`: {
          if (!replayPending()) break
          // Answer acquisitions that joined replay before reporting success,
          // including any continuation those answers start. Keep the same
          // per-request held-law checkpoint that the drain uses.
          for (let round = 0; ; round++) {
            const request = currentReplayRequest()
            if (!request || request.hung) break
            reached?.(`current-acquisition-before-replay-success`)
            if (round === 40)
              rejectAt(
                `replay acquisition fixed point`,
                new Error(`replay acquisitions did not reach a fixed point`),
              )
            await settle(request, true)
            checkHeld(`before replay completes after request ${request.index}`)
          }
          settleReplay()
          graphPass()
          await flush()
          break
        }
        case `replayFails`:
          if (replayPending()) {
            replayFailures++
            replayFailedSinceTruncate = true
          }
          break
        // An optimistic overlay hides the window's row, so the loader must
        // refill it from the source.
        case `optimisticDeparture`:
          lastSourceInputAt = ledger.length
          optimisticDepartures++
          loader.onSourceChanges(
            [{ type: `delete`, key: 1, value: { id: 1, rank: 1 } }],
            sentRows,
            () => true,
          )
          graphPass()
          await flush()
          break
        case `sourceDelete`:
          lastSourceInputAt = ledger.length
          repairOwed = true
          sourceDeletes++
          loader.onSourceChanges(
            [{ type: `delete`, key: 1, value: { id: 1, rank: 1 } }],
            sentRows,
            () => false,
          )
          if (command.react) graphPass()
          await flush()
          break
        case `startThrows`:
          throwNextStart = true
          break
        // A superseded request fails (the oldest, if none is), and the read
        // the loader starts to recover it throws while it starts.
        case `failOldestThrowingRecovery`: {
          const open = inflight()
          const request = open.find(({ superseded }) => superseded) ?? open[0]
          if (!request) break
          throwNextStart = true
          await settle(request, false)
          throwNextStart = false
          break
        }
        case `dispose`:
          if (!disposed) {
            disposed = true
            disposals++
            loader.dispose()
          }
          break
        // The provider never answers the selected open request.
        case `hang`: {
          const open = inflight()
          const request = command.newest ? open.at(-1) : open[0]
          if (request) {
            request.hung = true
            hungRequests++
          }
          break
        }
        case `timer`: {
          if (!testCase.retryTimer) break
          const before = ledger.length
          await vi.advanceTimersByTimeAsync(60_000)
          await flush()
          if (ledger.length > before) timerRetries++
          break
        }
      }
      checkHeld(`after step ${step}`)
    }
    await drain()
    checkHeld(`after the drain`)
    // A disposed loader owes nothing more; the drain above settled what it
    // had issued, and the dispose law has judged those settlements.
    if (!disposed) {
      const lastFull = ledger.reduce(
        (last, request) =>
          request.fullSource && request.outcome === `ok` ? request.index : last,
        -1,
      )
      // Each superseded failure is checked against the full-source reads issued
      // before it. When no own failure happened since the last of those, the
      // failure law does not excuse a block, so a later full-source read must
      // have recovered it.
      for (const failed of ledger.filter(
        (request) =>
          request.outcome === `failed` &&
          request.superseded &&
          request.index >= replayOwnedBefore,
      )) {
        const base = ledger.reduce(
          (last, request) =>
            request.fullSource &&
            request.outcome === `ok` &&
            request.index < failed.index
              ? request.index
              : last,
          -1,
        )
        if (ownFailureSince(base)) continue
        checkedStrandPremises++
        // A recovery read that the provider never answers still started, and a
        // hung repair still owes the full-source read it restarts as.
        const recovered = ledger.some(
          (request) =>
            (request.fullSource &&
              request.index > failed.index &&
              request.outcome === `ok`) ||
            (request.hung && request.authoritative),
        )
        if (!recovered) {
          rejectAt(
            `ordered-source-loader-state-oracle.test.ts:2092`,
            new Error(
              `no strand: superseded request ${failed.index} failed, and no full-source read recovered it without an explicit retry`,
            ),
          )
        }
      }
      if (!replayPending() && ownFailureSince(lastFull)) {
        // A retry whose release callback throws reports that error; the next
        // explicit retry recovers (the failed-release contract above).
        // A retry whose request throws while it starts is the loader's own
        // failure again, so the next explicit retry recovers it.
        for (let attempt = 0; attempt < 3; attempt++) {
          const before = ledger.length
          startThrewDuringRetry = false
          explicitRetrying = true
          run(() => loader.loadMore(++windowOperation))
          explicitRetrying = false
          await flush()
          if (ledger.length > before && !retryStartThrew()) break
        }
        await drain()
        checkHeld(`after the explicit retry`)
      }
      const authority = lastAuthoritativeSuccess()
      const leaked = ledger.filter(
        (request) =>
          request.outcome === `ok` &&
          !observeRelease(request.released, request) &&
          request.index >= replayOwnedBefore &&
          !replayCoverage.has(request) &&
          request.index < authority,
      )
      // A chain left unfinished by a hung request has not retired anything yet.
      const unfinishedChain = ledger.some(
        (request) =>
          request.hung && request.authoritative && request.index > authority,
      )
      // Retirement waits for replay completion, even when the latest transport
      // succeeded. A release during retry can also dispose the loader.
      if (
        !isDisposed() &&
        !replayPending() &&
        authority >= 0 &&
        !unfinishedChain &&
        leaked.length > 0
      ) {
        rejectAt(
          `ordered-source-loader-state-oracle.test.ts:2135`,
          new Error(
            `no leak: requests ${JSON.stringify(leaked.map(({ index }) => index))} are still held after authoritative request ${authority} succeeded`,
          ),
        )
      }
      // A superseded request's failure owes only a full-source read; once one
      // issued after it succeeds, or a covering replay settles after it, its
      // lease is retired without a retry.
      const heldFailures = ledger.filter(
        (failed) =>
          failed.outcome === `failed` &&
          failed.superseded &&
          !failed.released &&
          // A covering replay that settles after a live failure retires its
          // superseded lease, even one issued before the truncate.
          ((replayAuthority > failed.index &&
            failed.failedTruncates === failed.issuedTruncates &&
            replaySettledAt > failed.failedAt) ||
            (failed.index >= replayOwnedBefore &&
              ledger.some(
                (request) =>
                  request.fullSource &&
                  request.index > failed.index &&
                  request.outcome === `ok`,
              ))),
      )
      if (!isDisposed() && !replayPending() && heldFailures.length > 0) {
        rejectAt(
          `ordered-source-loader-state-oracle.test.ts:2161`,
          new Error(
            `no leak: superseded failed requests ${JSON.stringify(heldFailures.map(({ index }) => index))} are still held after a full-source read recovered them`,
          ),
        )
      }
      // Progress: once loading is quiet, an invalidation and an ordinary pass
      // issue a read, unless a full-source read covers the source.
      const lastRead = lastAuthoritativeRead()
      const coveredByFullSource =
        replayCoverage.size > 0 ||
        (lastRead >= 0 && ledger[lastRead]!.fullSource)
      // The loader has no request timeout, so a hung authoritative request may
      // hold its work slot. A hung finite request must not block the repair.
      const hungAuthority = ledger.some(
        (request) => request.hung && request.authoritative,
      )
      // Reset/replay, full-source coverage, an unanswered authoritative read,
      // and disposal have their own obligations above. Only a live finite
      // repair still owing the callback's epoch requires a newer start here.
      // Own failures have now received their explicit retry.
      if (
        retirementInvalidation &&
        retirementInvalidation.truncates === truncates &&
        !coveredByFullSource &&
        !hungAuthority &&
        !replayPending() &&
        !isDisposed()
      ) {
        checkRetirementProgress(
          retirementInvalidation.at,
          ledger.filter(startsAuthority).map(({ issuedAt }) => issuedAt),
        )
      }
      if (
        !coveredByFullSource &&
        !hungAuthority &&
        !replayPending() &&
        !isDisposed()
      ) {
        if (
          ledger.some(
            (request) =>
              request.hung &&
              !request.authoritative &&
              request.replayed &&
              request.issuedTruncates > 0 &&
              request.issuedTruncates < truncates,
          )
        )
          reached?.(`replacement-after-hung-finite-participant`)
        const before = ledger.length
        loader.invalidateSourceOrdering()
        graphPass()
        await flush()
        if (ledger.length === before) {
          rejectAt(
            `ordered-source-loader-state-oracle.test.ts:2199`,
            new Error(
              `progress: an invalidation after the drain issued no request`,
            ),
          )
        }
        // Cost: a full-source read is very expensive, so a repair avoids one
        // whenever a bounded read is available (ARCHITECTURE.md). That holds
        // after a settled request in this incarnation, for a plan that does
        // not need the full source, with an expressible boundary. An
        // unindexed window that still needs rows grows its prefix instead
        // (ARCHITECTURE.md, "an underfilled unindexed prefix grows"). One
        // repair is then one chain per ordering epoch and source snapshot:
        // a prefix, then a tie and refill per boundary. Truncate replaces the
        // source snapshot and discards the cursor (ARCHITECTURE.md, Ordered
        // requests, continuation, and recovery). A chain issues at most one
        // prefix plus two requests per installed row in each snapshot.
        await drain()
        const repair = ledger.slice(before)
        const boundedRepair =
          !testCase.requiresFullSource &&
          // Every installed rank is expressible, so no boundary needs the
          // full-source fallback.
          snapshot().every(({ value }) => Number.isFinite(value.rank)) &&
          repair.every(({ outcome }) => outcome === `ok`) &&
          ledger.some(
            (request) =>
              request.outcome === `ok` &&
              !request.fullSource &&
              request.issuedTruncates === truncates,
          )
        if (boundedRepair) {
          costChecks++
          const fullRead = repair.find(({ fullSource }) => fullSource)
          if (fullRead) {
            rejectAt(
              `ordered-source-loader-state-oracle.test.ts:2231`,
              new Error(
                `cost: request ${fullRead.index} read the full source although a bounded repair was available`,
              ),
            )
          }
          const readsByAuthority = new Map<string, Set<string>>()
          const snapshotsRead = new Set<number>()
          // The fake installs the same number of rows on either side of a
          // truncate during this drain.
          const maximum = 1 + 2 * snapshot().length
          for (const request of repair) {
            if (!request.authoritative) continue
            snapshotsRead.add(request.issuedTruncates)
            const costScope = JSON.stringify([
              request.issuedEpochMoves,
              request.issuedTruncates,
            ])
            const reads = readsByAuthority.get(costScope) ?? new Set<string>()
            readsByAuthority.set(costScope, reads)
            const { options } = request
            const read = JSON.stringify([
              options.limit,
              tieValue(options),
              options.minValues,
            ])
            if (reads.has(read)) {
              rejectAt(
                `ordered-source-loader-state-oracle.test.ts:2258`,
                new Error(
                  `cost: repeated the read ${read} in one ordering epoch and source snapshot ${costScope}`,
                ),
              )
            }
            reads.add(read)
            if (reads.size > maximum) {
              rejectAt(
                `ordered-source-loader-state-oracle.test.ts:2240`,
                new Error(
                  `cost: issued more than ${maximum} authoritative reads in one ordering epoch and source snapshot ${costScope}`,
                ),
              )
            }
          }
          if (snapshotsRead.size > 1) costChecksAcrossTruncate++
        }
      }
    }
    await flush()
    if (
      uncaught.errors.length !== thrownReleases.length ||
      uncaught.errors.some((error, index) => error !== thrownReleases[index])
    ) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:2271`,
        new Error(
          `uncaught release reports: expected each throwing release once, got ${uncaught.errors.map(String).join(`, `)}`,
        ),
      )
    }
  } finally {
    loader.dispose()
    for (const request of ledger) request.deferred.resolve()
    await Promise.allSettled(participants)
    if (testCase.retryTimer) vi.useRealTimers()
    uncaught.restore()
  }
  return {
    supersededFailures: ledger.filter(
      (request) => request.superseded && request.outcome === `failed`,
    ).length,
    supersededFailuresAfterRepair,
    checkedStrandPremises,
    coveringReadHandoffs,
    staleSettlementsAfterRepair,
    deferredStrandShapes,
    releaseFaults,
    syncRepairs,
    invalidatingPages,
    unexpressibleBoundaries,
    joinedDeferrals,
    ignoredReportsBeforeSettle,
    ignoredReportsInsideFirstPage,
    ignoredReportsOverFullSource,
    ignoredReportsOverFallback,
    repairedReportsOnOwnPage,
    movedEndReports,
    reportsPastWindow,
    reportsAfterDispose,
    unexpressibleEndReports,
    reportsOwingRepair,
    reportsDuringWork,
    truncates,
    replayFailures,
    optimisticDepartures,
    sourceDeletes,
    timerRetries,
    shrinkingMoves,
    reentrantTruncates,
    stackedTruncates,
    truncatesAfterFailedReplay,
    reentrantPasses,
    disposals,
    startThrows,
    startThrowsDuringFailure,
    costChecks,
    costChecksAcrossTruncate,
    hungRequests,
    offsetWindows: testCase.offset > 0 && ledger.length > 0 ? 1 : 0,
    releaseInvalidations,
    unblockedReleasePasses,
    epochMovesWithContinuation,
    retirementSuccessorChains: ledger.filter(
      (request) =>
        startsAuthority(request) &&
        request.issuedAt >
          (retirementInvalidation?.at ?? Number.POSITIVE_INFINITY),
    ).length,
    replayContinuationHandoffs,
    requestErrorChecks,
  }
}

// The scenario flags of the later dimensions, at their ordinary values.
const ordinaryScenario = {
  requiresFullSource: false,
  joined: false,
  snapshotRows: 1,
  needsMore: true,
  retryTimer: false,
  releaseTruncates: false,
  offset: 0,
  releaseReenters: false,
  releaseDisposes: false,
} as const

const authorityProperty = `ordered-loader.request-authority`

type AuthorityRegression = { label: string; testCase: AuthorityCase }

// The authority law is checked by checkAuthorityCase: it runs one generated or
// replayed history through the real loader and compares each observation with
// the request ledger. The grammar is authorityCaseArbitrary, which the campaigns
// and the calibration witnesses below read for coverage.

describe(`Ordered source request authority`, () => {
  // Checker calibration changes only the recorded participant reason. Every
  // case first executes the same legal current-failure history unmodified.
  // Neither cleanup timing nor error text grants another value authority to
  // replace that failure. The existing generated authority grammar contains
  // these indexed/full-source, width, and throwing-release dimensions too.
  const substitutionAxes = [false, true].flatMap((indexed) =>
    ([1, 2] as const).flatMap((limit) =>
      [false, true].flatMap((releaseFault) =>
        [false, true].map((requiresFullSource) => ({
          indexed,
          limit,
          releaseFault,
          requiresFullSource,
        })),
      ),
    ),
  )
  async function runSubstitutedParticipantErrors(
    axes: (typeof substitutionAxes)[number],
  ): Promise<void> {
    const testCase: AuthorityCase = {
      ...ordinaryScenario,
      ...axes,
      settledFirst: false,
      syncRepair: false,
      history: [{ type: `settle`, pick: 0, ok: false }],
    }
    const genuine = await checkAuthorityCase(testCase)
    if (axes.releaseFault) expect(genuine.releaseFaults).toBeGreaterThan(0)
    for (const replacement of [
      new Error(`release 0 failed`),
      new Error(`another request failed`),
      `release non-Error failure`,
    ]) {
      let substitutions = 0
      try {
        await expect(
          checkAuthorityCase(testCase, undefined, () => {
            substitutions++
            return replacement
          }),
        ).rejects.toThrow(`error identity`)
      } finally {
        expect(substitutions).toBeGreaterThan(0)
      }
    }
  }
  oracleProperty({
    id: `ordered-loader.request-authority-substitution`,
    law: {
      statement: `Neither cleanup timing nor error text grants another value authority to replace a current request failure.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
      limits: `One legal current-failure history over the indexed/full-source, width, throwing-release, and full-source-requirement axes, each with three substituted participant reasons.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
    ],
    histories: substitutionAxes,
    label: (axes) =>
      `rejects substituted participant errors across current failures: ${JSON.stringify(axes)}`,
    resolve: (axes) => ({ axes }),
    model: (plan, observations) => recordedComparison(plan, observations),
    driver: (plan, observe) =>
      observeComparison(plan, observe, () =>
        runSubstitutedParticipantErrors(plan.axes),
      ),
    check: (_plan, _observations, verdict) => verdict,
  })

  // The model's strand trace: a repair supersedes the in-flight tie and
  // finishes; a newer invalidation's reaction is deferred; the old tie fails.
  const supersededTieRegression: AuthorityRegression = {
    label: `recovers a superseded tie that fails after its repair finished (generated campaign replay)`,
    testCase: {
      indexed: true,
      limit: 1,
      settledFirst: false,
      releaseFault: false,
      syncRepair: false,
      ...ordinaryScenario,
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `invalidate`, react: true },
        { type: `settle`, pick: 1, ok: true },
        { type: `settle`, pick: 1, ok: true },
        { type: `settle`, pick: 1, ok: true },
        { type: `invalidate`, react: false },
        { type: `settle`, pick: 0, ok: false },
      ],
    },
  }

  // Traces the generated campaign found, kept as fixed regressions. Each ran
  // through the same laws and failed before its repair:
  // - a release callback throws while a repair finishes, a superseded tie
  //   fails, and an explicit window move resumes the repair (a throwing
  //   release unwound the chain mid-step, so nothing resumed it);
  // - a repair answers at once while an older tie is still in flight (the
  //   repair waited behind the superseded request, so nothing resumed it);
  // - a page's own delivery invalidates ordering (it counted as current, so
  //   its tie ran in the new epoch and was never retired);
  // - a repair prefix still in flight when a truncate replay finishes its
  //   chain and a newer invalidation starts the replacement (it took the
  //   replacement's chain tag when it settled, so nothing retired it);
  // - a replay after an explicit retry whose release throws (the replay
  //   counted the released full-source read as complete coverage, so later
  //   invalidations issued nothing);
  // - a repair tie from before a truncate that fails during the next repair
  //   (the dead failure dropped the new chain's staged step, so nothing
  //   resumed it);
  // - the same fixed trace, once one request at a time was checked (the
  //   replaced chain's prefix counted as current and issued a tie beside the
  //   replacement's prefix).
  // - a repair prefix that settles after full-source coverage completed (a
  //   chain request skipped the full-coverage retirement, so it stayed held).
  // - a full-source transport that fails after a replay covered the source
  //   (complete coverage became an own failure, so a window move released
  //   the covering lease and read the source again);
  // - a repair prefix that fails after a replay finished its chain (the
  //   failure counted as the loader's own; the transition table rejected it);
  // - a backoff retry whose first release starts a truncate (the release pass
  //   kept going and released the failed demand the replay owned).
  // - a release that runs the graph during another request's settlement (the
  //   pass issued a page, and the settling request then issued its tie);
  // - a superseded failure before a truncate whose replay covers the source
  //   (only a full-source read retired superseded failed leases, so the
  //   replay left one held until a window move that an Effect never makes);
  // - a superseded failure whose recovery read throws while it starts (the
  //   start error replaced the request's own error in its participant);
  // A superseded page that fails before a covering replay settles reaches
  // the failed-lease law through a replay, which the campaigns rarely do.
  // Four fixed regressions keep traces that first failed the generated
  // campaign's own model: a chain step it took for a chain start (an optimistic
  // refill, a shrunk window's prefix deferred by joined work, and two refills
  // deferred across a release pass during replay retirement).
  const campaignRegressions: Array<AuthorityRegression> = (
    [
      {
        name: `a throwing release during a window move that resumes a repair`,
        testCase: {
          indexed: true,
          limit: 1,
          settledFirst: true,
          releaseFault: true,
          syncRepair: true,
          ...ordinaryScenario,
          history: [
            { type: `invalidate`, react: true },
            { type: `invalidateThenFailOldest` },
            { type: `move`, delta: 0 },
            { type: `settleNewest` },
          ],
        },
      },
      {
        name: `a repair that answers at once behind an older tie`,
        testCase: {
          indexed: true,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: true,
          ...ordinaryScenario,
          history: [
            { type: `settleNewest` },
            { type: `invalidate`, react: true },
            { type: `invalidate`, react: true },
            { type: `invalidate`, react: false },
          ],
        },
      },
      {
        name: `a repair prefix that settles after a replay started its replacement`,
        testCase: {
          indexed: true,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          history: [
            { type: `truncate` },
            { type: `invalidate`, react: false },
            { type: `move`, delta: -1 },
            { type: `invalidate`, react: false },
          ],
        },
      },
      {
        name: `an optimistic refill inside a running repair chain`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          needsMore: false,
          history: [
            { type: `settleNewest` },
            { type: `settleNewest` },
            { type: `invalidate`, react: true },
            { type: `settle`, pick: 0, ok: true },
            { type: `optimisticDeparture` },
          ],
        },
      },
      {
        name: `a replay after an explicit retry whose release throws`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: true,
          syncRepair: false,
          ...ordinaryScenario,
          history: [
            { type: `settleNewest` },
            { type: `settle`, pick: 0, ok: false },
            { type: `move`, delta: -1 },
            { type: `truncate` },
            { type: `replaySucceeds` },
          ],
        },
      },
      {
        name: `a shrunk window's prefix deferred by joined work inside a repair`,
        testCase: {
          indexed: false,
          limit: 2,
          settledFirst: true,
          releaseFault: false,
          syncRepair: true,
          ...ordinaryScenario,
          joined: true,
          needsMore: false,
          history: [
            { type: `settle`, pick: 0, ok: true },
            { type: `report`, react: true },
            { type: `joinedBusy` },
            { type: `move`, delta: -1 },
            { type: `settle`, pick: 0, ok: true },
            { type: `replaySucceeds` },
          ],
        },
      },
      {
        name: `a repair tie from before a truncate that fails during the next repair`,
        testCase: {
          indexed: true,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: true,
          ...ordinaryScenario,
          history: [
            { type: `syncInvalidatingPage` },
            { type: `move`, delta: -1 },
            { type: `invalidate`, react: true },
            { type: `truncate` },
            { type: `replaySucceeds` },
            { type: `settle`, pick: 0, ok: true },
            { type: `syncInvalidatingPage` },
            { type: `invalidateThenFailOldest` },
          ],
        },
      },
      {
        name: `a superseded page that fails before a covering replay settles`,
        testCase: {
          indexed: true,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          history: [
            { type: `settleNewest` },
            { type: `truncate` },
            { type: `move`, delta: 0 },
            { type: `invalidate`, react: false },
            { type: `move`, delta: 0 },
            { type: `settle`, pick: 1, ok: false },
            { type: `settleNewest` },
            { type: `replaySucceeds` },
          ],
        },
      },
      {
        name: `a repair prefix that settles after full-source coverage`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          needsMore: false,
          history: [
            { type: `settle`, pick: 0, ok: true },
            { type: `truncate` },
            { type: `sourceDelete`, react: false },
            { type: `move`, delta: -1 },
            { type: `failOldest` },
            { type: `replaySucceeds` },
            { type: `settleNewest` },
          ],
        },
      },
      {
        name: `a backoff retry whose first release starts a truncate`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          retryTimer: true,
          releaseTruncates: true,
          history: [
            { type: `settleNewest` },
            { type: `report`, react: false },
            { type: `joinedIdle` },
            { type: `failOldest` },
            { type: `invalidateThenFailOldest` },
            { type: `timer` },
            { type: `replaySucceeds` },
          ],
        },
      },
      {
        name: `a full-source transport that fails after a replay covered the source`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          history: [
            { type: `truncate` },
            { type: `move`, delta: 0 },
            { type: `settleNewest` },
            { type: `settleNewest` },
            { type: `replaySucceeds` },
            { type: `settle`, pick: 1, ok: false },
          ],
        },
      },
      {
        name: `a repair prefix that fails after a replay finished its chain`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          needsMore: false,
          history: [
            { type: `report`, react: false },
            { type: `settleNewest` },
            { type: `truncate` },
            { type: `move`, delta: -1 },
            { type: `replaySucceeds` },
            { type: `failOldest` },
          ],
        },
      },
      {
        name: `a release that runs the graph during another request's settlement`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          releaseReenters: true,
          history: [
            { type: `truncate` },
            { type: `replaySucceeds` },
            { type: `optimisticDeparture` },
            { type: `joinedBusy` },
          ],
        },
      },
      {
        name: `a superseded failure before a truncate whose replay covers the source`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          releaseTruncates: true,
          releaseReenters: true,
          history: [
            { type: `invalidate`, react: true },
            { type: `failOldest` },
            { type: `replayFails` },
          ],
        },
      },
      {
        name: `a superseded failure whose recovery read throws while it starts`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          needsMore: false,
          history: [
            { type: `report`, react: true },
            { type: `settleNewest` },
            { type: `settle`, pick: 7, ok: true },
            { type: `failOldestThrowingRecovery` },
            { type: `pass` },
          ],
        },
      },
      {
        name: `a page whose own delivery invalidates ordering`,
        testCase: {
          indexed: true,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          history: [
            { type: `settle`, pick: 0, ok: true },
            { type: `syncInvalidatingPage` },
            { type: `settleNewest` },
            { type: `pass` },
            { type: `settleNewest` },
            { type: `settleNewest` },
            { type: `settle`, pick: 3, ok: true },
          ],
        },
      },
      {
        // The first page and its tie settle, then joined work starts. A report
        // over the moved end stages only that end's tie, and pending joined
        // work defers it. The pass after the joined work finishes must read it;
        // a loader that dropped the staged tie read nothing.
        name: `a staged end tie that waits for joined work`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          joined: true,
          snapshotRows: 3,
          needsMore: false,
          history: [
            { type: `settle`, pick: 0, ok: true },
            { type: `settleNewest` },
            { type: `joinedBusy` },
            { type: `report`, react: true },
            { type: `joinedIdle` },
          ],
        },
      },
      {
        // A truncate after a deferred unproven report hands the window to its
        // replay, so the pass after the joined work owes no repair or tie.
        name: `an unproven report whose deferred pass a truncate replaces`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          joined: true,
          snapshotRows: 3,
          needsMore: false,
          history: [
            { type: `joinedBusy` },
            { type: `settle`, pick: 0, ok: true },
            { type: `report`, react: true },
            { type: `truncate` },
            { type: `joinedIdle` },
          ],
        },
      },
      {
        // Pending joined work defers the pass after an unproven report, so the
        // repair or tie that the report owes waits for that work. The pass that
        // runs when it finishes must start it. A random campaign found the law
        // judging the deferred pass instead.
        name: `an unproven report while joined work defers loading`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          joined: true,
          snapshotRows: 3,
          needsMore: false,
          history: [
            { type: `joinedBusy` },
            { type: `settle`, pick: 0, ok: true },
            { type: `settleNewest` },
            { type: `report`, react: true },
            { type: `joinedIdle` },
          ],
        },
      },
      {
        // The first page read only the window, and the loader's tie request
        // read a value past it, not the page's end. An installed row past the
        // page can come from another request, so it proves nothing, and the
        // report must repair. Ignoring it kept a window that missed a row tied
        // with a refetched page's end.
        name: `a report over a first page that read only the window`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          snapshotRows: 3,
          needsMore: false,
          history: [
            { type: `settle`, pick: 0, ok: true },
            { type: `settle`, pick: 0, ok: true },
            { type: `report`, react: true },
          ],
        },
      },
      // A release callback ran a graph pass during replay retirement while
      // joined work deferred the repair's refill. The driver took that blocked
      // pass for one that consumed the refill, so the refill that resumed later
      // counted as a new repair start and its chain's own leases as a leak.
      // CI random seed -1691316941; an on-demand source.
      {
        name: `a release pass during replay retirement while a refill is deferred`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          joined: true,
          releaseReenters: true,
          releaseInvalidates: false,
          history: [
            { type: `settle`, pick: 0, ok: true },
            { type: `report`, react: false },
            { type: `truncate` },
            { type: `move`, delta: -1 },
            { type: `joinedBusy` },
            { type: `settle`, pick: 0, ok: true },
            { type: `settle`, pick: 0, ok: true },
            { type: `settleNewest` },
          ],
        },
      },
      // The same misclassification after a synchronous repair answer, from the
      // 2026-11-03 coverage-map entry (CI run 41699469835).
      {
        name: `a release pass during replay retirement after a synchronous repair answer`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: true,
          ...ordinaryScenario,
          joined: true,
          releaseReenters: true,
          releaseInvalidates: false,
          history: [
            { type: `truncate` },
            { type: `settle`, pick: 0, ok: true },
            { type: `invalidateThenFailOldest` },
            { type: `move`, delta: -1 },
            { type: `joinedBusy` },
            { type: `settle`, pick: 0, ok: true },
          ],
        },
      },
      // A continuation of a repair chain resumed after its epoch moved and
      // issued one more step of the obsolete chain; that step's settlement then
      // started the replacement. Fixed seed 20261016 of the request-authority
      // campaign found it once the no-stale-step law judged resumed requests.
      {
        name: `a staged repair step resumed after its epoch moved`,
        testCase: {
          indexed: true,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: true,
          ...ordinaryScenario,
          releaseInvalidates: false,
          history: [
            { type: `settle`, pick: 0, ok: true },
            { type: `sourceDelete`, react: true },
            { type: `invalidateThenFailOldest` },
            { type: `settle`, pick: 0, ok: true },
          ],
        },
      },
      {
        name: `a bounded repair whose retirement replaces the source snapshot`,
        testCase: {
          ...ordinaryScenario,
          indexed: true,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: false,
          joined: true,
          releaseTruncates: true,
          releaseInvalidates: false,
          history: [{ type: `joinedBusy` }],
        },
      },
      {
        // Without the settled check, a report before the first page settled
        // forced a full-source read.
        name: `a report before any request settles`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: false,
          ...ordinaryScenario,
          history: [{ type: `report`, react: true }],
        },
      },
      {
        name: `a replacement prefix whose later superseded failure requires full-source coverage`,
        testCase: {
          indexed: false,
          limit: 1,
          settledFirst: true,
          releaseFault: false,
          syncRepair: false,
          requiresFullSource: false,
          joined: false,
          snapshotRows: 1,
          needsMore: true,
          retryTimer: false,
          releaseTruncates: false,
          offset: 0,
          releaseReenters: false,
          releaseDisposes: false,
          releaseInvalidates: false,
          history: [
            { type: 'invalidate', react: true },
            { type: 'joinedBusy' },
            { type: 'settleNewest' },
            { type: 'settle', pick: 3, ok: true },
            { type: 'settleNewest' },
            { type: 'invalidate', react: false },
            { type: 'joinedIdle' },
            { type: 'failOldest' },
            { type: 'settleNewest' },
            { type: 'hang' },
          ],
        },
      },
    ] satisfies Array<{ name: string; testCase: AuthorityCase }>
  ).map(({ name, testCase }) => ({
    label: `keeps request authority for ${name} (generated campaign replay)`,
    testCase,
  }))

  // A replay's bookkeeping call is not a pass over the graph. In this trace,
  // joined work staged a repair refill, then replay settlement retired older
  // leases before the pass resumed that refill. It remains one repair chain.
  // Source: https://github.com/TanStack/db/issues/2296
  const deferredRefillRegression: AuthorityRegression = {
    label: `keeps a deferred repair refill in its chain after replay retirement`,
    testCase: {
      indexed: false,
      limit: 1,
      settledFirst: true,
      releaseFault: false,
      syncRepair: true,
      ...ordinaryScenario,
      joined: true,
      releaseTruncates: true,
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `settle`, pick: 0, ok: true },
        { type: `report`, react: false },
        { type: `move`, delta: -1 },
        { type: `joinedBusy` },
        { type: `settleNewest` },
      ],
    },
  }

  // A release starts replay, then an explicit loader retry starts a repair
  // inside it. Its next prefix is still in flight when replay success is
  // requested. Replay must wait for that acquisition before retiring leases.
  // Source: https://github.com/TanStack/db/issues/2480
  const replaySettlementRegression: AuthorityCase = {
    ...ordinaryScenario,
    indexed: false,
    limit: 1,
    settledFirst: true,
    releaseFault: false,
    syncRepair: false,
    releaseTruncates: true,
    releaseInvalidates: true,
    history: [
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `move`, delta: -1 },
      { type: `settleNewest` },
      { type: `unexpressibleBoundary` },
      { type: `settle`, pick: 0, ok: true },
      { type: `replaySucceeds` },
      { type: `timer` },
    ],
  }
  const replaySettlementCase = fc.record({
    delta: fc.constantFrom(-1 as const, 0 as const, 1 as const),
    offset: fc.constantFrom(0 as const, 1 as const),
    releaseFault: fc.boolean(),
    releaseReenters: fc.boolean(),
    suffix: fc.array(
      fc.record({
        type: fc.constantFrom(
          `pass` as const,
          `truncate` as const,
          `replaySucceeds` as const,
          `unexpressibleBoundary` as const,
          `settleNewest` as const,
          `timer` as const,
        ),
      }),
      { maxLength: 8 },
    ),
  })
  type ReplaySettlementCase =
    typeof replaySettlementCase extends fc.Arbitrary<infer History>
      ? History
      : never
  const pendingReplayCase: ReplaySettlementCase = {
    delta: -1,
    offset: 0,
    releaseFault: false,
    releaseReenters: false,
    suffix: [],
  }
  async function driveReplaySettlement(
    history: AuthorityCase,
    observe: (checkpoint: string, value: unknown) => void,
  ): Promise<void> {
    const reached = new Set<string>()
    await observeComparison(history, observe, () =>
      checkAuthorityCase(history, (state) => {
        if (state === `current-acquisition-before-replay-success`)
          reached.add(state)
      }),
    )
    for (const state of reached) observe(`reach`, state)
  }
  oracleProperty({
    id: `ordered-loader.replay-settlement`,
    law: {
      statement: `Successful repair acquisitions stay held until a covering acquisition or replay succeeds.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Replay participants and failure.`,
      limits: `Controlled loader calls and the shared request-ledger comparisons. The public window API defers moves behind replay; this component driver also exercises loader retries during replay.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
    ],
    histories: {
      arbitrary: replaySettlementCase,
      runs: 100,
      fixedSeeds: [1040058663],
      states: [`current-acquisition-before-replay-success`],
      fixed: [
        {
          name: `replay success requested while its replacement prefix is in flight`,
          history: pendingReplayCase,
        },
      ],
      constructed: [
        {
          name: `a pending replacement prefix before replay success with generated later work`,
          enters: [`current-acquisition-before-replay-success`],
          build: (base): ReplaySettlementCase => ({
            ...pendingReplayCase,
            suffix: base.suffix,
          }),
        },
      ],
    },
    resolve: ({ delta, suffix, ...axes }): AuthorityCase => ({
      ...replaySettlementRegression,
      ...axes,
      history: [
        ...replaySettlementRegression.history.map((command) =>
          command.type === `move` ? { ...command, delta } : command,
        ),
        ...suffix,
      ],
    }),
    model: (history, observations) => recordedComparison(history, observations),
    driver: driveReplaySettlement,
    check: (_history, observations, verdict) => {
      // Every input retains the replay-success prefix. Its state is owed
      // before generated later work, for constructed and random histories.
      // Preserve a product-law failure before judging this grammar obligation.
      if (verdict.kind === `violation`) return verdict
      return observations.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` &&
          value === `current-acquisition-before-replay-success`,
      )
        ? verdict
        : {
            kind: `violation`,
            law: `replay settlement reach`,
            checkpoint: `replay participation`,
            difference: `history did not enter current-acquisition-before-replay-success`,
          }
    },
    // The bound construction must pass unchanged. Removing replay success
    // then runs the same driver without entering the state it promised.
    calibrations: [
      {
        name: `rejects a construction without replay success`,
        law: `replay settlement reach`,
        difference: `current-acquisition-before-replay-success`,
        history: {
          constructed: `a pending replacement prefix before replay success with generated later work`,
        },
        driver: (history, observe) =>
          driveReplaySettlement(
            {
              ...history,
              history: history.history.filter(
                ({ type }) => type !== `replaySucceeds`,
              ),
            },
            observe,
          ),
      },
    ],
  })

  // Transport success and replay completion are distinct checkpoints. This
  // grammar reconstructs CI seed 332327919, then supersedes the blocked replay.
  // The shared ledger checks retention before that truncate and retirement
  // after its successor completes; neither observation reads loader fields.
  const replayRetirementCase = fc.oneof(
    fc.record({
      end: fc.constantFrom(`complete` as const, `dispose` as const),
      failedFinite: fc.constant(false),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      releaseFault: fc.boolean(),
      releaseReenters: fc.boolean(),
    }),
    // One row makes the bounded prefix produce its held tie. Wider starting
    // windows grow a different prefix and do not establish this schedule.
    fc.record({
      end: fc.constantFrom(`complete` as const, `dispose` as const),
      failedFinite: fc.constant(true),
      limit: fc.constant(1 as const),
      offset: fc.constant(0 as const),
      releaseFault: fc.boolean(),
      releaseReenters: fc.boolean(),
    }),
  )
  type ReplayRetirementCase =
    typeof replayRetirementCase extends fc.Arbitrary<infer History>
      ? History
      : never
  const replayRetirementStates = [
    `successful-finite-held-during-replay`,
    `failed-finite-held-during-replay`,
    `finite-retired-after-replay`,
  ] as const
  async function driveReplayRetirement(
    history: AuthorityCase,
    observe: (checkpoint: string, value: unknown) => void,
    retainFailed = false,
  ): Promise<void> {
    const reached = new Set<string>()
    await observeComparison(history, observe, () =>
      checkAuthorityCase(
        history,
        (state) => {
          if ((replayRetirementStates as ReadonlyArray<string>).includes(state))
            reached.add(state)
        },
        undefined,
        (released, request) =>
          retainFailed && request.outcome === `failed` && request.superseded
            ? false
            : released,
      ),
    )
    for (const state of reached) observe(`reach`, state)
  }
  oracleProperty({
    id: `ordered-loader.replay-retirement`,
    law: {
      statement: `Covering retirement waits for active replay to complete; an explicit retry may replace failed demand.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Replay participants and failure.`,
      limits: `Controlled loader and subscription boundary, including explicit loader retry during replay. No public window timing or real provider claim.`,
    },
    owns: ['src/query/live/ordered-source-loader.ts'],
    histories: {
      arbitrary: replayRetirementCase,
      runs: 100,
      fixedSeeds: [332327919],
      states: [...replayRetirementStates],
      constructed: [false, true].map((failedFinite) => ({
        name: `${failedFinite ? `failed` : `successful`} finite lease during blocked replay`,
        enters: [
          failedFinite
            ? `failed-finite-held-during-replay`
            : `successful-finite-held-during-replay`,
          `finite-retired-after-replay`,
        ],
        build: (base: ReplayRetirementCase): ReplayRetirementCase =>
          failedFinite
            ? {
                ...base,
                failedFinite: true,
                limit: 1,
                offset: 0,
                end: `complete`,
              }
            : { ...base, failedFinite: false, end: `complete` },
      })),
    },
    resolve: ({
      failedFinite,
      end,
      ...axes
    }: ReplayRetirementCase): AuthorityCase => ({
      ...ordinaryScenario,
      ...axes,
      indexed: false,
      settledFirst: failedFinite,
      syncRepair: false,
      needsMore: false,
      releaseInvalidates: true,
      history: failedFinite
        ? [
            { type: `settle`, pick: 0, ok: true },
            { type: `truncate` },
            { type: `move`, delta: 0 },
            { type: `invalidate`, react: false },
            { type: `move`, delta: 0 },
            { type: `settleNewest` },
            { type: `hang`, newest: true },
            { type: `failOldest` },
            { type: `settleNewest` },
            ...(end === `dispose` ? [{ type: `dispose` as const }] : []),
            { type: `truncate` },
            { type: `replaySucceeds` },
          ]
        : [
            { type: `truncate` },
            { type: `move`, delta: -1 },
            { type: `settle`, pick: 1, ok: true },
            { type: `failOldestThrowingRecovery` },
            { type: `hang` },
            { type: `move`, delta: 0 },
            { type: `settleNewest` },
            ...(end === `dispose` ? [{ type: `dispose` as const }] : []),
            { type: `truncate` },
            { type: `replaySucceeds` },
          ],
    }),
    model: (history, observations) => recordedComparison(history, observations),
    driver: driveReplayRetirement,
    check: (_history, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const required = [
        _history.settledFirst
          ? `failed-finite-held-during-replay`
          : `successful-finite-held-during-replay`,
        ...(_history.history.some(({ type }) => type === `dispose`)
          ? []
          : [`finite-retired-after-replay`]),
      ]
      const missing = required.find(
        (state) =>
          !observations.some(
            (observation) =>
              observation.checkpoint === `reach` && observation.value === state,
          ),
      )
      return missing
        ? {
            kind: `violation`,
            law: `replay retirement reach`,
            checkpoint: `replay retirement participation`,
            difference: `history did not enter ${missing}`,
          }
        : verdict
    },
    // Each builder must lose its own reach when its premise is omitted.
    // Omitting only the successor replay preserves blocked retention while
    // proving that the completed-retirement checkpoint is separately required.
    calibrations: [
      {
        name: `rejects a superseded failed lease retained after replay`,
        law: `finite retirement after replay`,
        difference: `is still held after replay completed`,
        history: { constructed: `failed finite lease during blocked replay` },
        driver: (
          history: AuthorityCase,
          observe: (checkpoint: string, value: unknown) => void,
        ) => driveReplayRetirement(history, observe, true),
      },
      ...[false, true].flatMap((failedFinite) => [
        {
          name: `rejects ${failedFinite ? `failed` : `successful`} construction without replay`,
          law: `replay retirement reach`,
          difference: failedFinite
            ? `failed-finite-held-during-replay`
            : `successful-finite-held-during-replay`,
          history: {
            constructed: `${failedFinite ? `failed` : `successful`} finite lease during blocked replay`,
          },
          driver: (
            history: AuthorityCase,
            observe: (checkpoint: string, value: unknown) => void,
          ) =>
            driveReplayRetirement(
              {
                ...history,
                history: history.history.filter(
                  ({ type }) => type !== `truncate`,
                ),
              },
              observe,
            ),
        },
        {
          name: `rejects ${failedFinite ? `failed` : `successful`} construction without successor replay`,
          law: `replay retirement reach`,
          difference: `finite-retired-after-replay`,
          history: {
            constructed: `${failedFinite ? `failed` : `successful`} finite lease during blocked replay`,
          },
          driver: (
            history: AuthorityCase,
            observe: (checkpoint: string, value: unknown) => void,
          ) =>
            driveReplayRetirement(
              {
                ...history,
                history: history.history.slice(0, -2),
              },
              observe,
            ),
        },
      ]),
    ],
  })

  // CI seed 332327919 ends while a current finite acquisition never answers.
  // The full-source transport succeeds, but replay still owes that acquisition.
  const blockedReplayRegression: AuthorityRegression = {
    label: `keeps finite leases when a successful full-source transport leaves replay blocked`,
    testCase: {
      ...ordinaryScenario,
      indexed: false,
      limit: 1,
      settledFirst: false,
      releaseFault: false,
      syncRepair: false,
      needsMore: false,
      releaseInvalidates: true,
      history: [
        { type: `truncate` },
        { type: `move`, delta: -1 },
        { type: `settle`, pick: 1, ok: true },
        { type: `failOldestThrowingRecovery` },
        { type: `hang` },
      ],
    },
  }

  // The fixed regressions above share the request ledger and comparison.
  // Each replays through `checkAuthorityCase` under its old test name.
  oracleProperty({
    id: `ordered-loader.request-authority-fixed`,
    law: {
      statement: `Each ordered-source request keeps exactly the authority the request ledger grants it through settlement, invalidation, replay, and recovery.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
      limits: `Named regressions that the generated campaigns found, each replayed through checkAuthorityCase.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
    ],
    histories: [
      supersededTieRegression,
      ...campaignRegressions,
      deferredRefillRegression,
      blockedReplayRegression,
    ],
    label: ({ label }) => label,
    resolve: (regression) => ({ regression }),
    model: (plan, observations) => recordedComparison(plan, observations),
    driver: (plan, observe) =>
      observeComparison(plan, observe, () =>
        checkAuthorityCase(plan.regression.testCase),
      ),
    check: (_plan, _observations, verdict) => verdict,
  })

  // The broad grammar already generated the source trace. This directed
  // grammar makes its replay/continuation handoff frequent enough to measure,
  // while index-free prefix size, local rows, joined deferral, synchronous
  // answers, release-triggered truncation, a graph pass inside each release
  // callback, the truncate's place, and one or two provider answers vary
  // independently. Without joined deferral there is no held continuation;
  // without a truncate there is no replay bookkeeping to distinguish from a
  // graph pass. A synchronous answer settles the repair prefix and issues its
  // tie at once; an asynchronous one needs a second answer before joined work
  // can defer the refill. A truncate before the repair hands the pre-truncate
  // leases to replay retirement, so an on-demand source, whose release reaches
  // the adapter, reaches `deferred-refill` and a release pass during it.
  // Each declared state has a constructed history that fixes only the axes it
  // needs. The campaign-local minima stay as they were. Random draws run twice
  // the fixed count.
  const handoffProperty = `ordered-loader.replay-continuation`
  const handoffResets = [
    `none` as const,
    `before-repair` as const,
    `before-settle` as const,
    `after-settle` as const,
  ]
  type HandoffAxes = {
    limit: 1 | 2
    snapshotRows: 1 | 3
    syncRepair: boolean
    joined: boolean
    releaseTruncates: boolean
    releaseReenters: boolean
    reset: (typeof handoffResets)[number]
    answers: 1 | 2
  }
  const handoffHistory = ({
    reset,
    answers,
    ...axes
  }: HandoffAxes): AuthorityCase => ({
    ...ordinaryScenario,
    indexed: false,
    settledFirst: true,
    releaseFault: false,
    ...axes,
    history: [
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `report`, react: false },
      ...(reset === `before-repair` ? [{ type: `truncate` as const }] : []),
      { type: `move`, delta: -1 },
      { type: `joinedBusy` },
      ...(reset === `before-settle` ? [{ type: `truncate` as const }] : []),
      ...Array.from({ length: answers }, () => ({
        type: `settleNewest` as const,
      })),
      ...(reset === `after-settle` ? [{ type: `truncate` as const }] : []),
    ],
  })
  // The unmapper takes a history back to its axes, so constructed histories
  // stay inside this grammar and shrink like generated ones.
  const handoffAxes = (value: unknown): HandoffAxes => {
    const candidate = value as AuthorityCase
    for (const reset of handoffResets)
      for (const answers of [1, 2] as const) {
        const axes: HandoffAxes = {
          limit: candidate.limit,
          snapshotRows: candidate.snapshotRows,
          syncRepair: candidate.syncRepair,
          joined: candidate.joined,
          releaseTruncates: candidate.releaseTruncates,
          releaseReenters: candidate.releaseReenters,
          reset,
          answers,
        }
        if (isDeepStrictEqual(handoffHistory(axes), value)) return axes
      }
    throw new Error(`not a replay-continuation history`)
  }
  const handoffCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      limit: fc.constantFrom(1 as const, 2 as const),
      snapshotRows: fc.constantFrom(1 as const, 3 as const),
      syncRepair: fc.boolean(),
      joined: fc.boolean(),
      releaseTruncates: fc.boolean(),
      releaseReenters: fc.boolean(),
      reset: fc.constantFrom(...handoffResets),
      answers: fc.constantFrom(1 as const, 2 as const),
    })
    .map(handoffHistory, handoffAxes)

  describe(`preserves repair continuation identity across replay bookkeeping`, () => {
    // Campaign-local counters preserve the legacy history minima; fixed examples
    // and the framework's determinism check do not contribute to them.
    const states = [`deferred-refill`, `reset-continuation`] as const
    type State = (typeof states)[number]
    let counts = new Map<State, number>()
    let executed = 0

    // A release callback runs a graph pass while the repair's deferred
    // refill may still be pending. The loader blocks refinement until its
    // release pass unwinds, so that pass consumes nothing, and the refill
    // that resumes later is still a step of the repair chain. An on-demand
    // source reaches it: an explicit truncate before the repair hands the
    // pre-truncate leases to replay retirement, and two asynchronous answers
    // settle the repair prefix and its tie while joined work defers the
    // refill. The release reaches the adapter, so this pairing is one that
    // production can produce.
    // `release-pass-continuation` counts the passes where the driver's
    // provenance owes a continuation, which over-approximates a pending one,
    // so it is measured only. `release-pass-refill-resumed` is the required
    // state: production then resumed the pending refill on a later graph pass
    // as a step of the same chain that reads a new demand.
    const releasePassState = `release-pass-continuation`
    const resumedState = `release-pass-refill-resumed`
    const revalidationState = `release-pass-refill-revalidation`

    // The pinned runner reads this object at execution. Keep the existing
    // fixed/random asymmetry without adding or widening a campaign.
    const histories = {
      arbitrary: handoffCase,
      runs: 400,
      fixedSeeds: [20261029],
      states: [...states, resumedState, revalidationState],
      measured: [releasePassState],
      // Each builder keeps the generated limit, local rows, and release
      // truncate, and fixes only the axes its states need.
      constructed: [
        {
          name: `a release pass during replay retirement while an on-demand refill is deferred`,
          enters: [`deferred-refill`, resumedState, revalidationState],
          build: (generated: AuthorityCase) =>
            handoffHistory({
              ...handoffAxes(generated),
              syncRepair: false,
              joined: true,
              releaseReenters: true,
              reset: `before-repair`,
              answers: 2,
            }),
        },
        {
          name: `a truncate after the repair's refill is deferred`,
          enters: [`reset-continuation`],
          build: (generated: AuthorityCase) =>
            handoffHistory({
              ...handoffAxes(generated),
              joined: true,
              reset: `after-settle`,
              answers: 2,
            }),
        },
      ],
    }
    beforeEach(({ task }) => {
      counts = new Map(states.map((state) => [state, 0]))
      executed = 0

      histories.runs = task.name.startsWith(`fixed seed `) ? 200 : 400
    })
    afterEach(({ task }) => {
      if (
        !isGeneratedOracleCampaign(task.name) ||
        task.result?.state === `fail`
      )
        return
      process.stderr.write(
        `${handoffProperty} ${task.name} ${JSON.stringify({ histories: executed, ...Object.fromEntries(counts) })}\n`,
      )
      if (oracleReplayRequested()) return
      for (const state of states)
        expect(
          counts.get(state),
          `${state} history minimum`,
        ).toBeGreaterThanOrEqual(5)
    })
    oracleProperty({
      id: handoffProperty,
      law: {
        statement: `preserves repair continuation identity across replay bookkeeping`,
        authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
        limits: `One unindexed loader over a fake subscription, limit 1/2, offset 0, one fixed history shape around a deferred refill, and the request-ledger laws at their checkpoints. The refill revalidation comparison requires a successful prefix and tie in the current replay and ordering epoch.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
      ],
      histories: histories,
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) => {
        const reached = new Set<string>()
        await observeComparison(history, observe, async () => {
          executed++
          const entered = new Set<State>()
          const enter = (state: State) => {
            if (!counts.has(state))
              throw new Error(`Undeclared loader state: ${state}`)
            if (!entered.has(state)) {
              entered.add(state)
              counts.set(state, counts.get(state)! + 1)
            }
          }
          const testCase = history

          await checkAuthorityCase(testCase, (state) => {
            if (state === `deferred-refill` || state === `reset-continuation`)
              enter(state)
            if (
              state === `deferred-refill` ||
              state === `reset-continuation` ||
              state === releasePassState ||
              state === resumedState ||
              state === revalidationState
            )
              reached.add(state)
          })
        })
        // The comparison's verdict is the first observation, so reach follows it.
        for (const state of reached) observe(`reach`, state)
      },
      check: (_history, _observations, verdict) => verdict,
    })
  })

  // Generated suffixes compose callback invalidation with release faults,
  // replay/reset/disposal, retry timers, offsets, full-source plans, and later
  // chains. Complete full-source coverage absorbs invalidation; reset and
  // disposal retain their separately checked obligations.
  // An explicit invalidation in a release callback is new source information,
  // unlike a replaced lease's own eviction deletes. It moves the ordering
  // epoch while retirement still owns the repair slot. Indexed ties and
  // unindexed growth must preserve it. Only an on-demand source's release
  // reaches an adapter unload, so these chains answer asynchronously: the
  // synchronous answer of an eager source cannot meet this callback. Up to
  // four settled answers first let the repair chain complete, so the release
  // usually retires that chain; `completed-repair-release` measures it.
  const retirementProperty = `ordered-loader.retirement-invalidation`
  const retirementCase = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      joined: fc.boolean(),
      needsMore: fc.boolean(),
      releaseFault: fc.boolean(),
      releaseTruncates: fc.boolean(),
      releaseDisposes: fc.boolean(),
      releaseReenters: fc.boolean(),
      releaseInvalidatesLate: fc.boolean(),
      retryTimer: fc.boolean(),
      offset: fc.constantFrom(0 as const, 1 as const),
      requiresFullSource: fc.boolean(),
      settles: fc.integer({ min: 0, max: 4 }),
      suffix: fc.array(authorityCommand, { maxLength: 12 }),
    })
    .map(({ settles, suffix, ...axes }): AuthorityCase => ({
      ...ordinaryScenario,
      ...axes,
      settledFirst: true,
      syncRepair: false,
      releaseInvalidates: true,
      history: [
        { type: `invalidate`, react: true },
        ...Array.from({ length: settles }, () => ({
          type: `settleNewest` as const,
        })),
        ...suffix,
      ],
    }))

  describe(`repairs an invalidation delivered during completed repair retirement`, () => {
    // Campaign-local counters preserve the legacy history minima; fixed examples
    // and the framework's determinism check do not contribute to them.
    const states = [
      `release-invalidation`,
      `late-release-invalidation`,
      `completed-repair-release`,
    ] as const
    type State = (typeof states)[number]
    let counts = new Map<State, number>()
    let executed = 0

    beforeEach(() => {
      counts = new Map(states.map((state) => [state, 0]))
      executed = 0
    })
    afterEach(({ task }) => {
      if (
        !isGeneratedOracleCampaign(task.name) ||
        task.result?.state === `fail`
      )
        return
      process.stderr.write(
        `${retirementProperty} ${task.name} ${JSON.stringify({ histories: executed, ...Object.fromEntries(counts) })}\n`,
      )
      if (oracleReplayRequested()) return
      for (const state of states)
        expect(
          counts.get(state),
          `${state} history minimum`,
        ).toBeGreaterThanOrEqual(20)
    })
    oracleProperty({
      id: retirementProperty,
      law: {
        statement: `repairs an invalidation delivered during completed repair retirement`,
        authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
        limits: `The existing request-ledger and receiving grammars retain their bounded laws and observation checkpoints; no coverage expansion.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
      ],
      histories: {
        arbitrary: retirementCase,
        runs: 200,
        fixedSeeds: [20261029],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, async () => {
          executed++
          const entered = new Set<State>()
          const enter = (state: State) => {
            if (!counts.has(state))
              throw new Error(`Undeclared loader state: ${state}`)
            if (!entered.has(state)) {
              entered.add(state)
              counts.set(state, counts.get(state)! + 1)
            }
          }
          const testCase = history

          await checkAuthorityCase(testCase, (state) => {
            if (
              state === `release-invalidation` ||
              state === `late-release-invalidation` ||
              state === `completed-repair-release`
            )
              enter(state)
          })
        }),
      check: (_history, _observations, verdict) => verdict,
    })
  })

  // Real Collection and Effect consumers share the same provider grammar,
  // full-sort model, event-ordered progress relation, and publication check.
  // Five adapter unloads cross them: moving the repaired prefix, deleting its
  // rows before the boundary, or deleting the boundary row owes a replacement;
  // evicting a row past its boundary, including the boundary's tie, owes none.
  // A tie with the boundary row makes the boundary row and its tie differ
  // only by key. Each
  // grammar runs 1200 histories so held answers and ties stay well above
  // their minimum.
  // A Collection window move in the same turn as the ordering write must
  // wait for the replacement before it reports success.
  // Held replacement answers and offsets add timing and source-prefix cuts;
  // every completed history must reach its consumer's adapter callback.
  // Each consumer reaches a held answer, rejection after applied writes, and
  // another invalidation while the replacement is held. A failed move keeps
  // the settled window and exposes the request error. An Effect ends with
  // that error and no partial callback batch. A superseding invalidation
  // needs a newer read and keeps the same gate. A truncate from the unload
  // keeps that gate closed until replay has applied (ARCHITECTURE.md,
  // Ordered requests, Atomic window publication, and laws 9 and 16).
  // Deleting the tie needs the before-tie, and evicting it the after-tie. A
  // delete before the boundary and a before-tie both need a two-row prefix.
  // A same-turn window move may repair either window's prefix, so it keeps
  // the unloads independent of that prefix: an ordering move, row 1's
  // eviction, and a truncate.
  const normalizeRetirementCase = (
    drawn: RetirementReceiverCase,
  ): RetirementReceiverCase => {
    const generated =
      drawn.kind === `collection-window`
        ? {
            ...drawn,
            boundaryTie: `none` as const,
            unloadChange:
              drawn.unloadChange === `evict` ||
              drawn.unloadChange === `truncate`
                ? drawn.unloadChange
                : (`move` as const),
          }
        : drawn
    const boundaryTie =
      generated.unloadChange === `delete-tie`
        ? (`before` as const)
        : generated.unloadChange === `evict-tie`
          ? (`after` as const)
          : generated.boundaryTie
    const windowOffset =
      generated.kind === `collection-window`
        ? 1 - generated.offset
        : generated.offset
    const needsTwo =
      generated.unloadChange === `delete` || boundaryTie === `before`
    return {
      ...generated,
      boundaryTie,
      replacementOutcome:
        !generated.holdReplacement ||
        generated.unloadChange.startsWith(`evict`) ||
        (generated.unloadChange === `truncate` &&
          generated.replacementOutcome === `superseded`)
          ? `success`
          : generated.replacementOutcome,
      ...(needsTwo && windowOffset + generated.limit < 2
        ? { limit: 2 as const }
        : {}),
    }
  }
  const retirementReceiverCase = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      synchronous: fc.boolean(),
      kind: fc.constantFrom(
        `collection` as const,
        `collection-window` as const,
        `effect` as const,
      ),
      offset: fc.constantFrom(0 as const, 1 as const),
      // Held answers are the rarer cut per consumer, so they come first.
      holdReplacement: fc.oneof(
        { weight: 2, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) },
      ),
      replacementOutcome: fc.constantFrom(
        `failure` as const,
        `superseded` as const,
        `failure` as const,
        `superseded` as const,
        `success` as const,
      ),
      // The boundary-row delete also needs a tie to reach its tie state, so
      // it is drawn twice as often as each other unload.
      unloadChange: fc.oneof(
        { weight: 1, arbitrary: fc.constant(`move` as const) },
        { weight: 1, arbitrary: fc.constant(`delete` as const) },
        { weight: 2, arbitrary: fc.constant(`delete-boundary` as const) },
        { weight: 1, arbitrary: fc.constant(`delete-tie` as const) },
        { weight: 1, arbitrary: fc.constant(`evict` as const) },
        { weight: 1, arbitrary: fc.constant(`evict-tie` as const) },
        { weight: 2, arbitrary: fc.constant(`truncate` as const) },
      ),
      // Ties need the deterministic prefix of the other kinds, so they are
      // drawn more often than no tie.
      boundaryTie: fc.oneof(
        { weight: 1, arbitrary: fc.constant(`none` as const) },
        { weight: 2, arbitrary: fc.constant(`before` as const) },
        { weight: 2, arbitrary: fc.constant(`after` as const) },
      ),
    })
    .map(normalizeRetirementCase, (value): RetirementReceiverCase => {
      // Normalized inputs are also draws of the primitive record. Reject a
      // constructed history that normalization would change.
      const scenario = value as RetirementReceiverCase
      if (!isDeepStrictEqual(normalizeRetirementCase(scenario), scenario))
        throw new Error(`not a legal retirement receiver history`)
      return scenario
    })
  // A shrink path belongs to one arbitrary and driver. The receiving grammar
  // has its own identity so replay never applies a controlled history's path.
  const retirementReceiverProperty = `ordered-loader.retirement-receiver`

  describe(`repairs retirement invalidation through a real subscription`, () => {
    // Campaign-local counters preserve the legacy history minima; fixed examples
    // and the framework's determinism check do not contribute to them.
    const states = [
      `collection-release`,
      `collection-window-release`,
      `effect-release`,
      `collection-held-answer`,
      `collection-window-held-answer`,
      `effect-held-answer`,
      `collection-failed-after-writes`,
      `collection-window-failed-after-writes`,
      `effect-failed-after-writes`,
      `collection-superseded-answer`,
      `collection-window-superseded-answer`,
      `effect-superseded-answer`,
      `collection-held-replay`,
      `collection-window-held-replay`,
      `effect-held-replay`,
      `collection-held-replay-demand`,
      `collection-window-held-replay-demand`,
      `effect-held-replay-demand`,
      `collection-replay-next-use`,
      `collection-window-replay-next-use`,
      `effect-replay-next-use`,
      `delete-release`,
      `delete-held-answer`,
      `delete-boundary-release`,
      `tie-delete-boundary`,
      `delete-tie-release`,
      `evict-release`,
      `evict-tie-release`,
    ] as const
    type State = (typeof states)[number]
    let counts = new Map<State, number>()
    let executed = 0

    beforeEach(() => {
      counts = new Map(states.map((state) => [state, 0]))
      executed = 0
    })
    afterEach(({ task }) => {
      if (
        !isGeneratedOracleCampaign(task.name) ||
        task.result?.state === `fail`
      )
        return
      process.stderr.write(
        `${retirementReceiverProperty} ${task.name} ${JSON.stringify({ histories: executed, ...Object.fromEntries(counts) })}\n`,
      )
      if (oracleReplayRequested()) return
      for (const state of states)
        expect(
          counts.get(state),
          `${state} history minimum`,
        ).toBeGreaterThanOrEqual(20)
    })
    // The pinned runner binds every constructed base to its own required
    // cuts. Generated campaigns still measure the natural overlap separately.
    const kinds = [`collection`, `collection-window`, `effect`] as const
    const constructions = [
      {
        name: (kind: RetirementReceiverCase[`kind`]) =>
          `an adapter unload starts a held truncate replay for ${kind}`,
        unloadChange: `truncate`,
        replacementOutcome: `success`,
        cuts: [`release`, `held-answer`, `held-replay`],
      },
      {
        name: (kind: RetirementReceiverCase[`kind`]) =>
          `a held replacement rejects after applying writes for ${kind}`,
        unloadChange: `move`,
        replacementOutcome: `failure`,
        cuts: [`failed-after-writes`],
      },
      {
        name: (kind: RetirementReceiverCase[`kind`]) =>
          `a held truncate replay rejects after applying writes for ${kind}`,
        unloadChange: `truncate`,
        replacementOutcome: `failure`,
        cuts: [`held-replay`, `failed-after-writes`],
      },
      {
        name: (kind: RetirementReceiverCase[`kind`]) =>
          `a newer ordering write supersedes a held answer for ${kind}`,
        unloadChange: `move`,
        replacementOutcome: `superseded`,
        cuts: [`superseded-answer`],
      },
    ] as const
    const constructed = constructions.flatMap(
      ({ name, unloadChange, replacementOutcome, cuts }) =>
        kinds.map((kind) => ({
          name: name(kind),
          enters: cuts.map((cut) => `${kind}-${cut}` as const),
          build: (
            scenario: RetirementReceiverCase,
          ): RetirementReceiverCase => ({
            ...scenario,
            kind,
            holdReplacement: true,
            replacementOutcome,
            boundaryTie: `none`,
            unloadChange,
            // A growing window needs rows beyond the old window's coverage.
            ...(kind === `collection-window` && replacementOutcome === `failure`
              ? { offset: 0 as const }
              : {}),
          }),
        })),
    )
    // Keep the original constructions intact. A separate splice makes the
    // transfer non-vacuous: the larger window and its tied prefix establish
    // multiple old demands before one retirement callback starts replay.
    const replayDemandConstructions = kinds.map((kind) => ({
      name: `retirement hands remaining demand to replay and next use for ${kind}`,
      enters: [
        `${kind}-held-replay-demand`,
        `${kind}-replay-next-use`,
      ] as const,
      build: (scenario: RetirementReceiverCase): RetirementReceiverCase => ({
        ...scenario,
        kind,
        limit: 2,
        offset: 1,
        holdReplacement: true,
        replacementOutcome: `success`,
        unloadChange: `truncate`,
        boundaryTie: kind === `collection-window` ? `none` : `before`,
      }),
    }))
    const allConstructions = [...constructed, ...replayDemandConstructions]
    const required = new Set<State>(
      allConstructions.flatMap(({ enters }) => enters),
    )
    oracleProperty({
      id: retirementReceiverProperty,
      law: {
        statement: `repairs retirement invalidation through a real subscription`,
        authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
        limits: `One ascending numeric source, one real Collection or Effect, at most one retirement-triggered replay or one additional ordering invalidation, and controlled adapter answers. No joined demand, network provider, or overlapping sync runs.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
      ],
      histories: {
        arbitrary: retirementReceiverCase,
        runs: 1200,
        fixedSeeds: [20261029],
        states: [...required],
        measured: states.filter((state) => !required.has(state)),
        constructed: allConstructions,
        bases: 20,
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (scenario, observe) => {
        const entered = new Set<State>()
        await observeComparison(scenario, observe, async () => {
          executed++
          await checkRetirementReceiver(scenario, (cut) => {
            const state: State =
              cut === `release` ||
              cut === `held-answer` ||
              cut === `failed-after-writes` ||
              cut === `superseded-answer` ||
              cut === `held-replay` ||
              cut === `held-replay-demand` ||
              cut === `replay-next-use`
                ? `${scenario.kind}-${cut}`
                : cut
            if (!entered.has(state)) {
              entered.add(state)
              counts.set(state, counts.get(state)! + 1)
            }
          })
        })
        for (const state of entered) observe(`reach`, state)
      },
      check: (_history, _observations, verdict) => verdict,
    })
  })

  // Fixed histories force a held answer in each real consumer. They use the
  // same model and comparison as the generated receiving campaign, and keep
  // mutant failure independent for the two publication paths.
  const heldReceiverCases = [
    [`collection`, `move`],
    [`collection-window`, `move`],
    [`effect`, `move`],
    [`collection`, `delete`],
    [`collection`, `delete-boundary`],
    [`collection`, `delete-tie`],
    [`collection`, `evict`],
    [`collection`, `evict-tie`],
    [`collection`, `truncate`],
    [`effect`, `truncate`],
  ] as const
  // The scenario of one held receiving case, as the old fixed test built it.
  const heldReceiverScenario = ([
    kind,
    unloadChange,
  ]: (typeof heldReceiverCases)[number]): RetirementReceiverCase => ({
    indexed: false,
    limit: unloadChange === `delete` || unloadChange === `delete-tie` ? 2 : 1,
    synchronous: false,
    offset: 0,
    holdReplacement: true,
    replacementOutcome: `success`,
    kind,
    unloadChange,
    boundaryTie:
      unloadChange === `delete-tie`
        ? `before`
        : unloadChange === `delete-boundary` || unloadChange === `evict-tie`
          ? `after`
          : `none`,
  })
  oracleProperty({
    id: `ordered-loader.retirement-receiver-fixed`,
    law: {
      statement: `repairs retirement invalidation through a real subscription`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
      limits: `One held replacement answer in each real consumer and unload change, through the generated receiving campaign's checkRetirementReceiver.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
    ],
    histories: heldReceiverCases,
    label: ([kind, unloadChange]) =>
      `receives retirement invalidation in a held ${kind} replay (unload: ${unloadChange})`,
    resolve: (cell) => ({ scenario: heldReceiverScenario(cell) }),
    model: (plan, observations) => recordedComparison(plan, observations),
    driver: (plan, observe) =>
      observeComparison(plan, observe, () =>
        checkRetirementReceiver(plan.scenario, () => {}),
      ),
    check: (_plan, _observations, verdict) => verdict,
  })

  // Either a retained covering demand replays or a new covering demand
  // replaces the released one. Only one whole-source read is necessary in
  // either case. Replay recovers the source. The earlier failed window
  // still retains its public result until an explicit move, whose rows
  // come from sorting complete provider truth.
  const fullSourceRetryReplayHistories: Array<FullSourceRetryReplayHistory> = (
    [2, 3] as const
  ).flatMap((width) =>
    ([`superseded finite demand`, `failed full-source demand`] as const).map(
      (truncateOn) => ({
        width,
        truncateOn,
        initial: Array.from({ length: 8 }, (_, i) => ({
          id: i + 1,
          rank: i + 1,
        })),
        replacement: Array.from({ length: 8 }, (_, i) => ({
          id: i + 21,
          rank: i + 1,
        })),
      }),
    ),
  )
  oracleProperty({
    id: `ordered-loader.full-source-retry-replay`,
    law: {
      statement: `A retry-triggered replay takes over a retained covering demand without reading the full source twice. A later explicit window move keeps the recovered source lease and publishes its requested window.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Replay participants and failure.`,
      limits: `An on-demand unindexed ordered Collection, one retry, one truncate, and held provider answers.`,
    },
    owns: [
      `src/query/live/ordered-source-loader.ts`,
      `src/query/live/collection-subscriber.ts`,
      `src/query/live-query-collection.ts#createLiveQueryCollection`,
    ],
    histories: {
      enumerated: fullSourceRetryReplayHistories,
      states: [
        `truncate on superseded finite demand`,
        `truncate on failed full-source demand`,
      ],
    },
    label: ({ truncateOn, width }) =>
      `window width ${width}, truncate on ${truncateOn}`,
    model: ({ initial, replacement, truncateOn, width }) => {
      const window = (rows: typeof initial, size: number) =>
        [...rows]
          .sort((left, right) => left.rank - right.rank)
          .slice(0, size)
          .map(({ id }) => id)
      const prior = window(initial, 1)
      return {
        initial: prior,
        growthFailedWithOriginal: true,
        originalFullFailure: true,
        retryUnloaded: truncateOn,
        held: { rows: prior, publications: [], fullLoads: 1 },
        settled: { rows: prior, publications: [], clearedFailure: true },
        moved: window(replacement, width + 1),
        loadsAfterReplay: 0,
        releasedReplayFullDemands: 0,
        boundedRepair: true,
      }
    },
    driver: async (history, observe) => {
      const actual = await receiveFullSourceRetryReplay(history)
      if (actual.retryUnloaded && actual.held.fullLoads > 0)
        observe(`reach`, `truncate on ${actual.retryUnloaded}`)
      observe(`retry replay`, actual)
    },
    check: (_history, observations, expected) => {
      const actual = observations.find(
        ({ checkpoint }) => checkpoint === `retry replay`,
      )?.value
      return isDeepStrictEqual(actual, expected)
        ? { kind: `pass` }
        : {
            kind: `violation`,
            checkpoint: `retry replay`,
            difference: JSON.stringify({ actual, expected }),
          }
    },
  })

  // Calibrate the shared no-leak judgment with a retained-lease observation.
  // The real release callbacks still run; only their recorded result changes
  // at comparison. This works for source and minified builds without reading
  // private members. The same history first proves the unmodified path agrees.
  const retainedLeaseCase: AuthorityCase = {
    ...ordinaryScenario,
    indexed: true,
    limit: 1,
    settledFirst: true,
    releaseFault: false,
    syncRepair: false,
    history: [{ type: `invalidate`, react: true }],
  }
  oracleProperty({
    id: `ordered-loader.retained-lease`,
    law: {
      statement: `A covering repair leaves no successful acquisition held.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
      limits: `One indexed history whose invalidation reaction issues a covering repair; its calibration changes only the recorded release result.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/indexes/btree-index.ts',
      'src/query/effect.ts#createEffect',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/ordered-source-loader.ts',
    ],
    histories: [
      {
        label: `rejects retained successful acquisition observations after a covering repair`,
        testCase: retainedLeaseCase,
      },
    ],
    label: ({ label }) => label,
    resolve: (regression) => ({ regression }),
    model: (plan, observations) => recordedComparison(plan, observations),
    driver: (plan, observe) =>
      observeComparison(plan, observe, () =>
        checkAuthorityCase(plan.regression.testCase),
      ),
    check: (_plan, _observations, verdict) => verdict,
    calibrations: [
      {
        name: `rejects retained successful acquisition observations after a covering repair`,
        law: `retained successful acquisition`,
        driver: (plan: { regression: AuthorityRegression }, observe) =>
          observeComparison(plan, observe, async () => {
            let substitutions = 0
            try {
              await checkAuthorityCase(
                plan.regression.testCase,
                undefined,
                undefined,
                (released) => {
                  if (released) substitutions++
                  return false
                },
              )
            } catch (error) {
              // Exactly the old matcher: a rejection whose message names the
              // no-leak law, after at least one substituted release.
              if (
                substitutions > 0 &&
                error instanceof Error &&
                error.message.includes(`no leak`)
              )
                rejectAt(`retained successful acquisition`, error)
              throw error
            }
            if (substitutions === 0)
              throw new Error(`no release result was substituted`)
          }),
      },
    ],
  })

  // An ordering invalidation replaces a joined-blocked repair continuation.
  // While that replacement is held, an older finite acquisition fails. The
  // failure is new debt, so its full-source read is owed at the replacement's
  // successful settlement; it does not show that replacement was stale.
  // A prior truncate and replay optionally retain the failing acquisition
  // from an older issue generation; that failure still creates repair debt.
  // Width, installed rows, offset and failure selection vary within the broad
  // authority grammar. The suffix explores later work after that checkpoint.
  const resumedRepairFailureCase = fc.record({
    priorTruncate: fc.boolean(),
    limit: fc.constantFrom(1 as const, 2 as const),
    snapshotRows: fc.constantFrom(1 as const, 3 as const),
    offset: fc.constantFrom(0 as const, 1 as const),
    selectFailure: fc.boolean(),
    suffix: fc.array(
      fc.oneof(
        authorityCommand,
        // Keep the fixed hung suffix in the grammar's shrinkable inputs.
        fc.record({ type: fc.constant(`hang` as const) }),
      ),
      { maxLength: 3 },
    ),
  })
  const driveResumedRepairFailure = async (
    history: AuthorityCase,
    observe: (checkpoint: string, value: unknown) => void,
  ) => {
    const reached = new Set<string>()
    await observeComparison(history, observe, () =>
      checkAuthorityCase(history, (state) => reached.add(state)),
    )
    for (const state of reached) observe(`reach`, state)
  }
  oracleProperty({
    id: `ordered-loader.resumed-repair-failure`,
    law: {
      statement: `A failure after a replacement repair starts requires full-source coverage without giving the replaced chain authority.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery: a superseded failure raises full-source repair debt and a running repair restarts as that read; an obsolete chain issues no further step.`,
      limits: `One controlled unindexed loader, finite installed ranks, width 1/2, offset 0/1, one/three installed rows, and up to three generated later commands. This corrects request-ledger classification and establishes no new public receiving-path claim.`,
    },
    owns: ['src/query/live/ordered-source-loader.ts'],
    histories: {
      arbitrary: resumedRepairFailureCase,
      runs: 100,
      fixedSeeds: [792273022],
      states: [
        `resumed repair with newer failure`,
        `resumed repair with older-generation failure`,
      ],
      fixed: [
        {
          name: `a superseded failure after the replacement prefix starts`,
          history: {
            priorTruncate: false,
            limit: 1,
            snapshotRows: 1,
            offset: 0,
            selectFailure: false,
            suffix: [],
          },
        },
        {
          name: `an older-generation failure after the replacement prefix starts`,
          history: {
            priorTruncate: true,
            limit: 1,
            snapshotRows: 1,
            offset: 0,
            selectFailure: false,
            suffix: [{ type: `hang` }],
          },
        },
      ],
      constructed: [
        {
          name: `a held replacement prefix then a superseded finite failure`,
          enters: [`resumed repair with newer failure`],
          build: (base) => ({ ...base, priorTruncate: false, suffix: [] }),
        },
        {
          name: `a prior truncate replay then a later older-generation failure`,
          enters: [
            `resumed repair with newer failure`,
            `resumed repair with older-generation failure`,
          ],
          build: (base) => ({ ...base, priorTruncate: true, suffix: [] }),
        },
      ],
    },
    resolve: ({
      priorTruncate,
      limit,
      snapshotRows,
      offset,
      selectFailure,
      suffix,
    }): AuthorityCase => ({
      ...ordinaryScenario,
      indexed: false,
      settledFirst: true,
      releaseFault: false,
      syncRepair: false,
      releaseInvalidates: false,
      limit,
      snapshotRows,
      offset,
      history: [
        ...(priorTruncate
          ? [{ type: `truncate` as const }, { type: `replaySucceeds` as const }]
          : []),
        { type: `invalidate`, react: true },
        { type: `joinedBusy` },
        { type: `settleNewest` },
        { type: `settle`, pick: priorTruncate ? 2 : 3, ok: true },
        { type: `settleNewest` },
        // Each new prefix boundary needs its tie and a doubled prefix.
        // Finish those answers before joined work leaves the refill deferred.
        ...Array.from(
          {
            length:
              2 *
              Math.max(
                0,
                Math.ceil(Math.log2(snapshotRows / (limit + offset))),
              ),
          },
          () => ({ type: `settleNewest` as const }),
        ),
        { type: `invalidate`, react: false },
        { type: `joinedIdle` },
        selectFailure
          ? { type: `settle`, pick: 0, ok: false }
          : { type: `failOldest` },
        { type: `settleNewest` },
        ...suffix,
      ],
    }),
    model: (history, observations) => recordedComparison(history, observations),
    driver: driveResumedRepairFailure,
    check: (history, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const reached = (state: string) =>
        observations.some(
          ({ checkpoint, value }) => checkpoint === `reach` && value === state,
        )
      if (!reached(`resumed repair with newer failure`))
        return {
          kind: `violation`,
          law: `resumed repair failure reach`,
          checkpoint: `replacement repair settlement`,
          difference: `No full-source handoff followed a failure after the resumed replacement began.`,
        }
      // The authored prelude retains the oldest acquisition across truncate.
      // Its later failure must reach the older-generation handoff too; a
      // production observation cannot decide whether this plan requires it.
      if (
        history.history[0]?.type === `truncate` &&
        history.history[1]?.type === `replaySucceeds` &&
        !reached(`resumed repair with older-generation failure`)
      )
        return {
          kind: `violation`,
          law: `older-generation repair failure reach`,
          checkpoint: `replacement repair settlement`,
          difference: `No full-source handoff followed an older-generation failure after the resumed replacement began.`,
        }
      return verdict
    },
    calibrations: [
      {
        name: `rejects a construction whose later failure was not delivered`,
        history: {
          constructed: `a held replacement prefix then a superseded finite failure`,
        },
        law: `resumed repair failure reach`,
        difference: `No full-source handoff`,
        driver: (history, observe) =>
          driveResumedRepairFailure(
            {
              ...history,
              history: history.history.filter(
                (command) =>
                  command.type !== `failOldest` &&
                  !(command.type === `settle` && !command.ok),
              ),
            },
            observe,
          ),
      },
      {
        name: `rejects missing older-generation reach while newer-failure reach remains`,
        history: {
          constructed: `a prior truncate replay then a later older-generation failure`,
        },
        law: `older-generation repair failure reach`,
        difference: `No full-source handoff followed an older-generation failure`,
        driver: (history, observe) =>
          driveResumedRepairFailure(history, (checkpoint, value) => {
            if (
              checkpoint !== `reach` ||
              value !== `resumed repair with older-generation failure`
            )
              observe(checkpoint, value)
          }),
      },
    ],
  })

  describe(`holds, retires, and recovers requests under generated settlement orders`, () => {
    // Campaign-local counters preserve the legacy history minima; fixed examples
    // and the framework's determinism check do not contribute to them.
    const states = [
      `current-request-error`,
      `cleanup-fault-current-request-error`,
      `retirement-invalidation`,
      `retirement-with-release-fault`,
      `retirement-with-truncate`,
      `retirement-with-dispose`,
      `retirement-with-reentrant-pass`,
      `retirement-with-offset`,
      `retirement-with-retry-timer`,
      `retirement-with-later-chains`,
      `retirement-with-full-source-plan`,
      // The ordering epoch moved while a repair continuation was owed: the
      // premise of the no-obsolete-step law.
      `continuation-before-epoch-move`,
      `superseded failure followed by repair settlement`,
    ] as const
    const hungReplayState = `hung-finite-replay-participant`
    const replacedReplayState = `replacement-after-hung-finite-participant`
    // Answer the old tie, then hang a finite prefix begun inside replay. A
    // second truncate changes which attempt holds the barrier. The end check
    // still requires an invalidation to start repair after replacement.
    const hungReplayHistory: Array<AuthorityCommand> = [
      truncateCommand,
      { type: `settle`, pick: 0, ok: true },
      { type: `move`, delta: 0 },
      hangCommand,
    ]
    const withHungReplay = (base: AuthorityCase): AuthorityCase => ({
      ...ordinaryScenario,
      indexed: false,
      limit: base.limit,
      settledFirst: true,
      releaseFault: false,
      syncRepair: false,
      releaseInvalidates: false,
      snapshotRows: base.snapshotRows,
      offset: base.offset,
      history: hungReplayHistory,
    })
    type State = (typeof states)[number]
    let counts = new Map<State, number>()
    let executed = 0
    let supersededFailures = 0
    let staleSettlementsAfterRepair = 0
    let supersededFailuresAfterRepair = 0
    let checkedStrandPremises = 0
    let deferredShapes = 0
    let releaseFaults = 0
    let syncRepairs = 0
    let invalidatingPages = 0
    // Measured, not gated: graph passes in the stale self-release.
    let unblockedReleasePasses = 0
    let later = {
      unexpressibleBoundaries: 0,
      joinedDeferrals: 0,
      ignoredReportsBeforeSettle: 0,
      ignoredReportsInsideFirstPage: 0,
      repairedReportsOnOwnPage: 0,
      truncates: 0,
      replayFailures: 0,
      optimisticDepartures: 0,
      sourceDeletes: 0,
      timerRetries: 0,
      shrinkingMoves: 0,
      reentrantTruncates: 0,
      stackedTruncates: 0,
      truncatesAfterFailedReplay: 0,
      reentrantPasses: 0,
      disposals: 0,
      startThrows: 0,
      startThrowsDuringFailure: 0,
      costChecks: 0,
      costChecksAcrossTruncate: 0,
      hungRequests: 0,
      offsetWindows: 0,
    }

    beforeEach(() => {
      counts = new Map(states.map((state) => [state, 0]))
      executed = 0
      supersededFailures = 0
      staleSettlementsAfterRepair = 0
      supersededFailuresAfterRepair = 0
      checkedStrandPremises = 0
      deferredShapes = 0
      releaseFaults = 0
      syncRepairs = 0
      invalidatingPages = 0
      unblockedReleasePasses = 0
      later = {
        unexpressibleBoundaries: 0,
        joinedDeferrals: 0,
        ignoredReportsBeforeSettle: 0,
        ignoredReportsInsideFirstPage: 0,
        repairedReportsOnOwnPage: 0,
        truncates: 0,
        replayFailures: 0,
        optimisticDepartures: 0,
        sourceDeletes: 0,
        timerRetries: 0,
        shrinkingMoves: 0,
        reentrantTruncates: 0,
        stackedTruncates: 0,
        truncatesAfterFailedReplay: 0,
        reentrantPasses: 0,
        disposals: 0,
        startThrows: 0,
        startThrowsDuringFailure: 0,
        costChecks: 0,
        costChecksAcrossTruncate: 0,
        hungRequests: 0,
        offsetWindows: 0,
      }
    })
    afterEach(({ task }) => {
      if (
        !isGeneratedOracleCampaign(task.name) ||
        task.result?.state === `fail`
      )
        return
      process.stderr.write(
        `${authorityProperty} ${task.name} ${JSON.stringify({ histories: executed, ...Object.fromEntries(counts), unblockedReleasePasses, costChecksAcrossTruncate: later.costChecksAcrossTruncate })}\n`,
      )
      if (oracleReplayRequested()) return
      for (const state of states)
        expect(
          counts.get(state),
          `${state} history minimum`,
        ).toBeGreaterThanOrEqual(
          state === `retirement-with-full-source-plan` ? 5 : 20,
        )
      expect(supersededFailures).toBeGreaterThan(0)
      expect(staleSettlementsAfterRepair).toBeGreaterThan(0)
      expect(supersededFailuresAfterRepair).toBeGreaterThan(0)
      expect(checkedStrandPremises).toBeGreaterThan(0)
      expect(deferredShapes).toBeGreaterThan(0)
      expect(releaseFaults).toBeGreaterThan(0)
      expect(syncRepairs).toBeGreaterThan(0)
      expect(invalidatingPages).toBeGreaterThan(0)
      for (const [dimension, count] of Object.entries(later)) {
        if (
          dimension === `startThrowsDuringFailure` ||
          dimension === `ignoredReportsInsideFirstPage` ||
          dimension === `repairedReportsOnOwnPage`
        )
          continue
        expect(count, dimension).toBeGreaterThan(0)
      }
    })
    oracleProperty({
      id: authorityProperty,
      law: {
        statement: `holds, retires, and recovers requests under generated settlement orders`,
        authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
        limits: `A controlled subscription records request authority through each step, including whether a covering read starts during repair settlement with no joined or replay hold.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
      ],
      histories: {
        arbitrary: authorityCaseArbitrary,
        runs: 10000,
        fixedSeeds: [20261016],
        measured: [`superseded failure followed by repair settlement`],
        states: [hungReplayState, replacedReplayState],
        constructed: [
          {
            name: `a hung finite acquisition holds its replay`,
            enters: [hungReplayState],
            build: withHungReplay,
          },
          {
            name: `a newer truncate replaces a hung finite replay acquisition`,
            enters: [replacedReplayState],
            build: (base) => ({
              ...withHungReplay(base),
              history: [...hungReplayHistory, truncateCommand],
            }),
          },
        ],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) => {
        const coveringReadState = `superseded failure followed by repair settlement`
        const entered = new Set<State>()
        const replayStates = new Set<
          typeof hungReplayState | typeof replacedReplayState
        >()
        await observeComparison(history, observe, async () => {
          executed++
          const enter = (state: State) => {
            if (!counts.has(state))
              throw new Error(`Undeclared loader state: ${state}`)
            if (!entered.has(state)) {
              entered.add(state)
              counts.set(state, counts.get(state)! + 1)
            }
          }
          const testCase = history

          const observation = await checkAuthorityCase(testCase, (state) => {
            if (state === hungReplayState || state === replacedReplayState)
              replayStates.add(state)
          })
          if (observation.releaseInvalidations > 0) {
            enter(`retirement-invalidation`)
            if (observation.releaseFaults > 0)
              enter(`retirement-with-release-fault`)
            if (observation.reentrantTruncates > 0)
              enter(`retirement-with-truncate`)
            if (observation.disposals > 0) enter(`retirement-with-dispose`)
            if (observation.reentrantPasses > 0)
              enter(`retirement-with-reentrant-pass`)
            if (observation.offsetWindows > 0) enter(`retirement-with-offset`)
            if (testCase.retryTimer) enter(`retirement-with-retry-timer`)
            if (testCase.requiresFullSource)
              enter(`retirement-with-full-source-plan`)
            if (observation.retirementSuccessorChains > 1)
              enter(`retirement-with-later-chains`)
          }
          if (observation.epochMovesWithContinuation > 0)
            enter(`continuation-before-epoch-move`)
          if (observation.coveringReadHandoffs > 0) enter(coveringReadState)
          if (observation.requestErrorChecks > 0) {
            enter(`current-request-error`)
            if (observation.releaseFaults > 0)
              enter(`cleanup-fault-current-request-error`)
          }
          supersededFailures += observation.supersededFailures
          staleSettlementsAfterRepair += observation.staleSettlementsAfterRepair
          supersededFailuresAfterRepair +=
            observation.supersededFailuresAfterRepair
          checkedStrandPremises += observation.checkedStrandPremises
          deferredShapes += observation.deferredStrandShapes
          releaseFaults += observation.releaseFaults
          syncRepairs += observation.syncRepairs
          invalidatingPages += observation.invalidatingPages
          unblockedReleasePasses += observation.unblockedReleasePasses
          for (const key of Object.keys(later) as Array<keyof typeof later>) {
            later[key] += observation[key]
          }
        })
        if (entered.has(coveringReadState)) observe(`reach`, coveringReadState)
        for (const state of replayStates) observe(`reach`, state)
      },
      check: (_history, _observations, verdict) => verdict,
      timeout: 120_000,
    })
  })

  // The report laws need premises that the broad grammar rarely lines up.
  // Each history here starts with one of these prefixes over random case
  // parameters, then a random suffix:
  // - the first page and its tie settle, then a report: the window is
  //   inside the loader's own first page, so the report is ignored;
  // - the same, but a head insert first moves the page's end before the tie
  //   the loader read, so the report is unproven;
  // - an invalidation whose reaction waits, then a report that reacts: a
  //   repair is owed;
  // - an invalidation that starts its repair, then a report while that
  //   repair is in flight;
  // - a two-row window whose first page and tie settle, then shrinks to one
  //   row before a report: the page read past the window, which proves it;
  // - the moved-end prefix with the loader disposed before the report, which
  //   the dispose law then judges;
  // - the moved-end prefix with a `-Infinity` head row, so no cursor can
  //   express the page's new end;
  // - a one-row window whose page and tie settle, then a `-Infinity` head
  //   row and an invalidation: the repair's boundary has no cursor, so it
  //   falls back to a full-source read, and a report follows over it;
  // - a plan that reads only the full source, then a report over it.
  // A release that truncates or disposes would end the quiet history, so
  // no prefix allows one.
  const unprovenReportProperty = `ordered-loader.unproven-report`
  const reportPrefixes: Array<{
    history: Array<AuthorityCommand>
    fullSource?: boolean
    narrow?: boolean
    wide?: boolean
  }> = [
    {
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `settle`, pick: 0, ok: true },
        { type: `report`, react: true },
      ],
    },
    {
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `settle`, pick: 0, ok: true },
        { type: `headInsert` },
        { type: `report`, react: true },
      ],
    },
    {
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `settle`, pick: 0, ok: true },
        { type: `invalidate`, react: false },
        { type: `report`, react: true },
      ],
    },
    {
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `settle`, pick: 0, ok: true },
        { type: `invalidate`, react: true },
        { type: `report`, react: true },
      ],
    },
    {
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `settle`, pick: 0, ok: true },
        { type: `move`, delta: -1 },
        { type: `report`, react: true },
      ],
      wide: true,
    },
    {
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `settle`, pick: 0, ok: true },
        { type: `headInsert` },
        { type: `dispose` },
        { type: `report`, react: true },
      ],
    },
    {
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `settle`, pick: 0, ok: true },
        { type: `headInsert`, unexpressible: true },
        { type: `report`, react: true },
      ],
      // The end is the `-Infinity` row only in a one-row window.
      narrow: true,
    },
    {
      history: [
        { type: `settle`, pick: 0, ok: true },
        { type: `settle`, pick: 0, ok: true },
        { type: `headInsert`, unexpressible: true },
        { type: `invalidate`, react: true },
        { type: `settleNewest` },
        { type: `settleNewest` },
        { type: `settleNewest` },
        { type: `report`, react: true },
      ],
      narrow: true,
    },
    { history: [{ type: `report`, react: true }], fullSource: true },
  ]
  const unprovenReportCase: fc.Arbitrary<AuthorityCase> = fc
    .tuple(
      authorityCaseArbitrary,
      fc.constantFrom(...reportPrefixes),
      fc.array(authorityCommand, { maxLength: 8 }),
    )
    .map(([testCase, prefix, rest]) => ({
      ...testCase,
      settledFirst: true,
      requiresFullSource: prefix.fullSource === true,
      ...(prefix.wide ? { limit: 2 as const, offset: 0 as const } : {}),
      ...(prefix.narrow ? { limit: 1 as const, offset: 0 as const } : {}),
      snapshotRows: 3,
      needsMore: false,
      releaseTruncates: false,
      releaseDisposes: false,
      history: [...prefix.history, ...rest],
    }))

  describe(`answers each loaded-subset report as its coverage requires`, () => {
    // Campaign-local counters preserve the legacy history minima; fixed examples
    // and the framework's determinism check do not contribute to them.
    const states = [
      `repairedReportsOnOwnPage`,
      `ignoredReportsInsideFirstPage`,
      `ignoredReportsOverFullSource`,
      `ignoredReportsOverFallback`,
      `movedEndReports`,
      `reportsPastWindow`,
      `reportsAfterDispose`,
      `unexpressibleEndReports`,
      `reportsOwingRepair`,
      `reportsDuringWork`,
    ] as const
    type State = (typeof states)[number]
    let counts = new Map<State, number>()
    let executed = 0

    beforeEach(() => {
      counts = new Map(states.map((state) => [state, 0]))
      executed = 0
    })
    afterEach(({ task }) => {
      if (
        !isGeneratedOracleCampaign(task.name) ||
        task.result?.state === `fail`
      )
        return
      process.stderr.write(
        `${unprovenReportProperty} ${task.name} ${JSON.stringify({ histories: executed, ...Object.fromEntries(counts) })}\n`,
      )
      if (oracleReplayRequested()) return
      for (const state of states)
        expect(
          counts.get(state),
          `${state} history minimum`,
        ).toBeGreaterThanOrEqual(20)
    })
    oracleProperty({
      id: unprovenReportProperty,
      law: {
        statement: `answers each loaded-subset report as its coverage requires`,
        authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
        limits: `The existing request-ledger and receiving grammars retain their bounded laws and observation checkpoints; no coverage expansion.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
      ],
      histories: {
        arbitrary: unprovenReportCase,
        runs: 1000,
        fixedSeeds: [20261023],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, async () => {
          executed++
          const entered = new Set<State>()
          const enter = (state: State) => {
            if (!counts.has(state))
              throw new Error(`Undeclared loader state: ${state}`)
            if (!entered.has(state)) {
              entered.add(state)
              counts.set(state, counts.get(state)! + 1)
            }
          }
          const testCase = history

          const observation = await checkAuthorityCase(testCase)
          for (const state of states) {
            if (observation[state] > 0) enter(state)
          }
        }),
      check: (_history, _observations, verdict) => verdict,
      timeout: 120_000,
    })
  })
})
