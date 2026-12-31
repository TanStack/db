/**
 * # Request authority under generated settlement orders
 *
 * This oracle owns the ordered source loader's request authority: which reads
 * it issues, holds and releases while requests settle in any order around
 * ordering invalidations, reports, truncates and window moves, checked on a
 * ledger of the requests a subscription observes. It owns
 * `src/query/live/ordered-source-loader.ts`; its real-Subscription receivers
 * also own `subscription.ts`, `collection-subscriber.ts`,
 * `collection-config-builder.ts`, `ordered-snapshots.ts`, `sync.ts`,
 * `btree-index.ts`, `compiler/index.ts`, `createCollection`,
 * `createLiveQueryCollection` and `createEffect`.
 *
 * ```ts
 * loader.invalidateSourceOrdering() // → at most one repair chain per ordering epoch and no full-source read, when loading is quiet and a bounded repair is available
 * loader.loadMore()                 // → a read, when loading is quiet, unless a full-source read covers the source
 *                                   // → the newest request's participant, when the call leaves that request in flight
 * loader.revalidateLoadedCoverage() // → no request, when a held full-source read since the last truncate covers the source
 * loader.dispose()                  // → no later request and no release, even as earlier requests settle
 * ```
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
 *   Once a growing repair chain succeeds, its settled smaller prefixes must
 *   retire: its largest prefix covers them. Keeping their acquisition leases
 *   would make the adapter repeat obsolete first-page work on later refetches.
 *   Ordinary prefix growth has the same strict smaller/larger obligation.
 *   The ledger checks it immediately after each prefix applies, before a
 *   later repair or cleanup can hide a missed release. A later already-applied
 *   covering prefix can retire an older request at that older request's own
 *   completion; ties and unfinished acquisitions remain held.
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
 *   A controlled release callback that still throws reports its exact error
 *   once through the uncaught microtask channel. A successful stale finite
 *   request stays fulfilled. Native Subscription catches adapter unload errors
 *   before the loader, so this judges only the controlled callback boundary.
 *   A synchronous start failure of an authoritative request, after a settled
 *   source request, reaches its initiating call as that exact error. The
 *   synchronous-start-failure property judges this identity.
 * - **Abort and late answer:** a newer truncate aborts the prior in-flight
 *   acquisitions before its replacement replay (subscription.ts, replay start).
 *   An aborted participant resolves at its abort. Its late answer decides nothing
 *   and issues no request (ARCHITECTURE.md, Source cancellation and Replay
 *   participants and failure). Only the abort properties enable this dimension.
 * - **Covering transport failure:** a full-source transport that fails after a
 *   replay reacquired its demand keeps its coverage and its lease, so a later
 *   window move releases nothing (ARCHITECTURE.md, Ordered requests: a
 *   full-source transport that fails after a replay reacquired its demand leaves
 *   the coverage and its lease in place).
 * - **Participant of loadMore:** a driver's loadMore call that leaves its newest
 *   request in flight returns that request's participant. The caller tracks the
 *   returned promise (collection-subscriber.ts), so a window operation waits for
 *   it (ARCHITECTURE.md, Atomic window publication: a window operation waits for
 *   every participant of its chain). The law judges only driver calls.
 * - **Boundary-read failure:** provider fulfillment does not establish usable
 *   source coverage when the following local boundary read throws. The same
 *   failed-acquisition law blocks ordinary retry and requires full-source
 *   recovery on the next explicit operation. A synchronous result is still
 *   provisional: the initiating call throws its original error and reports
 *   no success. A Promise result rejects its held acquisition participant
 *   with that same error. The directed histories observe this component
 *   boundary; they do not establish a real host's public snapshot outcome.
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
 *   own order must not leave a repair that nothing resumes. Loading is not
 *   quiet while a truncate replay waits on an acquisition the provider never
 *   answers: the replay publishes only after that acquisition settles
 *   (ARCHITECTURE.md, Replay participants), the subscriber skips ordinary
 *   passes while the replay is pending (collection-subscriber.ts, its
 *   load-more check), and recovery from a silent provider belongs to the
 *   adapter or the subscription lifecycle (ARCHITECTURE.md, Ordered requests,
 *   continuation, and recovery).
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
 * the history, a drain finishes joined work, settles each truncate replay,
 * including one a release starts during the drain, settles every in-flight
 * request that is not hung, and runs ordinary passes until the loader issues
 * nothing new. No strand is checked at that point. Then, if an own
 * failure still blocks the loader, one explicit window move retries it and
 * the drain runs again. No leak is checked next only if replay completed,
 * then progress. Leases observed held during a blocked replay must retire after
 * a later successful replay, including when a newer truncate supersedes it.
 *
 * ## Limits
 *
 * The fake subscription's installed rows move only through the unexpressible
 * boundary and a head insert. Its ordered reads apply a tie's equality, a
 * cursor, and a limit as the subscription's reads do. Publication holds are outside this
 * property; other tests here own them. The laws do not judge requests issued
 * before a truncate, which the replay owns. The loader has no request
 * timeout, so a hung authoritative request may hold its work slot: progress
 * is not required then, the leak law does not judge the unfinished chain,
 * and the strand law accepts recovery that is owed behind it. A failed replay stays pending until the drain
 * settles it. The fake releases an acquisition when the loader calls its
 * release; it does not model an adapter that removes rows later. The
 * no-stale-step law sees an obsolete step only when it succeeds and its
 * settlement then starts the replacement; a hung or failed obsolete step
 * is not judged by it.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { getBuilderFromConfig } from '../../src/query/live/collection-registry.js'
import {
  OrderedLoaderInvariantError,
  OrderedSourceLoader,
} from '../../src/query/live/ordered-source-loader.js'
import { PropRef } from '../../src/query/ir.js'
import { getActivePublicationContext } from '../../src/scheduler.js'
import {
  captureMicrotaskErrors,
  captureUnhandledRejections,
  flushPromises,
} from '../utils.js'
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
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import {
  compareAt,
  observeComparison,
  recordedComparison,
  rejectAt,
} from './ordered-comparison-oracle.js'
import {
  checkNativeReplayListenerFulfillment,
  checkRetirementProgress,
  enteredNativeReadTurnover,
  enteredNativeReplayListenerState,
  nativeReplayListenerState,
  prefixHasLaterAppliedCoverage,
} from './ordered-source-loader-state-model-oracle.js'
import { receiveNativeReplayListenerOrder } from './ordered-replay-result-order-driver.js'
import { receiveNativeReadTurnover } from './ordered-native-read-turnover-driver.js'
import { receiveFullSourceRetryReplay } from './ordered-full-source-replay-driver.js'
import {
  createDeferred,
  createOrderByInfo,
  fakeOrderedLoaderSubscription,
} from './ordered-source-loader-support.js'
import type { NativeReadTurnoverOmission } from './ordered-native-read-turnover-driver.js'
import type {
  NativeReadTurnoverHistory,
  NativeReplayListenerHistory,
  PrefixAcquisitionScope,
} from './ordered-source-loader-state-model-oracle.js'
import type { NativeReplayListenerOmission } from './ordered-replay-result-order-driver.js'
import type { DeltaEvent } from '../../src/query/effect.js'
import type { Observation, Verdict } from '../oracle-property.js'
import type { FullSourceRetryReplayHistory } from './ordered-full-source-replay-driver.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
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
  // The subscription aborted the acquisition's signal and then released it
  // (subscription.ts, releaseAcquisition). An abort ends the load for core:
  // its later answer decides nothing (ARCHITECTURE.md, Source cancellation).
  aborted: boolean
  // The provider answered an aborted acquisition after the abort.
  lateAnswered: boolean
  controller: AbortController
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
  // Aborts the oldest in-flight acquisition that is not the newest request, while
  // a newer request is in flight (the subscription's per-acquisition abort).
  | { type: `abortStale` }
  | { type: `replayFails` }
  | { type: `optimisticDeparture` }
  | { type: `sourceDelete`; react: boolean }
  | { type: `timer` }
  | { type: `hang`; newest?: boolean }
  | { type: `dispose` }
  | { type: `startThrows` }
  | { type: `failOldestThrowingRecovery` }
  // The provider answers an acquisition that a truncate aborted, after the abort.
  | { type: `lateAnswer`; ok: boolean }

type AuthorityCase = {
  indexed: boolean
  limit: 1 | 2
  // Settle the first page before the history. A bounded repair needs a
  // settled request; without one an invalidation reads the full source.
  settledFirst: boolean
  // The first release callback throws, as an adapter's cleanup can.
  releaseFault: boolean
  // Omission keeps the historical first-release behavior. A targeted fault
  // waits for the named controlled callback without consuming earlier releases.
  releaseFaultTarget?: `none` | `first-release` | `stale-finite-self-release`
  // A bounded repair's prefix answers at once, as an eager indexed source
  // does, and its rows change graph input.
  syncRepair: boolean
  // This directed component history fails one production boundary read after
  // its provider has answered successfully. Both modes keep the same eager,
  // indexed source; only the acquisition result's settlement changes.
  boundaryReadFailure?: `literal-true` | `promise`
  // The host's report callback throws on the first synchronous success of a
  // loader request, as a host publication step can. The callback is the
  // loader's result callback, so its exact error must reach the initiating call.
  hostReportFault?: true
  // The host attaches no handler to a held participant, so the loader's own
  // handling is the only guard against an unhandled rejection.
  unobservedHold?: true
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
  // A newer truncate aborts every prior acquisition before the replacement
  // replay (subscription.ts, replay start; ARCHITECTURE.md, Replay participants
  // and failure). Only the abort properties enable it, so the shared grammar
  // and its replay calibrations keep their histories.
  abortsReplacedAcquisitions?: boolean
  // The subscription's adapter starts a truncate synchronously inside its first
  // loadSubset call, before that call returns its result. The sweep aborts the
  // starting demand, so the loader sees a pre-aborted signal (subscription.ts,
  // the truncate sweep and startSubsetDemand; ARCHITECTURE.md, Source cancellation).
  truncatesAtStart?: boolean
  history: Array<AuthorityCommand>
}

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
  { weight: 1, arbitrary: fc.constant({ type: `truncate` as const }) },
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
  { weight: 1, arbitrary: fc.constant({ type: `hang` as const }) },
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
  authorityCaseFields.map(legalReleaseInvalidation, (history) => {
    if (
      (history as AuthorityCase).syncRepair &&
      (history as AuthorityCase).releaseInvalidates
    )
      throw new Error(`An eager repair has no invalidating adapter unload.`)
    return {
      ...(history as AuthorityCase),
      releaseInvalidates:
        (history as AuthorityCase).releaseInvalidates ?? false,
    }
  })

type AuthorityObservation = {
  // The boundary-read adjunct receives the native-style logical retirement
  // callback. Keep every invocation, including calls after owner retirement,
  // separate from the physical release recorded by the shared ledger.
  boundaryReadRetirements?: Array<{
    request: number
    retired: boolean
    primaryFailure: boolean
  }>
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

// These additional histories reuse the receiver's independent full-sort window,
// exact callback deltas, and chosen-window settlement checks. The observations
// below certify premises; they compute no expected rows.
type RepairCompletionProbe = {
  kind: `applied-prefix-move` | `applied-prefix-delete` | `unseen-boundary-tie`
  reached: (cut: string) => void
  diagnostic?: (fact: Record<string, unknown>) => void
}

// The adjunct grammar holds the first finite tie only after its rows apply.
// Settling it before repair exercises retirement's ordinary pass; settling it
// after repair exercises the obsolete request's own release. These are promise
// settlement cuts, not held row application or an already-published window.
type FiniteRetirementSettlement = `before-repair` | `after-repair`

// This adjunct starts only after initial-query readiness. Its input chooses
// external outcomes and schedules, not loader or builder state. P applies its
// exact ordinary answer but holds its Promise while a source mutation starts R.
// B retries/supersedes after R answers. The existing full-provider sort predicts
// each public window; native request facts certify only receiving premises.
type ReadyOrdinaryRetryCase = {
  repairOutcome: 'success' | 'failure'
  ordinarySettlement: 'before-retry' | 'after-retry'
  ordinaryOutcome: 'success' | 'failure'
  retryOutcome: 'success' | 'failure'
  sourceChange: 'move' | 'delete'
  direction: 'asc' | 'desc'
  // Only B uses the foreign Collection's actual publication callback. W1
  // remains standalone, so this axis changes only the retry's receiving cut.
  invocation?: 'unrelated-publication'
  reached: () => void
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
type NativeRestartWindowModel = {
  rows: ReadonlyArray<{ id: number; rank: number }>
  window: { offset: number; limit: number }
}
type NativeRestartWindowObservation = {
  outcome: { ok: true } | { ok: false; error: unknown }
  status: string
  rows: ReadonlyArray<{ id: number; rank: number }>
  window: { offset: number; limit: number } | undefined
  lastCallbackRows: ReadonlyArray<{ id: number; rank: number }> | undefined
}

// The receiver supplies its independent provider-truth full sort, not rows
// inferred from an acquisition or production cursor. This one public judgment
// is used by normal execution and by corrupted-observation calibration.
function judgeNativeRestartWindow(
  actual: NativeRestartWindowObservation,
  model: NativeRestartWindowModel,
): Verdict {
  const expected: NativeRestartWindowObservation = {
    outcome: { ok: true },
    status: `ready`,
    rows: model.rows,
    window: model.window,
    lastCallbackRows: model.rows,
  }
  return isDeepStrictEqual(actual, expected)
    ? { kind: `pass` }
    : {
        kind: `violation`,
        law: `restart complete-window publication`,
        checkpoint: `fresh sync run after cleanup`,
        difference: `The restarted live-query Collection did not publish its own complete initial window.`,
        values: { actual, expected },
      }
}

// The added receiver histories retain source observations separately from the
// existing full-sort judgment. This input controls external answer timing and
// numeric data only; it reads no loader or builder state.
type SuccessorCoverageHistory = {
  mode: `page-tie` | `covered-prefix` | `full-source`
  direction: `asc` | `desc`
  offset: 0 | 1
  limit: 1 | 2
  translation: number
  step: number
  multiplicity: 2 | 3
  keyPosition: `before` | `after`
  answerOrder: `before-B` | `after-B`
}
type SuccessorRequestObservation = {
  index: number
  finished: boolean
  outcome: `pending` | `fulfilled` | `rejected`
  applied: boolean
  role: `ordinary` | `held-finite` | `source-gated`
  resultKind: string
  done: Promise<void>
  options: {
    refetch: boolean
    ordered: boolean
    filtered: boolean
    cursor: boolean
    limit: number | undefined
    offset: number | undefined
  }
}
type SuccessorCoverageInput = {
  history: SuccessorCoverageHistory
  observe: (checkpoint: string, value: unknown) => void
  reached: (
    cut:
      | `finite applied with result held`
      | `repair applied before A`
      | `A source gate held`
      | `old finite fulfilled before B`
      | `later page end omits a tie peer`
      | `public windows compared at source fixed point`,
  ) => void
  requests: Array<SuccessorRequestObservation>
}

// This is the receiver's existing independent finite full-sort rule, factored
// for the target history and already-covered/full-source neighbors. Its input
// is provider truth, never production's boundary or installed rows.
function successorReferenceWindow(
  rows: Iterable<{ id: number; rank: number }>,
  direction: `asc` | `desc`,
  offset: number,
  limit: number,
) {
  const sign = direction === `asc` ? 1 : -1
  return [...rows]
    .sort((a, b) => sign * (a.rank - b.rank) || a.id - b.id)
    .slice(offset, offset + limit)
    .map(({ id, rank }) => ({ id, rank }))
}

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
      | `held-replay`,
  ) => void,
  finiteRetirement?: {
    settlement: FiniteRetirementSettlement
    reached: () => void
    olderPublicationHoldReached?: () => void
    failedSupersession?: {
      kind:
        | `provider-throw`
        | `provider-reject`
        | `graph-call-throw`
        | `graph-native-throw`
      reached: (cut: `older held` | `newer failed` | `older settled`) => void
      hostRejections?: (reasons: ReadonlyArray<unknown>) => void
      // This additive receiving path cleans up inside the native projection.
      // It judges the next run, without choosing error precedence for the old.
      restartAfterCleanup?: {
        reached: (
          cut: `cleanup before throw` | `cleaned-up` | `restarted`,
        ) => void
        observe: (
          actual: NativeRestartWindowObservation,
          model: NativeRestartWindowModel,
        ) => void
      }
    }
    // A later ordinary cursor page stays pending after the repair finished.
    // The old finite answer then settles before a second larger window starts.
    ordinarySuccessor?: {
      direction: `asc` | `desc`
      // The default still supplies both bounds on every move. The separate
      // partial-window history omits only its second ordinary move's offset.
      partialSecond?: boolean
      coverage?: SuccessorCoverageInput
      reached: () => void
    }
    retryPublication?: ReadyOrdinaryRetryCase
    diagnostic?: (event: Record<string, unknown>) => void
  },
  repairCompletion?: RepairCompletionProbe,
): Promise<void> {
  const successorCoverage = finiteRetirement?.ordinarySuccessor?.coverage
  const finiteSettlement = finiteRetirement?.settlement
  const ordinarySuccessor = finiteRetirement?.ordinarySuccessor
  const retryPublication = finiteRetirement?.retryPublication
  let cleanupRetryInvocation: (() => Promise<void>) | undefined
  // flushPromises schedules one setTimeout(0) host turn. Only this adjunct
  // freezes host timers to hold the 250/500 ms repair backoff. Schedule the
  // same zero turn, then advance by exactly zero; native Promise, receipt,
  // and event continuations still run. No result depends on elapsed latency.
  const flushReceiverPromises = retryPublication
    ? async () => {
        const nextTurn = flushPromises()
        await vi.advanceTimersByTimeAsync(0)
        await nextTurn
      }
    : flushPromises
  const failedSupersession = finiteRetirement?.failedSupersession
  const supersessionFailure = new Error(`superseding window failed`)
  let supersessionHostErrors:
    ReturnType<typeof captureUnhandledRejections> | undefined
  let failNextSupersedingAcquisition = false
  let supersedingAcquisitionFailures = 0
  let supersedingProjectionTarget: number | undefined
  let supersedingProjectionArmed = false
  let supersedingProjectionFailures = 0
  let insideSupersedingWindowCall = false
  let projectionThrewInsideWindowCall = false
  let nativeSupersedingDeliveries = 0
  let nativeSupersedingReceiptWasLiteral = false
  let cleanupDuringSupersession: Promise<void> | undefined
  let cleanupFromNativeProjection: (() => void) | undefined
  const direction =
    ordinarySuccessor?.direction ?? retryPublication?.direction ?? `asc`
  const directionFactor = direction === `asc` ? 1 : -1
  let requestedLimit: number = scenario.limit
  type Row = { id: number; rank: number }
  const coverageHistory = successorCoverage?.history
  const rankValue = (value: number) =>
    coverageHistory
      ? coverageHistory.translation + coverageHistory.step * value
      : value
  const windowOffset =
    scenario.kind === `collection-window`
      ? 1 - scenario.offset
      : scenario.offset
  const truth = new Map<number, Row>(
    // The applied-prefix overlap needs a later unknown replacement even at
    // offset 1 / width 2; the old seven-row domain remains unchanged by default.
    Array.from(
      { length: repairCompletion || retryPublication ? 16 : 7 },
      (_, i) => i + 1,
    ).map((id) => [id, { id, rank: rankValue(id) }]),
  )
  if (coverageHistory) {
    const p = scenario.offset + scenario.limit
    const firstLaterRank = direction === `asc` ? p + 2 : 6 - p
    for (let index = 0; index < coverageHistory.multiplicity - 1; index++) {
      const id = coverageHistory.keyPosition === `before` ? -index : 100 + index
      truth.set(id, { id, rank: rankValue(firstLaterRank) })
    }
  }
  if (successorCoverage)
    successorCoverage.observe(
      `provider truth geometry before acquisition`,
      [...truth.values()].map((row) => ({ ...row })),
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
    directionFactor * (left.rank - right.rank) || left.id - right.id
  const installed = new Map<number, Row>()
  const starts: Array<number> = []
  const publications: Array<{ at: number; rows: Array<Row> }> = []
  const collectionCallbacks: Array<{
    at: number
    armed: boolean
    status: string
    stateRevision: number
    layoutRevision: number
    keys: Array<string | number>
    rows: Array<Row>
    expectedRows: Array<Row>
    changes: Array<{
      type: string
      key: string | number
      value: Row
      previousValue: Row | undefined
    }>
  }> = []
  const effectRows = new Map<number, Row>()
  const effectEvents: Array<DeltaEvent<Row, number>> = []
  const replacement = createDeferred()
  const successor = createDeferred()
  const finiteAnswer = createDeferred()
  const ordinaryAnswer = createDeferred()
  const retryRepairAnswer = createDeferred()
  const ordinaryFailure = new Error('older ordinary acquisition failed')
  const retryRepairFailure = new Error('newer authoritative repair failed')
  const retryFailure = new Error('explicit replacement acquisition failed')
  const ordinaryAppliedRows: Array<Row> = []
  let retryRepairArmed = false
  let retryRepairOptions: LoadSubsetOptions | undefined
  let retryRepairApplied = false
  let retryRepairSettled = false
  let retryCallStarted = false
  let retryFailureApplied = false
  let retryMutationInProgress = false
  const retryMutationKeys = new Set<number>()
  const retrySentMutationKeys = new Set<number>()
  let holdOrdinary = false
  const ordinaryRequests: Array<{
    options: LoadSubsetOptions
    settled: boolean
    applied?: boolean
  }> = []
  // Without a tie, the first prefix's last key is offset + limit. Its tie
  // acquisition has already contributed that row before we hold settlement.
  const movedId = finiteSettlement
    ? [...truth.values()].sort(byOrder)[scenario.offset + scenario.limit - 1]!
        .id
    : 1
  let heldFiniteOptions: LoadSubsetOptions | undefined
  let heldFiniteApplied = false
  let finiteAnswerResolved = false
  let fulfilledRepairLoads = 0
  let pendingRepairLoads = 0
  let fullSourceLoads = 0
  let targetedUnloadInProgress = false
  let targetedSentDelete = false
  const replacementError = new Error(`replacement acquisition failed`)
  const effectErrors: Array<Error> = []
  let heldAnswers = 0
  let clock = 0
  let unloaded: number | undefined
  let invalidation: number | undefined
  const replay = { started: false }
  let supersedingInvalidation: number | undefined
  let firstSuccessorStartsRepair: boolean | undefined
  let armed = false
  let diagnosticSequence = 0
  // These optional facts diagnose the new receiving schedule. They supply no
  // expected answer, change no semantic clock, and are absent in old histories.
  const diagnose = (
    kind: string,
    details: Record<string, unknown> = {},
  ): void => {
    if (!finiteRetirement?.diagnostic) return
    finiteRetirement.diagnostic({
      sequence: ++diagnosticSequence,
      at: clock,
      kind,
      receiver: scenario.kind,
      settlement: finiteSettlement,
      armed,
      heldFiniteApplied,
      finiteAnswerResolved,
      fulfilledRepairLoads,
      pendingRepairLoads,
      starts: [...starts],
      unloaded,
      ...details,
    })
  }
  const copyRow = ({ id, rank }: Row): Row => ({ id, rank })
  const appliedPrefixOverlap =
    repairCompletion !== undefined &&
    repairCompletion.kind !== `unseen-boundary-tie`
  const unseenBoundaryTie = repairCompletion?.kind === `unseen-boundary-tie`
  let heldAppliedRows: Array<Row> = []
  let heldAppliedOptions: LoadSubsetOptions | undefined
  const receivedInvalidatedKeys = new Set<number>()
  // Callback writes remain observations across Promise settlement cuts.
  const repairObservation = {
    heldAppliedReceipt: false,
    heldAppliedResultSettled: false,
    applyingPrefixInvalidation: false,
    appliedResultReleased: false,
    acquisitionBeforeAppliedResultRelease: false,
    boundaryPeerApplied: false,
  }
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
            const requestObservation: SuccessorRequestObservation | undefined =
              successorCoverage
                ? {
                    index: successorCoverage.requests.length,
                    finished: false,
                    outcome: `pending`,
                    applied: false,
                    role: `ordinary`,
                    resultKind: `starting`,
                    done: Promise.resolve(),
                    options: {
                      refetch: options.refetch === true,
                      ordered: options.orderBy !== undefined,
                      filtered: options.where !== undefined,
                      cursor: options.cursor !== undefined,
                      limit: options.limit,
                      offset: options.offset,
                    },
                  }
                : undefined
            if (requestObservation)
              successorCoverage!.requests.push(requestObservation)
            const result = (() => {
              const at = ++clock
              if (failNextSupersedingAcquisition && failedSupersession) {
                failNextSupersedingAcquisition = false
                supersedingAcquisitionFailures++
                if (failedSupersession.kind === `provider-throw`)
                  throw supersessionFailure
                return Promise.reject(supersessionFailure)
              }
              if (
                finiteSettlement &&
                options.orderBy === undefined &&
                options.where === undefined
              )
                fullSourceLoads++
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
              diagnose(`adapter-load-start`, {
                requestAt: at,
                startsRepair,
                refetch: options.refetch === true,
                ordered: options.orderBy !== undefined,
                filtered: options.where !== undefined,
                cursor: options.cursor !== undefined,
                limit: options.limit,
                offset: options.offset,
              })
              if (supersedingInvalidation !== undefined) {
                firstSuccessorStartsRepair ??= startsRepair
                if (
                  appliedPrefixOverlap &&
                  !repairObservation.appliedResultReleased
                )
                  repairObservation.acquisitionBeforeAppliedResultRelease = true
              }
              // Equal leading values have no provider key-order promise. The
              // graph's public stable key order still comes from byOrder above.
              const providerOrder = unseenBoundaryTie
                ? (left: Row, right: Row) => {
                    for (const term of options.orderBy ?? []) {
                      const a = evaluateReferenceExpression(
                        term.expression,
                        left,
                      )
                      const b = evaluateReferenceExpression(
                        term.expression,
                        right,
                      )
                      if (typeof a !== `number` || typeof b !== `number`)
                        throw new Error(`numeric repair-completion source only`)
                      const compared =
                        (a - b) *
                        (term.compareOptions.direction === `desc` ? -1 : 1)
                      if (compared) return compared
                    }
                    return right.id - left.id
                  }
                : byOrder
              const select = () => {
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
                  .sort(providerOrder)
                const offset = options.cursor ? 0 : (options.offset ?? 0)
                return matching.slice(
                  offset,
                  options.limit === undefined
                    ? undefined
                    : offset + options.limit,
                )
              }
              // Apply A's answer while its options are current. Holding only its
              // returned Promise later permits a source mutation without any
              // stale answer overwriting the new source fact.
              const selectedAtRequest = appliedPrefixOverlap
                ? select().map(copyRow)
                : undefined
              const deliver = () => {
                if (options.signal?.aborted) return true
                const rows = selectedAtRequest ?? select()
                if (
                  successorCoverage &&
                  requestObservation?.role === `source-gated`
                ) {
                  const end = rows.at(-1)
                  const omittedPeer =
                    end &&
                    [...truth.values()].some(
                      (row) =>
                        row.rank === end.rank &&
                        !rows.some((supplied) => supplied.id === row.id) &&
                        !installed.has(row.id),
                    )
                  successorCoverage.observe(
                    `successor later-page incidence`,
                    structuredClone({
                      rows: rows.map(copyRow),
                      omittedPeer: !!omittedPeer,
                      truth: [...truth.values()].map(copyRow),
                    }),
                  )
                  if (omittedPeer)
                    successorCoverage.reached(`later page end omits a tie peer`)
                }
                if (
                  unseenBoundaryTie &&
                  options.where !== undefined &&
                  options.orderBy === undefined &&
                  rows.some((row) => row.id === 0)
                )
                  repairObservation.boundaryPeerApplied = true
                operations.begin()
                for (const value of rows) {
                  if (installed.get(value.id) === value) continue
                  operations.write({
                    type: installed.has(value.id) ? `update` : `insert`,
                    value: { ...value },
                  })
                  installed.set(value.id, value)
                }
                diagnose(`adapter-rows-before-commit`, {
                  requestAt: at,
                  rows: rows.map(copyRow),
                })
                const nativeSupersedingDelivery =
                  failedSupersession?.kind === `graph-native-throw` &&
                  supersedingProjectionArmed &&
                  insideSupersedingWindowCall &&
                  rows.some(({ id }) => id === supersedingProjectionTarget)
                if (nativeSupersedingDelivery) nativeSupersedingDeliveries++
                const receipt = operations.commit()
                if (requestObservation) {
                  if (receipt === true) requestObservation.applied = true
                  else
                    void receipt.then(
                      () => {
                        requestObservation.applied = true
                      },
                      () => undefined,
                    )
                }
                if (nativeSupersedingDelivery) {
                  nativeSupersedingReceiptWasLiteral = receipt === true
                  diagnose(`native-superseding-provider-return`, {
                    requestAt: at,
                    target: supersedingProjectionTarget,
                    receiptWasLiteral: receipt === true,
                  })
                }
                return receipt
              }
              if (
                finiteSettlement &&
                heldFiniteOptions === undefined &&
                options.refetch !== true &&
                options.orderBy === undefined &&
                options.where !== undefined
              ) {
                heldFiniteOptions = options
                if (requestObservation) requestObservation.role = `held-finite`
                const applied = scenario.synchronous
                  ? deliver()
                  : Promise.resolve().then(async () => {
                      await deliver()
                    })
                const answer = Promise.resolve(applied).then(() => {
                  heldFiniteApplied = true
                  diagnose(`initial-finite-rows-applied`, {
                    requestAt: at,
                    installedRows: [...installed.values()].map(copyRow),
                  })
                  return finiteAnswer.promise
                })
                if (finiteRetirement.diagnostic)
                  void answer.then(
                    () => diagnose(`old-finite-returned-promise-fulfilled`),
                    (error: unknown) =>
                      diagnose(`old-finite-returned-promise-rejected`, {
                        error:
                          error instanceof Error
                            ? { name: error.name, message: error.message }
                            : String(error),
                      }),
                  )
                return answer
              }
              if (
                retryPublication &&
                retryRepairArmed &&
                options.refetch === true &&
                options.orderBy !== undefined &&
                options.where === undefined &&
                options.cursor === undefined
              ) {
                retryRepairArmed = false
                retryRepairOptions = options
                return Promise.resolve(deliver())
                  .then(() => {
                    retryRepairApplied = true
                    return retryRepairAnswer.promise
                  })
                  .then(() => {
                    retryRepairSettled = true
                    if (retryPublication.repairOutcome === 'failure')
                      throw retryRepairFailure
                  })
              }
              if (
                retryPublication &&
                retryCallStarted &&
                retryPublication.retryOutcome === 'failure' &&
                !retryFailureApplied
              ) {
                retryFailureApplied = true
                return Promise.resolve(deliver()).then(() => {
                  throw retryFailure
                })
              }
              if (
                (ordinarySuccessor || retryPublication) &&
                holdOrdinary &&
                (successorCoverage !== undefined ||
                  (options.refetch !== true &&
                    options.orderBy !== undefined &&
                    (retryPublication || options.cursor !== undefined)))
              ) {
                const request: (typeof ordinaryRequests)[number] = {
                  options,
                  settled: false,
                }
                ordinaryRequests.push(request)
                if (requestObservation && successorCoverage)
                  requestObservation.role = `source-gated`
                if (retryPublication) {
                  // Capture only P. A later B acquisition must answer normally.
                  holdOrdinary = false
                  ordinaryAppliedRows.push(...select().map(copyRow))
                  return Promise.resolve(deliver())
                    .then(() => {
                      request.applied = true
                      return ordinaryAnswer.promise
                    })
                    .then(
                      () => {
                        request.settled = true
                      },
                      (error: unknown) => {
                        request.settled = true
                        throw error
                      },
                    )
                }
                // Do not apply the newer page before the two window calls.
                // Every answer still fulfills its real request and applied receipt.
                return ordinaryAnswer.promise.then(async () => {
                  await deliver()
                  request.settled = true
                })
              }
              if (
                (invalidation !== undefined || replay.started) &&
                scenario.holdReplacement
              ) {
                heldAnswers++
                const gate =
                  supersedingInvalidation === undefined
                    ? replacement
                    : successor
                if (appliedPrefixOverlap && gate === replacement) {
                  heldAppliedOptions = options
                  heldAppliedRows = selectedAtRequest!.map(copyRow)
                  return Promise.resolve(deliver()).then(() => {
                    repairObservation.heldAppliedReceipt = true
                    repairCompletion.reached(
                      `A rows applied with result pending`,
                    )
                    repairCompletion.diagnostic?.({
                      cut: `A applied`,
                      at,
                      rows: heldAppliedRows.map(copyRow),
                      source: [...installed.values()].map(copyRow),
                    })
                    return replacement.promise.then(() => {
                      repairObservation.heldAppliedResultSettled = true
                    })
                  })
                }
                return gate.promise.then(async () => {
                  // An adapter may apply rows before a failed acquisition. That
                  // advances the raw source but does not establish coverage.
                  await deliver()
                  if (scenario.replacementOutcome === `failure`)
                    throw replacementError
                })
              }
              const deliveredResult = scenario.synchronous
                ? deliver()
                : Promise.resolve().then(async () => {
                    await deliver()
                  })
              if (finiteSettlement && options.refetch === true) {
                pendingRepairLoads++
                const completed = () => {
                  pendingRepairLoads--
                  fulfilledRepairLoads++
                  diagnose(`newer-repair-answer-fulfilled`, { requestAt: at })
                }
                if (deliveredResult instanceof Promise)
                  return deliveredResult.then(completed)
                completed()
              }
              return deliveredResult
            })()
            if (requestObservation) {
              requestObservation.resultKind =
                result instanceof Promise ? `Promise` : `literal-true`
              requestObservation.done = Promise.resolve(result).then(
                () => {
                  requestObservation.finished = true
                  requestObservation.outcome = `fulfilled`
                },
                () => {
                  requestObservation.finished = true
                  requestObservation.outcome = `rejected`
                },
              )
            }
            return result
          },
          unloadSubset: (options) => {
            // Earlier settled acquisitions also retire. Only the exact held
            // finite acquisition may perform this adjunct's eviction.
            if (finiteSettlement && options !== heldFiniteOptions) return
            if (!armed || unloaded !== undefined) return
            unloaded = ++clock
            diagnose(`target-unload-enter`, { movedId })
            reached(`release`)
            if (scenario.unloadChange === `truncate`) {
              // The source discards its installed baseline while the loader
              // retires superseded acquisitions. The held replay answers
              // serve a different provider snapshot.
              replay.started = true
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
                  ? truth.get(movedId)!
                  : ties.find((row) => !prefix.includes(row))
              if (evicted && installed.delete(evicted.id)) {
                if (scenario.unloadChange === `evict-tie`) {
                  reached(`evict-tie-release`)
                }
                operations.write({ type: `delete`, value: { ...evicted } })
              }
              targetedUnloadInProgress = finiteSettlement !== undefined
              try {
                operations.commit()
              } finally {
                targetedUnloadInProgress = false
              }
              diagnose(`target-unload-commit-return`, {
                movedId,
                targetedSentDelete,
                installedRows: [...installed.values()].map(copyRow),
              })
              if (finiteSettlement && targetedSentDelete)
                finiteRetirement.reached()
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
  // This recorder supplies reach only. It delegates the real receiving
  // callback unchanged; neither the full-sort model nor the work comparison
  // reads it. Installed source rows alone would not establish that D2 had
  // received the evicted key. The actual sentRows argument supplies that fact.
  const onSourceChanges = OrderedSourceLoader.prototype.onSourceChanges
  const sourceChangesSpy =
    finiteSettlement || appliedPrefixOverlap
      ? vi
          .spyOn(OrderedSourceLoader.prototype, `onSourceChanges`)
          .mockImplementation(function (
            this: OrderedSourceLoader,
            changes,
            sentRows,
            hasOptimisticOverlay,
          ) {
            if (retryMutationInProgress) {
              for (const change of changes) {
                if (
                  retryMutationKeys.has(Number(change.key)) &&
                  sentRows?.has(change.key)
                )
                  retrySentMutationKeys.add(Number(change.key))
              }
            }
            if (repairObservation.applyingPrefixInvalidation) {
              for (const change of changes) {
                const applied = heldAppliedRows.find(
                  (row) => row.id === change.key,
                )
                const sent = sentRows?.get(change.key)
                if (
                  applied &&
                  sent &&
                  sent.rank === applied.rank &&
                  (change.type === `delete` || change.value.rank !== sent.rank)
                )
                  receivedInvalidatedKeys.add(applied.id)
              }
            }
            if (
              targetedUnloadInProgress &&
              changes.some(
                (change) => change.type === `delete` && change.key === movedId,
              )
            ) {
              const previous = sentRows?.get(movedId)
              const boundary = [...truth.values()]
                .sort(byOrder)
                .slice(0, prefixSize)
                .at(-1)
              if (
                heldFiniteApplied &&
                previous !== undefined &&
                typeof previous.rank === `number` &&
                boundary !== undefined &&
                directionFactor * (previous.rank - boundary.rank) > 0
              )
                targetedSentDelete = true
              diagnose(`target-source-delete-received`, {
                previous: previous && { id: previous.id, rank: previous.rank },
                boundary: boundary && copyRow(boundary),
                changes: changes.map(({ type, key, value }) => ({
                  type,
                  key,
                  value: { id: value.id, rank: value.rank },
                })),
                targetedSentDelete,
              })
            }
            return onSourceChanges.call(
              this,
              changes,
              sentRows,
              hasOptimisticOverlay,
            )
          })
      : undefined
  const query = (q: InitialQueryBuilder) => {
    const ordered = q
      .from({ row: source })
      .orderBy(({ row }) => row.rank, direction)
      .offset(scenario.offset)
      .limit(scenario.limit)
    if (failedSupersession?.kind === `graph-native-throw`) {
      // Runtime fn.select is a public user callback in the actual D2 graph.
      // The target is absent before B starts, so no earlier row or projection
      // can consume this fault. No graph method or Subscription is replaced.
      return ordered.fn.select(({ row }) => {
        if (
          supersedingProjectionArmed &&
          row.id === supersedingProjectionTarget
        ) {
          supersedingProjectionArmed = false
          supersedingProjectionFailures++
          projectionThrewInsideWindowCall = insideSupersedingWindowCall
          diagnose(`native-superseding-projection-throw`, {
            row: copyRow(row),
            insideSupersedingWindowCall,
            nativeSupersedingDeliveries,
            nativeSupersedingReceiptWasLiteral,
          })
          cleanupFromNativeProjection?.()
          throw supersessionFailure
        }
        return { id: row.id, rank: row.rank }
      })
    }
    return ordered.select(({ row }) => ({ id: row.id, rank: row.rank }))
  }
  const live =
    scenario.kind === `effect`
      ? undefined
      : createLiveQueryCollection({ query })
  if (failedSupersession?.restartAfterCleanup && live) {
    cleanupFromNativeProjection = () => {
      // cleanup() is public and this receiver has only a direct subscriber.
      // No restart occurs inside this callback or an active cleanup callback.
      cleanupDuringSupersession = live.cleanup()
      void cleanupDuringSupersession.catch(() => undefined)
      compareAt(
        `native cleanup: discarded run before projection throws`,
        () => {
          expect(insideSupersedingWindowCall).toBe(true)
          expect(heldFiniteOptions?.signal?.aborted).toBe(true)
        },
      )
      failedSupersession.restartAfterCleanup!.reached(`cleanup before throw`)
    }
  }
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
  const expected = (offset = windowOffset) =>
    successorReferenceWindow(truth.values(), direction, offset, requestedLimit)
  const stopLiveStatusDiagnostic = finiteRetirement?.diagnostic
    ? live?.on(`status:change`, ({ previousStatus, status }) => {
        diagnose(`live-status-change`, {
          previousStatus,
          status,
          rows: visible(),
        })
      })
    : undefined
  const recordPublication = () => {
    if (armed) publications.push({ at: ++clock, rows: visible() })
    if (finiteRetirement?.diagnostic)
      diagnose(`receiver-callback-snapshot`, {
        recorded: armed,
        rows: visible(),
        collectionStatus: live?.status,
        publicationCount: publications.length,
      })
  }
  const listener = live?.subscribeChanges(
    (changes) => {
      const callback =
        finiteSettlement === `after-repair` || retryPublication
          ? {
              armed,
              status: live.status,
              stateRevision: live._stateRevision,
              layoutRevision: live._layoutRevision,
              keys: [...live.keys()],
              rows: visible(),
              expectedRows: expected(armed ? windowOffset : scenario.offset),
              changes: changes.map(({ type, key, value, previousValue }) => ({
                type,
                key,
                value: copyRow(value),
                previousValue: previousValue && copyRow(previousValue),
              })),
            }
          : undefined
      if (finiteRetirement?.diagnostic)
        diagnose(`collection-subscription-delivery`, {
          changes: changes.map(({ type, key, value, previousValue }) => ({
            type,
            key,
            value: copyRow(value),
            previousValue: previousValue && copyRow(previousValue),
          })),
          rows: visible(),
          collectionStatus: live.status,
          stateRevision: live._stateRevision,
          layoutRevision: live._layoutRevision,
          keys: [...live.keys()],
        })
      recordPublication()
      if (callback) collectionCallbacks.push({ at: clock, ...callback })
    },
    { includeInitialState: false },
  )
  const effect =
    scenario.kind === `effect`
      ? createEffect<Row, number>({
          query,
          onSourceError: (error) => effectErrors.push(error),
          onBatch: (events) => {
            if (finiteRetirement?.diagnostic)
              diagnose(`effect-batch-delivery`, {
                events: events.map((event) => ({
                  type: event.type,
                  key: event.key,
                  value: copyRow(event.value),
                  ...(event.type === `update`
                    ? { previousValue: copyRow(event.previousValue) }
                    : {}),
                })),
              })
            if (armed) effectEvents.push(...events)
            for (const event of events) {
              if (event.type === `exit`) effectRows.delete(event.key)
              else effectRows.set(event.key, { ...event.value })
            }
            recordPublication()
          },
        })
      : undefined
  const settleMove = () => {
    move = { at: ++clock, rows: visible(), window: live?.utils.getWindow() }
  }
  await withHistoryCleanup(
    async () => {
      const preload = live?.preload()
      // Observe a setup rejection even while the controlled finite answer keeps
      // initial-query readiness pending. The substantive await remains below.
      void preload?.catch(() => undefined)
      if (!finiteSettlement && preload) await preload
      await flushReceiverPromises()
      if (finiteSettlement) {
        compareAt(
          `retirement receiver: finite rows applied before settlement`,
          () => {
            expect(heldFiniteOptions).toBeDefined()
            expect(heldFiniteApplied).toBe(true)
            expect(finiteAnswerResolved).toBe(false)
            expect(heldFiniteOptions?.signal?.aborted ?? false).toBe(false)
          },
        )
        if (
          successorCoverage &&
          successorCoverage.requests.some(
            (request) =>
              request.role === `held-finite` &&
              request.applied &&
              !request.finished,
          )
        )
          successorCoverage.reached(`finite applied with result held`)
        if (finiteSettlement === `before-repair`) {
          diagnose(`old-finite-promise-resolve`, { position: `before-repair` })
          finiteAnswerResolved = true
          finiteAnswer.resolve()
          if (preload) await preload
          await flushReceiverPromises()
        }
      }
      // A held initial tie can keep the whole initial window unpublished.
      // Preserve that cut separately from the ordinary settled-window setup.
      if (finiteSettlement !== `after-repair`) {
        compareAt(`ordered-source-loader-state-oracle.test.ts:822`, () =>
          expect(visible(), `initial complete window`).toEqual(
            expected(scenario.offset),
          ),
        )
      }
      const prior = visible()
      const priorWindow = live?.utils.getWindow()
      if (finiteRetirement?.diagnostic)
        diagnose(`prior-window`, {
          prior: prior.map(copyRow),
          expectedBeforeWrite: expected(scenario.offset),
          rawRows: rawRows(),
          priorWindow,
        })
      if (unseenBoundaryTie) {
        // This row lies after the original prefix and outside its leading tie.
        // It changes none of those active demands. Once row 1 moves, it ties
        // at the repair boundary, where a finite answer alone cannot choose keys.
        const peer = { id: 0, rank: prefixSize + 1 }
        truth.set(peer.id, peer)
        if (
          !installed.has(peer.id) &&
          peer.rank > scenario.offset + scenario.limit
        )
          repairCompletion.reached(`peer absent beyond original prefix`)
      }
      armed = true
      const moved = { id: movedId, rank: rankValue(directionFactor * 10) }
      truth.set(movedId, moved)
      installed.set(movedId, moved)
      sync.begin()
      sync.write({ type: `update`, value: moved })
      diagnose(`source-order-write-before-commit`, { value: copyRow(moved) })
      const committed = sync.commit()
      diagnose(`source-order-write-commit-return`)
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
      if (finiteRetirement?.diagnostic)
        diagnose(`source-order-write-applied`, { rawRows: rawRows() })
      await flushReceiverPromises()
      if (retryPublication && live) {
        // Both priming orders finish here. The original tie must stop holding
        // initial-query readiness before the new ordinary request can fail.
        finiteAnswerResolved = true
        finiteAnswer.resolve()
        if (preload) await preload
        await flushReceiverPromises()
        compareAt('ready ordinary retry: initial window is published', () => {
          expect(live.status).toBe('ready')
          expect(visible()).toEqual(expected(scenario.offset))
          expect(unloaded).toBeDefined()
          expect(targetedSentDelete).toBe(true)
          expect(pendingRepairLoads).toBe(0)
        })
        const initialPublic = visible()
        const initialPublicWindow = live.utils.getWindow()
        const installedBeforeP = new Set(installed.keys())
        const callbackStart = collectionCallbacks.length
        type RetryOutcome =
          | { state: 'pending' }
          | {
              state: 'fulfilled'
              rows: Array<Row>
              window: ReturnType<typeof live.utils.getWindow>
            }
          | { state: 'rejected'; error: unknown }
        const older: { value: RetryOutcome } = { value: { state: 'pending' } }
        const newer: { value: RetryOutcome } = { value: { state: 'pending' } }
        const requestWindow = (
          limit: number,
          outcome: { value: RetryOutcome },
        ) => {
          requestedLimit = limit
          const answer = live.utils.setWindow({ offset: windowOffset, limit })
          const fulfilled = () => {
            outcome.value = {
              state: 'fulfilled',
              rows: visible(),
              window: live.utils.getWindow(),
            }
          }
          if (answer === true) fulfilled()
          else
            void answer.then(fulfilled, (error: unknown) => {
              outcome.value = { state: 'rejected', error }
            })
        }
        const ordinaryLimit = scenario.limit + 2
        holdOrdinary = true
        requestWindow(ordinaryLimit, older)
        await flushReceiverPromises()
        compareAt(
          'ready ordinary retry: explicit P applied with Promise held',
          () => {
            expect(ordinaryRequests).toHaveLength(1)
            expect(ordinaryRequests[0]!.applied).toBe(true)
            expect(ordinaryRequests[0]!.settled).toBe(false)
            expect(ordinaryRequests[0]!.options.signal?.aborted ?? false).toBe(
              false,
            )
            expect(ordinaryRequests[0]!.options.refetch).not.toBe(true)
            expect(older.value.state).toBe('pending')
            expect(visible()).toEqual(initialPublic)
            expect(live.utils.getWindow()).toEqual(initialPublicWindow)
          },
        )
        const newOrdinaryRows = ordinaryAppliedRows.filter(
          ({ id }) => !installedBeforeP.has(id),
        )
        compareAt('ready ordinary retry: P supplies a new source range', () => {
          expect(newOrdinaryRows.length).toBeGreaterThan(0)
        })
        // Delete/move only P's newly applied range. Its rows were past the
        // preceding settled prefix. Deleting the whole range also makes P's
        // later local boundary read unable to rediscover its old answer.
        retryRepairArmed = true
        sync.begin()
        for (const row of newOrdinaryRows) {
          retryMutationKeys.add(row.id)
          if (retryPublication.sourceChange === 'delete') {
            truth.delete(row.id)
            installed.delete(row.id)
            sync.write({ type: 'delete', value: copyRow(row) })
          } else {
            const changed = {
              id: row.id,
              rank: directionFactor * (40 + row.id),
            }
            truth.set(row.id, changed)
            installed.set(row.id, changed)
            sync.write({ type: 'update', value: copyRow(changed) })
          }
        }
        // This provider fact is captured before the mutation can start R.
        const neededHiddenRows = expected().filter(
          ({ id }) => !installed.has(id),
        )
        retryMutationInProgress = true
        try {
          await sync.commit()
        } finally {
          retryMutationInProgress = false
        }
        await flushReceiverPromises()
        // A suppression mutant may prevent R. Continue through B and P rather
        // than turn a missing route into a semantic kill before public comparison.
        retryRepairAnswer.resolve()
        await flushReceiverPromises()
        const ordinaryBeforeRetry =
          retryPublication.ordinarySettlement === 'before-retry'
        const settleOrdinary = () => {
          holdOrdinary = false
          if (retryPublication.ordinaryOutcome === 'failure')
            ordinaryAnswer.reject(ordinaryFailure)
          else ordinaryAnswer.resolve()
        }
        if (ordinaryBeforeRetry) {
          settleOrdinary()
          await flushReceiverPromises()
          // Absence of R supplies no failed request. Compare W1 before B can
          // mask an omitted repair with a wider request. Only an actual failed
          // external R answer permits retaining the previous public snapshot.
          compareAt('ready ordinary retry: W1 public verdict before B', () => {
            if (
              retryRepairOptions !== undefined &&
              retryPublication.repairOutcome === 'failure'
            ) {
              expect(older.value.state).toBe('rejected')
              expect(
                older.value.state === 'rejected'
                  ? older.value.error
                  : older.value,
              ).toBe(retryRepairFailure)
              expect(visible()).toEqual(initialPublic)
              expect(live.utils.getWindow()).toEqual(initialPublicWindow)
            } else {
              expect(older.value.state).toBe('fulfilled')
              if (older.value.state === 'fulfilled') {
                expect(older.value.rows).toEqual(expected())
                expect(older.value.window).toEqual({
                  offset: windowOffset,
                  limit: ordinaryLimit,
                })
              }
              expect(visible()).toEqual(expected())
            }
          })
        }
        const beforeB = visible()
        const beforeBWindow = live.utils.getWindow()
        const pHeldAtB =
          !ordinaryRequests[0]!.settled &&
          !(ordinaryRequests[0]!.options.signal?.aborted ?? false)
        // If a mutant suppressed R, B's own request is not retroactively R.
        // Its real outcome follows B's configured response, not R's response.
        retryRepairArmed = false
        retryCallStarted = true
        const foreignInvocation = {
          callbackCalls: 0,
          bCalls: 0,
          callbackInsideCommit: false,
          activePublicationContext: false,
          commitEntered: false,
          commitReturned: false,
          receiptWasLiteral: false,
          receiptSettled: false,
        }
        if (retryPublication.invocation === 'unrelated-publication') {
          // This eager Collection is unrelated to the query. Its real commit
          // owns the outer publication context; its native listener invokes B.
          // No scheduler, graph, Subscription, or provider method is replaced.
          type ForeignRow = { id: number }
          let foreignOperations!: Parameters<
            SyncConfig<ForeignRow, number>['sync']
          >[0]
          let foreignArmed = false
          let insideForeignCommit = false
          const foreignListenerOwner: { stop?: () => void } = {}
          const foreign = createCollection<ForeignRow, number>({
            getKey: (row) => row.id,
            syncMode: 'eager',
            startSync: true,
            sync: {
              sync: (operations) => {
                foreignOperations = operations
                operations.markReady()
              },
            },
          })
          cleanupRetryInvocation = async () => {
            foreignArmed = false
            foreignListenerOwner.stop?.()
            await foreign.cleanup()
          }
          const foreignListener = foreign.subscribeChanges(
            (changes) => {
              if (!foreignArmed || !changes.some(({ value }) => value.id === 1))
                return
              foreignInvocation.callbackCalls++
              foreignInvocation.callbackInsideCommit = insideForeignCommit
              foreignInvocation.activePublicationContext =
                getActivePublicationContext() !== undefined
              foreignInvocation.bCalls++
              requestWindow(ordinaryLimit + 2, newer)
            },
            { includeInitialState: false },
          )
          foreignListenerOwner.stop = () => foreignListener.unsubscribe()
          foreignArmed = true
          foreignOperations.begin()
          foreignOperations.write({ type: 'insert', value: { id: 1 } })
          insideForeignCommit = true
          foreignInvocation.commitEntered = true
          let receipt: ReturnType<typeof foreignOperations.commit>
          try {
            receipt = foreignOperations.commit()
            foreignInvocation.commitReturned = true
          } finally {
            insideForeignCommit = false
          }
          foreignInvocation.receiptWasLiteral = receipt === true
          await receipt
          foreignInvocation.receiptSettled = true
          diagnose('ready retry unrelated publication entry', {
            ...foreignInvocation,
          })
        } else requestWindow(ordinaryLimit + 2, newer)
        await flushReceiverPromises()
        const bBeforeP = newer.value
        if (!ordinaryBeforeRetry) {
          settleOrdinary()
          await flushReceiverPromises()
        }
        await flushReceiverPromises()
        const chosenRows = expected()
        const chosenWindow = { offset: windowOffset, limit: requestedLimit }
        diagnose('ready-ordinary-retry-result', {
          initialPublic,
          initialPublicWindow,
          ordinaryRequests: ordinaryRequests.map(
            ({ options, settled, applied }) => ({
              settled,
              applied,
              aborted: options.signal?.aborted ?? false,
              cursor: options.cursor !== undefined,
              limit: options.limit,
            }),
          ),
          mutationKeys: [...retryMutationKeys],
          sentMutationKeys: [...retrySentMutationKeys],
          neededHiddenRows,
          repairStarted: retryRepairOptions !== undefined,
          repairApplied: retryRepairApplied,
          repairSettled: retryRepairSettled,
          repairLimit: retryRepairOptions?.limit,
          repairOffset: retryRepairOptions?.offset,
          pHeldAtB,
          bBeforeP,
          newer: newer.value,
          chosenRows,
          chosenWindow,
          visible: visible(),
        })
        const nativePremisesReached = (): boolean =>
          neededHiddenRows.length > 0 &&
          retrySentMutationKeys.size === retryMutationKeys.size &&
          retryRepairOptions?.refetch === true &&
          retryRepairOptions.limit === windowOffset + ordinaryLimit &&
          retryRepairOptions.offset === undefined &&
          retryRepairApplied &&
          retryRepairSettled &&
          pHeldAtB === !ordinaryBeforeRetry &&
          ordinaryRequests[0]!.settled &&
          (retryPublication.retryOutcome !== 'failure' ||
            retryFailureApplied) &&
          (retryPublication.invocation !== 'unrelated-publication' ||
            (foreignInvocation.callbackCalls === 1 &&
              foreignInvocation.bCalls === 1 &&
              foreignInvocation.callbackInsideCommit &&
              foreignInvocation.activePublicationContext &&
              foreignInvocation.commitEntered &&
              foreignInvocation.commitReturned &&
              foreignInvocation.receiptWasLiteral &&
              foreignInvocation.receiptSettled))
        // Recording a reached state cannot reject a mutant. The public check
        // below runs before any mandatory receiving/reach assertion.
        if (nativePremisesReached()) retryPublication.reached()
        compareAt(
          'ready ordinary retry: B public verdict after controlled work settles',
          () => {
            const expectedError =
              retryPublication.retryOutcome === 'failure'
                ? retryFailure
                : retryPublication.ordinaryOutcome === 'failure' &&
                    !ordinaryBeforeRetry
                  ? ordinaryFailure
                  : undefined
            if (expectedError !== undefined) {
              expect(newer.value.state).toBe('rejected')
              expect(
                newer.value.state === 'rejected'
                  ? newer.value.error
                  : newer.value,
              ).toBe(expectedError)
              expect(visible()).toEqual(beforeB)
              expect(live.utils.getWindow()).toEqual(beforeBWindow)
            } else {
              expect(newer.value.state).toBe('fulfilled')
              if (newer.value.state === 'fulfilled') {
                expect(newer.value.rows).toEqual(chosenRows)
                expect(newer.value.window).toEqual(chosenWindow)
              }
              expect(visible()).toEqual(chosenRows)
              expect(live.utils.getWindow()).toEqual(chosenWindow)
            }
            // Every real callback remains an observable result, even if B later
            // converges. Its expected rows came from the same full-provider sort
            // at that callback, before later truth or requested-width changes.
            for (const callback of collectionCallbacks.slice(callbackStart))
              expect(callback.rows).toEqual(callback.expectedRows)
            if (bBeforeP.state === 'fulfilled') {
              expect(bBeforeP.rows).toEqual(chosenRows)
              expect(bBeforeP.window).toEqual(chosenWindow)
            }
          },
        )
        // A failure below is a receiving/reach gap, never a public-law kill.
        compareAt('ready ordinary retry: native receiving premises', () => {
          expect(neededHiddenRows.length).toBeGreaterThan(0)
          expect(retrySentMutationKeys.size).toBe(retryMutationKeys.size)
          expect(retryRepairOptions).toBeDefined()
          expect(retryRepairOptions?.refetch).toBe(true)
          expect(retryRepairOptions?.limit).toBe(windowOffset + ordinaryLimit)
          expect(retryRepairOptions?.offset).toBeUndefined()
          expect(retryRepairApplied).toBe(true)
          expect(retryRepairSettled).toBe(true)
          expect(pHeldAtB).toBe(!ordinaryBeforeRetry)
          expect(ordinaryRequests[0]!.settled).toBe(true)
          if (retryPublication.retryOutcome === 'failure')
            expect(retryFailureApplied).toBe(true)
          if (retryPublication.invocation === 'unrelated-publication') {
            expect(foreignInvocation).toEqual({
              callbackCalls: 1,
              bCalls: 1,
              callbackInsideCommit: true,
              activePublicationContext: true,
              commitEntered: true,
              commitReturned: true,
              receiptWasLiteral: true,
              receiptSettled: true,
            })
          }
        })
        return
      }
      if (finiteSettlement === `after-repair`) {
        compareAt(
          `retirement receiver: repair answers settle before old finite answer`,
          () => {
            expect(heldFiniteApplied).toBe(true)
            expect(finiteAnswerResolved).toBe(false)
            expect(heldFiniteOptions?.signal?.aborted ?? false).toBe(false)
            expect(unloaded).toBeUndefined()
            expect(fulfilledRepairLoads).toBeGreaterThan(0)
            expect(pendingRepairLoads).toBe(0)
            expect(fullSourceLoads).toBe(0)
          },
        )
        if (finiteRetirement?.diagnostic)
          diagnose(`newer-repair-answers-settled-cut`, {
            rows: visible(),
            expected: expected(),
            rawRows: rawRows(),
            publications: publications.map(({ at, rows }) => ({
              at,
              rows: rows.map(copyRow),
            })),
          })
        if (live && scenario.kind === `collection-window`) {
          // The adapter answers of the newer repair have settled while this
          // earlier finite answer is still held. Atomic window publication
          // permits a pending move, or a fulfilled move whose complete chosen
          // window is already public. Later convergence cannot repair an early
          // fulfillment. Keep the existing fulfillment snapshot judgment below.
          finiteRetirement?.olderPublicationHoldReached?.()
          compareAt(
            `retirement receiver: window verdict while older finite is held`,
            () => {
              if (move !== `pending`) {
                expect(move && `rows` in move ? move.rows : move).toEqual(
                  expected(),
                )
                expect(visible()).toEqual(expected())
                expect(live.utils.getWindow()).toEqual({
                  offset: windowOffset,
                  limit: scenario.limit,
                })
              }
            },
          )
        }
        if (failedSupersession && live) {
          // A and preload already have handlers. B below is caught synchronously
          // or observed through both Promise outcomes. Any host event in this
          // bounded history therefore comes from additional unowned rejection.
          // Installation is inside this receiver's existing cleanup boundary.
          supersessionHostErrors = captureUnhandledRejections()
          // A's own acquisition succeeds. B is a valid larger request whose
          // only failure is this input error. Existing newest-move/error laws
          // permit A to reject that genuine error, or to fulfill only when A's
          // chosen complete window is public and settled. Some other coherent
          // prior window does not satisfy A. Keep B's exact failure separately.
          compareAt(
            `failed supersession: older window waits on applied finite`,
            () => {
              expect(move).toBe(`pending`)
              expect(finiteAnswerResolved).toBe(false)
              expect(pendingRepairLoads).toBe(0)
              expect(visible()).toEqual(prior)
              expect(live.utils.getWindow()).toEqual(priorWindow)
            },
          )
          failedSupersession.reached(`older held`)
          type NewerOutcome =
            | `pending`
            | {
                rows: Array<Row>
                window: { offset: number; limit: number } | undefined
              }
            | {
                error: unknown
                rows: Array<Row>
                window: { offset: number; limit: number } | undefined
              }
          const newer: { outcome: NewerOutcome; returnedPromise: boolean } = {
            outcome: `pending`,
            returnedPromise: false,
          }
          let newerSettlement: Promise<void> | undefined
          let graphCallFailures = 0
          const builder = getBuilderFromConfig(live.config)!
          const originalRunGraph = Reflect.get(
            builder,
            `maybeRunGraphFn`,
          ) as () => void
          if (failedSupersession.kind === `graph-call-throw`) {
            // This is the controlled synchronous graph-call fault used by the
            // existing window-controller graph-throw retention test. It is not
            // claimed to be an adapter throw or a native provider witness.
            Reflect.set(builder, `maybeRunGraphFn`, () => {
              graphCallFailures++
              throw supersessionFailure
            })
          } else if (failedSupersession.kind === `graph-native-throw`) {
            // Grow B into a row its adapter has never installed. Its literal
            // applied answer returns before the enclosing publication context
            // drains the graph and invokes the functional projection.
            supersedingProjectionTarget = [...truth.values()]
              .sort(byOrder)
              .find(({ id }) => !installed.has(id))?.id
            compareAt(`native graph supersession: fresh B row exists`, () => {
              expect(supersedingProjectionTarget).toBeDefined()
              expect(installed.has(supersedingProjectionTarget!)).toBe(false)
            })
            supersedingProjectionArmed = true
          } else failNextSupersedingAcquisition = true
          insideSupersedingWindowCall = true
          try {
            const answer = live.utils.setWindow({
              offset: windowOffset,
              limit: scenario.limit + 2,
            })
            const fulfilled = () => {
              newer.outcome = {
                rows: visible(),
                window: live.utils.getWindow(),
              }
            }
            if (answer === true) fulfilled()
            else {
              newer.returnedPromise = true
              newerSettlement = answer.then(fulfilled, (error: unknown) => {
                newer.outcome = {
                  error,
                  rows: visible(),
                  window: live.utils.getWindow(),
                }
              })
            }
          } catch (error) {
            newer.outcome = {
              error,
              rows: visible(),
              window: live.utils.getWindow(),
            }
          } finally {
            insideSupersedingWindowCall = false
            supersedingProjectionArmed = false
            if (failedSupersession.kind === `graph-call-throw`)
              Reflect.set(builder, `maybeRunGraphFn`, originalRunGraph)
          }
          if (failedSupersession.restartAfterCleanup) {
            // Cleanup and the callback's throw race only within the discarded
            // run. This comparison chooses no precedence between their errors.
            // It requires the callback path and that B did not report success.
            compareAt(
              `native cleanup: window call returned after discard`,
              () => {
                expect(supersedingProjectionFailures).toBe(1)
                expect(projectionThrewInsideWindowCall).toBe(true)
                expect(nativeSupersedingDeliveries).toBeGreaterThan(0)
                expect(nativeSupersedingReceiptWasLiteral).toBe(true)
                expect(newer.returnedPromise).toBe(false)
                expect(
                  newer.outcome !== `pending` && `error` in newer.outcome,
                ).toBe(true)
                expect(cleanupDuringSupersession).toBeDefined()
              },
            )
            await cleanupDuringSupersession
            // The old finite provider transport may finish after abort, but it
            // has no further writes. Handle its completion before restarting.
            finiteAnswerResolved = true
            finiteAnswer.resolve()
            if (newerSettlement) await newerSettlement
            await flushReceiverPromises()
            compareAt(`native cleanup: clean state before restart`, () => {
              expect(live.status).toBe(`cleaned-up`)
              expect(visible()).toEqual([])
              expect(heldFiniteOptions?.signal?.aborted).toBe(true)
            })
            failedSupersession.restartAfterCleanup.reached(`cleaned-up`)
            armed = false
            const beforeRestart = clock
            const callbacksBeforeRestart = collectionCallbacks.length
            const restarted = live.preload()
            // Keep both outcomes owned from the public call onward.
            const restartedOutcome = restarted.then(
              () => ({ ok: true as const }),
              (error: unknown) => ({ ok: false as const, error }),
            )
            const outcome = await restartedOutcome
            await flushReceiverPromises()
            // Same provider truth, full-sort window and public comparison used
            // by the other receiver paths. Cleanup discarded the requested move,
            // so the fresh compiled graph uses the authored initial window.
            compareAt(`native cleanup: restart requested source data`, () => {
              expect(clock).toBeGreaterThan(beforeRestart)
            })
            const actual: NativeRestartWindowObservation = {
              outcome,
              status: live.status,
              rows: visible(),
              window: live.utils.getWindow(),
              lastCallbackRows: collectionCallbacks
                .slice(callbacksBeforeRestart)
                .at(-1)?.rows,
            }
            const model: NativeRestartWindowModel = {
              rows: expected(scenario.offset),
              window: { offset: scenario.offset, limit: scenario.limit },
            }
            failedSupersession.restartAfterCleanup.observe(actual, model)
            const verdict = judgeNativeRestartWindow(actual, model)
            if (verdict.kind === `violation`)
              rejectAt(
                verdict.checkpoint,
                new Error(verdict.difference),
                verdict.law,
              )
            failedSupersession.restartAfterCleanup.reached(`restarted`)
            failedSupersession.hostRejections?.(
              supersessionHostErrors.events.map(({ reason }) => reason),
            )
            return
          }
          await flushReceiverPromises()
          failedSupersession.hostRejections?.(
            supersessionHostErrors.events.map(({ reason }) => reason),
          )
          compareAt(
            `failed supersession: real fault boundary before old finite finishes`,
            () => {
              expect(finiteAnswerResolved).toBe(false)
              // A genuine failure need not wait for an unrelated held acquisition.
              // Hidden fulfillment and synthetic chaining-cycle errors still fail.
              if (move !== `pending`)
                expect(move && `error` in move ? move.error : move).toBe(
                  supersessionFailure,
                )
              expect(visible()).toEqual(prior)
              expect(live.utils.getWindow()).toEqual(priorWindow)
              if (failedSupersession.kind === `graph-call-throw`) {
                expect(graphCallFailures).toBe(1)
                expect(newer.returnedPromise).toBe(false)
                expect(
                  newer.outcome !== `pending` && `error` in newer.outcome
                    ? newer.outcome.error
                    : newer.outcome,
                ).toBe(supersessionFailure)
              } else if (failedSupersession.kind === `graph-native-throw`) {
                // These are receiving-premise checks, not expected model rows.
                // A failure here cannot establish a chaining-cycle defect.
                expect(supersedingProjectionFailures).toBe(1)
                expect(projectionThrewInsideWindowCall).toBe(true)
                expect(nativeSupersedingDeliveries).toBeGreaterThan(0)
                expect(nativeSupersedingReceiptWasLiteral).toBe(true)
                expect(supersedingAcquisitionFailures).toBe(0)
                expect(graphCallFailures).toBe(0)
                expect(newer.returnedPromise).toBe(false)
                expect(live.status).toBe(`crashed`)
                expect(
                  newer.outcome !== `pending` && `error` in newer.outcome
                    ? newer.outcome.error
                    : newer.outcome,
                ).toBe(supersessionFailure)
              } else {
                // CollectionSyncManager normalizes an adapter throw to a rejected
                // Promise. The raw U03 provider-throw premise must not silently
                // become a synchronous throw in this receiving witness.
                expect(supersedingAcquisitionFailures).toBe(1)
                expect(newer.returnedPromise).toBe(true)
              }
            },
          )
          diagnose(`failed-supersession-before-old-finite`, {
            failureKind: failedSupersession.kind,
            newerReturnedPromise: newer.returnedPromise,
            graphCallFailures,
            supersedingAcquisitionFailures,
            supersedingProjectionTarget,
            supersedingProjectionFailures,
            projectionThrewInsideWindowCall,
            nativeSupersedingDeliveries,
            nativeSupersedingReceiptWasLiteral,
            rows: visible(),
            window: live.utils.getWindow(),
          })
          finiteAnswerResolved = true
          finiteAnswer.resolve()
          if (newerSettlement) await newerSettlement
          await flushReceiverPromises()
          compareAt(
            `failed supersession: newer window keeps its original error`,
            () => {
              expect(
                newer.outcome !== `pending` && `error` in newer.outcome
                  ? newer.outcome.error
                  : newer.outcome,
              ).toBe(supersessionFailure)
            },
          )
          failedSupersession.reached(`newer failed`)
          diagnose(`failed-supersession-after-old-finite`, {
            failureKind: failedSupersession.kind,
            olderOutcome:
              move === `pending`
                ? `pending`
                : move && `error` in move
                  ? {
                      error:
                        move.error instanceof Error
                          ? {
                              name: move.error.name,
                              message: move.error.message,
                            }
                          : String(move.error),
                    }
                  : move,
            rows: visible(),
            window: live.utils.getWindow(),
            prior,
            chosenOlderWindow: { offset: windowOffset, limit: scenario.limit },
            expectedOlderRows: expected(),
          })
          compareAt(
            `failed supersession: older window has a genuine outcome`,
            () => {
              expect(move).not.toBe(`pending`)
              if (move && move !== `pending` && `error` in move) {
                expect(move.error).toBe(supersessionFailure)
                expect(visible()).toEqual(prior)
                expect(live.utils.getWindow()).toEqual(priorWindow)
              } else {
                expect(
                  move && move !== `pending` && `rows` in move
                    ? move.rows
                    : move,
                ).toEqual(expected())
                expect(
                  move && move !== `pending` && `window` in move
                    ? move.window
                    : move,
                ).toEqual({ offset: windowOffset, limit: scenario.limit })
                expect(visible()).toEqual(expected())
                expect(live.utils.getWindow()).toEqual({
                  offset: windowOffset,
                  limit: scenario.limit,
                })
              }
            },
          )
          failedSupersession.hostRejections?.(
            supersessionHostErrors.events.map(({ reason }) => reason),
          )
          failedSupersession.reached(`older settled`)
          return
        }
        if (ordinarySuccessor && live) {
          // Reuse this receiver's full-sort window and callback judgment. Only
          // the legal successor schedule changes: repair is complete, then a
          // new ordinary page stays held while the older finite answer finishes.
          type Outcome =
            | `pending`
            | {
                rows: Array<Row>
                window: { offset: number; limit: number } | undefined
              }
            | { error: unknown }
          const outcomes: Array<Outcome> = []
          const settlements: Array<Promise<void>> = []
          const windowBefore: Array<{
            rows: Array<Row>
            window: { offset: number; limit: number } | undefined
          }> = []
          const windowFulfillments: Array<{
            slot: number
            actual: unknown
            expected: unknown
          }> = []
          const checkSuccessorPublications = (cut: string) => {
            if (!successorCoverage) return
            successorCoverage.observe(
              `successor actual public cut`,
              structuredClone({
                cut,
                outcomes,
                actual: {
                  rows: visible(),
                  window: live.utils.getWindow(),
                  status: live.status,
                },
                requests: successorCoverage.requests.map(
                  ({
                    index,
                    finished,
                    outcome,
                    applied,
                    resultKind,
                    options,
                  }) => ({
                    index,
                    finished,
                    outcome,
                    applied,
                    resultKind,
                    options,
                  }),
                ),
                before: windowBefore,
                fulfilled: windowFulfillments,
                finiteAnswerResolved,
              }),
            )
            for (const entry of windowFulfillments) {
              if (!isDeepStrictEqual(entry.actual, entry.expected))
                rejectAt(
                  cut,
                  new Error(
                    `public successor fulfillment did not expose its complete chosen window`,
                  ),
                  `complete successor-window publication`,
                )
            }
            const latest = outcomes.length - 1
            if (latest >= 0 && outcomes[latest] === `pending`)
              compareAt(cut, () => {
                expect(visible()).toEqual(windowBefore[latest]!.rows)
                expect(live.utils.getWindow()).toEqual(
                  windowBefore[latest]!.window,
                )
              })
          }
          const windowRequests: Array<{
            options: { offset?: number; limit: number }
            settledBefore: { offset: number; limit: number } | undefined
          }> = []
          const completedRepairLoads = fulfilledRepairLoads
          const completedRepairStarts = starts.length
          if (
            successorCoverage &&
            fulfilledRepairLoads > 0 &&
            pendingRepairLoads === 0 &&
            !finiteAnswerResolved
          )
            successorCoverage.reached(`repair applied before A`)
          // Moving offset 1 to 0 can absorb one extra row without new work.
          // The partial history grows by two so its first wider page must pass
          // every acquired old prefix; the explicit history keeps its old widths.
          const firstOrdinaryLimit =
            scenario.limit + (ordinarySuccessor.partialSecond ? 2 : 1)
          const secondOrdinaryLimit = firstOrdinaryLimit + 1
          const moveTo = (limit: number) => {
            requestedLimit = limit
            const slot = outcomes.push(`pending`) - 1
            const options =
              ordinarySuccessor.partialSecond && slot === 1
                ? { limit }
                : { offset: windowOffset, limit }
            const request = {
              options: { ...options },
              settledBefore: live.utils.getWindow(),
            }
            windowRequests.push(request)
            if (successorCoverage)
              windowBefore.push(
                structuredClone({
                  rows: visible().map(copyRow),
                  window: live.utils.getWindow(),
                }),
              )
            // Record the actual caller input, including an absent offset,
            // beside public settled bounds. No private builder state is read.
            diagnose(`ordinary-successor-window-request`, {
              ordinal: slot + 1,
              ...request,
            })
            const answer = live.utils.setWindow(options)
            const fulfilled = () => {
              outcomes[slot] = {
                rows: visible(),
                window: live.utils.getWindow(),
              }
              if (successorCoverage) {
                const publication = structuredClone({
                  slot,
                  actual: {
                    rows: visible().map(copyRow),
                    window: live.utils.getWindow(),
                    status: live.status,
                  },
                  expected: {
                    rows: expected().map(copyRow),
                    window: { offset: windowOffset, limit: requestedLimit },
                    status: `ready`,
                  },
                })
                windowFulfillments.push(publication)
                successorCoverage.observe(
                  `successor public fulfillment`,
                  publication,
                )
              }
            }
            if (answer === true) fulfilled()
            else
              settlements.push(
                answer.then(fulfilled, (error: unknown) => {
                  outcomes[slot] = { error }
                }),
              )
          }
          holdOrdinary = true
          moveTo(firstOrdinaryLimit)
          await flushReceiverPromises()
          if (successorCoverage) {
            checkSuccessorPublications(
              `successor A public cut before route premises`,
            )
            if (
              !finiteAnswerResolved &&
              successorCoverage.requests.some(
                (request) =>
                  request.role === `source-gated` && !request.finished,
              )
            )
              successorCoverage.reached(`A source gate held`)
          } else
            compareAt(
              `ordinary successor: newer ordinary cursor is held`,
              () => {
                expect(ordinaryRequests).toHaveLength(1)
                expect(ordinaryRequests[0]!.settled).toBe(false)
                expect(ordinaryRequests[0]!.options.refetch).not.toBe(true)
                expect(ordinaryRequests[0]!.options.cursor).toBeDefined()
                expect(finiteAnswerResolved).toBe(false)
                expect(outcomes[0]).toBe(`pending`)
              },
            )
          diagnose(`old-finite-promise-resolve`, {
            position: `ordinary-successor`,
          })
          finiteAnswerResolved = true
          finiteAnswer.resolve()
          await flushReceiverPromises()
          if (successorCoverage)
            checkSuccessorPublications(
              `ordinary successor: stale finite finished before second window: public result before route premise`,
            )
          else
            compareAt(
              `ordinary successor: stale finite finished before second window`,
              () => {
                expect(unloaded).toBeDefined()
                expect(targetedSentDelete).toBe(true)
                expect(ordinaryRequests).toHaveLength(1)
                expect(ordinaryRequests[0]!.settled).toBe(false)
                expect(outcomes[0]).toBe(`pending`)
              },
            )
          if (ordinarySuccessor.partialSecond) {
            compareAt(
              `partial ordinary successor: active requested offset differs from settled`,
              () => {
                expect(scenario.kind).toBe(`collection-window`)
                expect(windowRequests[0]!.options).toEqual({
                  offset: windowOffset,
                  limit: firstOrdinaryLimit,
                })
                expect(priorWindow).toEqual({
                  offset: scenario.offset,
                  limit: scenario.limit,
                })
                expect(live.utils.getWindow()).toEqual(priorWindow)
                expect(windowOffset).not.toBe(priorWindow?.offset)
                expect(ordinaryRequests[0]!.settled).toBe(false)
                expect(outcomes[0]).toBe(`pending`)
              },
            )
          }
          if (successorCoverage) {
            if (
              successorCoverage.requests.some(
                (request) =>
                  request.role === `held-finite` &&
                  request.outcome === `fulfilled`,
              )
            )
              successorCoverage.reached(`old finite fulfilled before B`)
            if (successorCoverage.history.answerOrder === `before-B`) {
              holdOrdinary = false
              ordinaryAnswer.resolve()
              await flushReceiverPromises()
              checkSuccessorPublications(`successor A answer before B`)
            }
          }
          moveTo(secondOrdinaryLimit)
          await flushReceiverPromises()
          if (ordinarySuccessor.partialSecond) {
            compareAt(
              `partial ordinary successor: actual second move omits offset while first waits`,
              () => {
                expect(windowRequests[1]!.options).toEqual({
                  limit: secondOrdinaryLimit,
                })
                expect(
                  Object.hasOwn(windowRequests[1]!.options, `offset`),
                ).toBe(false)
                expect(windowRequests[1]!.settledBefore).toEqual(priorWindow)
                expect(ordinaryRequests[0]!.settled).toBe(false)
                expect(outcomes[0]).toBe(`pending`)
              },
            )
          }
          ordinarySuccessor.reached()
          // The existing authority law permits another in-flight request only
          // after an authoritative start. These are ordinary suffixes in one
          // unchanged ordering epoch, so the second move must wait for the first.
          if (successorCoverage)
            checkSuccessorPublications(
              `ordinary successor: one ordinary request at a time: public result before route premise`,
            )
          else
            compareAt(
              `ordinary successor: one ordinary request at a time`,
              () => {
                expect(ordinaryRequests).toHaveLength(1)
                expect(ordinaryRequests[0]!.settled).toBe(false)
                expect(outcomes).toEqual([`pending`, `pending`])
                expect(fulfilledRepairLoads).toBe(completedRepairLoads)
                expect(pendingRepairLoads).toBe(0)
                expect(starts).toHaveLength(completedRepairStarts)
                expect(fullSourceLoads).toBe(0)
              },
            )
          holdOrdinary = false
          ordinaryAnswer.resolve()
          if (successorCoverage) {
            const settleActualSource = async () => {
              for (let round = 0; ; round++) {
                if (round === 32)
                  throw new Error(
                    `successor source observation exceeded its diagnostic bound`,
                  )
                const batch = [...successorCoverage.requests]
                await Promise.all(batch.map((request) => request.done))
                await flushReceiverPromises()
                if (
                  batch.length === successorCoverage.requests.length &&
                  batch.every((request) => request.finished)
                )
                  break
              }
            }
            await settleActualSource()
            checkSuccessorPublications(
              `successor public result at actual source-work fixed point`,
            )
            compareAt(`successor settled after actual source work`, () => {
              expect(
                outcomes.every(
                  (outcome) => outcome !== `pending` && `rows` in outcome,
                ),
              ).toBe(true)
              expect(visible()).toEqual(expected())
              expect(live.utils.getWindow()).toEqual({
                offset: windowOffset,
                limit: requestedLimit,
              })
              expect(live.status).toBe(`ready`)
            })
            await Promise.all(settlements)
            if (successorCoverage.history.multiplicity === 3) {
              moveTo(secondOrdinaryLimit + 1)
              await settleActualSource()
              await Promise.all(settlements)
              await flushReceiverPromises()
              checkSuccessorPublications(
                `successor third tie member after widening`,
              )
            }
            successorCoverage.reached(
              `public windows compared at source fixed point`,
            )
            return
          }
          await Promise.all(settlements)
          await flushReceiverPromises()
          compareAt(
            `ordinary successor: window fulfillment agrees with publication`,
            () => {
              for (const outcome of outcomes) {
                expect(outcome !== `pending` && `rows` in outcome).toBe(true)
                if (outcome !== `pending` && `rows` in outcome) {
                  expect(outcome.rows).toEqual(expected())
                  expect(outcome.window).toEqual({
                    offset: windowOffset,
                    limit: requestedLimit,
                  })
                }
              }
              expect(visible()).toEqual(expected())
            },
          )
        } else {
          diagnose(`old-finite-promise-resolve`, { position: `after-repair` })
          finiteAnswerResolved = true
          finiteAnswer.resolve()
          await flushReceiverPromises()
        }
      }
      if (finiteSettlement) {
        if (preload) await preload
        await flushReceiverPromises()
      }
      if (finiteRetirement?.diagnostic)
        diagnose(`settled-receiver-cut`, {
          prior: prior.map(copyRow),
          expected: expected(),
          rows: visible(),
          rawRows: rawRows(),
          publications: publications.map(({ at, rows }) => ({
            at,
            rows: rows.map(copyRow),
          })),
        })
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
        }
        // Every delete unload owes the replacement this held answer delays.
        if (scenario.unloadChange.startsWith(`delete`)) {
          reached(`delete-held-answer`)
        }
        if (scenario.replacementOutcome === `superseded`) {
          // Row 1 is still sent after a moving or deleting unload. Move it to
          // the head while the successor's prefix answer is held. Its read
          // started before this write and cannot pay the new invalidation.
          if (appliedPrefixOverlap) {
            compareAt(`repair completion: A applied before its result`, () => {
              expect(repairObservation.heldAppliedReceipt).toBe(true)
              expect(heldAppliedRows).toHaveLength(prefixSize)
              expect(repairObservation.heldAppliedResultSettled).toBe(false)
              expect(heldAppliedOptions?.signal?.aborted ?? false).toBe(false)
            })
            supersedingInvalidation = ++clock
            sync.begin()
            for (const row of heldAppliedRows) {
              if (repairCompletion.kind === `applied-prefix-delete`) {
                truth.delete(row.id)
                installed.delete(row.id)
                sync.write({ type: `delete`, value: copyRow(row) })
              } else {
                const movedAfterA = { id: row.id, rank: 40 + row.id }
                truth.set(row.id, movedAfterA)
                installed.set(row.id, movedAfterA)
                sync.write({ type: `update`, value: movedAfterA })
              }
            }
            repairObservation.applyingPrefixInvalidation = true
            try {
              await sync.commit()
            } finally {
              repairObservation.applyingPrefixInvalidation = false
            }
            await flushReceiverPromises()
            const missing = expected().filter((row) => !installed.has(row.id))
            repairCompletion.diagnostic?.({
              cut: `after A-prefix invalidation`,
              A: heldAppliedRows.map(copyRow),
              receivedKnownKeys: [...receivedInvalidatedKeys],
              missing,
              expected: expected(),
              source: rawRows(),
              AResultSettled: repairObservation.heldAppliedResultSettled,
              acquisitionBeforeAppliedResultRelease:
                repairObservation.acquisitionBeforeAppliedResultRelease,
            })
            if (
              repairObservation.heldAppliedReceipt &&
              !repairObservation.heldAppliedResultSettled &&
              receivedInvalidatedKeys.size === heldAppliedRows.length &&
              missing.length > 0 &&
              !repairObservation.acquisitionBeforeAppliedResultRelease
            )
              repairCompletion.reached(
                `known prefix invalidated with required row absent while A pending`,
              )
          } else {
            const updated = { id: 1, rank: 0 }
            truth.set(1, updated)
            installed.set(1, updated)
            supersedingInvalidation = ++clock
            sync.begin()
            sync.write({ type: `update`, value: updated })
            await sync.commit()
          }
        }
        repairObservation.appliedResultReleased = true
        replacement.resolve()
        await flushReceiverPromises()
        if (supersedingInvalidation !== undefined) {
          if (appliedPrefixOverlap) {
            // Check observable coherence before any path/reach assertion. A
            // missing replacement can publish a short/wrong window or strand the
            // old window; neither is counted as a physical-request kill.
            compareAt(`repair completion: public cut with B held`, () => {
              expect(visible()).toEqual(prior)
              expect(publications).toEqual([])
              if (scenario.kind === `collection-window`) {
                expect(move).toBe(`pending`)
                expect(live?.utils.getWindow()).toEqual(priorWindow)
              }
            })
            successor.resolve()
            await flushReceiverPromises()
            compareAt(
              `repair completion: completed answers install the chosen window`,
              () => {
                expect(visible()).toEqual(expected())
                if (scenario.kind === `collection-window`) {
                  expect(
                    move && move !== `pending` && `rows` in move && move.rows,
                  ).toEqual(expected())
                  expect(live?.utils.getWindow()).toEqual({
                    offset: windowOffset,
                    limit: scenario.limit,
                  })
                }
              },
            )
            if (
              firstSuccessorStartsRepair === true &&
              repairObservation.heldAppliedResultSettled
            )
              repairCompletion.reached(
                `B covers the newer prefix after A result`,
              )
          }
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
          if (!appliedPrefixOverlap) {
            compareAt(`retirement receiver: held successor publication`, () => {
              expect(visible()).toEqual(prior)
              expect(publications).toEqual([])
              if (scenario.kind === `collection-window`) {
                expect(move).toBe(`pending`)
                expect(live?.utils.getWindow()).toEqual(priorWindow)
              }
            })
            successor.resolve()
            await flushReceiverPromises()
          }
          reached(`superseded-answer`)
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
      if (unseenBoundaryTie && repairObservation.boundaryPeerApplied)
        repairCompletion.reached(
          `previously absent boundary peer applied by tie`,
        )
      compareAt(`ordered-source-loader-state-oracle.test.ts:882`, () =>
        expect(
          visible(),
          `settled public window after retirement invalidation`,
        ).toEqual(expected()),
      )
      // A change subscription publishes only changed rows: an eviction can leave
      // the moved window's rows equal to the prior window's.
      const changed = JSON.stringify(expected()) !== JSON.stringify(prior)
      if (finiteSettlement === `after-repair` && live) {
        // This overlap can finish first-query readiness after the repaired rows
        // publish. applyReadyTransition then delivers an empty ready batch;
        // emitEmptyReadyEvent advances neither visible-state nor layout revision.
        // Treat those revisions as recorder facts, as the live-query observer
        // does. Expected rows still come only from the provider's full sort.
        // Keep every callback and check its whole window. Only an actual empty,
        // ready delivery with unchanged revisions and ordered keys is separate
        // from a changed-row/layout publication. A layout advance still counts.
        // This mapping is confined to the new initial-acquisition overlap;
        // settled-window histories and Effect delta judgments remain unchanged.
        compareAt(
          `retirement receiver: all initial-overlap callback windows`,
          () => {
            for (const callback of collectionCallbacks)
              expect(
                callback.rows,
                `complete window at callback ${callback.at}`,
              ).toEqual(callback.expectedRows)
          },
        )
        const changedPublications = collectionCallbacks.filter(
          (callback, index) => {
            const previous = collectionCallbacks[index - 1]
            const emptyReadyDelivery =
              callback.changes.length === 0 &&
              callback.status === `ready` &&
              previous !== undefined &&
              callback.stateRevision === previous.stateRevision &&
              callback.layoutRevision === previous.layoutRevision &&
              isDeepStrictEqual(callback.keys, previous.keys)
            return callback.armed && !emptyReadyDelivery
          },
        )
        diagnose(`initial-overlap-callback-projection`, {
          callbacks: collectionCallbacks,
          changedPublications,
        })
        compareAt(`ordered-source-loader-state-oracle.test.ts:889`, () =>
          expect(
            changedPublications.map(({ rows }) => rows),
            `one complete replacement publication`,
          ).toEqual(changed ? [expected()] : []),
        )
      } else {
        compareAt(`ordered-source-loader-state-oracle.test.ts:889`, () =>
          expect(
            publications.map(({ rows }) => rows),
            `one complete replacement publication`,
          ).toEqual(changed ? [expected()] : []),
        )
      }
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
        const byKey = (
          a: DeltaEvent<Row, number>,
          b: DeltaEvent<Row, number>,
        ) => a.key - b.key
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
            window: { offset: windowOffset, limit: requestedLimit },
          }),
        )
      }
      compareAt(`ordered-source-loader-state-oracle.test.ts:899`, () =>
        expect(effect?.disposed ?? false, `Effect remains active`).toBe(false),
      )
    },
    () => [
      () => {
        armed = false
      },
      () => replacement.resolve(),
      () => successor.resolve(),
      () => finiteAnswer.resolve(),
      () => ordinaryAnswer.resolve(),
      () => retryRepairAnswer.resolve(),
      () => listener?.unsubscribe(),
      () => effect?.dispose(),
      () => live?.cleanup(),
      () => source.cleanup(),
      () => cleanupRetryInvocation?.(),
      // Drain after receiver-owned cleanup and before restoring host capture.
      // The callback and each restoration still run if another finalizer fails.
      async () => {
        if (supersessionHostErrors) await flushReceiverPromises()
      },
      () => {
        if (supersessionHostErrors)
          failedSupersession?.hostRejections?.(
            supersessionHostErrors.events.map(({ reason }) => reason),
          )
      },
      () => supersessionHostErrors?.restore(),
      () => sourceChangesSpy?.mockRestore(),
      () => stopLiveStatusDiagnostic?.(),
    ],
  )
}

// One projection of the existing ordinary-prefix scope comparison. The
// component and real subscription receiver share its independent relation.
type ComponentCoverageFact = {
  cut: `ordinary prefix scope`
  candidates: Array<PrefixAcquisitionScope>
  held: Array<{
    member: PrefixAcquisitionScope
    eligible: boolean
    released: boolean
  }>
}

// Existing generated authority histories keep their original 1/3-row domain.
// Only the added directed coverage inputs use five installed rows; this
// fixture-extent extension runs through the same ledger, driver and judgments.
type AuthorityCoverageCase = Omit<AuthorityCase, `snapshotRows`> & {
  snapshotRows: AuthorityCase[`snapshotRows`] | 5
}

// The unhandled-rejection capture of the current check. The wrapper below
// restores it on every exit, including a judgment that throws early.
let unhandledCapture: ReturnType<typeof captureUnhandledRejections> | undefined

async function checkAuthorityCase(
  ...args: Parameters<typeof checkAuthorityCaseBody>
): Promise<AuthorityObservation> {
  try {
    return await checkAuthorityCaseBody(...args)
  } finally {
    unhandledCapture?.restore()
    unhandledCapture = undefined
  }
}

async function checkAuthorityCaseBody(
  testCase: AuthorityCoverageCase,
  reached?: (
    state:
      | `release-invalidation`
      | `late-release-invalidation`
      | `completed-repair-release`
      | `deferred-refill`
      | `reset-continuation`
      | `release-pass-continuation`
      | `pending request during blocked release reentry`
      | `release-pass-refill-resumed`
      | `release-pass-refill-revalidation`
      | `current-acquisition-before-replay-success`
      | `successful-finite-held-during-replay`
      | `failed-finite-held-during-replay`
      | `finite-retired-after-replay`
      | `resumed repair with newer failure`
      | `resumed repair with older-generation failure`
      | `settled-prefix-dominance`
      | `ordinary-prefix-dominance`
      | `ordinary-prefix-scope-compared`
      | `report-admitted`
      | `quiet-current-end-report`
      | `quiet-moved-end-report`
      | `quiet-broader-prefix-report`
      | `quiet-full-source-report`
      | `stale-finite-self-release-fault`
      | `literal-true boundary read failure`
      | `promise boundary read failure`
      | `literal-true boundary read full-source recovery`
      | `promise boundary read full-source recovery`
      | `synchronous authoritative start failure`
      | `host report failure during synchronous success`
      | `synchronous authoritative start failure after current authoritative settlement`
      | `synchronous authoritative start failure with no enclosing request`
      | `aborted in-flight acquisition`
      | `truncate during start`
      | `dispose during explicit retry`
      | `stale abort while newer request pending`
      | `late answer after abort`
      | `full-source failure after replay coverage`
      | `repair-flagged boundary step after invalidation`
      | `repeated boundary during repair`,
  ) => void,
  observeRejection?: (reason: unknown) => unknown,
  observeRelease: (released: boolean, request: LedgerRequest) => boolean = (
    released,
  ) => released,
  observeCoverage?: (fact: ComponentCoverageFact) => void,
  // The repair-completion law: checked at quiescence once the history reached
  // an ordered repair (checkRepairCompletion).
  probeRepairCompletion = false,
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
    ...(testCase.syncRepair || testCase.boundaryReadFailure !== undefined
      ? { sourceHoldsAllRows: true }
      : {}),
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
  const fulfillments = new Set<LedgerRequest>()
  const staleSelfReleaseFaults = new Map<LedgerRequest, Error>()
  // Provider completion does not establish a usable boundary when the local
  // read fails. Keep those two facts separate: the provider fulfills, while
  // the acquisition's ledger outcome becomes failed at the injected read.
  // The error comes from this controlled read boundary, not a comparator.
  const boundaryReadFailure:
    | {
        mode: `literal-true` | `promise`
        error: Error
        request?: LedgerRequest
        providerOutcome: `inflight` | `ok`
        armed: boolean
        threw: boolean
        inCall: boolean
        readInCall: boolean
        checked: boolean
        recovered: boolean
        liveDemands: Set<LedgerRequest>
        retirements: NonNullable<
          AuthorityObservation[`boundaryReadRetirements`]
        >
        throws: Array<unknown>
        reports: Array<{
          request: LedgerRequest | undefined
          result: true | Promise<void>
          holdPublication: boolean
        }>
      }
    | undefined =
    testCase.boundaryReadFailure === undefined
      ? undefined
      : {
          mode: testCase.boundaryReadFailure,
          error: new Error(`controlled ordered boundary read failed`),
          providerOutcome: `inflight`,
          armed: false,
          threw: false,
          inCall: false,
          readInCall: false,
          checked: false,
          recovered: false,
          liveDemands: new Set(),
          retirements: [],
          throws: [],
          reports: [],
        }
  let throwNextStart = false
  // Driver-visible loader calls that run while a request is being issued.
  let recordDepth = 0
  // The driver's own loadMore calls run inside run(); the loader's internal
  // loadMore calls, made from its continuations, do not (their results are
  // discarded by the loader).
  let driverRunDepth = 0
  let loadMoreDepth = 0
  let lateAnswerViolation: string | undefined
  let loadMoreParticipantViolation: string | undefined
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
  // Every report the loader makes to its host, in order. A literal `true`
  // reports one synchronous success; a Promise reports a held participant.
  type LoaderReport = {
    result: unknown
    holdPublication: boolean
    settlesAsync: boolean
    // The reason a held participant rejected with, once it has.
    rejection?: unknown
  }
  const loaderReports: Array<LoaderReport> = []
  // The reports of the start that is unwinding its throw, while the driver
  // has not issued another request or run another step. A failed start's
  // own frame reports during that unwinding; a report made earlier, by an
  // outer frame, or later, by another request, belongs to some other frame.
  let unwindingReports: Array<LoaderReport> | undefined
  // Unhandled rejections while the loader runs: the loader must handle its own.
  if (testCase.unobservedHold) unhandledCapture = captureUnhandledRejections()
  // A synchronous start failure after a settled source request, with the
  // exact error the start raised.
  const syncStartFailures: Array<{
    error: unknown
    settledBefore: boolean
    unwindingReports: Array<LoaderReport>
  }> = []
  let hostReportError: Error | undefined
  // The settled source request that production latches as
  // hasSettledSourceRequest: an authoritative success that is still current.
  // Production latches only current settlements, and a request issued before a
  // cursor reset is dead (ARCHITECTURE.md, Ordered requests, continuation, and
  // recovery: "A request is dead after a cursor reset."). A finite success can
  // be blocked by failed or in-flight repair work, so it is not counted here.
  const narrowedSettledBefore = (request: LedgerRequest): boolean =>
    request.authoritative &&
    ledger.some(
      (earlier) =>
        earlier.index < request.index &&
        earlier.authoritative &&
        earlier.outcome === `ok` &&
        !earlier.superseded &&
        earlier.issuedTruncates === request.issuedTruncates,
    )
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
  let blockedReleaseReentry = false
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
  let truncatedAtStart = false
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
    // A request issued now is not part of an earlier start's unwinding.
    unwindingReports = undefined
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
    // The subscription gives each physical acquisition its own signal, which
    // an abort (or a pre-aborted start) sets before the loader sees it.
    const controller = new AbortController()
    const acquisition: LoadSubsetOptions = {
      orderBy: options.orderBy,
      limit: options.limit,
      where: options.where,
      ...(cursor ? { cursor } : {}),
      signal: controller.signal,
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
      aborted: false,
      lateAnswered: false,
      controller,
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
    // The fake's own answer promise may reject after an abort, when the loader
    // no longer observes it; that rejection is the fake's, not the loader's.
    void request.deferred.promise.catch(() => {})
    boundaryReadFailure?.liveDemands.add(request)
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
          // An abort clears the loader's pending gate for that request only.
          !other.aborted &&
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
      // Vocabulary mapping (ORC-009): production's settled-source-request flag
      // latches when a current request settles successfully (loader complete()).
      // The driver approximates "a current success" as an earlier ledger request
      // that settled ok and was not superseded: a superseded request settles
      // stale, so it never latched the flag. The initiating-call identity check
      // judges the start that this reach state marks.
      if (
        request.authoritative &&
        ledger.some(
          (earlier) =>
            earlier.index < request.index &&
            earlier.outcome === `ok` &&
            !earlier.superseded,
        )
      )
        reached?.(`synchronous authoritative start failure`)
      if (narrowedSettledBefore(request))
        reached?.(
          `synchronous authoritative start failure after current authoritative settlement`,
        )
      // A start the driver issues from its own step has no loader frame that
      // could report the error: run catches it and hands it to the initiating call.
      if (narrowedSettledBefore(request) && driverRunDepth > 0)
        reached?.(
          `synchronous authoritative start failure with no enclosing request`,
        )
      request.outcome = `failed`
      request.released = true
      request.error = new Error(`request ${request.index} failed to start`)
      request.failedTruncates = truncates
      request.failedAt = ++clock
      unwindingReports = []
      syncStartFailures.push({
        unwindingReports,
        error: request.error,
        // The settled source request that production latches as
        // hasSettledSourceRequest: an authoritative success that is still
        // current. Production latches only current settlements, and a request
        // issued before a cursor reset is dead (ARCHITECTURE.md, Ordered
        // requests, continuation, and recovery: "A request is dead after a
        // cursor reset."). A finite success can be blocked by failed or
        // in-flight repair work, so it is not counted here.
        settledBefore: narrowedSettledBefore(request),
      })
      throw request.error
    }
    const release = (primaryFailure?: { error: unknown }) => {
      if (boundaryReadFailure) {
        // ReleaseLoadSubset retires a logical demand. The native Subscription
        // gives its adapter one unload opportunity only while that owner is
        // active; another invocation after retirement releases no acquisition.
        // This adjunct uses that boundary mapping. Other controlled histories
        // keep their existing strict release callback and at-most-once check.
        const retired = boundaryReadFailure.liveDemands.delete(request)
        boundaryReadFailure.retirements.push({
          request: request.index,
          retired,
          primaryFailure: primaryFailure !== undefined,
        })
        if (!retired) return
      }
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
        // An explicit retry releases its failed lease, which disposes here. A
        // loader disposed by that release issues and releases nothing more.
        if (explicitRetrying) reached?.(`dispose during explicit retry`)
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
        blockedReleaseReentry = !selfRelease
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
          blockedReleaseReentry = false
          reentering = false
        }
      }
      if (testCase.releaseTruncates && reentrantTruncates === 0) {
        reentrantTruncates++
        truncate()
      }
      invalidate()
      const target =
        testCase.releaseFaultTarget ??
        (testCase.releaseFault ? `first-release` : `none`)
      if (
        releaseFaults === 0 &&
        (target === `first-release` ||
          (target === `stale-finite-self-release` && selfRelease))
      ) {
        releaseFaults++
        const failure = new Error(`release ${request.index} failed`)
        thrownReleases.push(failure)
        if (selfRelease) {
          staleSelfReleaseFaults.set(request, failure)
          reached?.(`stale-finite-self-release-fault`)
        }
        throw failure
      }
    }
    const faultThisRead =
      boundaryReadFailure !== undefined &&
      boundaryReadFailure.request === undefined &&
      method === `snapshot` &&
      options.refetch === true &&
      options.orderBy !== undefined &&
      options.where === undefined
    if (faultThisRead) {
      boundaryReadFailure.request = request
    }
    if (
      (testCase.syncRepair ||
        (faultThisRead && boundaryReadFailure.mode === `literal-true`)) &&
      method === `snapshot` &&
      options.refetch === true &&
      options.orderBy !== undefined &&
      options.where === undefined
    ) {
      syncRepairs++
      request.outcome = `ok`
      if (faultThisRead) {
        boundaryReadFailure.providerOutcome = `ok`
        boundaryReadFailure.armed = true
      }
      revision++
      const before = ledger.length
      const settling = settlingChainMember
      settlingChainMember = true
      try {
        answering.push(request)
        recordDepth++
        try {
          options.onLoadSubsetResult?.(true, acquisition, release)
        } finally {
          recordDepth--
        }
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
    if (testCase.truncatesAtStart && !truncatedAtStart) {
      // One-shot: the adapter truncates during this call, so the request is
      // already aborted when the loader receives its result.
      truncatedAtStart = true
      reached?.(`truncate during start`)
      truncate()
    }
    answering.push(request)
    recordDepth++
    try {
      options.onLoadSubsetResult?.(
        request.deferred.promise,
        acquisition,
        release,
      )
    } finally {
      recordDepth--
    }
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
  const subscription = fakeOrderedLoaderSubscription(
    {
      // Fail only the production read after the selected result. The independent
      // snapshot used by dataNeeded and the ledger remains an ordinary read.
      readOrderedSnapshot: (options: LoadSubsetOptions) => {
        if (
          boundaryReadFailure?.armed &&
          options.orderBy !== undefined &&
          options.where === undefined &&
          options.cursor === undefined
        ) {
          const request = boundaryReadFailure.request!
          boundaryReadFailure.armed = false
          boundaryReadFailure.threw = true
          boundaryReadFailure.readInCall = boundaryReadFailure.inCall
          request.outcome = `failed`
          request.error = boundaryReadFailure.error
          request.failedTruncates = truncates
          request.failedAt = ++clock
          reached?.(`${boundaryReadFailure.mode} boundary read failure`)
          throw boundaryReadFailure.error
        }
        return snapshot(options)
      },
      setOrderByIndex: () => {},
      hasHeldSyncTransaction: false,
      get hasPendingTruncateReplacement() {
        return truncatePending
      },
      requestLimitedSnapshot: (options: RequestOptions) =>
        record(`limited`, options),
      requestSnapshot: (options: RequestOptions) => record(`snapshot`, options),
    },
    () => snapshot(),
  )
  const publicationHolds: Array<{ settled: boolean }> = []
  const loader: OrderedSourceLoader = new OrderedSourceLoader(
    info,
    subscription,
    `row`,
    (result, holdPublication, settlesAsync) => {
      // The loader reports a request's participant once the request returns;
      // nested requests issued meanwhile report first.
      const request = answering.pop()
      boundaryReadFailure?.reports.push({ request, result, holdPublication })
      const report: LoaderReport = { result, holdPublication, settlesAsync }
      loaderReports.push(report)
      unwindingReports?.push(report)
      // The host's publication step throws on the first synchronous success.
      // Its error must reach the initiating call exactly, not wrapped.
      if (
        result === true &&
        testCase.hostReportFault &&
        hostReportError === undefined
      ) {
        hostReportError = new Error(`controlled host report failed`)
        reached?.(`host report failure during synchronous success`)
        throw hostReportError
      }
      if (!(result instanceof Promise)) return
      // This host attaches no handler to a held participant, so the loader's
      // own handling is the only one that can prevent an unhandled rejection.
      if (testCase.unobservedHold) return
      if (holdPublication) {
        void result.then(undefined, (reason: unknown) => {
          report.rejection = reason
        })
      }
      participants.push(result.catch(observe))
      // The publication barrier is held while a reported participant that
      // holds publication is unsettled (ARCHITECTURE.md, Atomic window
      // publication).
      if (probeRepairCompletion && holdPublication) {
        const hold = { settled: false }
        publicationHolds.push(hold)
        void result.then(
          () => (hold.settled = true),
          () => (hold.settled = true),
        )
      }
      if (request) {
        participantOf.set(request, result)
        result.then(
          () => fulfillments.add(request),
          (reason: unknown) =>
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
    const blockedAtEntry = blockedReleaseReentry
    const requestsAtEntry = ledger.length
    const outermost = loadMoreDepth === 0
    loadMoreDepth++
    try {
      const result = loadMore(
        windowOperationGeneration,
        continuesOrderedPrefixRepair,
      )
      if (blockedAtEntry && ledger.length !== requestsAtEntry)
        loadMoreParticipantViolation ??= `a blocked release pass issued a request`
      // The loader's pending participant is the newest request while it is in
      // flight. A driver's loadMore call with no participant leaves its caller
      // untracked: collection-subscriber.ts passes the result to the
      // builder's load-operation tracking (ARCHITECTURE.md, Atomic window
      // publication: a window operation waits for every participant it owns).
      // The loader's own nested loadMore calls discard their results.
      const newest = ledger.at(-1)
      if (
        outermost &&
        driverRunDepth > 0 &&
        recordDepth === 0 &&
        !isDisposed() &&
        newest !== undefined &&
        newest.issuedTruncates === truncates &&
        !newest.aborted
      ) {
        if (newest.outcome === `inflight`) {
          // A graph pass inside acquisition release is blocked until that
          // release pass unwinds. It starts no request and owes no returned
          // participant; the existing request still reports its own result.
          if (blockedAtEntry) {
            if (reentering)
              reached?.(`pending request during blocked release reentry`)
          } else {
            const tracked = participantOf.get(newest)
            if (!(result instanceof Promise))
              loadMoreParticipantViolation ??= `loadMore returned no participant while its newest request ${newest.index} is in flight`
            else if (tracked !== undefined && result !== tracked)
              loadMoreParticipantViolation ??= `loadMore returned a participant other than its newest request ${newest.index}'s`
          }
        }
      }
      return result
    } finally {
      loadMoreDepth--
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
    unwindingReports = undefined
    const before = ledger.length
    const wasInCall = boundaryReadFailure?.inCall ?? false
    if (boundaryReadFailure) boundaryReadFailure.inCall = true
    driverRunDepth++
    try {
      const result = work()
      if (result instanceof Promise) participants.push(result.catch(observe))
    } catch (error) {
      if (boundaryReadFailure?.threw && !boundaryReadFailure.checked)
        boundaryReadFailure.throws.push(error)
      // A synchronous throw reaches its initiating call as the exact error of
      // the controlled fault that raised it: a request that failed to start,
      // or the boundary read. No loader step may replace that error.
      if (
        !ledger.some((request) => request.error === error) &&
        boundaryReadFailure?.error !== error &&
        hostReportError !== error
      )
        identityViolation ??= `the initiating call received ${String(error)}, which no controlled fault raised`
      // A rejected request surfaces through its participant.
      observe(error)
    } finally {
      driverRunDepth--
      if (boundaryReadFailure) boundaryReadFailure.inCall = wasInCall
    }
    // A pass that issues nothing consumed or finished an owed continuation,
    // unless joined work deferred it or a release pass blocked it.
    if (consumesContinuation && ledger.length === before && !joinedPending) {
      continuationOwed = false
    }
  }
  // An aborted acquisition decides nothing and is no longer in flight for
  // core, so a driver step does not answer it (its late answer is separate).
  const inflight = () =>
    ledger.filter(
      ({ outcome, hung, aborted }) =>
        outcome === `inflight` && !hung && !aborted,
    )
  // A truncate resets the cursor; the subscription replays its loaded
  // subsets and holds ordinary loading until the replay settles.
  // A release callback can start a truncate, so read the flag through a call.
  const replayPending = () => truncatePending
  function truncate() {
    // A newer replay replaces every prior acquisition: the subscription aborts
    // the old work before the replacement replay (subscription.ts, the replay
    // start). An abort ends the load for core, so its late answer decides
    // nothing.
    if (testCase.abortsReplacedAcquisitions) {
      for (const request of ledger) {
        if (request.outcome === `inflight` && !request.aborted) {
          request.aborted = true
          reached?.(`aborted in-flight acquisition`)
          request.controller.abort()
        }
      }
    }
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
  // Scope containment is a ledger relation, not a scan for the historically
  // largest limit. Only a later-issued, applied prefix in this source-order
  // epoch and truncate generation can cover an earlier prefix. Equal widths
  // may permit release; the mandatory retirement law is strictly larger.
  const checkOrdinaryPrefix = (
    applied: LedgerRequest,
    heldBefore: Array<{
      request: LedgerRequest
      outcome: LedgerRequest[`outcome`]
    }>,
  ) => {
    const isPrefix = (request: LedgerRequest) =>
      request.options.orderBy !== undefined &&
      request.options.limit !== undefined &&
      request.options.where === undefined &&
      request.acquisition.cursor === undefined
    if (
      applied.authoritative ||
      applied.outcome !== `ok` ||
      !isPrefix(applied) ||
      applied.issuedEpochMoves !== epochMoves ||
      applied.issuedTruncates !== truncates ||
      isDisposed() ||
      replayPending() ||
      ledger.some((later) => later.index > applied.index && later.authoritative)
    )
      return
    const prefixes = ledger.filter(
      (request) =>
        request.outcome === `ok` &&
        request.issuedEpochMoves === epochMoves &&
        request.issuedTruncates === truncates &&
        isPrefix(request),
    )
    const covers = (covering: LedgerRequest, member: LedgerRequest) =>
      covering.index > member.index &&
      covering.options.limit! >= member.options.limit!
    const dominated = prefixes.filter((member) =>
      prefixes.some(
        (covering) =>
          covers(covering, member) &&
          member.options.limit! < covering.options.limit!,
      ),
    )
    if (dominated.length > 0) reached?.(`ordinary-prefix-dominance`)
    for (const member of dominated) {
      if (!observeRelease(member.released, member))
        rejectAt(
          `after ordinary prefix applies`,
          new Error(
            `settled smaller prefix ${member.index} remains held after a later larger prefix applied`,
          ),
          `settled smaller prefix retirement`,
        )
    }
    const scopeOf = (request: LedgerRequest): PrefixAcquisitionScope => ({
      index: request.index,
      prefixLimit: isPrefix(request) ? request.options.limit : undefined,
      fullSource: false,
      applied: request.outcome === `ok`,
      fulfilled: request.outcome === `ok`,
    })
    const candidates = prefixes.map(scopeOf)
    observeCoverage?.({
      cut: `ordinary prefix scope`,
      candidates,
      held: heldBefore
        .filter(
          ({ request }) =>
            request.issuedEpochMoves === epochMoves &&
            request.issuedTruncates === truncates,
        )
        .map(({ request, outcome }) => ({
          member: scopeOf(request),
          eligible: outcome === `ok` || request === applied,
          released: request.released,
        })),
    })
    if (applied.index === 0) reached?.(`ordinary-prefix-scope-compared`)
    for (const before of heldBefore) {
      const member = before.request
      if (
        member.issuedEpochMoves !== epochMoves ||
        member.issuedTruncates !== truncates
      )
        continue
      // The just-settled request can itself already be covered by a later
      // successful prefix. It has no unconditional retention privilege.
      const mayRetire =
        (before.outcome === `ok` || member === applied) &&
        prefixHasLaterAppliedCoverage(scopeOf(member), candidates)
      if (!mayRetire && observeRelease(member.released, member))
        rejectAt(
          `after ordinary prefix applies`,
          new Error(
            `ordinary prefix replacement released uncovered acquisition ${member.index}`,
          ),
          `ordinary prefix replacement scope`,
        )
    }
  }
  const settle = async (request: LedgerRequest, ok: boolean) => {
    // Reach: a refill of an ordered repair leaves the boundary at the value of
    // the chain's last tie. An empty page keeps the settled boundary the tie
    // read, so the continuation reads that boundary again (loadBoundary's
    // repeated-boundary branch). The page comes from the fake rows that the
    // loader's own read sees, before this settlement changes them.
    if (
      probeRepairCompletion &&
      ok &&
      request.chain !== undefined &&
      !request.fullSource &&
      tieValue(request.options) === undefined
    ) {
      const tie = ledger
        .filter(
          (member) =>
            member.chain === request.chain &&
            member.outcome === `ok` &&
            tieValue(member.options) !== undefined,
        )
        .at(-1)
      const page = snapshot(request.acquisition)
      if (
        tie &&
        (page.length === 0 || page.at(-1)!.value.rank === tieValue(tie.options))
      )
        reached?.(`repeated boundary during repair`)
    }
    const heldBeforeSettlement = ledger
      .filter((member) => !member.released)
      .map((member) => ({ request: member, outcome: member.outcome }))
    request.outcome = ok ? `ok` : `failed`
    if (
      boundaryReadFailure?.request === request &&
      !boundaryReadFailure.threw &&
      ok
    ) {
      boundaryReadFailure.providerOutcome = `ok`
      boundaryReadFailure.armed = true
    }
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
    if (!ok && request.fullSource && request.replayed)
      reached?.(`full-source failure after replay coverage`)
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
    if (!ok && !request.aborted && participantOf.has(request)) {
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
    checkOrdinaryPrefix(request, heldBeforeSettlement)
    // A callback error belongs to uncaught reporting, never to this successful
    // acquisition's participant. The normal ledger checks still judge all work
    // and ownership after the same settlement.
    if (
      staleSelfReleaseFaults.has(request) &&
      (!ok || !fulfillments.has(request) || rejections.has(request))
    )
      rejectAt(
        `after stale finite self-release`,
        new Error(
          `throwing release changed successful request ${request.index}'s settlement`,
        ),
        `successful stale finite settlement`,
      )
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
    if (lateAnswerViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:late-answer`,
        new Error(
          `late answer after abort ${checkpoint}: ${lateAnswerViolation}`,
        ),
      )
    }
    if (loadMoreParticipantViolation) {
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:load-more-participant`,
        new Error(
          `loadMore participant ${checkpoint}: ${loadMoreParticipantViolation}`,
        ),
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
        if (!settleReplay()) return
        // Replay retirement can release leases that a later read in this
        // drain covers, so the held law is checked at each drain event.
        checkHeld(`after the drain's replay settles`)
      }
      const next = inflight()[0]
      if (next) {
        await settle(next, true)
        checkHeld(`after the drain settles request ${next.index}`)
        continue
      }
      const before = ledger.length
      const inputBefore = revision
      run(() => loader.loadMore())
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
  // Repair completion (ARCHITECTURE.md, Ordered requests, continuation, and
  // recovery): "If another qualifying mutation arrives before it finishes, core
  // starts a replacement repair before releasing the publication barrier and
  // before the obsolete chain can issue another tie or refill", and "a repeated
  // prefix or page fixed point ends the repair when no more data is needed; it
  // cannot leave a held repair without pending work." The driver judges this at
  // quiescence, after the drain. A quiescent history owes no further step, so
  // the completion obligation is probed directly: a source-order invalidation
  // must start a replacement authoritative request, and the publication holds
  // it reports must settle once that replacement drains.
  // A replacement is owed only when nothing blocks it: a disposed loader, a
  // replay, a covering full-source read (ARCHITECTURE.md: full coverage absorbs
  // invalidation), a hung authoritative request, or an unexplained own failure.
  const checkRepairCompletion = async () => {
    // Reach is read before any exclusion, so a history that entered a state
    // counts even when the probe below is skipped. The first state: a
    // repair-flagged step was issued in an earlier ordering epoch than the
    // latest invalidation, so the invalidation reached a chain still in
    // flight or held. The step's outcome does not matter here.
    if (
      ledger.some(
        (request) =>
          request.chain !== undefined && request.issuedEpochMoves < epochMoves,
      )
    )
      reached?.(`repair-flagged boundary step after invalidation`)
    const lastRead = lastAuthoritativeRead()
    // The loader's own failure blocks ordinary passes until an explicit retry.
    // The drain retries it with the same rule (ownFailureSince), so a failure
    // from before a truncate still blocks here, and this check says nothing.
    const lastFull = ledger.reduce(
      (last, request) =>
        request.fullSource && request.outcome === `ok` ? request.index : last,
      -1,
    )
    if (
      ledger.every((request) => request.chain === undefined) ||
      isDisposed() ||
      truncatePending ||
      replayCoverage.size > 0 ||
      (lastRead >= 0 && ledger[lastRead]!.fullSource) ||
      ownFailureSince(lastFull) ||
      ledger.some((request) => request.hung && request.authoritative)
    )
      return
    const before = ledger.length
    loader.invalidateSourceOrdering()
    run(() => loader.loadMore())
    await flush()
    await drain()
    if (!ledger.slice(before).some((request) => startsAuthority(request))) {
      rejectAt(
        `repair completion`,
        new Error(
          `repair completion: an invalidation at quiescence issued no replacement repair request, so the held repair kept no pending work`,
        ),
        `repair completion`,
      )
    }
    if (publicationHolds.some(({ settled }) => !settled)) {
      rejectAt(
        `repair completion`,
        new Error(
          `repair completion: a publication hold stayed unsettled after the replacement drained`,
        ),
        `repair completion`,
      )
    }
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
  // ARCHITECTURE.md gives boundary-read failures the failed-acquisition law,
  // and makes a synchronous result provisional until its local work returns.
  // Neither provider fulfillment nor installed rows can therefore authorize
  // success after this read throws. The existing ledger judges later work;
  // these comparisons add the exact failure and held recovery cuts it needs.
  const checkBoundaryReadFailure = (
    command: AuthorityCommand,
    beforeStep: number,
  ) => {
    const failure = boundaryReadFailure
    if (!failure?.threw || !failure.request) return
    const request = failure.request
    const require = (condition: boolean, difference: string) => {
      if (!condition)
        rejectAt(
          `after boundary read failure`,
          new Error(difference),
          `boundary read failure`,
        )
    }
    if (!failure.checked) {
      require(failure.providerOutcome ===
        `ok`, `the controlled provider did not complete before the failed boundary read`)
      const reports = failure.reports.filter(
        (report) => report.request === request,
      )
      require(reports.every(
        (report) => report.result !== true,
      ), `a failed boundary read reported provisional acquisition success`)
      if (failure.mode === `literal-true`) {
        // A literal answer alone is insufficient: an eager, indexed, single
        // order term, a graph revision callback and an implicit repair make
        // this read run before its initiating call returns.
        require(info.sourceHoldsAllRows &&
          info.index !== undefined &&
          info.orderBy.length === 1 &&
          failure.readInCall, `the literal answer did not reach synchronous bounded repair completion`)
        require(failure.throws.length === 1 &&
          failure.throws[0] ===
            failure.error, `synchronous boundary failure did not throw its original error`)
        require(!participantOf.has(request) &&
          request.released, `the failed provisional acquisition was retained or reported as an asynchronous participant`)
      } else {
        require(!failure.readInCall &&
          failure.throws.length ===
            0, `the Promise boundary failure escaped through a synchronous call`)
        require(reports.some(
          (report) =>
            report.result instanceof Promise && report.holdPublication,
        ) &&
          participantOf.has(request) &&
          rejections.get(request) === failure.error &&
          !fulfillments.has(
            request,
          ), `the failed boundary read did not reject its held participant with the original error`)
      }
      failure.checked = true
    }
    if (command.type === `pass` && !failure.recovered)
      require(ledger.length ===
        beforeStep, `an ordinary pass retried a failed boundary read`)
    if (command.type === `move` && !failure.recovered) {
      const [recovery, ...other] = ledger.slice(beforeStep)
      require(recovery !== undefined &&
        other.length === 0 &&
        recovery.fullSource &&
        recovery.outcome === `inflight` &&
        request.released, `an explicit retry did not release the failed acquisition and start one full-source recovery`)
      require(recovery !== undefined &&
        failure.reports.some(
          (report) =>
            report.request === recovery &&
            report.result instanceof Promise &&
            report.holdPublication,
        ) &&
        !fulfillments.has(recovery) &&
        !rejections.has(
          recovery,
        ), `the full-source recovery did not remain a held participant before its answer`)
      failure.recovered = true
      reached?.(`${failure.mode} boundary read full-source recovery`)
    }
  }
  if (testCase.retryTimer) {
    vi.useFakeTimers({ toFake: [`setTimeout`, `clearTimeout`] })
  }
  try {
    run(() => loader.start())
    await flush()
    if (testCase.settledFirst && ledger[0]) await settle(ledger[0], true)
    for (const [step, command] of testCase.history.entries()) {
      const beforeStep = ledger.length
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
          reached?.(`report-admitted`)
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
          if (quiet && !beforeSettle) {
            if (coversSource) reached?.(`quiet-full-source-report`)
            else if (ownFirstPage && insideFirstPage) {
              reached?.(
                (first.options.limit ?? 0) > windowSize
                  ? `quiet-broader-prefix-report`
                  : `quiet-current-end-report`,
              )
            } else if (
              ownFirstPage &&
              later.some(({ options }) => tieValue(options) !== undefined)
            ) {
              reached?.(`quiet-moved-end-report`)
            }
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
          // Law (ARCHITECTURE.md, Source cancellation and Replay participants):
          // after a truncate-started acquisition aborts and its replay settles,
          // the aborted slot is no longer owed. A window move that needs rows
          // must therefore issue its own request; a stale slot would block it.
          // A full-source read that succeeded in this replay generation already
          // covers the source. Otherwise the replacement for the aborted start
          // is a live request of this generation, which the move waits behind.
          const covered = ledger.some(
            (request) =>
              request.fullSource &&
              request.outcome === `ok` &&
              request.issuedTruncates === truncates,
          )
          const replacement = ledger.some(
            (request) =>
              !request.aborted &&
              !request.fullSource &&
              request.issuedTruncates === truncates,
          )
          if (
            testCase.truncatesAtStart &&
            !replayPending() &&
            !covered &&
            !replacement
          )
            rejectAt(
              `ordered-source-loader-state-oracle.test.ts:truncate-start-move`,
              new Error(
                `after the replay no replacement request of this generation was issued; the aborted start's pending slot blocks it`,
              ),
              `no strand after an aborted start`,
            )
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
        // The transport answers an aborted acquisition after its abort. The
        // loader must treat that answer as nothing: no request is issued, and
        // the ledger keeps the acquisition out of every outcome.
        case `abortStale`: {
          const newest = ledger.at(-1)
          const stale = ledger.find(
            (other) =>
              other !== newest &&
              other.outcome === `inflight` &&
              !other.aborted,
          )
          if (!stale || newest?.outcome !== `inflight`) break
          reached?.(`stale abort while newer request pending`)
          stale.aborted = true
          stale.controller.abort()
          break
        }
        case `lateAnswer`: {
          const request = ledger.find(
            (other) => other.aborted && !other.lateAnswered,
          )
          if (!request) break
          reached?.(`late answer after abort`)
          request.lateAnswered = true
          const issuedBefore = ledger.length
          if (command.ok) request.deferred.resolve()
          else
            request.deferred.reject(
              new Error(`request ${request.index} failed after its abort`),
            )
          await flush()
          if (ledger.length !== issuedBefore)
            lateAnswerViolation ??= `the late answer to aborted request ${request.index} issued ${ledger.length - issuedBefore} request(s)`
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
      checkBoundaryReadFailure(command, beforeStep)
      checkHeld(`after step ${step}`)
    }
    await drain()
    checkHeld(`after the drain`)
    if (probeRepairCompletion) await checkRepairCompletion()
    // An aborted acquisition's participant resolves at its abort, whatever the
    // transport does later (ARCHITECTURE.md, Source cancellation). Judged after
    // the drain, once the participant handlers have run.
    await flush()
    const abandoned = ledger.find(
      (request) =>
        request.aborted &&
        participantOf.has(request) &&
        !fulfillments.has(request) &&
        !rejections.has(request),
    )
    if (abandoned)
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:aborted-participant`,
        new Error(
          `aborted participant after the drain: request ${abandoned.index} was aborted, but its participant did not settle`,
        ),
      )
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
      if (ownFailureSince(lastFull)) {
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
      // Prefix containment is independent of the loader's acquisition maps.
      // In one successful chain and ordering epoch, [0, larger limit) covers
      // an earlier [0, smaller limit), and an equal limit covers it too:
      // ARCHITECTURE.md, Ordered requests, continuation, and recovery, retires
      // "those with a smaller or equal limit" (maintainer decision, Kyle
      // Mathews, GitHub KyleAMathews, 2026-12-09). Ties and cursor suffixes are different
      // scopes. An unfinished or failed chain has not paid its replacement
      // obligation, and active replay still owns its retirement boundary.
      if (!isDisposed() && !replayPending() && !unfinishedChain) {
        const prefixes = ledger.filter(
          (request) =>
            request.chain !== undefined &&
            request.issuedTruncates === truncates &&
            request.outcome === `ok` &&
            request.options.orderBy !== undefined &&
            request.options.limit !== undefined &&
            request.options.where === undefined &&
            request.acquisition.cursor === undefined &&
            ledger.every(
              (member) =>
                member.chain !== request.chain || member.outcome === `ok`,
            ),
        )
        const dominated = prefixes.filter((request) =>
          prefixes.some(
            (covering) =>
              covering.index > request.index &&
              covering.chain === request.chain &&
              covering.issuedEpochMoves === request.issuedEpochMoves &&
              covering.options.limit! >= request.options.limit!,
          ),
        )
        if (dominated.length > 0) reached?.(`settled-prefix-dominance`)
        const retained = dominated.filter(
          (request) => !observeRelease(request.released, request),
        )
        if (retained.length > 0)
          rejectAt(
            `after growing repair settles`,
            new Error(
              `settled smaller prefixes ${JSON.stringify(retained.map(({ index, options }) => ({ index, limit: options.limit })))} remain held after a larger prefix applied in their successful repair chain`,
            ),
            `settled smaller prefix retirement`,
          )
      }
      // Progress: once loading is quiet, an invalidation and an ordinary pass
      // issue a read, unless a full-source read covers the source.
      const lastRead = lastAuthoritativeRead()
      const coveredByFullSource =
        replayCoverage.size > 0 ||
        (lastRead >= 0 && ledger[lastRead]!.fullSource)
      // The loader has no request timeout, so a hung authoritative request may
      // hold its work slot. A hung finite request does not hold the loader's
      // own slot, but one started inside a replay holds that replay until the
      // provider answers, and the repair retires only after the replay.
      const hungAuthority = ledger.some(
        (request) => request.hung && request.authoritative,
      )
      const hungReplay =
        replayPending() &&
        ledger.some(
          (request) =>
            request.hung &&
            request.outcome === `inflight` &&
            request.index >= replayOwnedBefore,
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
        !hungReplay &&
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
        !hungReplay &&
        !isDisposed()
      ) {
        const before = ledger.length
        loader.invalidateSourceOrdering()
        run(() => loader.loadMore())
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
        `release callback reporting`,
      )
    }
  } finally {
    loader.dispose()
    for (const request of ledger) request.deferred.resolve()
    // A participant still unsettled after the microtask queue drains is a
    // stranded load. Its wait is judged here, not left to hang the campaign.
    // Settlement chains run as microtasks, so the nextTick side loses to them.
    // Authority: ARCHITECTURE.md's no-strand rule (Replay participants and
    // failure), and the 2026-12-09 maintainer decision that driver-controlled
    // operations settle before the next event-loop turn.
    const stranded = await Promise.race([
      Promise.allSettled(participants).then(() => false),
      new Promise<boolean>((resolve) => process.nextTick(() => resolve(true))),
    ])
    if (testCase.retryTimer) vi.useRealTimers()
    uncaught.restore()
    if (stranded)
      rejectAt(
        `ordered-source-loader-state-oracle.test.ts:participant-settlement`,
        new Error(
          `a participant of the ordered loader never settled after the controlled work finished`,
        ),
        `aborted participant resolution`,
      )
  }
  // Synchronous report law. ARCHITECTURE.md, "Atomic window publication": a
  // bounded prefix repair that settles synchronously finishes inside the graph
  // run that publishes its window, so the host gets a literal success with no
  // publication hold and no asynchronous settlement. A literal success is
  // therefore one report that holds nothing.
  for (const report of loaderReports) {
    if (
      report.result === true &&
      (report.holdPublication || report.settlesAsync)
    )
      rejectAt(
        `synchronous report`,
        new Error(
          `synchronous report: a literal success reported holdPublication=${String(report.holdPublication)} and settlesAsync=${String(report.settlesAsync)}; a synchronous completion holds nothing and settles at once`,
        ),
        `synchronous report`,
      )
  }
  // The host host-report fault seam: each synchronous success is reported
  // once, so a host that throws on the first one leaves its later reports
  // intact. ARCHITECTURE.md, "Ordered requests": a synchronous result is
  // provisional until its snapshot request returns, so the count of literal
  // successes equals the synchronous repair answers the fake gave.
  if (
    testCase.hostReportFault &&
    loaderReports.filter(({ result }) => result === true).length !== syncRepairs
  )
    rejectAt(
      `synchronous report`,
      new Error(
        `synchronous report: the host received ${loaderReports.filter(({ result }) => result === true).length} literal successes for ${syncRepairs} synchronous repair answers`,
      ),
      `synchronous report`,
    )
  // Synchronous start failure law. ARCHITECTURE.md, "Atomic window
  // publication": queued ordered-repair startup joins the publication barrier
  // before the adapter is invoked, so a synchronous throw holds the barrier
  // until its rejection closes it. The held participant rejects with the exact
  // error the start raised; no step replaces that error.
  // A host that attaches no handler cannot observe the hold's rejection, so
  // that variant judges the unhandled-rejection law below instead.
  // The law binds to the failed start's own frame: the reports made while its
  // throw unwinds. An outer frame's hold, which rejects with the same error,
  // does not discharge it.
  for (const {
    error,
    settledBefore,
    unwindingReports: ownFrameReports,
  } of syncStartFailures) {
    const ownHold = ownFrameReports.some(
      ({ result, holdPublication, rejection }) =>
        holdPublication && result instanceof Promise && rejection === error,
    )
    if (settledBefore && !testCase.unobservedHold && !ownHold)
      rejectAt(
        `synchronous start failure hold`,
        new Error(
          `synchronous start failure hold: the failed start after a settled request reported no publication hold of its own that rejected with its exact error`,
        ),
        `synchronous start failure hold`,
      )
  }
  if (unhandledCapture) {
    // The loader handles every rejection it creates. A rejection with no
    // handler surfaces as an unhandled rejection, which judges the loader.
    // Node reports them after the microtask queue drains, so wait several
    // macrotask turns before reading the capture.
    for (let turn = 0; turn < 20; turn++)
      await new Promise((resolve) => setImmediate(resolve))
    if (unhandledCapture.events.length > 0)
      rejectAt(
        `unhandled rejection`,
        new Error(
          `unhandled rejection: the loader left ${unhandledCapture.events.length} rejection(s) unhandled: ${unhandledCapture.events.map(({ reason }) => String(reason)).join(`, `)}`,
        ),
        `loader never produces an unhandled rejection`,
      )
  }
  return {
    ...(boundaryReadFailure
      ? { boundaryReadRetirements: boundaryReadFailure.retirements }
      : {}),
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

// These adjunct campaigns use the same request ledger, production driver and
// comparison as request-authority. Their own grammars keep that property's
// 10000-run arbitrary, builders, seeds and replay streams unchanged. Every
// generated value is canonical, so fresh objects and JSON round trips retain
// the same required state without an identity tag.
function registerAuthorityStateProperty({
  id,
  state,
  arbitrary,
  construct,
  statement,
  limits,
  probe = false,
  roundTrip = !probe,
}: {
  id: string
  state: string
  arbitrary: fc.Arbitrary<AuthorityCase>
  construct: (history: AuthorityCase) => AuthorityCase
  statement: string
  limits: string
  // Judge the repair-completion law at quiescence (checkRepairCompletion).
  probe?: boolean
  // Constant command objects in a generated suffix retain their identities.
  roundTrip?: boolean
}): void {
  // A JSON round trip copies each command, and the repair-completion grammar
  // shares its command constants by reference, so it takes only fresh builds.
  const constructed = Array.from({ length: 5 }, (_, index) => [
    {
      name: `${state}: fresh ${index + 1}`,
      enters: [state],
      build: (history: AuthorityCase) => construct(history),
    },
    ...(!roundTrip
      ? []
      : [
          {
            name: `${state}: round trip ${index + 1}`,
            enters: [state],
            build: (history: AuthorityCase): AuthorityCase =>
              JSON.parse(JSON.stringify(construct(history))),
          },
        ]),
  ]).flat()
  oracleProperty({
    id,
    law: {
      statement,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery.`,
      limits,
    },
    owns: ['src/query/live/ordered-source-loader.ts'],
    histories: {
      arbitrary,
      runs: 32,
      fixedSeeds: [20261130],
      states: [state],
      constructed,
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: (history, observe) =>
      observeComparison(history, observe, () =>
        checkAuthorityCase(
          history,
          (entered) => {
            if (entered === state) observe(`reach`, state)
          },
          undefined,
          undefined,
          undefined,
          probe,
        ),
      ),
    // The same semantic obligation applies to generated constructions, which
    // the pinned runner does not associate with a builder's object identity.
    check: (_history, observations, verdict) =>
      verdict.kind === `pass` &&
      !observations.some(
        ({ checkpoint, value }) => checkpoint === `reach` && value === state,
      )
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: state,
            difference: `The generated history did not enter ${state}.`,
          }
        : verdict,
    calibrations: constructed.map(({ name }) => ({
      name: `rejects missing state in ${name}`,
      history: { constructed: name },
      law: `constructed reach`,
      corrupt: (observations) =>
        observations.filter(
          ({ checkpoint, value }) => checkpoint !== `reach` || value !== state,
        ),
    })),
  })
}

describe(`Ordered source request authority`, () => {
  // A superseded failure and optimistic departure leave overlapping requests.
  // Settling the oldest request releases acquisitions while another request
  // remains pending. Its unload runs a graph pass, which the loader blocks.
  // The shared participant judgment still applies to every unblocked call.
  // Width, offset, installed extent, release errors and the complete generated
  // suffix vary independently; the prefix reaches the cut before that suffix.
  type BlockedReleaseAxes = {
    limit: 1 | 2
    offset: 0 | 1
    snapshotRows: 1 | 3
    releaseFault: boolean
    suffix: Array<AuthorityCommand>
  }
  const blockedReleasePrefix: Array<AuthorityCommand> = [
    { type: `truncate` },
    { type: `replaySucceeds` },
    { type: `settle`, pick: 1, ok: true },
    { type: `settleNewest` },
    { type: `failOldestThrowingRecovery` },
    { type: `optimisticDeparture` },
    { type: `settle`, pick: 0, ok: true },
  ]
  const blockedReleaseFrom = (axes: BlockedReleaseAxes): AuthorityCase => ({
    ...ordinaryScenario,
    limit: axes.limit,
    offset: axes.offset,
    snapshotRows: axes.snapshotRows,
    releaseFault: axes.releaseFault,
    indexed: false,
    settledFirst: false,
    syncRepair: false,
    releaseReenters: true,
    releaseInvalidates: false,
    history: [
      ...blockedReleasePrefix.map((command) => ({ ...command })),
      ...axes.suffix,
    ],
  })
  const blockedReleaseCase = fc
    .record({
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      snapshotRows: fc.constantFrom(1 as const, 3 as const),
      releaseFault: fc.boolean(),
      suffix: fc.array(authorityCommand, { maxLength: 8 }),
    })
    .map(blockedReleaseFrom, (value) => {
      const history = value as AuthorityCase
      const axes: BlockedReleaseAxes = {
        limit: history.limit,
        offset: history.offset,
        snapshotRows: history.snapshotRows,
        releaseFault: history.releaseFault,
        suffix: history.history.slice(blockedReleasePrefix.length),
      }
      if (!isDeepStrictEqual(history, blockedReleaseFrom(axes)))
        throw new Error(`Not a blocked release reentry history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.blocked-release-participant`,
    state: `pending request during blocked release reentry`,
    arbitrary: blockedReleaseCase,
    roundTrip: false,
    construct: (history) => ({
      ...history,
      history: [...history.history],
    }),
    statement: `A graph pass blocked by acquisition release starts no request and owes no returned participant; unblocked calls retain the shared request-participant and authority obligations.`,
    limits: `One controlled unindexed asynchronous loader, widths 1/2, offsets 0/1, installed extents 1/3, optional release errors and up to eight later commands. Reach observes the driver's synchronous release-callback boundary with another request pending. This repairs the component oracle's classification, without a new public-window, provider or framework claim.`,
  })

  // The source's installed extent can be shorter than the requested window.
  // A successful ordinary prefix still replaces an earlier smaller scope.
  // Apply the larger prefix while its new tie is pending, before final drain,
  // invalidation, replay or cleanup can hide a missed acquisition release.
  const ordinaryPrefixFrom = (axes: {
    limit: 1 | 2
    offset: 0 | 1
    snapshotRows: 1 | 3
  }): AuthorityCase => ({
    ...ordinaryScenario,
    ...axes,
    indexed: false,
    settledFirst: true,
    releaseFault: false,
    syncRepair: false,
    needsMore: false,
    history: [
      { type: `settle`, pick: 0, ok: true },
      { type: `move`, delta: 1 },
      { type: `settleNewest` },
    ],
  })
  const ordinaryPrefixCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      snapshotRows: fc.constantFrom(1 as const, 3 as const),
    })
    .map(ordinaryPrefixFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        limit: history.limit,
        offset: history.offset,
        snapshotRows: history.snapshotRows,
      }
      if (!isDeepStrictEqual(history, ordinaryPrefixFrom(axes)))
        throw new Error(`Not an ordinary prefix growth history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.ordinary-prefix-retirement`,
    state: `ordinary-prefix-dominance`,
    arbitrary: ordinaryPrefixCase,
    construct: ordinaryPrefixFrom,
    statement: `An applied larger ordinary prefix retires settled smaller prefix acquisitions while preserving the covering acquisition, ties and unfinished work.`,
    limits: `One controlled unindexed loader, width 1/2, offset 0/1, installed extent 1/3 and a widening window. Request-ledger observations occur at each applied prefix, before its tie settles. The existing replay and authority checks retain their own scopes; adapter row eviction and peer subscriptions require their receiving witnesses.`,
  })

  // Law: a synchronous authoritative start failure reaches its initiating
  // call as the exact error that the start raised. The loader's catch
  // rethrows that error; no step may replace it with a different error.
  // Authority: the boundary-read law in this file's
  // header already requires that the initiating call throws its original
  // error, and the glossary defines a synchronous throw as a rejection of the
  // acquisition attempt. Each constructed history settles the first page, so
  // the next authoritative start is a repair or full-source read after a
  // settled request, and the subscription throws while it starts.
  const syncStartFailureFrom = (axes: {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
    needsMore: boolean
    retryTimer: boolean
    releaseFault: boolean
  }): AuthorityCase => ({
    ...ordinaryScenario,
    ...axes,
    // A full-source plan covers the source after its first read, so an
    // invalidation owes no start; the bounded repair is the start under test.
    requiresFullSource: false,
    settledFirst: true,
    syncRepair: false,
    releaseInvalidates: false,
    history: [
      { type: `startThrows` },
      { type: `invalidate`, react: true },
      { type: `pass` },
    ],
  })
  const syncStartFailureCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      needsMore: fc.boolean(),
      retryTimer: fc.boolean(),
      releaseFault: fc.boolean(),
    })
    .map(syncStartFailureFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
        needsMore: history.needsMore,
        retryTimer: history.retryTimer,
        releaseFault: history.releaseFault,
      }
      if (!isDeepStrictEqual(history, syncStartFailureFrom(axes)))
        throw new Error(`Not a synchronous start failure history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.synchronous-start-failure`,
    state: `synchronous authoritative start failure`,
    arbitrary: syncStartFailureCase,
    construct: syncStartFailureFrom,
    statement: `A synchronous start failure of an authoritative request after a settled source request reaches its initiating call as that exact error, and no other error replaces it.`,
    limits: `Controlled component fake: the subscription throws while the authoritative start runs. The publication hold that the loader reports for such a start is judged by the synchronous start failure hold law in every campaign; the host-level publication is owned by the receiving witnesses.`,
  })
  // The hold laws need a settled source request in production's sense: an
  // authoritative success that is still current. This history first runs a
  // bounded repair to success, so the next repair start that throws follows a
  // current authoritative settlement (narrowedSettledBefore).
  const syncHoldFrom = (axes: {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
  }): AuthorityCase => ({
    ...ordinaryScenario,
    ...axes,
    settledFirst: true,
    releaseFault: false,
    syncRepair: false,
    needsMore: false,
    requiresFullSource: false,
    history: [
      { type: `invalidate`, react: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `startThrows` },
      { type: `invalidate`, react: true },
      { type: `pass` },
    ],
  })
  const syncHoldCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
    })
    .map(syncHoldFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
      }
      if (!isDeepStrictEqual(history, syncHoldFrom(axes)))
        throw new Error(`Not a synchronous hold history.`)
      return axes
    })
  // The same start failure with quiescence checks: the probe judges the
  // publication holds once the replacement drains (checkRepairCompletion).
  registerAuthorityStateProperty({
    id: `ordered-loader.synchronous-start-failure-publication`,
    state: `synchronous authoritative start failure after current authoritative settlement`,
    probe: true,
    arbitrary: syncHoldCase,
    construct: syncHoldFrom,
    statement: `A synchronous start failure of an authoritative repair closes its publication hold with the exact start error, so no publication hold is still unsettled at quiescence.`,
    limits: `Controlled component fake with the same grammar as synchronous-start-failure. The hold is judged through the host's callback record and the rejection reason it received. The unhandled-rejection law is not judged here: the driver's host callback attaches its own handler to every held participant, so only a host that attaches none would expose an unhandled loader rejection.`,
  })

  // The same start failure with no enclosing request: the chain settles
  // first, so the failing start is issued from a driver step (run), where no
  // loader frame is left that could report the error. Its own hold is the only
  // one that can close publication.
  const unframedSyncHoldFrom = (axes: {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
  }): AuthorityCase => ({
    ...ordinaryScenario,
    ...axes,
    settledFirst: true,
    releaseFault: false,
    syncRepair: false,
    needsMore: false,
    requiresFullSource: false,
    history: [
      { type: `invalidate`, react: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `pass` },
      { type: `startThrows` },
      { type: `invalidate`, react: true },
      { type: `pass` },
    ],
  })
  const unframedSyncHoldCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
    })
    .map(unframedSyncHoldFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
      }
      if (!isDeepStrictEqual(history, unframedSyncHoldFrom(axes)))
        throw new Error(`Not an unframed synchronous hold history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.synchronous-start-failure-no-request`,
    state: `synchronous authoritative start failure with no enclosing request`,
    probe: true,
    arbitrary: unframedSyncHoldCase,
    construct: unframedSyncHoldFrom,
    statement: `A synchronous start failure of an authoritative repair that the driver issues with no enclosing request closes its own publication hold with the exact start error.`,
    limits: `Controlled component fake: the subscription throws while the authoritative start runs, issued from a driver step after every earlier source request settled. The hold is judged through the host's callback record, the same way as synchronous-start-failure-publication. The unhandled-rejection law is not judged here.`,
  })

  // A synchronous start failure whose publication hold the host does not
  // observe: this host attaches no handler to the held rejection. The loader's
  // own handler is the only one, so any unhandled rejection is the loader's.
  // ARCHITECTURE.md, "Atomic window publication": queued ordered-repair startup
  // joins the barrier before the adapter is invoked, and the failure closes it.
  const unobservedHoldFrom = (history: AuthorityCase): AuthorityCase => ({
    ...syncHoldFrom(history),
    unobservedHold: true,
  })
  registerAuthorityStateProperty({
    id: `ordered-loader.synchronous-start-failure-unhandled`,
    state: `synchronous authoritative start failure after current authoritative settlement`,
    arbitrary: syncHoldCase.map(
      (history): AuthorityCase => ({ ...history, unobservedHold: true }),
      (value) => {
        const history: AuthorityCase = { ...(value as AuthorityCase) }
        delete history.unobservedHold
        return history
      },
    ),
    construct: unobservedHoldFrom,
    statement: `A synchronous start failure of an authoritative repair leaves no rejection unhandled: the loader's own handler takes the rejection of its publication hold.`,
    limits: `Controlled component fake with the synchronous-start-failure grammar, and a host that attaches no handler to held participants. The law is judged only by unhandled rejections captured while the history runs; the rejection reason is not compared, because this host records none. Host publication is owned by the receiving witnesses.`,
  })

  // The host publication step throws on the first synchronous success. The
  // initiating call must surface that exact error, the loader's later
  // synchronous successes report once each, and none holds publication.
  // ARCHITECTURE.md, "Atomic window publication": a bounded prefix repair that
  // settles synchronously publishes its window in the graph run that drives it.
  const syncReportFrom = (axes: {
    limit: 1 | 2
    offset: 0 | 1
    snapshotRows: 1 | 3
  }): AuthorityCase => ({
    ...ordinaryScenario,
    ...axes,
    indexed: true,
    settledFirst: true,
    releaseFault: false,
    syncRepair: true,
    needsMore: false,
    requiresFullSource: false,
    hostReportFault: true,
    history: [{ type: `invalidate`, react: true }, { type: `pass` }],
  })
  const syncReportCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      snapshotRows: fc.constantFrom(1 as const, 3 as const),
    })
    .map(syncReportFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        limit: history.limit,
        offset: history.offset,
        snapshotRows: history.snapshotRows,
      }
      if (!isDeepStrictEqual(history, syncReportFrom(axes)))
        throw new Error(`Not a synchronous report history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.synchronous-report-host-fault`,
    state: `host report failure during synchronous success`,
    arbitrary: syncReportCase,
    construct: syncReportFrom,
    statement: `A host report that throws on a synchronous success reaches the initiating call as that exact error, and every later synchronous success is reported once, holding no publication.`,
    limits: `Controlled eager indexed loader with one order term, width 1/2 and offset 0/1, installed extent 1/3, and a literal-true repair prefix. The host callback throws once, on the first literal success. The law covers the loader's callback boundary only; a real host's publication outcome is owned by its receiving witness.`,
  })

  // Law: a full-source transport that fails after a successful replay has
  // reacquired its demand leaves that coverage and its lease in place: the
  // failure owes no debt and no release (ARCHITECTURE.md, Ordered requests:
  // "a full-source transport that fails after a replay reacquired its demand
  // leaves the coverage and its lease in place"). The move after the failure is
  // the explicit window operation that would release a wrongly failed lease.
  const coveringFailureFrom = (axes: {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
    needsMore: boolean
  }): AuthorityCase => ({
    ...ordinaryScenario,
    ...axes,
    releaseFault: false,
    settledFirst: false,
    syncRepair: false,
    releaseInvalidates: false,
    history: [
      { type: `invalidate`, react: true },
      { type: `truncate` },
      { type: `replaySucceeds` },
      { type: `settle`, pick: 1, ok: false },
      { type: `move`, delta: 0 },
    ],
  })
  const coveringFailureCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      needsMore: fc.boolean(),
    })
    .map(coveringFailureFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
        needsMore: history.needsMore,
      }
      if (!isDeepStrictEqual(history, coveringFailureFrom(axes)))
        throw new Error(`Not a covering replay failure history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.covering-replay-transport-failure`,
    state: `full-source failure after replay coverage`,
    arbitrary: coveringFailureCase,
    construct: coveringFailureFrom,
    statement: `A full-source transport that fails after a replay reacquired its demand keeps its coverage and lease: no own failure, no debt, and no release.`,
    limits: `Controlled component fake: the late failure is delivered by the fake after the replay settles, with no adapter unload. The release it would wrongly cause is the explicit window move's release in this history.`,
  })

  // Law: a newer truncate aborts the prior acquisitions before its replacement
  // replay (subscription.ts, replay start), and an abort ends the load: its
  // participant resolves at the abort, and its later answer decides nothing
  // (ARCHITECTURE.md, Source cancellation and Replay participants and failure).
  // Authority for each judgment: the abort, participant and late-answer
  // sentences in those sections. The first page is in flight when the truncate
  // starts, so the replay's abort is the acquisition under test.
  const abortReplayFrom = (axes: {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
    needsMore: boolean
    retryTimer: boolean
    ok: boolean
  }): AuthorityCase => ({
    ...ordinaryScenario,
    indexed: axes.indexed,
    limit: axes.limit,
    offset: axes.offset,
    needsMore: axes.needsMore,
    retryTimer: axes.retryTimer,
    releaseFault: false,
    settledFirst: false,
    syncRepair: false,
    releaseInvalidates: false,
    abortsReplacedAcquisitions: true,
    history: axes.ok
      ? [
          { type: `truncate` },
          { type: `lateAnswer`, ok: true },
          { type: `replaySucceeds` },
        ]
      : [
          { type: `truncate` },
          { type: `lateAnswer`, ok: false },
          { type: `replaySucceeds` },
        ],
  })
  // Law (ARCHITECTURE.md, Source cancellation; Replay participants and failure):
  // a truncate that aborts a starting acquisition makes its participant resolve
  // at the abort, clears only that request's pending slot, and lets the
  // replacement proceed. Nothing strands behind the aborted request.
  const truncateAtStartFrom = (axes: {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
    retryTimer: boolean
    ok: boolean
  }): AuthorityCase => ({
    ...ordinaryScenario,
    indexed: axes.indexed,
    limit: axes.limit,
    offset: axes.offset,
    // The window still needs rows, so its move must read the source.
    needsMore: true,
    retryTimer: axes.retryTimer,
    releaseFault: false,
    settledFirst: false,
    syncRepair: false,
    releaseInvalidates: false,
    abortsReplacedAcquisitions: true,
    truncatesAtStart: true,
    history: [
      { type: `lateAnswer`, ok: axes.ok },
      { type: `replaySucceeds` },
      // A window move after the replay must issue its own request: a pending
      // slot left by the aborted start would block it.
      { type: `move`, delta: 1 },
      { type: `settleNewest` },
    ],
  })
  const truncateAtStartCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      retryTimer: fc.boolean(),
      ok: fc.boolean(),
    })
    .map(truncateAtStartFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
        retryTimer: history.retryTimer,
        ok: history.history[0]?.type === `lateAnswer` && history.history[0].ok,
      }
      if (!isDeepStrictEqual(history, truncateAtStartFrom(axes)))
        throw new Error(`Not a truncate-at-start history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.truncate-during-start`,
    state: `truncate during start`,
    arbitrary: truncateAtStartCase,
    construct: (history) =>
      truncateAtStartFrom({
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
        retryTimer: history.retryTimer,
        ok: history.history[0]?.type === `lateAnswer` && history.history[0].ok,
      }),
    statement: `A truncate that its adapter starts synchronously inside loadSubset aborts the starting acquisition before the loader receives its result; the participant resolves at the abort, only that request's pending slot clears, and the replacement replay settles.`,
    limits: `Controlled component fake: one synchronous truncate in the first start, one late answer of the aborted transport, then the replay. The real subscription's start path is exercised only by the lifecycle owners.`,
  })
  // Law (ARCHITECTURE.md, Ordered requests; subscription disposal): a disposed
  // loader issues and releases nothing more. A release callback that disposes
  // the loader during an explicit retry leaves the retry's page with no request.
  const disposeInRetryFrom = (axes: {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
  }): AuthorityCase => ({
    ...ordinaryScenario,
    indexed: axes.indexed,
    limit: axes.limit,
    offset: axes.offset,
    needsMore: true,
    retryTimer: false,
    releaseFault: false,
    releaseDisposes: true,
    settledFirst: false,
    syncRepair: false,
    releaseInvalidates: false,
    history: [
      { type: `settle`, pick: 0, ok: false },
      { type: `move`, delta: 0 },
      { type: `settleNewest` },
    ],
  })
  const disposeInRetryCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
    })
    .map(disposeInRetryFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
      }
      if (!isDeepStrictEqual(history, disposeInRetryFrom(axes)))
        throw new Error(`Not a dispose-in-retry history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.dispose-in-retry`,
    state: `dispose during explicit retry`,
    arbitrary: disposeInRetryCase,
    construct: (history) =>
      disposeInRetryFrom({
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
      }),
    statement: `A release callback that disposes the loader during an explicit retry leaves the loader issuing and releasing nothing more.`,
    limits: `Controlled component fake: one failed first page, one explicit window move, and a release callback that disposes once. Only a disposed loader's later page is judged; subscription-level disposal is owned by the lifecycle owners.`,
  })
  // Law (ARCHITECTURE.md, Source cancellation; Replay participants): an abort of
  // an older acquisition clears only its own pending slot. The newer request
  // stays in flight, so the loader must not issue another while it waits.
  const staleAbortFrom = (axes: {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
  }): AuthorityCase => ({
    ...ordinaryScenario,
    indexed: axes.indexed,
    limit: axes.limit,
    offset: axes.offset,
    needsMore: true,
    retryTimer: false,
    releaseFault: false,
    settledFirst: false,
    syncRepair: false,
    releaseInvalidates: false,
    history: [
      { type: `truncate` },
      { type: `replaySucceeds` },
      { type: `pass` },
      { type: `abortStale` },
      { type: `move`, delta: 1 },
      { type: `settleNewest` },
    ],
  })
  const staleAbortCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
    })
    .map(staleAbortFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
      }
      if (!isDeepStrictEqual(history, staleAbortFrom(axes)))
        throw new Error(`Not a stale abort history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.stale-abort-keeps-pending`,
    state: `stale abort while newer request pending`,
    arbitrary: staleAbortCase,
    construct: (history) =>
      staleAbortFrom({
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
      }),
    statement: `An abort of an older acquisition clears only its own pending slot: the newer request stays in flight and the loader issues no second request while it waits.`,
    limits: `Controlled component fake: one truncate that leaves the first acquisition unaborted, its replacement, one stale abort, and a window move. The subscription's abort-on-release path is judged by the lifecycle owners.`,
  })
  const abortReplayAxesOf = (history: AuthorityCase) => ({
    indexed: history.indexed,
    limit: history.limit,
    offset: history.offset,
    needsMore: history.needsMore,
    retryTimer: history.retryTimer,
    ok: history.history[1]?.type === `lateAnswer` && history.history[1].ok,
  })
  const abortReplayConstruct = (history: AuthorityCase): AuthorityCase =>
    abortReplayFrom(abortReplayAxesOf(history))
  const abortReplayCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      needsMore: fc.boolean(),
      retryTimer: fc.boolean(),
      ok: fc.boolean(),
    })
    .map(abortReplayFrom, (value) => {
      const history = value as AuthorityCase
      const axes = abortReplayAxesOf(history)
      if (!isDeepStrictEqual(history, abortReplayFrom(axes)))
        throw new Error(`Not a truncate abort history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.replay-abort`,
    state: `aborted in-flight acquisition`,
    arbitrary: abortReplayCase,
    construct: abortReplayConstruct,
    statement: `A newer truncate aborts a prior in-flight acquisition, and its participant resolves at the abort.`,
    limits: `Controlled component fake: the abort is the subscription's replay-start abort, without the subscription's sequential unload. Only the late-answer property answers the aborted transport. Adapter unload during replay is judged by its own replay properties.`,
  })
  registerAuthorityStateProperty({
    id: `ordered-loader.late-answer-after-abort`,
    state: `late answer after abort`,
    arbitrary: abortReplayCase,
    construct: abortReplayConstruct,
    statement: `A transport answer that arrives after its acquisition's abort decides nothing: it issues no request and changes no later authority.`,
    limits: `Controlled component fake: one answer, ok or failed, delivered after the replay-start abort. The loader's publication participant is not a receiving publication; host-level publication is owned by the receiving witnesses.`,
  })

  // Repair completion (ARCHITECTURE.md, Ordered requests, continuation, and
  // recovery; Atomic window publication). A history starts with a fixed prefix
  // that enters its state, so every generated suffix keeps the reach. The
  // generated part varies the window axes and a short suffix of ordinary
  // commands. The inverse recovers those values from the spliced history.
  type RepairCompletionAxes = {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
    snapshotRows: 1 | 3
    retryTimer: boolean
    releaseFault: boolean
    releaseReenters: boolean
    suffix: Array<AuthorityCommand>
  }
  type RepairCompletionShape = {
    prefix: ReadonlyArray<AuthorityCommand>
    // An eager source answers each repair start at once, so its boundary
    // continuation is staged until the next pass (the synchronous answer path).
    syncRepair: boolean
    indexed: fc.Arbitrary<boolean>
    snapshotRows: fc.Arbitrary<1 | 3>
  }
  const repairCompletionFrom =
    (shape: RepairCompletionShape) =>
    (axes: RepairCompletionAxes): AuthorityCase => ({
      ...ordinaryScenario,
      indexed: axes.indexed,
      limit: axes.limit,
      offset: axes.offset,
      snapshotRows: axes.snapshotRows,
      retryTimer: axes.retryTimer,
      releaseFault: axes.releaseFault,
      releaseReenters: axes.releaseReenters,
      needsMore: true,
      settledFirst: true,
      syncRepair: shape.syncRepair,
      releaseInvalidates: false,
      requiresFullSource: false,
      joined: false,
      history: [...shape.prefix, ...axes.suffix],
    })
  const repairCompletionAxes =
    (shape: RepairCompletionShape) =>
    (history: AuthorityCase): RepairCompletionAxes => {
      const axes: RepairCompletionAxes = {
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
        snapshotRows: history.snapshotRows,
        retryTimer: history.retryTimer,
        releaseFault: history.releaseFault,
        releaseReenters: history.releaseReenters,
        suffix: history.history.slice(shape.prefix.length),
      }
      if (!isDeepStrictEqual(history, repairCompletionFrom(shape)(axes)))
        throw new Error(`Not a repair completion history.`)
      return axes
    }
  const repairCompletionArbitrary = (
    shape: RepairCompletionShape,
  ): fc.Arbitrary<AuthorityCase> =>
    fc
      .record({
        indexed: shape.indexed,
        limit: fc.constantFrom(1 as const, 2 as const),
        offset: fc.constantFrom(0 as const, 1 as const),
        snapshotRows: shape.snapshotRows,
        retryTimer: fc.boolean(),
        releaseFault: fc.boolean(),
        releaseReenters: fc.boolean(),
        suffix: fc.array(authorityCommand, { minLength: 0, maxLength: 8 }),
      })
      .map(repairCompletionFrom(shape), (value) =>
        repairCompletionAxes(shape)(value as AuthorityCase),
      )

  // Invalidate, pass, invalidate, pass. The first pass starts a repair chain
  // whose start answers at once, so its boundary continuation is staged. The
  // second invalidation clears the settled boundary and moves the epoch while
  // that continuation is still staged. The second pass resumes the continuation
  // and reads a boundary that was cleared, the step the chain must replace.
  const staleStagedStepShape: RepairCompletionShape = {
    prefix: [
      { type: `invalidate`, react: false },
      { type: `pass` },
      { type: `invalidate`, react: false },
      { type: `pass` },
    ],
    syncRepair: true,
    indexed: fc.constant(true),
    snapshotRows: fc.constantFrom(1 as const, 3 as const),
  }
  // One reacting invalidation, then four settlements, oldest first: the settled
  // first page's tie, which is still in flight, then the chain's start, its
  // tie at the boundary, and a refill whose page ends at that boundary again.
  // The indexed loader has the tie and refill continuations.
  const repeatedBoundaryShape: RepairCompletionShape = {
    prefix: [
      { type: `invalidate`, react: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
      { type: `settle`, pick: 0, ok: true },
    ],
    syncRepair: false,
    indexed: fc.constant(true),
    snapshotRows: fc.constant(1 as const),
  }
  registerAuthorityStateProperty({
    id: `ordered-loader.repair-completion-after-invalidation`,
    state: `repair-flagged boundary step after invalidation`,
    probe: true,
    arbitrary: repairCompletionArbitrary(staleStagedStepShape),
    construct: (history) =>
      repairCompletionFrom(staleStagedStepShape)(
        repairCompletionAxes(staleStagedStepShape)(history),
      ),
    statement: `An ordering invalidation that arrives while an ordered repair chain is held is answered, by quiescence, with a replacement repair request, and the publication holds that the replacement reports settle once it drains.`,
    limits: `Controlled component fake with one indexed ordered loader over a fake subscription; the probe's invalidation is the driver's own, so the law says what the loader owes after quiescence and not how the window publishes. Exclusions: a disposed loader, a replay, a covering full-source read, a hung authoritative request, and an own failure leave the replacement unowed. Host publication and adapter unload are owned by the receiving witnesses.`,
  })
  registerAuthorityStateProperty({
    id: `ordered-loader.repair-completion-repeated-boundary`,
    state: `repeated boundary during repair`,
    probe: true,
    arbitrary: repairCompletionArbitrary(repeatedBoundaryShape),
    construct: (history) =>
      repairCompletionFrom(repeatedBoundaryShape)(
        repairCompletionAxes(repeatedBoundaryShape)(history),
      ),
    statement: `A repeated boundary during an ordered repair ends the repair only when no more data is needed; a repair that leaves a held state without pending work is not complete, so a later source-order invalidation starts a replacement repair by quiescence.`,
    limits: `Controlled component fake: the repeated boundary is the tie's value, read again by a refill of the same chain, on an indexed loader with one installed row. The law is checked through the probe's invalidation after quiescence, so it does not observe the loader's internal work slot. Exclusions match the replacement law. Host publication is owned by the receiving witnesses.`,
  })

  // Keep the first ordinary tie pending, apply a newer bounded repair and
  // its tie, then answer the obsolete tie. That late finite completion releases
  // itself. Its controlled callback throws only there, after earlier retirement
  // has had a chance to release the old settled prefix without consuming it.
  // Native Subscription unload catches adapter errors before this boundary:
  // this campaign claims only the loader's controlled release-callback law.
  const staleReleaseFrom = (axes: {
    indexed: boolean
    limit: 1 | 2
    offset: 0 | 1
  }): AuthorityCase => ({
    ...ordinaryScenario,
    ...axes,
    snapshotRows: 3,
    settledFirst: true,
    releaseFault: true,
    releaseFaultTarget: `stale-finite-self-release`,
    syncRepair: false,
    needsMore: false,
    history: [
      { type: `invalidate`, react: true },
      { type: `settleNewest` },
      { type: `settleNewest` },
      { type: `settle`, pick: 0, ok: true },
    ],
  })
  const staleReleaseCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
    })
    .map(staleReleaseFrom, (value) => {
      const history = value as AuthorityCase
      const axes = {
        indexed: history.indexed,
        limit: history.limit,
        offset: history.offset,
      }
      if (!isDeepStrictEqual(history, staleReleaseFrom(axes)))
        throw new Error(`Not a stale finite self-release history.`)
      return axes
    })
  registerAuthorityStateProperty({
    id: `ordered-loader.stale-finite-release-error`,
    state: `stale-finite-self-release-fault`,
    arbitrary: staleReleaseCase,
    construct: staleReleaseFrom,
    statement: `A throwing controlled release callback reports its exact error once through the uncaught microtask channel and leaves the successful stale finite request fulfilled.`,
    limits: `One controlled loader, indexed or unindexed, width 1/2 and offset 0/1. A bounded repair completes around the pending original tie, whose later successful answer releases itself. This is the loader callback boundary; it makes no claim that a native Subscription forwards a throwing unload callback. Existing request-ledger laws judge continued work and acquisition ownership.`,
  })

  // A completed provider result cannot establish a boundary whose local read
  // failed. ARCHITECTURE.md, "Ordered requests, continuation, and recovery",
  // requires failed-acquisition recovery and invalidates provisional synchronous
  // success after a later local-read throw. These histories add that event to
  // the existing ledger; they do not specify a custom comparator error policy.
  // The eager indexed source and graph-revision callback are the same in both
  // modes. The first page/tie establish coverage before the failing repair.
  const boundaryReadFrom = (axes: {
    limit: 1 | 2
    offset: 0 | 1
    boundaryReadFailure: `literal-true` | `promise`
    releaseFault: boolean
  }): AuthorityCase => ({
    ...ordinaryScenario,
    limit: axes.limit,
    offset: axes.offset,
    boundaryReadFailure: axes.boundaryReadFailure,
    indexed: true,
    snapshotRows: 3,
    settledFirst: true,
    // The failed read's completion releases the acquisition, which may throw.
    releaseFault: axes.releaseFault,
    syncRepair: false,
    needsMore: false,
    history: [
      { type: `settle`, pick: 0, ok: true },
      { type: `invalidate`, react: true },
      ...(axes.boundaryReadFailure === `promise`
        ? [{ type: `settleNewest` as const }]
        : []),
      { type: `pass` },
      { type: `move`, delta: 0 },
      { type: `settleNewest` },
    ],
  })
  const boundaryReadCase: fc.Arbitrary<AuthorityCase> = fc
    .record({
      limit: fc.constantFrom(1 as const, 2 as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      boundaryReadFailure: fc.constantFrom(
        `literal-true` as const,
        `promise` as const,
      ),
      releaseFault: fc.boolean(),
    })
    .map(boundaryReadFrom, (value) => {
      const history = value as AuthorityCase
      if (history.boundaryReadFailure === undefined)
        throw new Error(`A boundary-read history needs its result mode.`)
      const axes = {
        limit: history.limit,
        offset: history.offset,
        boundaryReadFailure: history.boundaryReadFailure,
        releaseFault: history.releaseFault,
      }
      if (!isDeepStrictEqual(history, boundaryReadFrom(axes)))
        throw new Error(`Not a boundary-read failure history.`)
      return axes
    })
  const boundaryReadModes = [`literal-true`, `promise`] as const
  const boundaryReadStates = boundaryReadModes.flatMap((mode) => [
    `${mode} boundary read failure`,
    `${mode} boundary read full-source recovery`,
  ])
  const boundaryReadConstructions = boundaryReadModes.flatMap((mode) =>
    Array.from({ length: 5 }, (_, index) =>
      [false, true].flatMap((releaseFault) =>
        [false, true].map((roundTrip) => ({
          name: `${mode} boundary read ${releaseFault ? `release fault ` : ``}${roundTrip ? `round trip` : `fresh`} ${index + 1}`,
          enters: [
            `${mode} boundary read failure`,
            `${mode} boundary read full-source recovery`,
          ],
          build: (history: AuthorityCase): AuthorityCase => {
            const constructed = boundaryReadFrom({
              limit: history.limit,
              offset: history.offset,
              boundaryReadFailure: mode,
              releaseFault,
            })
            return roundTrip
              ? JSON.parse(JSON.stringify(constructed))
              : constructed
          },
        })),
      ),
    ).flat(),
  )
  oracleProperty({
    id: `ordered-loader.boundary-read-failure`,
    law: {
      statement: `A successful provider answer whose boundary read fails reports the original error, establishes no successful acquisition, blocks ordinary retry and recovers through a held full-source explicit retry.`,
      authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; provisional synchronous results and boundary-read failure recovery.`,
      limits: `One controlled eager indexed loader, one order term, width 1/2 and offset 0/1, with literal-true or Promise repair results. The component observes its synchronous exit, result callbacks, participants, acquisition releases and recovery request. It makes no public-window claim: the real-host boundary-read-failure premise still needs a receiving witness through the lifecycle or retirement publication judgment.`,
    },
    owns: ['src/query/live/ordered-source-loader.ts'],
    histories: {
      arbitrary: boundaryReadCase,
      runs: 32,
      fixedSeeds: [20261130],
      states: boundaryReadStates,
      constructed: boundaryReadConstructions,
    },
    model: (history, observations) => recordedComparison(history, observations),
    driver: (history, observe) =>
      observeComparison(history, observe, () =>
        checkAuthorityCase(history, (state) => {
          if (boundaryReadStates.includes(state)) observe(`reach`, state)
        }).then((observation) => {
          observe(
            `boundary read demand retirement callbacks`,
            observation.boundaryReadRetirements,
          )
        }),
      ),
    // Canonical grammar membership carries both obligations through fresh
    // construction and JSON reconstruction, including generated constructions.
    check: (history, observations, verdict) => {
      if (verdict.kind !== `pass`) return verdict
      for (const suffix of [
        `boundary read failure`,
        `boundary read full-source recovery`,
      ]) {
        const state = `${history.boundaryReadFailure} ${suffix}`
        if (
          !observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` && value === state,
          )
        )
          return {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: state,
            difference: `The generated boundary-read history did not enter ${state}.`,
          }
      }
      return verdict
    },
    calibrations: boundaryReadConstructions.flatMap(({ name, enters }) =>
      enters.map((state) => ({
        name: `rejects missing ${state} in ${name}`,
        history: { constructed: name },
        law: `constructed reach`,
        corrupt: (observations) =>
          observations.filter(
            ({ checkpoint, value }) =>
              checkpoint !== `reach` || value !== state,
          ),
      })),
    ),
  })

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
        name: `a blocked release pass while another request remains pending`,
        testCase: {
          ...ordinaryScenario,
          indexed: false,
          limit: 1,
          settledFirst: false,
          releaseFault: false,
          syncRepair: false,
          releaseReenters: true,
          releaseInvalidates: false,
          history: [
            { type: `truncate` },
            { type: `replaySucceeds` },
            { type: `settle`, pick: 1, ok: true },
            { type: `settleNewest` },
            { type: `failOldestThrowingRecovery` },
            { type: `optimisticDeparture` },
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

  // Found by the random campaign (seed -1392661356). While finishing a growing
  // unindexed repair, releasing an older lease triggers a truncate replay and
  // stops the pass before reaching the chain's own covered smaller prefix.
  // Repair completion must keep authority until the replay finishes retiring
  // that smaller prefix instead of checking only leases from earlier chains.
  // Source: https://github.com/TanStack/db/issues/2649
  const releaseTruncatePrefixRetirementRegression: AuthorityRegression = {
    label: `retires a covered smaller repair prefix after a release-triggered truncate replay`,
    testCase: {
      ...ordinaryScenario,
      indexed: false,
      limit: 1,
      settledFirst: false,
      releaseFault: false,
      syncRepair: false,
      requiresFullSource: false,
      joined: false,
      snapshotRows: 1,
      needsMore: true,
      retryTimer: false,
      releaseTruncates: true,
      offset: 0,
      releaseReenters: false,
      releaseDisposes: false,
      releaseInvalidates: true,
      history: [
        { type: `settleNewest` },
        { type: `hang` },
        { type: `sourceDelete`, react: false },
        { type: `joinedIdle` },
        { type: `truncate` },
        { type: `hang` },
      ],
    },
  }

  // The fixed regressions above use the authority helper directly. The
  // generated authority grammar maps its values without an unmapper, so it
  // cannot take them back; each replays through `checkAuthorityCase` under its
  // old test name.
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
      releaseTruncatePrefixRetirementRegression,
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
    const required = new Set<State>(constructed.flatMap(({ enters }) => enters))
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
        constructed,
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
              cut === `held-replay`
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

  // The two adjacencies separate stale-epoch replacement from current-epoch
  // tie completion. Both call the existing real receiver and full-sort checker.
  // Old seven-row histories, provider order, budgets and replay streams keep
  // their original defaults. No scheduler, loader field or expected-row model
  // is substituted by this adjunct.
  describe(`finishes repair against applied source facts`, () => {
    const kinds = [`collection`, `collection-window`, `effect`] as const
    const probes = [
      `applied-prefix-move`,
      `applied-prefix-delete`,
      `unseen-boundary-tie`,
    ] as const
    type History = Pick<
      RetirementReceiverCase,
      `indexed` | `limit` | `synchronous` | `kind` | `offset`
    > & {
      probe: RepairCompletionProbe[`kind`]
    }
    const common = {
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      synchronous: fc.boolean(),
    }
    // The unseen peer must start strictly beyond every acquired old prefix
    // and its tie. With one departing head, peer.rank = newPrefix + 1. A
    // shrinking offset1 -> offset0 window has oldPrefix = newPrefix + 1,
    // so that peer would change an already-acquired old tie. It is not this
    // witness. Generate this window route as offset0 -> offset1 instead.
    // Applied-prefix move/delete histories still cover both window directions;
    // Collection and Effect tie histories still cover both static offsets.
    const arbitrary: fc.Arbitrary<History> = fc.oneof(
      fc.record(
        {
          ...common,
          kind: fc.constantFrom(...kinds),
          offset: fc.constantFrom(0 as const, 1 as const),
          probe: fc.constantFrom(
            `applied-prefix-move` as const,
            `applied-prefix-delete` as const,
          ),
        },
        { noNullPrototype: true },
      ),
      fc.record(
        {
          ...common,
          kind: fc.constantFrom(`collection` as const, `effect` as const),
          offset: fc.constantFrom(0 as const, 1 as const),
          probe: fc.constant(`unseen-boundary-tie` as const),
        },
        { noNullPrototype: true },
      ),
      fc.record(
        {
          ...common,
          kind: fc.constant(`collection-window` as const),
          offset: fc.constant(0 as const),
          probe: fc.constant(`unseen-boundary-tie` as const),
        },
        { noNullPrototype: true },
      ),
    )
    const requiredCuts = (probe: History[`probe`]) =>
      probe === `unseen-boundary-tie`
        ? [
            `peer absent beyond original prefix`,
            `previously absent boundary peer applied by tie`,
          ]
        : [
            `A rows applied with result pending`,
            `known prefix invalidated with required row absent while A pending`,
            `B covers the newer prefix after A result`,
          ]
    const stateFor = (history: Pick<History, `kind` | `probe`>, cut: string) =>
      `${history.kind}: ${history.probe}: ${cut}`
    const routes = kinds.flatMap((kind) =>
      probes.map((probe) => ({ kind, probe })),
    )
    // Four fresh constructed histories per route establish a minimum of four
    // real executions of each required cut in each fixed/random campaign.
    const constructions = routes.flatMap((route) =>
      Array.from({ length: 4 }, (_, base) => ({
        name: `${route.kind}, ${route.probe}, base ${base}`,
        enters: requiredCuts(route.probe).map((cut) => stateFor(route, cut)),
        build: (drawn: History): History => ({
          ...drawn,
          ...route,
          ...(route.kind === `collection-window` &&
          route.probe === `unseen-boundary-tie`
            ? { offset: 0 as const }
            : {}),
        }),
      })),
    )
    const states = [...new Set(constructions.flatMap(({ enters }) => enters))]
    oracleProperty({
      id: `ordered-loader.repair-completion-source-facts`,
      law: {
        statement: `A repair completes its current leading tie and replaces an applied prefix invalidated before its result settles, keeping the previous complete public window until the chosen replacement is complete.`,
        authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
        limits: `One homogeneous ascending numeric source with 16 backend rows, widths 1 or 2, offsets 0 or 1, actual Collection/Effect consumers, controlled truthful adapter application and settlement. The one-departure unseen-peer window witness grows offset0 to offset1; applied-prefix probes cover both window directions. No joins, external provider, replay, errors or overlapping sync runs.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
      ],
      histories: {
        arbitrary,
        runs: 24,
        fixedSeeds: [20261130],
        states,
        constructed: constructions,
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) => {
        // Capture each actual generated/shrunk input. A test-unit trace can
        // contain several histories and successful shrink candidates.
        observe(`repair completion history`, { ...history })
        const applied = history.probe !== `unseen-boundary-tie`
        const scenario: RetirementReceiverCase = {
          indexed: history.indexed,
          limit: history.limit,
          synchronous: history.synchronous,
          kind: history.kind,
          offset: history.offset,
          holdReplacement: applied,
          replacementOutcome: applied ? `superseded` : `success`,
          unloadChange: applied ? `move` : `evict`,
          boundaryTie: `none`,
        }
        await observeComparison(history, observe, () =>
          checkRetirementReceiver(scenario, () => {}, undefined, {
            kind: history.probe,
            reached: (cut) => observe(`reach`, stateFor(history, cut)),
            diagnostic: (fact) =>
              observe(`repair completion source facts`, fact),
          }),
        )
      },
      check: (history, observations, verdict) => {
        if (verdict.kind === `violation`) return verdict
        const missing = requiredCuts(history.probe)
          .map((cut) => stateFor(history, cut))
          .filter(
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
              checkpoint: `repair completion premises`,
              difference: `Missing generated construction states: ${missing.join(`, `)}`,
            }
          : verdict
      },
      calibrations: constructions.flatMap(({ name, enters }) =>
        enters.map((state) => ({
          name: `rejects missing ${state} in ${name}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              ({ checkpoint, value }) =>
                checkpoint !== `reach` || value !== state,
            ),
        })),
      ),
      timeout: 120_000,
    })
  })

  // This additive adjunct preserves the existing receiving grammar's random
  // replay stream and 1200-history budget. It shares that receiver's full-sort
  // result, complete-publication, and pure-eviction work comparisons. The only
  // new distinction is whether a truthful finite acquisition settles before
  // or after a newer repair; no truncate aborts the obsolete request.
  type LateFiniteRetirementCase = RetirementReceiverCase & {
    finiteSettlement: FiniteRetirementSettlement
  }
  // Every field belongs to the primitive record, so constructed histories
  // round-trip structurally. The constants reject other retirement histories.
  const lateFiniteRetirementCase = fc.record<LateFiniteRetirementCase>(
    {
      indexed: fc.boolean(),
      limit: fc.constantFrom(1 as const, 2 as const),
      synchronous: fc.boolean(),
      kind: fc.constantFrom(
        `collection` as const,
        `collection-window` as const,
        `effect` as const,
      ),
      offset: fc.constantFrom(0 as const, 1 as const),
      finiteSettlement: fc.constantFrom(
        `before-repair` as const,
        `after-repair` as const,
      ),
      holdReplacement: fc.constant(false),
      replacementOutcome: fc.constant(`success`),
      unloadChange: fc.constant(`evict`),
      boundaryTie: fc.constant(`none`),
    },
    { noNullPrototype: true },
  )
  describe(`retires an obsolete finite answer through a real subscription`, () => {
    const kinds = [`collection`, `collection-window`, `effect`] as const
    const settlements = [`before-repair`, `after-repair`] as const
    const stateFor = (
      history: Pick<LateFiniteRetirementCase, `kind` | `finiteSettlement`>,
    ) =>
      `${history.kind}-${history.finiteSettlement}-finite-targeted-eviction` as const
    const olderPublicationHoldState = `collection-window older finite remains unsettled after newer repair answers`
    const olderPublicationHoldConstruction = `window move joins an older finite publication hold`
    const constructions = [
      ...kinds.flatMap((kind) =>
        settlements.map((finiteSettlement) => ({
          name: `${kind} finite answer settles ${finiteSettlement}`,
          enters: [stateFor({ kind, finiteSettlement })],
          build: (
            drawn: LateFiniteRetirementCase,
          ): LateFiniteRetirementCase => ({
            ...drawn,
            kind,
            finiteSettlement,
          }),
        })),
      ),
      {
        name: olderPublicationHoldConstruction,
        enters: [olderPublicationHoldState],
        build: (drawn: LateFiniteRetirementCase): LateFiniteRetirementCase => ({
          ...drawn,
          kind: `collection-window`,
          finiteSettlement: `after-repair`,
        }),
      },
    ]
    const states = constructions.flatMap(({ enters }) => enters)
    const property = `ordered-loader.late-finite-retirement-receiver`
    const counts = new Map(states.map((state) => [state, 0]))
    let executed = 0
    beforeEach(() => {
      for (const state of states) counts.set(state, 0)
      executed = 0
    })
    afterEach(({ task }) => {
      if (
        !isGeneratedOracleCampaign(task.name) ||
        task.result?.state === `fail`
      )
        return
      process.stderr.write(
        `${property} ${task.name} ${JSON.stringify({ histories: executed, ...Object.fromEntries(counts) })}\n`,
      )
      if (oracleReplayRequested()) return
      for (const state of states)
        expect(
          counts.get(state),
          `${state} history minimum`,
        ).toBeGreaterThanOrEqual(5)
    })
    oracleProperty({
      id: property,
      law: {
        statement: `obsolete finite retirement preserves the repaired source prefix and public window`,
        authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
        limits: `One ascending numeric source, one real Collection, Collection window move, or Effect, one finite tie with applied rows and controlled successful settlement, one newer bounded repair, and a synchronous adapter eviction. No provider network, joined demand, truncate, or release fault.`,
      },
      owns: [
        'src/collection/index.ts#createCollection',
        'src/indexes/btree-index.ts',
        'src/query/effect.ts#createEffect',
        'src/query/live-query-collection.ts#createLiveQueryCollection',
        'src/query/live/ordered-source-loader.ts',
      ],
      histories: {
        arbitrary: lateFiniteRetirementCase,
        runs: 120,
        fixedSeeds: [20261130],
        states,
        constructed: constructions,
        bases: 5,
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) => {
        const eviction = { reached: false }
        await observeComparison(history, observe, async () => {
          executed++
          await checkRetirementReceiver(history, () => {}, {
            settlement: history.finiteSettlement,
            reached: () => {
              eviction.reached = true
            },
            olderPublicationHoldReached: () => {
              counts.set(
                olderPublicationHoldState,
                counts.get(olderPublicationHoldState)! + 1,
              )
              observe(`reach`, olderPublicationHoldState)
            },
            diagnostic: (event) =>
              observe(`finite retirement diagnostic`, event),
          })
        })
        if (eviction.reached) {
          const state = stateFor(history)
          counts.set(state, counts.get(state)! + 1)
          observe(`reach`, state)
        }
      },
      check: (history, observations, verdict) => {
        if (
          verdict.kind === `pass` &&
          !observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` && value === stateFor(history),
          )
        )
          return {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `targeted finite acquisition unload`,
            difference: `The exact finite acquisition did not evict a previously contributed row past the independently repaired prefix.`,
          }
        if (
          verdict.kind === `pass` &&
          history.kind === `collection-window` &&
          history.finiteSettlement === `after-repair` &&
          !observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` && value === olderPublicationHoldState,
          )
        )
          return {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `older finite held after newer repair answers`,
            difference: `The window move did not reach its pre-existing finite publication hold.`,
          }
        return verdict
      },
      calibrations: [
        ...constructions.map(({ name }) => ({
          name: `rejects missing targeted finite-eviction reach in ${name}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(({ checkpoint }) => checkpoint !== `reach`),
        })),
        {
          name: `rejects missing older publication-hold reach`,
          history: { constructed: olderPublicationHoldConstruction },
          law: `constructed reach`,
          corrupt: (observations) =>
            observations.filter(
              ({ checkpoint, value }) =>
                checkpoint !== `reach` || value !== olderPublicationHoldState,
            ),
        },
      ],
      timeout: 120_000,
    })
  })

  // A handled public window failure belongs to its operation. Reporting the
  // same or another failure through an additional unhandled Promise is a host
  // observation, independently wrong even when A and B keep their right values.
  // Preserve the existing comparison first; a later observer cannot replace an
  // earlier public-window violation with a different failure.
  const checkWindowHostRejections = (
    observations: ReadonlyArray<Observation>,
    verdict: Verdict,
  ): Verdict => {
    if (verdict.kind === `violation`) return verdict
    const reports = observations.filter(
      ({ checkpoint }) => checkpoint === `failed window host rejections`,
    )
    if (reports.length === 0)
      return {
        kind: `violation`,
        law: `host observation reach`,
        checkpoint: `failed window host rejections`,
        difference: `The receiver did not record its host rejection checkpoint.`,
      }
    const leaked = reports.find(
      ({ value }) => Array.isArray(value) && value.length > 0,
    )
    return leaked
      ? {
          kind: `violation`,
          law: `handled window failure`,
          checkpoint: `failed window host rejections`,
          difference: `A window failure whose public outcomes were handled emitted an additional unhandled Promise rejection.`,
          values: { actual: leaked.value, expected: [] },
        }
      : verdict
  }
  const windowHostErrorCalibration = (constructed: string) => ({
    name: `rejects an additional host rejection after handled window failure`,
    history: { constructed },
    law: `handled window failure`,
    // Corrupt the recorded host event only. No real unhandled Promise escapes
    // the calibration, and the same receiver/model/check judge the wrong trace.
    corrupt: (observations: ReadonlyArray<Observation>) =>
      observations.map((entry) =>
        entry.checkpoint === `failed window host rejections`
          ? { ...entry, value: [new Error(`wrong extra host rejection`)] }
          : entry,
      ),
  })

  // U03 challenges the successor outcome fence on the same native receiver.
  // Native adapter throw/rejection controls and the explicitly controlled
  // synchronous graph-call fault are separate inputs, not claimed equivalent
  // entry points. Existing successful histories and random streams are intact.
  describe(`a failed superseding window behind an older finite answer`, () => {
    const kinds = [
      `provider-throw`,
      `provider-reject`,
      `graph-call-throw`,
    ] as const
    type History = {
      indexed: boolean
      offset: 0 | 1
      limit: 1 | 2
      failure: (typeof kinds)[number]
    }
    const arbitrary = fc.record<History>(
      {
        indexed: fc.boolean(),
        offset: fc.constantFrom(0 as const, 1 as const),
        limit: fc.constantFrom(1 as const, 2 as const),
        failure: fc.constantFrom(...kinds),
      },
      { noNullPrototype: true },
    )
    const cuts = [`older held`, `newer failed`, `older settled`] as const
    const stateFor = (
      failure: History[`failure`],
      cut: (typeof cuts)[number],
    ) => `${failure}: ${cut}`
    const constructions = kinds.map((failure) => ({
      name: `${failure} while an older window waits`,
      enters: cuts.map((cut) => stateFor(failure, cut)),
      build: (drawn: History): History => ({ ...drawn, failure }),
    }))
    const states = constructions.flatMap(({ enters }) => enters)
    oracleProperty({
      id: `ordered-loader.late-finite-failed-supersession`,
      law: {
        statement: `A failed superseding window reports its original failure, and an older successful participant cannot invent a chaining-cycle error or fulfill with a hidden chosen window. Handled public failures emit no additional unhandled internal rejection.`,
        authority: `ARCHITECTURE.md: Atomic window publication and request error identity; replay.ordered-window-regressions newest-move/error law; existing window-controller graph-throw retention witness.`,
        limits: `One numeric ordered source and one real live-query Collection, a held applied initial tie, a completed newer repair, one superseding move with a native provider throw/rejection or controlled graph-call throw. No new framework/provider-server claim, abort/cleanup product, joined source, or replay.`,
      },
      owns: [
        'src/query/live/collection-config-builder.ts',
        'src/query/live/collection-subscriber.ts',
        'src/query/live/ordered-source-loader.ts',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/collection/sync.ts',
      ],
      histories: {
        arbitrary,
        runs: 24,
        fixedSeeds: [20261130],
        states,
        constructed: constructions,
        bases: 5,
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, () =>
          checkRetirementReceiver(
            {
              indexed: history.indexed,
              offset: history.offset,
              limit: history.limit,
              synchronous: true,
              kind: `collection-window`,
              holdReplacement: false,
              replacementOutcome: `success`,
              unloadChange: `evict`,
              boundaryTie: `none`,
            },
            () => {},
            {
              settlement: `after-repair`,
              reached: () => {},
              failedSupersession: {
                kind: history.failure,
                hostRejections: (reasons) =>
                  observe(`failed window host rejections`, [...reasons]),
                reached: (cut) =>
                  observe(`reach`, stateFor(history.failure, cut)),
              },
              diagnostic: (event) =>
                observe(`finite retirement diagnostic`, event),
            },
          ),
        ),
      check: (history, observations, verdict) => {
        const hostVerdict = checkWindowHostRejections(observations, verdict)
        if (hostVerdict.kind === `violation`) return hostVerdict
        const missing = cuts.find(
          (cut) =>
            !observations.some(
              ({ checkpoint, value }) =>
                checkpoint === `reach` &&
                value === stateFor(history.failure, cut),
            ),
        )
        return missing
          ? {
              kind: `violation`,
              law: `constructed reach`,
              checkpoint: `failed superseding window`,
              difference: `Missing ${stateFor(history.failure, missing)}`,
            }
          : verdict
      },
      calibrations: [
        ...constructions.flatMap(({ name }, index) =>
          cuts.map((cut) => ({
            name: `rejects missing ${cut} in ${name}`,
            history: { constructed: name },
            law: `constructed reach`,
            corrupt: (observations: ReadonlyArray<Observation>) =>
              observations.filter(
                ({ checkpoint, value }) =>
                  checkpoint !== `reach` ||
                  value !== stateFor(kinds[index]!, cut),
              ),
          })),
        ),
        windowHostErrorCalibration(
          `graph-call-throw while an older window waits`,
        ),
      ],
      timeout: 120_000,
    })
  })

  // A further receiving path for U03 executes an authored runtime projection
  // in the real graph. It uses the same failure law, provider truth and move
  // outcome check as the controlled graph-call property. Existing U03 random
  // coordinates retain their three-kind arbitrary unchanged.
  describe(`a native projection failure behind an older finite answer`, () => {
    type History = { indexed: boolean; offset: 0 | 1; limit: 1 | 2 }
    const arbitrary = fc.record<History>(
      {
        indexed: fc.boolean(),
        offset: fc.constantFrom(0 as const, 1 as const),
        limit: fc.constantFrom(1 as const, 2 as const),
      },
      { noNullPrototype: true },
    )
    const cuts = [`older held`, `newer failed`, `older settled`] as const
    const stateFor = (history: History, cut: (typeof cuts)[number]) =>
      `${history.indexed ? `indexed` : `unindexed`} native graph: ${cut}`
    const constructions = [false, true].map((indexed) => ({
      name: `${indexed ? `indexed` : `unindexed`} runtime projection fails while A waits`,
      enters: cuts.map((cut) =>
        stateFor({ indexed, offset: 0, limit: 1 }, cut),
      ),
      build: (drawn: History): History => ({ ...drawn, indexed }),
    }))
    const states = constructions.flatMap(({ enters }) => enters)
    oracleProperty({
      id: `ordered-loader.late-finite-native-graph-supersession`,
      law: {
        statement: `A real functional projection failure in B retains its original error; A cannot invent a chaining-cycle error or fulfill with its chosen complete window hidden. Handled public failures emit no additional unhandled internal rejection.`,
        authority: `ARCHITECTURE.md: Atomic window publication, runtime callback failures and request error identity; the existing newest-move/error law.`,
        limits: `One real on-demand CollectionSubscription and live-query Collection, an older applied finite Promise, a completed successor repair, one larger B whose literal applied provider answer installs a fresh row, and a public fn.select callback that throws for that row. Indexed/unindexed, widths1/2, offsets0/1, ascending finite numeric ranks. No replaced graph/Subscription method, provider server, framework host, replay, abort or cleanup product.`,
      },
      owns: [
        'src/query/live/collection-config-builder.ts',
        'src/query/live/collection-subscriber.ts',
        'src/query/live/ordered-source-loader.ts',
        'src/query/compiler/index.ts',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/collection/sync.ts',
      ],
      histories: {
        arbitrary,
        runs: 12,
        fixedSeeds: [20261130],
        states,
        constructed: constructions,
        bases: 5,
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, () =>
          checkRetirementReceiver(
            {
              indexed: history.indexed,
              offset: history.offset,
              limit: history.limit,
              synchronous: true,
              kind: `collection-window`,
              holdReplacement: false,
              replacementOutcome: `success`,
              unloadChange: `evict`,
              boundaryTie: `none`,
            },
            () => {},
            {
              settlement: `after-repair`,
              reached: () => {},
              failedSupersession: {
                kind: `graph-native-throw`,
                hostRejections: (reasons) =>
                  observe(`failed window host rejections`, [...reasons]),
                reached: (cut) => observe(`reach`, stateFor(history, cut)),
              },
              diagnostic: (event) =>
                observe(`finite retirement diagnostic`, event),
            },
          ),
        ),
      check: (history, observations, verdict) => {
        const hostVerdict = checkWindowHostRejections(observations, verdict)
        if (hostVerdict.kind === `violation`) return hostVerdict
        const missing = cuts.find(
          (cut) =>
            !observations.some(
              ({ checkpoint, value }) =>
                checkpoint === `reach` && value === stateFor(history, cut),
            ),
        )
        return missing
          ? {
              kind: `violation`,
              law: `constructed reach`,
              checkpoint: `native projection supersession`,
              difference: `Missing ${stateFor(history, missing)}`,
            }
          : verdict
      },
      calibrations: [
        ...constructions.flatMap(({ name }, index) =>
          cuts.map((cut) => ({
            name: `rejects missing ${cut} in ${name}`,
            history: { constructed: name },
            law: `constructed reach`,
            corrupt: (observations: ReadonlyArray<Observation>) =>
              observations.filter(
                ({ checkpoint, value }) =>
                  checkpoint !== `reach` ||
                  value !==
                    stateFor(
                      { indexed: index === 1, offset: 0, limit: 1 },
                      cut,
                    ),
              ),
          })),
        ),
        windowHostErrorCalibration(
          `unindexed runtime projection fails while A waits`,
        ),
      ],
      timeout: 120_000,
    })
  })

  // A cleanup started by a public runtime projection invalidates the old
  // window operation before its synchronous throw unwinds. The next run must
  // publish its own complete initial window. This additive property reuses the
  // native U03 driver and full-sort/public judgment; old failure precedence is
  // deliberately not predicted by this restart-publication law.
  describe(`a native projection cleans up before throwing`, () => {
    type History = { indexed: boolean; offset: 0 | 1; limit: 1 | 2 }
    const arbitrary = fc.record<History>(
      {
        indexed: fc.boolean(),
        offset: fc.constantFrom(0 as const, 1 as const),
        limit: fc.constantFrom(1 as const, 2 as const),
      },
      { noNullPrototype: true },
    )
    const cuts = [
      `older held`,
      `cleanup before throw`,
      `cleaned-up`,
      `restarted`,
    ] as const
    const stateFor = (history: History, cut: (typeof cuts)[number]) =>
      `${history.indexed ? `indexed` : `unindexed`} native cleanup: ${cut}`
    const constructions = [false, true].map((indexed) => ({
      name: `${indexed ? `indexed` : `unindexed`} cleanup before native projection throw`,
      enters: cuts.map((cut) =>
        stateFor({ indexed, offset: 0, limit: 1 }, cut),
      ),
      build: (drawn: History): History => ({ ...drawn, indexed }),
    }))
    oracleProperty({
      id: `ordered-loader.native-window-cleanup-restart`,
      law: {
        statement: `A window failure from a discarded sync run cannot hide the complete initial window published by a fresh run after cleanup.`,
        authority: `ARCHITECTURE.md: Cleanup, restart, and detached waiters; Atomic window publication (monotonic window-operation generations across cleanup and restart); normative laws9 and14.`,
        limits: `One native on-demand CollectionSubscription, one live-query Collection with only a direct subscriber, ascending finite numeric ranks, widths1/2, offsets0/1, indexed/unindexed, and public fn.select cleanup immediately before a synchronous throw. The next preload starts only after cleanup settles. This judges restart publication and chooses no cleanup-versus-callback error precedence for the discarded operation. No framework, provider server, joined source, or restart during active cleanup.`,
      },
      owns: [
        'src/query/live/collection-config-builder.ts',
        'src/query/live/collection-subscriber.ts',
        'src/query/live/ordered-source-loader.ts',
        'src/query/compiler/index.ts',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
        'src/collection/sync.ts',
      ],
      histories: {
        arbitrary,
        runs: 12,
        fixedSeeds: [20261130],
        states: constructions.flatMap(({ enters }) => enters),
        constructed: constructions,
        bases: 5,
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) =>
        observeComparison(history, observe, () =>
          checkRetirementReceiver(
            {
              indexed: history.indexed,
              offset: history.offset,
              limit: history.limit,
              synchronous: true,
              kind: `collection-window`,
              holdReplacement: false,
              replacementOutcome: `success`,
              unloadChange: `evict`,
              boundaryTie: `none`,
            },
            () => {},
            {
              settlement: `after-repair`,
              reached: () => {},
              failedSupersession: {
                kind: `graph-native-throw`,
                reached: (cut) => {
                  if (cut === `older held`)
                    observe(`reach`, stateFor(history, cut))
                },
                restartAfterCleanup: {
                  reached: (cut) => observe(`reach`, stateFor(history, cut)),
                  observe: (actual, model) => {
                    observe(`native cleanup restart model`, model)
                    observe(`native cleanup restart public`, actual)
                  },
                },
                hostRejections: (reasons) =>
                  observe(`failed window host rejections`, [...reasons]),
              },
              diagnostic: (event) =>
                observe(`finite retirement diagnostic`, event),
            },
          ),
        ),
      check: (history, observations, verdict) => {
        const hostVerdict = checkWindowHostRejections(observations, verdict)
        if (hostVerdict.kind === `violation`) return hostVerdict
        const actual = observations.find(
          ({ checkpoint }) => checkpoint === `native cleanup restart public`,
        )?.value as NativeRestartWindowObservation | undefined
        const model = observations.find(
          ({ checkpoint }) => checkpoint === `native cleanup restart model`,
        )?.value as NativeRestartWindowModel | undefined
        if (!actual || !model)
          return {
            kind: `violation`,
            law: `restart observation reach`,
            checkpoint: `fresh sync run after cleanup`,
            difference: `The receiver omitted its restart model or public snapshot.`,
          }
        const restartVerdict = judgeNativeRestartWindow(actual, model)
        if (restartVerdict.kind === `violation`) return restartVerdict
        const missing = cuts.find(
          (cut) =>
            !observations.some(
              ({ checkpoint, value }) =>
                checkpoint === `reach` && value === stateFor(history, cut),
            ),
        )
        return missing
          ? {
              kind: `violation`,
              law: `constructed reach`,
              checkpoint: `native cleanup restart`,
              difference: `Missing ${stateFor(history, missing)}`,
            }
          : verdict
      },
      calibrations: [
        ...constructions.flatMap(({ name }, index) =>
          cuts.map((cut) => ({
            name: `rejects missing ${cut} in ${name}`,
            history: { constructed: name },
            law: `constructed reach`,
            corrupt: (observations: ReadonlyArray<Observation>) =>
              observations.filter(
                ({ checkpoint, value }) =>
                  checkpoint !== `reach` ||
                  value !==
                    stateFor(
                      { indexed: index === 1, offset: 0, limit: 1 },
                      cut,
                    ),
              ),
          })),
        ),
        {
          name: `rejects empty rows after successful restart`,
          history: { constructed: constructions[0]!.name },
          law: `restart complete-window publication`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.map((entry) =>
              entry.checkpoint === `native cleanup restart public`
                ? {
                    ...entry,
                    value: {
                      ...(entry.value as NativeRestartWindowObservation),
                      rows: [],
                    },
                  }
                : entry,
            ),
        },
      ],
      timeout: 120_000,
    })
  })

  // This separate property preserves the old 10,000 request-authority
  // stream and every older retirement receiver construction. It reuses the
  // same real receiver, full-sort model, callback projection and comparison.
  // Indexed suffixes are the premise; unindexed growth retains its own owner.
  describe(`ordinary work after a late finite answer`, () => {
    type OrdinarySuccessorHistory = {
      direction: `asc` | `desc`
      offset: 0 | 1
      limit: 1 | 2
      synchronous: boolean
    }
    const arbitrary = fc.record({
      direction: fc.constantFrom(`asc` as const, `desc` as const),
      offset: fc.constantFrom(0 as const, 1 as const),
      limit: fc.constantFrom(1 as const, 2 as const),
      synchronous: fc.boolean(),
    })
    const axes = ([`asc`, `desc`] as const).flatMap((direction) =>
      ([0, 1] as const).flatMap((offset) =>
        ([1, 2] as const).map((limit) => ({ direction, offset, limit })),
      ),
    )
    const stateFor = (history: OrdinarySuccessorHistory) =>
      `${history.direction} offset ${history.offset} width ${history.limit}: old finite between two ordinary windows`
    const constructed = axes.map((axis) => ({
      name: stateFor({ ...axis, synchronous: false }),
      enters: [stateFor({ ...axis, synchronous: false })],
      build: (drawn: OrdinarySuccessorHistory): OrdinarySuccessorHistory =>
        JSON.parse(JSON.stringify({ ...drawn, ...axis })),
    }))
    const states = constructed.flatMap(({ enters }) => enters)
    // The framework runs each construction over five bases and requires
    // its declared state in every history. Generated draws are a separate
    // stream: the 24 draws need not hit every one of these eight states.
    oracleProperty({
      id: `ordered-loader.pending-ordinary-successor`,
      law: {
        statement: `A stale finite completion cannot start overlapping ordinary work or fulfill a newer window before its complete public result.`,
        authority: `ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication. Existing request-authority one-request-at-a-time law.`,
        limits: `One indexed numeric source, one real Collection, a finished bounded repair, one older applied finite tie and two later wider windows; widths 1/2, offsets 0/1, both directions and literal/Promise earlier adapter answers. The newer ordinary page is held by a Promise. No joined source, replay, provider server or framework host.`,
      },
      owns: [
        'src/query/live/ordered-source-loader.ts',
        'src/query/live/collection-config-builder.ts',
        'src/query/live/collection-subscriber.ts',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
      ],
      histories: {
        arbitrary,
        runs: 24,
        fixedSeeds: [20261130],
        states,
        constructed,
        bases: 5,
        fixed: [
          {
            name: `ascending old finite between two wider windows`,
            history: {
              direction: `asc`,
              offset: 0,
              limit: 1,
              synchronous: false,
            },
          },
          {
            name: `descending old finite between two wider windows`,
            history: {
              direction: `desc`,
              offset: 0,
              limit: 1,
              synchronous: true,
            },
          },
        ],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) => {
        const reached = { entered: false }
        await observeComparison(history, observe, () =>
          checkRetirementReceiver(
            {
              indexed: true,
              limit: history.limit,
              offset: history.offset,
              synchronous: history.synchronous,
              kind: `collection`,
              holdReplacement: false,
              replacementOutcome: `success`,
              unloadChange: `evict`,
              boundaryTie: `none`,
            },
            () => {},
            {
              settlement: `after-repair`,
              reached: () => {},
              ordinarySuccessor: {
                direction: history.direction,
                reached: () => {
                  reached.entered = true
                },
              },
            },
          ),
        )
        if (reached.entered) observe(`reach`, stateFor(history))
      },
      check: (history, observations, verdict) =>
        verdict.kind === `pass` &&
        !observations.some(
          ({ checkpoint, value }) =>
            checkpoint === `reach` && value === stateFor(history),
        )
          ? {
              kind: `violation`,
              law: `constructed reach`,
              checkpoint: `ordinary successor schedule`,
              difference: `The old finite answer did not finish between a held ordinary page and the second wider window.`,
            }
          : verdict,
      calibrations: constructed.map(({ name }) => ({
        name: `rejects missing ordinary successor in ${name}`,
        history: { constructed: name },
        law: `constructed reach`,
        corrupt: (observations) =>
          observations.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
      timeout: 120_000,
    })
  })

  // Partial moves inherit omitted bounds from the active requested window
  // (ARCHITECTURE.md: Atomic window publication). The authored initial offset
  // and the still-pending explicit move's offset differ in every history.
  // A later limit-only move therefore distinguishes active from settled bounds.
  // Its first wider width grows by two: an offset shrink cannot absorb that
  // growth within the acquired old prefix. The next width grows by one again.
  // The existing native receiver and full-sort/publication judgment remain the
  // model; this adjunct changes only the legal caller input and its timing.
  describe(`a partial move behind a held ordinary successor`, () => {
    type History = {
      direction: `asc` | `desc`
      offset: 0 | 1
      limit: 1 | 2
      synchronous: boolean
    }
    const arbitrary = fc.record<History>(
      {
        direction: fc.constantFrom(`asc` as const, `desc` as const),
        offset: fc.constantFrom(0 as const, 1 as const),
        limit: fc.constantFrom(1 as const, 2 as const),
        synchronous: fc.boolean(),
      },
      { noNullPrototype: true },
    )
    const axes = ([`asc`, `desc`] as const).flatMap((direction) =>
      ([0, 1] as const).flatMap((offset) =>
        ([1, 2] as const).map((limit) => ({ direction, offset, limit })),
      ),
    )
    const stateFor = (history: History) =>
      `${history.direction} initial offset ${history.offset} width ${history.limit}: limit-only move inherits a distinct active offset while the ordinary page waits`
    const constructions = axes.map((axis) => ({
      name: stateFor({ ...axis, synchronous: false }),
      enters: [stateFor({ ...axis, synchronous: false })],
      build: (drawn: History): History => ({ ...drawn, ...axis }),
    }))
    const states = constructions.flatMap(({ enters }) => enters)
    oracleProperty({
      id: `ordered-loader.pending-partial-window-successor`,
      law: {
        statement: `A limit-only move while an ordinary page is held inherits the active requested offset and fulfills only with its chosen complete public window.`,
        authority: `ARCHITECTURE.md: Atomic window publication; partial window options inherit omitted fields from the active requested window.`,
        limits: `One real indexed on-demand source and live-query Collection, ascending/descending finite numeric ranks, initial offsets 0/1 and widths 1/2, an older applied finite tie, completed bounded repair, a held ordinary page at initial width + 2, and one limit-only successor at initial width + 3. No joined source, replay, failure, cleanup, external provider or framework host.`,
      },
      owns: [
        'src/query/live/collection-config-builder.ts',
        'src/query/live/ordered-source-loader.ts',
        'src/query/live/collection-subscriber.ts',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
      ],
      histories: {
        arbitrary,
        runs: 24,
        fixedSeeds: [20261130],
        states,
        constructed: constructions,
        bases: 5,
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) => {
        const reached = { entered: false }
        await observeComparison(history, observe, () =>
          checkRetirementReceiver(
            {
              indexed: true,
              limit: history.limit,
              offset: history.offset,
              synchronous: history.synchronous,
              kind: `collection-window`,
              holdReplacement: false,
              replacementOutcome: `success`,
              unloadChange: `evict`,
              boundaryTie: `none`,
            },
            () => {},
            {
              settlement: `after-repair`,
              reached: () => {},
              ordinarySuccessor: {
                direction: history.direction,
                partialSecond: true,
                reached: () => {
                  reached.entered = true
                },
              },
              diagnostic: (event) =>
                observe(`partial ordinary successor diagnostic`, event),
            },
          ),
        )
        if (reached.entered) observe(`reach`, stateFor(history))
      },
      check: (history, observations, verdict) =>
        verdict.kind === `pass` &&
        !observations.some(
          ({ checkpoint, value }) =>
            checkpoint === `reach` && value === stateFor(history),
        )
          ? {
              kind: `violation`,
              law: `constructed reach`,
              checkpoint: `partial ordinary successor schedule`,
              difference: `The actual limit-only move did not follow a distinct active offset while its wider ordinary page remained held.`,
            }
          : verdict,
      calibrations: constructions.map(({ name }) => ({
        name: `rejects missing partial ordinary successor in ${name}`,
        history: { constructed: name },
        law: `constructed reach`,
        corrupt: (observations) =>
          observations.filter(({ checkpoint }) => checkpoint !== `reach`),
      })),
      timeout: 120_000,
    })
  })

  describe('explicit retry after a failed repair overlaps an applied ordinary page', () => {
    const schedules = [
      'failed-repair-retry-first',
      'failed-repair-ordinary-first',
      'successful-repair-retry-first',
      'successful-repair-ordinary-first',
      'late-ordinary-rejection',
      'retry-rejection',
    ] as const
    type History = {
      indexed: boolean
      direction: 'asc' | 'desc'
      offset: 0 | 1
      limit: 1 | 2
      synchronous: boolean
      prime: FiniteRetirementSettlement
      sourceChange: 'move' | 'delete'
      schedule: (typeof schedules)[number]
    }
    const arbitrary = fc.record<History>(
      {
        indexed: fc.boolean(),
        direction: fc.constantFrom('asc', 'desc'),
        offset: fc.constantFrom(0 as const, 1 as const),
        limit: fc.constantFrom(1 as const, 2 as const),
        synchronous: fc.boolean(),
        prime: fc.constantFrom('before-repair', 'after-repair'),
        sourceChange: fc.constantFrom('move', 'delete'),
        schedule: fc.constantFrom(...schedules),
      },
      { noNullPrototype: true },
    )
    const stateFor = (
      history: Pick<History, 'indexed' | 'prime' | 'sourceChange' | 'schedule'>,
    ) =>
      [
        history.indexed ? 'indexed' : 'unindexed',
        history.prime,
        history.sourceChange,
        history.schedule,
      ].join(': ')
    const axes = [false, true].flatMap((indexed) =>
      (['before-repair', 'after-repair'] as const).flatMap((prime) =>
        (['move', 'delete'] as const).flatMap((sourceChange) =>
          schedules.map((schedule) => ({
            indexed,
            prime,
            sourceChange,
            schedule,
          })),
        ),
      ),
    )
    const constructed = axes.map((axis) => ({
      name: stateFor(axis),
      enters: [stateFor(axis)],
      build: (drawn: History): History => ({ ...drawn, ...axis }),
    }))
    oracleProperty({
      id: 'ordered-loader.ready-ordinary-repair-retry',
      law: {
        statement:
          'A retry after initial-query readiness fulfills only with its own complete chosen window visible, including when an older applied ordinary acquisition settles after a failed authoritative repair.',
        authority:
          'ARCHITECTURE.md: Atomic window publication; Ordered requests, continuation, and recovery.',
        limits:
          'One real Node live-query Collection over a controlled on-demand source; indexed/unindexed numeric ascending/descending ranks; offsets 0/1 and initial widths 1/2; one original finite retirement, one applied ordinary page/prefix, one later sent-row move/deletion, and one retry. No joined source, truncate, cleanup overlap, framework host, Query DB or provider network claim.',
      },
      owns: [
        'src/query/live/collection-config-builder.ts',
        'src/query/live/ordered-source-loader.ts',
        'src/query/live/collection-subscriber.ts',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
      ],
      histories: {
        arbitrary,
        runs: 40,
        fixedSeeds: [20261130],
        states: constructed.flatMap(({ enters }) => enters),
        constructed,
        bases: 5,
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) => {
        // This history selects the explicit retry before the permitted backoff.
        // Fake only its two host timers, retaining native Promise settlement.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
          await observeComparison(history, observe, () =>
            checkRetirementReceiver(
              {
                indexed: history.indexed,
                limit: history.limit,
                offset: history.offset,
                synchronous: history.synchronous,
                kind: 'collection',
                holdReplacement: false,
                replacementOutcome: 'success',
                unloadChange: 'evict',
                boundaryTie: 'none',
              },
              () => {},
              {
                settlement: history.prime,
                reached: () => {},
                retryPublication: {
                  direction: history.direction,
                  sourceChange: history.sourceChange,
                  repairOutcome: history.schedule.startsWith(
                    'successful-repair',
                  )
                    ? 'success'
                    : 'failure',
                  ordinarySettlement: history.schedule.endsWith(
                    'ordinary-first',
                  )
                    ? 'before-retry'
                    : 'after-retry',
                  ordinaryOutcome:
                    history.schedule === 'late-ordinary-rejection'
                      ? 'failure'
                      : 'success',
                  retryOutcome:
                    history.schedule === 'retry-rejection'
                      ? 'failure'
                      : 'success',
                  reached: () => {
                    observe('reach', stateFor(history))
                  },
                },
                diagnostic: (event) =>
                  observe('ready ordinary retry diagnostic', event),
              },
            ),
          )
        } finally {
          vi.useRealTimers()
        }
      },
      check: (history, observations, verdict) =>
        verdict.kind === 'pass' &&
        !observations.some(
          ({ checkpoint, value }) =>
            checkpoint === 'reach' && value === stateFor(history),
        )
          ? {
              kind: 'violation',
              law: 'constructed reach',
              checkpoint: 'ready ordinary retry receiving premises',
              difference:
                'The generated native schedule did not establish ready → applied/held ordinary acquisition → sent-row mutation → authoritative answer → explicit retry.',
            }
          : verdict,
      calibrations: constructed.map(({ name }) => ({
        name: 'rejects missing ready ordinary retry reach in ' + name,
        history: { constructed: name },
        law: 'constructed reach',
        corrupt: (observations) =>
          observations.filter(({ checkpoint }) => checkpoint !== 'reach'),
      })),
      timeout: 120_000,
    })
  })

  // This additive receiving variant reuses the same Ready history and
  // construction template, production driver, independent full-provider sort,
  // callback/window/error judgments, seed and run budget. The original Ready
  // registration above remains byte-identical. Only B's invocation boundary
  // changes: its work starts inside a real unrelated Collection publication.
  describe('an explicit retry from an unrelated Collection publication', () => {
    const schedules = [
      'failed-repair-retry-first',
      'failed-repair-ordinary-first',
      'successful-repair-retry-first',
      'successful-repair-ordinary-first',
      'late-ordinary-rejection',
      'retry-rejection',
    ] as const
    type History = {
      indexed: boolean
      direction: 'asc' | 'desc'
      offset: 0 | 1
      limit: 1 | 2
      synchronous: boolean
      prime: FiniteRetirementSettlement
      sourceChange: 'move' | 'delete'
      schedule: (typeof schedules)[number]
    }
    const arbitrary = fc.record<History>(
      {
        indexed: fc.boolean(),
        direction: fc.constantFrom('asc', 'desc'),
        offset: fc.constantFrom(0 as const, 1 as const),
        limit: fc.constantFrom(1 as const, 2 as const),
        synchronous: fc.boolean(),
        prime: fc.constantFrom('before-repair', 'after-repair'),
        sourceChange: fc.constantFrom('move', 'delete'),
        schedule: fc.constantFrom(...schedules),
      },
      { noNullPrototype: true },
    )
    const stateFor = (
      history: Pick<History, 'indexed' | 'prime' | 'sourceChange' | 'schedule'>,
    ) =>
      [
        history.indexed ? 'indexed' : 'unindexed',
        history.prime,
        history.sourceChange,
        history.schedule,
      ].join(': ')
    const axes = [false, true].flatMap((indexed) =>
      (['before-repair', 'after-repair'] as const).flatMap((prime) =>
        (['move', 'delete'] as const).flatMap((sourceChange) =>
          schedules.map((schedule) => ({
            indexed,
            prime,
            sourceChange,
            schedule,
          })),
        ),
      ),
    )
    const constructed = axes.map((axis) => ({
      name: stateFor(axis),
      enters: [stateFor(axis)],
      build: (drawn: History): History => ({ ...drawn, ...axis }),
    }))
    oracleProperty({
      id: 'ordered-loader.ready-ordinary-repair-retry-publication',
      law: {
        statement:
          'A retry after initial-query readiness fulfills only with its own complete chosen window visible, including when an older applied ordinary acquisition settles after a failed authoritative repair.',
        authority:
          'ARCHITECTURE.md: Atomic window publication; Ordered requests, continuation, and recovery.',
        limits:
          'One real Node live-query Collection over a controlled on-demand source; indexed/unindexed numeric ascending/descending ranks; offsets 0/1 and initial widths 1/2; one original finite retirement, one applied ordinary page/prefix, one later sent-row move/deletion, and B invoked by an unrelated eager Collection native change callback inside its actual sync commit. No joined source, truncate, cleanup overlap, framework host, Query DB or provider network claim.',
      },
      owns: [
        'src/query/live/collection-config-builder.ts',
        'src/query/live/ordered-source-loader.ts',
        'src/query/live/collection-subscriber.ts',
        'src/collection/subscription.ts',
        'src/collection/ordered-snapshots.ts',
      ],
      histories: {
        arbitrary,
        runs: 40,
        fixedSeeds: [20261130],
        states: constructed.flatMap(({ enters }) => enters),
        constructed,
        bases: 5,
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) => {
        // This history selects the explicit retry before the permitted backoff.
        // Fake only its two host timers, retaining native Promise settlement.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
          await observeComparison(history, observe, () =>
            checkRetirementReceiver(
              {
                indexed: history.indexed,
                limit: history.limit,
                offset: history.offset,
                synchronous: history.synchronous,
                kind: 'collection',
                holdReplacement: false,
                replacementOutcome: 'success',
                unloadChange: 'evict',
                boundaryTie: 'none',
              },
              () => {},
              {
                settlement: history.prime,
                reached: () => {},
                retryPublication: {
                  invocation: 'unrelated-publication',
                  direction: history.direction,
                  sourceChange: history.sourceChange,
                  repairOutcome: history.schedule.startsWith(
                    'successful-repair',
                  )
                    ? 'success'
                    : 'failure',
                  ordinarySettlement: history.schedule.endsWith(
                    'ordinary-first',
                  )
                    ? 'before-retry'
                    : 'after-retry',
                  ordinaryOutcome:
                    history.schedule === 'late-ordinary-rejection'
                      ? 'failure'
                      : 'success',
                  retryOutcome:
                    history.schedule === 'retry-rejection'
                      ? 'failure'
                      : 'success',
                  reached: () => {
                    observe('reach', stateFor(history))
                  },
                },
                diagnostic: (event) =>
                  observe('ready ordinary retry diagnostic', event),
              },
            ),
          )
        } finally {
          vi.useRealTimers()
        }
      },
      check: (history, observations, verdict) =>
        verdict.kind === 'pass' &&
        !observations.some(
          ({ checkpoint, value }) =>
            checkpoint === 'reach' && value === stateFor(history),
        )
          ? {
              kind: 'violation',
              law: 'constructed reach',
              checkpoint: 'ready ordinary retry receiving premises',
              difference:
                'The generated native schedule did not establish ready → applied/held ordinary acquisition → sent-row mutation → authoritative answer → explicit retry.',
            }
          : verdict,
      calibrations: constructed.map(({ name }) => ({
        name: 'rejects missing ready ordinary retry reach in ' + name,
        history: { constructed: name },
        law: 'constructed reach',
        corrupt: (observations) =>
          observations.filter(({ checkpoint }) => checkpoint !== 'reach'),
      })),
      timeout: 120_000,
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
        history: {
          enumerated: `rejects retained successful acquisition observations after a covering repair`,
        },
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
    // The shared authority driver also reports states that other properties
    // declare; this property's reach is only its two resumed-repair states.
    for (const state of reached)
      if (state.startsWith(`resumed repair with `)) observe(`reach`, state)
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
    const prefixRetirementState = `successful unindexed repair grew covering prefixes`
    // This predicate comes from the construction's semantic inputs, so a
    // reconstructed or cloned generated history keeps its reach obligation.
    const requiresPrefixRetirement = (history: AuthorityCase) =>
      !history.indexed &&
      history.settledFirst &&
      !history.releaseFault &&
      !history.syncRepair &&
      !history.requiresFullSource &&
      history.joined &&
      history.needsMore &&
      !history.retryTimer &&
      !history.releaseTruncates &&
      !history.releaseReenters &&
      !history.releaseDisposes &&
      !history.releaseInvalidates &&
      !history.releaseInvalidatesLate &&
      history.history.length === 1 &&
      history.history[0]?.type === `invalidate` &&
      history.history[0].react
    const constructPrefixRetirement = (
      history: AuthorityCase,
    ): AuthorityCase => ({
      ...history,
      indexed: false,
      settledFirst: true,
      releaseFault: false,
      syncRepair: false,
      requiresFullSource: false,
      joined: true,
      needsMore: true,
      retryTimer: false,
      releaseTruncates: false,
      releaseReenters: false,
      releaseDisposes: false,
      releaseInvalidates: false,
      history: [{ type: `invalidate`, react: true }],
    })
    const prefixRetirementConstructions = [
      {
        name: prefixRetirementState,
        enters: [prefixRetirementState],
        build: constructPrefixRetirement,
      },
      {
        name: `reconstructed ${prefixRetirementState}`,
        enters: [prefixRetirementState],
        build: (history: AuthorityCase): AuthorityCase =>
          JSON.parse(JSON.stringify(constructPrefixRetirement(history))),
      },
    ]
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
        states: [prefixRetirementState],
        // Vary installed extent, offset and width. Unmet joined demand makes
        // the unindexed loader grow until the provider adds no new row.
        constructed: prefixRetirementConstructions,
        measured: [`superseded failure followed by repair settlement`],
        // Seed -698622707 reaches a truncate replay that a hung finite
        // acquisition holds open after a repair chain succeeds (ARCHITECTURE.md,
        // Replay participants). Its progress law owes nothing while that replay
        // is held, and the same seed must pass.
        fixedSeeds: [20261016, -698622707],
      },
      model: (history, observations) =>
        recordedComparison(history, observations),
      driver: async (history, observe) => {
        const coveringReadState = `superseded failure followed by repair settlement`
        const entered = new Set<State>()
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
            if (state === `settled-prefix-dominance`)
              observe(`reach`, prefixRetirementState)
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
      },
      check: (history, observations, verdict) => {
        if (
          verdict.kind === `pass` &&
          requiresPrefixRetirement(history) &&
          !observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` && value === prefixRetirementState,
          )
        )
          return {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `after growing repair settles`,
            difference: `The generated unindexed repair did not settle covering prefixes.`,
          }
        return verdict
      },
      calibrations: prefixRetirementConstructions.map(({ name }) => ({
        name: `rejects missing covering-prefix reach in ${name}`,
        history: { constructed: name },
        law: `constructed reach`,
        corrupt: (observations) =>
          observations.filter(
            ({ checkpoint, value }) =>
              checkpoint !== `reach` || value !== prefixRetirementState,
          ),
      })),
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
  const unprovenReportFrom = ([testCase, prefix, rest]: [
    AuthorityCase,
    (typeof reportPrefixes)[number],
    Array<AuthorityCommand>,
  ]): AuthorityCase => ({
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
  })
  const unprovenReportCase: fc.Arbitrary<AuthorityCase> = fc
    .tuple(
      authorityCaseArbitrary,
      fc.constantFrom(...reportPrefixes),
      fc.array(authorityCommand, { maxLength: 8 }),
    )
    .map(unprovenReportFrom, (value) => {
      const candidate = value as AuthorityCase | undefined
      if (candidate && Array.isArray(candidate.history)) {
        for (const prefix of reportPrefixes) {
          const rest = candidate.history.slice(prefix.history.length)
          if (rest.length > 8) continue
          const base = { ...candidate, history: [prefix.history[0]!] }
          const axes: Parameters<typeof unprovenReportFrom>[0] = [
            base,
            prefix,
            rest,
          ]
          if (isDeepStrictEqual(unprovenReportFrom(axes), candidate))
            return axes
        }
      }
      throw new Error(`Not a loaded-subset report history.`)
    })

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
        fixed: [
          {
            name: `revalidates an inexpressible moved end after a loaded-subset report`,
            history: {
              ...ordinaryScenario,
              indexed: false,
              limit: 1,
              settledFirst: true,
              releaseFault: false,
              syncRepair: false,
              snapshotRows: 3,
              needsMore: false,
              releaseInvalidates: false,
              history: [
                { type: `settle`, pick: 0, ok: true },
                { type: `settle`, pick: 0, ok: true },
                { type: `headInsert`, unexpressible: true },
                { type: `report`, react: true },
              ],
            },
          },
        ],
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

/**
 * A later page can end inside a leading tie even after bounded repair read its
 * own boundary tie. Atomic window publication owes every required peer before
 * either successor window fulfills. These histories keep the existing finite
 * truth/full-sort model and native receiver. They vary the data and external
 * answer schedule, not the loader's flags or chosen request shape.
 *
 * The target route holds an earlier finite result after its rows apply, lets a
 * newer repair apply, then calls two wider public windows. The first actual
 * acquisition after A is held regardless of refetch/cursor metadata. A tie at
 * that later page's end has an unsent peer. A third widening exercises the
 * third peer in three-row ties. Covered-prefix/full-source neighbors use the
 * same public judgment and need no continuation at all.
 *
 * Scope is one indexed numeric source and Collection, two successor calls and
 * one optional later call. No joined source, provider network, framework host,
 * failure, replay or cleanup overlap is claimed. Fixed/random campaigns share
 * the grammar and check. Every constructed base must enter its actual cuts.
 */
type SuccessorPublication = {
  actual: {
    rows: Array<{ id: number; rank: number }>
    window: { offset: number; limit: number } | undefined
    status: string
  }
  expected: {
    rows: Array<{ id: number; rank: number }>
    window: { offset: number; limit: number }
    status: string
  }
}

const successorPageTieArbitrary = fc.record({
  mode: fc.constant(`page-tie` as const),
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  offset: fc.constantFrom(0 as const, 1 as const),
  limit: fc.constantFrom(1 as const, 2 as const),
  translation: fc.integer({ min: -1000, max: 1000 }),
  step: fc.integer({ min: 1, max: 10 }),
  multiplicity: fc.constantFrom(2 as const, 3 as const),
  keyPosition: fc.constantFrom(`before` as const, `after` as const),
  answerOrder: fc.constantFrom(`before-B` as const, `after-B` as const),
})
const successorCoverageArbitrary: fc.Arbitrary<SuccessorCoverageHistory> =
  fc.oneof(
    successorPageTieArbitrary,
    ...([`covered-prefix`, `full-source`] as const).map((mode) =>
      fc.record({
        mode: fc.constant(mode),
        direction: fc.constant(`asc` as const),
        offset: fc.constant(0 as const),
        limit: fc.constant(1 as const),
        translation: fc.integer({ min: -1000, max: 1000 }),
        step: fc.integer({ min: 1, max: 10 }),
        multiplicity: fc.constant(2 as const),
        keyPosition: fc.constant(`before` as const),
        answerOrder: fc.constant(`after-B` as const),
      }),
    ),
  )
const successorCoverageCuts = [
  `finite applied with result held`,
  `repair applied before A`,
  `A source gate held`,
  `old finite fulfilled before B`,
  `later page end omits a tie peer`,
  `public windows compared at source fixed point`,
] as const
const successorCoverageRoute = (history: SuccessorCoverageHistory) =>
  `${history.mode} ${history.direction} offset${history.offset} width${history.limit} tie${history.multiplicity} key-${history.keyPosition} ${history.answerOrder}`
const successorCoverageState = (
  history: SuccessorCoverageHistory,
  cut: string,
) => `${successorCoverageRoute(history)}: ${cut}`

// Only receiving mechanics differ for the controls. The reference computation
// and public observation are the same finite sort/window and fulfillment law.
async function receiveCoveredSuccessor(
  history: SuccessorCoverageHistory,
  observe: (checkpoint: string, value: unknown) => void,
  entered: (cut: string) => void,
) {
  type Row = { id: number; rank: number }
  const truth: Array<Row> = Array.from({ length: 12 }, (_, index) => ({
    id: index + 1,
    rank: history.translation + history.step * (index + 1),
  }))
  const installed = new Set<number>()
  const starts: Array<{
    ordered: boolean
    cursor: boolean
    limit: number | undefined
  }> = []
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        operations.markReady()
        return {
          loadSubset: (options) => {
            starts.push({
              ordered: options.orderBy !== undefined,
              cursor: options.cursor !== undefined,
              limit: options.limit,
            })
            let rows = truth.filter(
              (row) =>
                (!options.where ||
                  evaluateReferenceExpression(options.where, row) === true) &&
                (!options.cursor ||
                  evaluateReferenceExpression(options.cursor.whereFrom, row) ===
                    true),
            )
            if (options.orderBy)
              rows.sort(
                (a, b) =>
                  (history.direction === `asc` ? 1 : -1) * (a.rank - b.rank) ||
                  a.id - b.id,
              )
            const offset = options.cursor ? 0 : (options.offset ?? 0)
            if (options.orderBy)
              rows = rows.slice(
                offset,
                options.limit === undefined
                  ? undefined
                  : offset + options.limit,
              )
            operations.begin()
            for (const row of rows)
              if (!installed.has(row.id)) {
                installed.add(row.id)
                operations.write({ type: `insert`, value: { ...row } })
              }
            return operations.commit()
          },
        }
      },
    },
  })
  const live = createLiveQueryCollection((q) => {
    const from = q.from({ row: source })
    const filtered =
      history.mode === `full-source` ? from.fn.where(() => true) : from
    return filtered
      .orderBy(({ row }) => row.rank, history.direction)
      .offset(history.offset)
      .limit(history.limit + 3)
      .select(({ row }) => ({ id: row.id, rank: row.rank }))
  })
  await withHistoryCleanup(
    async () => {
      await live.preload()
      const before = starts.length
      const covers =
        history.mode === `full-source`
          ? starts.some((start) => !start.ordered && start.limit === undefined)
          : starts.some(
              (start) =>
                start.ordered &&
                !start.cursor &&
                (start.limit ?? 0) >= history.offset + history.limit + 3,
            )
      if (covers) entered(`covering source result applied`)
      for (const limit of [
        history.limit,
        history.limit + 1,
        history.limit + 2,
      ]) {
        const result = live.utils.setWindow({ offset: history.offset, limit })
        if (result !== true) await result
        const publication: SuccessorPublication = structuredClone({
          actual: {
            rows: live.toArray.map(({ id, rank }) => ({ id, rank })),
            window: live.utils.getWindow(),
            status: live.status,
          },
          expected: {
            rows: successorReferenceWindow(
              truth,
              history.direction,
              history.offset,
              limit,
            ),
            window: { offset: history.offset, limit },
            status: `ready`,
          },
        })
        observe(`successor public fulfillment`, publication)
        if (!isDeepStrictEqual(publication.actual, publication.expected))
          rejectAt(
            `covered successor fulfillment`,
            new Error(`covered successor exposed a different public window`),
            `complete successor-window publication`,
          )
      }
      // This is a receiving premise for an already-covered control, not a law
      // requiring a particular continuation strategy in the target histories.
      if (starts.length === before)
        entered(`covered successor calls compared without new acquisition`)
      observe(
        `successor covering receiver facts`,
        structuredClone({ before, starts, installed: [...installed] }),
      )
    },
    () => [() => live.cleanup(), () => source.cleanup()],
  )
}

const successorCoverageAxes = ([`asc`, `desc`] as const).flatMap((direction) =>
  ([0, 1] as const).flatMap((offset) =>
    ([1, 2] as const).flatMap((limit) =>
      ([2, 3] as const).flatMap((multiplicity) =>
        ([`before`, `after`] as const).flatMap((keyPosition) =>
          ([`before-B`, `after-B`] as const).map((answerOrder) => ({
            direction,
            offset,
            limit,
            multiplicity,
            keyPosition,
            answerOrder,
          })),
        ),
      ),
    ),
  ),
)
const successorCoverageConstructions = [
  ...successorCoverageAxes.map((axis) => {
    const route: SuccessorCoverageHistory = {
      ...axis,
      mode: `page-tie`,
      translation: 0,
      step: 1,
    }
    return {
      name: successorCoverageRoute(route),
      enters: successorCoverageCuts.map((cut) =>
        successorCoverageState(route, cut),
      ),
      build: (base: SuccessorCoverageHistory): SuccessorCoverageHistory => ({
        ...base,
        ...axis,
        mode: `page-tie`,
      }),
    }
  }),
  ...([`covered-prefix`, `full-source`] as const).map((mode) => {
    const route: SuccessorCoverageHistory = {
      mode,
      direction: `asc`,
      offset: 0,
      limit: 1,
      multiplicity: 2,
      keyPosition: `before`,
      answerOrder: `after-B`,
      translation: 0,
      step: 1,
    }
    return {
      name: successorCoverageRoute(route),
      enters: [
        `covering source result applied`,
        `covered successor calls compared without new acquisition`,
      ].map((cut) => successorCoverageState(route, cut)),
      build: (base: SuccessorCoverageHistory): SuccessorCoverageHistory => ({
        ...base,
        ...route,
        translation: base.translation,
        step: base.step,
      }),
    }
  }),
]

oracleProperty({
  id: `ordered-loader.successor-page-ties`,
  law: {
    statement: `Successor windows fulfill only with their complete independently ordered provider-truth window, including a later page's leading tie.`,
    authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
    limits: `One indexed finite numeric source, a real Collection, one older applied finite result, a completed repair and two or three wider public calls. Widths1/2, offsets0/1, both directions, translated/scaled ranks, tie sizes2/3 and both key positions. No joined source, remote provider or framework. Correct covering-prefix and full-source controls use the same judgment.`,
  },
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/query/live/collection-config-builder.ts',
    'src/query/live/collection-subscriber.ts',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
  ],
  histories: {
    arbitrary: successorCoverageArbitrary,
    runs: 24,
    fixedSeeds: [20261203],
    bases: 5,
    states: successorCoverageConstructions.flatMap(
      (construction) => construction.enters,
    ),
    constructed: successorCoverageConstructions,
    fixed: [
      {
        name: `a later page ends inside its unseen tie while successor B waits`,
        history: {
          mode: `page-tie`,
          direction: `asc`,
          offset: 0,
          limit: 1,
          translation: 0,
          step: 1,
          multiplicity: 2,
          keyPosition: `before`,
          answerOrder: `after-B`,
        },
      },
    ],
  },
  model: (history, observations) => recordedComparison(history, observations),
  driver: async (history, observe) => {
    const cuts = new Set<string>()
    const snapshot = (checkpoint: string, value: unknown) =>
      observe(checkpoint, structuredClone(value))
    await observeComparison(history, observe, async () => {
      if (history.mode !== `page-tie`) {
        await receiveCoveredSuccessor(history, snapshot, (cut) => cuts.add(cut))
        return
      }
      await checkRetirementReceiver(
        {
          indexed: true,
          offset: history.offset,
          limit: history.limit,
          synchronous: false,
          kind: `collection`,
          holdReplacement: false,
          replacementOutcome: `success`,
          unloadChange: `evict`,
          boundaryTie: `none`,
        },
        () => {},
        {
          settlement: `after-repair`,
          reached: () => {},
          ordinarySuccessor: {
            direction: history.direction,
            reached: () => {},
            coverage: {
              history,
              observe: snapshot,
              requests: [],
              reached: (cut) => cuts.add(cut),
            },
          },
        },
      )
    })
    for (const cut of cuts)
      observe(`reach`, successorCoverageState(history, cut))
  },
  check: (history, observations, verdict) => {
    if (verdict.kind === `violation`) return verdict
    const publications = observations.filter(
      (entry) => entry.checkpoint === `successor public fulfillment`,
    )
    for (const entry of publications) {
      const publication = entry.value as SuccessorPublication
      if (!isDeepStrictEqual(publication.actual, publication.expected))
        return {
          kind: `violation`,
          law: `complete successor-window publication`,
          checkpoint: `successor public fulfillment`,
          difference: `The fulfilled window differs from the independent provider-truth window.`,
        }
    }
    const required =
      history.mode === `page-tie`
        ? successorCoverageCuts
        : [
            `covering source result applied`,
            `covered successor calls compared without new acquisition`,
          ]
    const missing = required.find(
      (cut) =>
        !observations.some(
          (entry) =>
            entry.checkpoint === `reach` &&
            entry.value === successorCoverageState(history, cut),
        ),
    )
    return missing
      ? {
          kind: `violation`,
          law: `constructed reach`,
          checkpoint: `actual successor receiving cuts`,
          difference: `Missing ${successorCoverageState(history, missing)}`,
        }
      : verdict
  },
  calibrations: [
    ...successorCoverageConstructions.flatMap(({ name, enters }) =>
      enters.map((state) => ({
        name: `rejects missing ${state}`,
        history: { constructed: name },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            (entry) => entry.checkpoint !== `reach` || entry.value !== state,
          ),
      })),
    ),
    {
      name: `rejects a fulfilled window missing a provider-truth row`,
      history: { constructed: successorCoverageConstructions[0]!.name },
      law: `complete successor-window publication`,
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.map((entry) =>
          entry.checkpoint === `successor public fulfillment`
            ? {
                ...entry,
                value: {
                  ...(entry.value as SuccessorPublication),
                  actual: {
                    ...(entry.value as SuccessorPublication).actual,
                    rows: [],
                  },
                },
              }
            : entry,
        ),
    },
  ],
  timeout: 120_000,
})

// The next two grammars add constructed reach to the existing component
// judgments. They preserve the broad request-authority and report campaigns.
// Their histories are input parameters, not closures or stored answers.
type PrefixScopeHistory = {
  indexed: boolean
  offset: 0 | 1
  limit: 1 | 2
  neighbor: `none` | `larger-prefix` | `equal-prefix`
  suffix: Array<AuthorityCommand>
}
// An equal-limit pair takes no suffix: a random suffix can dispose or fail the
// chain before the dominance law judges it, so its reach would not be quiet.
// It is unindexed only: the refill that makes the pair is the unindexed
// growth step, and no indexed history in this grammar reaches it.
const prefixScopeArbitrary = fc.oneof(
  fc.record<PrefixScopeHistory>(
    {
      indexed: fc.boolean(),
      offset: fc.constantFrom(0 as const, 1 as const),
      limit: fc.constantFrom(1 as const, 2 as const),
      neighbor: fc.constantFrom(`none` as const, `larger-prefix` as const),
      suffix: fc.array(authorityCommand, { maxLength: 8 }),
    },
    { noNullPrototype: true },
  ),
  fc.record<PrefixScopeHistory>(
    {
      indexed: fc.constant(false),
      offset: fc.constantFrom(0 as const, 1 as const),
      limit: fc.constantFrom(1 as const, 2 as const),
      neighbor: fc.constant(`equal-prefix` as const),
      suffix: fc.array(authorityCommand, { maxLength: 0 }),
    },
    { noNullPrototype: true },
  ),
)
const componentScopeAxes = [false, true].flatMap((indexed) =>
  ([0, 1] as const).flatMap((offset) =>
    ([1, 2] as const).map((limit) => ({ indexed, offset, limit })),
  ),
)
const prefixScopeState = (
  h: Pick<PrefixScopeHistory, `indexed` | `offset` | `limit`>,
) =>
  `${h.indexed ? `indexed` : `unindexed`} offset${h.offset} width${h.limit}: first ordinary prefix scope compared before covering work`
const prefixScopeConstructions = componentScopeAxes.map((axis) => ({
  name: prefixScopeState(axis),
  enters: [prefixScopeState(axis)],
  build: (drawn: PrefixScopeHistory): PrefixScopeHistory => ({
    ...drawn,
    ...axis,
    neighbor: `none`,
  }),
}))
// A second settled prefix of the same limit in the chain that the first one
// started. ARCHITECTURE.md retires "those with a smaller or equal limit" after
// the replacement applies, so the dominance law judges this pair.
const equalLimitPrefixState = (
  h: Pick<PrefixScopeHistory, `indexed` | `offset` | `limit`>,
) =>
  `${h.indexed ? `indexed` : `unindexed`} offset${h.offset} width${h.limit}: two settled prefixes of equal limit in one chain`
const equalLimitPrefixConstructions = componentScopeAxes
  .filter(({ indexed }) => !indexed)
  .map((axis) => ({
    name: equalLimitPrefixState(axis),
    enters: [equalLimitPrefixState(axis)],
    build: (drawn: PrefixScopeHistory): PrefixScopeHistory => ({
      ...drawn,
      ...axis,
      neighbor: `equal-prefix`,
      suffix: [],
    }),
  }))

// These request records enact the already accepted coverage relation. They
// retain issue order and applied/fulfilled facts, not a production classifier.
function componentPrefixScopeVerdict(
  observations: ReadonlyArray<Observation>,
): Verdict {
  for (const observation of observations) {
    if (observation.checkpoint !== `component prefix scope`) continue
    const fact = observation.value as ComponentCoverageFact
    for (const { member, eligible, released } of fact.held) {
      if (
        released &&
        !(eligible && prefixHasLaterAppliedCoverage(member, fact.candidates))
      ) {
        return {
          kind: `violation`,
          law: `ordinary prefix replacement scope`,
          checkpoint: `after ordinary prefix applies`,
          difference: `ordinary prefix replacement released uncovered acquisition ${member.index}`,
        }
      }
    }
  }
  return { kind: `pass` }
}

async function drivePrefixScope(
  h: PrefixScopeHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  await observeComparison(h, observe, async () => {
    const history: AuthorityCoverageCase = {
      ...ordinaryScenario,
      indexed: h.indexed,
      offset: h.offset,
      limit: h.limit,
      settledFirst: true,
      snapshotRows: 5,
      needsMore: false,
      joined: false,
      requiresFullSource: false,
      releaseFault: false,
      releaseFaultTarget: `none`,
      releaseTruncates: false,
      releaseDisposes: false,
      releaseReenters: false,
      syncRepair: false,
      history: [
        { type: `settleNewest` },
        ...(h.neighbor === `larger-prefix`
          ? [
              { type: `move` as const, delta: 1 as const },
              { type: `settleNewest` as const },
              { type: `settleNewest` as const },
            ]
          : h.neighbor === `equal-prefix`
            ? [
                { type: `invalidate` as const, react: true },
                { type: `settle` as const, pick: 0, ok: true },
                { type: `optimisticDeparture` as const },
              ]
            : []),
        ...h.suffix,
      ],
    }
    await checkAuthorityCase(
      history,
      (cut) => {
        if (cut === `ordinary-prefix-scope-compared`)
          observe(`reach`, prefixScopeState(h))
        if (cut === `settled-prefix-dominance` && h.neighbor === `equal-prefix`)
          observe(`reach`, equalLimitPrefixState(h))
      },
      undefined,
      undefined,
      (fact) => observe(`component prefix scope`, structuredClone(fact)),
    )
  })
}

oracleProperty({
  id: `ordered-loader.prefix-release-scope`,
  law: {
    statement: `An ordinary prefix cannot release itself or another uncovered acquisition when it applies.`,
    authority: `ARCHITECTURE.md: Ordered requests, continuation, and recovery; existing ordinary prefix replacement scope judgment.`,
    limits: `One controlled subscription, quiet first applied prefix, indexed/unindexed, offsets0/1 and widths1/2, then generated legal authority suffixes. Source rows are the existing ascending component abstraction. Native release handoff has its own receiving property. Retirement of an equal-limit prefix is not judged here: this property's verdict only forbids releasing an uncovered acquisition, and the dominance law (ordered-loader.request-authority-fixed and ordered-loader.unproven-report) requires equal-limit retirement (ARCHITECTURE.md, maintainer decision 2026-12-09). The equal-limit pair is built only for unindexed windows with no suffix: no indexed history in this grammar reaches a same-epoch refill step (open: an indexed equal-limit witness is not yet found).`,
  },
  owns: ['src/query/live/ordered-source-loader.ts'],
  histories: {
    arbitrary: prefixScopeArbitrary,
    runs: 24,
    fixedSeeds: [20261203],
    states: [
      ...prefixScopeConstructions,
      ...equalLimitPrefixConstructions,
    ].flatMap(({ enters }) => enters),
    constructed: [
      ...prefixScopeConstructions,
      ...equalLimitPrefixConstructions,
    ],
    bases: 5,
    fixed: [
      {
        name: `first prefix cannot cover itself`,
        history: {
          indexed: false,
          offset: 0,
          limit: 1,
          neighbor: `none`,
          suffix: [],
        },
      },
      {
        name: `later larger ordinary prefix remains a legal replacement`,
        history: {
          indexed: false,
          offset: 0,
          limit: 1,
          neighbor: `larger-prefix`,
          suffix: [],
        },
      },
    ],
  },
  model: (history, observations) => recordedComparison(history, observations),
  driver: drivePrefixScope,
  check: (history, observations, verdict) => {
    if (verdict.kind === `violation`) return verdict
    const scope = componentPrefixScopeVerdict(observations)
    if (scope.kind === `violation`) return scope
    const required = [
      prefixScopeState(history),
      ...(history.neighbor === `equal-prefix`
        ? [equalLimitPrefixState(history)]
        : []),
    ]
    const missing = required.find(
      (state) =>
        !observations.some(
          ({ checkpoint, value }) => checkpoint === `reach` && value === state,
        ),
    )
    return missing === undefined
      ? verdict
      : {
          kind: `violation`,
          law: `constructed reach`,
          checkpoint: `first ordinary prefix scope`,
          difference: `Missing actual first ordinary prefix scope comparison for ${missing}`,
        }
  },
  calibrations: [
    ...[...prefixScopeConstructions, ...equalLimitPrefixConstructions].map(
      ({ name }) => ({
        name: `rejects missing actual prefix scope in ${name}`,
        history: { constructed: name },
        law: `constructed reach`,
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(({ checkpoint }) => checkpoint !== `reach`),
      }),
    ),
    ...([`self`, `pending`, `cursor-only`] as const).map((kind) => ({
      name: `rejects ${kind} alleged prefix coverage`,
      history: { constructed: prefixScopeConstructions[0]!.name },
      law: `ordinary prefix replacement scope`,
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.map((entry) => {
          if (entry.checkpoint !== `component prefix scope`) return entry
          const fact = structuredClone(entry.value as ComponentCoverageFact)
          const first = fact.held[0]
          if (!first) return entry
          first.released = true
          const cover = {
            ...first.member,
            index:
              kind === `self` ? first.member.index : first.member.index + 1,
            applied: true,
            fulfilled: kind !== `pending`,
            prefixLimit:
              kind === `cursor-only` ? undefined : first.member.prefixLimit,
          }
          fact.candidates = [cover]
          return { ...entry, value: fact }
        }),
    })),
  ],
  timeout: 120_000,
})

// A report's proof is decided at that report, before the driver's later direct
// invalidation can repair an omitted reaction. Five source rows supply a real
// next row for every offset/width here; no three-row proof label is inherited.
type CurrentEndReportHistory = {
  indexed: boolean
  offset: 0 | 1
  limit: 1 | 2
  mode: `current` | `moved` | `broader-prefix` | `full-source`
  suffix: Array<AuthorityCommand>
}
const currentEndReportArbitrary = fc.record<CurrentEndReportHistory>(
  {
    indexed: fc.boolean(),
    offset: fc.constantFrom(0 as const, 1 as const),
    limit: fc.constantFrom(1 as const, 2 as const),
    mode: fc.constantFrom(
      `current` as const,
      `moved` as const,
      `broader-prefix` as const,
      `full-source` as const,
    ),
    suffix: fc.array(authorityCommand, { maxLength: 8 }),
  },
  { noNullPrototype: true },
)
const currentEndReportState = (h: CurrentEndReportHistory) =>
  h.mode === `broader-prefix` || h.mode === `full-source`
    ? `actual ${h.mode} report proof compared`
    : `${h.indexed ? `indexed` : `unindexed`} offset${h.offset} width${h.limit}: actual ${h.mode} first-page end at report`
const currentEndReportConstructions = componentScopeAxes.flatMap((axis) =>
  ([`current`, `moved`] as const).map((mode) => {
    const name = currentEndReportState({ ...axis, mode, suffix: [] })
    return {
      name,
      enters: [name],
      build: (drawn: CurrentEndReportHistory): CurrentEndReportHistory => ({
        ...drawn,
        ...axis,
        mode,
      }),
    }
  }),
)
const currentEndReportNeighbors = (
  [`broader-prefix`, `full-source`] as const
).map((mode) => {
  const name = currentEndReportState({
    indexed: true,
    offset: 0,
    limit: 2,
    mode,
    suffix: [],
  })
  return {
    name,
    enters: [name],
    build: (drawn: CurrentEndReportHistory): CurrentEndReportHistory => ({
      ...drawn,
      indexed: true,
      offset: 0,
      limit: 2,
      mode,
    }),
  }
})
const expectedComponentReportCut = (mode: CurrentEndReportHistory[`mode`]) =>
  mode === `current`
    ? `quiet-current-end-report`
    : mode === `moved`
      ? `quiet-moved-end-report`
      : mode === `broader-prefix`
        ? `quiet-broader-prefix-report`
        : `quiet-full-source-report`

async function driveCurrentEndReport(
  h: CurrentEndReportHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  await observeComparison(h, observe, async () => {
    const prefix: Array<AuthorityCommand> = [
      { type: `settleNewest` },
      ...(h.mode === `moved` ? [{ type: `headInsert` as const }] : []),
      ...(h.mode === `broader-prefix`
        ? [{ type: `move` as const, delta: -1 as const }]
        : []),
      { type: `report`, react: true },
    ]
    let admittedReports = 0
    const target: AuthorityCoverageCase = {
      ...ordinaryScenario,
      indexed: h.indexed,
      offset: h.mode === `broader-prefix` ? 0 : h.offset,
      limit: h.mode === `broader-prefix` ? 2 : h.limit,
      settledFirst: true,
      snapshotRows: 5,
      needsMore: false,
      joined: false,
      requiresFullSource: h.mode === `full-source`,
      releaseFault: false,
      releaseFaultTarget: `none`,
      releaseTruncates: false,
      releaseDisposes: false,
      releaseReenters: false,
      syncRepair: false,
      history: [...prefix, ...h.suffix],
    }
    await checkAuthorityCase(target, (cut) => {
      if (cut === `report-admitted`) admittedReports++
      if (admittedReports !== 1) return
      if (
        cut === `quiet-current-end-report` ||
        cut === `quiet-moved-end-report` ||
        cut === `quiet-broader-prefix-report` ||
        cut === `quiet-full-source-report`
      ) {
        observe(`component current-end report cut`, {
          actual: cut,
          expected: expectedComponentReportCut(h.mode),
        })
        if (cut === expectedComponentReportCut(h.mode))
          observe(`reach`, currentEndReportState(h))
      }
    })
  })
}

oracleProperty({
  id: `ordered-loader.report-current-end`,
  law: {
    statement: `A quiet loaded-subsets report uses only proof from the current first-page end and preserves complete-source or broader-prefix coverage.`,
    authority: `ARCHITECTURE.md: Ordered requests, continuation, and recovery; existing quiet-report expectProofRequest and ignored-report judgments.`,
    limits: `One controlled ascending numeric source, indexed/unindexed, offsets0/1, widths1/2, five installed source rows, first-page/current-tie versus moved-end reports and generated later authority suffixes. No native event-shape or provider conformance claim; the work receiving property supplies that boundary.`,
  },
  owns: ['src/query/live/ordered-source-loader.ts'],
  histories: {
    arbitrary: currentEndReportArbitrary,
    runs: 24,
    fixedSeeds: [20261203],
    states: [
      ...currentEndReportConstructions,
      ...currentEndReportNeighbors,
    ].flatMap(({ enters }) => enters),
    constructed: [
      ...currentEndReportConstructions,
      ...currentEndReportNeighbors,
    ],
    bases: 5,
    fixed: [
      {
        name: `a moved first-page end owes proof before another invalidation`,
        history: {
          indexed: false,
          offset: 0,
          limit: 1,
          mode: `moved`,
          suffix: [],
        },
      },
      {
        name: `the current first-page tie still proves the window`,
        history: {
          indexed: true,
          offset: 1,
          limit: 2,
          mode: `current`,
          suffix: [],
        },
      },
    ],
  },
  model: (history, observations) => recordedComparison(history, observations),
  driver: driveCurrentEndReport,
  check: (history, observations, verdict) =>
    verdict.kind === `violation`
      ? verdict
      : observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` &&
              value === currentEndReportState(history),
          )
        ? verdict
        : {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `quiet report current-end premise`,
            difference: `The first report did not enter ${currentEndReportState(history)}`,
          },
  calibrations: [
    ...currentEndReportConstructions,
    ...currentEndReportNeighbors,
  ].map(({ name }) => ({
    name: `rejects missing actual report premise in ${name}`,
    history: { constructed: name },
    law: `constructed reach`,
    corrupt: (observations: ReadonlyArray<Observation>) =>
      observations.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
  timeout: 120_000,
})

/**
 * The primary request-authority grammar previously completed each loader
 * callback before its controlled replay succeeded. These receiving histories
 * keep that schedule and add the opposite native order on the same original
 * Promise. A real Subscription decides when replay succeeds; two independent
 * fulfilled provider results decide which participant remains pending.
 *
 * The existing success/invariant judgment is unchanged. Listener order and
 * Promise identity certify the receiving state only. They prescribe no new
 * product scheduler, and this component retry during replay establishes no
 * public setWindow admission or M479 guard closure.
 */
const nativeReplayListenerHistories: Array<NativeReplayListenerHistory> = (
  [`replay gate`, `current request`] as const
).flatMap((first) => ([1, 2] as const).map((width) => ({ first, width })))
const nativeReplayListenerLabel = (history: NativeReplayListenerHistory) =>
  `${history.first} first, width ${history.width}`

async function driveNativeReplayListenerOrder(
  history: NativeReplayListenerHistory,
  observe: (checkpoint: string, value: unknown) => void,
  omission?: NativeReplayListenerOmission,
  omitFulfillment = false,
): Promise<void> {
  await observeComparison(history, observe, async () => {
    const received = await receiveNativeReplayListenerOrder(history, omission)
    // Calibration can remove a successful participant from the observation;
    // it cannot change the native requests, callback order or returned errors.
    const observation = omitFulfillment
      ? { ...received, fulfilledParticipants: 0 }
      : received
    observe(`native replay listener callbacks`, {
      events: observation.events,
      providerReturnedOriginalPromise:
        observation.providerReturnedOriginalPromise,
      receivedOriginalPromise: observation.receivedOriginalPromise,
      requestStartedDuringReplay: observation.requestStartedDuringReplay,
      replayPendingAfterFirstSettlement:
        observation.replayPendingAfterFirstSettlement,
      replaySuccesses: observation.replaySuccesses,
      targetParticipants: observation.targetParticipants,
      fulfilledParticipants: observation.fulfilledParticipants,
    })
    const state = nativeReplayListenerState(history)
    if (!enteredNativeReplayListenerState(history, observation)) {
      // Receiving admission precedes product inference. Keep every actual
      // error as the reach failure's cause/members instead of relabeling a
      // missing native premise as a product-law rejection.
      const errors = [
        ...observation.participantErrors,
        ...observation.uncaughtErrors,
      ]
      const cause =
        errors.length > 1
          ? new AggregateError(errors, `Native receiving diagnostics`, {
              cause: errors[0],
            })
          : errors[0]
      rejectAt(
        `after native replay and current request settle`,
        new Error(`The receiving callbacks did not establish ${state}.`, {
          cause,
        }),
        `constructed reach`,
      )
    }
    checkNativeReplayListenerFulfillment(observation)
    observe(`reach`, state)
  })
}

oracleProperty({
  id: `ordered-loader.native-replay-result-order`,
  law: {
    statement: `A fulfilled current request keeps its successful participant outcome when its native Subscription replay and loader completion run in either observed listener order. The loader transition table rejects no legal move.`,
    authority: `query/live/ARCHITECTURE.md: Ordered requests, continuation, and recovery; the existing request-authority success and invariant laws.`,
    limits: `A real on-demand CollectionSubscription and the real loader at the primary component boundary. An exhausted empty numeric source, widths1/2, one retained replay result and one post-reset repair result, both fulfilled. Passive native method observers preserve arguments, results and Promise identity. The explicit component retry during replay does not establish public setWindow admission, provider rows, nonempty windows, framework timing or M479 closure.`,
  },
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
    'src/collection/sync.ts',
  ],
  histories: {
    enumerated: nativeReplayListenerHistories,
    states: ([`replay gate`, `current request`] as const).map((first) =>
      nativeReplayListenerState({ first, width: 1 }),
    ),
  },
  label: nativeReplayListenerLabel,
  model: (history, observations) => recordedComparison(history, observations),
  driver: (history, observe) =>
    driveNativeReplayListenerOrder(history, observe),
  check: (history, observations, verdict) => {
    if (verdict.kind === `violation`) return verdict
    const state = nativeReplayListenerState(history)
    return observations.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === state,
    )
      ? verdict
      : {
          kind: `violation`,
          law: `constructed reach`,
          checkpoint: `after native replay and current request settle`,
          difference: `The receiving callbacks did not establish ${state}.`,
        }
  },
  calibrations: [
    ...nativeReplayListenerHistories.flatMap((history) =>
      ([`truncate`, `original promise`, `settlement order`] as const).map(
        (omission) => ({
          name: `rejects missing ${omission} in ${nativeReplayListenerLabel(history)}`,
          history: { enumerated: nativeReplayListenerLabel(history) },
          law: `constructed reach at after native replay and current request settle`,
          driver: (
            replayHistory: NativeReplayListenerHistory,
            observe: (checkpoint: string, value: unknown) => void,
          ) => driveNativeReplayListenerOrder(replayHistory, observe, omission),
        }),
      ),
    ),
    {
      // A real rejected adapter result removes native replay-success/read
      // admission and carries an actual participant error. The old product-
      // first check reported the wrong law for this missing receiving state.
      name: `keeps a rejected native result under missing receiving admission`,
      history: {
        enumerated: nativeReplayListenerLabel({
          first: `replay gate`,
          width: 1,
        }),
      },
      law: `constructed reach at after native replay and current request settle`,
      driver: (
        history: NativeReplayListenerHistory,
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        driveNativeReplayListenerOrder(
          history,
          observe,
          `current request fulfillment`,
        ),
    },
    {
      name: `rejects a dropped successful current participant`,
      history: {
        enumerated: nativeReplayListenerLabel({
          first: `replay gate`,
          width: 1,
        }),
      },
      law: `request authority fulfillment and invariant at after native replay and current request settle`,
      driver: (
        history: NativeReplayListenerHistory,
        observe: (checkpoint: string, value: unknown) => void,
      ) => driveNativeReplayListenerOrder(history, observe, undefined, true),
    },
  ],
})

// Read turnover is a test-only history label combining G's logical-demand
// retirement, native replay completion and an ordinary covering prefix during
// R's real boundary read. It names no additional production state or law.
const nativeReadTurnoverHistories: Array<NativeReadTurnoverHistory> = [
  { width: 1 },
  { width: 2 },
]
const nativeReadTurnoverState = (history: NativeReadTurnoverHistory) =>
  'native read turnover, width ' + history.width
async function driveNativeReadTurnover(
  history: NativeReadTurnoverHistory,
  observe: (checkpoint: string, value: unknown) => void,
  omission?: NativeReadTurnoverOmission,
  omitFulfillment = false,
): Promise<void> {
  await observeComparison(history, observe, async () => {
    const actual = await receiveNativeReadTurnover(history, omission)
    const received = omitFulfillment
      ? { ...actual, fulfilledParticipants: 0 }
      : actual
    observe('native read turnover', received)
    if (!enteredNativeReadTurnover(history, received)) {
      const errors = [...received.participantErrors, ...received.uncaughtErrors]
      const cause =
        errors.length > 1
          ? new AggregateError(errors, 'Native receiving diagnostics', {
              cause: errors[0],
            })
          : errors[0]
      rejectAt(
        'after native read turnover',
        new Error('The native read-reentry premises were not established', {
          cause,
        }),
        'constructed reach',
      )
    }
    // Admission does not require a successful loader participant. A late
    // invariant rejection must reach this existing product comparison.
    checkNativeReplayListenerFulfillment(received)
    observe('reach', nativeReadTurnoverState(history))
  })
}
oracleProperty({
  id: 'ordered-loader.native-read-turnover',
  law: {
    statement:
      'A fulfilled current request keeps its successful participant outcome when an independently owned demand retires during its native boundary read, replay succeeds, and an ordinary covering prefix applies. The loader transition table rejects no legal move.',
    authority:
      'ARCHITECTURE.md: Ordered requests, continuation, and recovery; demand ownership, replay participants and applied settlement; existing request-authority success and invariant laws.',
    limits:
      "A real empty on-demand Subscription and real component loader, widths1/2. A one-shot conforming native boundary-read wrapper invokes G's demand retirement through its retained release callback, then ordinary loadMore with no flags. This does not establish public setWindow, a real provider/index getter causing that reentry, nonempty windows, framework schedules or all-caller equivalence.",
  },
  owns: [
    'src/query/live/ordered-source-loader.ts',
    'src/collection/subscription.ts',
    'src/collection/ordered-snapshots.ts',
    'src/collection/sync.ts',
  ],
  histories: {
    enumerated: nativeReadTurnoverHistories,
    states: nativeReadTurnoverHistories.map(nativeReadTurnoverState),
  },
  label: (history: NativeReadTurnoverHistory) =>
    nativeReadTurnoverState(history),
  model: (history, observations) => recordedComparison(history, observations),
  driver: (history, observe) => driveNativeReadTurnover(history, observe),
  check: (_history, _observations, verdict) => verdict,
  calibrations: [
    ...(
      [
        'gate hold',
        'gate release',
        'ordinary retry',
        'original promise',
      ] as const
    ).map((omission) => ({
      name: 'rejects missing ' + omission + ' at native read turnover',
      history: { enumerated: nativeReadTurnoverState({ width: 1 }) },
      law: 'constructed reach at after native read turnover',
      driver: (
        history: NativeReadTurnoverHistory,
        observe: (checkpoint: string, value: unknown) => void,
      ) => driveNativeReadTurnover(history, observe, omission),
    })),
    {
      name: 'rejects a dropped successful read-turnover participant',
      history: { enumerated: nativeReadTurnoverState({ width: 1 }) },
      law: 'request authority fulfillment and invariant at after native replay and current request settle',
      driver: (
        history: NativeReadTurnoverHistory,
        observe: (checkpoint: string, value: unknown) => void,
      ) => driveNativeReadTurnover(history, observe, undefined, true),
    },
  ],
})
