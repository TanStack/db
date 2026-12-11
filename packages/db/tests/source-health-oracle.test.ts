/**
 * # Source failure and the health tree
 *
 * A Collection answers two questions on two separate axes:
 *
 * - **Status** says whether the data can be shown. It is decided by the first
 *   load of a sync run. While the sync adapter retries it stays `loading`.
 *   When the sync adapter stops before Collection readiness (`fail`), the
 *   status is `error`: the first load failed, and it is final for that sync
 *   run. A `markReady()` after the run's `fail()`, or after the run is
 *   already ready, does nothing (maintainer decision: core tracks each run's
 *   readiness). When local storage or
 *   an invariant breaks, the status is `crashed`, from any active status and
 *   for good. Only a new sync run leaves `error`.
 * - **The health tree** says whether the data on screen is still kept current.
 *   After Collection readiness, `reportError(error)` sets the Collection's
 *   `failureReason` while the sync adapter keeps trying, `reportHealthy()`
 *   clears it, and `fail()` sets its `error`: the sync adapter stopped. The
 *   status and the rows do not change. A node shows at most one problem, and
 *   nothing clears an `error` within a sync run. Once the adapter called
 *   `fail()`, every later report from it is a contract violation that throws,
 *   and a second `fail()` does nothing.
 *   After a crash, the adapter's status calls do nothing: core ended the
 *   run. Sync data the run commits still applies, as closure keeps accepted
 *   sync obligations.
 *
 * A live query exposes both axes for everything it depends on through
 * `collection.health`: one node for itself and one per source alias in query
 * order, recursing through nested live queries. The tree always has the same
 * shape for a given query. Each node mirrors its Collection at the moment it
 * is read, and the live query emits `health:change` when a node below it
 * changes, so a reader knows to read the tree again. When a status changes,
 * `status:change` fires first and `health:change` follows at once, and the
 * tree is current when either fires. A reader can compare trees with `===`:
 * a node keeps its identity until something in its subtree changes, and a
 * change replaces only the nodes on its path.
 *
 * An include's source node has `kind: 'include'`. A pooled
 * live query shows its source's status and the same tree a live-query
 * Collection over that source would have, so its tree also reaches through
 * a nested live query.
 *
 * The IndexedDB and persistence oracles own the causes of a crash; this
 * oracle drives the transition directly.
 *
 * A live query's own status follows its sources until it is ready: it becomes
 * ready when every Collection is ready, fails its first load when one fails
 * its first load, and crashes when one crashes. After the query has shown
 * data, only a crash changes its status: a query cannot keep serving rows
 * from a Collection that cannot serve reads. Every other source problem stays
 * on the source's node, and the query keeps its status and rows.
 *
 * ## The model
 *
 * The model keeps, for each Collection, its status and its problem after
 * readiness (none, a failure reason, or an error), with a serial for each
 * reported failure. A problem shows its newest failure and lists its frame,
 * oldest first, in `errors` (maintainer decision). The failure reason's
 * frame is every `reportError()` of the sync run since the slot was last
 * clear, once per error value: a report of a value already listed keeps
 * that failure's place and `at` and changes nothing. `reportHealthy()`
 * empties it, `reportHealthy(error)` removes only the failure whose cause is
 * that value (a value not listed changes nothing), and a reload's new run
 * that reports starts a new one, which its first commit keeps (maintainer
 * decision). An error is once per sync
 * run, so its frame is one failure. A live query's request error lists every
 * request failure still open on its node, once per cause, in the order each
 * was shown; a failed replay adds every failed load it was judged on. It
 * also keeps the Collection's rows (key and the tag of the write that
 * produced each) and the sync run's open transaction. A transaction replaces
 * every row only when the adapter marks it a snapshot
 * (`begin({ snapshot: true })`) or calls its own `truncate()`; every other
 * transaction applies on the rows the Collection holds, during a reload too
 * (maintainer decision: opt-in snapshot). So a diffing adapter reads the
 * kept rows as its baseline during a reload, and only the open
 * transaction's writes inside a snapshot. A snapshot is the adapter's
 * declaration, so it still replaces the rows when the reload fails or the
 * Collection crashes before its commit. A crash ends the status calls, but
 * data the run commits still applies. It derives each
 * live query's gate from its Collections, using only the rules above, and
 * the Effect's state from A: its gate is A's readiness, and a crash, or a
 * failed first load before the gate, ends it. It builds the expected tree
 * and rows from those facts. It does not read production state.
 *
 * The source and demand histories use a three-layer model and share its
 * first two layers. The source layer (`applySourceStep`) is one Collection, as
 * above. The demand layer (see "Demand on an on-demand Collection") is the
 * data a live query asked an on-demand Collection to load, with its loads,
 * replays, and request errors. The projections derive what each grammar
 * observes: the six shapes of the main grammar over two eager Collections,
 * the window of an ordered query over an on-demand Collection, and a lazy
 * join over an eager parent and an on-demand child.
 *
 * ## The history grammar
 *
 * Steps act on Collection `A` or `B`: `ready` writes row 1 during a first
 * load or a reload, commits, and calls `markReady()`; `mark-ready` calls
 * `markReady()` alone; `write` adds row 1, 2, or 3 to the run's open
 * transaction, beginning one if none is open; `snapshot` begins a snapshot
 * transaction (`begin({ snapshot: true })`) when none is open; `commit`
 * commits the open transaction; `fail` calls `fail()`; `report` calls `reportError()`
 * with a new error value, or with the value of a failure the slot lists;
 * `healthy` calls `reportHealthy()` with no value, with a listed failure's
 * value, or with an unlisted value of the same message; `crash` crashes the Collection through
 * its lifecycle, as a crash cause would; `reload` calls `collection.reload()`.
 * A reload keeps the rows, status, and shown problem, and marks the node
 * `reloading`, until it completes: on a ready Collection when the new run's
 * first snapshot or truncate applies, and otherwise at the new run's
 * `markReady()`, which keeps the rows when no snapshot came (maintainer
 * decision). Completion clears the node of the retired run's problems; the
 * new run's `fail` instead shows the new error. A reload of a crashed
 * Collection rejects. `reload-ready-throws` reloads while a first-ready
 * callback throws, and the new run calls `markReady()` inside `sync()`: a
 * ready callback's throw is reported uncaught and the Collection stays
 * ready (maintainer decision), also when the reload starts a cleaned-up
 * Collection through its preload. `reload-cleanup-fails` reloads while
 * the retired run's cleanup rejects: that breaks the adapter contract, so the
 * Collection crashes and the reload ends with it, unless a reload is already in
 * flight and nothing is retired. `reload-cleanup-held` reloads while the
 * retired run's cleanup stays pending, and `retired-cleanup-rejects` later
 * rejects it: that crashes the Collection too, also after a cleanup and a
 * fresh start, because the adapter broke its contract for that Collection
 * (maintainer decision).
 * `cancel` commits the open transaction (or a
 * new one) with an aborted signal: its writes are gone. The driver writes like
 * a diffing adapter: an insert for a key missing from the baseline and an
 * update for a key it has. A blind insert (`write` with `insert`) of a key
 * the baseline holds throws `DuplicateKeySyncError`, during a reload as at
 * any time: the kept rows are the new run's baseline (maintainer decision). `effect` disposes the Effect over A and creates a
 * new one. `cleanup-hold` starts `cleanup({ dependents: true })` while the
 * adapter's cleanup stays pending, and `cleanup-settle` lets it finish.
 * Cleanup start ends the sync run at once: the rows go, the node drops the
 * run's problems but keeps a failed first load's or a crash's cause while
 * the status shows it, the retired run's calls do nothing, and a reload
 * rejects. The cascade ends the query and an Effect over the Collection,
 * without a source error. After cleanup settles, the status is `cleaned-up`,
 * and a reload starts a fresh sync run. `cleanup-during-reload` reloads while
 * an app listener on the Collection's or the query's `health:change` runs
 * `cleanup({ dependents: true })` at the reload's first announcement (see
 * "Cleanup during a reload"): it is an ordinary cleanup, so the reload ends
 * with its run, and a later fresh start begins from nothing. A crash during cleanup lasts until
 * cleanup settles; a crash after it lasts until the next cleanup. An Effect
 * created while A's cleanup is pending ends with a source error. A query's
 * reload after a cascade starts the query and every cleaned-up Collection it
 * reads; it goes through its inputs in order, and the first that ends its run
 * decides. A Collection still cleaning up crashes it, and such a query reads
 * no Collection, so it announces nothing more and no cascade ends it.
 * Outside the grammar: cleanup of the pooled shape, whose restart is an open
 * question. A history that does not settle within 10 seconds fails. A query whose first load failed stays in `error` until its
 * own reload: `reload-query` calls the observed query's `reload()`, which
 * reloads every Collection below it that shows an error, through a nested
 * live query, and then the query itself. A nested query that a cascade
 * ended is one of those Collections when A shows an error: its own reload
 * reloads A and starts it, also when another source's reload rejects and
 * the outer query does not start. `restart` cleans up the
 * live query and every Collection, then preloads the live query again. Every step
 * is issued in every state. The model predicts its outcome, including a throw
 * for any report after `fail()` and for a report before Collection
 * readiness. Six shapes cross the grammar: a direct Collection, a join, a
 * self-join of one Collection under two aliases, a nested live query, an
 * include child that materializes a Collection per parent row, and a pooled
 * live query over a nested live query.
 *
 * The tree does not depend on how a live-query Collection was built. The
 * generated grammar builds each live-query Collection of a shape, the observed
 * query and a nested inner query independently, on one of the four public
 * paths: `createLiveQueryCollection`,
 * `createCollection(liveQueryCollectionOptions(...))`, the same options spread
 * with replaced utils (`createCollection({ ...options, utils })`, a supported
 * path by decision of Kyle Mathews, GitHub KyleAMathews, 2026-12-08), or a
 * `DbClient`'s
 * `client.collection(collectionOptions(id, () => liveQueryCollectionOptions(...)))`,
 * as an app that owns its Collections in a client does. The model takes no
 * input from that choice: every path owes the same tree, status, and rows.
 * The builder travels on the options' `sync` object. A wrapper that builds a
 * new `sync` object without the options' symbol keys, such as
 * `createCollection({ ...options, sync: { sync: options.sync.sync } })`, gives
 * a Collection without it, which lists no sources (a spread of the options'
 * `sync` keeps it); that wrapper is outside
 * the supported paths (decision by Kyle Mathews, GitHub KyleAMathews,
 * 2026-12-10).
 *
 * ## The comparison
 *
 * After every step the driver compares, with the model: the query's status,
 * each Collection's rows and tags, the baseline a diffing adapter reads, the
 * query's row count while ready and at the `status:change` that made it
 * ready in the step (law 9: it becomes ready, also at the end of its own
 * reload, with the complete result of the step's batch), whether the
 * Effect ended and how often it
 * reported a source error, the full projected health tree, whether the step
 * threw, and which ready callback errors were reported uncaught. Each problem in the tree projects with its listed failures:
 * their messages, their order, and, for a cause the driver reported, which
 * report it is (the same object, by the model's serial); a problem whose
 * `message`, `cause`, and `at` are not its newest failure's projects as a
 * mismatch. A legal `report` or `healthy` that changes the tree announces
 * one `health:change`, and one that leaves the frame as it was announces
 * none. An Effect that ends as it is created leaves A's listener count
 * where it was. While a Collection is cleaning up or cleaned up, no sync run
 * of it is live at the adapter (every run it started has had its cleanup
 * called), and a cleanup during a reload leaves that reload settled. It also checks identity: reading twice gives the same tree,
 * and between steps a node is the same object exactly when its expected
 * facts, including problem serials, did not change. At every event it checks
 * that no `health:change` shows a status that `status:change` has not
 * announced, and that each `status:change` is followed at once by
 * `health:change`. When the expected tree changed, the last event must show
 * the current tree. `findProblems` must list, in tree order, exactly the
 * expected nodes with a problem of their own. Request grammars check that a lazy load or a root Collection's
 * load that fails after initial-query readiness is a request error on the query's
 * node, and that it clears. Effect grammars check the Effect's gate, and that a
 * failed load after it still ends the Effect: an Effect has no request errors.
 * The on-demand reload grammar checks that a reload of an on-demand Collection
 * keeps a query's rows until the new run reloads its subset.
 *
 * ## Limits
 *
 * The main grammar's Collections are eager, so a live query cannot become
 * ready while a Collection is still loading; a focused grammar enumerates an
 * on-demand Collection that fails its first load after the query is ready.
 * The main grammar reaches a cleanup during a reload only from `health:change`
 * and only with `{ dependents: true }`; the lazy grammar's `ending` reaches
 * every notification and also a plain `cleanup()`, but only as a history's
 * last step, and it does not judge the query a plain cleanup leaves.
 * The window grammar settles all pending loads at once, and the lazy grammar
 * settles all, the oldest, or the newest (the overlapping-load grammar owns
 * other orders). A demand parked behind a child whose first load failed makes
 * no request, so the model predicts it from law 10 (maintainer decision). Per-row child Collections are not
 * in the tree; an include's node shows its source. Pooled histories do not
 * restart or clean up: a pooled view ends for good when its Collection is
 * cleaned up. The ordering check reads the observed query only, not its
 * Collections. Grammar exclusions are listed with the history grammar.
 * Only the main generated structural grammar crosses the four construction
 * paths; the named histories, the required prefixes and the demand grammars
 * use `createLiveQueryCollection`. The client path's sources are plain
 * Collections, not client-owned descriptors, and an Effect in this file reads
 * a source, never a live query; the live-query dependency publication oracle
 * owns an Effect over a live-query Collection.
 * The demand grammars' adapters honour aborts; an adapter that ignores them
 * is outside the contract (maintainer decision: an abort ends the load). The
 * window grammar's `settle-aborted-*` steps settle aborted loads late, but
 * it has no truncate, so a truncate replay that would wait for an aborted
 * load belongs to the subscription lifecycle oracle (its `manual`
 * cancellation). The shared demand model lets a held load's success clear
 * its keys' errors whenever it started; the overlapping-load grammar owns the
 * rule that a root Collection's request error clears only for a load
 * started after the failure.
 */
import { fc } from '@fast-check/vitest'
import { afterAll, afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { createCollection, findProblems } from '../src/collection/index.js'
import { DbClient, collectionOptions } from '../src/client.js'
import {
  createLiveQueryCollection,
  liveQueryCollectionOptions,
} from '../src/query/live-query-collection.js'
import { createEffect } from '../src/query/effect.js'
import { createPooledLiveQuery } from '../src/query/pooled-live-query.js'
import { getBuilderFromConfig } from '../src/query/live/collection-registry.js'
import { Query } from '../src/query/builder/index.js'
import { eq } from '../src/query/builder/functions.js'
import { include } from '../src/query/builder/include-functions.js'
import {
  CollectionHasSubscribersError,
  CollectionReloadDuringSyncEntryError,
  DuplicateKeySyncError,
} from '../src/errors.js'
import { RequestErrors } from '../src/collection/lifecycle.js'
import { createDeferred } from '../src/deferred.js'
import {
  isGeneratedOracleCampaign,
  oracleReplayRequested,
} from './oracle-config.js'
import { oracleProperty, pass, violation } from './oracle-property.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import { flushPromises } from './utils.js'
import { createSource } from './source-health-support.js'
import { captureHostRejections } from './source-health-host-support.js'
import { initialRootSettlement } from './source-health-initial-root-oracle.js'
import { rootReplayProgress } from './source-health-root-progress-oracle.js'
import { rootHealthListenerRetry } from './source-health-root-retry-oracle.js'
import { effectReloadGate } from './source-health-effect-reload-gate-oracle.js'
import graphAdmissionErrorCatalog from './fixtures/error-site-messages.json'
import type { EffectReloadGateHistory } from './source-health-effect-reload-gate-oracle.js'
import type { Observation, Verdict } from './oracle-property.js'
import type {
  PooledView,
  Row,
  SourceName,
  Subject,
  SyncParams,
} from './source-health-support.js'
import type { Collection } from '../src/collection/index.js'
import type { CollectionSubscription } from '../src/collection/subscription.js'
import type {
  ExtractContext,
  QueryBuilder,
} from '../src/query/builder/index.js'
import type {
  RootQueryFn,
  RootQueryResult,
} from '../src/query/builder/types.js'
import type {
  CollectionStatus,
  HealthNode,
  LoadSubsetOptions,
} from '../src/types.js'

type Shape =
  `direct` | `join` | `self-join` | `nested` | `include` | `pooled-nested`
// How the driver builds a live-query Collection: `standalone` with
// `createLiveQueryCollection`, `options` with
// `createCollection(liveQueryCollectionOptions(...))`, `replaced-utils` with
// `createCollection({ ...liveQueryCollectionOptions(...), utils })`, which
// spreads the options and replaces their utils, or `client` through
// `DbClient.collection()`.
// `query` builds the observed query (the pooled shape's view is not a
// live-query Collection and ignores it); `inner` builds a nested inner query.
const constructions = [
  `standalone`,
  `options`,
  `replaced-utils`,
  `client`,
] as const
type Construction = (typeof constructions)[number]
type Constructions = { query: Construction; inner: Construction }
const standaloneConstructions: Constructions = {
  query: `standalone`,
  inner: `standalone`,
}
// A source step that takes no other argument.
const sourceStepKinds = [
  `ready`,
  `fail`,
  `report`,
  `healthy`,
  `crash`,
  `reload`,
  `reload-cleanup-fails`,
  `reload-cleanup-held`,
  `retired-cleanup-rejects`,
  `cancel`,
  `snapshot`,
  `mark-ready`,
  `reload-ready-throws`,
] as const
type SourceStepKind = (typeof sourceStepKinds)[number]
// The error value a `report` or `healthy` step passes. A number names a
// failure the failure reason lists, by its place in the frame (modulo the
// frame's length); with nothing listed it names an unlisted value. An
// unlisted value is a new error with the same message as the listed ones, so
// only its identity tells it apart. Without `cause`, `report` passes a new
// error and `healthy` passes no value.
type CauseChoice = number | `unlisted`
type CauseStep = { kind: `report` | `healthy`; cause: CauseChoice }
type Step =
  | { kind: SourceStepKind; source: SourceName }
  | (CauseStep & { source: SourceName })
  // `write` adds a row to the sync run's open transaction, beginning one if
  // none is open; `commit` commits it (an empty transaction when none is
  // open). The transaction stays open across other steps.
  // With `insert`, the adapter writes an insert whatever the baseline holds.
  | {
      kind: `write`
      source: SourceName
      key: RowKey
      untagged?: boolean
      insert?: boolean
    }
  | { kind: `commit`; source: SourceName }
  // `truncate` calls the adapter's truncate() in the open transaction, which
  // then replaces every row, also if a reload ends before its commit.
  | { kind: `truncate`; source: SourceName; markReady?: boolean }
  | { kind: `restart` }
  | { kind: `reload-query` }
  // `effect` disposes the Effect over A and creates a new one.
  | { kind: `effect` }
  // `cleanup-hold` starts `cleanup({ dependents: true })` while the adapter's
  // cleanup stays pending; `cleanup-settle` lets it finish.
  | { kind: `cleanup-hold` | `cleanup-settle`; source: SourceName }
  // `cleanup-reload`, in one tick: `cleanup({ dependents: true })` whose
  // adapter cleanup settles at once, then `reload()`, which starts a fresh
  // sync run, then `reload()` again, which reloads that run.
  | { kind: `cleanup-reload`; source: SourceName }
  // `cleanup-during-reload` calls `reload()` while an app listener waits for
  // the first notification that `at` names; that listener runs
  // `cleanup({ dependents: true })`. A reload that makes no such notification
  // is followed at once by the same cleanup.
  | {
      kind: `cleanup-during-reload`
      source: SourceName
      at: `source-health` | `query-health`
    }

// ---------------------------------------------------------------------------
// Cleanup during a reload
// ---------------------------------------------------------------------------
//
// Law (ARCHITECTURE law 14, and the maintainer decision that a reload ends
// with its run): `reload()` notifies listeners synchronously while it runs,
// and app code can run `cleanup()` from any of them. Such a cleanup is an
// ordinary cleanup. The reload ends with its run and settles as a cleaned-up
// reload does, no sync run starts for it, and nothing of it stays armed: a
// later fresh start's diff baseline is the rows that run loads. The
// Collection ends `cleaned-up` exactly as after a cleanup that follows the
// reload. So the model applies the reload and then an ordinary cleanup, and
// where inside the reload the cleanup lands decides nothing.
//
// The notifications a reload makes before its new run's `sync()` (found by
// instrumenting every event emitter during `reload()`):
//
// - `source-health`: the Collection's `health:change`, when the reload
//   announces `reloading: true`, or its `status:change` and `health:change`
//   when a reload of a cleaned-up Collection starts a fresh run.
// - `query-health`: a dependent live query's `health:change`, which follows
//   that announcement at once.
// - `loading-subset`: the Collection's `loadingSubset:change`, when retiring
//   the run aborts loads in flight (on-demand only).
// - `subscription-status`: a change subscription's `status:change`, when the
//   reload detaches its demand from the retired run or replays it (on-demand
//   only: an eager subscription's status does not change).
//
// The main grammar reaches the first two; the lazy grammar reaches all four.
// Not reached: the retired run's adapter cleanup function and the new run's
// `sync()` are adapter code, and a cleanup from them is a cleanup during sync
// entry or adapter cleanup, which other grammars own.
type ReloadNotice =
  `source-health` | `query-health` | `loading-subset` | `subscription-status`

// ---------------------------------------------------------------------------
// Independent model
// ---------------------------------------------------------------------------

type Gate = `loading` | `ready` | `error` | `crashed` | `cleaned-up`
// `serial` names one reported failure. A new report is a new failure even
// when it has the same message, so the node that shows it is a new node.
type Failure = { message: string; serial: number }
type Problem = null | Failure
// `cause` is the message of what put the gate in `error` or `crashed`.
// `reloading`: a reload's new sync run (or a query's restart) has not
// committed yet, so everything visible is the previous run's.
type GateModel = { gate: Gate; cause: string | null; reloading: boolean }
// The node shows `stopped` (from fail() after readiness) over `failures`
// (from reportError()); a reload's new run can report while the previous
// run's error still shows.
// `failures` is the failure reason's frame (maintainer decision): every
// reportError() of the sync run since the slot was last clear, oldest first.
// The node's `failureReason` is the newest of them, and its `errors` lists
// them all. One error value is one failure: reporting a listed value again
// leaves the frame as it was, since that failure is still open.
// `reportHealthy()` empties the frame, and `reportHealthy(error)` removes the
// failure whose cause is `error`, if one is listed. A frame belongs to one
// sync run, so a reload's new run that reports starts a new frame.
// `failureFromReload`: the new run reported `failures` itself, so its first
// commit keeps them.
// `rows` are the applied synced rows; `open` is the run's open transaction.
// `cleaning`: cleanup started and the adapter's cleanup has not settled.
// `retired`: cleanup ended the sync run and no new one has started, so the
// adapter's calls do nothing.
// `retiredCleanup`: a reload retired a run whose cleanup is still pending.
// Cleanup and a fresh start keep it pending.
type SourceModel = GateModel & {
  cleaning: boolean
  retired: boolean
  retiredCleanup: boolean
  failures: Array<Failure>
  stopped: Problem
  failureFromReload: boolean
  rows: Rows
  open: OpenTransaction | null
}
// A query's reload() reloads the Collections below it that show an error,
// then reloads the query itself once they all settle, unless one failed.
// `start`: the query a cascade ended starts once its reloaded sources settle.
type PendingSelfReload = {
  target: `query` | `inner` | `start`
  waits: Set<SourceName | `inner`>
  failed: boolean
}
type RowKey = 1 | 2 | 3
// Synced rows by key, each with the tag of the write that produced it. A
// write without a tag field gives an inserted row tag 0, and an update keeps
// the tag the row had: a sync update merges into the row.
type Rows = Map<number, number>
// A sync transaction the run has begun and not committed. `truncate`: the
// adapter began it as a snapshot or called truncate() in it, so its commit
// replaces every row. `marksReady`: its truncate() also marks ready.
type OpenTransaction = {
  writes: Rows
  truncate: boolean
  marksReady?: boolean
}

// A commit canceled by its signal never happened: its writes are gone.
function cancelOpen(source: SourceModel): void {
  source.open = null
}
type Model = {
  sources: Record<SourceName, SourceModel>
  query: GateModel
  inner: GateModel
  serial: number
  selfReloads: Array<PendingSelfReload>
  effect: EffectModel
  // A cascade cleanup ended the observed query (and, below it, the inner
  // query): it shows `cleaned-up` and announces nothing more.
  queryEnded: boolean
  innerEnded: boolean
  // The query crashed while it started, because a Collection it reads was
  // still cleaning up. It reads no Collection: it announces nothing more,
  // and no cascade ends it.
  queryDetached: boolean
}

// An Effect over A. It reaches its gate when A is ready. A crash of A ends
// it at any time, and a failed first load of A ends it before its gate,
// including one that A already showed when the Effect was created. After
// its gate, every other problem of A is health tree detail. A cascade cleanup
// of A ends it without a source error: the app asked for it. `live`: it has
// not ended; `errors`: how often it reported a source error.
type EffectModel = { live: boolean; gate: boolean; errors: number }

function deriveEffect(model: Model): void {
  const { effect } = model
  const A = model.sources.A
  if (!effect.live) return
  if (A.gate === `crashed` || (A.gate === `error` && !effect.gate)) {
    effect.live = false
    effect.errors++
  } else if (A.gate === `ready`) effect.gate = true
}

// The reload of a query a cleanup ended starts it again, as any Collection's
// reload starts a cleaned-up one, and its start starts each cleaned-up
// Collection it reads. It goes through its inputs in query order, and the
// first that ends its run decides: a Collection still cleaning up crashes it
// (it then reads nothing), and a failed or crashed input fails or crashes
// it. It still starts every later input.
const cleanedUnderQuery = `a source was cleaned up under a live query`
const queryInputs: Record<Shape, ReadonlyArray<SourceName | `inner`>> = {
  direct: [`A`],
  join: [`A`, `B`],
  'self-join': [`A`],
  nested: [`inner`, `B`],
  include: [`B`, `A`],
  'pooled-nested': [`inner`],
}
function startQuery(
  model: Model,
  inputs: ReadonlyArray<SourceName | `inner`>,
): GateModel {
  let result: GateModel = { gate: `loading`, cause: null, reloading: false }
  for (const input of inputs) {
    const running = result.gate === `loading`
    if (input === `inner`) {
      const { gate, cause } = model.inner
      if (running && (gate === `error` || gate === `crashed`))
        result = { gate, cause, reloading: false }
      continue
    }
    const source = model.sources[input]
    // A Collection still cleaning up stops the start, unless the run already
    // ended; then the query starts the rest.
    if (source.cleaning) {
      if (running)
        return { gate: `crashed`, cause: cleanedUnderQuery, reloading: false }
      continue
    }
    if (source.gate === `cleaned-up`) restartSource(source)
    if (running && (source.gate === `error` || source.gate === `crashed`))
      result = { gate: source.gate, cause: source.cause, reloading: false }
  }
  return result
}
function restartEndedQuery(shape: Shape, model: Model): void {
  model.queryEnded = false
  if (shape === `nested` && model.innerEnded) {
    model.innerEnded = false
    model.inner = startQuery(model, [`A`])
  } else model.innerEnded = false
  // An inner query that crashes as it starts throws into the outer start,
  // which then starts nothing more.
  model.query =
    shape === `nested` &&
    model.inner.gate === `crashed` &&
    model.inner.cause === cleanedUnderQuery
      ? { ...model.inner }
      : startQuery(model, queryInputs[shape])
  deriveQueries(shape, model)
  deriveEffect(model)
  model.queryDetached =
    model.query.gate === `crashed` && model.query.cause === cleanedUnderQuery
}

// A fresh sync run of a cleaned-up Collection: nothing of the old run stays.
function restartSource(source: SourceModel): void {
  Object.assign(source, {
    gate: `loading`,
    cause: null,
    reloading: false,
    failures: [],
    stopped: null,
    failureFromReload: false,
    cleaning: false,
    retired: false,
    retiredCleanup: source.retiredCleanup,
    rows: new Map(),
    open: null,
  } satisfies SourceModel)
}

// Cleanup start invalidates the sync run at once: the rows go, the node drops
// the run's problems but keeps a crash's or failed first load's cause while
// the status shows it, and the status waits for the adapter's cleanup. A
// cascade ends every live query and Effect that reads the Collection. A
// second cleanup returns the pending one.
function applyCleanup(
  shape: Shape,
  model: Model,
  kind: `cleanup-hold` | `cleanup-settle`,
  name: SourceName,
): void {
  const source = model.sources[name]
  if (!shapeSources[shape].includes(name)) return
  if (kind === `cleanup-settle`) {
    if (!source.cleaning) return
    source.cleaning = false
    source.gate = `cleaned-up`
    source.cause = null
    deriveQueries(shape, model)
    return
  }
  if (source.cleaning || source.gate === `cleaned-up`) return
  // A Collection crashed after its cleanup has no sync run since: there is
  // no adapter cleanup to wait for, so the cleanup settles at once and ends
  // the crash.
  if (source.retired) {
    source.gate = `cleaned-up`
    source.cause = null
    deriveQueries(shape, model)
    return
  }
  // A reload that the cleanup ends with its run rejects (law 14), so a
  // query's reload that waits for it fails: an ended query does not start.
  if (source.reloading)
    for (const pending of model.selfReloads)
      if (pending.waits.has(name)) pending.failed = true
  Object.assign(source, {
    cleaning: true,
    retired: true,
    reloading: false,
    failures: [],
    stopped: null,
    failureFromReload: false,
    rows: new Map(),
    open: null,
  })
  // A cascade that ends a query cancels its pending reload: the app ended
  // it. A query that had already ended keeps its pending start, and a query
  // the cascade does not reach keeps its reload.
  if (!model.queryDetached && !model.queryEnded) {
    model.queryEnded = true
    model.selfReloads = model.selfReloads.filter(
      (pending) => pending.target === `inner`,
    )
  }
  if (name === `A`) {
    model.selfReloads = model.selfReloads.filter(
      (pending) => pending.target !== `inner`,
    )
    model.innerEnded = true
    if (model.effect.live) model.effect.live = false
  }
  deriveQueries(shape, model)
}

// The rows a diffing adapter reads to choose between insert and update: the
// applied rows with the open transaction's writes on top, or only the open
// transaction's writes when it replaces every row. A reload changes nothing
// here: its run writes against the kept rows.
function expectedBaseline(source: SourceModel): Rows {
  if (source.open?.truncate) return new Map(source.open.writes)
  return new Map([...source.rows, ...(source.open?.writes ?? [])])
}

function isReload(kind: string): boolean {
  return (
    kind === `reload` ||
    kind === `reload-cleanup-fails` ||
    kind === `reload-cleanup-held` ||
    kind === `reload-ready-throws`
  )
}

// From any active status, for good. A reload ends with it; an open snapshot
// stays the adapter's.
function crashSource(source: SourceModel, cause: string): void {
  if (source.gate !== `crashed`) {
    source.gate = `crashed`
    source.cause = cause
    source.failures = []
    source.stopped = null
    source.reloading = false
  }
}

// The adapter writes an update for a key in its baseline, and an insert for
// any other key. A blind insert (`insert`) of a key the baseline holds is a
// duplicate that throws, during a reload as at any time: the kept rows are
// the baseline, so an adapter writes an update for a kept row (maintainer
// decision, issue #2269).
function writeRow(
  counter: { serial: number },
  source: SourceModel,
  step: Extract<SourceAction, { kind: `write` }>,
): Outcome {
  const previous = expectedBaseline(source).get(step.key)
  if (step.insert && previous !== undefined) return `duplicate`
  const tag = ++counter.serial
  openTransaction(source).writes.set(
    step.key,
    step.untagged ? (previous ?? 0) : tag,
  )
  return `ok`
}

// The run begins an unmarked transaction, which applies on the rows the
// Collection holds.
function openTransaction(source: SourceModel): OpenTransaction {
  source.open ??= { writes: new Map(), truncate: false }
  return source.open
}

// A reload of a ready Collection completes when its new run's first snapshot
// or truncate applies, or at the run's markReady(); one of a Collection that
// is not ready completes at markReady(). The node drops the retired run's
// problems, but keeps a failure reason the new run reported.
function completeReload(source: SourceModel): void {
  source.reloading = false
  source.gate = `ready`
  source.cause = null
  if (!source.failureFromReload) source.failures = []
  source.failureFromReload = false
  source.stopped = null
}

// Commit the open transaction: a snapshot or a truncate replaces every row,
// and every other transaction applies on the rows. A replacement that
// applies completes a reload of a ready Collection. A truncate's markReady
// option is the run's markReady() at its commit.
function commitOpen(source: SourceModel): void {
  const { writes, truncate, marksReady } = openTransaction(source)
  source.rows = truncate
    ? new Map(writes)
    : new Map([...source.rows, ...writes])
  source.open = null
  if (truncate && source.reloading && source.gate === `ready`)
    completeReload(source)
  else if (truncate && marksReady && source.gate !== `crashed`)
    markSourceReady(source)
}

const shapeSources: Record<Shape, ReadonlyArray<SourceName>> = {
  direct: [`A`],
  join: [`A`, `B`],
  'self-join': [`A`],
  nested: [`A`, `B`],
  include: [`A`, `B`],
  'pooled-nested': [`A`],
}

function freshSource(): SourceModel {
  return {
    gate: `loading`,
    cause: null,
    reloading: false,
    failures: [],
    stopped: null,
    failureFromReload: false,
    cleaning: false,
    retired: false,
    retiredCleanup: false,
    rows: new Map(),
    open: null,
  }
}

function freshModel(): Model {
  return {
    sources: { A: freshSource(), B: freshSource() },
    query: { gate: `loading`, cause: null, reloading: false },
    inner: { gate: `loading`, cause: null, reloading: false },
    serial: 0,
    selfReloads: [],
    effect: { live: true, gate: false, errors: 0 },
    queryEnded: false,
    innerEnded: false,
    queryDetached: false,
  }
}

// A live query's status follows its sources until it is ready, and never
// leaves `crashed`. A crashed input crashes the query at any time, even after
// its first load failed, as a crash does to a Collection; after the query is
// ready, nothing else changes it. A failed first load stays until the query's
// own reload (see settleSelfReloads): that run keeps `error` with `reloading`
// until it is ready, or until an input fails it with a new cause. The query
// takes the cause of the input that ended its sync run.
function deriveGate(
  current: GateModel,
  inputs: ReadonlyArray<GateModel>,
): GateModel {
  if (current.gate === `crashed`) return current
  const crashed = inputs.find(({ gate }) => gate === `crashed`)
  if (crashed)
    return { gate: `crashed`, cause: crashed.cause, reloading: false }
  if (current.gate === `ready`) return current
  const failed = inputs.find(({ gate }) => gate === `error`)
  if (current.gate === `error` && !current.reloading) return current
  if (failed) return { gate: `error`, cause: failed.cause, reloading: false }
  if (inputs.every(({ gate }) => gate === `ready`))
    return { gate: `ready`, cause: null, reloading: false }
  return current
}

function deriveQueries(shape: Shape, model: Model): void {
  const gates = (names: ReadonlyArray<SourceName>) =>
    names.map((name) => model.sources[name])
  const ended: GateModel = { gate: `cleaned-up`, cause: null, reloading: false }
  if (model.innerEnded) model.inner = ended
  if (model.queryEnded) {
    model.query = shape === `pooled-nested` ? model.inner : ended
    if (shape === `nested` && !model.innerEnded)
      model.inner = deriveGate(model.inner, gates([`A`]))
    return
  }
  if (shape === `nested`) {
    if (!model.innerEnded) model.inner = deriveGate(model.inner, gates([`A`]))
    model.query = deriveGate(model.query, [model.inner, model.sources.B])
  } else if (shape === `pooled-nested`) {
    // A pooled view has no gate of its own: it shows its source's.
    model.inner = deriveGate(model.inner, gates([`A`]))
    model.query = model.inner
  } else {
    model.query = deriveGate(model.query, gates(shapeSources[shape]))
  }
}

/**
 * A step's outcome: `throws` when the contract forbids it, and `duplicate`
 * when it is a blind insert of a key the baseline holds, which throws
 * `DuplicateKeySyncError` in particular.
 */
type Outcome = `ok` | `throws` | `duplicate`

/** Apply a step and return its outcome. */
function applyModel(shape: Shape, model: Model, step: Step): Outcome {
  if (step.kind === `restart`) {
    // A retired run's cleanup still pending stays pending.
    const { A, B } = model.sources
    Object.assign(model, freshModel())
    model.sources.A.retiredCleanup = A.retiredCleanup
    model.sources.B.retiredCleanup = B.retiredCleanup
    return `ok`
  }
  if (step.kind === `effect`) {
    // An Effect created while A's cleanup is pending cannot read A: it ends
    // through onSourceError. Over a cleaned-up A, the new Effect's
    // subscription starts A's next sync run.
    if (model.sources.A.cleaning) {
      model.effect = { live: false, gate: false, errors: 1 }
      return `ok`
    }
    if (model.sources.A.gate === `cleaned-up`) restartSource(model.sources.A)
    model.effect = { live: true, gate: false, errors: 0 }
    deriveEffect(model)
    return `ok`
  }
  if (step.kind === `cleanup-hold` || step.kind === `cleanup-settle`) {
    applyCleanup(shape, model, step.kind, step.source)
    return `ok`
  }
  if (step.kind === `cleanup-reload`) {
    // A cleanup still pending, or a source the shape does not read, takes
    // no part. Otherwise the cleanup settles, the first reload starts a
    // fresh run, and the second reloads it. Work of the cleaned-up run,
    // such as its reload's open transaction, decides nothing for them.
    const source = model.sources[step.source]
    if (!shapeSources[shape].includes(step.source) || source.cleaning)
      return `ok`
    applyCleanup(shape, model, `cleanup-hold`, step.source)
    applyCleanup(shape, model, `cleanup-settle`, step.source)
    for (let reloads = 0; reloads < 2; reloads++)
      applySourceStep(model, source, step.source, { kind: `reload` })
    deriveQueries(shape, model)
    deriveEffect(model)
    return `ok`
  }
  if (step.kind === `cleanup-during-reload`) {
    // The reload, then an ordinary cascade cleanup (see "Cleanup during a
    // reload"). The reload's own outcome stands: it rejects on a crashed
    // Collection or one still cleaning up, and the cleanup then cleans up
    // the crashed one or returns the pending one.
    if (!shapeSources[shape].includes(step.source)) return `ok`
    const source = model.sources[step.source]
    const pending = source.cleaning
    const { outcome } = applySourceStep(model, source, step.source, {
      kind: `reload`,
    })
    if (pending) return outcome
    applyCleanup(shape, model, `cleanup-hold`, step.source)
    applyCleanup(shape, model, `cleanup-settle`, step.source)
    deriveEffect(model)
    return outcome
  }
  if (step.kind === `reload-query`) {
    // A pooled view has no reload of its own.
    if (shape === `pooled-nested`) return `ok`
    if (model.queryEnded) {
      // It reloads every Collection below it that shows an error, then
      // starts once those reloads succeed; a crashed one rejects, so it does
      // not start.
      const stopped = shapeSources[shape].filter((name) => {
        const source = model.sources[name]
        return (
          source.gate === `error` ||
          source.gate === `crashed` ||
          source.stopped !== null
        )
      })
      if (stopped.length === 0) {
        restartEndedQuery(shape, model)
        return `ok`
      }
      // The reloads run together: a crashed or cleaning one rejects, and
      // the query then does not start, but the others still reload.
      const rejects = stopped.filter(
        (name) =>
          model.sources[name].gate === `crashed` ||
          model.sources[name].cleaning,
      )
      const reloaded = stopped.filter((name) => !rejects.includes(name))
      for (const name of reloaded) {
        const source = model.sources[name]
        if (source.reloading) continue
        source.reloading = true
        source.open = null
      }
      // A nested query reloads its inner query too, which reloads A, then
      // itself. An inner query the cascade ended is a Collection below the
      // query that shows A's error, so it is one of the reloads that run
      // together: once A reloads, it starts, as any Collection's reload
      // starts a cleaned-up one, also when another reload rejects and the
      // outer query then does not start.
      const waits = new Set<SourceName | `inner`>(reloaded)
      const viaInner = model.innerEnded
        ? reloaded.includes(`A`)
        : model.inner.gate === `error` && !rejects.includes(`A`)
      if (shape === `nested` && viaInner) {
        model.selfReloads.push({
          target: `inner`,
          waits: new Set(reloaded.includes(`A`) ? [`A`] : []),
          failed: false,
        })
        waits.delete(`A`)
        waits.add(`inner`)
      }
      model.selfReloads.push({
        target: `start`,
        waits,
        failed: rejects.length > 0,
      })
      settleSelfReloads(shape, model)
      return `ok`
    }
    if (model.query.gate === `crashed`) return `throws`
    // The query reloads every Collection below it that shows an error,
    // through any nested live query; a reload in flight keeps its run.
    const reloaded = shapeSources[shape].filter((name) => {
      const source = model.sources[name]
      return source.gate === `error` || source.stopped !== null
    })
    for (const name of reloaded) {
      const source = model.sources[name]
      if (source.reloading) continue
      source.reloading = true
      source.open = null
    }
    if (shape === `nested`) {
      // The outer query reloads the inner query when A shows an error; the
      // inner query reloads A, then itself.
      const viaInner = reloaded.includes(`A`) || model.inner.gate === `error`
      if (viaInner)
        model.selfReloads.push({
          target: `inner`,
          waits: new Set(reloaded.includes(`A`) ? [`A`] : []),
          failed: false,
        })
      model.selfReloads.push({
        target: `query`,
        waits: new Set([
          ...reloaded.filter((name) => name !== `A`),
          ...(viaInner ? [`inner` as const] : []),
        ]),
        failed: false,
      })
    } else {
      model.selfReloads.push({
        target: `query`,
        waits: new Set(reloaded),
        failed: false,
      })
    }
    deriveQueries(shape, model)
    settleSelfReloads(shape, model)
    deriveEffect(model)
    return `ok`
  }
  // A step on a source this shape does not read has no effect.
  if (!shapeSources[shape].includes(step.source)) return `ok`
  const { outcome, settles } = applySourceStep(
    model,
    model.sources[step.source],
    step.source,
    // The cleanup steps returned above; TypeScript does not narrow their
    // two-valued kind.
    step as Extract<Step, SourceAction>,
  )
  deriveQueries(shape, model)
  if (settles) settleSelfReloads(shape, model)
  deriveEffect(model)
  return outcome
}

// A source action without the Collection it acts on.
type SourceAction =
  | { kind: SourceStepKind }
  | CauseStep
  | { kind: `write`; key: RowKey; untagged?: boolean; insert?: boolean }
  | { kind: `commit` }
  | { kind: `truncate`; markReady?: boolean }

/**
 * The source layer: one sync adapter call (or crash, or reload) on one
 * Collection. Every grammar in this file drives its Collections through it,
 * so a law about a Collection's status, node, reload, or rows is written
 * once. `label` names the Collection in its problem messages. `settles` is
 * false when the call changed only a retired or crashed run, so a query's
 * pending reload has nothing new to settle.
 */
function applySourceStep(
  counter: { serial: number },
  source: SourceModel,
  label: string,
  step: SourceAction,
): { outcome: Outcome; settles: boolean } {
  let outcome: Outcome = `ok`
  // After a crash, status calls do nothing and a reload rejects. After
  // fail(), adapter calls throw until a reload starts a new sync run.
  const stopped =
    !source.reloading && (source.gate === `error` || source.stopped !== null)
  // While cleanup is pending, and after it, the retired run's calls do
  // nothing. A reload is a start: it rejects during cleanup or on a crash,
  // and after cleanup it starts a fresh sync run. A crash still applies:
  // only cleanup leaves it, so a crash during cleanup ends when cleanup
  // settles.
  if (source.retired) {
    const crashCause =
      step.kind === `crash`
        ? `${label} crashed`
        : step.kind === `retired-cleanup-rejects` && source.retiredCleanup
          ? `${label} cleanup failed`
          : null
    if (step.kind === `retired-cleanup-rejects`) source.retiredCleanup = false
    if (crashCause) {
      // A crash keeps the first cause.
      if (source.gate !== `crashed`) {
        source.gate = `crashed`
        source.cause = crashCause
      }
    } else if (isReload(step.kind)) {
      if (source.cleaning || source.gate === `crashed`)
        return { outcome: `throws`, settles: false }
      restartSource(source)
      // The fresh run marks ready inside sync().
      if (step.kind === `reload-ready-throws`) {
        markSourceReady(source)
        return { outcome: `ok`, settles: true }
      }
    }
    return { outcome: `ok`, settles: false }
  }
  if (step.kind !== `crash` && source.gate === `crashed`) {
    // A crash ends the status calls. Data the run commits still applies:
    // closure keeps accepted sync obligations, such as the confirmation of
    // a write admitted before it (the IndexedDB retirement oracle owns that
    // law).
    if (step.kind === `write`) outcome = writeRow(counter, source, step)
    if (step.kind === `snapshot`)
      source.open ??= { writes: new Map(), truncate: true }
    if (step.kind === `commit`) commitOpen(source)
    if (step.kind === `cancel`) cancelOpen(source)
    if (step.kind === `truncate`) {
      const open = openTransaction(source)
      open.writes = new Map()
      open.truncate = true
    }
    if (step.kind === `retired-cleanup-rejects`) source.retiredCleanup = false
    return { outcome: isReload(step.kind) ? `throws` : outcome, settles: false }
  }
  switch (step.kind) {
    case `ready`:
      // During a first load or a reload, the run writes row 1 and commits
      // before markReady(), as a first load does.
      if (source.gate === `loading` || source.reloading) {
        openTransaction(source).writes.set(1, ++counter.serial)
        commitOpen(source)
      }
      markSourceReady(source)
      break
    case `mark-ready`:
      markSourceReady(source)
      break
    case `write`:
      outcome = writeRow(counter, source, step)
      break
    case `snapshot`:
      // The adapter declares that the transaction carries every row, so its
      // commit replaces them, at any time (maintainer decision). It does not
      // mark the Collection ready.
      source.open ??= { writes: new Map(), truncate: true }
      break
    case `commit`:
      commitOpen(source)
      break
    case `truncate`: {
      const open = openTransaction(source)
      open.writes = new Map()
      open.truncate = true
      // By default the truncate's commit also marks the Collection ready.
      open.marksReady = step.markReady !== false
      break
    }
    case `reload`:
    case `reload-cleanup-held`:
      // Everything visible stays until the new run commits or fails. The
      // retired run's open transaction is dropped.
      if (!source.reloading) {
        source.reloading = true
        source.open = null
        if (step.kind === `reload-cleanup-held`) source.retiredCleanup = true
      }
      break
    case `reload-ready-throws`:
      // A reload in flight returns its promise and starts no run. Otherwise
      // the new run marks ready inside sync().
      if (source.reloading) break
      source.reloading = true
      source.open = null
      markSourceReady(source)
      break
    case `retired-cleanup-rejects`:
      // The retired run's cleanup rejecting breaks the adapter contract,
      // whenever it settles: the Collection crashes, and a reload in flight
      // ends with it.
      if (!source.retiredCleanup) break
      source.retiredCleanup = false
      crashSource(source, `${label} cleanup failed`)
      break
    case `cancel`: {
      cancelOpen(source)
      break
    }
    case `reload-cleanup-fails`:
      // A reload in flight returns its promise and retires nothing.
      if (source.reloading) break
      // The retired run's cleanup rejecting breaks the adapter contract:
      // the Collection crashes and the reload ends with it. The reload
      // already dropped the retired run's open transaction.
      source.open = null
      source.gate = `crashed`
      source.cause = `${label} cleanup failed`
      source.failures = []
      source.stopped = null
      source.reloading = false
      break
    case `fail`:
      // Before Collection readiness the first load fails; after it, the
      // rows stay and the node shows the error. A second fail() in the run
      // changes nothing.
      if (stopped) break
      // A reload that fails before it completes keeps the rows. Its open
      // transaction stays as the adapter began it.
      if (source.gate !== `ready`) {
        source.gate = `error`
        source.cause = `${label} gave up`
        source.reloading = false
      } else {
        source.reloading = false
        source.failures = []
        source.stopped = {
          message: `${label} gave up`,
          serial: ++counter.serial,
        }
      }
      break
    case `report`:
      if (stopped || source.gate !== `ready`) outcome = `throws`
      else {
        const listed = chosenFailure(source.failures, step)
        // A reload's new run that reports starts its own frame; the
        // retired run's failures leave with that run.
        if (source.reloading && !source.failureFromReload) source.failures = []
        // A value the frame still lists is that same open failure: it keeps
        // its place and its `at` (maintainer decision).
        if (!listed || !source.failures.includes(listed))
          source.failures.push({
            message: `${label} problem`,
            serial: ++counter.serial,
          })
        source.failureFromReload = source.reloading
      }
      break
    case `healthy`:
      if (stopped || source.gate !== `ready`) outcome = `throws`
      else if (!(`cause` in step)) {
        source.failures = []
        source.failureFromReload = false
      } else {
        // Only the failure whose cause is the value leaves; a value the
        // frame does not list changes nothing (maintainer decision).
        const listed = chosenFailure(source.failures, step)
        source.failures = source.failures.filter(
          (failure) => failure !== listed,
        )
        if (source.failures.length === 0) source.failureFromReload = false
      }
      break
    case `crash`:
      crashSource(source, `${label} crashed`)
      break
  }
  return { outcome, settles: true }
}

// The listed failure a step's error value is, if any (see `CauseChoice`).
// The model and the driver both read it from the frame before the step.
function chosenFailure(
  frame: ReadonlyArray<Failure>,
  step: SourceAction,
): Failure | undefined {
  return `cause` in step && typeof step.cause === `number`
    ? frame[step.cause % frame.length]
    : undefined
}

function sameFailures(
  a: ReadonlyArray<Failure>,
  b: ReadonlyArray<Failure>,
): boolean {
  return a.length === b.length && a.every((failure, i) => failure === b[i])
}

// markReady() of the current sync run. During a reload it completes the
// reload and keeps the rows: without a snapshot, the new run's writes applied
// on them. A run's markReady() after its fail(), or once it is ready, does
// nothing (maintainer decision).
function markSourceReady(source: SourceModel): void {
  if (source.reloading) completeReload(source)
  else if (source.gate === `loading`) source.gate = `ready`
}

// A load of an on-demand Collection that succeeds is one sync transaction of
// the rows it loaded, keyed here by the demand key they serve. As every
// unmarked transaction, it applies on the rows the Collection holds, during
// a reload too.
function commitLoad(
  counter: { serial: number },
  source: SourceModel,
  keys: Iterable<number>,
): void {
  const open = openTransaction(source)
  for (const key of keys) open.writes.set(key, ++counter.serial)
  commitOpen(source)
}

// A reloaded Collection settles when its new run commits (ready) or fails.
// Once a query's reload has nothing left to wait for, it reloads the query
// itself if it still shows its failed first load.
function settleSelfReloads(shape: Shape, model: Model): void {
  let progressed = true
  while (progressed) {
    progressed = false
    for (const pending of [...model.selfReloads]) {
      for (const wait of [...pending.waits]) {
        const settled =
          wait === `inner`
            ? !model.selfReloads.some((other) => other.target === `inner`)
            : !model.sources[wait].reloading
        if (!settled) continue
        pending.waits.delete(wait)
        const gate =
          wait === `inner` ? model.inner.gate : model.sources[wait].gate
        const stopped = wait !== `inner` && model.sources[wait].stopped
        if (gate !== `ready` || stopped) pending.failed = true
      }
      if (pending.waits.size > 0) continue
      model.selfReloads.splice(model.selfReloads.indexOf(pending), 1)
      progressed = true
      if (pending.target === `start`) {
        if (!pending.failed && model.queryEnded) restartEndedQuery(shape, model)
        continue
      }
      // The reload of an inner query a cascade ended starts it once A
      // reloaded.
      if (pending.target === `inner` && model.innerEnded) {
        if (pending.failed) continue
        model.innerEnded = false
        model.inner = startQuery(model, [`A`])
        deriveQueries(shape, model)
        continue
      }
      const current = model[pending.target]
      if (pending.failed || current.gate !== `error`) continue
      // The restarted run fails at once on an input that still failed, and
      // is ready at once when every input is ready.
      const inputs =
        pending.target === `inner`
          ? [model.sources.A]
          : shape === `nested`
            ? [model.inner, model.sources.B]
            : shapeSources[shape].map((name) => model.sources[name])
      const failedInput = inputs.find(
        ({ gate }) => gate === `error` || gate === `crashed`,
      )
      model[pending.target] = failedInput
        ? { gate: `error`, cause: failedInput.cause, reloading: false }
        : inputs.every(({ gate }) => gate === `ready`)
          ? { gate: `ready`, cause: null, reloading: false }
          : { gate: `error`, cause: current.cause, reloading: true }
      deriveQueries(shape, model)
    }
  }
}

// A problem's message says which cause the node shows; `serial` (identity
// only) says which report. `errors` is the problem's frame, oldest first:
// each failure's message and, when the driver reported its cause, that
// report's serial (see `reportedSerials`). The problem shows the newest.
type ExpectedFailure = { message: string; cause?: number }
type ExpectedProblem = null | {
  message: string
  serial?: number
  errors: Array<ExpectedFailure>
}
// A status cause (a failed first load or a crash) is one failure: its frame
// is the sync run, and nothing adds to it.
function statusCause(message: string): NonNullable<ExpectedProblem> {
  return { message, errors: [{ message }] }
}
// The newest failure of a frame shows, and the frame lists them all.
function framed(
  frame: ReadonlyArray<Failure>,
  identity: boolean,
): ExpectedProblem {
  const newest = frame.at(-1)
  return newest
    ? {
        message: newest.message,
        ...(identity ? { serial: newest.serial } : {}),
        errors: frame.map(({ message, serial }) => ({
          message,
          cause: serial,
        })),
      }
    : null
}
type ExpectedNode = {
  alias: string
  kind: `source` | `live-query` | `include`
  status: Gate
  hasErrors: boolean
  failureReason: ExpectedProblem
  error: ExpectedProblem
  reloading: boolean
  sources: Array<ExpectedNode>
}

// `identity` adds each problem's serial, which the public tree does not show
// but which decides whether a node is new.
function sourceNode(
  alias: string,
  source: SourceModel,
  identity: boolean,
  kind: ExpectedNode[`kind`] = `source`,
): ExpectedNode {
  // fail() after readiness is once per sync run, so its frame is one
  // failure.
  const error =
    source.gate === `error` || source.gate === `crashed`
      ? statusCause(source.cause!)
      : framed(source.stopped ? [source.stopped] : [], identity)
  const failureReason = error ? null : framed(source.failures, identity)
  return {
    alias,
    kind,
    status: source.gate,
    hasErrors: error !== null || failureReason !== null,
    failureReason,
    error,
    reloading: source.reloading,
    sources: [],
  }
}

function queryNode(
  alias: string,
  { gate, cause, reloading }: GateModel,
  sources: Array<ExpectedNode>,
): ExpectedNode {
  const error =
    gate === `error` || gate === `crashed` ? statusCause(cause!) : null
  return {
    alias,
    kind: `live-query`,
    status: gate,
    hasErrors: error !== null || sources.some((node) => node.hasErrors),
    failureReason: null,
    error,
    reloading,
    sources,
  }
}

// `findProblems` lists, in tree order, the nodes whose own facts show a
// problem; a node whose problems are all below it is skipped.
type ProblemSummary = [alias: string, message: string]
function expectedProblems(node: ExpectedNode): Array<ProblemSummary> {
  const own = (node.error ?? node.failureReason)?.message ?? null
  return [
    ...(own ? [[node.alias, own] as ProblemSummary] : []),
    ...node.sources.flatMap(expectedProblems),
  ]
}
function problemOf(node: HealthNode): ProblemSummary {
  return [
    node.alias,
    (node.error ?? node.failureReason)!.message
      .replace(cleanupPrefix, ``)
      .replace(cleanedUnderQueryMessage, cleanedUnderQuery),
  ]
}

function expectedTree(
  shape: Shape,
  model: Model,
  identity = false,
): ExpectedNode {
  const { A, B } = model.sources
  const source = (alias: string, name: SourceModel) =>
    sourceNode(alias, name, identity)
  switch (shape) {
    case `direct`:
      return queryNode(`root`, model.query, [source(`a`, A)])
    case `join`:
      return queryNode(`root`, model.query, [source(`a`, A), source(`b`, B)])
    case `self-join`:
      return queryNode(`root`, model.query, [
        source(`first`, A),
        source(`second`, A),
      ])
    case `nested`:
      return queryNode(`root`, model.query, [
        queryNode(`inner`, model.inner, [source(`a`, A)]),
        source(`b`, B),
      ])
    case `include`:
      // The include node shows its source; per-row child Collections are not
      // in the tree.
      return queryNode(`root`, model.query, [
        source(`b`, B),
        sourceNode(`a`, A, identity, `include`),
      ])
    case `pooled-nested`:
      // The view's node shows its source's gate, and the source's subtree
      // continues through the nested live query.
      return queryNode(`root`, model.query, [
        queryNode(`inner`, model.inner, [source(`a`, A)]),
      ])
  }
}

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------

function liveQuery(query: Collection<any, any>, inner?: Collection<any, any>) {
  return {
    query,
    inner,
    start: () => void query.preload().catch(() => undefined),
    size: () => query.size,
  }
}

type LiveQueryResult<TQuery extends QueryBuilder<any>> = Collection<
  RootQueryResult<ExtractContext<TQuery>>,
  string | number
>
// Builds one live-query Collection on the path `construction` names. A client
// path gives the Collection a fresh ID, so every history owns its own. Every
// path returns the same Collection type for the query.
// For a query type still generic here, TypeScript cannot choose an overload of
// `createCollection` or `collectionOptions`; at a call site with a concrete
// query both infer the standalone path's Collection type.
function liveQueryCollection<TQuery extends QueryBuilder<any>>(
  construction: Construction,
  client: DbClient,
  query: RootQueryFn<TQuery>,
): LiveQueryResult<TQuery> {
  if (construction === `standalone`) return createLiveQueryCollection({ query })
  if (construction === `options`)
    return createCollection(
      liveQueryCollectionOptions({ query }) as never,
    ) as unknown as LiveQueryResult<TQuery>
  if (construction === `replaced-utils`)
    return createCollection({
      ...liveQueryCollectionOptions({ query }),
      utils: { replaced: () => true },
    } as never) as unknown as LiveQueryResult<TQuery>
  const id = `health-oracle-query-${Math.random().toString(36).slice(2)}`
  return client.collection(
    collectionOptions(
      id,
      () => liveQueryCollectionOptions({ id, query }) as never,
    ),
  ) as unknown as LiveQueryResult<TQuery>
}

function buildQuery(
  shape: Shape,
  A: Collection<Row, number>,
  B: Collection<Row, number>,
  construction: Constructions,
): Subject {
  const client = new DbClient()
  const outer = <TQuery extends QueryBuilder<any>>(
    query: RootQueryFn<TQuery>,
  ) => liveQueryCollection(construction.query, client, query)
  const nested = () =>
    liveQueryCollection(construction.inner, client, (q) => q.from({ a: A }))
  switch (shape) {
    case `direct`:
      return liveQuery(outer((q) => q.from({ a: A })))
    case `join`:
      return liveQuery(
        outer((q) =>
          q.from({ a: A }).join({ b: B }, ({ a, b }) => eq(a.id, b.id)),
        ),
      )
    case `self-join`:
      return liveQuery(
        outer((q) =>
          q
            .from({ first: A })
            .join({ second: A }, ({ first, second }) =>
              eq(first.id, second.id),
            ),
        ),
      )
    case `nested`: {
      const inner = nested()
      return liveQuery(
        outer((q) =>
          q
            .from({ inner })
            .join({ b: B }, ({ inner: row, b }) => eq(row.id, b.id)),
        ),
        inner,
      )
    }
    case `include`:
      // An included subquery materializes one child Collection per parent row.
      return liveQuery(
        outer((q) =>
          q.from({ b: B }).select(({ b }) => ({
            id: b.id,
            items: include(
              q.from({ a: A }).where(({ a }) => eq(a.parentId, b.id)),
            ),
          })),
        ),
      )
    case `pooled-nested`: {
      const inner = nested()
      const view = createPooledLiveQuery(
        new Query()
          .from({ inner })
          .where(({ inner: row }) =>
            eq(row.parentId, 1),
          ) as unknown as Parameters<typeof createPooledLiveQuery>[0],
      ) as unknown as PooledView
      let subscription: { unsubscribe: () => void } | undefined
      return {
        query: view,
        inner,
        start: () => {
          subscription?.unsubscribe()
          subscription = view.subscribeChanges(() => {})
        },
        size: () => [...view.entries()].length,
      }
    }
  }
}

// The public tree, projected onto the fields the model owns.
// A failed adapter cleanup reaches the node as a SyncCleanupError, whose
// message names the Collection; the model knows only the adapter's message.
const cleanupPrefix = /^Collection ".*" sync cleanup function threw an error: /
// The message names the Collection and the query; the model names the case.
const cleanedUnderQueryMessage =
  /^Source collection '.*' was manually cleaned up while live query '.*' depends on it\..*$/s

// The model's serial of each cause the main grammar's driver reported
// through `reportError()` or `fail()`, so the projection can say which
// report each listed failure is: the same object, not only the same message.
const reportedSerials = new WeakMap<object, number>()
const projectedCauseNotNewest = `the problem does not show its newest failure`

function project(node: HealthNode): ExpectedNode {
  const message = (text: string) =>
    text
      .replace(cleanupPrefix, ``)
      .replace(cleanedUnderQueryMessage, cleanedUnderQuery)
  // A problem shows its newest failure: its `message`, `cause`, and `at` are
  // the last listed failure's, and the list is oldest first. A problem that
  // breaks this projects a message no model predicts.
  const problem = (info: HealthNode[`error`]): ExpectedProblem => {
    if (!info) return null
    const newest = info.errors.at(-1)
    const showsNewest =
      newest !== undefined &&
      newest.message === info.message &&
      newest.cause === info.cause &&
      newest.at === info.at &&
      info.errors.every(
        (failure, index) =>
          index === 0 || info.errors[index - 1]!.at <= failure.at,
      )
    return {
      message: showsNewest ? message(info.message) : projectedCauseNotNewest,
      errors: info.errors.map((failure) => ({
        message: message(failure.message),
        cause:
          typeof failure.cause === `object` && failure.cause !== null
            ? reportedSerials.get(failure.cause)
            : undefined,
      })),
    }
  }
  return {
    alias: node.alias,
    kind: node.kind,
    status: node.status as Gate,
    hasErrors: node.hasErrors,
    failureReason: problem(node.failureReason),
    error: problem(node.error),
    reloading: node.reloading,
    sources: node.sources.map(project),
  }
}

// A node whose expected facts did not change is the same object; a node whose
// facts changed is a new object, and so is every node above it.
function expectIdentity(
  previous: HealthNode,
  next: HealthNode,
  before: ExpectedNode,
  after: ExpectedNode,
  label: string,
): void {
  const changed = JSON.stringify(before) !== JSON.stringify(after)
  oracleAssertion(`expectIdentity:1599`, () =>
    expect(previous === next, `${label}: ${after.alias} identity`).toBe(
      !changed,
    ),
  )
  if (!changed) return
  after.sources.forEach((source, index) =>
    expectIdentity(
      previous.sources[index]!,
      next.sources[index]!,
      before.sources[index]!,
      source,
      label,
    ),
  )
}

// A diffing adapter writes an insert for a key missing from its baseline and
// an update for a key it has, so a wrong baseline throws or loses rows.
function writeDiffing(
  params: SyncParams,
  key: number,
  tag: number,
  untagged = false,
): void {
  const known = new Map(params.collection._state.acceptedSyncedEntries())
  params.write({
    type: known.has(key) ? `update` : `insert`,
    value: untagged
      ? { id: key, parentId: key }
      : { id: key, parentId: key, tag },
  })
}

function sortedTags(rows: Rows): Array<[number, number]> {
  return [...rows].sort(([a], [b]) => a - b)
}

function tagsOf(rows: ReadonlyArray<Row>): Array<[number, number]> {
  return sortedTags(new Map(rows.map((row) => [row.id, row.tag ?? 0])))
}

// The rows a ready query shows. `join()` is a left join, so a join keeps
// every row of its left side; an include shows its parent rows, and the
// pooled view keeps rows whose parentId is 1.
function expectedQuerySize(shape: Shape, model: Model): number {
  const { A, B } = model.sources
  switch (shape) {
    case `direct`:
    case `self-join`:
    case `join`:
    case `nested`:
      return A.rows.size
    case `include`:
      return B.rows.size
    case `pooled-nested`:
      return A.rows.has(1) ? 1 : 0
  }
}

// A history that hangs fails as a counterexample, not as a test timeout.
async function withDeadline(work: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`history did not settle within 10 s`)),
          10_000,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// The driver of a cleanup during a reload (see "Cleanup during a reload").
// `listen` registers the app's listeners for one notification and returns
// their stop functions; the first notification while `reload()` runs calls
// `clean`. A reload that made none is followed at once by `clean`, so every
// history ends with the same cleanup. `notified` says which of the two ran.
type CleanupDuringReload = {
  notified: boolean
  // The Collection's node showed `reloading` when the cleanup started.
  reloadingAtCleanup: boolean
  reload: Promise<void>
  cleanup: Promise<void>
}
function reloadWithCleanup(
  collection: Collection<Row, number>,
  listen: (notice: () => void) => Array<() => void>,
  clean: () => Promise<void>,
): CleanupDuringReload {
  let cleanup: Promise<void> | undefined
  let reloadingAtCleanup = false
  let reloading = true
  const run = () => {
    if (cleanup) return
    reloadingAtCleanup = collection.health.reloading
    cleanup = clean()
    void cleanup.catch(() => undefined)
  }
  const stops = listen(() => {
    if (reloading) run()
  })
  let reload: Promise<void>
  try {
    reload = collection.reload()
  } finally {
    reloading = false
    for (const stop of stops) stop()
  }
  void reload.catch(() => undefined)
  const notified = cleanup !== undefined
  run()
  return { notified, reloadingAtCleanup, reload, cleanup: cleanup! }
}

// The reload settles by the checkpoint, as a cleaned-up reload does
// elsewhere: one still in flight when the cleanup started rejects. (A reload
// that completed, or rejected, before it keeps that outcome.)
async function expectReloadEnded(
  ended: CleanupDuringReload,
  label: string,
): Promise<void> {
  let outcome: `pending` | `resolved` | `rejected` = `pending`
  ended.reload.then(
    () => (outcome = `resolved`),
    () => (outcome = `rejected`),
  )
  await flushPromises()
  oracleAssertion(`expectReloadEnded:1728`, () =>
    expect(outcome, `${label}: the reload settles`).not.toBe(`pending`),
  )
  if (ended.reloadingAtCleanup)
    oracleAssertion(`expectReloadEnded:1730`, () =>
      expect(outcome, `${label}: the cleaned-up reload rejects`).toBe(
        `rejected`,
      ),
    )
}

// The states the main grammar's later laws depend on (ORC-015). Only the
// generated property records them.
const historyReachStates = [
  `direct subscriber during a reload`,
  `reload ends before its first commit`,
  `untagged insert of a kept row`,
  `retired cleanup rejects after a fresh start`,
  `cleanup and reload during a reload's open transaction`,
  `write applies on the kept rows during a reload`,
  `snapshot replaces the rows during a reload`,
  `snapshot outside a reload`,
  `reload completes at markReady without a snapshot`,
  `markReady after fail`,
  `markReady on a ready run`,
  `ready callback throws during a reload`,
  `reload's insert of a kept row throws`,
  `fail on a stopped source`,
  `cleanup from the Collection's health:change during a reload`,
  `cleanup from the query's health:change during a reload`,
  `fresh run commits after a cleanup during a reload`,
  `report adds a failure to an open frame`,
  `reload's new run reports over the retired run's frame`,
  `failure frame clears with failures listed`,
  `report repeats a listed failure`,
  `healthy removes one failure of several`,
  `healthy removes the last listed failure`,
  `healthy names an unlisted value while failures are listed`,
  `an inner query's ready batch makes the query ready`,
  `an inner query's ready batch completes the query's own reload`,
] as const
// The states in which a tree that lost its sources would hide a source's
// problem from the query's reader: the problem shows below a live-query
// Collection that the driver built on one of the other public paths. The
// main structural property declares them in `states`, so its constructed
// histories enter them in every campaign.
const constructionReachStates = {
  options: `a source problem below a live-query Collection built from its options`,
  'replaced-utils': `a source problem below a live-query Collection built from its options with replaced utils`,
  client: `a source problem below a live-query Collection built by DbClient.collection()`,
} as const
type ConstructionReachState =
  (typeof constructionReachStates)[keyof typeof constructionReachStates]
const declaredConstructionStates = new Set<string>(
  Object.values(constructionReachStates),
)
// Registration counts each state once per history, as the old campaign gate
// did. The driver still decides reach at its original observation checkpoint.
function healthHistoryReach<TState extends string>(
  counts: Map<TState, number>,
  observe: (checkpoint: string, value: unknown) => void,
  fixed?: Set<TState>,
): { reach: (state: TState | ConstructionReachState) => void } {
  const entered = new Set<TState>()
  return {
    reach(declared) {
      // The framework gates a declared state through its constructed
      // histories, so these counts leave it out.
      if (declaredConstructionStates.has(declared)) {
        observe(`reach`, declared)
        return
      }
      const state = declared as TState
      if (!counts.has(state))
        throw new Error(`undeclared source-health state: ${state}`)
      observe(`reach`, state)
      fixed?.add(state)
      if (entered.has(state)) return
      entered.add(state)
      counts.set(state, counts.get(state)! + 1)
    },
  }
}
function assertHealthReach<TState extends string>(
  property: string,
  counts: Map<TState, number>,
  fixed?: Set<TState>,
): void {
  if (oracleReplayRequested()) return
  for (const [state, count] of counts) {
    expect(
      count,
      `${property}: ${state} history minimum`,
    ).toBeGreaterThanOrEqual(1)
    if (fixed)
      expect(
        fixed.has(state),
        `${property}: fixed examples reach ${state}`,
      ).toBe(true)
  }
}

// The paths, other than `createLiveQueryCollection`, of the live-query
// Collections above a source or include node that shows a problem in the
// expected tree. A live-query node that a nested query sits below counts for
// every problem in its subtree.
function problemConstructions(
  shape: Shape,
  construction: Constructions,
  tree: ExpectedNode,
): Set<keyof typeof constructionReachStates> {
  const found = new Set<keyof typeof constructionReachStates>()
  const visit = (node: ExpectedNode, above: ReadonlyArray<Construction>) => {
    for (const child of node.sources) {
      if (child.kind === `live-query`)
        visit(child, [...above, construction.inner])
      else if (child.hasErrors)
        for (const path of above) if (path !== `standalone`) found.add(path)
    }
  }
  // The pooled shape's root is a pooled view, not a live-query Collection.
  visit(tree, shape === `pooled-nested` ? [] : [construction.query])
  return found
}

type HistoryReach = {
  reach: (
    state: (typeof historyReachStates)[number] | ConstructionReachState,
  ) => void
}

async function runHistory(
  shape: Shape,
  steps: ReadonlyArray<Step>,
  directSubscribers = true,
  reach?: HistoryReach,
  construction: Constructions = standaloneConstructions,
): Promise<void> {
  const sources = { A: createSource(`A`), B: createSource(`B`) }
  const { query, inner, start, size } = buildQuery(
    shape,
    sources.A.collection,
    sources.B.collection,
    construction,
  )
  const model = freshModel()
  // A pooled view ends for good when its source is cleaned up, and a later
  // mount gets a new view, so its histories do not restart.
  if (shape === `pooled-nested`) {
    steps = steps.filter(
      (step) =>
        step.kind !== `restart` &&
        step.kind !== `cleanup-hold` &&
        step.kind !== `cleanup-settle` &&
        step.kind !== `cleanup-reload` &&
        step.kind !== `cleanup-during-reload`,
    )
  }
  // Each event, with the status announced so far, the tree read then, and
  // the query's row count then.
  type Event = {
    kind: `status` | `health`
    announced: string
    status: string
    tree: ExpectedNode
    size: number
  }
  let events: Array<Event> = []
  let announced: string = query.status
  let stop = () => {}
  // The Effect over A, how often it reported a source error, and A's
  // listener count just before it was created.
  const pendingCleanups: Partial<Record<SourceName, Promise<void>>> = {}
  const settleCleanups = async () => {
    for (const name of [`A`, `B`] as const) {
      sources[name].settleCleanup()
      await pendingCleanups[name]
    }
  }
  let effect: ReturnType<typeof createEffect> | undefined
  let effectErrors: Array<Error> = []
  // A direct subscriber with the initial state, on each source the shape
  // reads. Within one Collection lifetime its applied rows are its
  // Collection's rows at every step, also while a reload is in flight or
  // after one fails. What a subscription that survives cleanup sees belongs
  // to the subscription lifecycle oracle, so the check stops at cleanup
  // start and a restart subscribes again.
  // A generated history may leave them out, so the query is then a source's
  // only subscriber.
  const mirrors = { A: new Map<number, number>(), B: new Map<number, number>() }
  const mirrored = { A: false, B: false }
  // Each error value the driver reported, by the model's serial of that
  // failure, so a later step can pass the same value again.
  const causes = new Map<number, Error>()
  // A restart happened while a retired run's cleanup was still pending.
  const freshSinceRetire = { A: false, B: false }
  // The source's last cleanup ran from a listener during a reload (reach).
  const cleanedDuringReload = { A: false, B: false }
  // The step's cleanup during a reload, checked at the checkpoint.
  let reloadCleanup: CleanupDuringReload | undefined
  const mirrorSubscriptions: Partial<
    Record<SourceName, { unsubscribe: () => void }>
  > = {}
  const mirrorSource = (name: SourceName) => {
    mirrorSubscriptions[name]?.unsubscribe()
    mirrors[name] = new Map()
    mirrored[name] = true
    mirrorSubscriptions[name] = sources[name].collection.subscribeChanges(
      (changes) => {
        for (const change of changes) {
          const key = change.key
          if (change.type === `delete`) mirrors[name].delete(key)
          else mirrors[name].set(key, (change.value as Row).tag ?? 0)
        }
      },
      { includeInitialState: true },
    )
  }
  const mirror = () => {
    if (!directSubscribers) return
    for (const name of shapeSources[shape]) mirrorSource(name)
  }
  mirror()
  let listenersBeforeEffect = 0
  const listenersOn = (collection: Collection<any, any>) =>
    [
      ...(
        collection as unknown as {
          _events: { listeners: Map<string, Map<unknown, unknown>> }
        }
      )._events.listeners.values(),
    ].reduce((sum, set) => sum + set.size, 0)
  const mountEffect = async () => {
    await effect?.dispose()
    listenersBeforeEffect = listenersOn(sources.A.collection)
    const errors: Array<Error> = []
    effectErrors = errors
    effect = createEffect({
      query: (q) => q.from({ row: sources.A.collection }),
      onBatch: () => {},
      onSourceError: (error) => errors.push(error),
    })
  }
  // Cleanup without subscribers drops event listeners, so each sync run
  // registers its own.
  const listen = () => {
    stop()
    announced = query.status
    const record = (kind: Event[`kind`]) => {
      if (kind === `status`) announced = query.status
      const tree = query.health
      events.push({
        kind,
        announced,
        status: tree.status,
        tree: project(tree),
        size: size(),
      })
    }
    const stopStatus = query.on(`status:change`, () => record(`status`))
    const stopHealth = query.on(`health:change`, () => record(`health`))
    stop = () => {
      stopStatus()
      stopHealth()
    }
  }
  const begin = () => {
    listen()
    start()
    void mountEffect()
  }
  const consoleError = console.error
  console.error = () => {}
  const host = captureHostRejections()
  const expectHostSettlement = () =>
    oracleAssertion(`source lifecycle host settlement`, () =>
      expect(
        host.errors,
        `root loads settle through receipts and health`,
      ).toEqual([]),
    )
  try {
    oracleAssertion(`runHistory:1931`, () =>
      expect(
        query.health,
        `${shape}: the query exposes a health tree`,
      ).toBeDefined(),
    )
    begin()
    await flushPromises()
    expectHostSettlement()
    let previous = query.health
    for (const [index, step] of steps.entries()) {
      const label = `step ${index} ${JSON.stringify(step)} on ${shape}`
      const before = expectedTree(shape, model, true)
      // The run's state before the step decides what the adapter does, as a
      // real adapter decides from its own state.
      const pre =
        `source` in step
          ? {
              loading:
                model.sources[step.source].gate === `loading` ||
                model.sources[step.source].reloading,
              open: model.sources[step.source].open !== null,
              retired:
                model.sources[step.source].cleaning ||
                model.sources[step.source].gate === `cleaned-up`,
              cleaning: model.sources[step.source].cleaning,
              // A cleanup waits for the adapter only when a sync run is
              // live: not while one is pending, after cleanup, or after a
              // crash that followed cleanup.
              cleanupWaits:
                !model.sources[step.source].cleaning &&
                model.sources[step.source].gate !== `cleaned-up` &&
                !model.sources[step.source].retired,
            }
          : undefined
      if (
        reach &&
        `source` in step &&
        shapeSources[shape].includes(step.source)
      ) {
        const source = model.sources[step.source]
        if (source.reloading && mirrored[step.source])
          reach.reach(`direct subscriber during a reload`)
        if (source.reloading && (step.kind === `fail` || step.kind === `crash`))
          reach.reach(`reload ends before its first commit`)
        if (
          step.kind === `write` &&
          step.untagged &&
          source.rows.has(step.key) &&
          !expectedBaseline(source).has(step.key)
        )
          reach.reach(`untagged insert of a kept row`)
        if (
          step.kind === `retired-cleanup-rejects` &&
          source.retiredCleanup &&
          freshSinceRetire[step.source]
        )
          reach.reach(`retired cleanup rejects after a fresh start`)
        if (
          step.kind === `cleanup-reload` &&
          source.reloading &&
          source.open &&
          !source.cleaning
        )
          reach.reach(`cleanup and reload during a reload's open transaction`)
        if (
          step.kind === `write` &&
          source.reloading &&
          !source.open?.truncate &&
          source.rows.size > 0
        )
          reach.reach(`write applies on the kept rows during a reload`)
        if (
          step.kind === `write` &&
          step.insert &&
          source.reloading &&
          expectedBaseline(source).has(step.key)
        )
          reach.reach(`reload's insert of a kept row throws`)
        if (step.kind === `snapshot` && !source.open && source.gate === `ready`)
          reach.reach(
            source.reloading
              ? `snapshot replaces the rows during a reload`
              : `snapshot outside a reload`,
          )
        if (
          (step.kind === `ready` || step.kind === `mark-ready`) &&
          source.reloading &&
          source.gate === `ready` &&
          !source.open?.truncate
        )
          reach.reach(`reload completes at markReady without a snapshot`)
        if (
          (step.kind === `ready` || step.kind === `mark-ready`) &&
          !source.reloading &&
          (source.gate === `error` || source.stopped !== null)
        )
          reach.reach(`markReady after fail`)
        if (
          step.kind === `mark-ready` &&
          !source.reloading &&
          source.gate === `ready` &&
          source.stopped === null
        )
          reach.reach(`markReady on a ready run`)
        if (
          step.kind === `fail` &&
          !source.reloading &&
          (source.gate === `error` || source.stopped !== null)
        )
          reach.reach(`fail on a stopped source`)
        const reports =
          step.kind === `report` &&
          source.gate === `ready` &&
          !source.stopped &&
          source.failures.length > 0
        if (reports && !source.reloading)
          reach.reach(`report adds a failure to an open frame`)
        if (reports && source.reloading && !source.failureFromReload)
          reach.reach(`reload's new run reports over the retired run's frame`)
        if (
          step.kind === `healthy` &&
          source.gate === `ready` &&
          !source.stopped &&
          source.failures.length > 1
        )
          reach.reach(`failure frame clears with failures listed`)
        // A step that names an error value, on a run that can report.
        const listed =
          `cause` in step &&
          source.gate === `ready` &&
          !source.stopped &&
          source.failures.length > 0
            ? step.cause
            : undefined
        if (
          step.kind === `report` &&
          typeof listed === `number` &&
          !(source.reloading && !source.failureFromReload)
        )
          reach.reach(`report repeats a listed failure`)
        if (step.kind === `healthy` && typeof listed === `number`)
          reach.reach(
            source.failures.length > 1
              ? `healthy removes one failure of several`
              : `healthy removes the last listed failure`,
          )
        if (step.kind === `healthy` && listed === `unlisted`)
          reach.reach(
            `healthy names an unlisted value while failures are listed`,
          )
        if (
          (step.kind === `ready` || step.kind === `commit`) &&
          !source.retired &&
          cleanedDuringReload[step.source]
        )
          reach.reach(`fresh run commits after a cleanup during a reload`)
        // A's truncate commit makes A ready and publishes its batch before
        // A's status listeners run. The inner query processes that batch in
        // the same publication and becomes ready, so the outer query learns
        // of its last input's readiness while that batch still waits in its
        // own graph.
        if (
          shape === `nested` &&
          step.kind === `commit` &&
          step.source === `A` &&
          source.gate === `loading` &&
          source.open?.truncate &&
          source.open.marksReady &&
          model.sources.B.gate === `ready`
        ) {
          if (model.query.gate === `loading`)
            reach.reach(`an inner query's ready batch makes the query ready`)
          if (model.query.gate === `error` && model.query.reloading)
            reach.reach(
              `an inner query's ready batch completes the query's own reload`,
            )
        }
      }
      // Any other cleanup of a source discards what the last one left.
      if (step.kind === `restart`) {
        cleanedDuringReload.A = false
        cleanedDuringReload.B = false
      } else if (
        step.kind === `cleanup-hold` ||
        step.kind === `cleanup-reload` ||
        step.kind === `cleanup-during-reload`
      )
        cleanedDuringReload[step.source] = false
      if (step.kind === `restart`)
        for (const name of [`A`, `B`] as const)
          if (model.sources[name].retiredCleanup) freshSinceRetire[name] = true
      const queryEndedBefore = model.queryEnded
      const serialBefore = model.serial
      // The Collection has not been ready in its lifetime, so its first-ready
      // callbacks are still to run.
      const firstReadyBefore =
        `source` in step &&
        (model.sources[step.source].gate === `loading` ||
          model.sources[step.source].gate === `error` ||
          model.sources[step.source].gate === `cleaned-up`)
      // A reload that starts and completes within the step announces
      // `reloading` and then its end, so its nodes may be new objects even
      // when their facts end where they began (law 17: a node keeps its
      // identity until something in its subtree changes).
      const reloadsWithinStep =
        step.kind === `reload-ready-throws` &&
        !model.sources[step.source].reloading
      // The step's source frame before the step: a `cause` names its
      // failures, and a step that leaves it as it was announces nothing.
      const frameBefore =
        `source` in step ? [...model.sources[step.source].failures] : []
      const expected = applyModel(shape, model, step)
      // The write tag the model gave this step, if it wrote.
      const tag = model.serial
      // A report the model numbered is that failure: its cause projects as
      // the model's serial.
      const reported = (error: Error) => {
        if (model.serial !== serialBefore) {
          reportedSerials.set(error, tag)
          causes.set(tag, error)
        }
        return error
      }
      // The error value a `cause` names: the listed failure's own value, or
      // a new one with the same message.
      const causeOf = (choice: CauseStep & { source: SourceName }) => {
        const listed = chosenFailure(frameBefore, choice)
        return listed
          ? causes.get(listed.serial)!
          : new Error(`${choice.source} problem`)
      }
      events = []
      let thrown: unknown
      reloadCleanup = undefined
      // A first-ready callback that throws during `reload-ready-throws`, and
      // what reached the app as uncaught (a microtask throw).
      const readyFailure = new Error(`ready callback failed`)
      const uncaught: Array<unknown> = []
      const queueMicrotask = globalThis.queueMicrotask
      let stopReadyCallback = () => {}
      if (step.kind === `reload-ready-throws`)
        globalThis.queueMicrotask = (callback) =>
          queueMicrotask(() => {
            try {
              callback()
            } catch (error) {
              if (error === readyFailure) uncaught.push(error)
              else throw error
            }
          })
      try {
        if (step.kind === `effect`) {
          await mountEffect()
        } else if (step.kind === `cleanup-during-reload`) {
          if (shapeSources[shape].includes(step.source)) {
            const { collection } = sources[step.source]
            // The cleanup ends the direct subscriber, as any cleanup does.
            mirrored[step.source] = false
            reloadCleanup = reloadWithCleanup(
              collection,
              (notice) => [
                (step.at === `source-health` ? collection : query).on(
                  `health:change`,
                  notice,
                ),
              ],
              () => collection.cleanup({ dependents: true }),
            )
            if (reloadCleanup.notified) {
              cleanedDuringReload[step.source] = true
              reach?.reach(
                step.at === `source-health`
                  ? `cleanup from the Collection's health:change during a reload`
                  : `cleanup from the query's health:change during a reload`,
              )
            }
            // A crashed Collection, or one still cleaning up, rejects the
            // reload; a pending cleanup stays pending.
            if (pre!.cleaning || expected !== `ok`)
              thrown = await reloadCleanup.reload.catch((e: unknown) => e)
            if (!pre!.cleaning) await reloadCleanup.cleanup
          }
        } else if (step.kind === `cleanup-hold`) {
          if (shapeSources[shape].includes(step.source)) {
            // A hold armed when no run is live would hold the next run's
            // cleanup instead, which the step does not ask for.
            if (pre!.cleanupWaits) sources[step.source].holdCleanup()
            pendingCleanups[step.source] ??= sources[step.source].collection
              .cleanup({ dependents: true })
              .finally(() => {
                pendingCleanups[step.source] = undefined
              })
          }
        } else if (step.kind === `cleanup-settle`) {
          sources[step.source].settleCleanup()
          await pendingCleanups[step.source]
        } else if (step.kind === `cleanup-reload`) {
          if (
            shapeSources[shape].includes(step.source) &&
            !pendingCleanups[step.source]
          ) {
            const { collection } = sources[step.source]
            // The cleanup ends the direct subscriber; the fresh run gets a
            // new one at the checkpoint.
            mirrored[step.source] = false
            void collection.cleanup({ dependents: true }).catch(() => undefined)
            void collection.reload().catch(() => undefined)
            void collection.reload().catch(() => undefined)
            await flushPromises()
          }
        } else if (step.kind === `reload-query` && queryEndedBefore) {
          // The query starts again; a source still cleaning up crashes it,
          // which its status shows. Its cleanup dropped its listeners.
          listen()
          void (query as { reload?: () => Promise<void> })
            .reload?.()
            .catch(() => undefined)
          await flushPromises()
        } else if (step.kind === `reload-query`) {
          const reload = (query as { reload?: () => Promise<void> }).reload?.()
          if (query.status === `crashed`)
            thrown = await reload?.catch((e: unknown) => e)
          else void reload?.catch(() => undefined)
          await flushPromises()
        } else if (step.kind === `restart`) {
          await settleCleanups()
          // The app ends its readers before it cleans up their Collections.
          await effect?.dispose()
          await query.cleanup()
          await inner?.cleanup({ dependents: true })
          await Promise.all([
            sources.A.collection.cleanup(),
            sources.B.collection.cleanup(),
          ])
          mirror()
          begin()
        } else if (shapeSources[shape].includes(step.source)) {
          const params = sources[step.source].params
          if (step.kind === `reload-ready-throws`) {
            // The new run marks ready inside sync() while a first-ready
            // callback throws. A Collection that was ready runs no first-ready
            // callback, so the driver registers one only before readiness.
            if (firstReadyBefore)
              stopReadyCallback = params.collection.onFirstReady(() => {
                throw readyFailure
              })
            sources[step.source].markReadyInNextSync()
            const reload = params.collection.reload()
            sources[step.source].markReadyInNextSync(false)
            if (params.collection.status === `crashed` || pre!.cleaning)
              thrown = await reload.catch((e: unknown) => e)
            else void reload.catch(() => undefined)
          } else if (
            step.kind === `reload` ||
            step.kind === `reload-cleanup-held`
          ) {
            // A reload settles only when its new run commits or fails; a
            // crashed Collection, or one whose cleanup is pending, rejects at
            // once.
            if (step.kind === `reload-cleanup-held`)
              sources[step.source].holdNextCleanup()
            const reload = params.collection.reload()
            sources[step.source].holdNextCleanup(false)
            if (params.collection.status === `crashed` || pre!.cleaning)
              thrown = await reload.catch((e: unknown) => e)
            else void reload.catch(() => undefined)
          } else if (step.kind === `retired-cleanup-rejects`) {
            sources[step.source].rejectRetiredCleanup()
            await flushPromises()
          } else if (step.kind === `reload-cleanup-fails`) {
            sources[step.source].failNextCleanup()
            const reload = params.collection.reload()
            if (params.collection.status === `crashed` || pre!.cleaning)
              thrown = await reload.catch((e: unknown) => e)
            else {
              void reload.catch(() => undefined)
              await flushPromises()
            }
            sources[step.source].failNextCleanup(false)
          } else if (step.kind === `ready`) {
            // A first load's or a reload's run commits row 1 before
            // markReady(), in its open transaction if it has one.
            if (pre!.loading) {
              if (!pre!.open) params.begin()
              writeDiffing(params, 1, tag)
              params.commit()
            }
            params.markReady()
          } else if (step.kind === `mark-ready`) {
            params.markReady()
          } else if (step.kind === `snapshot`) {
            if (!pre!.open) params.begin({ snapshot: true })
          } else if (step.kind === `write`) {
            if (!pre!.open) params.begin()
            // A duplicate insert writes a value no row has, so it is never
            // an equal row's update.
            if (step.insert)
              params.write({
                type: `insert`,
                value: {
                  id: step.key,
                  parentId: step.key,
                  tag: expected === `ok` ? tag : -1,
                },
              })
            else writeDiffing(params, step.key, tag, step.untagged)
          } else if (step.kind === `commit`) {
            if (!pre!.open) params.begin()
            params.commit()
          } else if (step.kind === `truncate`) {
            if (!pre!.open) params.begin()
            params.truncate(
              step.markReady === false ? { markReady: false } : undefined,
            )
          } else if (step.kind === `cancel`) {
            const canceled = new AbortController()
            canceled.abort()
            if (!pre!.open) {
              params.begin()
              writeDiffing(params, 1, tag)
            }
            try {
              params.commit(canceled.signal)
            } catch {
              // A canceled commit may throw its abort reason.
            }
            await flushPromises()
          } else if (step.kind === `fail`) {
            params.fail(reported(new Error(`${step.source} gave up`)))
          } else if (step.kind === `healthy`) {
            if (`cause` in step) params.reportHealthy(causeOf(step))
            else params.reportHealthy()
          } else if (step.kind === `crash`) {
            params.collection._lifecycle.crash(
              new Error(`${step.source} crashed`),
            )
          } else {
            params.reportError(
              reported(
                `cause` in step
                  ? causeOf(step)
                  : new Error(`${step.source} problem`),
              ),
            )
          }
        }
      } catch (error) {
        thrown = error
      }
      // Restore the host before a failed host check can leave this step's
      // microtask wrapper or ready callback to later histories.
      try {
        await flushPromises()
        expectHostSettlement()
      } finally {
        globalThis.queueMicrotask = queueMicrotask
        stopReadyCallback()
      }

      if (expected !== `ok`) {
        oracleAssertion(`runHistory:2384`, () =>
          expect(thrown, `${label}: contract violation throws`).toBeDefined(),
        )
        if (expected === `duplicate`)
          oracleAssertion(`runHistory:2384`, () =>
            expect(
              thrown,
              `${label}: a blind insert of a held key throws DuplicateKeySyncError`,
            ).toBeInstanceOf(DuplicateKeySyncError),
          )
      } else {
        oracleAssertion(`runHistory:2386`, () =>
          expect(thrown, `${label}: legal step`).toBeUndefined(),
        )
      }
      // A first-ready callback runs when the step makes the Collection ready
      // for the first time in its lifetime; its throw is reported uncaught,
      // once (maintainer decision).
      if (step.kind === `reload-ready-throws`) {
        const firstReady =
          firstReadyBefore && model.sources[step.source].gate === `ready`
        if (firstReady) reach?.reach(`ready callback throws during a reload`)
        oracleAssertion(`runHistory:2395`, () =>
          expect(
            uncaught,
            `${label}: ready callback reported uncaught`,
          ).toEqual(firstReady ? [readyFailure] : []),
        )
      }
      oracleAssertion(`runHistory:2399`, () =>
        expect(query.status, `${label}: gate`).toBe(
          model.query.gate as CollectionStatus,
        ),
      )
      if (reloadCleanup) await expectReloadEnded(reloadCleanup, label)
      // Rows: each Collection shows its applied rows, and a diffing adapter
      // reads the baseline. A ready query shows the rows its shape derives
      // from them. Nothing reads a crashed Collection's baseline.
      for (const name of shapeSources[shape]) {
        const source = model.sources[name]
        const collection = sources[name].collection
        oracleAssertion(`runHistory:2409`, () =>
          expect(tagsOf(collection.toArray), `${label}: ${name} rows`).toEqual(
            sortedTags(source.rows),
          ),
        )
        if (source.cleaning || source.retired) mirrored[name] = false
        // A source that started again after cleanup, by any path, gets a
        // fresh direct subscriber.
        else if (directSubscribers && !mirrored[name]) mirrorSource(name)
        if (mirrored[name])
          oracleAssertion(`runHistory:2417`, () =>
            expect(
              sortedTags(mirrors[name]),
              `${label}: ${name} direct subscriber rows`,
            ).toEqual(sortedTags(source.rows)),
          )
        // Cleanup ends the run at the adapter, and nothing starts one until
        // the Collection starts again.
        if (source.retired)
          oracleAssertion(`runHistory:2424`, () =>
            expect(
              sources[name].liveRuns(),
              `${label}: ${name} sync runs live after cleanup`,
            ).toBe(0),
          )
        if (source.gate === `crashed`) continue
        oracleAssertion(`runHistory:2429`, () =>
          expect(
            sortedTags(
              new Map(
                [...collection._state.acceptedSyncedEntries()].map(
                  ([key, row]) => [key, row.tag ?? 0],
                ),
              ),
            ),
            `${label}: ${name} baseline`,
          ).toEqual(sortedTags(expectedBaseline(source))),
        )
      }
      if (model.query.gate === `ready`) {
        oracleAssertion(`runHistory:2441`, () =>
          expect(size(), `${label}: query rows`).toBe(
            expectedQuerySize(shape, model),
          ),
        )
        // Law 9: the query becomes ready with its complete graph result,
        // also when its own reload completes. A step is one source batch, so
        // the rows the query shows when it announces `ready` are the rows
        // that batch leaves: a query that marks ready, or commits its
        // reload's snapshot, before its graph processed the batch shows
        // fewer rows then and the rest after.
        if (step.kind !== `restart`)
          for (const event of events)
            if (event.kind === `status` && event.status === `ready`)
              oracleAssertion(`runHistory:2453`, () =>
                expect(event.size, `${label}: query rows when ready`).toBe(
                  expectedQuerySize(shape, model),
                ),
              )
      }
      // The Effect ends once, through onSourceError. One that ends as it is
      // created, over a stopped source, leaves nothing on that source.
      oracleAssertion(`runHistory:2459`, () =>
        expect(effect!.disposed, `${label}: effect ended`).toBe(
          !model.effect.live,
        ),
      )
      oracleAssertion(`runHistory:2462`, () =>
        expect(effectErrors.length, `${label}: effect source errors`).toBe(
          model.effect.errors,
        ),
      )
      if (step.kind === `effect` && !model.effect.live) {
        oracleAssertion(`runHistory:2466`, () =>
          expect(
            listenersOn(sources.A.collection),
            `${label}: listeners left by the ended effect`,
          ).toBe(listenersBeforeEffect),
        )
      }
      const tree = expectedTree(shape, model)
      const next = query.health
      oracleAssertion(`runHistory:2473`, () =>
        expect(project(next), `${label}: health tree`).toEqual(tree),
      )
      if (reach)
        for (const path of problemConstructions(shape, construction, tree))
          reach.reach(constructionReachStates[path])
      oracleAssertion(`runHistory:2474`, () =>
        expect(
          findProblems(next).map(problemOf),
          `${label}: findProblems`,
        ).toEqual(expectedProblems(tree)),
      )

      // Identity: a reader can compare trees with `===`. Reading twice gives
      // the same tree, and a step replaces exactly the nodes on the path to
      // what changed.
      oracleAssertion(`runHistory:2482`, () =>
        expect(query.health === next, `${label}: stable read`).toBe(true),
      )
      const after = expectedTree(shape, model, true)
      if (step.kind !== `restart` && !reloadsWithinStep) {
        expectIdentity(previous, next, before, after, label)
      }
      previous = next

      // Order: `status:change` comes first and `health:change` follows it at
      // once, so no `health:change` shows a status that `status:change` has
      // not announced. The last event leaves a reader with the current tree.
      if (step.kind !== `restart`) {
        for (const [at, event] of events.entries()) {
          oracleAssertion(`runHistory:2494`, () =>
            expect(event.status, `${label}: event ${at} status announced`).toBe(
              event.announced,
            ),
          )
          if (event.kind === `status`) {
            oracleAssertion(`runHistory:2498`, () =>
              expect(
                events[at + 1]?.kind,
                `${label}: health follows status`,
              ).toBe(`health`),
            )
          }
        }
        // A query a cleanup ended announces nothing more; a read still
        // shows the current tree.
        if (
          !model.queryEnded &&
          !model.queryDetached &&
          JSON.stringify(before) !== JSON.stringify(after)
        ) {
          oracleAssertion(`runHistory:2511`, () =>
            expect(
              events.at(-1)?.tree,
              `${label}: last event is current`,
            ).toEqual(tree),
          )
          // Law 17: a report or a healthy call is one change, also when it
          // only adds a failure to the frame or empties it, so the query
          // announces it once.
          if (
            expected === `ok` &&
            (step.kind === `report` || step.kind === `healthy`)
          )
            oracleAssertion(`runHistory:2522`, () =>
              expect(
                events.filter((event) => event.kind === `health`).length,
                `${label}: one health:change`,
              ).toBe(1),
            )
        }
        // A report of a value already listed, or a healthy call for a value
        // not listed, leaves the frame as it was: nothing changed, so
        // nothing is announced (maintainer decision; law 17).
        if (
          (step.kind === `report` || step.kind === `healthy`) &&
          expected === `ok` &&
          `source` in step &&
          sameFailures(frameBefore, model.sources[step.source].failures)
        )
          oracleAssertion(`runHistory:2536`, () =>
            expect(
              events.filter((event) => event.kind === `health`).length,
              `${label}: an unchanged frame announces nothing`,
            ).toBe(0),
          )
      }
    }
  } finally {
    host.restore()
    console.error = consoleError
    stop()
    for (const subscription of Object.values(mirrorSubscriptions))
      subscription.unsubscribe()
    await settleCleanups()
    await effect?.dispose()
    await query.cleanup()
    await inner?.cleanup({ dependents: true })
    await Promise.all([
      sources.A.collection.cleanup(),
      sources.B.collection.cleanup(),
    ])
  }
}

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

const shapes: ReadonlyArray<Shape> = [
  `direct`,
  `join`,
  `self-join`,
  `nested`,
  `include`,
  `pooled-nested`,
]
const on = (kind: SourceStepKind, source: SourceName): Step => ({
  kind,
  source,
})
const restart: Step = { kind: `restart` }
const naming = (
  kind: CauseStep[`kind`],
  source: SourceName,
  cause: CauseChoice,
): Step => ({ kind, source, cause })

// Named histories, one per distinction the law draws.
const namedHistories: Record<string, ReadonlyArray<Step>> = {
  // A reload's unmarked writes apply on the kept rows, and the reload stays
  // in flight; its snapshot then replaces every row and completes it.
  "a reload's writes keep the rows until its snapshot replaces them": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`snapshot`, `A`),
    { kind: `write`, source: `A`, key: 3 },
    { kind: `commit`, source: `A` },
    on(`mark-ready`, `A`),
  ],
  // A reload whose new run sends no snapshot ends at its markReady() and
  // keeps the rows.
  'a reload without a snapshot ends at markReady and keeps the rows': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`report`, `A`),
    on(`reload`, `A`),
    on(`mark-ready`, `A`),
    { kind: `write`, source: `A`, key: 3 },
    { kind: `commit`, source: `A` },
  ],
  // A snapshot means the same outside a reload: it replaces every row.
  'a snapshot outside a reload replaces the rows': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`snapshot`, `A`),
    { kind: `write`, source: `A`, key: 3 },
    { kind: `commit`, source: `A` },
  ],
  // The snapshot is the adapter's declaration, so a reload that fails before
  // its commit still replaces the rows with it.
  'a snapshot open when the reload fails still replaces the rows': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`reload`, `A`),
    on(`snapshot`, `A`),
    { kind: `write`, source: `A`, key: 3 },
    on(`fail`, `A`),
    { kind: `commit`, source: `A` },
  ],
  // A snapshot of a reload of a failed first load replaces the rows, and
  // the reload completes only at markReady().
  'a snapshot does not make a failed first load ready': [
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`fail`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    on(`snapshot`, `A`),
    { kind: `write`, source: `A`, key: 3 },
    { kind: `commit`, source: `A` },
    on(`mark-ready`, `A`),
  ],
  // markReady() after the run is ready, or after its fail(), does nothing
  // (maintainer decision).
  'markReady twice in a run does nothing': [
    on(`ready`, `A`),
    on(`mark-ready`, `A`),
    on(`ready`, `B`),
    on(`mark-ready`, `B`),
  ],
  'markReady after fail does nothing, before and after readiness': [
    on(`fail`, `A`),
    on(`mark-ready`, `A`),
    on(`ready`, `B`),
    on(`fail`, `B`),
    on(`mark-ready`, `B`),
    on(`report`, `B`),
  ],
  // A first-ready callback that throws while a reload's run marks ready
  // inside sync() is reported uncaught, and the Collection stays ready.
  'a ready callback that throws during a reload of a failed first load is reported uncaught':
    [on(`fail`, `A`), on(`ready`, `B`), on(`reload-ready-throws`, `A`)],
  'a ready callback that throws during a reload in the first load is reported uncaught':
    [on(`reload-ready-throws`, `A`), on(`ready`, `B`)],
  'a ready callback that throws when a reload starts a cleaned-up Collection is reported uncaught':
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      { kind: `cleanup-hold`, source: `A` },
      { kind: `cleanup-settle`, source: `A` },
      on(`reload-ready-throws`, `A`),
    ],
  'a reload of a ready Collection runs no first-ready callback': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload-ready-throws`, `A`),
  ],
  // The cleaned-up run's reload decides nothing for a later reload.
  "a cleanup's late end of a reload does not end a newer reload": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 1, untagged: true },
    { kind: `cleanup-reload`, source: `A` },
  ],
  'a second fail() in the sync run does nothing': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`fail`, `A`),
    on(`fail`, `A`),
  ],
  'a second fail() after a failed first load does nothing': [
    on(`fail`, `A`),
    on(`fail`, `A`),
  ],
  "a cascade cancels a query's reload that waits for its sources": [
    on(`fail`, `A`),
    { kind: `reload-query` },
    { kind: `cleanup-hold`, source: `B` },
    on(`ready`, `A`),
  ],
  "a truncate's markReady after fail() on a ready Collection does nothing": [
    { kind: `ready`, source: `A` },
    { kind: `ready`, source: `B` },
    { kind: `reload`, source: `A` },
    { kind: `write`, source: `A`, key: 1, untagged: true },
    { kind: `truncate`, source: `A`, markReady: true },
    { kind: `fail`, source: `A` },
    { kind: `commit`, source: `A` },
  ],
  'a cleanup after a crash that followed cleanup settles at once': [
    { kind: `cleanup-hold`, source: `A` },
    { kind: `cleanup-settle`, source: `A` },
    { kind: `crash`, source: `A` },
    { kind: `cleanup-hold`, source: `A` },
  ],
  "a reload's default truncate after a failed first load makes it ready": [
    on(`fail`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    { kind: `truncate`, source: `A` },
    { kind: `write`, source: `A`, key: 1 },
    { kind: `commit`, source: `A` },
  ],
  'an inner query that crashes as it starts stops the outer start': [
    { kind: `cleanup-hold`, source: `A` },
    { kind: `cleanup-hold`, source: `B` },
    { kind: `cleanup-settle`, source: `B` },
    { kind: `reload-query` },
  ],
  "a query's reload after a cascade reloads a failed source first": [
    on(`ready`, `A`),
    on(`fail`, `B`),
    { kind: `cleanup-hold`, source: `A` },
    { kind: `cleanup-settle`, source: `A` },
    { kind: `reload-query` },
    on(`ready`, `B`),
    on(`ready`, `A`),
  ],
  "a failed reload keeps the adapter's own truncate": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`reload`, `A`),
    { kind: `truncate`, source: `A`, markReady: false },
    { kind: `write`, source: `A`, key: 3 },
    on(`fail`, `A`),
    { kind: `commit`, source: `A` },
  ],
  "a failed reload's open write of a kept row applies on the kept rows": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 1 },
    on(`fail`, `A`),
    { kind: `commit`, source: `A` },
  ],
  "a retired run's late cleanup failure crashes the Collection": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload-cleanup-held`, `A`),
    on(`ready`, `A`),
    on(`retired-cleanup-rejects`, `A`),
  ],
  "a retired run's cleanup failure after a cleanup crashes the fresh run": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload-cleanup-held`, `A`),
    { kind: `cleanup-hold`, source: `A` },
    { kind: `cleanup-settle`, source: `A` },
    { kind: `restart` },
    on(`ready`, `A`),
    on(`retired-cleanup-rejects`, `A`),
  ],
  'a canceled truncate during a reload changes nothing': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 1, untagged: true },
    { kind: `truncate`, source: `A`, markReady: false },
    on(`cancel`, `A`),
  ],
  "a failed reload's open untagged write of a kept row updates it": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 1, untagged: true },
    on(`fail`, `A`),
    { kind: `commit`, source: `A` },
  ],
  'a crash during a reload still applies its open write of a kept row': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 1 },
    on(`crash`, `A`),
    { kind: `commit`, source: `A` },
  ],
  'a crash during cleanup lasts until cleanup settles': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `cleanup-hold`, source: `A` },
    on(`crash`, `A`),
    on(`reload`, `A`),
    { kind: `cleanup-settle`, source: `A` },
    on(`crash`, `A`),
    on(`reload`, `A`),
  ],
  "a query's reload after a cascade starts it and its sources again": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `cleanup-hold`, source: `A` },
    { kind: `cleanup-settle`, source: `A` },
    { kind: `reload-query` },
    on(`ready`, `A`),
    on(`ready`, `B`),
  ],
  "a query's reload while a source cleans up crashes it": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `cleanup-hold`, source: `A` },
    { kind: `reload-query` },
    { kind: `cleanup-settle`, source: `A` },
  ],
  'an Effect created during cleanup ends with a source error': [
    on(`ready`, `A`),
    { kind: `cleanup-hold`, source: `A` },
    { kind: `effect` },
    { kind: `cleanup-settle`, source: `A` },
  ],
  'a reload rejects while adapter cleanup is pending, and starts fresh after it':
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      on(`report`, `A`),
      { kind: `cleanup-hold`, source: `A` },
      on(`reload`, `A`),
      { kind: `write`, source: `A`, key: 2 },
      { kind: `cleanup-settle`, source: `A` },
      on(`reload`, `A`),
      on(`ready`, `A`),
    ],
  "cleanup keeps a failed first load's cause while the status shows it": [
    on(`fail`, `A`),
    { kind: `cleanup-hold`, source: `A` },
    on(`report`, `A`),
    { kind: `cleanup-settle`, source: `A` },
  ],
  'a cascade cleanup ends the Effect without a source error': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `cleanup-hold`, source: `A` },
    { kind: `effect` },
    { kind: `cleanup-settle`, source: `A` },
    { kind: `effect` },
    on(`ready`, `A`),
  ],
  "a crash during a reload keeps the rows as the adapter's baseline": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    on(`crash`, `A`),
    { kind: `write`, source: `A`, key: 1 },
    { kind: `commit`, source: `A` },
  ],
  'a crash during a reload leaves its open write on the kept rows': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 3 },
    { kind: `commit`, source: `A` },
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 2 },
    on(`crash`, `A`),
    { kind: `commit`, source: `A` },
  ],
  "a query's reload replaces the rows its failed run left": [
    on(`ready`, `A`),
    on(`fail`, `B`),
    { kind: `reload-query` },
    on(`ready`, `B`),
  ],
  "a reload's unmarked transaction applies on the kept rows": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 3 },
    { kind: `commit`, source: `A` },
  ],
  "a failed reload's open transaction applies on the kept rows": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 3 },
    on(`fail`, `A`),
    { kind: `commit`, source: `A` },
  ],
  "a failed reload keeps the rows as the adapter's baseline": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    on(`fail`, `A`),
    { kind: `write`, source: `A`, key: 1 },
    { kind: `commit`, source: `A` },
  ],
  'a canceled reload transaction changes nothing': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 3 },
    on(`cancel`, `A`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
  ],
  'a crashed Collection still applies the sync data its run commits': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    on(`crash`, `A`),
    { kind: `write`, source: `A`, key: 3 },
    { kind: `commit`, source: `A` },
  ],
  // One error value is one failure: reporting it again changes nothing, and
  // reportHealthy(error) removes only its failure, so the problem then shows
  // the newest failure still listed.
  'a failure reason lists each error value once and clears failure by failure':
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      on(`report`, `A`),
      on(`report`, `A`),
      on(`report`, `A`),
      naming(`report`, `A`, 0),
      naming(`healthy`, `A`, 1),
      naming(`healthy`, `A`, `unlisted`),
      naming(`healthy`, `A`, 1),
      naming(`healthy`, `A`, 0),
    ],
  // A reload's new run starts its own frame, also with a value the retired
  // run's frame lists; before it reports, a healthy call for a value edits
  // the retired run's frame that still shows.
  "a reload's new run that reports a retired failure's value starts its own frame":
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      on(`report`, `A`),
      on(`report`, `A`),
      on(`report`, `A`),
      on(`reload`, `A`),
      naming(`healthy`, `A`, 2),
      naming(`report`, `A`, 0),
      naming(`healthy`, `A`, 0),
      on(`ready`, `A`),
    ],
  'a failure reason clears when the sync adapter reports healthy': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`report`, `A`),
    on(`healthy`, `A`),
  ],
  'fail after Collection readiness keeps the rows, and later reports throw': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`report`, `A`),
    on(`fail`, `A`),
    on(`report`, `A`),
    on(`healthy`, `A`),
    restart,
    on(`ready`, `A`),
    on(`ready`, `B`),
  ],
  'a query reload reaches every Collection below it that stopped': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`fail`, `A`),
    { kind: `reload-query` },
    on(`ready`, `A`),
  ],
  'a query reload restarts a first load that failed below it': [
    on(`fail`, `A`),
    { kind: `reload-query` },
    on(`ready`, `A`),
    on(`ready`, `B`),
  ],
  "a reload's first commit keeps a failure reason its new run reported": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`report`, `A`),
    on(`reload`, `A`),
    on(`report`, `A`),
    on(`ready`, `A`),
  ],
  'a canceled commit during a reload changes nothing': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    on(`cancel`, `A`),
    on(`ready`, `A`),
  ],
  'a reloaded source recovers while a nested source fails its first load': [
    on(`fail`, `B`),
    { kind: `reload-query` },
    on(`fail`, `A`),
    on(`ready`, `B`),
  ],
  'an initial error is final for its sync run, and markReady does nothing': [
    on(`fail`, `A`),
    on(`ready`, `A`),
    on(`ready`, `B`),
  ],
  'a restart recovers a sync run that failed': [
    on(`fail`, `A`),
    restart,
    on(`ready`, `A`),
    on(`ready`, `B`),
  ],
  'a crash after initial-query readiness crashes the query, and adapter calls do nothing':
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      on(`report`, `A`),
      on(`crash`, `A`),
      on(`healthy`, `A`),
      restart,
      on(`ready`, `A`),
      on(`ready`, `B`),
    ],
  'a reload keeps everything visible until its new run commits': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`report`, `A`),
    on(`fail`, `A`),
    on(`reload`, `A`),
    on(`report`, `A`),
    on(`healthy`, `A`),
    on(`ready`, `A`),
  ],
  'a reload recovers a failed first load, and the query starts again': [
    on(`fail`, `A`),
    on(`reload`, `A`),
    on(`reload`, `A`),
    on(`ready`, `B`),
    on(`ready`, `A`),
  ],
  'a reload whose new run fails shows the new error': [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`fail`, `A`),
    on(`reload`, `A`),
    on(`fail`, `A`),
    on(`fail`, `B`),
    on(`reload`, `A`),
  ],
  'a crashed Collection cannot reload': [
    on(`ready`, `A`),
    on(`crash`, `A`),
    on(`reload`, `A`),
  ],
  // A cleanup from a listener the reload notifies ends the reload with its
  // run: no run stays live, and the fresh run's commit is its baseline.
  ...Object.fromEntries(
    ([`source-health`, `query-health`] as const).map((at) => [
      `a cleanup from the ${at} notification ends the reload with its run`,
      [
        on(`ready`, `A`),
        on(`ready`, `B`),
        { kind: `cleanup-during-reload`, source: `A`, at } satisfies Step,
        on(`reload`, `A`),
        on(`ready`, `A`),
        { kind: `write`, source: `A`, key: 1 } satisfies Step,
        { kind: `commit`, source: `A` } satisfies Step,
      ],
    ]),
  ),
  // A cleanup of a cleaned-up Collection has no run to wait for, so it
  // settles at once; a reload then starts a fresh run, which the next
  // listener cleanup ends (a 30-times counterexample of the driver, which
  // held the fresh run's cleanup).
  'a cleanup after a cleanup during a reload settles at once': [
    on(`ready`, `B`),
    { kind: `cleanup-during-reload`, source: `B`, at: `source-health` },
    { kind: `cleanup-hold`, source: `B` },
    { kind: `cleanup-during-reload`, source: `B`, at: `query-health` },
  ],
  // The query's reload passes through the nested query that a cascade ended:
  // that inner query is a Collection below it that shows A's error, so its
  // own reload reloads A and then starts it, while B's reload rejects and
  // the outer query does not start (a 30-times counterexample of the model,
  // which reloaded A past the ended inner query).
  'a query reload starts an ended nested query even when another source rejects':
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      { kind: `cleanup-during-reload`, source: `A`, at: `source-health` },
      on(`reload`, `A`),
      on(`ready`, `A`),
      on(`reload-cleanup-fails`, `B`),
      on(`fail`, `A`),
      { kind: `reload-query` },
      { kind: `commit`, source: `A` },
    ],
  // A cleanup that ends a source's reload rejects that reload, so a query's
  // reload that waits for it does not start the ended query (a 30-times
  // counterexample of the model, which counted the ended reload as settled
  // and started the query while B was still cleaning up).
  "a cleanup that ends a source's reload keeps an ended query from starting": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `cleanup-during-reload`, source: `A`, at: `source-health` },
    on(`reload`, `A`),
    on(`ready`, `A`),
    on(`fail`, `B`),
    { kind: `reload-query` },
    { kind: `cleanup-hold`, source: `B` },
    on(`ready`, `A`),
  ],
  // During a reload, as at any time, an insert of a row the Collection holds
  // is a duplicate that throws: the kept rows are the new run's baseline
  // (maintainer decision). A canceled transaction never happened, so its
  // write leaves the baseline as it was.
  "a reload's insert of a kept row throws after a canceled write": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`reload`, `A`),
    on(`snapshot`, `A`),
    { kind: `write`, source: `A`, key: 1, untagged: true },
    on(`fail`, `A`),
    { kind: `reload-query` },
    on(`cancel`, `A`),
    { kind: `write`, source: `A`, key: 1, insert: true },
  ],
  "a reload's insert of a row the retired run left throws": [
    on(`ready`, `A`),
    on(`ready`, `B`),
    { kind: `write`, source: `A`, key: 2 },
    { kind: `commit`, source: `A` },
    { kind: `write`, source: `A`, key: 2, insert: true },
    on(`reload`, `A`),
    { kind: `write`, source: `A`, key: 2, insert: true },
    { kind: `write`, source: `A`, key: 2, insert: true },
    { kind: `commit`, source: `A` },
    on(`mark-ready`, `A`),
    { kind: `write`, source: `A`, key: 1, insert: true },
  ],
  'a report before Collection readiness throws': [
    on(`report`, `A`),
    on(`healthy`, `B`),
    on(`ready`, `A`),
  ],
}

describe(`source failure and health oracle`, () => {
  // Every named history runs in every shape through the shared driver and
  // its independent source and query models. They register as one
  // enumerated property, so each runs in each shape.
  const namedShapeHistories = shapes.flatMap((shape) =>
    Object.entries(namedHistories).map(([name, steps]) => ({
      shape,
      name,
      steps,
    })),
  )
  oracleProperty<(typeof namedShapeHistories)[number], Verdict>({
    id: `source-health.history-fixed`,
    law: {
      statement: `Every generated source step preserves the independently derived status, rows, health tree and event identities. Root-load outcomes settle through receipts and health without orphaned host rejections.`,
      authority: `The source-health laws and independent source and query models stated above.`,
      limits: `The named histories in each of the six shapes, which the generated arbitrary cannot take back; each is replayed through the same driver and models, with Node unhandled rejections observed only during production operations.`,
    },
    owns: [
      `src/collection/health-tree.ts`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts`,
      `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
      `src/query/live/collection-registry.ts`,
    ],
    histories: namedShapeHistories,
    label: ({ shape, name }) => `${shape}: ${name}`,
    model: recordedAssertionJudgment,
    driver: (history, observe) =>
      recordAssertionJudgment(
        `source-health.history-fixed`,
        history,
        observe,
        () => runHistory(history.shape, history.steps),
      ),
    check: forwardAssertionJudgment,
  })

  // Each `.map` below has an inverse, so the grammar can take back the
  // histories that the constructed builders return. `inverse(form, forward)`
  // reads the tuple that `form` finds in a step and throws unless `forward`
  // rebuilds exactly that step.
  // Steps are flat objects of primitives.
  const sameStep = (a: object, b: object) => {
    const keys = Object.keys(a) as Array<keyof typeof a>
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => a[key] === b[key])
    )
  }
  const inverse =
    <T>(form: (step: any) => T | undefined, forward: (tuple: T) => Step) =>
    (value: unknown): T => {
      const tuple =
        typeof value === `object` && value !== null ? form(value) : undefined
      if (tuple === undefined || !sameStep(forward(tuple), value as object))
        throw new Error(`not a step of this form: ${JSON.stringify(value)}`)
      return tuple
    }
  const writeStep = ([source, key, untagged]: readonly [
    SourceName,
    RowKey,
    boolean,
  ]): Step =>
    untagged
      ? { kind: `write`, source, key, untagged }
      : { kind: `write`, source, key }
  const insertStep = ([source, key]: readonly [SourceName, RowKey]): Step => ({
    kind: `write`,
    source,
    key,
    insert: true,
  })
  const commitStep = ([kind, source, markReady]: readonly [
    `commit` | `truncate`,
    SourceName,
    boolean,
  ]): Step =>
    kind === `truncate` ? { kind, source, markReady } : { kind, source }
  const cleanupStep = ([kind, source]: readonly [
    `cleanup-hold` | `cleanup-settle` | `cleanup-reload`,
    SourceName,
  ]): Step => ({ kind, source })
  const cleanupDuringReloadStep = ([at, source]: readonly [
    `source-health` | `query-health`,
    SourceName,
  ]): Step => ({ kind: `cleanup-during-reload`, source, at })
  const stepArb: fc.Arbitrary<Step> = fc.oneof(
    {
      weight: 2,
      arbitrary: fc
        .tuple(
          fc.constantFrom(`A` as const, `B` as const),
          fc.constantFrom(1 as const, 2 as const, 3 as const),
          fc.boolean(),
        )
        .map(
          writeStep,
          inverse(
            (step) =>
              step.kind === `write`
                ? ([step.source, step.key, step.untagged === true] as const)
                : undefined,
            writeStep,
          ),
        ),
    },
    // A blind insert, whatever the baseline holds.
    {
      weight: 1,
      arbitrary: fc
        .tuple(
          fc.constantFrom(`A` as const, `B` as const),
          fc.constantFrom(1 as const, 2 as const, 3 as const),
        )
        .map(
          insertStep,
          inverse(
            (step) =>
              step.kind === `write`
                ? ([step.source, step.key] as const)
                : undefined,
            insertStep,
          ),
        ),
    },
    {
      weight: 1,
      arbitrary: fc
        .tuple(
          fc.constantFrom(`commit` as const, `truncate` as const),
          fc.constantFrom(`A` as const, `B` as const),
          fc.boolean(),
        )
        .map(
          commitStep,
          inverse(
            (step) =>
              step.kind === `commit` || step.kind === `truncate`
                ? ([step.kind, step.source, step.markReady === true] as const)
                : undefined,
            commitStep,
          ),
        ),
    },
    // A report or healthy call that names an error value: a listed
    // failure's, or an unlisted one.
    {
      weight: 2,
      arbitrary: fc
        .tuple(
          fc.constantFrom(`report` as const, `healthy` as const),
          fc.constantFrom(`A` as const, `B` as const),
          fc.constantFrom<CauseChoice>(0, 1, 2, `unlisted`),
        )
        .map(
          ([kind, source, cause]) => naming(kind, source, cause),
          inverse(
            (step) =>
              (step.kind === `report` || step.kind === `healthy`) &&
              `cause` in step
                ? ([step.kind, step.source, step.cause] as const)
                : undefined,
            ([kind, source, cause]) => naming(kind, source, cause),
          ),
        ),
    },
    { weight: 1, arbitrary: fc.constant(restart) },
    { weight: 1, arbitrary: fc.constant({ kind: `reload-query` } as const) },
    { weight: 1, arbitrary: fc.constant({ kind: `effect` } as const) },
    {
      weight: 1,
      arbitrary: fc
        .tuple(
          fc.constantFrom(
            `cleanup-hold` as const,
            `cleanup-settle` as const,
            `cleanup-reload` as const,
          ),
          fc.constantFrom(`A` as const, `B` as const),
        )
        .map(
          cleanupStep,
          inverse(
            (step) =>
              step.kind === `cleanup-hold` ||
              step.kind === `cleanup-settle` ||
              step.kind === `cleanup-reload`
                ? ([step.kind, step.source] as const)
                : undefined,
            cleanupStep,
          ),
        ),
    },
    {
      weight: 1,
      arbitrary: fc
        .tuple(
          fc.constantFrom(`source-health` as const, `query-health` as const),
          fc.constantFrom(`A` as const, `B` as const),
        )
        .map(
          cleanupDuringReloadStep,
          inverse(
            (step) =>
              step.kind === `cleanup-during-reload`
                ? ([step.at, step.source] as const)
                : undefined,
            cleanupDuringReloadStep,
          ),
        ),
    },
    {
      weight: 6,
      arbitrary: fc
        .tuple(
          fc.constantFrom(...sourceStepKinds),
          fc.constantFrom(`A` as const, `B` as const),
        )
        .map(
          ([kind, source]) => on(kind, source),
          inverse(
            (step) =>
              sourceStepKinds.includes(step.kind)
                ? ([step.kind, step.source] as const)
                : undefined,
            ([kind, source]) => on(kind, source),
          ),
        ),
    },
  )
  // A's truncate commit that makes A ready while the nested shape's outer
  // query waits for its inner query: once in the query's first load, and
  // again, after a restart, in its own reload of a failed first load (B
  // failed it). A holds row 1 before the truncate and rows 2 and 3 after, so
  // a query that shows the graph result from before the batch when it
  // becomes ready shows another row count.
  const innerReadyBatch: ReadonlyArray<Step> = [
    { kind: `write`, source: `A`, key: 1 },
    { kind: `commit`, source: `A` },
    on(`mark-ready`, `B`),
    { kind: `truncate`, source: `A` },
    { kind: `write`, source: `A`, key: 2 },
    { kind: `write`, source: `A`, key: 3 },
    { kind: `commit`, source: `A` },
    restart,
    { kind: `write`, source: `A`, key: 1 },
    { kind: `commit`, source: `A` },
    on(`fail`, `B`),
    { kind: `reload-query` },
    on(`mark-ready`, `B`),
    { kind: `truncate`, source: `A` },
    { kind: `write`, source: `A`, key: 2 },
    { kind: `write`, source: `A`, key: 3 },
    { kind: `commit`, source: `A` },
  ]
  // fail() on a source whose adapter already stopped.
  const failOnStopped: ReadonlyArray<Step> = [
    on(`ready`, `A`),
    on(`ready`, `B`),
    on(`fail`, `A`),
    on(`fail`, `A`),
  ]
  // A prefix whose reach state exists in one shape only runs in that shape.
  const prefixShapes = new Map<ReadonlyArray<Step>, Shape>([
    [innerReadyBatch, `nested`],
  ])
  // Prefixes that enter a declared reach state that random steps alone rarely
  // reach at the base run count; random steps follow each one.
  const reachPrefixes: ReadonlyArray<ReadonlyArray<Step>> = [
    innerReadyBatch,
    // A reload's snapshot inserts a row the Collection keeps. Before it, a
    // failure reason's frame grows and clears with failures listed, and the
    // reload's new run reports while the retired run's frame shows. The
    // reload then ends before it completes.
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      on(`report`, `A`),
      on(`report`, `A`),
      on(`healthy`, `A`),
      on(`report`, `A`),
      on(`reload`, `A`),
      on(`report`, `A`),
      on(`snapshot`, `A`),
      { kind: `write`, source: `A`, key: 1, untagged: true },
      on(`fail`, `A`),
    ],
    // A frame of three failures: a listed value reported again, a healthy
    // call for one of several, for an unlisted value, and for the last.
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      on(`report`, `A`),
      on(`report`, `A`),
      on(`report`, `A`),
      naming(`report`, `A`, 1),
      naming(`healthy`, `A`, 0),
      naming(`healthy`, `A`, `unlisted`),
      naming(`healthy`, `A`, 0),
      naming(`healthy`, `A`, 0),
    ],
    // A retired run's cleanup that rejects after a cleanup and a fresh start.
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      on(`reload-cleanup-held`, `A`),
      { kind: `restart` },
      on(`ready`, `A`),
      on(`retired-cleanup-rejects`, `A`),
    ],
    // Cleanup, a fresh start, and a reload while a reload's transaction is
    // open.
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      on(`reload`, `A`),
      { kind: `write`, source: `A`, key: 1 },
      { kind: `cleanup-reload`, source: `A` },
    ],
    // The opt-in snapshot law in one prefix: a snapshot outside a reload; a
    // reload's write on the kept rows, its insert of a row the retired run
    // left, and its snapshot; a reload that ends at markReady() without a
    // snapshot, markReady() on a ready run and after fail(); and a ready
    // callback that throws when a reload starts a cleaned-up Collection.
    [
      on(`ready`, `A`),
      on(`ready`, `B`),
      on(`snapshot`, `A`),
      { kind: `commit`, source: `A` },
      { kind: `write`, source: `A`, key: 2 },
      { kind: `commit`, source: `A` },
      on(`reload`, `A`),
      { kind: `write`, source: `A`, key: 3 },
      { kind: `commit`, source: `A` },
      { kind: `write`, source: `A`, key: 2, insert: true },
      { kind: `commit`, source: `A` },
      on(`snapshot`, `A`),
      { kind: `commit`, source: `A` },
      on(`reload`, `A`),
      on(`mark-ready`, `A`),
      on(`mark-ready`, `A`),
      on(`fail`, `A`),
      on(`mark-ready`, `A`),
      { kind: `cleanup-hold`, source: `B` },
      { kind: `cleanup-settle`, source: `B` },
      on(`reload-ready-throws`, `B`),
    ],
    failOnStopped,
    // A cleanup from each listener the reload notifies, then a fresh start
    // whose run commits.
    ...([`source-health`, `query-health`] as const).map((at) => [
      on(`ready`, `A`),
      on(`ready`, `B`),
      { kind: `cleanup-during-reload` as const, source: `A` as const, at },
      on(`reload`, `A`),
      on(`ready`, `A`),
    ]),
  ]
  const historyCounts = new Map(historyReachStates.map((state) => [state, 0]))
  let historiesRan = false
  let structuralCampaign = false
  beforeEach(({ task }) => {
    structuralCampaign = isGeneratedOracleCampaign(task.name)
  })
  const constructionArb = fc.constantFrom(...constructions)
  const maxSuffix = 12
  // The inverse of the prefix splice: a history that starts with a whole
  // reach prefix (the same step objects) that its shape allows took that
  // prefix, and any other history of at most twelve steps took none.
  const splitPrefix = (
    value: unknown,
  ): [Shape, ReadonlyArray<Step> | null, Array<Step>] => {
    const [shape, steps] = value as [Shape, Array<Step>]
    const prefix = reachPrefixes.find(
      (candidate) =>
        candidate.every((step, index) => steps[index] === step) &&
        steps.length - candidate.length <= maxSuffix &&
        (prefixShapes.get(candidate) ?? shape) === shape,
    )
    if (prefix !== undefined) return [shape, prefix, steps.slice(prefix.length)]
    if (steps.length <= maxSuffix) return [shape, null, steps]
    throw new Error(`no reach prefix starts this history`)
  }
  const historyArbitrary = fc.tuple(
    fc
      .tuple(
        fc.constantFrom(...shapes),
        fc.option(fc.constantFrom(...reachPrefixes), { freq: 6 }),
        fc.array(stepArb, { maxLength: maxSuffix }),
      )
      .map(
        ([shape, prefix, rest]): [Shape, Array<Step>] => [
          (prefix && prefixShapes.get(prefix)) ?? shape,
          [...(prefix ?? []), ...rest],
        ],
        splitPrefix,
      ),
    fc.boolean(),
    fc.record({ query: constructionArb, inner: constructionArb }),
  )
  type StructuralHistory = [[Shape, Array<Step>], boolean, Constructions]
  oracleProperty<StructuralHistory, Verdict>({
    id: `source-health.history`,
    law: {
      statement: `Every generated source step preserves the independently derived status, rows, health tree and event identities. Root-load outcomes settle through receipts and health without orphaned host rejections.`,
      authority: `The source-health laws and independent source and query models stated above.`,
      limits: `The unchanged six shapes, each live-query Collection built on one of four public paths, optional reach prefixes, twelve-step suffix and direct-subscriber choices, with Node unhandled rejections observed only during production operations. A wrapper that builds a new sync object without the options' symbol keys is outside the supported paths (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-10).`,
    },
    owns: [
      `src/collection/health-tree.ts`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts`,
      `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
      `src/query/live/collection-registry.ts`,
      `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.getSyncConfig`,
      `src/query/live-query-collection.ts#bridgeToCreateCollection`,
      `src/collection/sync.ts#CollectionSyncManager.createDuplicateKeyError`,
    ],
    histories: {
      arbitrary: historyArbitrary,
      runs: 60,
      fixedSeeds: [],
      measured: historyReachStates,
      states: Object.values(constructionReachStates),
      // Each builds every live-query Collection on one path and opens with
      // `failOnStopped`, so A's problem shows below every live-query
      // Collection that reads it. The generated shape, subscriber choice and
      // suffix stay.
      constructed: ([`options`, `replaced-utils`, `client`] as const).map(
        (path) => ({
          name: `a source problem below a live-query Collection built on the ${path} path`,
          enters: [constructionReachStates[path]],
          build: ([
            [shape, steps],
            directSubscribers,
          ]: StructuralHistory): StructuralHistory => [
            [shape, [...failOnStopped, ...splitPrefix([shape, steps])[2]]],
            directSubscribers,
            { query: path, inner: path },
          ],
        }),
      ),
    },
    model: recordedAssertionJudgment,
    driver: (history, observe) =>
      recordAssertionJudgment(`source health history`, history, observe, () => {
        const [[shape, steps], directSubscribers, construction] = history
        if (structuralCampaign) historiesRan = true
        const counts = structuralCampaign
          ? historyCounts
          : new Map(historyReachStates.map((state) => [state, 0]))
        return withDeadline(
          runHistory(
            shape,
            steps,
            directSubscribers,
            healthHistoryReach(counts, observe),
            construction,
          ),
        )
      }),
    check: forwardAssertionJudgment,
    timeout: 120_000,
  })
  // Every existing prefix still runs against each generated suffix. These
  // batches retain their separate fixed/random reach gates and six-run budget.
  describe(`required structural prefixes`, () => {
    const requiredProperty = `source-health.required-history`
    let counts = new Map(historyReachStates.map((state) => [state, 0]))
    beforeEach(() => {
      counts = new Map(historyReachStates.map((state) => [state, 0]))
    })
    afterEach(({ task }) => {
      if (!structuralCampaign || task.result?.state === `fail`) return
      assertHealthReach(requiredProperty, counts)
      process.stdout.write(
        `${requiredProperty} ${task.name} minimums ${JSON.stringify(Object.fromEntries(counts))}\n`,
      )
    })
    oracleProperty<Array<Step>, Verdict>({
      id: requiredProperty,
      law: {
        statement: `Every existing reach prefix obeys the shared source-health model at each step before and through a generated suffix, including receipt and health settlement without orphaned host rejections.`,
        authority: `The source-health model and existing structural reach prefixes above.`,
        limits: `The unchanged join contexts, nested inner-ready prefix, direct subscribers and twelve-step suffix, with Node unhandled rejections observed only during production operations.`,
      },
      owns: [
        `src/collection/health-tree.ts`,
        `src/collection/lifecycle.ts`,
        `src/collection/subscription.ts`,
        `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
      ],
      histories: {
        arbitrary: fc.array(stepArb, { maxLength: 12 }),
        runs: 6,
        fixedSeeds: [20261029],
        measured: historyReachStates,
      },
      model: recordedAssertionJudgment,
      driver: (rest, observe) =>
        recordAssertionJudgment(requiredProperty, rest, observe, async () => {
          if (structuralCampaign) historiesRan = true
          for (const prefix of reachPrefixes) {
            const localCounts = structuralCampaign
              ? counts
              : new Map(historyReachStates.map((state) => [state, 0]))
            const local = healthHistoryReach(localCounts, observe)
            const shared = healthHistoryReach(
              structuralCampaign
                ? historyCounts
                : new Map(historyReachStates.map((state) => [state, 0])),
              () => {},
            )
            await withDeadline(
              runHistory(
                prefixShapes.get(prefix) ?? `join`,
                [...prefix, ...rest],
                true,
                {
                  reach(state) {
                    local.reach(state)
                    shared.reach(state)
                  },
                },
              ),
            )
          }
        }),
      check: forwardAssertionJudgment,
      timeout: 120_000,
    })
  })
  afterAll(() => {
    if (historiesRan) assertHealthReach(`source-health.history`, historyCounts)
  })
})

// Two root loads of one source can overlap: a window move, then a refill
// after a visible row is deleted. A request error clears only when a load
// started after the failure succeeds, or the demand is released: a load
// already in flight cannot cover the data whose request failed. Both loads
// here start before either settles, so once one fails the error stays, and
// it shows the latest failure. These operations report their failures through
// receipts and health; no tracking continuation may orphan a host rejection.
type OverlapHistory = {
  outcomes: readonly [`ok` | `fail`, `ok` | `fail`]
  // Which load settles first: the earlier-started (0) or the later one (1).
  first: 0 | 1
}
function expectedOverlap({ outcomes, first }: OverlapHistory) {
  const order = first === 0 ? ([0, 1] as const) : ([1, 0] as const)
  let shown: string | null = null
  return {
    failures: order.map((load) => {
      if (outcomes[load] === `fail`) shown = `load ${load} failed`
      return shown
    }),
    hostRejections: [] as ReadonlyArray<unknown>,
  }
}

async function runOverlapHistory(history: OverlapHistory): Promise<void> {
  const model = expectedOverlap(history)
  const loads: Array<ReturnType<typeof createDeferred<void>>> = []
  let deferLoads = false
  let params!: SyncParams
  const source = createCollection<Row, number>({
    id: `health-overlap-${Math.random().toString(36).slice(2)}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    gcTime: 0,
    sync: {
      sync: (next) => {
        params = next
        next.markReady()
        return {
          loadSubset: () => {
            if (!deferLoads) return Promise.resolve()
            const load = createDeferred<void>()
            loads.push(load)
            return load.promise
          },
        }
      },
    },
  })
  const query = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.id)
      .limit(2),
  )
  const consoleError = console.error
  console.error = () => {}
  const host = captureHostRejections()
  const expectNoOrphanedLoad = () =>
    oracleAssertion(`root-load host settlement`, () =>
      expect(
        host.errors,
        `root loads settle through receipts and health`,
      ).toEqual(model.hostRejections),
    )
  try {
    await query.preload()
    params.begin()
    for (const id of [1, 2, 3, 4])
      params.write({ type: `insert`, value: { id, parentId: id } })
    params.commit()
    await flushPromises()
    expectNoOrphanedLoad()
    deferLoads = true
    void Promise.resolve(query.utils.setWindow({ offset: 2, limit: 2 })).catch(
      () => undefined,
    )
    await flushPromises()
    params.begin()
    params.write({ type: `delete`, value: { id: 3, parentId: 3 } })
    params.commit()
    await flushPromises()
    // Premise: both loads are in flight at once.
    expect(loads).toHaveLength(2)
    const order = history.first === 0 ? [0, 1] : [1, 0]
    for (const [step, load] of order.entries()) {
      if (history.outcomes[load] === `ok`) loads[load]!.resolve()
      else loads[load]!.reject(new Error(`load ${load} failed`))
      await flushPromises()
      expectNoOrphanedLoad()
      oracleAssertion(`overlapping root settlement ${step}`, () =>
        expect(
          query.health.error?.message ?? null,
          `after load ${load} settles`,
        ).toBe(model.failures[step]),
      )
      oracleAssertion(`overlapping root status ${step}`, () =>
        expect(query.status).toBe(`ready`),
      )
    }
    // A load started after the failure clears it when it succeeds.
    if (model.failures.at(-1) !== null) {
      let receipt: `pending` | `fulfilled` | `rejected` = `pending`
      void Promise.resolve(query.utils.setWindow({ offset: 6, limit: 2 })).then(
        () => {
          receipt = `fulfilled`
        },
        () => {
          receipt = `rejected`
        },
      )
      await flushPromises()
      // The loader may have started more loads while the two settled; a
      // load started before the failure clears nothing, so settle every
      // load until the one the window move started has succeeded.
      const started = loads.length
      for (let index = 2; index < loads.length; index++) {
        loads[index]!.resolve()
        await flushPromises()
      }
      oracleAssertion(`later root load admission`, () => {
        expect(loads.length, `the window move started a load`).toBeGreaterThan(
          2,
        )
        expect(started).toBeGreaterThan(2)
      })
      // The move's receipt settles with its successful load chain.
      oracleAssertion(`later root window receipt`, () =>
        expect(receipt, `after the window move's load succeeds`).toBe(
          `fulfilled`,
        ),
      )
      oracleAssertion(`later root success clears request error`, () =>
        expect(
          query.health.error?.message ?? null,
          `after a later load succeeds`,
        ).toBeNull(),
      )
    }
    expectNoOrphanedLoad()
  } finally {
    host.restore()
    console.error = consoleError
    await query.cleanup()
    await source.cleanup()
  }
}

describe(`overlapping root loads`, () => {
  const histories: Array<OverlapHistory> = []
  for (const a of [`ok`, `fail`] as const)
    for (const b of [`ok`, `fail`] as const)
      for (const first of [0, 1] as const)
        histories.push({ outcomes: [a, b], first })

  oracleProperty<OverlapHistory, Verdict>({
    id: `source-health.overlap`,
    law: {
      statement: `A request error clears only when a load started after the failure succeeds; overlapping loads that started before it keep the latest failure. Root-load outcomes settle through their receipts and health, with no orphaned host rejection.`,
      authority: `The overlapping root loads law stated above and its independent expectedOverlap model.`,
      limits: `The eight outcome and settlement orders of two overlapping root loads of one ordered, limited query, including Node unhandled rejections during the production operations. Fixture creation and cleanup errors remain outside that observation.`,
    },
    owns: [
      `src/collection/health-tree.ts`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts`,
      `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
    ],
    histories,
    label: ({ outcomes, first }) =>
      `outcomes ${outcomes.join(`,`)}, load ${first} settles first`,
    model: recordedAssertionJudgment,
    driver: (history, observe) =>
      recordAssertionJudgment(`source-health.overlap`, history, observe, () =>
        runOverlapHistory(history),
      ),
    check: forwardAssertionJudgment,
  })
})

// ---------------------------------------------------------------------------
// On-demand reload grammar
// ---------------------------------------------------------------------------

/**
 * A live query over an on-demand Collection holds rows only for the subsets
 * it loaded. A reload retires the sync run that loaded them, so the new run
 * must load each subset again. The law: the query keeps its rows until the
 * new run has reloaded its subset, and then shows the new run's rows. This
 * holds whenever the new run first commits. An adapter often calls
 * `markReady()` inside `sync()`, before core has its `loadSubset`.
 *
 * The provider has rows 1 to 4. Their `parentId` names the run that serves
 * them (run 1 gives `id`, run 2 gives `id + 10`), so a read shows which run
 * served each row. Histories cross the new run's first commit (an empty
 * `markReady()` inside `sync()`, a commit of row 5 inside `sync()`, or an
 * empty `markReady()` after `sync()` returns) with an unfiltered query and a
 * query for row 1.
 *
 * The model filters the provider's rows for a run through the query's
 * predicate. The driver checks two cuts. While the new run's loads are in
 * flight, the query still shows run 1's rows. A direct read of the Collection
 * shows run 1's rows with what the new run committed itself on top: the new
 * run sends no snapshot, so its writes apply on the kept rows (maintainer
 * decision: opt-in snapshot), and the adapter writes an update for a row it
 * still holds. When the loads settle, the query shows run 2's rows, and the
 * reload resolves.
 */
type OnDemandReloadHistory = {
  firstCommit: `empty-inside-sync` | `row-inside-sync` | `empty-after-sync`
  query: `all` | `row-1`
}

function providerRows(run: number): Array<Row> {
  return [1, 2, 3, 4].map((id) => ({
    id,
    parentId: run === 1 ? id : id + 10,
  }))
}

function expectedOnDemandReload(
  history: OnDemandReloadHistory,
  run: number,
): Array<Row> {
  const ownCommit =
    run === 2 && history.firstCommit === `row-inside-sync`
      ? [{ id: 5, parentId: 15 }]
      : []
  return [...providerRows(run), ...ownCommit].filter(
    (row) => history.query === `all` || row.id === 1,
  )
}

async function runOnDemandReloadHistory(
  history: OnDemandReloadHistory,
): Promise<void> {
  let runs = 0
  const runLoads: Array<Array<() => void>> = [[], [], []]
  const newRunReady = createDeferred<void>()
  const source = createCollection<Row, number>({
    id: `health-on-demand-reload-${Math.random().toString(36).slice(2)}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    gcTime: 0,
    sync: {
      sync: (params) => {
        const run = ++runs
        if (run === 1 || history.firstCommit === `empty-inside-sync`) {
          params.markReady()
        } else if (history.firstCommit === `row-inside-sync`) {
          params.begin()
          params.write({ type: `insert`, value: { id: 5, parentId: 15 } })
          params.commit()
          params.markReady()
        } else {
          void newRunReady.promise.then(() => params.markReady())
        }
        return {
          loadSubset: () => {
            const serve = () => {
              params.begin()
              for (const row of providerRows(run))
                params.write({
                  type:
                    params.collection._state.getAcceptedSyncedRow(row.id) ===
                    undefined
                      ? `insert`
                      : `update`,
                  value: row,
                })
              params.commit()
            }
            if (run === 1) {
              serve()
              return true
            }
            const load = createDeferred<void>()
            runLoads[run]!.push(() => {
              serve()
              load.resolve()
            })
            return load.promise
          },
        }
      },
    },
  })
  const query = createLiveQueryCollection((q) => {
    const rows = q.from({ row: source })
    return history.query === `all`
      ? rows
      : rows.where(({ row }) => eq(row.id, 1))
  })
  const sorted = (rows: Array<Row>) =>
    [...rows]
      .map(({ id, parentId }) => ({ id, parentId }))
      .sort((a, b) => a.id - b.id)
  try {
    await query.preload()
    expect(sorted(query.toArray)).toEqual(expectedOnDemandReload(history, 1))

    let reloaded = false
    const reload = source.reload().then(() => {
      reloaded = true
    })
    newRunReady.resolve()
    await flushPromises()
    expect(
      runLoads[2]!.length,
      `the new run reloads the query's subset`,
    ).toBeGreaterThan(0)
    expect(sorted(query.toArray), `while the loads are in flight`).toEqual(
      expectedOnDemandReload(history, 1),
    )
    expect(
      sorted(source.toArray),
      `a direct read while the loads are in flight`,
    ).toEqual([
      ...providerRows(1),
      ...(history.firstCommit === `row-inside-sync`
        ? [{ id: 5, parentId: 15 }]
        : []),
    ])

    for (const serve of runLoads[2]!.splice(0)) serve()
    await reload
    await flushPromises()
    expect(reloaded).toBe(true)
    expect(sorted(query.toArray), `after the loads settle`).toEqual(
      expectedOnDemandReload(history, 2),
    )
    expect(query.status).toBe(`ready`)
    expect(source.health.hasErrors).toBe(false)
  } finally {
    await query.cleanup()
    await source.cleanup()
  }
}

describe(`on-demand reload`, () => {
  const histories: Array<OnDemandReloadHistory> = []
  for (const firstCommit of [
    `empty-inside-sync`,
    `row-inside-sync`,
    `empty-after-sync`,
  ] as const)
    for (const query of [`all`, `row-1`] as const)
      histories.push({ firstCommit, query })

  oracleProperty<OnDemandReloadHistory, Verdict>({
    id: `source-health.on-demand-reload`,
    law: {
      statement: `A live query over an on-demand Collection keeps its rows until a reload's new run has reloaded its subset, and then shows the new run's rows.`,
      authority: `The on-demand reload law stated above and its independent expectedOnDemandReload model.`,
      limits: `The three first-commit forms of the new run crossed with an unfiltered query and a query for row 1.`,
    },
    owns: [
      `src/collection/health-tree.ts`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts`,
    ],
    histories,
    label: ({ firstCommit, query }) =>
      `first commit ${firstCommit}, query ${query}`,
    model: recordedAssertionJudgment,
    driver: (history, observe) =>
      recordAssertionJudgment(
        `source-health.on-demand-reload`,
        history,
        observe,
        () => runOnDemandReloadHistory(history),
      ),
    check: forwardAssertionJudgment,
  })
})

// ---------------------------------------------------------------------------
// The demand model, shared by the on-demand grammars
// ---------------------------------------------------------------------------

/**
 * # Demand on an on-demand Collection
 *
 * The window and lazy grammars below read an on-demand Collection, so the
 * live query holds logical demands: data it asked that Collection to load.
 * Both grammars use one model of the Collection and its demand, and the
 * main grammar's laws for the Collection itself:
 *
 * - **The Collection** is the main grammar's source model, driven through
 *   `applySourceStep`: its status, node, reload, and rows follow the same
 *   rules. Its rows arrive through loads. A load that succeeds is one
 *   unmarked sync transaction of its rows (`commitLoad`), so it applies on
 *   the rows the Collection holds, during a reload too: a load is partial,
 *   never a snapshot. A load of a retired sync run commits nothing. A
 *   reload keeps every row its new run does not rewrite: core deletes
 *   nothing on its own, so a row the provider deleted with no stream event
 *   stays (maintainer decision; removing it is the adapter's job, issue
 *   #2269). A demand key is loaded while the Collection has its row.
 * - **The demand** is a set of held keys. The lazy grammar holds one key per
 *   parent row. The window grammar's query holds one logical demand, its
 *   window, as key 0 (`windowDemand`); this is an abstraction, since
 *   production keys that demand by its window, not by a number.
 *
 * The demand rules come from `packages/db/src/query/live/ARCHITECTURE.md`
 * and the glossary's request-error entry:
 *
 * - **An abort ends the load** (maintainer decision). When core aborts a
 *   load (a demand change, a window move, a replay that replaces it, or a
 *   reload that retires its run), that load is over for core: its later
 *   success or rejection decides no request error, holds no readiness, and
 *   no replay waits for it. Rows it still writes apply as ordinary writes.
 *   So the model forgets a load once the driver reports its abort.
 * - **A synchronous throw is a rejection** (maintainer decision). A load
 *   whose `loadSubset` call throws is a failed load, exactly as one that
 *   rejects, and it holds its demand as one that rejects does.
 * - **Law 10.** A key's latest load that the query did not abort decides
 *   it. A failed load covers nothing, so the next demand change requests its
 *   keys again. Before initial-query readiness, a failed load of a held key
 *   fails the query's first load. After it, the failure is a request error
 *   on the query's own node (law 16) until a later load of that key
 *   succeeds or the query releases the key.
 * - **Law 9.** A truncate, or a source reload, starts a replay of the held
 *   demand, and the replay replaces (aborts) every load before it. Every
 *   truncate replays, also a snapshot or truncate that the reload's new run
 *   sends after the reload's own replay began or settled: the replacement
 *   deleted what that replay loaded. New demand joins the open replay, also
 *   one whose last attempt failed. A demand change is one step: the loads
 *   it starts join the replay before the loads it retires stop counting.
 *   The replay is judged once all its loads that the query still holds have
 *   settled, against the demand held then: it fails for each failed load of
 *   its current attempt that the query still holds for a held key that no
 *   later held load loaded (a churn replacement that loads covers the loads
 *   it replaces). A failure belongs
 *   to the logical demand that failed: if that demand retired, the replay
 *   succeeds for the rest. Replacing an acquisition does not release its
 *   owner: a demand parked behind a Collection whose first load failed is
 *   still held, so the replay waits for it.
 * - **Law 16, coarse replay verdict** (maintainer decision). A load that
 *   settles while a replay's verdict is pending decides no request error:
 *   the verdict decides every request error of the demand it replayed. Its
 *   success clears them all. Its failure replaces them with the replay's
 *   failures, which it lists in failure order and shows the newest. A
 *   failed replay stays a request error until a replay succeeds or the
 *   query holds no demand; its failure is reported once per attempt, and a
 *   later attempt's verdict replaces it. Once the attempt failed, a load
 *   that joins it and fails shows its own error at once.
 * - **Which error shows** (maintainer decision, as TanStack Query's
 *   `error`): when several request errors are open, the node shows the
 *   newest, the one reported last, and its `errors` lists every open
 *   failure, oldest first; a failure that clears leaves the list. Two
 *   requests that fail with one error are one failure, which keeps the
 *   place of its first failure while another request still shows it, and a
 *   problem whose failures did not change keeps its identity (law 17).
 *
 * Which loads the query requests is the loader's choice, so the model does
 * not predict requests. The driver reports each request as the adapter saw
 * it: its keys, whether it threw, and whether the query aborted it
 * (`reportRequests`). The model then judges every outcome. Because it does
 * not predict requests, `expectHeldDemandCovered` checks the other side:
 * after each step of a ready query, every held key has a load that the
 * adapter still serves, its rows, a replay failure awaiting judgment, or a
 * shown request error. A load that the query aborts without a replacement
 * leaves its key uncovered.
 *
 * One request the model does predict: while the Collection shows a failed
 * first load, production parks a demand change's acquisition and sends no
 * request (maintainer decision: model it). The model starts the acquisition
 * that law 10 asks for, growth or churn, as a parked load
 * (`parkDemandChange`). It is the latest load of its keys, joins and holds an
 * open replay, and covers its keys. The next replay, or the Collection's
 * restart, requests it, and those requests replace it.
 */

// One load the query requested and did not abort, as the adapter saw it.
// `replay`: the load belongs to an open replay. `fromReplay`: the replay
// itself made the request, not a demand change.
// `parked`: the query asked for these keys while its Collection showed a
// failed first load, so no request reached the adapter; the acquisition
// waits until the Collection restarts.
type DemandLoad = {
  serial: number
  keys: Set<number>
  replay: boolean
  fromReplay: boolean
  parked?: boolean
  // A parked churn replacement for every held key. A later demand change
  // that holds other keys drops it (law 10: the replacement no longer
  // matches the demand), and no request tells the driver.
  replacement?: boolean
}

type QueryGate = `loading` | `ready` | `error` | `crashed`

type Demand = {
  held: Set<number>
  // Held keys whose latest load failed outside a replay's pending verdict,
  // with that load's serial: the request errors of single loads.
  failed: Map<number, number>
  // A replay is open: every load the query starts joins it.
  replayActive: boolean
  // A replay failed. The query keeps its last complete publication, and the
  // error shows until a replay succeeds or the query holds nothing.
  replayFailed: boolean
  // The failed replay's failures, by serial, in failure order.
  replayErrors: Array<number>
  // The current replay attempt was judged failed: its error is reported,
  // and its verdict no longer decides the loads that join it.
  replayAttemptFailed: boolean
  // Loads not yet settled.
  pending: Array<DemandLoad>
  // Loads of the current replay attempt that failed, by serial: the verdict
  // judges them.
  replayFailedLoads: Map<number, Set<number>>
  // Every load the query requested and did not abort, by serial.
  requested: Map<number, Set<number>>
  // Loads that succeeded, by serial.
  succeeded: Set<number>
  // A replay started since the last report: the requests now reported are
  // its own.
  replayIssued: boolean
  // Demand-change loads that failed: they cover nothing (law 10).
  // Held keys that a load loaded since the query last asked for them.
  loaded: Set<number>
  failedLoads: Set<number>
  // The latest adapter request's serial, and how many parked acquisitions
  // followed it; a parked acquisition is ordered between the two requests.
  lastSerial: number
  parks: number
  // One clock for when each load failed (`failedAt`) and when each failure
  // became a request error the node can show (`shownAt`), by serial.
  clock: number
  failedAt: Map<number, number>
  shownAt: Map<number, number>
  // Rules the model applied, for the drivers' declared reach (ORC-015).
  applied: Set<AppliedRule>
}

type AppliedRule =
  | `load fails after joining a failed replay`
  | `replay verdict replaces a single load's request error`
  | `replay verdict lists an open failure again`

// `serial` numbers the source's reported problems and written rows.
// `gone`: demand keys whose row the provider deleted with no stream event
// telling the Collection; its loads no longer serve them, and the
// Collection keeps the row, also across a reload.
type OnDemandModel = {
  gate: QueryGate
  demand: Demand
  source: SourceModel
  serial: number
  gone: Set<number>
}

// The window grammar's one logical demand.
const windowDemand = 0

function freshOnDemandModel(held: Iterable<number>): OnDemandModel {
  return {
    gate: `loading`,
    demand: {
      held: new Set(held),
      failed: new Map(),
      replayActive: false,
      replayFailed: false,
      replayErrors: [],
      replayAttemptFailed: false,
      pending: [],
      replayFailedLoads: new Map(),
      requested: new Map(),
      succeeded: new Set(),
      replayIssued: false,
      failedLoads: new Set(),
      loaded: new Set(),
      lastSerial: 0,
      parks: 0,
      clock: 0,
      failedAt: new Map(),
      shownAt: new Map(),
      applied: new Set(),
    },
    source: freshSource(),
    serial: 0,
    gone: new Set(),
  }
}

function isLoaded(model: OnDemandModel, key: number): boolean {
  return model.source.rows.has(key)
}

// After fail() after readiness the adapter's calls throw, until a reload
// starts a new sync run. The drivers then make no truncate (law-silent: a
// truncate after fail() is outside the grammars).
function adapterStopped(source: SourceModel): boolean {
  return source.gate === `crashed` || (!source.reloading && !!source.stopped)
}

// The serial of the latest load the query requested for a key and did not
// abort.
function latestLoadFor(demand: Demand, key: number): number | undefined {
  let latest: number | undefined
  for (const [serial, keys] of demand.requested)
    if (keys.has(key) && (latest === undefined || serial > latest))
      latest = serial
  return latest
}

// A replay's verdict is pending: its current attempt is open and was not
// judged failed. It decides every load that settles meanwhile.
function verdictPending(demand: Demand): boolean {
  return demand.replayActive && !demand.replayAttemptFailed
}

// A load the query requested settles. The driver has already committed its
// rows if its sync run is current; its outcome decides each key it is the
// latest load of, unless a replay's verdict is pending.
function settleDemandLoad(
  model: OnDemandModel,
  load: DemandLoad,
  succeeded: boolean,
): void {
  const { demand } = model
  demand.pending = demand.pending.filter((entry) => entry !== load)
  if (model.gate === `crashed`) return
  const decidedByVerdict = load.replay && verdictPending(demand)
  if (succeeded) {
    demand.succeeded.add(load.serial)
    for (const key of load.keys)
      if (demand.held.has(key)) demand.loaded.add(key)
    // A load's success clears the request errors of its keys (the
    // glossary: a later subset load for that demand fulfills).
    if (!decidedByVerdict)
      for (const key of load.keys) demand.failed.delete(key)
    settleReplay(model)
    return
  }
  demand.failedAt.set(load.serial, ++demand.clock)
  // A failed demand load covers nothing. A replay's own request keeps the
  // coverage of the acquisition it replays, which the replay judges. A
  // parked acquisition never loaded, so a replay's request of it is that
  // demand's own first load: its failure covers nothing either, and the next
  // demand change retries the key (law 10).
  if (
    !load.fromReplay ||
    [...load.keys].every((key) => !demand.loaded.has(key))
  )
    demand.failedLoads.add(load.serial)
  // Only the latest load of a key the query still holds decides it.
  const held = [...load.keys].filter(
    (key) => demand.held.has(key) && latestLoadFor(demand, key) === load.serial,
  )
  if (load.replay) demand.replayFailedLoads.set(load.serial, load.keys)
  if (!decidedByVerdict) {
    // Before initial-query readiness, that failure fails the query's first
    // load.
    if (model.gate === `loading`) {
      if (held.length > 0) model.gate = `error`
      return
    }
    if (load.replay && held.length > 0)
      demand.applied.add(`load fails after joining a failed replay`)
    showFailure(demand, load.serial, held)
  }
  settleReplay(model)
}

// A failed load's error shows for the held keys it still decides. Two
// requests that fail with one error are one failure: while another request
// still shows it, it keeps the place of its first failure.
function showFailure(
  demand: Demand,
  serial: number,
  keys: ReadonlyArray<number>,
): void {
  if (keys.length === 0) return
  const shownElsewhere =
    [...demand.failed].some(
      ([key, failure]) => failure === serial && !keys.includes(key),
    ) ||
    (demand.replayFailed && demand.replayErrors.includes(serial))
  for (const key of keys) demand.failed.set(key, serial)
  if (!shownElsewhere) demand.shownAt.set(serial, ++demand.clock)
}

// A replay is judged once none of its loads is pending. Its failures are
// the failed loads of its current attempt that the query still holds, for
// a held key that no later load the query holds has loaded: a churn
// replacement that loads covers the loads it replaces (law 10). It fails
// when it has one. Its verdict decides every request error of the demand
// (maintainer decision): success clears them all, and failure replaces them
// with the replay's failures, in failure order. Before initial-query
// readiness a failed replay fails the query's first load.
function settleReplay(model: OnDemandModel): void {
  const { demand } = model
  if (demand.pending.some((load) => load.replay)) return
  const open = demand.replayActive || demand.replayFailed
  demand.replayActive = false
  if (!open) return
  const at = (serial: number) => demand.failedAt.get(serial) ?? 0
  const loadedLater = (serial: number, key: number) =>
    [...demand.requested].some(
      ([later, keys]) =>
        later > serial && keys.has(key) && demand.succeeded.has(later),
    )
  const failures = [...demand.replayFailedLoads]
    .filter(([serial, keys]) =>
      [...keys].some(
        (key) => demand.held.has(key) && !loadedLater(serial, key),
      ),
    )
    .map(([serial]) => serial)
    .sort((a, b) => at(a) - at(b))
  if (failures.length === 0) {
    demand.replayFailed = false
    demand.replayAttemptFailed = false
    demand.replayErrors = []
    demand.replayFailedLoads = new Map()
    if (demand.failed.size > 0)
      demand.applied.add(
        `replay verdict replaces a single load's request error`,
      )
    demand.failed.clear()
    return
  }
  if (model.gate === `loading`) {
    model.gate = `error`
    return
  }
  // A failure the node still shows stays open: the verdict that lists it
  // again leaves it as it was, in its place and with its `at` (law 17).
  const stillShown = new Set(expectedRequestErrors(demand))
  demand.replayFailed = true
  // The attempt's failure is reported once.
  if (demand.replayAttemptFailed) return
  demand.replayAttemptFailed = true
  if (demand.failed.size > 0)
    demand.applied.add(`replay verdict replaces a single load's request error`)
  demand.failed.clear()
  demand.replayErrors = failures
  for (const serial of failures)
    if (!stillShown.has(serial)) demand.shownAt.set(serial, ++demand.clock)
    else demand.applied.add(`replay verdict lists an open failure again`)
}

// A truncate or a source reload starts a replay of the held demand. It
// replaces every load before it: the query aborts them, and the driver
// reports those aborts. A reload retires the old sync run, so its loads no
// longer apply.
function startReplay(model: OnDemandModel, cause: `reload` | `truncate`): void {
  const { demand } = model
  // A reload replays the demand when it retires the run only if the query
  // holds an acquisition: a held key with a load, parked or not. Otherwise
  // it has nothing to replay: the rows stay, and no commit of the new run
  // replays unless it replaces them.
  const holdsAcquisition = [...demand.requested].some(([, keys]) =>
    [...keys].some((key) => demand.held.has(key)),
  )
  // A replay requests parked demand too: its requests replace the parked
  // acquisitions.
  for (const load of demand.pending)
    if (load.parked) demand.requested.delete(load.serial)
  demand.pending = []
  // The new attempt is in flight; what an earlier attempt failed for does
  // not count for it.
  demand.replayFailedLoads = new Map()
  demand.replayAttemptFailed = false
  if (cause === `truncate`) demand.requested = new Map()
  if (cause === `reload` && !holdsAcquisition) return
  demand.replayActive = true
  demand.replayIssued = true
}

function changeDemand(
  demand: Demand,
  kind: `parent` | `unparent`,
  key: number,
): void {
  if (kind === `parent`) demand.held.add(key)
  else {
    demand.held.delete(key)
    demand.loaded.delete(key)
    // The error leaves when its demand retires.
    demand.failed.delete(key)
  }
  // Releasing an owner removes its work from readiness (law 9): a parked
  // load whose keys the query no longer holds holds nothing, also if the
  // query asks for those keys again, and a parked replacement that no longer
  // matches the held demand is dropped (law 10).
  const released = (load: DemandLoad) =>
    (!!load.parked && [...load.keys].every((held) => !demand.held.has(held))) ||
    (!!load.replacement &&
      (load.keys.size !== demand.held.size ||
        [...load.keys].some((held) => !demand.held.has(held))))
  for (const load of demand.pending)
    if (load.parked && released(load)) demand.requested.delete(load.serial)
  demand.pending = demand.pending.filter((load) => !released(load))
}

// A demand change while the Collection shows a failed first load starts the
// acquisition that law 10 asks for, but it parks without a request. Law 10:
// growth requests only the held keys that no live load covers (a failed load
// covers nothing); churn, a change that retires a key while it still has
// keys to request or more than one live load, requests one replacement for
// every held key.
function parkDemandChange(
  model: OnDemandModel,
  kind: `parent` | `unparent`,
): void {
  const { demand } = model
  if (model.source.gate !== `error` || demand.held.size === 0) return
  const live = [...demand.requested].filter(
    ([serial, keys]) =>
      !demand.failedLoads.has(serial) &&
      [...keys].some((key) => demand.held.has(key)),
  )
  const covered = new Set(live.flatMap(([, keys]) => [...keys]))
  // A key whose own load failed is retried, also while a replay loads it.
  const uncovered = [...demand.held].filter(
    (key) => !covered.has(key) || demand.failed.has(key),
  )
  const churn = kind === `unparent` && (uncovered.length > 0 || live.length > 1)
  const keys = new Set(churn ? demand.held : uncovered)
  if (keys.size === 0) return
  const load: DemandLoad = {
    serial: demand.lastSerial + ++demand.parks / 1000,
    keys,
    replay: demand.replayActive || demand.replayFailed,
    fromReplay: false,
    parked: true,
    replacement: churn,
  }
  demand.requested.set(load.serial, keys)
  demand.pending.push(load)
  if (load.replay) demand.replayActive = true
}

// The Collection restarted after its failed first load: its parked
// acquisitions now request, as a replay of the detached demand.
function restartParked(model: OnDemandModel): void {
  const { demand } = model
  const parked = demand.pending.filter((load) => load.parked)
  if (parked.length === 0) return
  for (const load of parked) demand.requested.delete(load.serial)
  demand.pending = demand.pending.filter((load) => !load.parked)
  demand.replayActive = true
  demand.replayIssued = true
  demand.replayAttemptFailed = false
}

// Requests the adapter saw since the last report. `aborted`: requests the
// query aborted since then. `replayMade`: a truncate or a reload in this
// step made the requests, so they belong to its replay.
function reportRequests(
  model: OnDemandModel,
  requests: ReadonlyArray<{
    serial: number
    keys: Set<number>
    thrown: boolean
  }>,
  aborted: ReadonlySet<number>,
  replayMade: boolean,
): void {
  const { demand } = model
  const fromReplay = replayMade || demand.replayIssued
  demand.replayIssued = false
  // Law 9: a demand change is one step. The loads it starts join an open
  // replay before the loads it retires stop counting, so the replay settles
  // once, after the whole change.
  const reported = requests.map((request) => {
    demand.lastSerial = Math.max(demand.lastSerial, request.serial)
    demand.parks = 0
    const load: DemandLoad = {
      serial: request.serial,
      keys: request.keys,
      replay: demand.replayActive || demand.replayFailed,
      fromReplay,
    }
    demand.requested.set(load.serial, load.keys)
    demand.pending.push(load)
    if (load.replay) demand.replayActive = true
    return { load, thrown: request.thrown }
  })
  // An aborted load is over: it decides nothing and holds nothing. The
  // replay succeeds only as a replacement for the demand that remains, and
  // fails only for a demand the query still holds when it is judged, so a
  // released load's failure does not count either.
  demand.pending = demand.pending.filter((load) => !aborted.has(load.serial))
  for (const serial of aborted) {
    demand.requested.delete(serial)
    demand.replayFailedLoads.delete(serial)
  }
  // A load that threw is a rejection, which core sees once the step's
  // synchronous work, including its aborts, is done.
  for (const { load, thrown } of reported)
    if (thrown && demand.pending.includes(load))
      settleDemandLoad(model, load, false)
  settleReplay(model)
}

// The query's status follows its source until it is ready: a crash crashes
// it at any time, and a failed first load fails the query's first load.
function projectSourceGate(model: OnDemandModel): void {
  if (model.source.gate === `crashed`) model.gate = `crashed`
  else if (model.gate === `loading` && model.source.gate === `error`)
    model.gate = `error`
}

// During the first load, the query is ready once no pending load is for a
// key it still holds: a demand it retired no longer holds readiness back. A
// replay restores the demand as one unit, so the query also waits until the
// replay settles.
function deriveDemandGate(model: OnDemandModel): void {
  const { demand } = model
  if (model.gate !== `loading` || demand.replayActive) return
  const blocking = demand.pending.some(({ serial, keys }) =>
    [...keys].some(
      (key) => demand.held.has(key) && latestLoadFor(demand, key) === serial,
    ),
  )
  if (!blocking) model.gate = `ready`
}

// The request error's frame on the query's node, by the serials of the
// failed loads: every open failure (its held keys' failed loads and a failed
// replay's), once each, in the order each was shown (maintainer decision:
// the problem lists the failures still open, oldest first). A failure that
// clears leaves the list.
function expectedRequestErrors(demand: Demand): Array<number> {
  const open = new Set([
    ...demand.failed.values(),
    ...(demand.replayFailed ? demand.replayErrors : []),
  ])
  const at = (serial: number) => demand.shownAt.get(serial) ?? 0
  return [...open].sort((a, b) => at(a) - at(b))
}

// The request error the node shows: the newest open failure, or none
// (maintainer decision, as TanStack Query's `error`).
function expectedRequestError(demand: Demand): number | null {
  return expectedRequestErrors(demand).at(-1) ?? null
}

// The query's own node against the model's request-error frame: the newest
// open failure shows (`message`, `cause`), and `errors` lists every open
// failure once, oldest first, each as the very value the adapter failed with.
function expectRequestErrors(
  node: HealthNode,
  frame: ReadonlyArray<number>,
  causes: ReadonlyMap<number, Error>,
  label: string,
): void {
  const error = node.error
  oracleAssertion(`expectRequestErrors:4354`, () =>
    expect(
      {
        message: error?.message ?? null,
        errors: error?.errors.map((failure) => failure.message) ?? [],
      },
      `${label}: request error`,
    ).toEqual({
      message: frame.length > 0 ? causes.get(frame.at(-1)!)!.message : null,
      errors: frame.map((serial) => causes.get(serial)!.message),
    }),
  )
  if (!error) return
  oracleAssertion(`expectRequestErrors:4365`, () =>
    expect(error.cause, `${label}: request error cause`).toBe(
      causes.get(frame.at(-1)!),
    ),
  )
  error.errors.forEach((failure, index) =>
    oracleAssertion(`expectRequestErrors:4369`, () =>
      expect(failure.cause, `${label}: request error ${index} cause`).toBe(
        causes.get(frame[index]!),
      ),
    ),
  )
}

// Law 17 at every `health:change` of the query, not only at a step's end.
// "Every change to the tree is announced by `health:change`", and a request
// error lists "the request failures still open". So:
//
// - Every announcement while the query is ready announces a change: it never
//   repeats the tree that the one before it showed, or that the query showed
//   before the step.
// - A failure that stays open keeps its `at`. One the model did not show
//   anew (its `shownAt` did not change) has the `at` the node showed for it
//   before, also when a request or a verdict lists it again.
//
// The driver makes `Date.now()` strictly increasing for the history, so a
// failure described anew always gets a new `at`.
// Compare identity and timestamp relations as booleans. Their truth is the
// promised observation; the wall-clock values differ between oracle runs.
function watchRequestErrorAnnouncements(query: Collection<any, any>) {
  const realNow = Date.now
  let last = 0
  Date.now = () => (last = Math.max(realNow(), last + 1))
  let announced: Array<HealthNode> = []
  const stopListening = query.on(`health:change`, () =>
    announced.push(query.health),
  )
  let before = query.health
  const seen = new Map<number, { at: number; shownAt: number | undefined }>()
  return {
    begin: () => {
      before = query.health
      announced = []
    },
    // `frame` and `shownAt` are the model's at the step's end; check only a
    // ready query, whose node `expectRequestErrors` compared with `frame`.
    check: (
      label: string,
      frame: ReadonlyArray<number> | null,
      shownAt: ReadonlyMap<number, number>,
    ) => {
      let previous = JSON.stringify(before)
      announced.forEach((tree, index) => {
        const facts = JSON.stringify(tree)
        // Checked while the query is ready: see the coverage map for a
        // crash, which the query announces twice.
        if (tree.status === `ready`)
          oracleAssertion(`watchRequestErrorAnnouncements:4416`, () =>
            expect(
              facts !== previous,
              `${label}: announcement ${index} is a change`,
            ).toBe(true),
          )
        previous = facts
      })
      if (!frame) return
      const errors = query.health.error?.errors ?? []
      frame.forEach((serial, index) => {
        const at = errors[index]!.at
        const prior = seen.get(serial)
        if (prior && prior.shownAt === shownAt.get(serial))
          oracleAssertion(`watchRequestErrorAnnouncements:4427`, () =>
            expect(
              Object.is(at, prior.at),
              `${label}: request error ${index} keeps its at`,
            ).toBe(true),
          )
        seen.set(serial, { at, shownAt: shownAt.get(serial) })
      })
    },
    stop: () => {
      stopListening()
      Date.now = realNow
    },
  }
}

// The coverage law (laws 9 and 10): once the query is ready, every key it
// holds is covered by a load the adapter still serves, by its rows, by a
// replay failure awaiting judgment, or by the request error the query shows
// for it. `served` comes from the driver's adapter calls, not from
// production state; a parked acquisition covers its keys without one.
function expectHeldDemandCovered(
  model: OnDemandModel,
  served: Iterable<Set<number>>,
  errorShown: boolean,
  label: string,
): void {
  if (model.gate !== `ready`) return
  const { demand } = model
  const live = new Set([
    ...[...served].flatMap((keys) => [...keys]),
    ...demand.pending.flatMap((load) => (load.parked ? [...load.keys] : [])),
  ])
  const judged = new Set(
    [...demand.replayFailedLoads.values()].flatMap((keys) => [...keys]),
  )
  const uncovered = [...demand.held].filter(
    (key) =>
      !live.has(key) &&
      !isLoaded(model, key) &&
      // A load of a row the provider deleted covers it with no row.
      !model.gone.has(key) &&
      !judged.has(key) &&
      !(errorShown && (demand.failed.has(key) || demand.replayFailed)),
  )
  oracleAssertion(`expectHeldDemandCovered:4469`, () =>
    expect(uncovered, `${label}: held demand is covered`).toEqual([]),
  )
}

// ---------------------------------------------------------------------------
// On-demand demand grammar
// ---------------------------------------------------------------------------

/**
 * A live query over an on-demand Collection loads only the window it shows.
 * The query holds one logical demand, its window, and the shared demand
 * model above judges it: a load that fails before the query's initial-query
 * readiness fails the query's first load; one that fails after it is a
 * request error on the query's own node, and the source stays healthy. A
 * request error clears only when a later load of the window succeeds; a
 * source's reload replays the window and clears it when that replay
 * succeeds. The source is the shared source model: its own problems after
 * readiness are health tree detail and never change the query's status, and
 * its crash crashes the query.
 *
 * The provider has rows 1 to 99. It answers a request without a limit with
 * every row, and a limited request with the rows up to the end of the
 * window. The query shows two rows ordered by id. Steps: `window` moves the
 * window two rows on; `settle-ok` settles every pending load, and any load
 * the query requests after it, until none is pending; `settle-fail` rejects
 * every pending load at once (the overlapping-load grammar owns the order of
 * two loads); `settle-aborted-fail` rejects only the loads the query aborted,
 * with an `AbortError`, as an adapter that honours the signal does, and
 * `settle-aborted-ok` serves only those loads late, as an adapter whose
 * fetch finished before it saw the abort does; `reload` reloads the source; `report`, `healthy`, and `fail`
 * are the source adapter's calls after readiness; `crash` crashes the
 * source. The source marks ready inside sync(), so a reload completes at
 * once: its first commit has no rows, whatever the adapter writes later.
 *
 * An abort ends the load (maintainer decision): its outcome decides
 * nothing. Its rejection is not a failure, so it neither shows a request
 * error nor stops a later load from clearing one, and its success clears
 * nothing, even when its rows apply as ordinary writes. The model forgets a
 * load once the driver reports its abort (`reportRequests`), so these two
 * steps add histories, not rules: a window move that aborts an earlier
 * move's load after a request error, or a reload whose replay aborts it,
 * and that aborted load settling either way before or after the current
 * load. A load tracker that counts an aborted rejection as a failure leaves
 * the error after the current load succeeds; one that lets an aborted
 * success clear the error clears it while the current load is still
 * pending.
 *
 * `reload-query` calls the query's own `reload()` while its node shows a
 * request error, no load is pending, and the source shows no problem, so
 * only the query reloads. The law (ARCHITECTURE law 9, and the maintainer
 * decision that a reload replaces rows only with a snapshot): the query's
 * own reload keeps its rows, its node's error, and `reloading` until its new
 * run's graph result is complete, which here is when the new run's window
 * load settles. That complete result is the run's snapshot. Then the node
 * drops the retired run's request errors and keeps what the new run
 * reported: its window load's failure, if it failed. The new run is a
 * fresh demand: it requests the window again, and the retired run's loads
 * decide nothing. A window move during the reload is the new run's: a
 * move whose load fails keeps the run's graph result private until the
 * app's next move (Atomic window publication), so that result is not
 * complete, and the reload keeps its rows, `reloading`, and its promise
 * until a later move's result is. A failure the new run reports shows on
 * the node at once, as a reload's new run that reports a failure reason
 * starts its own frame (maintainer decision, in the main grammar). While
 * the query's own reload is in flight, the grammar issues only settle
 * steps, window moves, restarts, and crashes (a limit).
 *
 * `restart` cleans up the query and preloads it again; the source keeps
 * its rows. Cleanup discards the window and the query's own reload in
 * flight (law 14: cleanup discards all state), so the new lifetime is a
 * first load of the initial window, also after a cleanup during the
 * query's own reload.
 *
 * The window projection keeps the window offset, the window the query shows,
 * a window move that waits for a replay, and the query's own reload. The comparison checks, after
 * every step, the query's status, its own error message, the source's node,
 * the coverage law, and, when no load is in flight and no error shows, the
 * rows in the window.
 */
type WindowStep =
  | `window`
  | `settle-ok`
  | `settle-fail`
  | `settle-aborted-fail`
  | `settle-aborted-ok`
  | `reload`
  | `reload-query`
  | `restart`
  | `report`
  | `healthy`
  | `fail`
  | `crash`

// The window projection over the shared demand model.
// `selfReload`: the query's own reload is in flight. `shown` is the request
// error frame its node keeps until the new run reports a failure or its
// result is complete. `moved`: a window move of the new run waits for its
// load. `moveFailed`: such a move's load failed, so the result stays private
// until the next move.
type WindowModel = OnDemandModel & {
  offset: number
  // The window whose load last succeeded; the query shows it.
  shown: number
  // A window move made while a replay is open, or after one failed, waits
  // for the replay; a later reload aborts that move (setWindow() rejects)
  // and returns to `replayedOffset`. A move with its own load joins the
  // replay instead, so the replay loads it.
  moveWaitsForReplay: boolean
  replayedOffset: number
  selfReload?: { shown?: Array<number>; moved: boolean; moveFailed: boolean }
}

// A new sync run of the query holds the same demand afresh: the retired
// run's loads, failures, and replays decide nothing for it. The serials and
// the clock continue, so failures stay distinguishable.
function freshQueryDemand(demand: Demand): Demand {
  return {
    ...freshOnDemandModel(demand.held).demand,
    clock: demand.clock,
    lastSerial: demand.lastSerial,
    shownAt: demand.shownAt,
    failedAt: demand.failedAt,
  }
}

// Whether `reload-query` reloads only the query itself: it is ready and shows
// a request error, no load is pending, no replay is open, and the source
// shows no problem that its reload would reload first.
function reloadsOnlyQuery(model: WindowModel): boolean {
  const { demand, source } = model
  return (
    model.gate === `ready` &&
    model.selfReload === undefined &&
    expectedRequestError(demand) !== null &&
    demand.pending.length === 0 &&
    !demand.replayActive &&
    source.gate === `ready` &&
    !source.reloading &&
    source.stopped === null
  )
}

function applyWindowStep(model: WindowModel, step: WindowStep): void {
  if (model.gate === `crashed`) return
  const { source, demand } = model
  switch (step) {
    case `window`:
      if (model.gate !== `ready`) return
      if (demand.replayActive || demand.replayFailed) {
        if (!model.moveWaitsForReplay) model.replayedOffset = model.offset
        model.moveWaitsForReplay = true
      }
      model.offset += 2
      // A move ends a failed move's privacy; its own load now decides.
      if (model.selfReload)
        Object.assign(model.selfReload, { moved: true, moveFailed: false })
      return
    // The driver settles loads and reports each outcome.
    case `settle-ok`:
    case `settle-fail`:
    case `settle-aborted-fail`:
    case `settle-aborted-ok`:
      return
    case `reload`: {
      const starts = !source.reloading && source.gate !== `crashed`
      applySourceStep(model, source, `source`, { kind: `reload` })
      if (!starts) break
      // The new run marks ready inside sync(), before any commit: the reload
      // completes at once and keeps the rows, and its replay loads the
      // window again.
      applySourceStep(model, source, `source`, { kind: `mark-ready` })
      if (model.moveWaitsForReplay) {
        model.offset = model.replayedOffset
        model.moveWaitsForReplay = false
      }
      startReplay(model, `reload`)
      break
    }
    case `reload-query`: {
      if (!reloadsOnlyQuery(model)) return
      // The node keeps what it shows. The new run's demand is fresh.
      model.selfReload = {
        shown: expectedRequestErrors(demand),
        moved: false,
        moveFailed: false,
      }
      // The retired run ends a window move that waits for a replay, as a
      // source reload does (law 14: retiring the run rejects its replay
      // barrier): the window returns to the one before that move.
      if (model.moveWaitsForReplay) model.offset = model.replayedOffset
      model.demand = freshQueryDemand(demand)
      model.moveWaitsForReplay = false
      return
    }
    case `restart`:
      // Cleanup discards the query's state, its own reload in flight
      // included; the new lifetime's first load requests the initial window.
      Object.assign(model, {
        gate: `loading`,
        demand: freshQueryDemand(demand),
        offset: 0,
        shown: 0,
        moveWaitsForReplay: false,
        replayedOffset: 0,
        selfReload: undefined,
      })
      return
    default:
      applySourceStep(model, source, `source`, { kind: step })
  }
  projectSourceGate(model)
}

// The loads of a step settled at the adapter. A settled window move shows
// its window; a failed one keeps the last good window, and the app retries
// with setWindow(). A move that requested no load is served from rows the
// query already loaded, unless it waits for a replay.
function settleWindow(
  model: WindowModel,
  step: WindowStep,
  settled: number,
  inFlight: number,
): void {
  const reload = model.selfReload
  if (reload) {
    // A move of the new run whose load failed keeps the run's result
    // private until the next move.
    if (step === `settle-fail` && settled > 0 && reload.moved)
      reload.moveFailed = true
    // A failure the new run reports replaces the frame the node kept.
    if (expectedRequestErrors(model.demand).length > 0) reload.shown = undefined
    // The query's own reload completes when its new run's result is
    // complete: its loads settled, or its move needed none, and no failed
    // move keeps it private. That result is the run's snapshot.
    if (
      inFlight === 0 &&
      (settled > 0 || step === `window`) &&
      !reload.moveFailed
    )
      model.selfReload = undefined
  }
  if ((step === `settle-ok` || step === `settle-fail`) && settled > 0)
    model.moveWaitsForReplay = false
  if (step === `settle-ok` && settled > 0) model.shown = model.offset
  if (step === `settle-fail` && settled > 0) model.offset = model.shown
  if (step === `window` && inFlight === 0 && !model.moveWaitsForReplay)
    model.shown = model.offset
}

// A direct subscriber with the initial state on an on-demand Collection.
// Within one Collection lifetime its applied rows equal the Collection's rows
// at every step, also while a reload's or a truncate's replay is in flight or
// after it fails. The driver answers its own subset requests at once, with
// no rows, and keeps them out of the model: it observes, it asks for nothing.
// `boundary.owns` tells the loader which requests are the subscriber's.
function watchDirectly(
  collection: Collection<Row, number>,
  boundary: { owns: (options: LoadSubsetOptions) => boolean },
) {
  const rows = new Map<number, number>()
  const current: { subscription?: unknown } = {}
  // Its requests during subscribeChanges() come before it returns.
  boundary.owns = (options) =>
    current.subscription === undefined ||
    options.subscription === current.subscription
  current.subscription = collection.subscribeChanges(
    (changes) => {
      for (const change of changes) {
        if (change.type === `delete`) rows.delete(change.key)
        else rows.set(change.key, change.value.parentId)
      }
    },
    { includeInitialState: true },
  )
  return {
    check: (label: string) =>
      oracleAssertion(`watchDirectly:4744`, () =>
        expect(
          [...rows].sort(([a], [b]) => a - b),
          `${label}: direct subscriber rows`,
        ).toEqual(
          collection.toArray
            .map((row): [number, number] => [row.id, row.parentId])
            .sort(([a], [b]) => a - b),
        ),
      ),
    stop: () =>
      (current.subscription as { unsubscribe: () => void }).unsubscribe(),
  }
}

// The states the window grammar's later laws depend on (ORC-015). Only the
// generated property records them.
const demandReachStates = [
  `window move waits for a replay`,
  `direct subscriber during a replay`,
  // An aborted load settles while a request error shows and a load the query
  // did not abort is still pending: the history that separates "an aborted
  // outcome decides nothing" from treating it as a failure or a success.
  `aborted load rejects beside a pending load after a request error`,
  `aborted load succeeds beside a pending load after a request error`,
  `query's own reload with a request error`,
  // A window move of the new run fails while the query's own reload waits:
  // the history that separates "the reload completes with its snapshot"
  // from completing it at the run's readiness without one.
  `failed window move during the query's own reload`,
  // Cleanup while the query's own reload is in flight, then a fresh start:
  // the history that separates "cleanup discards the window" from keeping
  // it because a reload was in flight when the run retired.
  `cleanup during the query's own reload`,
] as const
type DemandReach = {
  reach: (state: (typeof demandReachStates)[number]) => void
}

async function runDemandHistory(
  steps: ReadonlyArray<WindowStep>,
  directSubscriber = false,
  reach?: DemandReach,
) {
  const model: WindowModel = {
    ...freshOnDemandModel([windowDemand]),
    offset: 0,
    shown: 0,
    moveWaitsForReplay: false,
    replayedOffset: 0,
  }
  // The source marks ready inside sync().
  applySourceStep(model, model.source, `source`, { kind: `mark-ready` })
  // Loads in flight at the adapter, and what the adapter saw since the last
  // report: each request, and which of them the query aborted.
  const loads: Array<{
    serial: number
    deferred: ReturnType<typeof createDeferred<void>>
  }> = []
  const requests: Array<{
    serial: number
    keys: Set<number>
    thrown: boolean
  }> = []
  const aborted = new Set<number>()
  // Every load the query aborted, kept after it is reported, so the
  // `settle-aborted-*` steps can settle only those loads at the adapter.
  const abortedLoads = new Set<number>()
  // The sync run each load belongs to; a retired run's load commits nothing.
  const loadRuns = new Map<number, number>()
  // Each failed load's cause, by serial.
  const causes = new Map<number, Error>()
  let serials = 0
  let run = 0
  let failures = 0
  let params!: SyncParams
  const boundary = { owns: (_options: LoadSubsetOptions) => false }
  const source = createCollection<Row, number>({
    id: `health-demand-${Math.random().toString(36).slice(2)}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    gcTime: 0,
    sync: {
      sync: (next) => {
        params = next
        const thisRun = ++run
        // Rows this sync run has served; a reload's run serves them again.
        const served = new Set<number>()
        next.markReady()
        return {
          loadSubset: (options: LoadSubsetOptions) => {
            if (boundary.owns(options)) return true
            const serial = ++serials
            const deferred = createDeferred<void>()
            loads.push({ serial, deferred })
            loadRuns.set(serial, thisRun)
            requests.push({
              serial,
              keys: new Set([windowDemand]),
              thrown: false,
            })
            // An aborted load still finishes: its rows apply if its run
            // serves it.
            options.signal?.addEventListener(`abort`, () => {
              aborted.add(serial)
              abortedLoads.add(serial)
            })
            const end = options.limit === undefined ? 99 : model.offset + 2
            return deferred.promise.then(() => {
              next.begin()
              for (let id = 1; id <= end; id++) {
                if (served.has(id)) continue
                served.add(id)
                next.write({ type: `insert`, value: { id, parentId: id } })
              }
              next.commit()
            })
          },
        }
      },
    },
  })
  const report = (replayMade: boolean) => {
    reportRequests(model, requests.splice(0), aborted, replayMade)
    aborted.clear()
  }
  // Settle loads at the adapter and report each outcome to the model.
  // `onlyAborted` settles only the loads the query aborted; a rejected one
  // rejects with an `AbortError`, as an adapter that honours the signal does.
  const settle = (succeeded: boolean, onlyAborted = false) => {
    const picked: typeof loads = []
    for (let index = loads.length - 1; index >= 0; index--)
      if (!onlyAborted || abortedLoads.has(loads[index]!.serial))
        picked.unshift(...loads.splice(index, 1))
    const message = `root load ${++failures} failed`
    for (const { serial, deferred } of picked) {
      if (succeeded && loadRuns.get(serial) === run)
        commitLoad(model, model.source, [windowDemand])
      const load = model.demand.pending.find((entry) => entry.serial === serial)
      const cause = onlyAborted
        ? Object.assign(new Error(`root load ${serial} aborted`), {
            name: `AbortError`,
          })
        : new Error(message)
      if (!succeeded) causes.set(serial, cause)
      if (load) settleDemandLoad(model, load, succeeded)
      if (succeeded) deferred.resolve()
      else deferred.reject(cause)
    }
    return picked.length
  }
  const query = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .orderBy(({ row }) => row.id)
      .limit(2),
  )
  const consoleError = console.error
  console.error = () => {}
  let watcher: ReturnType<typeof watchDirectly> | undefined
  let watch: ReturnType<typeof watchRequestErrorAnnouncements> | undefined
  // The frame the query's node shows: during its own reload, the one it
  // keeps until the reload completes.
  const shownFrame = () =>
    model.selfReload?.shown ?? expectedRequestErrors(model.demand)
  try {
    void query.preload().catch(() => undefined)
    await flushPromises()
    if (directSubscriber) watcher = watchDirectly(source, boundary)
    report(false)
    deriveDemandGate(model)
    watch = watchRequestErrorAnnouncements(query)
    // The query's rows when its own reload started: it shows them until the
    // reload completes.
    let rowsAtSelfReload: Array<number> = []
    // The promise of the query's own reload is still pending.
    let reloadPending = false
    for (const [index, step] of steps.entries()) {
      const label = `step ${index} ${step}`
      if (
        model.selfReload &&
        step !== `settle-ok` &&
        step !== `settle-fail` &&
        step !== `window` &&
        step !== `restart` &&
        step !== `crash`
      )
        continue
      watch.begin()
      const selfReloads = step === `reload-query` && reloadsOnlyQuery(model)
      if (selfReloads) {
        reach?.reach(`query's own reload with a request error`)
        rowsAtSelfReload = query.toArray.map((row) => row.id)
      }
      if (step === `restart` && model.selfReload)
        reach?.reach(`cleanup during the query's own reload`)
      const restarts = step === `restart` && model.gate !== `crashed`
      applyWindowStep(model, step)
      if (model.moveWaitsForReplay)
        reach?.reach(`window move waits for a replay`)
      if (directSubscriber && model.demand.replayActive)
        reach?.reach(`direct subscriber during a replay`)
      let settled = 0
      if (step === `window`) {
        if (query.status === `ready`)
          void Promise.resolve(
            query.utils.setWindow({ offset: model.offset, limit: 2 }),
          ).catch(() => undefined)
      } else if (step === `settle-ok`) {
        // Ordered loading may follow a load with more requests; settle until
        // the window asks for nothing more.
        for (let round = 0; round < 5 && loads.length > 0; round++) {
          settled += settle(true)
          await flushPromises()
          report(false)
        }
      } else if (step === `settle-fail`) {
        settled = settle(false)
      } else if (
        step === `settle-aborted-fail` ||
        step === `settle-aborted-ok`
      ) {
        const errorShown = expectedRequestError(model.demand) !== null
        const aborts = settle(step === `settle-aborted-ok`, true)
        if (
          aborts > 0 &&
          errorShown &&
          loads.some(({ serial }) => !abortedLoads.has(serial))
        )
          reach?.reach(
            step === `settle-aborted-ok`
              ? `aborted load succeeds beside a pending load after a request error`
              : `aborted load rejects beside a pending load after a request error`,
          )
      } else if (step === `reload`) {
        void source.reload().catch(() => undefined)
      } else if (step === `reload-query`) {
        if (selfReloads) {
          reloadPending = true
          const settles = () => (reloadPending = false)
          query.reload().then(settles, settles)
        }
      } else if (step === `restart`) {
        if (restarts) {
          await query.cleanup()
          void query.preload().catch(() => undefined)
        }
      } else if (step === `crash`) {
        source._lifecycle.crash(new Error(`source crashed`))
      } else {
        try {
          if (step === `report`) params.reportError(new Error(`source problem`))
          else if (step === `healthy`) params.reportHealthy()
          else params.fail(new Error(`source gave up`))
        } catch {
          // After fail(), the adapter's calls throw; the model predicts that.
        }
      }
      await flushPromises()
      report(step === `reload`)
      settleWindow(model, step, settled, loads.length)
      deriveDemandGate(model)

      oracleAssertion(`runDemandHistory:5003`, () =>
        expect(query.status, `${label}: query status`).toBe(model.gate),
      )
      watcher?.check(label)
      const shownError = expectedRequestError(model.demand)
      if (model.gate === `ready`) {
        expectRequestErrors(
          query.health,
          model.selfReload?.shown ?? expectedRequestErrors(model.demand),
          causes,
          label,
        )
        oracleAssertion(`runDemandHistory:5013`, () =>
          expect(query.health.reloading, `${label}: query reloading`).toBe(
            model.selfReload !== undefined,
          ),
        )
        // Its promise settles when it completes, and not before.
        oracleAssertion(`runDemandHistory:5017`, () =>
          expect(reloadPending, `${label}: query reload pending`).toBe(
            model.selfReload !== undefined,
          ),
        )
      }
      if (model.selfReload?.moveFailed)
        reach?.reach(`failed window move during the query's own reload`)
      watch.check(
        label,
        model.gate === `ready` ? shownFrame() : null,
        model.demand.shownAt,
      )
      if (model.gate === `ready` && model.selfReload)
        oracleAssertion(`runDemandHistory:5029`, () =>
          expect(
            query.toArray.map((row) => row.id),
            `${label}: rows during the query's own reload`,
          ).toEqual(rowsAtSelfReload),
        )
      // With no load in flight, the reported window is the one the query
      // shows: a move that failed, also through a failed replay, does not
      // advance it (Atomic window publication).
      if (model.gate === `ready` && loads.length === 0)
        oracleAssertion(`runDemandHistory:5037`, () =>
          expect(
            query.utils.getWindow()?.offset,
            `${label}: reported window`,
          ).toBe(model.shown),
        )
      expectHeldDemandCovered(
        model,
        loads.map(() => new Set([windowDemand])),
        query.health.error !== null,
        label,
      )
      const sourceHealthNode = query.health.sources[0]!
      if (model.source.gate !== `crashed`) {
        oracleAssertion(`runDemandHistory:5049`, () =>
          expect(
            sourceHealthNode.failureReason?.message ?? null,
            `${label}: source failureReason`,
          ).toBe(
            model.source.stopped
              ? null
              : (model.source.failures.at(-1)?.message ?? null),
          ),
        )
        oracleAssertion(`runDemandHistory:5057`, () =>
          expect(
            sourceHealthNode.error?.message ?? null,
            `${label}: source error`,
          ).toBe(model.source.stopped?.message ?? null),
        )
      }
      if (
        model.gate === `ready` &&
        loads.length === 0 &&
        shownError === null &&
        !model.selfReload
      ) {
        oracleAssertion(`runDemandHistory:5068`, () =>
          expect(
            query.toArray.map((row) => row.id),
            `${label}: window rows`,
          ).toEqual([model.shown + 1, model.shown + 2]),
        )
      }
    }
  } finally {
    console.error = consoleError
    watch?.stop()
    watcher?.stop()
    for (const { deferred } of loads.splice(0)) deferred.resolve()
    await query.cleanup()
    await source.cleanup({ dependents: true })
  }
}

describe(`on-demand demand grammar`, () => {
  // Named histories, one per distinction the law draws.
  const named: Record<string, ReadonlyArray<WindowStep>> = {
    'a failed load after readiness is a request error, and a later load clears it':
      [`settle-ok`, `window`, `settle-fail`, `window`, `settle-ok`],
    'a failed first load fails the query': [`settle-fail`],
    'a reload aborts a window move that waits for an earlier replay': [
      `settle-ok`,
      `reload`,
      `window`,
      `reload`,
      `settle-ok`,
    ],
    'a window move with its own load joins the next replay': [
      `settle-ok`,
      `window`,
      `reload`,
      `settle-ok`,
    ],
    "a failed source reload's replay is a request error": [
      `settle-ok`,
      `window`,
      `reload`,
      `settle-fail`,
    ],
    'a reload keeps a window move that joined the replay and aborts a later one':
      [`settle-ok`, `window`, `reload`, `window`, `reload`, `settle-ok`],
    'a reload aborts a window move that waits after a failed replay': [
      `settle-ok`,
      `reload`,
      `settle-fail`,
      `window`,
      `reload`,
      `settle-ok`,
    ],
    // A replay that fails after an earlier failed window load: the replay's
    // verdict decides every request error of its demand, so its failures
    // replace the window load's (maintainer decision: coarse verdict).
    "a failed replay's verdict replaces a failed window load's error": [
      `settle-ok`,
      `window`,
      `settle-fail`,
      `reload`,
      `settle-fail`,
    ],
    "a successful replay clears the replay's request error": [
      `settle-ok`,
      `reload`,
      `settle-fail`,
      `reload`,
      `settle-ok`,
    ],
    "the source's own problems stay on its node": [
      `settle-ok`,
      `report`,
      `window`,
      `fail`,
      `settle-ok`,
      `crash`,
    ],
    // After a request error, the app retries with a window move, and a
    // source reload aborts that retry's load while its replay loads the
    // window again. The abort ends the retry: its rejection is not a success,
    // and the error stays until the replay's verdict.
    "an aborted retry's rejection leaves the request error to the replay": [
      `settle-ok`,
      `window`,
      `settle-fail`,
      `window`,
      `reload`,
      `settle-aborted-fail`,
      `settle-ok`,
    ],
    // A window retry whose load joined a replay fails with it: the move
    // rejects without advancing the window, so a later reload's successful
    // replay shows the last good window, not the rejected one.
    'a later replay does not revive a window move that a failed replay rejected':
      [
        `settle-ok`,
        `window`,
        `settle-fail`,
        `window`,
        `reload`,
        `settle-fail`,
        `reload`,
        `settle-ok`,
      ],
    // The replay that replaced the retry fails: its verdict replaces the
    // earlier failure with its own.
    "a failed replay's verdict replaces the failure of the retry it replaced": [
      `settle-ok`,
      `window`,
      `settle-fail`,
      `window`,
      `reload`,
      `settle-fail`,
    ],
    // The same retry, served late after its abort: its success decides
    // nothing either.
    "an aborted retry's success leaves the request error to the replay": [
      `settle-ok`,
      `window`,
      `settle-fail`,
      `window`,
      `reload`,
      `settle-aborted-ok`,
      `settle-fail`,
    ],
  }
  // The query's own reload keeps its rows and its node until its new run's
  // load settles; then the node shows only what the new run reported.
  named[
    `a query's own reload keeps its rows and error until its new run loads`
  ] = [`settle-ok`, `window`, `settle-fail`, `reload-query`, `settle-ok`]
  // The query's own reload keeps a window it already showed.
  named[`a query's own reload keeps the window it shows`] = [
    `settle-ok`,
    `window`,
    `settle-ok`,
    `window`,
    `settle-fail`,
    `reload-query`,
    `settle-ok`,
  ]
  named[`a query's own reload after a window move waits for its new run`] = [
    `settle-ok`,
    `reload`,
    `settle-fail`,
    `window`,
    `reload-query`,
    `settle-ok`,
  ]
  named[`a query's own reload shows its new run's failed load`] = [
    `settle-ok`,
    `window`,
    `settle-fail`,
    `reload-query`,
    `settle-fail`,
  ]
  // A move of the new run fails: the reload waits, with the kept rows, for
  // the app's next move, whose load completes it.
  named[
    `a failed window move keeps the query's own reload until a later move loads`
  ] = [
    `settle-ok`,
    `window`,
    `settle-fail`,
    `reload-query`,
    `window`,
    `settle-fail`,
    `window`,
    `settle-ok`,
  ]
  // Cleanup during the query's own reload discards the window it kept.
  named[`a cleanup during the query's own reload discards its window`] = [
    `settle-ok`,
    `window`,
    `settle-ok`,
    `window`,
    `settle-fail`,
    `reload-query`,
    `restart`,
    `settle-ok`,
  ]
  // Each named history replays through the demand driver and its
  // independent model, as the generated property's histories do. The
  // generated arbitrary maps its steps without an unmapper, so it cannot
  // take these back; they register as one enumerated property.
  const namedDemandHistories = Object.entries(named).map(([name, steps]) => ({
    name,
    steps,
  }))
  oracleProperty<(typeof namedDemandHistories)[number], Verdict>({
    id: `source-health.on-demand-fixed`,
    law: {
      statement: `Window demand, replay, source health and atomic publication refine the shared independent demand model.`,
      authority: `The demand and window laws and source model stated above.`,
      limits: `The named histories, which the generated arbitrary cannot take back; each is replayed through the same demand driver and model.`,
    },
    owns: [
      `src/collection/health-tree.ts`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts`,
    ],
    histories: namedDemandHistories,
    label: ({ name }) => name,
    model: recordedAssertionJudgment,
    driver: (history, observe) =>
      recordAssertionJudgment(
        `source-health.on-demand-fixed`,
        history,
        observe,
        () => runDemandHistory(history.steps),
      ),
    check: forwardAssertionJudgment,
  })

  const step = fc.constantFrom<WindowStep>(
    `window`,
    `settle-ok`,
    `settle-fail`,
    `settle-aborted-fail`,
    `settle-aborted-ok`,
    `reload`,
    `reload-query`,
    `restart`,
    `report`,
    `healthy`,
    `fail`,
    `crash`,
  )
  // A prefix that enters a declared reach state that random steps alone
  // rarely reach at the base run count; random steps follow it.
  const demandReachPrefixes: ReadonlyArray<ReadonlyArray<WindowStep>> = [
    [`settle-ok`, `reload`, `window`],
    [`settle-ok`, `reload`, `settle-fail`, `window`],
    // A request error, a retrying window move, and a reload that aborts the
    // retry's load while the replay's own load is pending; then the aborted
    // load settles either way.
    [
      `settle-ok`,
      `window`,
      `settle-fail`,
      `window`,
      `reload`,
      `settle-aborted-fail`,
    ],
    [
      `settle-ok`,
      `window`,
      `settle-fail`,
      `window`,
      `reload`,
      `settle-aborted-ok`,
    ],
    // A request error, then the query's own reload.
    [`settle-ok`, `window`, `settle-fail`, `reload-query`],
    // The query's own reload, then a failed move of its new run.
    [
      `settle-ok`,
      `window`,
      `settle-fail`,
      `reload-query`,
      `window`,
      `settle-fail`,
    ],
    // A moved window, the query's own reload, and a cleanup during it.
    [
      `settle-ok`,
      `window`,
      `settle-ok`,
      `window`,
      `settle-fail`,
      `reload-query`,
      `restart`,
    ],
  ]
  // Each prefix also runs as a fixed example, first in every run and on top
  // of the random histories, with a direct subscriber. The reach check fails
  // for a declared state that these examples do not enter.
  const demandExamples = demandReachPrefixes.map(
    (prefix): [Array<WindowStep>, boolean] => [[...prefix], true],
  )
  const demandArbitrary = fc.tuple(
    fc
      .tuple(
        fc.option(fc.constantFrom(...demandReachPrefixes), { freq: 4 }),
        fc.array(step, { maxLength: 10 }),
      )
      .map(([prefix, rest]): Array<WindowStep> => [...(prefix ?? []), ...rest]),
    fc.boolean(),
  )
  type DemandHistory = [Array<WindowStep>, boolean]
  let counts = new Map(demandReachStates.map((state) => [state, 0]))
  let fixed = new Set<(typeof demandReachStates)[number]>()
  let campaign = false
  beforeEach(async ({ task }) => {
    campaign = task.name === `random seed: generated`
    counts = new Map(demandReachStates.map((state) => [state, 0]))
    fixed = new Set()
    if (!campaign || oracleReplayRequested()) return
    // Keep examples before the base random histories, as in the old runner.
    for (const [steps, directSubscriber] of demandExamples)
      await withDeadline(
        runDemandHistory(
          steps,
          directSubscriber,
          healthHistoryReach(counts, () => {}, fixed),
        ),
      )
  })
  afterEach(({ task }) => {
    if (!campaign || task.result?.state === `fail`) return
    assertHealthReach(`source-health.on-demand`, counts, fixed)
    process.stdout.write(
      `source-health.on-demand minimums ${JSON.stringify(Object.fromEntries(counts))}\n`,
    )
  })
  oracleProperty<DemandHistory, Verdict>({
    id: `source-health.on-demand`,
    law: {
      statement: `Window demand, replay, source health and atomic publication refine the shared independent demand model.`,
      authority: `The demand and window laws and source model stated above.`,
      limits: `The unchanged reach prefixes, ten-step suffix, direct-subscriber choices and adapter-abort contract.`,
    },
    owns: [
      `src/collection/health-tree.ts`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts`,
    ],
    histories: {
      arbitrary: demandArbitrary,
      runs: 60,
      fixedSeeds: [],
      measured: demandReachStates,
    },
    model: recordedAssertionJudgment,
    driver: (history, observe) =>
      recordAssertionJudgment(
        `source-health.on-demand`,
        history,
        observe,
        () => {
          const [steps, directSubscriber] = history
          return withDeadline(
            runDemandHistory(
              steps,
              directSubscriber,
              healthHistoryReach(counts, observe),
            ),
          )
        },
      ),
    check: forwardAssertionJudgment,
    timeout: 120_000,
  })
})

// ---------------------------------------------------------------------------
// Lazy join demand grammar
// ---------------------------------------------------------------------------

/**
 * A live query that left-joins an eager parent Collection to an on-demand
 * child Collection loads the children of the parents it shows: it holds one
 * demand key per parent. The shared demand model above judges every load,
 * and the shared source model keeps the child Collection. Each parent shows
 * its child while the child Collection has that child's row.
 *
 * Steps: `parent` adds parent 1, 2, or 3, and `unparent` removes it;
 * `truncate` commits the child adapter's truncate; `child-ready` calls a
 * held markReady(); the other steps are as in the window grammar. The driver
 * reports each load's requested keys from the adapter boundary, and the
 * model judges outcomes. Every failure and every throw has its own message,
 * which the driver records by the load's serial. The comparison checks the
 * query's status, which request error its node shows (the message of the
 * failure the model shows, or none), the coverage law, the keys a truncate replay
 * requests, and, when no load is pending and no replay is open or failed,
 * each parent row and its child and the rows an Effect over the same join
 * received. While a replay is open or failed the query keeps its last
 * complete publication private (law 9), which the model does not track, so
 * the rows check waits for the replay to succeed. A history can end with a
 * cleanup during a reload of the child, from any of the four notifications
 * (see `LazyEnding` beside the driver).
 *
 * The child adapter is a diffing adapter that honours aborts: it writes an
 * `update` for a child the Collection holds and an `insert` for any other,
 * and it rejects a load whose signal aborts with an `AbortError`. Each sync
 * run serves its own version of a child, so a reload's replay updates a
 * kept child with a changed value. An adapter that ignores aborts is
 * outside the contract (maintainer decision): core no longer models a load
 * it still serves after the abort. `remote-delete` removes a child at the
 * provider with no stream event: the Collection keeps the row, also across
 * a reload, since a reload deletes only what its run deletes (maintainer
 * decision, issue #2269).
 */
// `settle-ok` and `settle-fail` settle every pending load; the `first` and
// `last` forms settle only the oldest or the newest one. `throw-next` makes
// the next load the query requests throw synchronously, which is a
// rejection (maintainer decision).
type LazyStep =
  | { kind: `parent` | `unparent`; key: RowKey }
  // The provider deletes the child of parent `key`, and no stream event
  // tells the Collection, which keeps its row.
  | { kind: `remote-delete`; key: RowKey }
  | {
      kind:
        | `settle-ok`
        | `settle-fail`
        | `settle-first-ok`
        | `settle-first-fail`
        | `settle-last-ok`
        | `settle-last-fail`
        | `throw-next`
        | `reload-in-load`
        | `reload`
        | `truncate`
        | `child-ready`
        | `report`
        | `fail`
        | `crash`
    }

// Keys a subset request asks for, read from its predicate's literal values.
function requestedKeys(options: LoadSubsetOptions): Set<number> {
  const keys = new Set<number>()
  const visit = (node: unknown): void => {
    if (typeof node === `number`) keys.add(node)
    else if (Array.isArray(node)) node.forEach(visit)
    else if (node && typeof node === `object`) {
      const { type, value, args } = node as {
        type?: string
        value?: unknown
        args?: Array<unknown>
      }
      if (type === `val`) visit(value)
      else args?.forEach(visit)
    }
  }
  visit(options.where)
  return keys
}

// The lazy projection over the shared demand model: `parent` and
// `unparent` change the held demand, and the Collection steps go through
// the source layer. `holdChildReady`: every child sync run holds markReady()
// until a `child-ready` step; otherwise it marks ready inside sync() or at
// once after it, within the step.
function applyLazyStep(
  model: OnDemandModel,
  step: LazyStep,
  holdChildReady: boolean,
): void {
  if (model.gate === `crashed`) return
  const { source } = model
  const failedFirstLoad = source.gate === `error`
  switch (step.kind) {
    case `parent`:
    case `unparent`: {
      // Adding a held key or removing one not held changes no demand. Every
      // parent flows into the join, also under an ordered window, which
      // limits the join's output: the query holds every parent's child.
      if (model.demand.held.has(step.key) === (step.kind === `parent`)) return
      changeDemand(model.demand, step.kind, step.key)
      parkDemandChange(model, step.kind)
      return
    }
    // Settle steps reach the model one load at a time, from the driver.
    case `settle-ok`:
    case `settle-fail`:
    case `settle-first-ok`:
    case `settle-first-fail`:
    case `settle-last-ok`:
    case `settle-last-fail`:
    case `throw-next`:
    case `reload-in-load`:
      // A reload from inside the adapter's loadSubset call rejects and
      // changes nothing, as one from inside sync() does.
      return
    case `remote-delete`:
      model.gone.add(step.key)
      return
    case `reload`: {
      // A reload in flight returns its promise; a crashed child rejects.
      const starts = !source.reloading && source.gate !== `crashed`
      applySourceStep(model, source, `source`, { kind: `reload` })
      if (!starts) break
      startReplay(model, `reload`)
      if (!holdChildReady)
        applySourceStep(model, source, `source`, { kind: `mark-ready` })
      break
    }
    case `truncate`: {
      if (adapterStopped(source)) return
      // The adapter replaces every row in the same sync run, as a
      // must-refetch does, and its truncate replay loads the demand again.
      // That holds during a reload too, also after the reload's own replay
      // began or settled: the truncate deleted what it loaded.
      applySourceStep(model, source, `source`, {
        kind: `truncate`,
        markReady: false,
      })
      applySourceStep(model, source, `source`, { kind: `commit` })
      startReplay(model, `truncate`)
      break
    }
    // The held markReady() of the child's current sync run.
    case `child-ready`:
      applySourceStep(model, source, `source`, { kind: `mark-ready` })
      break
    default:
      applySourceStep(model, source, `source`, { kind: step.kind })
  }
  // A Collection that leaves its failed first load restarts its parked
  // demand.
  if (failedFirstLoad && source.gate !== `error`) restartParked(model)
  projectSourceGate(model)
}

// The states the lazy grammar's later laws depend on (ORC-015). Only the
// generated property records them.
const lazyHostState = `ordered lazy query after load settlement`
const lazyReachStates = [
  `reload during the first load`,
  `truncate while a reload is in flight`,
  `replay load fails`,
  `load throws`,
  `direct subscriber during a replay`,
  `effect compared at a quiet checkpoint`,
  `request error shown`,
  `coverage checked during an open replay`,
  `parked demand during a replay`,
  `reload from inside loadSubset`,
  `reload from inside a deferred first load`,
  `cleanup from the Collection's health:change during a reload`,
  `cleanup from the query's health:change during a reload`,
  `cleanup from loadingSubset:change during a reload`,
  `cleanup from a subscription's status:change during a reload`,
  `several request errors open`,
  `load fails after joining a failed replay`,
  `replay verdict replaces a single load's request error`,
  `failed replay lists several failed loads`,
  `reload keeps a row the provider deleted`,
  `replay verdict lists an open failure again`,
  lazyHostState,
] as const
type LazyReach = { reach: (state: (typeof lazyReachStates)[number]) => void }

// `asyncChildReady`: the child Collection's reload calls markReady() after
// sync() returns, so its loads in flight settle before the replay exists.
// `deferredStart`: the child's start is deferred, as a render defers a
// source's start, and the query's preload, which is independent demand,
// releases it, so its first load enters the adapter from the deferred start. With `reload-in-first-load`, that load
// calls children.reload() inside loadSubset, which must reject (a reload
// from inside loadSubset, however the call entered the adapter).
// `holdChildReady`: every child sync run holds markReady() until a
// `child-ready` step, so the child can still be `loading` when it reloads,
// and its reload stays in flight past the new run's first commit.
// `ending`: the history ends with a cleanup during a reload of the child
// (see "Cleanup during a reload"): `cleanup()`, or with `dependents`
// `cleanup({ dependents: true })`, from the first notification `at` names.
// The model is an ordinary cleanup, admitted as any cleanup is (a plain one
// refuses while an Effect reads the child): the child ends `cleaned-up` with no sync
// run live at its adapter and the reload settled; a cascade also ends the
// query and the Effect. A plain cleanup under the query is a query failure
// that this grammar does not judge. Then a fresh start commits one row, and
// that row is both the child's rows and its diff baseline: nothing of the
// reload stayed armed.
type LazyEnding = { at: ReloadNotice; dependents: boolean }
async function runLazyHistory(
  steps: ReadonlyArray<LazyStep>,
  {
    asyncChildReady = false,
    holdChildReady = false,
    directSubscriber = false,
    withEffect = false,
    window,
    reach,
    requests: expectedRequests,
    deferredStart,
    ending,
  }: {
    ending?: LazyEnding
    deferredStart?: `plain` | `reload-in-first-load`
    // The query orders parents by id and shows the first `window`.
    window?: number
    // By step index, the keys of each request the adapter receives in that
    // step. A fixed history asserts production's requests where a parked
    // prediction rests on them.
    requests?: Readonly<Record<number, ReadonlyArray<ReadonlyArray<number>>>>
    asyncChildReady?: boolean
    holdChildReady?: boolean
    directSubscriber?: boolean
    withEffect?: boolean
    reach?: LazyReach
  } = {},
) {
  const model = freshOnDemandModel([1])
  // Without a held markReady(), the child marks ready inside sync().
  if (!holdChildReady)
    applySourceStep(model, model.source, `source`, { kind: `mark-ready` })
  // Loads in flight at the adapter, oldest first, and what the adapter saw
  // since the last report: each request, and which of them were aborted or
  // threw.
  const loads: Array<{
    serial: number
    deferred: ReturnType<typeof createDeferred<void>>
  }> = []
  const requests: Array<{
    serial: number
    keys: Set<number>
    thrown: boolean
  }> = []
  const aborted = new Set<number>()
  // Adapter loads not yet settled or aborted: what the adapter still serves.
  const live = new Map<number, Set<number>>()
  // The keys and the child sync run of every request; a retired run's load
  // commits nothing.
  const loadKeys = new Map<number, Set<number>>()
  const loadRuns = new Map<number, number>()
  let run = 0
  let serials = 0
  let throwNext = false
  // The next load the query requests calls children.reload() from inside
  // the adapter's loadSubset, and the driver keeps what it returned.
  let reloadInLoad = false
  // Each with whether a reload was already in flight: then reload() returns
  // that reload's promise, as any second call does, and retires nothing.
  const reentrantReloads: Array<{ promise: Promise<void>; inFlight: boolean }> =
    []
  let failures = 0
  let childRuns = 0
  // Child sync runs started and cleaned up at the adapter, and every change
  // subscription its loads came from.
  const childRunCounts = { started: 0, ended: 0 }
  const seenSubscriptions = new Set<
    NonNullable<LoadSubsetOptions[`subscription`]>
  >()
  let parentParams!: SyncParams
  let childParams!: SyncParams
  let forgetServed = () => {}
  let heldReady: (() => void) | undefined
  const boundary = { owns: (_options: LoadSubsetOptions) => false }
  let querySubscription: unknown
  // Each failed or thrown load's cause, by serial: every failure has its
  // own message, so the node's message names the failure it shows.
  const causes = new Map<number, Error>()
  const parents = createCollection<Row, number>({
    id: `health-lazy-parents-${Math.random().toString(36).slice(2)}`,
    getKey: (row) => row.id,
    gcTime: 0,
    sync: {
      sync: (params) => {
        parentParams = params
        params.begin()
        params.write({ type: `insert`, value: { id: 1, parentId: 1 } })
        params.commit()
        params.markReady()
      },
    },
  })
  const children = createCollection<Row, number>({
    id: `health-lazy-children-${Math.random().toString(36).slice(2)}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    gcTime: 0,
    sync: {
      sync: (params) => {
        childParams = params
        childRunCounts.started++
        const thisRun = ++run
        // Children this sync run has served; a reload's run, or a load
        // after the run's own truncate, serves them again.
        const served = new Set<number>()
        forgetServed = () => served.clear()
        if (holdChildReady) heldReady = () => params.markReady()
        else if (childRuns++ > 0 && asyncChildReady)
          setTimeout(() => params.markReady(), 0)
        else params.markReady()
        return {
          cleanup: () => {
            childRunCounts.ended++
          },
          loadSubset: (options: LoadSubsetOptions) => {
            if (options.subscription)
              seenSubscriptions.add(options.subscription)
            // The query starts first, so its subscription makes the first
            // request. The direct subscriber's and the Effect's requests are
            // answered at once and stay out of the model.
            querySubscription ??= options.subscription
            if (
              options.subscription !== querySubscription ||
              boundary.owns(options)
            )
              return true
            const keys = requestedKeys(options)
            const serial = ++serials
            const thrown = throwNext
            throwNext = false
            if (reloadInLoad) {
              reloadInLoad = false
              // Read at the call, from the public node: the call's own
              // condition.
              const inFlight = children.health.reloading
              const promise = children.reload()
              // Judged after the step; handled now so a rejection that
              // lands before then is not reported unhandled.
              promise.catch(() => undefined)
              reentrantReloads.push({ promise, inFlight })
            }
            requests.push({ serial, keys, thrown })
            loadKeys.set(serial, keys)
            loadRuns.set(serial, thisRun)
            // The adapter sees every abort, also of a request that threw:
            // the query releases a failed load's demand by aborting it.
            options.signal?.addEventListener(`abort`, () => aborted.add(serial))
            if (thrown) {
              const cause = new Error(`child load ${++failures} threw`)
              causes.set(serial, cause)
              throw cause
            }
            const deferred = createDeferred<void>()
            loads.push({ serial, deferred })
            live.set(serial, keys)
            // The adapter honours an abort: it stops the request and rejects
            // it.
            options.signal?.addEventListener(`abort`, () => {
              live.delete(serial)
              const index = loads.findIndex((load) => load.serial === serial)
              if (index !== -1) loads.splice(index, 1)
              deferred.reject(new DOMException(`aborted`, `AbortError`))
            })
            return deferred.promise.then(() => {
              params.begin()
              // A diffing adapter: an update for a child the Collection
              // holds, such as one a reload kept, and an insert otherwise.
              const held = new Set(
                [...children._state.acceptedSyncedEntries()].map(
                  ([rowKey]) => rowKey,
                ),
              )
              for (const key of keys) {
                if (served.has(key) || model.gone.has(key)) continue
                served.add(key)
                // Each sync run serves its own version of a child, so a
                // reload's replay updates a kept child with a changed value.
                params.write({
                  type: held.has(key * 10) ? `update` : `insert`,
                  value: { id: key * 10, parentId: key, tag: thisRun },
                })
              }
              params.commit()
            })
          },
        }
      },
    },
  })
  const query = createLiveQueryCollection((q) => {
    const joined = q
      .from({ parent: parents })
      .leftJoin({ child: children }, ({ parent, child }) =>
        eq(parent.id, child.parentId),
      )
    return window === undefined
      ? joined
      : joined.orderBy(({ parent }) => parent.id).limit(window)
  })
  const consoleError = console.error
  console.error = () => {}
  // Requests made since the last report, tagged with whether a truncate or
  // a source reload in this step made them.
  const report = (replayMade = false) => {
    const reported = requests.splice(0)
    if (reported.some((request) => request.thrown)) reach?.reach(`load throws`)
    reportRequests(model, reported, aborted, replayMade)
    aborted.clear()
  }
  // Settle loads at the adapter and report each outcome to the model. A
  // load of the current sync run that succeeds commits its rows first.
  let settledLoads = 0
  const settle = (
    picked: Array<(typeof loads)[number]>,
    succeeded: boolean,
  ) => {
    for (const { serial, deferred } of picked) {
      settledLoads++
      loads.splice(
        loads.findIndex((load) => load.serial === serial),
        1,
      )
      live.delete(serial)
      if (succeeded && loadRuns.get(serial) === run) {
        // The provider serves only the rows it still has.
        const written = [...loadKeys.get(serial)!].filter(
          (key) => !model.gone.has(key),
        )
        commitLoad(model, model.source, written)
      }
      const load = model.demand.pending.find((entry) => entry.serial === serial)
      if (load) settleDemandLoad(model, load, succeeded)
      if (succeeded) deferred.resolve()
      else {
        const cause = new Error(`child load ${++failures} failed`)
        causes.set(serial, cause)
        deferred.reject(cause)
      }
    }
  }
  let watcher: ReturnType<typeof watchDirectly> | undefined
  let watch: ReturnType<typeof watchRequestErrorAnnouncements> | undefined
  // An Effect over the same lazy join, with its delivered rows by key.
  const effectRows = new Map<
    string | number,
    readonly [number, number | null]
  >()
  let effect: ReturnType<typeof createEffect> | undefined
  const endWithCleanupDuringReload = async ({ at, dependents }: LazyEnding) => {
    const label = `ending ${JSON.stringify({ at, dependents })}`
    // The direct subscriber's view across cleanup belongs to the
    // subscription lifecycle oracle.
    watcher?.stop()
    watcher = undefined
    const ended = reloadWithCleanup(
      children,
      (notice) => {
        switch (at) {
          case `source-health`:
            return [children.on(`health:change`, notice)]
          case `query-health`:
            return [query.on(`health:change`, notice)]
          case `loading-subset`:
            return [children.on(`loadingSubset:change`, notice)]
          case `subscription-status`:
            return [...seenSubscriptions].map((subscription) =>
              subscription.on(`status:change`, notice),
            )
        }
      },
      () => children.cleanup(dependents ? { dependents: true } : undefined),
    )
    // Admission: a plain cleanup() refuses while an Effect reads the child
    // (ARCHITECTURE, "Cleanup, restart, and detached waiters"), so nothing
    // ends and the reload goes on.
    if (!dependents && effect && !effect.disposed) {
      await oracleAssertion(`runLazyHistory:5847`, () =>
        expect(
          ended.cleanup,
          `${label}: plain cleanup under an Effect`,
        ).rejects.toBeInstanceOf(CollectionHasSubscribersError),
      )
      return
    }
    if (ended.notified)
      reach?.reach(
        at === `source-health`
          ? `cleanup from the Collection's health:change during a reload`
          : at === `query-health`
            ? `cleanup from the query's health:change during a reload`
            : at === `loading-subset`
              ? `cleanup from loadingSubset:change during a reload`
              : `cleanup from a subscription's status:change during a reload`,
      )
    await ended.cleanup
    await expectReloadEnded(ended, label)
    oracleAssertion(`runLazyHistory:5865`, () =>
      expect(children.status, `${label}: child status`).toBe(`cleaned-up`),
    )
    oracleAssertion(`runLazyHistory:5866`, () =>
      expect(
        childRunCounts.started - childRunCounts.ended,
        `${label}: child sync runs live after cleanup`,
      ).toBe(0),
    )
    if (dependents) {
      oracleAssertion(`runLazyHistory:5871`, () =>
        expect(query.status, `${label}: query status`).toBe(`cleaned-up`),
      )
      if (effect)
        oracleAssertion(`runLazyHistory:5872`, () =>
          expect(effect!.disposed, `${label}: effect ended`).toBe(true),
        )
    }
    // A fresh start: its run's commit is the child's rows and baseline.
    void children.preload().catch(() => undefined)
    await flushPromises()
    childParams.begin()
    childParams.write({ type: `insert`, value: { id: 99, parentId: 99 } })
    childParams.commit()
    await flushPromises()
    oracleAssertion(`runLazyHistory:5881`, () =>
      expect(
        children.toArray.map((row) => row.id),
        `${label}: fresh run rows`,
      ).toEqual([99]),
    )
    oracleAssertion(`runLazyHistory:5885`, () =>
      expect(
        [...children._state.acceptedSyncedEntries()].map(([key]) => key),
        `${label}: fresh run baseline`,
      ).toEqual([99]),
    )
  }
  const host = captureHostRejections()
  const expectLazyHostSettlement = () =>
    oracleAssertion(`lazy root host settlement`, () =>
      expect(
        host.errors,
        `lazy root loads settle through receipts and health`,
      ).toEqual([]),
    )
  try {
    if (deferredStart) {
      oracleAssertion(`runLazyHistory:5892`, () =>
        expect(children._deferSyncStart(), `the child start defers`).toBe(true),
      )
      reloadInLoad = deferredStart === `reload-in-first-load`
    }
    void query.preload().catch(() => undefined)
    await flushPromises()
    expectLazyHostSettlement()
    if (deferredStart) {
      // The query's preload is independent demand, which releases a deferred
      // sync start (the deferred-acquisition oracle owns that law), so its
      // first load enters the adapter from the released start.
      oracleAssertion(`runLazyHistory:5901`, () =>
        expect(requests.length, `the first load ran`).toBeGreaterThan(0),
      )
    }
    report()
    for (const reentrant of reentrantReloads.splice(0)) {
      reach?.reach(`reload from inside a deferred first load`)
      oracleAssertion(`runLazyHistory:5906`, () =>
        expect(reentrant.inFlight).toBe(false),
      )
      await oracleAssertion(`runLazyHistory:5907`, () =>
        expect(
          reentrant.promise,
          `a reload from inside the deferred first load rejects`,
        ).rejects.toBeInstanceOf(CollectionReloadDuringSyncEntryError),
      )
    }
    if (directSubscriber) watcher = watchDirectly(children, boundary)
    if (withEffect) {
      effect = createEffect({
        query: (q) => {
          const joined = q
            .from({ parent: parents })
            .leftJoin({ child: children }, ({ parent, child }) =>
              eq(parent.id, child.parentId),
            )
          return window === undefined
            ? joined
            : joined.orderBy(({ parent }) => parent.id).limit(window)
        },
        onBatch: (events) => {
          for (const event of events) {
            const row = event.value as { parent: Row; child?: Row }
            if (event.type === `exit`) effectRows.delete(event.key)
            else
              effectRows.set(event.key, [row.parent.id, row.child?.id ?? null])
          }
        },
        onSourceError: () => {},
      })
      await flushPromises()
      report()
    }
    let announcements = 0
    query.on(`health:change`, () => announcements++)
    watch = watchRequestErrorAnnouncements(query)
    for (const [index, step] of steps.entries()) {
      const label = `step ${index} ${JSON.stringify(step)}`
      const settlementsBefore = settledLoads
      watch.begin()
      // A demand change that leaves the projected tree as it was keeps the
      // tree's identity and announces nothing.
      const treeBefore = query.health
      const factsBefore = JSON.stringify(project(treeBefore))
      const announcedBefore = announcements
      // Only a demand change can leave every fact as it was; a reload, a
      // settled load, or a source call can change a fact and change it back.
      const demandOnly = step.kind === `parent` || step.kind === `unparent`
      // Open (see the request error check below): a demand change during a
      // replay can show a request error and clear it at once.
      const replayBefore = model.demand.replayActive
      if (step.kind === `reload` && model.gate === `loading`)
        reach?.reach(`reload during the first load`)
      if (reloadInLoad && step.kind === `parent`)
        reach?.reach(`reload from inside loadSubset`)
      if (step.kind === `truncate` && model.source.reloading)
        reach?.reach(`truncate while a reload is in flight`)
      const truncates =
        step.kind === `truncate` &&
        model.gate !== `crashed` &&
        !adapterStopped(model.source)
      applyLazyStep(model, step, holdChildReady)
      if (step.kind === `parent` || step.kind === `unparent`) {
        parentParams.begin()
        parentParams.write({
          type: step.kind === `parent` ? `insert` : `delete`,
          value: { id: step.key, parentId: step.key },
        })
        parentParams.commit()
      } else if (step.kind === `settle-ok`) {
        for (let round = 0; round < 5 && loads.length > 0; round++) {
          settle([...loads], true)
          await flushPromises()
          report()
        }
      } else if (step.kind === `settle-fail`) {
        // Each failure has its own message, so two problems never look alike.
        settle([...loads], false)
      } else if (step.kind.startsWith(`settle-`)) {
        const pick = step.kind.startsWith(`settle-first`)
          ? loads[0]
          : loads.at(-1)
        if (pick) settle([pick], step.kind.endsWith(`-ok`))
      } else if (step.kind === `child-ready`) {
        const ready = heldReady
        heldReady = undefined
        try {
          ready?.()
        } catch {
          // markReady() after a failed first load throws.
        }
      } else if (step.kind === `throw-next`) {
        throwNext = true
      } else if (step.kind === `reload-in-load`) {
        reloadInLoad = true
      } else if (step.kind === `reload`) {
        void children.reload().catch(() => undefined)
      } else if (step.kind === `remote-delete`) {
        // The provider changed; the Collection hears nothing.
      } else if (step.kind === `truncate`) {
        if (truncates) {
          childParams.begin()
          // Readiness stays with markReady(), so a truncate can land while
          // a reload is still in flight.
          childParams.truncate({ markReady: false })
          childParams.commit()
          forgetServed()
        }
      } else if (step.kind === `crash`) {
        children._lifecycle.crash(new Error(`children crashed`))
      } else {
        try {
          if (step.kind === `report`)
            childParams.reportError(new Error(`source problem`))
          else childParams.fail(new Error(`source gave up`))
        } catch {
          // After fail(), the adapter's calls throw; the model ignores them.
        }
      }
      await flushPromises()
      expectLazyHostSettlement()
      const stepRequests = [...requests]
      if (expectedRequests?.[index])
        oracleAssertion(`runLazyHistory:6026`, () =>
          expect(
            stepRequests.map((request) => [...request.keys].sort()),
            `${label}: requests`,
          ).toEqual(expectedRequests[index]),
        )
      report(step.kind === `reload` || step.kind === `truncate`)
      // A truncate replays the query's demand: the adapter receives a
      // request for every key the query still needs, also one whose load
      // threw, since a throw holds its demand as a rejection does.
      if (truncates && (model.gate === `ready` || model.gate === `loading`))
        oracleAssertion(`runLazyHistory:6035`, () =>
          expect(
            [...model.demand.held].filter((key) =>
              stepRequests.every((request) => !request.keys.has(key)),
            ),
            `${label}: keys the truncate replay did not request`,
          ).toEqual([]),
        )
      deriveDemandGate(model)
      // The child Collection holds exactly the model's rows: a row the
      // provider deleted stays, also after a reload that its new run
      // completed (maintainer decision: no reload sweep).
      if (
        [...model.gone].some((key) => model.source.rows.has(key)) &&
        !model.source.reloading &&
        run > 1
      )
        reach?.reach(`reload keeps a row the provider deleted`)
      oracleAssertion(`runLazyHistory:6051`, () =>
        expect(
          children.toArray.map((row) => row.id / 10).sort((a, b) => a - b),
          `${label}: child Collection rows`,
        ).toEqual([...model.source.rows.keys()].sort((a, b) => a - b)),
      )
      for (const reentrant of reentrantReloads.splice(0))
        if (reentrant.inFlight) void reentrant.promise.catch(() => undefined)
        else
          await oracleAssertion(`runLazyHistory:6058`, () =>
            expect(
              reentrant.promise,
              `${label}: a reload from inside loadSubset rejects`,
            ).rejects.toBeInstanceOf(CollectionReloadDuringSyncEntryError),
          )

      oracleAssertion(`runLazyHistory:6063`, () =>
        expect(query.status, `${label}: query status`).toBe(model.gate),
      )
      if (
        window !== undefined &&
        settledLoads > settlementsBefore &&
        query.status === `ready`
      )
        reach?.reach(lazyHostState)
      watcher?.check(label)
      const { demand } = model
      if (watcher && demand.replayActive)
        reach?.reach(`direct subscriber during a replay`)
      if (demand.replayFailedLoads.size > 0 || demand.replayFailed)
        reach?.reach(`replay load fails`)
      if (model.gate === `ready` && expectedRequestError(demand) !== null)
        reach?.reach(`request error shown`)
      if (
        model.gate === `ready` &&
        new Set([
          ...demand.failed.values(),
          ...(demand.replayFailed ? demand.replayErrors : []),
        ]).size > 1
      )
        reach?.reach(`several request errors open`)
      for (const rule of demand.applied) reach?.reach(rule)
      oracleAssertion(`runLazyHistory:6081`, () =>
        expect(
          Object.is(query.health, query.health),
          `${label}: stable read`,
        ).toBe(true),
      )
      if (
        demandOnly &&
        !replayBefore &&
        JSON.stringify(project(query.health)) === factsBefore
      ) {
        oracleAssertion(`runLazyHistory:6087`, () =>
          expect(
            Object.is(query.health, treeBefore),
            `${label}: unchanged tree keeps identity`,
          ).toBe(true),
        )
        oracleAssertion(`runLazyHistory:6090`, () =>
          expect(
            announcements,
            `${label}: unchanged tree announces nothing`,
          ).toBe(announcedBefore),
        )
      }
      // Law 17: a step that leaves different facts, such as a failure added
      // to or gone from the request error's list, gives a new tree and
      // announces it.
      if (JSON.stringify(project(query.health)) !== factsBefore) {
        oracleAssertion(`runLazyHistory:6099`, () =>
          expect(
            Object.is(query.health, treeBefore),
            `${label}: changed tree is new`,
          ).toBe(false),
        )
        oracleAssertion(`runLazyHistory:6102`, () =>
          expect(
            announcements,
            `${label}: changed tree is announced`,
          ).toBeGreaterThan(announcedBefore),
        )
      }
      if (model.gate === `ready` && demand.replayActive)
        reach?.reach(`coverage checked during an open replay`)
      if (model.source.gate === `error` && demand.replayActive)
        reach?.reach(`parked demand during a replay`)
      expectHeldDemandCovered(
        model,
        live.values(),
        query.health.error !== null,
        label,
      )
      // Law 16: the query's node shows a request error exactly while the
      // model holds one, also while a replay is open or after one failed,
      // and it is the newest open failure (maintainer decision): its message
      // names the failed load the model expects. Its `errors` lists every
      // open failure, oldest first.
      if (model.gate === `ready`) {
        const frame = expectedRequestErrors(demand)
        if (
          demand.replayFailed &&
          demand.replayErrors.filter((serial) => frame.includes(serial))
            .length > 1
        )
          reach?.reach(`failed replay lists several failed loads`)
        expectRequestErrors(query.health, frame, causes, label)
      }
      watch.check(
        label,
        model.gate === `ready` ? expectedRequestErrors(demand) : null,
        demand.shownAt,
      )
      // After a failed replay the query keeps its last complete snapshot
      // private, which the model does not track.
      // Law 9: while a replay is open, its replacement stays private, so the
      // query keeps the rows of its last complete publication.
      if (
        model.gate === `ready` &&
        demand.pending.length === 0 &&
        !demand.replayFailed &&
        !demand.replayActive
      ) {
        const rows = query.toArray.map(
          (row: { parent: Row; child?: Row }) =>
            [row.parent.id, row.child?.id ?? null] as const,
        )
        oracleAssertion(`runLazyHistory:6151`, () =>
          expect(
            [...rows].sort((a, b) => a[0] - b[0]),
            `${label}: rows`,
          ).toEqual(
            [...demand.held]
              .sort((a, b) => a - b)
              .slice(0, window)
              .map((key) => [key, isLoaded(model, key) ? key * 10 : null]),
          ),
        )
        // An Effect over the same query that a load failure has not ended
        // has received the same rows by now.
        if (effect && !effect.disposed)
          reach?.reach(`effect compared at a quiet checkpoint`)
        if (effect && !effect.disposed)
          oracleAssertion(`runLazyHistory:6165`, () =>
            expect(
              [...effectRows.values()].sort((a, b) => a[0] - b[0]),
              `${label}: effect rows`,
            ).toEqual([...rows].sort((a, b) => a[0] - b[0])),
          )
      }
    }
    // The ending's cleanup and fresh start are outside the announcement
    // checks; restore the clock first.
    watch.stop()
    if (ending) await endWithCleanupDuringReload(ending)
    await flushPromises()
    expectLazyHostSettlement()
  } finally {
    host.restore()
    console.error = consoleError
    watch?.stop()
    watcher?.stop()
    await effect?.dispose()
    for (const { deferred } of loads.splice(0)) deferred.resolve()
    await query.cleanup()
    await parents.cleanup()
    await children.cleanup({ dependents: true })
  }
}

describe(`lazy join demand grammar`, () => {
  const key = fc.constantFrom<RowKey>(1, 2, 3)
  const keyedStep = (kind: `parent` | `unparent` | `remote-delete`) =>
    key.map(
      (value): LazyStep => ({ kind, key: value }),
      (value) => {
        if (
          value === null ||
          typeof value !== `object` ||
          !(`kind` in value) ||
          value.kind !== kind ||
          !(`key` in value)
        )
          throw new Error(`not a ${kind} step`)
        return value.key as RowKey
      },
    )
  const step: fc.Arbitrary<LazyStep> = fc.oneof(
    keyedStep(`parent`),
    keyedStep(`unparent`),
    keyedStep(`remote-delete`),
    fc
      .constantFrom(
        `settle-ok` as const,
        `settle-fail` as const,
        `settle-first-ok` as const,
        `settle-first-fail` as const,
        `settle-last-ok` as const,
        `settle-last-fail` as const,
        `throw-next` as const,
        `reload-in-load` as const,
        `reload` as const,
        `truncate` as const,
        `child-ready` as const,
        `report` as const,
        `fail` as const,
        `crash` as const,
      )
      .map(
        (kind): LazyStep => ({ kind }),
        (value) => {
          if (value === null || typeof value !== `object` || !(`kind` in value))
            throw new Error(`not a source or settlement step`)
          return value.kind as Exclude<LazyStep, { key: RowKey }>[`kind`]
        },
      ),
  )
  const named: Record<string, ReadonlyArray<LazyStep>> = {
    'a failed first load fails the query': [{ kind: `settle-fail` }],
    // The child marks ready inside sync(), so the reload completes before
    // its replayed loads settle; the replayed load then updates the kept
    // child with the new run's value (maintainer decision: an insert of a
    // held key throws, so a diffing adapter writes an update).
    'a replayed load after the reload completed updates a kept child with a changed value':
      [{ kind: `settle-ok` }, { kind: `reload` }, { kind: `settle-ok` }],
    // A reload keeps every row its new run does not rewrite (maintainer
    // decision: no reload sweep; removing a row the provider deleted is the
    // adapter's job, issue #2269).
    'a reload keeps a child the provider deleted between runs': [
      { kind: `settle-ok` },
      { kind: `remote-delete`, key: 1 },
      { kind: `reload` },
      { kind: `settle-ok` },
    ],
    "a reload keeps a child whose parent left during the reload's replay": [
      { kind: `settle-ok` },
      { kind: `parent`, key: 2 },
      { kind: `settle-ok` },
      { kind: `remote-delete`, key: 1 },
      { kind: `reload` },
      { kind: `unparent`, key: 2 },
      { kind: `settle-ok` },
    ],
    "a truncate after a reload's failed replay loads the demand again": [
      { kind: `settle-ok` },
      { kind: `reload` },
      { kind: `settle-fail` },
      { kind: `truncate` },
      { kind: `settle-ok` },
    ],
    'a later load of the failed key clears its request error': [
      { kind: `settle-ok` },
      { kind: `parent`, key: 2 },
      { kind: `settle-fail` },
      { kind: `parent`, key: 3 },
      { kind: `settle-ok` },
    ],
    'a request error clears when the query no longer needs the failed key': [
      { kind: `settle-ok` },
      { kind: `parent`, key: 2 },
      { kind: `settle-ok` },
      { kind: `parent`, key: 3 },
      { kind: `settle-fail` },
      { kind: `unparent`, key: 3 },
    ],
    'a pending retry does not hold a request error for a key the query no longer needs':
      [
        { kind: `settle-ok` },
        { kind: `unparent`, key: 1 },
        { kind: `parent`, key: 1 },
        { kind: `settle-fail` },
        { kind: `parent`, key: 2 },
        { kind: `unparent`, key: 1 },
      ],
    "a failed source reload's replay is a request error": [
      { kind: `settle-ok` },
      { kind: `reload` },
      { kind: `settle-fail` },
    ],
    "a failed replay's error is not reported again when another demand retires":
      [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `unparent`, key: 2 },
      ],
    // A synchronous throw is a rejection (maintainer decision): the load
    // failed, it holds its demand, and a later load of its key clears it.
    'a load that throws is a failed load until its key loads again': [
      { kind: `settle-ok` },
      { kind: `throw-next` },
      { kind: `parent`, key: 2 },
      { kind: `parent`, key: 3 },
      { kind: `settle-ok` },
    ],
    // The throw holds its demand, so a reload's replay loads its key again,
    // and the replay's success clears its error (old law: a thrown load held
    // no demand, so its error stayed).
    "a source reload's replay loads again a key whose load threw": [
      { kind: `settle-ok` },
      { kind: `unparent`, key: 1 },
      { kind: `throw-next` },
      { kind: `parent`, key: 1 },
      { kind: `reload` },
      { kind: `settle-ok` },
    ],
    'a failed replacement keeps its error while a still-needed key is missing':
      [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-ok` },
        { kind: `parent`, key: 3 },
        { kind: `settle-ok` },
        { kind: `unparent`, key: 1 },
        { kind: `settle-fail` },
        { kind: `unparent`, key: 3 },
      ],
  }
  // A named lazy history: its steps and the driver options it runs under.
  type LazyFixedHistory = {
    name: string
    steps: ReadonlyArray<LazyStep>
    options?: Omit<NonNullable<Parameters<typeof runLazyHistory>[1]>, `reach`>
  }
  const lazyFixedHistories: Array<LazyFixedHistory> = [
    ...Object.entries(named).map(([name, steps]) => ({ name, steps })),
    // A churn replay request fails, then a demand change releases it while it
    // still shares a key with a replay load that later fails too.
    {
      name: `a failed replay does not list a load the query released before its verdict`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-last-fail` },
        { kind: `settle-last-fail` },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 3 },
        { kind: `settle-last-fail` },
        { kind: `settle-first-ok` },
        { kind: `reload` },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `settle-fail` },
      ],
    },
    {
      name: `a demand change that asks for a failed key again keeps its replay open`,
      steps: [
        { kind: `reload` },
        { kind: `parent`, key: 2 },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 1 },
      ],
    },
    {
      name: `a first load waits for a replay load that no demand change follows`,
      steps: [
        { kind: `parent`, key: 3 },
        { kind: `settle-first-ok` },
        { kind: `reload` },
        { kind: `unparent`, key: 3 },
      ],
    },
    {
      name: `a demand change after a failed replay load requests its key again`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `parent`, key: 2 },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 1 },
      ],
    },
    {
      name: `a reload's retired load decides nothing when its abort rejects it`,
      steps: [
        { kind: `reload` },
        { kind: `settle-last-ok` },
        { kind: `settle-first-fail` },
      ],
    },
    {
      name: `a later load of the failed key clears its error while another load is pending`,
      steps: [
        { kind: `unparent`, key: 1 },
        { kind: `parent`, key: 1 },
        { kind: `parent`, key: 2 },
        { kind: `settle-first-fail` },
        { kind: `parent`, key: 3 },
        { kind: `settle-last-ok` },
      ],
    },
    {
      name: `a demand change aborts a replay load and must request its still-held key again`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `parent`, key: 1 },
      ],
      options: { holdChildReady: true },
    },
    // Neighbours of the parked-join history: the parked demand is requested
    // when its source restarts, and the replay then settles as usual; the
    // parked demand retires instead, which aborts the replay.
    {
      name: `a parked demand loads when its source restarts, and the replay then settles`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `parent`, key: 1 },
        { kind: `reload` },
        { kind: `settle-ok` },
      ],
      options: { holdChildReady: true },
    },
    {
      name: `a parked replay ends when its last demand retires`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `parent`, key: 1 },
        { kind: `unparent`, key: 1 },
        { kind: `unparent`, key: 2 },
      ],
      options: { holdChildReady: true },
    },
    {
      name: `a load that fails during a replay is decided by the replay's verdict`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `parent`, key: 3 },
        { kind: `settle-last-fail` },
        { kind: `settle-first-fail` },
        { kind: `unparent`, key: 3 },
      ],
    },
    {
      name: `a reload during the first load fails it only for a demand still held`,
      steps: [
        { kind: `parent`, key: 3 },
        { kind: `reload` },
        { kind: `settle-first-fail` },
        { kind: `parent`, key: 2 },
        { kind: `unparent`, key: 3 },
        { kind: `unparent`, key: 2 },
      ],
    },
    {
      name: `a second reload replaces a load that failed during the first replay`,
      steps: [
        { kind: `reload` },
        { kind: `parent`, key: 3 },
        { kind: `settle-last-fail` },
        { kind: `reload` },
        { kind: `settle-ok` },
      ],
    },
    {
      name: `a second reload's replay replaces the first replay's loads`,
      steps: [
        { kind: `parent`, key: 2 },
        { kind: `reload` },
        { kind: `reload` },
        { kind: `unparent`, key: 1 },
        { kind: `settle-first-ok` },
        { kind: `settle-last-ok` },
        { kind: `settle-first-fail` },
      ],
    },
    {
      name: `a reload after a truncate keeps the first load waiting for its replay`,
      steps: [
        { kind: `parent`, key: 3 },
        { kind: `settle-last-ok` },
        { kind: `truncate` },
        { kind: `unparent`, key: 1 },
        { kind: `reload` },
      ],
    },
    {
      name: `a truncate replay's success clears the error of a key whose retry it replaced`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `truncate` },
        { kind: `settle-last-ok` },
      ],
    },
    {
      name: `a failed replay succeeds for the demand left after its failed demand retires`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `parent`, key: 3 },
        { kind: `unparent`, key: 1 },
        { kind: `settle-ok` },
        { kind: `settle-fail` },
      ],
    },
    {
      name: `a demand change's replacement keeps a reload's replay open in the first load`,
      steps: [
        { kind: `reload` },
        { kind: `truncate` },
        { kind: `parent`, key: 3 },
        { kind: `parent`, key: 2 },
        { kind: `settle-first-fail` },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 3 },
      ],
      options: { holdChildReady: true },
    },
    {
      name: `a first load waits for a source reload's whole replay`,
      steps: [
        { kind: `parent`, key: 3 },
        { kind: `parent`, key: 2 },
        { kind: `unparent`, key: 1 },
        { kind: `reload` },
        { kind: `settle-last-fail` },
      ],
    },
    // The CI counterexample of the coarse verdict's predecessor (seed
    // -838690579): a reload after the source stopped replays the demand, a
    // demand change joins the replay, and the replay fails with both loads.
    {
      name: `a reload after the source stopped replays its demand and fails with every load`,
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `reload` },
        { kind: `parent`, key: 2 },
        { kind: `child-ready` },
        { kind: `settle-fail` },
      ],
      options: { holdChildReady: true },
    },
    {
      name: `a reload during the first load with a late ready does not fail the query`,
      steps: [{ kind: `reload` }, { kind: `settle-ok` }],
      options: {
        asyncChildReady: true,
      },
    },
    // A failed replay stays open for the demand the query still holds (law
    // 9). The newer errors of key 3's joined load and of the replacement that
    // throws, a rejection like any other, show over the replay's error; once
    // their keys retire, the replay's error, still open, shows again.
    {
      name: `a failed replay's error shows again when the newer errors over it retire`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `parent`, key: 3 },
        { kind: `unparent`, key: 1 },
        { kind: `throw-next` },
        { kind: `settle-last-fail` },
        { kind: `parent`, key: 2 },
        { kind: `unparent`, key: 2 },
        { kind: `parent`, key: 1 },
        { kind: `unparent`, key: 3 },
      ],
    },
    // Law 10: a later load decides its key, also after a replay loaded it.
    {
      name: `a load that throws after a failed replay shows its own error`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `parent`, key: 3 },
        { kind: `parent`, key: 2 },
        { kind: `settle-ok` },
        { kind: `throw-next` },
        { kind: `unparent`, key: 1 },
      ],
    },
    // Law 9: once the failed demand retires, the replay succeeds for the
    // demand it loaded, without another load.
    {
      name: `a failed replay succeeds when its failed demand retires after the rest loaded`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `parent`, key: 2 },
        { kind: `settle-ok` },
        { kind: `unparent`, key: 1 },
      ],
    },
    // Law 10: a replacement that loads the failed key again decides it.
    {
      name: `a replacement that loads a failed replay key again lets the replay succeed`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `parent`, key: 3 },
        { kind: `parent`, key: 2 },
        { kind: `unparent`, key: 3 },
        { kind: `settle-ok` },
      ],
    },
    // Law 9: only a demand that made no request waits as parked. A replay
    // load that a child with a failed first load still serves fails the replay
    // as any replay load does.
    {
      name: `a replay load fails the replay while its child shows a failed first load`,
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `settle-fail` },
      ],
      options: { holdChildReady: true },
    },
    // Law 9: a replay load that the query aborted settled nothing, so the
    // parked demand that replaces it is still owed a load.
    {
      name: `a parked demand that replaces an aborted replay load holds the replay`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `reload` },
        { kind: `fail` },
        { kind: `unparent`, key: 1 },
      ],
      options: { holdChildReady: true },
    },
    // Law 9: a truncate aborts the loads before it and replays the demand; an
    // aborted load that the adapter still finishes decides nothing, so a
    // request error waits for the replay.
    {
      name: `a load the truncate aborted does not clear a request error`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-first-ok` },
      ],
    },
    // Law 10: a demand change retries a segment whose load failed, also while
    // that failure waits for a replay; the retry then decides the key, and the
    // first load succeeds.
    // The truncate after the reload began is the run's own replacement: it
    // replays again, as every truncate does.
    {
      name: `a demand change retries a load that failed during a replay in the first load`,
      steps: [
        { kind: `reload` },
        { kind: `truncate` },
        { kind: `parent`, key: 3 },
        { kind: `settle-first-fail` },
        { kind: `parent`, key: 2 },
        { kind: `unparent`, key: 3 },
        { kind: `settle-ok` },
      ],
      options: { holdChildReady: true },
    },
    // Law 10 and law 9: a demand change retries a key whose replay load
    // failed, and the retry decides it, before the replay is judged.
    {
      name: `a demand change retries a key whose truncate replay load failed in the first load`,
      steps: [
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-last-fail` },
        { kind: `parent`, key: 2 },
        { kind: `unparent`, key: 1 },
        { kind: `settle-ok` },
      ],
    },
    // A replay re-requests a demand parked behind a failed first load; that
    // request replaces the parked wait, so the replay completes and publishes.
    {
      name: `a truncate replay re-requests parked demand and then publishes it`,
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-ok` },
      ],
      options: { holdChildReady: true },
    },
    // Releasing a parked demand removes its parked acquisition, so a demand
    // for the same key parks again.
    {
      name: `a parked demand released and asked for again parks again`,
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `parent`, key: 2 },
        { kind: `unparent`, key: 2 },
        { kind: `parent`, key: 2 },
      ],
      options: { holdChildReady: true },
    },
    // Replays a 30x counterexample: request failures, a thrown request, and a
    // reload's replay, then a demand change that retires a failed request.
    {
      name: `a request error frame after a thrown request and a reload`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-last-fail` },
        { kind: `settle-last-fail` },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 3 },
        { kind: `settle-last-fail` },
        { kind: `settle-first-ok` },
        { kind: `parent`, key: 3 },
        { kind: `unparent`, key: 1 },
        { kind: `throw-next` },
        { kind: `reload` },
        { kind: `unparent`, key: 3 },
      ],
    },
    // A reload of a failed first load fails its replay, then the child's
    // restart requests the parked demand; when that demand retires, the
    // replay's failure still belongs to key 1, which the query holds, so its
    // request error stays (law 16; a failed replay stays open while the query
    // holds demand).
    // A parked demand's acquisition never loaded, so the truncate replay's
    // request of it is its own first load: when it fails, it covers nothing,
    // and the next demand change parks a retry that holds the failed replay
    // open (law 10; a 30-times counterexample of the model, which let the
    // failed request cover the key and judged the replay a success).
    {
      name: `a demand change retries a parked key whose replay request failed`,
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `reload` },
        { kind: `child-ready` },
        { kind: `settle-ok` },
      ],
      options: { holdChildReady: true },
    },
    {
      name: `a failed replay's error stays when parked demand retires after the child restarts`,
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `parent`, key: 2 },
        { kind: `child-ready` },
        { kind: `unparent`, key: 2 },
      ],
      options: { holdChildReady: true },
    },
    // A replay's failed request keeps its acquisition's coverage, so releasing
    // a parked key requests nothing more and the replay fails for the key it
    // could not load again.
    {
      name: `a failed replay request still covers its key when a parked key retires`,
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `parent`, key: 3 },
        { kind: `settle-fail` },
        { kind: `unparent`, key: 3 },
      ],
      options: { holdChildReady: true },
    },
    // Law 10: a later demand change drops a parked replacement that no longer
    // matches the held keys, so a replay failure it would have replaced
    // stands.
    {
      name: `a demand change drops a parked replacement that no longer matches`,
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `parent`, key: 3 },
        { kind: `settle-first-fail` },
        { kind: `parent`, key: 2 },
        { kind: `unparent`, key: 2 },
        { kind: `unparent`, key: 3 },
      ],
      options: { holdChildReady: true },
    },
    // A reload from inside the adapter's loadSubset rejects and changes
    // nothing; the query keeps its demand and does not crash.
    // Law 9: a demand change counts as one step. This change retires a
    // fragmented-churn replacement and another segment while the replaced
    // segment's replay load has failed; judged between the two releases, the
    // replay would succeed, but judged once after the change it fails for the
    // key the query still holds (law 16).
    {
      name: `a demand change that retires a replacement and another segment judges the replay once`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-ok` },
        { kind: `parent`, key: 3 },
        { kind: `settle-ok` },
        { kind: `unparent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-last-ok` },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 1 },
      ],
    },
    {
      name: `a reload from inside loadSubset rejects and leaves the query running`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload-in-load` },
        { kind: `parent`, key: 2 },
        { kind: `settle-ok` },
      ],
    },
    // Maintainer decision (law 16): of several open request errors, the node
    // shows the newest. The load of key 3 fails first and the older load of
    // key 2 fails after it, so key 2's error shows; once key 2 retires, key
    // 3's error is the newest open one.
    // A 30-times counterexample: key 2's load failed, so its request error
    // shows, and a replay then fails for keys 2 and 3. The replay's problem
    // lists both failed loads in failure order after key 2's earlier failure,
    // which stays open, and shows the newest.
    {
      name: `a failed replay's verdict replaces an earlier open failure`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `parent`, key: 3 },
        { kind: `reload` },
        { kind: `settle-fail` },
      ],
    },
    {
      name: `a failed truncate replay's verdict replaces an earlier open failure`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-fail` },
      ],
    },
    {
      name: `a replay load replaced by a later load of its key leaves the replay's list`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `truncate` },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `settle-last-fail` },
      ],
    },
    {
      name: `the node shows the newest open request error`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `parent`, key: 3 },
        { kind: `settle-last-fail` },
        { kind: `settle-first-fail` },
        { kind: `unparent`, key: 2 },
      ],
    },
    // Maintainer decision (law 16): a replay's success clears the error of
    // every key it loaded again, also a key whose earlier load threw. The
    // churn replacement for keys 1 and 2 throws; the truncate replay then
    // loads both again through the older loads the query still holds.
    {
      name: `a replay's success clears every request error of its demand`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-ok` },
        { kind: `parent`, key: 3 },
        { kind: `settle-ok` },
        { kind: `throw-next` },
        { kind: `unparent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-ok` },
      ],
    },
    // Maintainer decision: a request error belongs to the request that
    // failed. The churn replacement for keys 1 and 2 throws while the
    // truncate replay is in flight; when its demand retires, the replay's
    // older load of key 1 decides that key, and its success leaves no error.
    {
      name: `a replay's success clears the error of a failed request whose demand retired`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `throw-next` },
        { kind: `unparent`, key: 3 },
        { kind: `unparent`, key: 2 },
        { kind: `settle-ok` },
      ],
    },
    // Law 9 (maintainer decision): a failed replay stays open while the query
    // holds demand, and its error clears when its failed demand retires after
    // the rest loaded. Here the failed demand is the churn replacement for
    // keys 1 and 3, which fails after the replay failed; when it retires, key
    // 3's earlier replay load decides key 3, and the replay succeeds.
    {
      name: `a failed replay succeeds when a failed replacement retires after the rest loaded`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `parent`, key: 3 },
        { kind: `parent`, key: 2 },
        { kind: `settle-ok` },
        { kind: `unparent`, key: 2 },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 1 },
      ],
    },
    // Law 16 (maintainer decision): only a replay in flight defers a load's
    // error. After the truncate replay failed, key 3's load and the churn
    // replacement join it; the replacement's failure shows its own error at
    // once, although key 3's load is still pending.
    {
      name: `a load that joins a failed replay shows its own error when it fails`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `truncate` },
        { kind: `settle-last-fail` },
        { kind: `settle-last-fail` },
        { kind: `parent`, key: 3 },
        { kind: `unparent`, key: 1 },
        { kind: `settle-last-fail` },
      ],
    },
    // Law 16 and the maintainer decision on which error shows: keys 2 and 3
    // join the reload's replay in flight, and all three loads fail in order.
    // The replay reports its error, then each joined load fails with its own
    // error in failure order, so key 3's error, the newest, shows.
    {
      name: `a failed replay lists the loads that failed during it in failure order`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `parent`, key: 2 },
        { kind: `parent`, key: 3 },
        { kind: `settle-fail` },
      ],
    },
    // Law 10: a key's latest load decides it. After the replay failed, key 2's
    // load and the churn replacement for keys 2 and 3 join it; key 2's older
    // load then fails while the replacement is pending, and decides nothing,
    // so the replay's error still shows.
    {
      name: `an older load's failure decides nothing while its key's replacement is pending`,
      steps: [
        { kind: `settle-ok` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `parent`, key: 2 },
        { kind: `parent`, key: 3 },
        { kind: `unparent`, key: 1 },
        { kind: `settle-first-fail` },
      ],
    },
    // A thrown churn replacement fails its keys as a rejected one does
    // (maintainer decision: a throw is a rejection; law 10: a failed load
    // covers nothing), so the next demand change retires it, and the older
    // load that still covers the held key decides it: its failure is the
    // key's request error now. The twins must agree.
    ...([`throws`, `rejects`] as const).map(
      (replacement): LazyFixedHistory => ({
        name: `a churn replacement that ${replacement} leaves its key to the older load after the next demand change`,
        steps: [
          { kind: `settle-ok` },
          { kind: `parent`, key: 2 },
          { kind: `parent`, key: 3 },
          ...(replacement === `throws`
            ? [
                { kind: `throw-next` } as const,
                { kind: `unparent`, key: 2 } as const,
              ]
            : [
                { kind: `unparent`, key: 2 } as const,
                { kind: `settle-last-fail` } as const,
              ]),
          { kind: `unparent`, key: 1 },
          { kind: `settle-first-fail` },
        ],
      }),
    ),
    // Law 9: the replay succeeds only as a replacement for the demand that
    // remains. A replay load of the churn replacement for {1, 2} loads both
    // keys, then the replay load of {2} fails, and the query releases the
    // replacement: what it loaded before its release does not count, so the
    // replay fails for key 2 (a 30-times counterexample of the model, which
    // let the released load decide key 2).
    {
      name: `a released replay load's success does not count for the replay's verdict`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-last-fail` },
        { kind: `settle-last-fail` },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 3 },
        { kind: `settle-last-fail` },
        { kind: `settle-first-ok` },
        { kind: `truncate` },
        { kind: `settle-last-ok` },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `settle-ok` },
      ],
    },
    // Law 10: a failed load covers nothing, so a replacement that asks for its
    // keys again after it failed is their acquisition now. A failed replay
    // lists a failed replay load only until such a request, also when the
    // replacement fails too (maintainer decision; 30-times counterexamples of
    // production, which listed every replay load whose replacement failed).
    ...(
      [
        [
          `a contraction`,
          [
            { kind: `settle-ok` },
            { kind: `parent`, key: 2 },
            { kind: `settle-fail` },
            { kind: `truncate` },
            { kind: `parent`, key: 3 },
            { kind: `settle-first-fail` },
            { kind: `unparent`, key: 3 },
            { kind: `settle-fail` },
          ],
        ],
        [
          `a churn after a failed reload`,
          [
            { kind: `settle-ok` },
            { kind: `reload` },
            { kind: `settle-fail` },
            { kind: `parent`, key: 2 },
            { kind: `parent`, key: 3 },
            { kind: `truncate` },
            { kind: `settle-last-fail` },
            { kind: `unparent`, key: 1 },
            { kind: `settle-fail` },
          ],
        ],
      ] as const
    ).map(([name, steps]) => ({
      name: `a failed replay does not list a failed load that ${name} asked for again`,
      steps,
    })),
    // Law 9: a failed replay request the query released holds nothing, so a
    // parked demand change that asks for its key again parks it, and the key
    // stays covered (a 30-times counterexample of the model, which left it to
    // the released request's verdict).
    {
      name: `a parked growth asks again for a key whose released replay request failed`,
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `parent`, key: 2 },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `parent`, key: 1 },
        { kind: `unparent`, key: 2 },
      ],
      options: { holdChildReady: true },
    },
    // Q1 (review 2): an ordered window over the join. A lazy load that fails
    // after readiness is a request error, and the query still publishes the
    // window's rows (law 16: a failed request does not hold publication).
    {
      name: `a failed lazy load under an ordered window still publishes the window`,
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `parent`, key: 3 },
        { kind: `settle-ok` },
      ],
      options: { window: 2 },
    },
    // The generated replay of the fixed cleanup witness in source-health.test.ts:
    // a cleanup from the query's subscription's status listener while the
    // reload replays its demand, for each cleanup form.
    ...[false, true].map((dependents) => ({
      name: `a cleanup from a subscription's status listener during a reload leaves no replacement armed (dependents: ${String(dependents)})`,
      steps: [{ kind: `settle-ok` }] as ReadonlyArray<LazyStep>,
      options: { ending: { at: `subscription-status`, dependents } } as const,
    })),
  ]
  // Each named history, fixed regression, and cleanup case replays through
  // the lazy driver and its independent demand model, as the generated
  // property's histories do. The generated arbitrary maps its steps without
  // an unmapper, so it cannot take these histories back; they register as
  // one enumerated property.
  oracleProperty<LazyFixedHistory, Verdict>({
    id: `source-health.lazy-demand-fixed`,
    law: {
      statement: `Lazy parent demand, request failures, replay and health observations refine the shared demand and source models. Root-load outcomes settle through receipts and health without orphaned host rejections.`,
      authority: `The source-health and lazy-demand laws and independent models stated above.`,
      limits: `Named histories and fixed regressions that the generated arbitrary cannot take back; each is replayed through the same lazy driver and model.`,
    },
    owns: [
      `src/collection/health-tree.ts`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts`,
      `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
      `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.failDemand`,
    ],
    histories: lazyFixedHistories,
    label: ({ name }) => name,
    model: recordedAssertionJudgment,
    driver: (history, observe) =>
      recordAssertionJudgment(
        `source-health.lazy-demand-fixed`,
        history,
        observe,
        () => runLazyHistory(history.steps, history.options),
      ),
    check: forwardAssertionJudgment,
  })
  // A load, then a reload whose load fails.
  const failedReload: { steps: ReadonlyArray<LazyStep> } = {
    steps: [{ kind: `settle-ok` }, { kind: `reload` }, { kind: `settle-fail` }],
  }
  const reloadNotices: ReadonlyArray<ReloadNotice> = [
    `source-health`,
    `query-health`,
    `loading-subset`,
    `subscription-status`,
  ]
  // Prefixes that enter a declared reach state that random steps alone rarely
  // reach at the base run count, with the driver options the state needs.
  // Random steps follow each one.
  const orderedLazyTrackingPrefix: {
    steps: ReadonlyArray<LazyStep>
    holdChildReady?: boolean
  } = {
    steps: [
      { kind: `settle-ok` },
      { kind: `parent`, key: 2 },
      { kind: `settle-fail` },
      { kind: `parent`, key: 3 },
      { kind: `settle-ok` },
    ],
    holdChildReady: false,
  }
  const lazyReachPrefixes: ReadonlyArray<{
    steps: ReadonlyArray<LazyStep>
    holdChildReady?: boolean
  }> = [
    { steps: [{ kind: `reload` }, { kind: `truncate` }], holdChildReady: true },
    // A failed replay, then the child's restart: a parked demand joins the
    // failed replay, and the verdict after its release lists the replay's
    // open failure again.
    {
      steps: [
        { kind: `settle-ok` },
        { kind: `fail` },
        { kind: `truncate` },
        { kind: `reload` },
        { kind: `settle-fail` },
        { kind: `parent`, key: 2 },
        { kind: `child-ready` },
        { kind: `unparent`, key: 2 },
      ],
      holdChildReady: true,
    },
    // A reload from inside the adapter's loadSubset, and a reload that
    // keeps a row the provider deleted.
    {
      steps: [
        { kind: `settle-ok` },
        { kind: `reload-in-load` },
        { kind: `parent`, key: 2 },
        { kind: `remote-delete`, key: 2 },
        { kind: `reload` },
      ],
    },
    failedReload,
    { steps: [{ kind: `truncate` }, { kind: `truncate` }] },
    {
      steps: [{ kind: `settle-ok` }, { kind: `fail` }, { kind: `truncate` }],
      holdChildReady: true,
    },
    {
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
      ],
    },
    // A load throws, a replay loads its key again, and a request error of
    // a single load meets a replay's verdict.
    {
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-ok` },
        { kind: `parent`, key: 3 },
        { kind: `settle-ok` },
        { kind: `throw-next` },
        { kind: `unparent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-ok` },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `throw-next` },
        { kind: `unparent`, key: 3 },
        { kind: `unparent`, key: 2 },
        { kind: `settle-ok` },
      ],
      holdChildReady: false,
    },
    // A failed key's retry that a reload replaced, and a replay that then
    // fails.
    {
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `settle-fail` },
        { kind: `unparent`, key: 1 },
        { kind: `reload` },
        { kind: `settle-last-fail` },
      ],
      holdChildReady: false,
    },
    // Several request errors open: a replay failed, and a load that joined
    // it afterwards failed with its own error.
    {
      steps: [
        { kind: `settle-ok` },
        { kind: `parent`, key: 2 },
        { kind: `parent`, key: 3 },
        { kind: `truncate` },
        { kind: `settle-last-fail` },
        { kind: `settle-last-fail` },
        { kind: `settle-last-fail` },
        { kind: `unparent`, key: 3 },
        { kind: `settle-last-fail` },
        { kind: `settle-first-ok` },
      ],
      holdChildReady: false,
    },
    orderedLazyTrackingPrefix,
  ]
  // The driver options a lazy history runs under, by name.
  type LazyOptions = {
    asyncChildReady: boolean
    generatedHoldChildReady: boolean
    directSubscriber: boolean
    withEffect: boolean
    windowed: boolean
    deferredStart: `plain` | `reload-in-first-load` | undefined
    ending: LazyEnding | undefined
  }
  const lazyOptions: fc.Arbitrary<LazyOptions> = fc.record({
    asyncChildReady: fc.boolean(),
    generatedHoldChildReady: fc.boolean(),
    directSubscriber: fc.boolean(),
    withEffect: fc.boolean(),
    windowed: fc.boolean(),
    deferredStart: fc.constantFrom(
      undefined,
      `plain` as const,
      `reload-in-first-load` as const,
    ),
    ending: fc.option(
      fc.record({
        at: fc.constantFrom(...reloadNotices),
        dependents: fc.boolean(),
      }),
      { freq: 2, nil: undefined },
    ),
  })
  // A history's steps: an optional reach prefix, then generated steps.
  type LazySteps = {
    prefix: (typeof lazyReachPrefixes)[number] | null
    rest: Array<LazyStep>
  }
  const lazyExample = (
    prefix: LazySteps[`prefix`],
    rest: LazySteps[`rest`],
    options: Partial<LazyOptions> = {},
  ): [LazySteps, LazyOptions] => [
    { prefix, rest },
    {
      asyncChildReady: false,
      generatedHoldChildReady: false,
      directSubscriber: true,
      withEffect: false,
      windowed: false,
      deferredStart: undefined,
      ending: undefined,
      ...options,
    },
  ]
  // Each prefix also runs as a fixed example, first in every run and on top
  // of the random histories, and so does each driver option that a declared
  // state needs. Each example has a direct subscriber and no other option it
  // does not name. The reach check fails for a declared state that these
  // examples do not enter.
  const lazyExamples = [
    ...lazyReachPrefixes.map((prefix) => lazyExample(prefix, [])),
    // The provider deletes a row after a reload's run ended.
    lazyExample(failedReload, [{ kind: `remote-delete`, key: 1 }]),
    lazyExample(null, [{ kind: `settle-ok` }], { withEffect: true }),
    lazyExample(null, [{ kind: `settle-ok` }], {
      deferredStart: `reload-in-first-load`,
    }),
    // A cleanup at each notice of a reload. A reload changes loadingSubset
    // only while the first load is still open.
    ...reloadNotices.map((at) =>
      lazyExample(
        null,
        at === `loading-subset` ? [] : [{ kind: `settle-ok` }],
        {
          ending: { at, dependents: false },
        },
      ),
    ),
    lazyExample(orderedLazyTrackingPrefix, [], { windowed: true }),
  ]
  const lazyArbitrary = fc.tuple(
    fc
      .tuple(
        fc.option(fc.constantFrom(...lazyReachPrefixes), { freq: 4 }),
        fc.array(step, { maxLength: 10 }),
      )
      .map(
        ([prefix, rest]): LazySteps => ({ prefix, rest }),
        (value) => {
          if (
            value === null ||
            typeof value !== `object` ||
            !(`prefix` in value) ||
            !(`rest` in value) ||
            !Array.isArray(value.rest)
          )
            throw new Error(`not a lazy history`)
          return [
            value.prefix as LazySteps[`prefix`],
            value.rest as Array<LazyStep>,
          ] as [LazySteps[`prefix`], Array<LazyStep>]
        },
      ),
    lazyOptions,
  )
  type LazyHistory = [LazySteps, LazyOptions]
  const requiredLazyHost = new WeakSet<LazyHistory>()
  const lazyHostReachLaw = `An ordered lazy construction reaches a ready query after load settlement.`
  let counts = new Map(lazyReachStates.map((state) => [state, 0]))
  let fixed = new Set<(typeof lazyReachStates)[number]>()
  let campaign = false
  const run = (history: LazyHistory, reach: LazyReach) => {
    const [
      { prefix, rest },
      {
        asyncChildReady,
        generatedHoldChildReady,
        directSubscriber,
        withEffect,
        windowed,
        deferredStart,
        ending,
      },
    ] = history
    return withDeadline(
      runLazyHistory([...(prefix?.steps ?? []), ...rest], {
        asyncChildReady,
        holdChildReady: prefix?.holdChildReady ?? generatedHoldChildReady,
        directSubscriber,
        withEffect,
        window: windowed ? 2 : undefined,
        reach,
        deferredStart,
        ending,
      }),
    )
  }
  beforeEach(async ({ task }) => {
    campaign = task.name === `random seed: generated`
    counts = new Map(lazyReachStates.map((state) => [state, 0]))
    fixed = new Set()
    if (!campaign || oracleReplayRequested()) return
    for (const example of lazyExamples)
      await run(
        example,
        healthHistoryReach(counts, () => {}, fixed),
      )
  })
  afterEach(({ task }) => {
    if (!campaign || task.result?.state === `fail`) return
    assertHealthReach(`source-health.lazy-demand`, counts, fixed)
    process.stdout.write(
      `source-health.lazy-demand minimums ${JSON.stringify(Object.fromEntries(counts))}\n`,
    )
  })
  oracleProperty<LazyHistory, Verdict>({
    id: `source-health.lazy-demand`,
    law: {
      statement: `Lazy parent demand, request failures, replay and health observations refine the shared demand and source models. Root-load outcomes settle through receipts and health without orphaned host rejections.`,
      authority: `The source-health and lazy-demand laws and independent models stated above.`,
      limits: `The unchanged prefixes, ten-step suffix, controlled driver options and final cleanup observation cuts.`,
    },
    owns: [
      `src/collection/health-tree.ts`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts`,
      `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
    ],
    histories: {
      arbitrary: lazyArbitrary,
      runs: 100,
      fixedSeeds: [2326],
      measured: lazyReachStates.filter((state) => state !== lazyHostState),
      states: [lazyHostState],
      constructed: [
        {
          name: lazyHostState,
          enters: [lazyHostState],
          build([history, options]): LazyHistory {
            const constructed: LazyHistory = [
              { prefix: orderedLazyTrackingPrefix, rest: [...history.rest] },
              {
                ...options,
                generatedHoldChildReady: false,
                windowed: true,
                deferredStart: undefined,
                ending: undefined,
              },
            ]
            requiredLazyHost.add(constructed)
            return constructed
          },
        },
      ],
    },
    model: recordedAssertionJudgment,
    driver: (history, observe) =>
      recordAssertionJudgment(
        `source-health.lazy-demand`,
        history,
        observe,
        () => run(history, healthHistoryReach(counts, observe)),
      ),
    check(history, trace, verdict) {
      if (verdict.kind === `violation`) return verdict
      return !requiredLazyHost.has(history) ||
        trace.some(
          ({ checkpoint, value }) =>
            checkpoint === `reach` && value === lazyHostState,
        )
        ? verdict
        : violation(
            `ordered lazy receiving reach`,
            `The constructed ordered query did not settle a load before observation.`,
            lazyHostReachLaw,
          )
    },
    calibrations: [
      {
        name: `rejects missing ordered lazy receiving reach`,
        law: lazyHostReachLaw,
        history: { constructed: lazyHostState },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(
            ({ checkpoint, value }) =>
              checkpoint !== `reach` || value !== lazyHostState,
          ),
      },
    ],
    timeout: 120_000,
  })
})

// ---------------------------------------------------------------------------
// Request error bookkeeping
// ---------------------------------------------------------------------------

/**
 * A live query or Effect can have several failed requests at once, one per
 * issuer (a needed key of a lazy demand, a replay, or a root source), and a
 * failed replay is one request with every failed load it was judged on. Its
 * node shows one problem: the most recent failure among the requests still
 * failing (maintainer decision: the newest open failure), and the problem's
 * `errors` lists every failure still failing, once each, oldest first
 * (maintainer decision: a problem lists the failures of its frame). Two
 * requests that fail with one error are one failure, and it keeps the place
 * of its first failure: a load that the replay decided fails with the
 * replay's error, and that is not a newer failure (law 16). When the last
 * one settles, the node is healthy again. The problem keeps its identity
 * until its failures change: adding or removing one, also one that is not
 * the newest, is a change (law 17). The model is a list of failures, each
 * with its issuer, its cause, and the order of the cause's first failure;
 * the production driver is the shared `RequestErrors` tracker, and the check
 * compares the shown cause and the listed causes after every step, plus
 * whether a report or a settle changed the problem. `fail-shared` fails an
 * issuer with the cause another issuer still fails with; `fail-several`
 * fails an issuer with two new causes, as a failed replay does;
 * `fail-again` fails an issuer again with every cause it still fails with
 * and one new cause, as a replay's later verdict lists the failures of the
 * attempt it failed before. A cause still failing is the same open failure:
 * the issuer that lists it again leaves it in its place (law 17), so a
 * cause's order is the order of its first failure among the failures open
 * before the step.
 */
function checkRequestErrorHistory(
  steps: Array<{
    kind: `fail` | `fail-shared` | `fail-several` | `fail-again` | `settle`
    key: string
  }>,
): void {
  const tracker = new RequestErrors()
  const failing: Array<{ key: string; cause: Error; order: number }> = []
  let failures = 0
  // The failures still failing, once per cause, oldest first.
  const listed = () => [
    ...new Set(
      [...failing].sort((a, b) => a.order - b.order).map(({ cause }) => cause),
    ),
  ]
  const same = (a: Array<Error>, b: Array<Error>) =>
    a.length === b.length && a.every((cause, index) => cause === b[index])
  for (const { kind, key: issuer } of steps) {
    const before = listed()
    const shownBefore = tracker.problem
    const open = [...failing]
    const own = failing
      .filter((entry) => entry.key === issuer)
      .map(({ cause }) => cause)
    for (let index = failing.length - 1; index >= 0; index--)
      if (failing[index]!.key === issuer) failing.splice(index, 1)
    if (kind === `settle`) tracker.settle(issuer)
    else {
      const causes =
        kind === `fail-several`
          ? [new Error(`${issuer} failed`), new Error(`${issuer} failed again`)]
          : kind === `fail-again`
            ? [...own, new Error(`${issuer} failed again`)]
            : [
                (kind === `fail-shared` ? failing[0]?.cause : undefined) ??
                  new Error(`${issuer} failed`),
              ]
      for (const cause of causes)
        failing.push({
          key: issuer,
          cause,
          order:
            open.find((entry) => entry.cause === cause)?.order ?? ++failures,
        })
      tracker.fail(issuer, causes)
    }
    // A change makes the problem a new object.
    const changed = tracker.problem !== shownBefore
    const after = listed()
    oracleAssertion(`checkRequestErrorHistory:7479`, () =>
      expect(changed, `${kind} ${issuer} reports a change`).toBe(
        !same(before, after),
      ),
    )
    // A problem whose failures did not change stays, the same object.
    if (same(before, after))
      oracleAssertion(`checkRequestErrorHistory:7483`, () =>
        expect(tracker.problem).toBe(shownBefore),
      )
    oracleAssertion(`checkRequestErrorHistory:7484`, () =>
      expect(tracker.problem?.cause ?? null).toBe(after.at(-1) ?? null),
    )
    oracleAssertion(`checkRequestErrorHistory:7485`, () =>
      expect(
        same(
          (tracker.problem?.errors ?? []).map(({ cause }) => cause as Error),
          after,
        ),
        `${kind} ${issuer}: listed failures`,
      ).toBe(true),
    )
  }
}

describe(`request error bookkeeping`, () => {
  const key = fc.constantFrom(`a`, `b`, `c`)
  const step = fc.oneof(
    fc.record({ kind: fc.constant(`fail` as const), key }),
    fc.record({ kind: fc.constant(`fail-shared` as const), key }),
    fc.record({ kind: fc.constant(`fail-several` as const), key }),
    fc.record({ kind: fc.constant(`fail-again` as const), key }),
    fc.record({ kind: fc.constant(`settle` as const), key }),
  )
  oracleProperty<Parameters<typeof checkRequestErrorHistory>[0], Verdict>({
    id: `source-health.request-errors`,
    law: {
      statement: `A node shows its newest still-open failure and lists every open failure once in original order, retaining identity when its frame does not change.`,
      authority: `The maintainer decisions and independent open-failure list model stated above.`,
      limits: `The unchanged three issuers, twelve-step histories and five report/settlement actions.`,
    },
    owns: [
      `src/collection/health-tree.ts`,
      `src/collection/lifecycle.ts`,
      `src/collection/subscription.ts`,
    ],
    histories: {
      arbitrary: fc.array(step, { maxLength: 12 }),
      runs: 100,
      fixedSeeds: [],
    },
    model: recordedAssertionJudgment,
    driver: (history, observe) =>
      recordAssertionJudgment(
        `request error bookkeeping`,
        history,
        observe,
        () => checkRequestErrorHistory(history),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * A graph turn requires both collaborators of its active sync run. This
 * component boundary rejects a missing collaborator synchronously and keeps
 * the published rows. The fault follows a real Collection preload;
 * source construction and cleanup remain outside the captured call.
 *
 * These missing-collaborator labels describe injected test faults, not new
 * Collection lifecycle states. A healthy fixture is a separate control. The
 * test restores references only to release its resources; it promises no
 * recovery after an invariant failure. Error 148's frozen catalog supplies
 * the diagnostic policy independently of the graph implementation.
 */
const graphAdmissionFaults = [
  `none`,
  `configuration`,
  `state`,
  `configuration and state`,
] as const
const graphAdmissionEnvironments = [
  `development`,
  `production`,
  `without process`,
] as const
type GraphAdmissionHistory = {
  missing: (typeof graphAdmissionFaults)[number]
  environment: (typeof graphAdmissionEnvironments)[number]
  id: number
  tag: number
}
const graphAdmissionState = ({
  missing,
  environment,
}: Pick<GraphAdmissionHistory, `missing` | `environment`>) =>
  `${missing === `none` ? `complete sync run` : `missing ${missing}`} in ${environment}`
const graphAdmissionCells = graphAdmissionFaults.flatMap((missing) =>
  graphAdmissionEnvironments.map((environment) => ({ missing, environment })),
)
const requiredGraphAdmission = new WeakMap<GraphAdmissionHistory, string>()
const graphAdmissionLaw = `A graph turn rejects a missing sync-run collaborator at admission, before changing published rows.`
const graphAdmissionReachLaw = `Each graph admission construction reaches its declared collaborator and environment boundary.`
const graphAdmissionConstructions = graphAdmissionCells.flatMap((cell) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${graphAdmissionState(cell)}/${index}`,
    enters: [graphAdmissionState(cell)],
    build(sample: GraphAdmissionHistory) {
      const history = { ...sample, ...cell }
      requiredGraphAdmission.set(history, graphAdmissionState(cell))
      return history
    },
  })),
)

oracleProperty({
  id: `source-health.graph-admission`,
  law: {
    statement: graphAdmissionLaw,
    authority: `AGENTS.md, Separate Valid Edge Cases from Contract Contradictions; Live-query ARCHITECTURE.md, One relational graph, Mutation boundaries and initial readiness, and Coherent publication; the frozen error 148 entry in fixtures/error-site-messages.json and the production-message maintainer decision described by production-error-messages-oracle.test.ts.`,
    limits: `The internal graph-turn boundary with one or both active sync collaborators removed after a one-row public preload. Development, production and an unbundled runtime without process are controlled environments. It judges synchronous rejection and preservation of public rows, not lifecycle recovery or arbitrary graph corruption.`,
  },
  owns: [
    `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.maybeRunGraph`,
  ],
  histories: {
    arbitrary: fc.record({
      missing: fc.constantFrom(...graphAdmissionFaults),
      environment: fc.constantFrom(...graphAdmissionEnvironments),
      id: fc.integer({ min: 1, max: 100 }),
      tag: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 20,
    fixedSeeds: [2326],
    states: graphAdmissionCells.map(graphAdmissionState),
    constructed: graphAdmissionConstructions,
  },
  resolve(history) {
    return { ...history, requiredState: requiredGraphAdmission.get(history) }
  },
  model({ missing, environment, id, tag }) {
    // Both supplied collaborators permit a turn. Any missing collaborator
    // violates admission, irrespective of the row's authored values.
    const failure =
      missing === `none`
        ? null
        : {
            name: `Error`,
            message:
              environment === `development`
                ? graphAdmissionErrorCatalog[`148`].template
                : `TanStack DB error 148: https://tanstack.com/db/latest/docs/errors#error-148`,
          }
    return {
      preload: { ready: true },
      turn: { failure, rows: [{ id, tag }], publications: [] },
    }
  },
  async driver({ missing, environment, id, tag }, observe) {
    const source = createSource(`A`)
    source.collection.startSyncImmediate()
    source.params.begin()
    source.params.write({ type: `insert`, value: { id, parentId: id, tag } })
    source.params.commit()
    source.params.markReady()
    const live = createLiveQueryCollection((q) =>
      q.from({ row: source.collection }).select(({ row }) => ({
        id: row.id,
        tag: row.tag,
      })),
    )
    let unsubscribe: (() => void) | undefined
    try {
      // Public preload is a promised admission boundary for this valid query.
      // A production failure there is distinct from fixture construction.
      try {
        await live.preload()
      } catch (error) {
        observe(`preload`, {
          ready: false,
          failure: error instanceof Error ? error.message : String(error),
        })
        return
      }
      observe(`preload`, { ready: true })
      const builder = getBuilderFromConfig(live.config)
      if (!builder?.currentSyncConfig || !builder.currentSyncState)
        throw new Error(`The graph admission fixture has no active sync run`)
      const configuration = builder.currentSyncConfig
      const state = builder.currentSyncState
      const read = () =>
        live.toArray.map((row) => ({ id: row.id, tag: row.tag }))
      const publications: Array<ReturnType<typeof read>> = []
      const subscription = live.subscribeChanges(() =>
        publications.push(read()),
      )
      unsubscribe = () => subscription.unsubscribe()
      publications.length = 0
      if (missing === `configuration` || missing === `configuration and state`)
        builder.currentSyncConfig = undefined
      if (missing === `state` || missing === `configuration and state`)
        builder.currentSyncState = undefined
      let failure: { name: string; message: string } | null = null
      let reached = false
      try {
        if (environment === `without process`)
          vi.stubGlobal(`process`, undefined)
        else vi.stubEnv(`NODE_ENV`, environment)
        reached =
          (builder.currentSyncConfig === undefined) ===
            (missing === `configuration` ||
              missing === `configuration and state`) &&
          (builder.currentSyncState === undefined) ===
            (missing === `state` || missing === `configuration and state`) &&
          (environment === `without process`
            ? typeof process === `undefined`
            : process.env.NODE_ENV === environment)
        try {
          builder.maybeRunGraph()
        } catch (error) {
          failure =
            error instanceof Error
              ? { name: error.name, message: error.message }
              : { name: typeof error, message: String(error) }
        }
      } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
        builder.currentSyncConfig = configuration
        builder.currentSyncState = state
      }
      if (reached)
        observe(`reach`, graphAdmissionState({ missing, environment }))
      observe(`turn`, { failure, rows: read(), publications })
    } finally {
      unsubscribe?.()
      await live.cleanup()
      await source.collection.cleanup()
    }
  },
  check(plan, trace, expected) {
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint === `preload` ? `preload admission` : `graph admission`,
          `Graph admission did not preserve its diagnostic or public rows.`,
          graphAdmissionLaw,
          { actual, expected: prediction },
        )
    }
    const required = plan.requiredState ?? graphAdmissionState(plan)
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === `reach` && value === required,
      )
    )
      return violation(
        `graph admission reach`,
        `The required fault or healthy control did not enter the graph boundary.`,
        graphAdmissionReachLaw,
      )
    return pass
  },
  calibrations: graphAdmissionConstructions.map(({ name }) => ({
    name: `${name}: rejects missing graph admission reach`,
    law: graphAdmissionReachLaw,
    history: { constructed: name },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * An initial lazy failure keeps the provider Error as the preload rejection.
 * Its developer diagnostic identifies the plan and cause in each build mode.
 * Compile and start an actual pending keyed request. Invoke its captured
 * failure continuation at the builder boundary so the host without `process`
 * can be scoped to the synchronous diagnostic call.
 */
const initialDemandEnvironments = [
  `development`,
  `production`,
  `without process`,
] as const
type InitialDemandFailureHistory = {
  environment: (typeof initialDemandEnvironments)[number]
  key: number
  salt: number
}
const initialDemandFailureLaw = `An initial lazy demand failure rejects preload with its own Error and reports the demand plan and cause under the active diagnostic policy.`
const requiredInitialDemandFailure = new WeakMap<
  InitialDemandFailureHistory,
  string
>()
const initialDemandFailureConstructions = initialDemandEnvironments.map(
  (environment) => ({
    name: environment,
    enters: [environment],
    build(sample: InitialDemandFailureHistory) {
      const history = { ...sample, environment }
      requiredInitialDemandFailure.set(history, environment)
      return history
    },
  }),
)

oracleProperty({
  id: `source-health.initial-demand-failure-diagnostic`,
  law: {
    statement: initialDemandFailureLaw,
    authority: `Live-query ARCHITECTURE.md's readiness and request-failure laws; frozen error 228 in fixtures/error-site-messages.json and the production error-message contract.`,
    limits: `One actual held keyed LEFT join during its first preload. A captured builder continuation receives the known Error under controlled development, production, or an unbundled host without process. The transport itself supplies no observation after this injected completion.`,
  },
  owns: [
    `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.failDemand`,
  ],
  histories: {
    arbitrary: fc.record({
      environment: fc.constantFrom(...initialDemandEnvironments),
      key: fc.integer({ min: 1, max: 100 }),
      salt: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: initialDemandEnvironments,
    constructed: initialDemandFailureConstructions,
  },
  resolve(history) {
    return {
      ...history,
      required:
        requiredInitialDemandFailure.get(history) ?? history.environment,
      cause: `child ${history.key} failed (${history.salt})`,
    }
  },
  model({ environment, cause }) {
    const plan = `<plan>`
    const warning =
      environment === `development`
        ? `[Live Query Error] ${graphAdmissionErrorCatalog[`228`].template.replace(`\${planId}`, plan).replace(`\${normalized.message}`, cause)}`
        : `TanStack DB error 228 (planId=${JSON.stringify(plan)}, cause=${JSON.stringify(cause)}): https://tanstack.com/db/latest/docs/errors#error-228`
    return {
      errors: [warning],
      status: `error`,
      preload: `same error`,
      threw: false,
    }
  },
  async driver({ key, cause, environment }, observe) {
    const parent = createSource(`A`)
    parent.collection.startSyncImmediate()
    parent.params.begin()
    parent.params.write({
      type: `insert`,
      value: { id: key, parentId: key, tag: 0 },
    })
    parent.params.commit()
    parent.params.markReady()
    const held = createDeferred<void>()
    let providerSubscription: CollectionSubscription | undefined
    const child = createCollection<Row, number>({
      getKey: ({ id }) => id,
      syncMode: `on-demand`,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset(options) {
              providerSubscription = options.subscription as
                CollectionSubscription | undefined
              return held.promise
            },
          }
        },
      },
    })
    const query = createLiveQueryCollection((q) =>
      q
        .from({ parent: parent.collection })
        .leftJoin({ child }, (rows) => eq(rows.parent.id, rows.child.parentId)),
    )
    const builder = getBuilderFromConfig(query.config)
    if (!builder)
      throw new Error(
        `The lazy demand fixture did not create a live-query builder`,
      )
    const begin = builder.beginDemand.bind(builder)
    let started: { id: string; generation: number } | undefined
    const admission = vi
      .spyOn(builder, `beginDemand`)
      .mockImplementation((plan, pending) => {
        const generation = begin(plan, pending)
        if (pending) started = { id: plan.id, generation }
        return generation
      })
    try {
      const error = new Error(cause)
      const preload = query.preload().then(
        () => `fulfilled`,
        (failure: unknown) =>
          failure === error ? `same error` : `different error`,
      )
      await flushPromises()
      if (!started || !providerSubscription || query.isReady()) return
      observe(`reach`, environment)
      const log = vi.spyOn(console, `error`).mockImplementation(() => {})
      let threw = false
      try {
        if (environment === `without process`)
          vi.stubGlobal(`process`, undefined)
        else vi.stubEnv(`NODE_ENV`, environment)
        try {
          builder.failDemand(
            providerSubscription,
            child,
            started.id,
            started.generation,
            error,
            () => {},
          )
        } catch {
          threw = true
        }
      } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
      }
      try {
        const planId = started.id
        observe(`initial lazy failure`, {
          errors: log.mock.calls.map(([message]) =>
            typeof message === `string`
              ? message.replace(planId, `<plan>`)
              : message,
          ),
          status: query.status,
          preload: await Promise.race([
            preload,
            flushPromises().then(() => `pending`),
          ]),
          threw,
        })
      } finally {
        log.mockRestore()
      }
    } finally {
      admission.mockRestore()
      held.resolve()
      await query.cleanup()
      await child.cleanup()
      await parent.collection.cleanup()
    }
  },
  check({ required }, trace, expected) {
    if (
      !trace.some(
        (entry) => entry.checkpoint === `reach` && entry.value === required,
      )
    )
      return violation(
        `initial lazy failure reach`,
        `The required build-mode continuation was not invoked.`,
        initialDemandFailureLaw,
      )
    const actual = trace.find(
      (entry) => entry.checkpoint === `initial lazy failure`,
    )?.value
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `initial lazy failure`,
          `The developer diagnostic or preload rejection differs.`,
          initialDemandFailureLaw,
          { actual, expected },
        )
  },
  calibrations: initialDemandFailureConstructions.map(({ name }) => ({
    name: `${name}: rejects missing continuation reach`,
    law: initialDemandFailureLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

// The unordered root receiver above judges actual adapter rejection. This
// companion scopes the host policy to its report on a real held root. A
// processless substitution covers that synchronous call only.
const initialRootDiagnosticLaw = `An initial root subset failure rejects preload with its own Error and reports that cause under the active diagnostic policy.`

oracleProperty({
  id: `source-health.initial-root-failure-diagnostic`,
  law: {
    statement: initialRootDiagnosticLaw,
    authority: `Live-query ARCHITECTURE.md, initial readiness and normative laws 10 and 16. Frozen error 229 in fixtures/error-site-messages.json.`,
    limits: `A real held unordered on-demand root during its first preload, with a controlled failure report. Development, production, and an unbundled host without process. Provider promise settlement belongs to the unordered root settlement receiver.`,
  },
  owns: [
    `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.recordSubsetError`,
  ],
  histories: {
    arbitrary: fc.record({
      environment: fc.constantFrom(...initialDemandEnvironments),
      key: fc.integer({ min: 1, max: 100 }),
      salt: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: initialDemandEnvironments,
    constructed: initialDemandFailureConstructions,
  },
  resolve(history) {
    return {
      ...history,
      required:
        requiredInitialDemandFailure.get(history) ?? history.environment,
      cause: `root ${history.key} failed (${history.salt})`,
    }
  },
  model({ environment, cause }) {
    const message =
      environment === `development`
        ? `[Live Query Error] ${graphAdmissionErrorCatalog[`229`].template.replace(`\${normalized.message}`, cause)}`
        : `TanStack DB error 229 (cause=${JSON.stringify(cause)}): https://tanstack.com/db/latest/docs/errors#error-229`
    return {
      messages: [message],
      status: `error`,
      preload: `same error`,
      lastError: true,
      returned: true,
      threw: false,
    }
  },
  async driver({ cause, environment }, observe) {
    const held = createDeferred<void>()
    let request: AbortSignal | undefined
    const root = createCollection<Row, number>({
      getKey: ({ id }) => id,
      syncMode: `on-demand`,
      sync: {
        sync({ markReady }) {
          markReady()
          return {
            loadSubset({ signal }) {
              request = signal
              return held.promise
            },
          }
        },
      },
    })
    const query = createLiveQueryCollection((q) => q.from({ root }))
    const builder = getBuilderFromConfig(query.config)
    if (!builder)
      throw new Error(`The root fixture did not create a live-query builder`)
    try {
      const error = new Error(cause)
      const result = query.preload().then(
        () => `fulfilled`,
        (reason: unknown) =>
          reason === error ? `same error` : `different error`,
      )
      await flushPromises()
      if (request?.aborted !== false || query.status !== `loading`) return
      observe(`reach`, environment)
      const log = vi.spyOn(console, `error`).mockImplementation(() => {})
      try {
        let returned: Error | undefined
        let threw = false
        if (environment === `without process`)
          vi.stubGlobal(`process`, undefined)
        else vi.stubEnv(`NODE_ENV`, environment)
        try {
          returned = builder.recordSubsetError(error, true)
        } catch {
          threw = true
        } finally {
          vi.unstubAllGlobals()
          vi.unstubAllEnvs()
        }
        observe(`initial root failure`, {
          messages: log.mock.calls.map(([message]) => message),
          status: query.status,
          preload: await Promise.race([
            result,
            flushPromises().then(() => `pending`),
          ]),
          lastError: query.utils.lastSubsetError === error,
          returned: returned === error,
          threw,
        })
      } finally {
        log.mockRestore()
      }
    } finally {
      held.resolve()
      await query.cleanup()
      await root.cleanup()
    }
  },
  check({ required }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) => checkpoint === `reach` && value === required,
      )
    )
      return violation(
        `root failure reach`,
        `The actual root did not hold its first subset.`,
        initialRootDiagnosticLaw,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `initial root failure`,
    )?.value
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? pass
      : violation(
          `initial root failure`,
          `The reported diagnostic or root preload rejection differs.`,
          initialRootDiagnosticLaw,
          { actual, expected },
        )
  },
  calibrations: initialDemandFailureConstructions.map(({ name }) => ({
    name: `${name}: rejects missing root reach`,
    law: initialRootDiagnosticLaw,
    history: { constructed: name },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * The Effect gate depends on settled initial demand, not on an on-demand
 * source's Collection status (ARCHITECTURE laws 10 and 16). A source's failed
 * first load before that gate ends the Effect. The same failure after it is
 * health detail, and subsequent accepted source writes still reach callbacks.
 * A crash ends the Effect on either side. skipInitial suppresses the initial
 * row and changes no gate rule or later callback.
 *
 * This projection separates three completion schedules: an adapter returns
 * literal true; its Promise is still held; or that Promise has fulfilled.
 * An eager source instead opens its gate by marking Collection readiness.
 * Its ready callback can report and clear a transient sync problem, then
 * update a row, before the source's empty-ready change runs the graph.
 * Every health change after that gate must reach onHealthChange, including a
 * cleared problem. That row update is post-gate work even with skipInitial.
 * The first schedule faults in an unordered createEffect caller's stack,
 * before an await. An adapter's true result does not itself observe the
 * ordered chain's completion. The documented synchronous ordered cut names
 * live-query Collections. This receiver faults ordered Effects after a quiet
 * host task, as it does for the Promise schedules. Ordered and
 * unordered public Effect receivers use this same judgment. This controlled
 * core receiver makes no claim about framework mount timing or a real provider.
 * The companion adds legal reload from the Collection's first loading notice,
 * after adapter return but before demand activation. Its replacement keeps
 * partial rows private under law 9; settled current demand still opens the same
 * initial gate under laws 10 and 16. Reload inside adapter entry rejects instead.
 */
type EffectGateHistory = {
  completion:
    `literal true` | `held` | `fulfilled` | `eager ready` | `eager pulse`
  fault: `source fail` | `crash`
  ordered: boolean
  skipInitial: boolean
  tag: number
  lifecycle?: EffectReloadGateHistory
}
const withEffectReloadGate = (
  lifecycle: EffectReloadGateHistory,
): EffectGateHistory => ({
  completion: lifecycle.coverage === `held` ? `held` : `fulfilled`,
  fault: `source fail`,
  ordered: true,
  skipInitial: lifecycle.skipInitial,
  tag: lifecycle.tag,
  lifecycle,
})
const effectGateCells = (
  [`literal true`, `held`, `fulfilled`, `eager ready`, `eager pulse`] as const
).flatMap((completion) =>
  ([`source fail`, `crash`] as const).flatMap((fault) =>
    [false, true].flatMap((ordered) =>
      [false, true].map((skipInitial) => ({
        completion,
        fault,
        ordered,
        skipInitial,
      })),
    ),
  ),
)
const effectGateState = (history: Omit<EffectGateHistory, `tag`>) =>
  history.lifecycle
    ? effectReloadGate.state(history.lifecycle)
    : `${history.ordered ? `ordered` : `unordered`} Effect with skipInitial=${history.skipInitial}: ${history.completion}, ${history.fault}`
const requiredEffectGate = new WeakMap<EffectGateHistory, string>()
const effectGateLaw = `Initial-query readiness from settled demand or eager Collection readiness decides whether a source failure ends an Effect or becomes health detail; skipInitial suppresses initial rows but changes no gate or later writes, and a crash always ends it. Reload retains current initial demand, while cleanup with dependents ends the Effect and retires its demand.`
const effectGateReachLaw = `Each Effect construction enters its actual initial-load completion schedule and source-fault boundary.`
const effectGateConstructions = effectGateCells.flatMap((cell) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${effectGateState(cell)}/${index}`,
    enters: [effectGateState(cell)],
    build(sample: EffectGateHistory) {
      const history = { ...sample, ...cell, lifecycle: undefined }
      requiredEffectGate.set(history, effectGateState(cell))
      return history
    },
  })),
)
// Public health slots distinguish a retry, a cleared problem, and a stopped
// source. A matching cause in the wrong slot does not satisfy that promise.
function expectedEffectGateHealth(
  source: `ready` | `error`,
  problem: `failureReason` | `error` | null,
) {
  return {
    root: `ready`,
    source,
    hasErrors: problem !== null,
    sourceHasErrors: problem !== null,
    rootHasError: false,
    rootHasFailureReason: false,
    error: problem === `error` ? `fault` : null,
    failureReason: problem === `failureReason` ? `fault` : null,
  }
}
oracleProperty({
  id: `source-health.effect-initial-gate`,
  law: {
    statement: effectGateLaw,
    authority: `Live-query ARCHITECTURE.md, Mutation boundaries and initial readiness, and normative laws 9, 10, 14 and 16; EffectConfig.onSourceError and EffectConfig.onHealthChange.`,
    limits: `One on-demand source whose Collection first load stays loading while its exact initial request returns true, stays held, or fulfills, and one eager source that marks Collection readiness with or without a transient ready-callback health problem. Ordered and unordered Effect paths, both skipInitial values, a source fail or crash, and one later source write. Additional finite/full-source ordered histories reload inside adapter entry or from its public loading notification, or make no reload, then hold or fulfill current coverage and compare initial suppression and later health/callback delivery. No framework or provider timing claim.`,
  },
  owns: [
    `src/query/effect.ts#EffectPipelineRunner.start`,
    `src/collection/subscription.ts#CollectionSubscription.handleCollectionCleanup`,
    `src/collection/subscription.ts#CollectionSubscription.startSubsetDemand`,
  ],
  histories: {
    arbitrary: fc.oneof(
      fc.record({
        completion: fc.constantFrom(
          `literal true` as const,
          `held` as const,
          `fulfilled` as const,
          `eager ready` as const,
          `eager pulse` as const,
        ),
        fault: fc.constantFrom(`source fail` as const, `crash` as const),
        ordered: fc.boolean(),
        skipInitial: fc.boolean(),
        tag: fc.integer({ min: -100, max: 100 }),
        lifecycle: fc.constant(undefined),
      }),
      effectReloadGate.histories.arbitrary.map(
        withEffectReloadGate,
        (value) => {
          if (
            typeof value !== `object` ||
            value === null ||
            !(`lifecycle` in value)
          )
            throw new Error(`Expected an Effect reload history`)
          return value.lifecycle as EffectReloadGateHistory
        },
      ),
    ),
    runs: 40,
    fixedSeeds: [2326],
    states: [
      ...effectGateCells.map(effectGateState),
      ...effectReloadGate.histories.states,
    ],
    fixed: effectReloadGate.histories.fixed.map(({ name, history }) => ({
      name,
      history: withEffectReloadGate(history),
    })),
    constructed: [
      ...effectGateConstructions,
      ...effectReloadGate.histories.constructed.map((construction) => ({
        name: construction.name,
        enters: construction.enters,
        build(sample: EffectGateHistory): EffectGateHistory {
          const magnitude = Math.abs(sample.tag)
          const lifecycle = construction.build(
            sample.lifecycle ?? {
              acquisition: `finite`,
              reloadAt: `ordinary`,
              coverage: `held`,
              skipInitial: sample.skipInitial,
              width: ([1, 2, 3] as const)[magnitude % 3]!,
              first: (magnitude % 100) + 1,
              tag: sample.tag,
            },
          )
          return withEffectReloadGate(lifecycle)
        },
      })),
    ],
  },
  resolve(history) {
    return {
      ...history,
      lifecycle: history.lifecycle
        ? effectReloadGate.resolve(history.lifecycle)
        : undefined,
      requiredState: requiredEffectGate.get(history),
    }
  },
  model(history) {
    if (history.lifecycle) return effectReloadGate.model(history.lifecycle)
    // A fulfilled initial request is the evidence of this query's readiness.
    // The source's loading status says nothing about that exact request.
    const survives = history.completion !== `held` && history.fault !== `crash`
    const eager =
      history.completion === `eager ready` ||
      history.completion === `eager pulse`
    return {
      admitted: true,
      sourceStarted: true,
      disposed: !survives,
      sourceErrors: survives ? [] : [true],
      skippedInitialTags: history.skipInitial ? [] : null,
      readyTags: history.completion === `eager pulse` ? [history.tag + 1] : [],
      health: [
        ...(history.completion === `eager pulse`
          ? [
              expectedEffectGateHealth(`ready`, `failureReason`),
              expectedEffectGateHealth(`ready`, null),
            ]
          : []),
        ...(survives
          ? [expectedEffectGateHealth(eager ? `ready` : `error`, `error`)]
          : []),
      ],
      nextTags: survives
        ? [history.tag + (history.completion === `eager pulse` ? 2 : 1)]
        : [],
    }
  },
  async driver(history, observe) {
    if (history.lifecycle)
      return effectReloadGate.driver(history.lifecycle, observe)
    const completion = createDeferred<void>()
    const sourceRun: { params?: SyncParams } = {}
    const receipt = { requested: false, settled: false, pulsed: false }
    const eager =
      history.completion === `eager ready` ||
      history.completion === `eager pulse`
    const fault = new Error(`Effect source ${history.fault}`)
    const source = createCollection<Row, number>({
      getKey: (row) => row.id,
      startSync: false,
      syncMode: eager ? `eager` : `on-demand`,
      sync: {
        sync(next) {
          sourceRun.params = next
          if (eager) {
            next.begin()
            next.write({
              type: `insert`,
              value: { id: 1, parentId: 1, tag: history.tag },
            })
            next.commit()
          }
          return {
            loadSubset() {
              receipt.requested = true
              next.begin()
              next.write({
                // Repeated legal acquisition must not make this fixture
                // manufacture a duplicate-key admission failure.
                type: next.collection.base.has(1) ? `update` : `insert`,
                value: { id: 1, parentId: 1, tag: history.tag },
              })
              next.commit()
              if (history.completion === `literal true`) {
                receipt.settled = true
                return true
              }
              return completion.promise.then(() => {
                receipt.settled = true
              })
            },
          }
        },
      },
    })
    const health: Array<Record<string, unknown>> = []
    const nextTags: Array<number | undefined> = []
    const initialTags: Array<number> = []
    const readyTags: Array<number> = []
    const sourceErrors: Array<boolean> = []
    let effect: ReturnType<typeof createEffect> | undefined
    let stopPulse: (() => void) | undefined
    try {
      // Only the valid public operation is captured. Source construction
      // and resource cleanup remain driver failures.
      try {
        effect = createEffect({
          query: (q) => {
            const query = q.from({ row: source })
            return history.ordered
              ? query.orderBy(({ row }) => row.id).limit(1)
              : query
          },
          skipInitial: history.skipInitial,
          onBatch: (events) => {
            for (const event of events) {
              const tag = (event.value as Row).tag
              nextTags.push(tag)
              if (tag === history.tag) initialTags.push(tag)
              if (tag === history.tag + 1) readyTags.push(tag)
            }
          },
          onSourceError: (error) => {
            sourceErrors.push(error instanceof Error)
          },
          onHealthChange: (tree) => {
            const node = tree.sources[0]!
            const problemCause = (problem: HealthNode[`error`]) =>
              problem === null
                ? null
                : problem.cause === fault
                  ? `fault`
                  : `other`
            health.push({
              root: tree.status,
              source: node.status,
              hasErrors: tree.hasErrors,
              sourceHasErrors: node.hasErrors,
              rootHasError: tree.error !== null,
              rootHasFailureReason: tree.failureReason !== null,
              error: problemCause(node.error),
              failureReason: problemCause(node.failureReason),
            })
          },
        })
      } catch (error) {
        observe(`admission`, {
          admitted: false,
          failure:
            error instanceof Error
              ? { name: error.name, message: error.message }
              : { name: typeof error, message: String(error) },
        })
        return
      }
      const params = sourceRun.params
      observe(`admission`, {
        admitted: true,
        sourceStarted: params !== undefined,
      })
      // The source was idle before the Effect. Failure to start it is an
      // observable admission omission, so the shared model rejects it.
      if (!params) return
      if (history.completion === `eager pulse`) {
        // Drain the initial ordered participant while the eager source is
        // still loading. Readiness itself is the remaining gate evidence.
        await flushPromises()
        stopPulse = source.on(`status:change`, ({ status }) => {
          if (status !== `ready`) return
          params.reportError(fault)
          params.reportHealthy()
          params.begin()
          params.write({
            type: `update`,
            value: { id: 1, parentId: 1, tag: history.tag + 1 },
          })
          params.commit()
          receipt.pulsed = true
        })
      }
      if (eager) params.markReady()
      if (history.completion !== `literal true` || history.ordered)
        await flushPromises()
      if (history.completion === `fulfilled`) {
        completion.resolve()
        await flushPromises()
      }
      // Reach is adapter evidence, not the input schedule's spelling. The
      // unordered literal-true branch has crossed no await since creation.
      const reached = eager
        ? !receipt.requested &&
          source.status === `ready` &&
          (history.completion !== `eager pulse` || receipt.pulsed)
        : receipt.requested &&
          receipt.settled === (history.completion !== `held`) &&
          source.status === `loading`
      if (history.fault === `crash`) source._lifecycle.crash(fault)
      else params.fail(fault)
      if (reached) observe(`reach`, effectGateState(history))
      observe(`fault`, {
        disposed: effect.disposed,
        sourceErrors: [...sourceErrors],
        skippedInitialTags: history.skipInitial ? [...initialTags] : null,
        readyTags: [...readyTags],
        health: [...health],
      })
      nextTags.length = 0
      params.begin()
      params.write({
        type: `update`,
        value: {
          id: 1,
          parentId: 1,
          tag: history.tag + (history.completion === `eager pulse` ? 2 : 1),
        },
      })
      params.commit()
      await flushPromises()
      observe(`next source write`, { nextTags: [...nextTags] })
    } finally {
      stopPulse?.()
      completion.resolve()
      await effect?.dispose()
      await source.cleanup()
    }
  },
  check(history, trace, expected) {
    if (history.lifecycle) {
      if (!(`lifecycle` in expected))
        throw new Error(`The Effect reload profile received another model`)
      return effectReloadGate.check(
        history.lifecycle,
        trace,
        expected,
        effectGateLaw,
        effectGateReachLaw,
      )
    }
    const actual = {
      ...(trace.find(({ checkpoint }) => checkpoint === `admission`)
        ?.value as object),
      ...(trace.find(({ checkpoint }) => checkpoint === `fault`)
        ?.value as object),
      ...(trace.find(({ checkpoint }) => checkpoint === `next source write`)
        ?.value as object),
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `Effect source fault`,
        `The Effect's gate, health delivery, or next callback disagrees with settled initial demand.`,
        effectGateLaw,
        { actual, expected },
      )
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` &&
          value === (history.requiredState ?? effectGateState(history)),
      )
    )
      return violation(
        `Effect gate reach`,
        `The adapter did not reach the required completion schedule before the source fault.`,
        effectGateReachLaw,
      )
    return pass
  },
  calibrations: [
    ...effectReloadGate.calibrations(effectGateLaw, effectGateReachLaw),
    ...effectGateConstructions.map(({ name }) => ({
      name: `${name}: missing actual gate reach`,
      law: effectGateReachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...effectGateCells.map((cell) => ({
      name: `${effectGateState(cell)}: wrong disposal`,
      law: effectGateLaw,
      history: { constructed: `${effectGateState(cell)}/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `fault`
            ? {
                ...entry,
                value: {
                  ...(entry.value as { disposed: boolean }),
                  disposed: !(entry.value as { disposed: boolean }).disposed,
                },
              }
            : entry,
        ),
    })),
    ...effectGateCells
      .filter(({ completion }) => completion === `eager pulse`)
      .flatMap((cell) =>
        (
          [
            `wrong problem slot`,
            `problem survived clear`,
            `lost ready callback update`,
          ] as const
        ).map((fault) => ({
          name: `${effectGateState(cell)}: ${fault}`,
          law: effectGateLaw,
          history: { constructed: `${effectGateState(cell)}/0` },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) => {
              if (entry.checkpoint !== `fault`) return entry
              const value = entry.value as {
                health: Array<Record<string, unknown>>
              }
              return {
                ...entry,
                value: {
                  ...value,
                  ...(fault === `lost ready callback update`
                    ? { readyTags: [] }
                    : {}),
                  health: value.health.map((node, index) => {
                    if (fault === `wrong problem slot` && index === 0)
                      return { ...node, error: `fault`, failureReason: null }
                    if (fault === `problem survived clear` && index === 1)
                      return {
                        ...node,
                        hasErrors: true,
                        sourceHasErrors: true,
                        error: `other`,
                      }
                    return node
                  }),
                },
              }
            }),
        })),
      ),
  ],
})

// The companion definition supplies the same source-health judgment at the
// unordered root boundary; the ordered demand driver above cannot judge it.
oracleProperty({
  id: `source-health.initial-root-settlement`,
  law: initialRootSettlement.law,
  owns: [
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToMatchingChanges`,
  ],
  histories: initialRootSettlement.histories,
  resolve: initialRootSettlement.resolve,
  model: initialRootSettlement.model,
  driver: initialRootSettlement.driver,
  check: initialRootSettlement.check,
  calibrations: initialRootSettlement.calibrations,
})

// Replay can keep the last rows and ready status while its root demand loads.
// The companion receiver independently checks that public loading progress.
oracleProperty({
  id: `source-health.root-replay-progress`,
  law: rootReplayProgress.law,
  owns: [
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToMatchingChanges`,
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToOrderedChanges`,
  ],
  histories: rootReplayProgress.histories,
  resolve: rootReplayProgress.resolve,
  model: rootReplayProgress.model,
  driver: rootReplayProgress.driver,
  check: rootReplayProgress.check,
  calibrations: rootReplayProgress.calibrations,
})

// A retry can start from the public health notice before older failure
// continuations finish. This receiver keeps that legal interval in the owner.
oracleProperty({
  id: `source-health.root-health-listener-retry`,
  law: rootHealthListenerRetry.law,
  owns: [
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToOrderedChanges`,
  ],
  histories: rootHealthListenerRetry.histories,
  resolve: rootHealthListenerRetry.resolve,
  model: rootHealthListenerRetry.model,
  driver: rootHealthListenerRetry.driver,
  check: rootHealthListenerRetry.check,
  calibrations: rootHealthListenerRetry.calibrations,
})
