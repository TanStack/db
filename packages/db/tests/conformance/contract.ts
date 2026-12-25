/**
 * Cross-adapter live-query conformance harness — shared contract.
 *
 * A framework hook is a scheduler-specific view of one live-query contract.
 * The shared conformance oracles in this directory own the semantic laws:
 * rows, order, keyed state, readiness, errors, enablement, recompilation, and
 * teardown. Each adapter owns only the bridge from its native scheduler into
 * the small `LiveQueryDriver` language, and each framework's conformance
 * oracle file registers every oracle with it. Running one shared history
 * through every bridge separates engine semantics from React, Preact, Vue,
 * Solid, Angular, and Svelte timing.
 *
 * Lifecycle law (PR #2172; decision by Kyle Mathews, GitHub KyleAMathews,
 * 2026-10-15). Ownership follows the input, not the framework. A live-query
 * projection that an adapter creates from a callback or config is
 * recomputable, so the adapter gives it a 1 ms retention window; once
 * unmount, replacement, or disabling removes its last subscriber, that
 * projection must retire. A supplied Collection, or a config with an explicit
 * `gcTime`, remains caller-owned, and the adapter keeps its retention policy.
 * binding-retention-oracle.ts enforces this law.
 *
 * Realm safety: the driver — not the scenarios — creates source collections and
 * supplies query operators, both imported from the *adapter's* copy of
 * `@tanstack/db`. This keeps collection instances and expression nodes in the
 * same module realm as the adapter's hook, avoiding the dual-package
 * `instanceof CollectionImpl` mismatch. Scenarios never import `@tanstack/db`.
 *
 * The model is observational rather than a second hook implementation. Each
 * oracle states a source history and the exact normalized result that must be
 * visible after the driver's documented flush cut. Result helpers read raw
 * fields and selected rows; they do not repair malformed adapter output.
 *
 * Query identity (1.0 law, maintainer decisions 2026-10-22 and 2026-10-23).
 * The law depends on how a binding decides to compile again.
 *
 * A binding that compares query identity invalidates its authored input only
 * when the input's identity changed. Invalidation does not always compile:
 * an adapter-owned ordered list query whose stable structured plan changes only
 * its finite outer limit/offset moves the existing window and retains its
 * live-query Collection and upstream subscriptions (maintainer decision,
 * 2026-10-30, #2291). For an invalidated input, changed source objects,
 * projections, predicates, order, nested windows and Collection options still
 * require compilation. An unchanged
 * explicit key keeps its authored input, and changed opaque keyed inputs compile.
 * An initially disabled input has no authored plan to retain: enabling it admits
 * its first plan even with the same key.
 * Explicit keys are immutable values (maintainer decision, 2026-11-03): fresh
 * equal plain records and arrays retain the authored input, regardless of
 * record property order. Replacing a nested value with a different value
 * invalidates it. Replace changed objects along their path; mutating a key
 * in place is unsupported and has no promised invalidation behavior.
 * The same law applies to every client-backed adapter (issue #2345) and to
 * Suspense hooks (maintainer decision, 2026-11-03). Independent query inputs
 * own distinct live-query Collections, even under equal keys and options.
 * Each moved client input uses the new page's preload/hydration identity;
 * transported page snapshots keep their original identities. An explicitly
 * supplied Collection remains caller-owned and may be shared. Before an initial
 * Suspense render succeeds, only its fallback is public; retry progress is owed,
 * but retention of an uncommitted Collection is not.
 *
 * A window move requires a committed host update and runs after any current
 * Collection publication. A speculative React or Preact render cannot move the
 * committed window or start acquisition. Pending moves follow core's atomic
 * window publication and latest-window rules.
 *
 * React and Preact compare it
 * on every render. Such a binding compiles an input that has no `queryKey`
 * only when the query IR has a stable identity; otherwise it throws
 * `UnhashableQueryIRError`. The identity names each source by its Collection
 * ID, so while the binding is mounted each claimed ID keeps naming one source
 * object: a different object under a claimed ID, in a later query or in the
 * same one, throws
 * `SourceCollectionIdReuseError` before any row from either source is
 * returned. Revisiting the same object is legal, and a new binding starts with
 * no claims. An input with a nonempty `queryKey` owns its identity and skips
 * both checks: a keyed step records no claim and checks none, so a claim
 * made before it still binds a later derived step (maintainer decision
 * 2026-10-23). An empty key is absent, as it is for a `DbClient` preload.
 *
 * A binding that compiles again whenever its reactive reads change (Vue,
 * Solid, Angular, and Svelte without a `DbClient`) compares no identity. It
 * accepts any query input, including one without a stable IR identity, and
 * its rows follow the current input: after a source swap under the same
 * Collection ID, every value it publishes holds only the new source's rows
 * (or none while it loads) and never the old ones,
 * and one query over two same-ID objects reads each of them.
 * A `DbClient` matches queries by identity hash, so a binding backed by one
 * follows the comparing law; that boundary has its own receiving witnesses.
 *
 * Rejection is observed at the adapter's native compile point. The driver
 * surfaces it as a throw from `mount*`, a rejected `setParam`, or a throw from
 * the next `current()` read. After a rejection, no later read exposes rows:
 * each `current()` throws or holds none, so a framework whose memo throws once
 * cannot fall back to the previous query's rows. Each driver releases any
 * native scope that a rejected mount acquired. A reactive driver rejects
 * after mount when its new input fails to compile, as when a re-render drops
 * `groupKeys()`. Vue's computed serves its previous value after it throws
 * once, so vue-db catches the error in a computed that does not throw, and
 * its readers show no rows for a rejected input; before that repair this
 * check failed there. A value a caller kept from an earlier read is not part
 * of this law (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-17). React unmounts a tree whose render throws, so its driver rethrows
 * on later reads. Preact keeps a component whose render throws mounted, so
 * its driver mounts the hook under an error boundary, as an application must
 * to recover, and rethrows on later reads. A Preact component without a
 * boundary is outside this cut. A `DbClient`-backed Svelte query also stays
 * mounted; the Svelte descriptor release oracle reads each of its fields
 * after a rejection.
 *
 * All current scenarios must pass. A future known bug needs an independently
 * approved exact failure signature; a whole-test waiver could hide another bug.
 */
import type {
  Collection,
  CollectionConfig,
  HealthNode,
  PooledLiveQueries,
} from '@tanstack/db'

/** Default row shape used by the base scenarios (a "person"). */
export interface Row {
  id: string
  name: string
  age: number
  team: string
}

/**
 * A realm-correct source collection plus sync-driven mutators. Generic over the
 * row type so relational scenarios (join, includes) can build differently-shaped
 * related collections; keyed by `id` in every case.
 */
export interface SourceHandle<T extends { id: string } = Row> {
  collection: Collection<any, any, any>
  insert: (row: T) => void
  /** Local mutation sources can return the transaction's borrowed originals. */
  update: (row: T) => void | {
    mutations: ReadonlyArray<{ original: unknown }>
  }
  remove: (row: T) => void
}

/**
 * A source whose readiness the scenario controls, for loading/eager/ready
 * transitions. Starts in `loading` (synced, not ready) so scenarios can `emit`
 * rows while still loading and then `markReady`.
 */
export interface DeferredSourceHandle<
  T extends { id: string } = Row,
> extends SourceHandle<T> {
  /** Write rows without marking ready — exercises the eager (visible-while-loading) path. */
  emit: (rows: ReadonlyArray<T>) => void
  /** Transition the source from `loading` to `ready`. */
  markReady: () => void
}

/**
 * An on-demand source whose Collection readiness lags behind its settled
 * subset demand, as a progressive Electric collection does during its full
 * sync. `syncMode` is `on-demand`. Rows written with `emit` are visible at once,
 * but each `loadSubset` request stays pending until `settle`. The Collection
 * stays `loading` until `markReady`.
 *
 * The readiness law (ARCHITECTURE.md law 10) makes the settled request, not
 * the source's `markReady`, the evidence that a query over this source is
 * initially ready. A binding that waits for `markReady` fails at `settle`.
 */
export interface LaggingSourceHandle<
  T extends { id: string } = Row,
> extends DeferredSourceHandle<T> {
  /** Whether a subset request is pending. */
  loadStarted: () => boolean
  /** Settle every pending subset request. */
  settle: () => void
  /** Settle the oldest request, leaving later requests pending. */
  settleNext: () => void
}

/** How a controlled source starts. */
export interface ControlledSourceOptions<T extends { id: string } = Row> {
  rows: ReadonlyArray<T>
  /**
   * `ready` and `loading` write `rows` first; `fails` calls `fail()` and
   * `crashes` throws, both in the first sync run.
   */
  start: `ready` | `loading` | `fails` | `crashes`
  syncMode: `eager` | `on-demand`
}

/** A source whose sync run a history drives (see `makeControlledSource`). */
export interface ControlledSourceHandle<
  T extends { id: string } = Row,
> extends SourceHandle<T> {
  /** Whether `startSyncImmediate` returned, or the error it threw. */
  startup: { returned: true } | { returned: false; error: unknown }
  /** The value a `fails` or `crashes` start fails with. */
  startupError: Error
  markReady: () => void
  /** Settle every pending on-demand subset request. */
  settle: () => void
  /** The sync run's `fail()`. */
  fail: (error: unknown) => void
  /** Reload into a run whose sync function throws `error`: a crash. */
  crash: (error: unknown) => Promise<void>
  reportError: (error: unknown) => void
  reportHealthy: (...error: [] | [unknown]) => void
}

/**
 * The subset of `@tanstack/db` query operators scenarios need, supplied by the
 * driver from the adapter's realm. Grows as engine scenarios are ported.
 */
export interface DbOps {
  eq: (a: any, b: any) => any
  gt: (a: any, b: any) => any
  count: (a: any) => any
  sum: (a: any) => any
  coalesce: (...args: Array<any>) => any
  groupKeys: (callback: (refs: any) => any) => any
  /** Build an optimistic action: onMutate applies optimistic state, mutationFn confirms. */
  createOptimisticAction: (config: {
    onMutate: (variables: any) => void
    mutationFn: (variables: any) => Promise<any>
  }) => (variables?: any) => {
    when: (state: 'settled') => Promise<any>
    /** Borrowed mutation snapshots must survive framework materialization. */
    mutations: ReadonlyArray<{ original: unknown }>
  }
}

/** Normalized, adapter-agnostic view of a live query's current result. */
export interface ConformanceResult {
  /** Array for list queries; a single row (or undefined) for `findOne`. */
  data: any
  /**
   * The keyed result map (disabled representation is declared by each driver).
   * Exposed so scenarios can
   * assert the granular map stays in sync with `data` — e.g. that stale keys
   * from a previous collection don't linger after a recompile.
   */
  state: ReadonlyMap<any, any> | undefined
  status: string
  isReady: boolean
  isLoadingError: boolean
  /** Local storage or an invariant broke: `status` is `crashed`. */
  isCrashed: boolean
  /** The data is shown and the health tree has a problem. */
  isSyncError: boolean
  isEnabled: boolean
  /**
   * The hook's health tree, read without normalization so scenarios can judge
   * object identity. `undefined` only for a disabled query.
   */
  health: HealthNode | undefined
}

/** A query-builder callback, e.g. `(q) => q.from({ items: source.collection })`. */
export type QueryBuild = (q: any) => any

/**
 * Every status field of a result, without its rows: `status`, the eight flags
 * the guides document beside it, and the health tree. A driver reads each
 * field from the hook as the hook gives it, and checks or repairs none, so a
 * missing or wrong field reaches the law that owns it.
 */
export type ConformanceStatusSurface = Pick<
  ConformanceResult,
  | `status`
  | `isReady`
  | `isLoadingError`
  | `isCrashed`
  | `isSyncError`
  | `isEnabled`
  | `health`
> & {
  isLoading: boolean
  isIdle: boolean
  isCleanedUp: boolean
}

/** A mounted live query under test. */
export interface LiveQueryHandle {
  current: () => ConformanceResult
  /**
   * Read the status fields without reading `data`. For a driver whose
   * `errorSurface` is `throw`, reading `data` throws for an error boundary,
   * but the hook's flags stay readable, and they must still tell a loading
   * error (`isLoadingError`) from a crash (`isCrashed`).
   */
  statusSurface: () => ConformanceStatusSurface
  /**
   * Read `state`, `collection` and then `data` as the hook gives them, with
   * no check. For a driver whose `errorSurface` is `throw`, reading `data`
   * can throw for an error boundary; that driver returns the thrown value as
   * `dataError`, beside the `state` and `collection` it read first.
   */
  rows: () => {
    data: unknown
    state: unknown
    collection: unknown
    dataError?: unknown
  }
  /** Public fallback visibility for a hook that suspends before initial readiness. */
  isSuspended?: () => boolean
  /** The live-query Collection currently backing this result. */
  collection: () => Collection<any, any, any> | null
  /** Let the framework scheduler + core sync settle, then resolve. */
  flush: () => Promise<void>
  /**
   * Run a state-mutating callback inside the framework's update scope, then
   * settle (React `act`, Vue `nextTick`, Svelte `flushSync`, Solid `flush`).
   * Needed when a mutation notifies synchronously, e.g. optimistic actions.
   */
  apply: (fn: () => void) => Promise<void>
  unmount: () => void
}

/**
 * A mounted query whose input parameter can change after mount, for
 * recompilation and disabled/enabled transitions. `setParam` re-renders with the
 * new value and settles.
 */
export interface ControllableHandle<P> extends LiveQueryHandle {
  /**
   * Rejects when the adapter rejects the reconfigured query input.
   * `observeNow` runs right after the input changes, before the framework
   * flushes anything: a synchronous read for a driver with
   * `synchronousReads`, and the committed rerender for a render-based one.
   * `observe` runs at the driver's `parameterObservationCut`.
   */
  setParam: (
    param: P,
    observe?: () => void,
    observeNow?: () => void,
  ) => Promise<void>
  /**
   * The `data` value the binding left published at the end of each
   * synchronous turn since mount, in order. Drivers record at their
   * framework's publication points (React and Preact commits, Vue pre-flushes,
   * Svelte pre-effects, Solid effects at its flush, Angular effects) through
   * `publication-log.ts`, which keeps the last value of each turn: a value
   * replaced within one turn is never painted. A law about what a swap may
   * show reads these, not only the value after `setParam` settles.
   */
  publications: () => ReadonlyArray<unknown>
  /**
   * The keyed `state` map's `[key, row]` entries at the same publication
   * points, or `null` for a turn whose binding had no map. A binding that
   * applies row changes to its map can show rows there that `data` never
   * holds.
   */
  statePublications: () => ReadonlyArray<unknown>
  /** The `status` the binding showed beside each published value. */
  statusPublications: () => ReadonlyArray<unknown>
}

/**
 * Shared live-query binding law: an enabled array query exposes row data from
 * its live-query Collection; `findOne` exposes one row or `undefined`. A
 * disabled callback has no live-query Collection, reports `disabled` status,
 * and exposes the adapter's declared `absent` or `empty-reactive` public result.
 *
 * Each adapter implements this driver through its real public hook. `flush`
 * defines the observation cut after framework updates and core sync settle.
 * The conformance oracles (`oracleProperty` registrations under
 * `packages/db/tests/conformance/`, registered by each framework's
 * `conformance-oracle` test file) observe public result data, state, and status. Framework
 * type inference and framework scheduler internals are outside this contract.
 * The result-shape oracle also reads raw data at parameterObservationCut via
 * setParam's observation callback. Shape follows the current query there;
 * this earlier cut does not require rows to be fresh before the final flush.
 */
export interface LiveQueryDriver {
  name: string
  /**
   * Native cut where setParam invokes its optional synchronous observation.
   * The callback reads the real handle; it runs before setParam's final settle.
   * Angular exposes synchronous Signal reads before effects, Vue nextTick,
   * Solid's flush, Svelte flushSync, and React/Preact a
   * committed synchronous rerender. These cuts are not interchangeable.
   */
  parameterObservationCut: string
  /**
   * Whether the hook's result can be read at any moment and shows the
   * binding's state then (signals, computed values and getters: Vue,
   * Svelte, Angular). A render-based hook (React, Preact) shows its last
   * render, so only its renders are reads. Solid 2 holds every signal write
   * until it flushes, so a read within one tick shows the last flush's state
   * and only reads after a flush are judged (decision by Kyle Mathews,
   * 2026-12-17).
   */
  synchronousReads: boolean
  /** Public disabled data/state policy, not inferred from observed output. */
  disabledRepresentation: `absent` | `empty-reactive`
  /** Operators from the adapter's `@tanstack/db` realm. */
  ops: DbOps
  /** Index constructors from the adapter's `@tanstack/db` realm. */
  indexTypes: {
    basic: NonNullable<CollectionConfig<Row>[`defaultIndexType`]>
    btree: NonNullable<CollectionConfig<Row>[`defaultIndexType`]>
  }
  /**
   * Create a realm-correct source collection + mutators, keyed by `id`. Pass
   * `collectionId` to create another source object under an existing ID.
   */
  makeSource: <T extends { id: string }>(
    initialData: ReadonlyArray<T>,
    collectionId?: string,
    options?: { rowUpdateMode?: `full` },
  ) => SourceHandle<T>
  /** Wrap a source value in the real host's observable container, when supported. */
  wrapSnapshotValue?: <T extends object>(value: T) => T
  /** Local-only sources return actual transactions; host proxies enter initially. */
  snapshotSourceUsesDraft?: boolean
  /**
   * The binding publishes live data rows: a `data` row it handed out keeps
   * following the current source row while its query stays mounted (Solid's
   * stable store rows, accepted design S2 of 2026-10-30). Other bindings'
   * data rows, and every binding's keyed `state` rows, keep the value they had
   * when published. Both are judged (maintainer decision, Kyle Mathews,
   * 2026-12-18).
   */
  publishesLiveRows?: boolean
  /** Create an on-demand source that lags behind its settled subset (keyed by `id`). */
  makeLaggingSource: <T extends { id: string }>() => LaggingSourceHandle<T>
  /**
   * Create a pre-built live-query collection to pass straight to the hook.
   * `startSync: false` yields a not-yet-syncing collection (isReady false).
   */
  makePrecreated: (
    build: QueryBuild,
    opts?: { startSync?: boolean; gcTime?: number },
  ) => { collection: Collection<any, any, any> }
  /**
   * Create a source whose lifecycle a history plays step by step through the
   * public sync contract (controlled-source.ts): it starts ready, loading,
   * failed or crashed, eagerly or on demand, then takes writes, `markReady`,
   * settled subset requests, `fail`, a crash, and the sync reports.
   */
  makeControlledSource: <T extends { id: string }>(
    options: ControlledSourceOptions<T>,
  ) => ControlledSourceHandle<T>
  /** Mount a live query from a query-builder callback. */
  mount: (build: QueryBuild) => LiveQueryHandle
  /**
   * Mount a live query whose input depends on a parameter that can change after
   * mount. `build` returns a query, or `null`/`undefined` to represent disabled.
   * With `pool` or `gcTime`, use the adapter's config form for a
   * parameterized query, passing exactly the options given.
   */
  mountControllable: <P>(
    build: (q: any, param: P) => any,
    initial: P,
    opts?: { pool?: PooledLiveQueries; gcTime?: number },
  ) => ControllableHandle<P>
  /**
   * Mount a controllable query in the config-object form whose `queryKey` is
   * `key(param)`, or none when that returns `undefined`. Every driver that
   * compares query identity supplies it; a reactive binding has no keys.
   */
  mountKeyedControllable?: <P>(
    build: (q: any, param: P) => any,
    key: (param: P) => ReadonlyArray<unknown> | undefined,
    initial: P,
  ) => ControllableHandle<P>
  /** Mount a pre-created collection passed directly to the hook. */
  mountCollection: (collection: Collection<any, any, any>) => LiveQueryHandle
  /** Mount via the config-object input form (`{ query: build, ...opts }`). */
  mountConfig: (
    build: QueryBuild,
    opts?: {
      gcTime?: number
      pool?: PooledLiveQueries
      queryKey?: ReadonlyArray<unknown>
    } & Pick<CollectionConfig<Row>, `autoIndex` | `defaultIndexType`>,
  ) => LiveQueryHandle
  /** Mount an explicitly-disabled query (adapter's own null/undefined form). */
  mountDisabled: () => LiveQueryHandle
  /**
   * Run `mount`, one of the mount functions above, and call `atSetup` with a
   * handle on the binding inside the framework's setup, right after the hook
   * returns and before the framework runs the binding's first effects, where
   * a component body reads it. A driver whose read after mount already
   * precedes those effects leaves this out.
   */
  /**
   * Run `update` inside one synchronous framework update, so the framework
   * reacts once to everything it changes (a synchronous run before Solid's
   * flush). A driver whose framework has no such scope leaves this out.
   */
  batch?: (update: () => void) => void
  /**
   * The adapter's rule for a read after a reactive input's query callback
   * throws: `last snapshot` when the status and flags keep showing the last
   * result the binding showed (Vue, Solid). Left out when reads throw the
   * rejection, as a render-based hook does.
   */
  rejectedInputReads?: `last snapshot`
  /**
   * The value the adapter may report a rejected input with besides the value
   * its query callback threw: `an Error caused by it` when the framework's
   * runtime wraps a thrown value that is not an Error in an Error whose
   * `cause` is exactly that value, and the adapter reports that Error (Solid:
   * solid-js 1.9 `castError` builds `new Error(typeof err === "string" ? err
   * : "Unknown error", { cause: err })`). Left out when every report is the
   * thrown value itself.
   */
  rejectionReport?: `the value or an Error caused by it`
  /**
   * `mountControllable` with nothing that reads the binding at mount (no
   * publication recorder), for a history whose first read follows a rejected
   * input. A driver whose rule keeps the last snapshot supplies it.
   */
  mountControllableUnread?: <P>(
    build: (q: any, param: P) => any,
    initial: P,
    opts?: { pool?: PooledLiveQueries; gcTime?: number },
  ) => ControllableHandle<P>
  mountWithSetupRead?: <H extends LiveQueryHandle>(
    mount: () => H,
    atSetup: (handle: LiveQueryHandle) => void,
  ) => H
  /**
   * Whether the binding compares query identity to decide when to compile
   * again (see the opening query-identity law). The driver declares the
   * adapter's documented policy for the inputs it mounts; the conformance
   * oracles do not infer it from observed output. Svelte compares identity for client-backed queries; the driver declares
   * this per input mode rather than per framework.
   */
  comparesQueryIdentity: boolean
  /** No active waivers. Kept empty in drivers to make this boundary explicit. */
  limits?: ReadonlyArray<never>
  /**
   * How the adapter surfaces a query error (the status oracle's rows law):
   * - `flag` (default): a readable `isLoadingError`/`status === 'error'` on the result.
   * - `throw`: reading the errored result throws, for a framework error boundary
   *   to catch (e.g. Solid's `<Errored>` boundary).
   */
  errorSurface?: `flag` | `throw`
  features?: {
    serverSnapshot?: boolean
    suspense?: boolean
    /** A successful return is the initial-readiness observation; pending reads expose a fallback. */
    suspendsUntilReady?: boolean
    /**
     * Public sharing policy: queries whose config passes `pooledLiveQueries`
     * and that filter only by `eq` on one source share one source subscription
     * per filtered field set, instead of one each. Every other query has a
     * subscription of its own: pooling is opt-in per query.
     */
    pooledEqFilters?: boolean
  }
}
