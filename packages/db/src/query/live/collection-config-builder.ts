import { D2, normalizeWindowCount, output } from '@tanstack/db-ivm'
import { compileCollectionQuery } from '../compiler/index.js'
import {
  LoadSubsetOperationAbortedError,
  MissingAliasInputsError,
  SetWindowFindOneLimitError,
  SetWindowReentrancyError,
  SetWindowRequiresOrderByError,
} from '../../errors.js'
import {
  getActivePublicationContext,
  withPublicationContext,
} from '../../scheduler.js'
import { getActiveTransaction } from '../../transactions.js'
import { createDeferred, resolveOnAbort } from '../../deferred.js'
import { deepEquals } from '../../utils.js'
import { runAllCallbacks } from '../../utils/callbacks.js'
import { normalizeError } from '../../utils/error.js'
import { createSourceRecord } from '../../utils/source-record.js'
import { codedMessage, devBuild } from '../../error-message.js'
import { collectSourceRefs } from '../ir.js'
import { findProblems } from '../../collection/health-tree.js'
import { isFailedStatus } from '../../live-query-primitives.js'
import { reducePublicKeys } from './public-key-reduction.js'
import { CollectionSubscriber } from './collection-subscriber.js'
import { getBuilderFromConfig } from './collection-registry.js'
import { LIVE_QUERY_INTERNAL } from './internal.js'
import { scheduleQueryGraphRun } from './graph-scheduler.js'
import { hasPendingJoinedWork as hasPendingJoinedSourceWork } from './on-demand-runtime.js'
import {
  buildQueryFromConfig,
  extractCollectionFromSource,
  extractCollectionSources,
  extractCollectionsFromQuery,
  sourcePermitsInitialReadiness,
} from './utils.js'
import type { LiveQueryInternalUtils } from './internal.js'
import type { IncludesRuntime } from './includes-runtime.js'
import type { BucketFacadeAdapter } from './bucket-facade-adapter.js'
import type {
  ValueResolver,
  materializeCompilation,
} from './materialized-pipeline.js'
import type { WindowOptions } from '../compiler/index.js'
import type { SchedulerContextId } from '../../scheduler.js'
import type { CollectionSubscription } from '../../collection/subscription.js'
import type { RootStreamBuilder } from '@tanstack/db-ivm'
import type { OrderByOptimizationInfo } from '../compiler/order-by.js'
import type { Collection } from '../../collection/index.js'
import type { HealthSource } from '../../collection/health-tree.js'
import type {
  CollectionConfigSingleRowOption,
  CollectionDependent,
  HealthNode,
  KeyedStream,
  ResultStream,
  StringCollationConfig,
  SyncConfig,
  UtilsRecord,
} from '../../types.js'
import type { Context, GetResult } from '../builder/types.js'
import type { BasicExpression, QueryIR } from '../ir.js'
import type { LazyCollectionCallbacks } from '../compiler/joins.js'
import type { Deferred } from '../../deferred.js'
import type {
  Changes,
  FullSyncState,
  LiveQueryCollectionConfig,
  SyncState,
} from './types.js'
import type { AllCollectionEvents } from '../../collection/events.js'

/** Preserve findOne's structural errors without duplicating numeric policy. */
function requireFixedWindowCount(
  value: number | null | undefined,
  expected: number,
  nullValue: number,
  Rejection: new () => Error,
): void {
  try {
    if (
      value === undefined ||
      (normalizeWindowCount(value) ?? nullValue) === expected
    )
      return
  } catch {
    // Numeric rejection uses the query-shape error below.
  }
  throw new Rejection()
}

export type LiveQueryCollectionUtils = UtilsRecord & {
  /** Most recent subset-load failure observed by this live query. */
  readonly lastSubsetError: unknown | undefined
  /**
   * Sets the offset and limit of the query's window, its ordered view. A
   * windowed query has an `orderBy`. A `findOne` keeps its compiled limit (1,
   * or 0 for `.limit(0).findOne()`); an ordered `findOne` has a movable window,
   * and an unordered one is a fixed one-row result that accepts only its
   * compiled limit at offset 0.
   *
   * Omitted fields inherit the requested window. SQL NULL resets offset to zero
   * or limit to unlimited. Numeric values use PostgreSQL bigint conversion.
   * Existing query-shape and reentrancy guards retain their error precedence.
   *
   * @throws `SetWindowRequiresOrderByError` if the query is neither windowed
   * nor a `findOne`, or an unordered `findOne` would move its offset.
   * @throws `SetWindowFindOneLimitError` if a `findOne` would change its limit.
   * @throws `SetWindowReentrancyError` during synchronous graph or source work.
   * @throws RangeError if numeric conversion rejects either bound and the structural guards pass.
   * @returns `true` if no subset loading was triggered, or `Promise<void>` that resolves when the subset has been loaded
   */
  setWindow: (options: WindowOptions) => true | Promise<void>
  /**
   * Gets the current window (offset and limit) for an ordered query.
   *
   * @returns The current window settings, or `undefined` if the query is not windowed
   */
  getWindow: () => { offset: number; limit: number } | undefined
}

// Global counter for auto-generated collection IDs
let liveQueryCollectionCounter = 0

type SyncMethods<TResult extends object> = Parameters<
  SyncConfig<TResult>[`sync`]
>[0]

// One compiled base pipeline. Cells stay independently optional while
// compiling; cleanup empties this same array instead of replacing it.
type BasePipelineCache = Partial<CompiledBasePipeline>

/** After maybeCompileBasePipeline, the graph, inputs and pipeline exist. */
type CompiledBasePipeline = [
  graph: D2,
  inputs: Record<string, RootStreamBuilder<unknown>>,
  pipeline: ResultStream,
  sourceWhereClauses?: Map<string, BasicExpression<boolean>>,
  resolve?: ValueResolver,
  facades?: ReturnType<typeof materializeCompilation>[`facades`],
  includesRuntime?: IncludesRuntime,
]

export class CollectionConfigBuilder<
  TContext extends Context,
  TResult extends object = GetResult<TContext>,
> {
  private readonly id: string
  readonly query: QueryIR
  private readonly collections: Record<string, Collection<any, any, any>>
  private readonly collectionSources: ReturnType<
    typeof extractCollectionSources
  >

  // WeakMap to store the keys of the results
  // so that we can retrieve them in the getKey function
  private readonly resultKeys = new WeakMap<object, unknown>()

  // WeakMap to store the orderBy index for each result
  private readonly orderByIndices = new WeakMap<object, string>()

  private readonly compare?: (val1: TResult, val2: TResult) => number
  private readonly compareOptions: StringCollationConfig
  readonly queryCompareOptions: StringCollationConfig

  private isGraphRunning = false
  private graphInputRevision = 0

  // Current sync run state (set when sync starts, cleared when it stops)
  // Public for testing purposes (CollectionConfigBuilder is internal, not public API)
  public currentSyncConfig:
    Parameters<SyncConfig<TResult>[`sync`]>[0] | undefined
  public currentSyncState: FullSyncState | undefined

  // What ended this sync run's first load, which decides what recovers it
  // (R9): only a failure of `sources` recovers with them. A failed `request`,
  // or a `final` source cleanup under the query, waits for the query's own
  // reload. A crash ends the sync run itself.
  private failedRun: `sources` | `request` | `final` | undefined
  // All callers waiting on this run's sources join the same recovery (R9).
  private recovery?: { waiting: AbortController; run?: Promise<void> }
  private lastSubsetError: unknown | undefined
  // The query's own reload: its new run publishes nothing until its graph
  // result is complete (law 9), then commits that result as the snapshot
  // that replaces the kept rows and completes the reload.
  private reloadSnapshotPending = false

  // Reference to the live query collection for error state transitions
  public liveQueryCollection?: Collection<TResult, any, any>
  private dependentEntry: CollectionDependent | undefined

  /**
   * Reload each source with an error anywhere in its tree, then this query if
   * its own node shows an error. A nested live query passes the reload down the
   * same way. A source's reload keeps this query's status until it commits.
   * The caller supplies its Collection even before its first sync run,
   * when this builder has yet to receive it through the sync config.
   */
  async reload(query: NonNullable<this[`liveQueryCollection`]>): Promise<void> {
    // A crashed query rejects without touching its sources.
    if (query.status === `crashed`) return query._sync.reload()
    const failed = this.collectionSources
      .map(({ collection }) => collection)
      .filter(
        (collection, index, all) =>
          all.indexOf(collection) === index && hasError(collection.health),
      )
    // Only a query that was not running starts: a cleanup that ends it during
    // the reload cancels the reload, as the app ended it.
    const ended = query.status === `idle` || query.status === `cleaned-up`
    // Capture the query's reload before starting the source reloads (R9).
    // A source can keep retrying after the joined query settles (R7).
    const inFlight = query._lifecycle.reloading
      ? query._lifecycle.beginReload()
      : undefined
    const reloads = Promise.all(failed.map((collection) => collection.reload()))
    if (inFlight) {
      void reloads.catch(() => undefined)
      return inFlight
    }
    if (ended) {
      await reloads
      return query.preload()
    }
    // A report can clear a stopped source's error before its retry settles.
    // Stop waiting for the sources as soon as the query starts its recovery.
    // Racing the outcomes would let a later source failure win while the
    // query still waits for another input.
    this.recovery ??= { waiting: new AbortController() }
    const recovery = this.recovery
    await resolveOnAbort(reloads, recovery.waiting.signal)
    if (recovery.run) return recovery.run
    // The query reloads itself after its sources when its own node shows an
    // error (a failed first load or a request error); a reload of it already
    // in flight settles with that run.
    if (query._lifecycle.problems.error || query._lifecycle.reloading)
      await query._sync.reload()
  }

  /** This live query as its sources' `subscribers` list it. */
  dependent(): CollectionDependent | undefined {
    const collection = this.liveQueryCollection
    if (!collection) return undefined
    return (this.dependentEntry ??= {
      kind: `live-query`,
      collection,
      get active() {
        return collection.subscribers.length > 0
      },
      end: () => collection.cleanup({ dependents: true }),
    })
  }

  /**
   * Whether this live-query Collection had a subscriber or a preload in its
   * current sync run. Until then it reads its source Collections without
   * starting provider work.
   */
  hasSubscriberOrPreload(): boolean {
    // A builder driven without its Collection, as its own tests do, has no
    // subscriber state to defer on.
    return this.liveQueryCollection?._hasSubscriberOrPreload() ?? true
  }

  private windowFn: ((options: WindowOptions) => void) | undefined
  private readonly initialWindow:
    { offset: number; limit: number | null } | undefined
  private currentWindow: { offset: number; limit: number | null } | undefined
  private settledWindow: { offset: number; limit: number | null } | undefined
  private activeWindowOperation:
    { generation: number; error?: Error } | undefined

  private maybeRunGraphFn: (() => void) | undefined
  private loadMoreFn: (() => void) | undefined
  private readonly builderDependencies = new Set<
    CollectionConfigBuilder<any, any>
  >()

  private basePipeline: BasePipelineCache = []

  get sourceWhereClausesCache():
    Map<string, BasicExpression<boolean>> | undefined {
    return this.basePipeline[3]
  }
  private readonly includeSourceIds = new Set<string>()

  // Map of opaque source ID to subscription
  readonly subscriptions = createSourceRecord<CollectionSubscription>()
  // Map of opaque source ID to demand callbacks for that lazy source
  lazySourcesCallbacks = createSourceRecord<LazyCollectionCallbacks>()
  // Set of opaque source IDs that are lazy (don't load initial state)
  readonly lazySources = new Set<string>()
  private readonly activeDemands = new Map<
    string,
    {
      generation: number
      settled: boolean
      participant?: Deferred<void>
    }
  >()
  private demandGeneration = 0
  private readonly pendingOrderedLoads = new Set<Promise<unknown>>()
  private orderedLoadFailed = false
  // Source replay cannot settle a failed imperative window operation.
  private windowFailed = false
  private syncRunGeneration = 0
  private windowOperationGeneration = 0
  // Counts setWindow calls, deferred or not. A separate count from window
  // operations, so a deferred call does not drop the settlement of a move
  // that already applied.
  private windowRequestGeneration = 0
  // The newest call's settlement. An older call that a newer one superseded
  // resolves only once it settles, so an awaited call reflects the window
  // that won. A superseded call that fails still rejects with its own error.
  private latestWindowRequest: Promise<void> | undefined
  // Map of lexical source IDs to optimizable ORDER BY state
  optimizableOrderByCollections = createSourceRecord<OrderByOptimizationInfo>()

  constructor(
    private readonly config: LiveQueryCollectionConfig<TContext, TResult>,
  ) {
    // Generate a unique ID if not provided
    this.id = config.id || `live-query-${++liveQueryCollectionCounter}`

    this.query = buildQueryFromConfig({
      query: config.query,
      requireObjectResult: true,
    })
    // Authored BaseQueryBuilder instances can carry raw IR counts. Reporting
    // and later partial moves use the same converted window as compilation.
    const limit = normalizeWindowCount(this.query.limit) ?? null
    this.initialWindow =
      this.query.orderBy?.length || this.query.singleResult
        ? {
            offset: normalizeWindowCount(this.query.offset) ?? 0,
            limit: this.query.singleResult ? Math.min(limit ?? 1, 1) : limit,
          }
        : undefined
    this.settledWindow = this.initialWindow
    this.collections = extractCollectionsFromQuery(this.query)
    this.collectionSources = extractCollectionSources(this.query)
    collectSourceRefs(this.query, this.includeSourceIds)

    // Create compare function for ordering if the query has orderBy
    if (this.query.orderBy && this.query.orderBy.length > 0) {
      this.compare = createOrderByComparator<TResult>(this.orderByIndices)
    }

    // Query ordering inherits from the leading source. The live-query Collection
    // may independently override the collation it exposes to downstream queries.
    this.queryCompareOptions = extractCollectionFromSource(
      this.query,
    ).compareOptions
    this.compareOptions =
      this.config.defaultStringCollation ?? this.queryCompareOptions

    // Compile the base pipeline once initially
    // This is done to ensure that any errors are thrown immediately and synchronously
    this.compileBasePipeline()
  }

  /** Direct lexical source Collections, including joins, unions, and includes. */
  getSourceCollections(): ReadonlyArray<Collection<any, any, any>> {
    return this.collectionSources.map(({ collection }) => collection)
  }

  /**
   * Recursively checks if a query or any of its subqueries contains joins
   */
  private hasJoins(query: QueryIR): boolean {
    // Check if this query has joins
    if (query.join && query.join.length > 0) {
      return true
    }

    // Recursively check subqueries in the from clause
    if (query.from.type === `queryRef`) {
      if (this.hasJoins(query.from.query)) {
        return true
      }
    } else if (query.from.type === `unionFrom`) {
      for (const source of query.from.sources) {
        if (source.type === `queryRef` && this.hasJoins(source.query)) {
          return true
        }
      }
    } else if (query.from.type === `unionAll`) {
      for (const branch of query.from.queries) {
        if (this.hasJoins(branch)) {
          return true
        }
      }
    }

    return false
  }

  getConfig(): CollectionConfigSingleRowOption<TResult> & {
    utils: LiveQueryCollectionUtils
  } {
    const builder = this
    return {
      id: this.id,
      getKey:
        this.config.getKey ||
        ((item: any) =>
          (this.resultKeys.get(item) ?? item.$key) as string | number),
      sync: this.getSyncConfig(),
      compare: this.compare,
      defaultStringCollation: this.compareOptions,
      gcTime: this.config.gcTime ?? 5000, // 5 seconds by default for live queries
      autoIndex: this.config.autoIndex,
      defaultIndexType: this.config.defaultIndexType,
      schema: this.config.schema,
      onInsert: this.config.onInsert,
      onUpdate: this.config.onUpdate,
      onDelete: this.config.onDelete,
      startSync: this.config.startSync,
      singleResult: this.query.singleResult,
      utils: {
        get lastSubsetError() {
          return builder.lastSubsetError
        },
        setWindow: this.setWindow.bind(this),
        getWindow: this.getWindow.bind(this),
      },
    }
  }

  setWindow(options: WindowOptions): true | Promise<void> {
    const windowFn = this.windowFn
    if (!windowFn) {
      throw new SetWindowRequiresOrderByError()
    }
    // A findOne keeps its compiled limit, and only an ordered one moves.
    if (this.query.singleResult) {
      if (!this.query.orderBy?.length)
        requireFixedWindowCount(
          options.offset,
          0,
          0,
          SetWindowRequiresOrderByError,
        )
      requireFixedWindowCount(
        options.limit,
        this.initialWindow!.limit!,
        Infinity,
        SetWindowFindOneLimitError,
      )
    }
    if (
      this.activeWindowOperation ||
      this.isGraphRunning ||
      Object.values(this.optimizableOrderByCollections).some((info) =>
        info.isRequesting?.(),
      )
    ) {
      throw new SetWindowReentrancyError()
    }

    // Keep caller-owned objects out of the long-lived query state. A caller may
    // reuse and mutate its options object after this operation settles.
    // An admitted window belongs to this query. Its settled baseline is
    // initialized with the compiled window and restored across cleanup.
    const baseWindow = this.currentWindow ?? this.settledWindow!
    const { offset = baseWindow.offset, limit = baseWindow.limit } = options
    const requestedWindow = {
      offset: normalizeWindowCount(offset) ?? 0,
      limit: normalizeWindowCount(limit) ?? null,
    }
    const request = ++this.windowRequestGeneration
    const sourceRecovery = this.pendingSourceRecovery()
    if (
      sourceRecovery ||
      (this.currentSyncState &&
        (getActivePublicationContext() !== undefined ||
          getActiveTransaction() !== undefined))
    ) {
      const syncRunGeneration = this.syncRunGeneration
      const syncRuns = this.syncRuns()
      // Retain accepted bounds so another partial call inherits this request.
      // getWindow still reports the last settled window.
      this.currentWindow = requestedWindow
      const resume = async (): Promise<void> => {
        try {
          // Awaiting an absent replay lets the enclosing synchronous publication
          // or transaction drain before the operation tracks its graph work.
          let recovery = sourceRecovery
          do {
            try {
              await recovery
            } catch (error) {
              // A discarded replay did not fail. Keep the original source-run
              // identity across replacement replays when judging its AbortError.
              if (
                !(error instanceof LoadSubsetOperationAbortedError) ||
                syncRuns !== this.syncRuns()
              )
                throw error
            }
            if (syncRunGeneration !== this.syncRunGeneration)
              throw new LoadSubsetOperationAbortedError()
            recovery = this.pendingSourceRecovery()
          } while (recovery)
          // A newer call wins, even if this deferred one resumes after it.
          if (request !== this.windowRequestGeneration) {
            await this.latestWindowRequest
            return
          }
          const settlement = this.setWindow(requestedWindow)
          // Older operations follow this entire deferred request, including
          // the ordinary operation that now applies it.
          this.latestWindowRequest = deferred
          await settlement
        } catch (error) {
          if (
            syncRunGeneration === this.syncRunGeneration &&
            request === this.windowRequestGeneration
          )
            this.currentWindow = this.settledWindow
          throw error
        }
      }
      const deferred = resume()
      return (this.latestWindowRequest = deferred)
    }
    if (this.hasFailedSourceRecovery()) {
      this.currentWindow = this.settledWindow
      // A failed replacement reaches the builder only through
      // recordSubsetError, which lastSubsetError keeps for this sync run. A
      // sync restart discards its subscriptions and clears that error.
      return (this.latestWindowRequest = Promise.reject(this.lastSubsetError!))
    }
    const windowOperationGeneration = ++this.windowOperationGeneration
    const loadOperation =
      this.liveQueryCollection?._sync.beginLoadSubsetOperation()
    // Earlier ordered work can still withhold this window's publication.
    for (const pending of this.pendingOrderedLoads) {
      this.trackSubsetLoadOperationPromise(pending)
    }
    for (const info of Object.values(this.optimizableOrderByCollections)) {
      for (const sourceId of info.joinedFilterSourceIds ?? []) {
        for (const plan of this.lazySourcesCallbacks[sourceId]?.plans ?? []) {
          const participant = this.activeDemands.get(plan.id)?.participant
          if (participant?.isPending()) {
            this.trackSubsetLoadOperationPromise(participant.promise)
          }
        }
      }
    }
    const operation: {
      generation: number
      error?: Error
    } = { generation: windowOperationGeneration }
    this.activeWindowOperation = operation
    this.windowFailed = false
    this.orderedLoadFailed = false
    try {
      // The window and all source work it causes form one synchronous
      // publication. This makes operation tracking see requests scheduled by
      // the graph rather than declaring the window settled too early.
      this.currentWindow = requestedWindow
      withPublicationContext(() => {
        windowFn(requestedWindow)
        this.maybeRunGraphFn?.()
      })
      if (operation.error) throw operation.error
    } catch (error) {
      if (windowOperationGeneration === this.windowOperationGeneration) {
        this.windowFailed = true
        this.currentWindow = this.settledWindow
        // Older windows follow this verdict even though this call throws.
        this.latestWindowRequest = Promise.reject(error)
        void this.latestWindowRequest.catch(() => undefined)
      }
      loadOperation!.cancel()
      throw error
    } finally {
      this.activeWindowOperation = undefined
    }

    const settlement = loadOperation?.wait() ?? true
    if (settlement === true) {
      this.settledWindow = requestedWindow
      this.latestWindowRequest = undefined
      return true
    }
    return (this.latestWindowRequest = settlement.then(
      () => {
        if (windowOperationGeneration === this.windowOperationGeneration) {
          this.settledWindow = requestedWindow
        }
        return request === this.windowRequestGeneration
          ? undefined
          : this.latestWindowRequest
      },
      (error) => {
        if (windowOperationGeneration === this.windowOperationGeneration) {
          this.windowFailed = true
          if (request === this.windowRequestGeneration)
            this.currentWindow = this.settledWindow
        }
        throw error
      },
    ))
  }

  getWindow(): { offset: number; limit: number } | undefined {
    // A windowed query or an ordered findOne returns its window. An unordered
    // findOne returns its fixed result: offset 0 and its compiled limit.
    // The compiler registers a top-K window exactly when the query has a
    // settled window: an order or a findOne. An unbounded limit is Infinity.
    const window = this.settledWindow
    return window && { ...window, limit: window.limit ?? Infinity }
  }

  isLazySource(sourceId: string): boolean {
    return this.lazySources.has(sourceId)
  }

  beginDemand(planId: string, pending = false): number {
    const generation = ++this.demandGeneration
    const previous = this.activeDemands.get(planId)
    const participant = pending ? createDeferred<void>() : undefined
    if (participant) {
      void participant.promise.catch(() => {})
      this.trackSubsetLoadOperationPromise(participant.promise)
    }
    this.activeDemands.set(planId, {
      generation,
      settled: false,
      participant,
    })
    previous?.participant?.resolve()
    return generation
  }

  /** The source aliases of this query, in query order, for its health tree. */
  healthSources(): ReadonlyArray<HealthSource> {
    return this.collectionSources.map(({ sourceId, alias, collection }) => ({
      id: sourceId,
      alias,
      collection,
      ...(this.includeSourceIds.has(sourceId)
        ? { kind: `include` as const }
        : {}),
    }))
  }

  settleDemand(planId: string, generation: number): void {
    const demand = this.activeDemands.get(planId)
    if (!demand || demand.generation !== generation || demand.settled) return
    demand.settled = true
    try {
      this.maybeRunGraphFn?.()
      demand.participant?.resolve()
    } catch (error) {
      demand.participant?.reject(error)
      throw error
    }
  }

  hasPendingJoinedWork(joinedSourceId: string): boolean {
    return hasPendingJoinedSourceWork(
      joinedSourceId,
      this.lazySourcesCallbacks,
      this.subscriptions,
      (planId) => this.activeDemands.get(planId)?.settled === false,
    )
  }

  failDemand(
    subscription: CollectionSubscription,
    collection: Collection,
    planId: string,
    generation: number,
    error: unknown,
  ): void {
    const demand = this.activeDemands.get(planId)
    if (!demand || demand.generation !== generation) return
    const normalized = this.recordSubsetError(error)
    demand.participant?.reject(normalized)
    if (this.liveQueryCollection?._lifecycle.status === `ready`) {
      // The failure settles the demand: the request errors of its keys show
      // it, and ordered work must not wait for a load that already ended.
      // Output held for this demand publishes now, unless a replay of this
      // source still holds publication: the failure then holds this
      // subscription's publication too. Neither sibling settlement nor
      // retirement of its failed demand may publish without these rows.
      demand.settled = true
      if (
        this.collectionSources.some(
          (source) =>
            source.collection === collection &&
            this.subscriptions[source.sourceId]?.hasPendingTruncateReplacement,
        )
      )
        subscription.failReplacement(normalized)
      this.maybeRunGraphFn?.()
      return
    }
    this.failQuery(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Subset demand '${planId}' failed: ${normalized.message}`
        : codedMessage(228, { planId, cause: normalized.message }),
      normalized,
    )
  }

  recordSubsetError(error: unknown, fatalBeforeReady = false): Error {
    const normalized = normalizeError(error)
    this.lastSubsetError = normalized
    if (this.activeWindowOperation) {
      this.activeWindowOperation.error = normalized
      // A synchronous adapter failure can arrive before it returns a promise
      // for the ordered-load tracker. Keep any private graph changes hidden.
      this.orderedLoadFailed = true
    }
    if (fatalBeforeReady) {
      this.failQuery(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Initial subset load failed: ${normalized.message}`
          : codedMessage(229, { cause: normalized.message }),
        normalized,
      )
    }
    return normalized
  }

  trackSubsetLoadPromise(promise: Promise<unknown>): void {
    this.liveQueryCollection!._sync.trackLoadPromise(promise)
  }

  trackSubsetLoadOperationPromise(promise: Promise<unknown>): void {
    this.liveQueryCollection!._sync.trackLoadSubsetOperationPromise(promise)
  }

  hasActiveWindowOperation(): boolean {
    return this.activeWindowOperation !== undefined
  }

  getActiveWindowOperationGeneration(): number | undefined {
    return this.activeWindowOperation?.generation
  }

  scheduleGraphRunIfSyncRunCurrent(syncRunGeneration: number): void {
    if (
      syncRunGeneration !== this.syncRunGeneration ||
      !this.currentSyncConfig ||
      !this.currentSyncState
    ) {
      return
    }
    this.scheduleGraphRun()
  }

  trackOrderedLoadPromise(
    promise: Promise<unknown>,
    holdPublication = false,
  ): void {
    // Hold the last complete public snapshot during an initial load or an
    // imperative window move. Source changes that arrive during the move join
    // its private graph state and publish with the completed replacement.
    if (
      !holdPublication &&
      !this.activeWindowOperation &&
      this.liveQueryCollection?._lifecycle.inFirstLoad !== true &&
      this.pendingOrderedLoads.size === 0
    ) {
      return
    }
    const syncRunGeneration = this.syncRunGeneration
    if (this.pendingOrderedLoads.size === 0) this.orderedLoadFailed = false
    this.pendingOrderedLoads.add(promise)
    const finish = (succeeded: boolean) => {
      // Admission precedes mutation: cleanup retires this sync run's participants.
      if (
        syncRunGeneration !== this.syncRunGeneration ||
        !this.pendingOrderedLoads.delete(promise)
      ) {
        return
      }
      if (!succeeded) this.orderedLoadFailed = true
      if (!this.orderedLoadFailed && this.pendingOrderedLoads.size === 0) {
        // The ordered chain already drove its source graph to quiescence.
        // Flush the retained result without invoking the source loaders again.
        this.scheduleGraphRun()
      }
    }
    void promise.then(
      () => finish(true),
      () => finish(false),
    )
  }

  retireDemand(planId: string): void {
    const demand = this.activeDemands.get(planId)
    this.activeDemands.delete(planId)
    demand?.participant?.resolve()
  }

  /** A root load of an eager source failed. */
  failRootLoad(sourceId: string, error: Error): void {
    this.reportFailedRequest(`root:${sourceId}`, [error])
  }

  /** A later root load of the source succeeded. */
  settleRootLoad(sourceId: string): void {
    this.clearFailedRequest(`root:${sourceId}`)
  }

  /** A source's truncate replay loaded the query's demand again. */
  settleReplayedRequests(sourceId: string): void {
    this.settleRootLoad(sourceId)
    this.clearFailedRequest(`replay:${sourceId}`)
  }

  /**
   * A source's truncate replay could not load the query's data again: each
   * of its failures, in failure order. Before the first ready the earliest
   * fails the query.
   */
  failReplay(sourceId: string, errors: Array<Error>): void {
    if (this.reportFailedRequest(`replay:${sourceId}`, errors)) return
    this.failQuery(errors[0]!.message, errors[0])
  }

  // After the first ready, a failed load is a request error on this query's
  // node. It clears when the failed request settles later or is released.
  reportFailedRequest(key: string, errors: Array<Error>): boolean {
    const lifecycle = this.liveQueryCollection?._lifecycle
    if (lifecycle?.status !== `ready`) return false
    lifecycle.reportRequestError(key, errors)
    return true
  }

  /** A request settled later, or the query no longer needs its data. */
  clearFailedRequest(key: string): void {
    this.liveQueryCollection?._lifecycle.clearRequestError(key)
  }

  /** This query's sync run and its sources' sync runs. */
  private syncRuns(): string {
    return [
      this.syncRunGeneration,
      ...this.collectionSources.map(({ collection }) =>
        collection._sync.getSyncRunGeneration(),
      ),
    ].join()
  }

  /** Replays of other subscriptions to a source's collection that still load. */
  siblingReplays(
    collection: Collection,
    sourceId: string,
  ): Promise<unknown> | undefined {
    const pending = this.collectionSources.flatMap((source) => {
      const subscription = this.subscriptions[source.sourceId]
      // A replay whose completion already settled cannot be waited on.
      return source.sourceId !== sourceId &&
        source.collection === collection &&
        subscription?.hasTruncateReplayWork &&
        subscription.pendingTruncateReplacement
        ? [subscription.pendingTruncateReplacement]
        : []
    })
    return pending.length > 0 ? Promise.allSettled(pending) : undefined
  }

  hasPendingSourceRecovery(): boolean {
    return Object.values(this.subscriptions).some(
      (subscription) => subscription.hasPendingTruncateReplacement,
    )
  }

  private pendingSourceRecovery(): Promise<void> | undefined {
    const pending = Object.values(this.subscriptions).flatMap((subscription) =>
      subscription.pendingTruncateReplacement
        ? [subscription.pendingTruncateReplacement]
        : [],
    )
    return pending.length > 0
      ? Promise.all(pending).then(() => undefined)
      : undefined
  }

  private hasFailedSourceRecovery(): boolean {
    return Object.values(this.subscriptions).some(
      (subscription) => subscription.hasFailedTruncateReplacement,
    )
  }

  getSyncRunGeneration(): number {
    return this.syncRunGeneration
  }

  advanceGraphInputRevision(): void {
    this.graphInputRevision++
  }

  getGraphInputRevision(): number {
    return this.graphInputRevision
  }

  // Every graph turn checks ordered demand after D2 reaches a checkpoint.
  // The source loader owns the fixed-point latches that prevent repeat requests.
  maybeRunGraph() {
    if (this.isGraphRunning) {
      // no nested runs of the graph
      // which is possible if a loader synchronously sends more source rows
      return
    }

    // Should only be called when sync is active
    if (!this.currentSyncConfig || !this.currentSyncState) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `maybeRunGraph called without active sync run. This should not happen.`
          : codedMessage(148),
      )
    }

    this.isGraphRunning = true

    try {
      const syncRunGeneration = this.syncRunGeneration
      const config = this.currentSyncConfig
      const { begin, commit } = config
      const syncState = this.currentSyncState
      const isCurrentSyncRun = () =>
        syncRunGeneration === this.syncRunGeneration &&
        this.currentSyncConfig === config &&
        this.currentSyncState === syncState

      // A query whose first load failed publishes nothing, but its graph still
      // turns source changes into lazy demand: a parent added or removed then
      // creates or releases the child demand a restart acquires. A crashed
      // query runs no graph. syncFn sets the live query before any sync state
      // exists, so it is always defined here.
      const demandOnly = this.failedRun !== undefined
      if (
        demandOnly &&
        this.liveQueryCollection!._lifecycle.status !== `error`
      ) {
        return
      }

      // Always run the graph if subscribed (eager execution)
      if (syncState.subscribedToAllCollections) {
        let checkedLoaders = false
        while (syncState.graph.pendingWork() || !checkedLoaders) {
          if (syncState.graph.pendingWork()) {
            try {
              syncState.graph.run()
            } catch (error) {
              // A first load that already failed in this run reported its
              // error.
              if (
                isCurrentSyncRun() &&
                this.liveQueryCollection?._lifecycle.stoppedThisRun !== true
              ) {
                this.crashQuery(
                  devBuild() && process.env.NODE_ENV !== `production`
                    ? `Live query graph failed`
                    : codedMessage(212),
                  error,
                )
              }
              throw error
            }
            if (!isCurrentSyncRun()) return
          }
          if (demandOnly) return
          // A synchronous loader can write while this graph run is active.
          // Process that input before publishing, even if this turn began empty.
          this.loadMoreFn?.()
          if (!isCurrentSyncRun()) return
          checkedLoaders = true
        }

        // Publish only after every operator has reached quiescence. A source
        // change can reach sibling materializations in different graph steps;
        // flushing between those steps would expose a mixed root snapshot.
        syncState.flushPendingChanges?.()
        if (!isCurrentSyncRun()) return

        // On the initial run, we may need to do an empty commit to ensure that
        // the collection is initialized. A reload's run commits its snapshot
        // instead.
        if (syncState.messagesCount === 0 && !this.reloadSnapshotPending) {
          begin()
          commit()
        }

        // After graph processing completes, check if we should mark ready.
        // This is the canonical place to transition to ready state because:
        // 1. All data has been processed through the graph
        // 2. All source collections have had a chance to send their initial data
        // This prevents marking ready before data is processed (fixes isReady=true with empty data)
        this.updateLiveQueryStatus(config)
      }
    } finally {
      this.isGraphRunning = false
    }
  }

  /**
   * Schedules a graph run with the transaction-scoped scheduler.
   * Ensures each builder runs at most once per transaction, with automatic dependency tracking
   * to run parent queries before child queries. Outside a transaction, runs immediately.
   *
   * Multiple calls during a transaction are coalesced into a single execution.
   * Dependencies are discovered from subscribed live queries.
   *
   * Uses the current sync run's config and syncState from instance properties.
   *
   * @param options - Optional scheduling configuration
   * @param options.contextId - Transaction ID to group work; defaults to active transaction
   */
  scheduleGraphRun(options?: { contextId?: SchedulerContextId }) {
    if (!this.currentSyncConfig || !this.currentSyncState) {
      // A dependent schedules this graph before its own (with options). A
      // dependency with no sync run has no graph to run: its sync start is
      // still deferred, and it schedules its own runs when it starts, or it
      // was cleaned up, and its next sync run starts with a fresh graph.
      if (options) return
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `scheduleGraphRun called without active sync run. This should not happen.`
          : codedMessage(149),
      )
    }

    const syncRunGeneration = this.syncRunGeneration
    scheduleQueryGraphRun(
      this,
      this.builderDependencies,
      () => {
        if (
          syncRunGeneration === this.syncRunGeneration &&
          this.currentSyncConfig &&
          this.currentSyncState
        ) {
          this.maybeRunGraph()
        }
      },
      options?.contextId,
    )
  }

  // The sync config carries the builder: a caller that spreads the options and
  // replaces their utils still keeps `sync`, and an object spread of `sync`
  // copies this enumerable symbol.
  private getSyncConfig(): SyncConfig<TResult> & {
    [LIVE_QUERY_INTERNAL]: LiveQueryInternalUtils
  } {
    return {
      rowUpdateMode: `full`,
      sync: this.syncFn.bind(this),
      [LIVE_QUERY_INTERNAL]: {
        getBuilder: () => this,
        hasCustomGetKey: !!this.config.getKey,
        hasJoins: this.hasJoins(this.query),
        hasDistinct: !!this.query.distinct,
      },
    }
  }

  private syncFn(config: SyncMethods<TResult>) {
    const syncRunGeneration = ++this.syncRunGeneration
    // Store reference to the live query collection for error state transitions
    this.liveQueryCollection = config.collection
    this.reloadSnapshotPending = config.collection._lifecycle.reloading
    // Reset error state from any previous sync run so a restarted sync can become ready again.
    this.failedRun = undefined
    this.lastSubsetError = undefined
    // Store config and syncState as instance properties for the duration of this sync run
    this.currentSyncConfig = config

    const syncState: SyncState = {
      messagesCount: 0,
      subscribedToAllCollections: false,
      unsubscribeCallbacks: new Set<() => void>(),
    }

    let tornDown = false
    const teardown = () => {
      if (tornDown) return
      tornDown = true
      if (this.syncRunGeneration === syncRunGeneration) {
        this.syncRunGeneration++
      }

      // Release every source in one attempt; the first failure wins after the
      // peers finish. Each subscription release is itself one-shot, so the
      // Collection's cleanup retry has nothing left to repeat here.
      try {
        runAllCallbacks(syncState.unsubscribeCallbacks)
      } finally {
        syncState.unsubscribeCallbacks.clear()
        this.clearSyncRunState()
      }
    }

    try {
      // Extend the pipeline such that it applies the incoming changes to the collection
      const fullSyncState = this.extendPipelineWithChangeProcessing(
        config,
        syncState,
      )
      this.currentSyncState = fullSyncState

      // Listen for loadingSubset changes on the live query collection BEFORE subscribing.
      // This ensures we don't miss the event if subset loading completes synchronously.
      // When isLoadingSubset becomes false, we may need to mark the collection as ready
      // (if all source collections are already ready but we were waiting for subset load to complete)
      const loadingSubsetUnsubscribe = config.collection.on(
        `loadingSubset:change`,
        (event) => {
          if (!event.isLoadingSubset) {
            // Subset loading finished, check if we can now mark ready
            this.updateLiveQueryStatus(config)
            if (this.hasPendingSourceRecovery()) this.maybeRunGraphFn?.()
          }
        },
      )
      syncState.unsubscribeCallbacks.add(loadingSubsetUnsubscribe)

      this.loadMoreFn = this.subscribeToAllCollections(config, fullSyncState)

      this.maybeRunGraphFn = () => this.scheduleGraphRun()

      this.scheduleGraphRun()
    } catch (error) {
      try {
        teardown()
      } catch {
        // Preserve the setup failure. It is the error the caller can act on.
      }
      throw error
    }

    return teardown
  }

  private clearSyncRunState(): void {
    // Late window settlement belongs to the discarded graph, not its restart.
    this.windowOperationGeneration++
    // Clear current sync run state
    this.currentSyncConfig = undefined
    this.currentSyncState = undefined
    this.maybeRunGraphFn = undefined
    this.loadMoreFn = undefined
    // The query's own reload retries its data, not the window the app chose:
    // the new run starts from the settled window, and a pending move ends
    // with the retired run. Cleanup discards the window, also during the
    // reload: it tears the run down before it ends the reload.
    const lifecycle = this.liveQueryCollection?._lifecycle
    if (lifecycle?.reloading && !lifecycle.hasStartedCleanup())
      this.currentWindow = this.settledWindow
    else {
      this.currentWindow = undefined
      this.settledWindow = this.initialWindow
    }
    this.failedRun = undefined
    this.recovery = undefined
    this.reloadSnapshotPending = false

    // Reset caches so a fresh graph/pipeline is compiled on next start
    // This avoids reusing a finalized D2 graph across GC restarts
    this.basePipeline.length = 0

    // Reset lazy source alias state
    this.lazySources.clear()
    for (const demand of this.activeDemands.values()) {
      demand.participant?.reject(new LoadSubsetOperationAbortedError())
    }
    this.activeDemands.clear()
    this.pendingOrderedLoads.clear()
    this.orderedLoadFailed = false
    this.windowFailed = false
    this.optimizableOrderByCollections = createSourceRecord()
    this.lazySourcesCallbacks = createSourceRecord()

    // Clear subscription references to prevent memory leaks
    // Note: Individual subscriptions are already unsubscribed via unsubscribeCallbacks
    Object.keys(this.subscriptions).forEach(
      (key) => delete this.subscriptions[key],
    )
  }

  /**
   * Compiles the query pipeline with all declared aliases.
   */
  private compileBasePipeline() {
    this.basePipeline[0] = new D2()
    const inputs = createSourceRecord<RootStreamBuilder<unknown>>()
    for (const source of this.collectionSources) {
      inputs[source.sourceId] = this.basePipeline[0].newInput<any>()
    }
    this.basePipeline[1] = inputs

    const compilation = compileCollectionQuery(
      this.query,
      this.basePipeline[1] as Record<string, KeyedStream>,
      this.collections,
      this.subscriptions,
      this.lazySourcesCallbacks,
      this.lazySources,
      this.optimizableOrderByCollections,
      (windowFn: (options: WindowOptions) => void) => {
        this.windowFn = windowFn
        // `setWindow` mutates the compiled top-K operator, which is replaced
        // whenever a cleaned-up live query compiles a fresh pipeline. Keep the
        // desired window on the builder and replay it into each new operator.
        if (this.currentWindow) {
          windowFn(this.currentWindow)
        }
      },
    )

    // Includes bring the materializer. A joined query with a custom key
    // reduces its public keys without it.
    const includesRuntime = compilation.includes?.[0]?.runtime
    const getKey = this.config.getKey
    const materialized = includesRuntime
      ? includesRuntime.materializeCompilation(compilation, getKey)
      : getKey && this.hasJoins(this.query)
        ? reducePublicKeys(compilation, getKey)
        : { pipeline: compilation.pipeline, facades: undefined }
    this.basePipeline[2] = materialized.pipeline
    this.basePipeline[3] = compilation.sourceWhereClauses
    this.basePipeline[4] =
      `resolve` in materialized ? materialized.resolve : undefined
    this.basePipeline[5] = materialized.facades
    this.basePipeline[6] = includesRuntime

    const missingSources = this.collectionSources
      .map((source) => source.sourceId)
      .filter((sourceId) => !Object.hasOwn(this.basePipeline[1]!, sourceId))
    if (missingSources.length > 0) {
      throw new MissingAliasInputsError(missingSources)
    }
  }

  private maybeCompileBasePipeline() {
    if (
      !this.basePipeline[0] ||
      !this.basePipeline[1] ||
      !this.basePipeline[2]
    ) {
      this.compileBasePipeline()
    }
    return this.basePipeline
  }

  private extendPipelineWithChangeProcessing(
    config: SyncMethods<TResult>,
    syncState: SyncState,
  ): FullSyncState {
    const { begin, commit } = config
    const [
      graph,
      inputs,
      pipeline,
      ,
      resolve,
      facadeCompilations,
      includesRuntime,
    ] = this.maybeCompileBasePipeline() as CompiledBasePipeline

    // Accumulator for changes across all output callbacks within a single graph run.
    // This allows us to batch all changes from intermediate join states into a single
    // transaction, avoiding duplicate key errors when joins produce multiple outputs
    // for the same key (e.g., first output with null, then output with joined data).
    let pendingChanges: Map<unknown, Changes<TResult>> = new Map()

    pipeline.pipe(
      output((data) => {
        const messages = data.getInner()
        syncState.messagesCount += messages.length

        // Accumulate changes from this output callback into the pending changes map.
        // Changes for the same key are merged (inserts/deletes are added together).
        messages.reduce(accumulateChanges<TResult>, pendingChanges)
      }),
    )

    // A query without includes publishes its rows directly and pays for no
    // facade state. With includes, the adapter also strips private route
    // state at publication, even when every include is inline. A joined
    // query with a custom key is materialized for key reduction only.
    const bucketFacades =
      facadeCompilations && includesRuntime
        ? includesRuntime.createBucketFacades(
            this.id,
            facadeCompilations,
            (count) => {
              syncState.messagesCount += count
            },
            resolve!,
          )
        : undefined
    if (bucketFacades) {
      syncState.unsubscribeCallbacks.add(() => bucketFacades.cleanup())
    }

    // Flush pending changes and reset the accumulator.
    // Called at the end of each graph run to commit all accumulated changes.
    syncState.flushPendingChanges = () => {
      const hasParentChanges = pendingChanges.size > 0
      const hasChildChanges = bucketFacades?.hasPendingChanges() ?? false
      // A reload's run holds its result until it is complete, then commits
      // it as a snapshot, also an empty one.
      const snapshot = this.reloadSnapshotPending
      if (snapshot && !this.isResultComplete()) return
      const writesRoot = hasParentChanges || snapshot

      if (!writesRoot && !hasChildChanges) {
        return
      }

      if (
        this.windowFailed ||
        this.orderedLoadFailed ||
        this.hasPendingSourceRecovery() ||
        this.pendingOrderedLoads.size > 0 ||
        Object.values(this.optimizableOrderByCollections).some((info) =>
          info.joinedFilterSourceIds?.some((sourceId) =>
            this.hasPendingJoinedWork(sourceId),
          ),
        )
      ) {
        return
      }

      // A key has at most one result row, so one flush can add or remove at
      // most one. Check before any state changes: anything else means an
      // upstream operator broke multiplicity.
      for (const [key, { inserts, deletes }] of pendingChanges) {
        if (Math.abs(inserts - deletes) > 1) {
          throw new Error(
            devBuild() && process.env.NODE_ENV !== `production`
              ? `Live query result key ${String(key)} changed by ${inserts - deletes} rows in one flush; a key has at most one result row.`
              : codedMessage(150, { key, change: inserts - deletes }),
          )
        }
      }

      let facadePublication:
        ReturnType<BucketFacadeAdapter[`flush`]> | undefined
      let rootPublication:
        ReturnType<Collection[`_deferPublication`]> | undefined
      try {
        facadePublication = bucketFacades?.flush()
        rootPublication = writesRoot
          ? config.collection._deferPublication()
          : undefined
        const changesToApply: Map<unknown, Changes<TResult>> = bucketFacades
          ? new Map(
              [...pendingChanges].map(([key, changes]) => {
                const resolved: Changes<TResult> = {
                  ...changes,
                  value: bucketFacades.resolve(changes.value),
                }
                if (changes.previousValue !== undefined) {
                  resolved.previousValue = bucketFacades.resolve(
                    changes.previousValue,
                  )
                }
                return [key, resolved]
              }),
            )
          : pendingChanges
        // New facades are not reachable until their root row is installed, so
        // make them ready first. A facade failure then leaves the root intact,
        // and the root commit is the final state change before publication.
        facadePublication?.prepare()
        if (writesRoot) {
          begin(snapshot ? { snapshot } : undefined)
          let lookup: ((key: string | number) => boolean) | undefined
          const hasSyncedKey = (key: string | number) => {
            // A snapshot replaces every row, so no earlier row exists for
            // the batch it holds.
            if (snapshot) return false
            lookup ??= config.collection._state.createSyncedKeyLookup()
            return lookup(key)
          }
          changesToApply.forEach(
            this.applyChanges.bind(this, config, hasSyncedKey),
          )
          if (hasOrderOnlyMove(changesToApply)) {
            markLayoutChange(config.collection)
          }
          commit()
          this.reloadSnapshotPending = false
        }
      } catch (error) {
        rootPublication?.discard()
        facadePublication?.rollback()
        throw error
      }
      pendingChanges = new Map()

      let publicationError: unknown
      for (const publish of [
        rootPublication?.publish,
        facadePublication?.publish,
      ]) {
        if (!publish) continue
        try {
          publish()
        } catch (error) {
          publicationError ??= error
        }
      }
      if (publicationError !== undefined) throw publicationError
    }
    graph.finalize()

    // Extend the sync state with the graph, inputs, and pipeline
    syncState.graph = graph
    syncState.inputs = inputs
    syncState.pipeline = pipeline

    return syncState as FullSyncState
  }

  private applyChanges(
    config: SyncMethods<TResult>,
    hasSyncedKey: (key: string | number) => boolean,
    changes: {
      deletes: number
      inserts: number
      value: TResult
      orderByIndex: string | undefined
    },
    key: unknown,
  ) {
    const { write, collection } = config
    const { deletes, inserts, value, orderByIndex } = changes
    // Store the key of the result so that we can retrieve it in the
    // getKey function
    this.resultKeys.set(value, key)

    // Store the orderBy index if it exists
    if (orderByIndex !== undefined) {
      this.orderByIndices.set(value, orderByIndex)
    }

    // Simple singular insert.
    if (inserts && deletes === 0) {
      write({
        value,
        type: `insert`,
      })
    } else if (
      // Insert & update(s) (updates are a delete & insert)
      inserts > deletes ||
      // A balanced delta updates an existing authoritative row, even if an
      // optimistic delete hides it or its earlier insert is still queued.
      (inserts === deletes && hasSyncedKey(collection.getKeyFromItem(value)))
    ) {
      write({
        value,
        type: `update`,
      })
      // Only delete is left as an option
    } else if (deletes > 0) {
      write({
        value,
        type: `delete`,
      })
    } else {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Could not apply changes: ${JSON.stringify(changes)}. This should never happen.`
          : codedMessage(151),
      )
    }
  }

  /**
   * Handle status changes from source collections
   */
  private handleSourceStatusChange(
    config: SyncMethods<TResult>,
    sourceId: string,
    collectionId: string,
    event: AllCollectionEvents[`status:change`],
  ) {
    const { status } = event

    // A crashed source cannot serve reads, so it ends this query at any time.
    if (status === `crashed`) {
      this.crashQuery(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Source collection '${collectionId}' crashed`
          : codedMessage(172, { collectionId }),
        event.collection._lifecycle.getSyncError(),
      )
      return
    }

    // A source whose first load failed fails this query's first load. Once
    // the query has shown data, the failure is a sync problem on the source's
    // node: the query keeps its status and rows.
    if (status === `error`) {
      if (this.liveQueryCollection?.status === `ready`) return
      this.failQuery(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Source collection '${collectionId}' failed its first load`
          : codedMessage(260, { collectionId }),
        event.collection._lifecycle.getSyncError(),
      )
      // The source's new run re-issues a request that failed before (R7).
      if (this.failedRun === `request`) this.failedRun = `sources`
      return
    }

    // Handle manual cleanup - this should not happen due to GC prevention,
    // but could happen if user manually calls cleanup()
    if (status === `cleaned-up`) {
      this.handleSourceCleanupStart(collectionId)
      return
    }

    if (status === `ready`) {
      if (
        Object.values(this.optimizableOrderByCollections).some((info) =>
          info.joinedFilterSourceIds?.includes(sourceId),
        )
      ) {
        this.maybeRunGraphFn?.()
      }
    }

    // Update ready status based on all source collections
    this.updateLiveQueryStatus(config)
  }

  private handleSourceCleanupStart(collectionId: string): Error | undefined {
    // A failed query keeps its status, but a source cleaned up under it can
    // no longer recover it.
    if (this.failedRun) {
      this.failedRun = `final`
      return
    }
    const error = new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Source collection '${collectionId}' was manually cleaned up while live query '${this.id}' depends on it. ` +
            `Live queries prevent automatic GC, so this was likely a manual cleanup() call.`
        : codedMessage(152, { collectionId, id: this.id }),
    )
    this.crashQuery(error.message, error)
    return error
  }

  /**
   * Update the live query status based on source collection statuses
   */
  private updateLiveQueryStatus(config: SyncMethods<TResult>) {
    // Don't update status if already in error
    if (this.failedRun || !this.isResultComplete()) return
    // A reload's run commits its complete result as its snapshot first. The
    // snapshot completes the reload, so a run that keeps its result private
    // (after a failed window move or ordered load) does not mark ready.
    if (this.reloadSnapshotPending)
      this.currentSyncState?.flushPendingChanges?.()
    if (!this.reloadSnapshotPending) config.markReady()
  }

  /** Whether the current run's graph result is complete. */
  private isResultComplete(): boolean {
    const syncState = this.currentSyncState
    const allReady = this.allRequiredSourcesReady()
    const allDemandsSettled = [...this.activeDemands.values()].every(
      (demand) => demand.settled,
    )
    const isLoading = this.liveQueryCollection?.isLoadingSubset
    // Mark ready when:
    // 1. All subscriptions are set up (subscribedToAllCollections)
    // 2. The graph processed all its input: a source can announce its
    //    readiness while its last batch still waits in this graph's
    //    scheduled run, and that run marks ready when it ends
    // 3. All source collections are ready
    // 4. Every active route demand has settled
    // 5. The live query collection is not loading subset data
    // 6. No source reload's replay is still loading the demand again
    // This prevents marking the live query ready before its data is processed
    // (fixes issue where useLiveQuery returns isReady=true with empty data)
    return (
      syncState?.subscribedToAllCollections === true &&
      !syncState.graph.pendingWork() &&
      allReady &&
      allDemandsSettled &&
      isLoading !== true &&
      !this.hasPendingSourceRecovery()
    )
  }

  /**
   * The query's first load failed: status `error`. A sync problem or a
   * request error after the first ready never reaches here.
   */
  private failQuery(message: string, error?: unknown) {
    if (!this.enterErrorState(message)) return
    this.liveQueryCollection?._lifecycle.fail(error ?? new Error(message))
  }

  /**
   * The query can no longer serve reads: a crashed source, a graph failure,
   * or a contract violation such as a source cleaned up under this query.
   */
  private crashQuery(message: string, error?: unknown) {
    this.enterErrorState(message)
    this.liveQueryCollection?._lifecycle.crash(error ?? new Error(message))
  }

  /** Returns false when the query already ended. */
  private enterErrorState(message: string): boolean {
    if (this.failedRun) return false
    this.failedRun = `request`
    console.error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `[Live Query Error] ${message}`
        : message,
    )
    return true
  }

  private allRequiredSourcesReady() {
    return this.collectionSources.every(({ collection }) =>
      sourcePermitsInitialReadiness(collection),
    )
  }

  /**
   * Creates one subscription per lexical collection source.
   * Each source gets independent filters, even when aliases or collections repeat.
   * Example: `{ employee: col, manager: col }` creates two separate subscriptions.
   */
  private subscribeToAllCollections(
    config: SyncMethods<TResult>,
    syncState: FullSyncState,
  ) {
    if (this.collectionSources.length === 0) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Query '${this.id}' has no collection sources. This should not happen; please report.`
          : codedMessage(153, { id: this.id }),
      )
    }

    // A Collection read under several aliases changes this query's tree once
    // per change, so its relay is registered once.
    const relayed = new Set<object>()
    const loaders = this.collectionSources.map((source) => {
      const { sourceId, alias, collection } = source
      const collectionId = collection.id

      const dependencyBuilder = getBuilderFromConfig(collection.config)
      if (dependencyBuilder && dependencyBuilder !== this) {
        this.builderDependencies.add(dependencyBuilder)
      }

      // CollectionSubscriber handles the actual subscription to the source collection
      // and feeds data into the D2 graph inputs for this specific alias
      const collectionSubscriber = new CollectionSubscriber(
        sourceId,
        alias,
        collection,
        this,
      )

      // Subscribe to status changes for status flow
      const statusUnsubscribe = collection.on(`status:change`, (event) => {
        this.handleSourceStatusChange(config, sourceId, collectionId, event)
      })
      // Relay health tree changes so this query's tree stays current.
      if (!relayed.has(collection)) {
        relayed.add(collection)
        syncState.unsubscribeCallbacks.add(
          collection.on(`health:change`, () => {
            config.collection._emitHealthChange()
            // R9: the source whose first load failed must finish its reload.
            // An already-ready source's new run can replace its stopped
            // error with a failure reason earlier (law 16). Once no error
            // remains, reload the query. A source may signal inside sync(),
            // so let it return its new loader first.
            queueMicrotask(() => {
              if (
                this.failedRun === `sources` &&
                !config.collection.health.sources.some(hasError)
              ) {
                // Starting the new run tears down the failed one.
                const recovery = this.recovery
                const run = config.collection._sync.reload()
                if (recovery) {
                  recovery.run = run
                  recovery.waiting.abort()
                }
              }
            })
          }),
        )
      }
      let cleanupStartError: Error | undefined
      const cleanupStartUnsubscribe = collection._onCleanupStart(() => {
        cleanupStartError = this.handleSourceCleanupStart(collectionId)
      })
      // Registration reports an already-active cleanup synchronously. That
      // terminal transition must roll back earlier source ownership and stop
      // this source and later aliases from acquiring any.
      if (cleanupStartError) {
        cleanupStartUnsubscribe()
        statusUnsubscribe()
        throw cleanupStartError
      }
      syncState.unsubscribeCallbacks.add(statusUnsubscribe)
      syncState.unsubscribeCallbacks.add(cleanupStartUnsubscribe)

      // The source may have failed before this live query subscribed. Register
      // the listener first, then reconcile that current state so no transition
      // can be missed between observation and subscription.
      if (isFailedStatus(collection.status)) {
        this.handleSourceStatusChange(config, sourceId, collectionId, {
          type: `status:change`,
          collection,
          status: collection.status,
          previousStatus: collection.status,
        })
      }

      const subscription = collectionSubscriber.subscribe()
      this.subscriptions[sourceId] = subscription
      if (subscription.isDeferringAcquisition()) {
        // No subscriber or preload yet: source reads stay local, and the
        // deferred provider work starts when the first one arrives.
        syncState.unsubscribeCallbacks.add(
          this.liveQueryCollection!._onFirstSubscriberOrPreload(() =>
            subscription.resumeDeferredAcquisition(),
          ),
        )
        // Creating the subscription can run user code, such as an inner live
        // query's status handler, that already requested this one's data.
        if (this.hasSubscriberOrPreload()) {
          subscription.resumeDeferredAcquisition()
        }
      }

      const lazyCallbacks = this.lazySourcesCallbacks[sourceId]
      if (lazyCallbacks) {
        lazyCallbacks.setDemand = (
          plan: Parameters<typeof collectionSubscriber.setDemand>[1],
          keys: ReadonlySet<unknown>,
          delta?: Parameters<typeof collectionSubscriber.setDemand>[3],
        ) => collectionSubscriber.setDemand(subscription, plan, keys, delta)
        lazyCallbacks.readonlyKeys = true
        for (const plan of lazyCallbacks.plans ?? []) {
          // A window requested before start with a nonzero offset can drop
          // the rows a static filter names, so it gets no static demand.
          if (plan.initialKeys.size > 0 && !this.currentWindow?.offset) {
            lazyCallbacks.setDemand(plan, plan.initialKeys)
          }
        }
      }

      // Create a callback for loading more data if needed (used by OrderBy optimization)
      const loadMore = collectionSubscriber.loadMoreIfNeeded.bind(
        collectionSubscriber,
        subscription,
      )

      return loadMore
    })

    // Mark as subscribed so the graph can start running
    // (graph only runs when all collections are subscribed)
    syncState.subscribedToAllCollections = true

    // Note: We intentionally don't call updateLiveQueryStatus() here.
    // The graph hasn't run yet, so marking ready would be premature.
    // The canonical place to mark ready is after the graph processes data
    // in maybeRunGraph(), which ensures data has been processed first.

    return () => runAllCallbacks(loaders)
  }
}

function createOrderByComparator<T extends object>(
  orderByIndices: WeakMap<object, string>,
) {
  return (val1: T, val2: T): number => {
    // Use the orderBy index stored in the WeakMap
    const index1 = orderByIndices.get(val1)
    const index2 = orderByIndices.get(val2)

    // Compare fractional indices lexicographically
    if (index1 && index2) {
      if (index1 < index2) {
        return -1
      } else if (index1 > index2) {
        return 1
      } else {
        return 0
      }
    }

    // Fallback to no ordering if indices are missing
    return 0
  }
}

function accumulateChanges<T>(
  acc: Map<unknown, Changes<T>>,
  [[key, tupleData], multiplicity]: [
    [unknown, [any, string | undefined]],
    number,
  ],
) {
  // All queries now consistently return [value, orderByIndex] format
  // where orderByIndex is undefined for queries without ORDER BY
  const [value, orderByIndex] = tupleData as [T, string | undefined]

  const changes = acc.get(key) || {
    deletes: 0,
    inserts: 0,
    value,
    orderByIndex,
  }
  if (multiplicity < 0) {
    // Keep the first retraction so order-only moves compare with the last publication.
    if (changes.deletes === 0) {
      changes.previousValue = value
      changes.previousOrderByIndex = orderByIndex
    }
    changes.deletes += Math.abs(multiplicity)
  } else if (multiplicity > 0) {
    changes.inserts += multiplicity
    // Update value to the latest version for this key
    changes.value = value
    if (orderByIndex !== undefined) {
      changes.orderByIndex = orderByIndex
    }
  }
  acc.set(key, changes)
  return acc
}

/**
 * Decide whether a flush contains an order-only move.
 *
 * An "order-only move" — a row updated in place whose `orderByIndex` moved but
 * whose projected value is deep-equal to before — is swallowed by the value-diff
 * and needs an explicit layout notification. The collection coalesces that
 * signal with any ordinary row publication per subscriber.
 */
function hasOrderOnlyMove<T>(
  changesToApply: Map<unknown, Changes<T>>,
): boolean {
  for (const changes of changesToApply.values()) {
    const isUpdate = changes.inserts > 0 && changes.deletes > 0
    if (
      isUpdate &&
      changes.previousValue !== undefined &&
      deepEquals(changes.previousValue, changes.value) &&
      changes.orderByIndex !== changes.previousOrderByIndex
    ) {
      return true
    }
  }
  return false
}

/** Mark the collection's next commit as layout-changing. */
function markLayoutChange(collection: { _markLayoutChange: () => void }): void {
  collection._markLayoutChange()
}

function hasError(node: HealthNode): boolean {
  return findProblems(node).some(({ error }) => error !== null)
}
