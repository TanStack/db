import { D2, output } from '@tanstack/db-ivm'
import { compileCollectionQuery } from '../compiler/index.js'
import { validateLimit } from '../validate-limit.js'
import {
  LoadSubsetOperationAbortedError,
  MissingAliasInputsError,
  SetWindowFindOneLimitError,
  SetWindowReentrancyError,
  SetWindowRequiresOrderByError,
} from '../../errors.js'
import { withPublicationContext } from '../../scheduler.js'
import { createDeferred } from '../../deferred.js'
import { deepEquals } from '../../utils.js'
import { runAllCallbacks } from '../../utils/callbacks.js'
import { normalizeError } from '../../utils/error.js'
import { createSourceRecord } from '../../utils/source-record.js'
import { codedMessage, devBuild } from '../../error-message.js'
import { collectSourceRefs } from '../ir.js'
import { findProblems } from '../../collection/health-tree.js'
import { getTruncateReplayDiscard } from '../../collection/subscription.js'
import { isFailedStatus } from '../../live-query-primitives.js'
import { whenSyncAccepted } from '../../sync-receipt.js'
import { reducePublicKeys } from './public-key-reduction.js'
import { CollectionSubscriber } from './collection-subscriber.js'
import { getCollectionBuilder } from './collection-registry.js'
import { LIVE_QUERY_INTERNAL } from './internal.js'
import { scheduleQueryGraphRun } from './graph-scheduler.js'
import { hasPendingJoinedWork as hasPendingJoinedSourceWork } from './subset-demand-controller.js'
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
  KeyedStream,
  ResultStream,
  StringCollationConfig,
  SyncAppliedReceipt,
  SyncConfig,
  SyncPublicationIdentity,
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
   * Existing query-shape and reentrancy guards run before limit validation.
   *
   * @throws `SetWindowRequiresOrderByError` if the query is neither windowed
   * nor a `findOne`, or an unordered `findOne` would move its offset.
   * @throws `SetWindowFindOneLimitError` if a `findOne` would change its limit.
   * @throws `SetWindowReentrancyError` during synchronous graph or source work.
   * @throws RangeError if the supplied limit is negative and those guards pass.
   * @returns `true` if no subset loading was triggered, or `Promise<void>` that resolves when the subset has been loaded
   */
  setWindow: (options: WindowOptions) => true | Promise<void>
  /**
   * Gets the current window (offset and limit) for an ordered query.
   *
   * @returns The current window settings, or `undefined` if the query is not windowed
   */
  getWindow: () => { offset: number; limit: number } | undefined
  [LIVE_QUERY_INTERNAL]: LiveQueryInternalUtils
}

// Global counter for auto-generated collection IDs
let liveQueryCollectionCounter = 0

type SyncMethods<TResult extends object> = Parameters<
  SyncConfig<TResult>[`sync`]
>[0]

type SourceRecoveryFailure = { error: unknown }
type SourceRecoveryListener = (failure?: SourceRecoveryFailure) => void
type SourceRecoveryWaiter = {
  observe: (completion: Promise<void>) => void
  reject: (error: unknown) => void
}

function createPausedGraphCompletion(): Deferred<void> {
  const completion = createDeferred<void>()
  void completion.promise.catch(() => {})
  return completion
}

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
  private pauseGraphRequested = false
  private readonly shouldPauseGraph = () => this.pauseGraphRequested
  private pausedGraph:
    | {
        task?: ReturnType<typeof setTimeout>
        completion: Deferred<void>
        pendingApplications: number
      }
    | undefined
  private graphInputRevision = 0

  // Current sync run state (set when sync starts, cleared when it stops)
  // Public for testing purposes (CollectionConfigBuilder is internal, not public API)
  public currentSyncConfig:
    Parameters<SyncConfig<TResult>[`sync`]>[0] | undefined
  public currentSyncState: FullSyncState | undefined

  // Error state tracking
  private fatalQueryError: { error: unknown } | undefined

  private hasFatalQueryError(): boolean {
    return this.fatalQueryError !== undefined
  }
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
   * A query that is not running starts once its sources reloaded, as any
   * Collection's reload starts one; `query` is the live-query Collection,
   * which a query that never started has not given this builder yet.
   */
  async reload(
    query: Collection<any, any, any> | undefined = this.liveQueryCollection,
  ): Promise<void> {
    // A crashed query rejects without touching its sources.
    if (query?.status === `crashed`) return query._sync.reload()
    const failed = this.collectionSources
      .map(({ collection }) => collection)
      .filter(
        (collection, index, all) =>
          all.indexOf(collection) === index &&
          findProblems(collection.health).some((node) => node.error !== null),
      )
    // Only a query that was not running starts: a cleanup that ends it during
    // the reload cancels the reload, as the app ended it.
    const ended = query?.status === `idle` || query?.status === `cleaned-up`
    await Promise.all(failed.map((collection) => collection.reload()))
    // Its preload is what lets a live query start its sources.
    if (ended) return query.preload()
    // The query reloads itself after its sources when its own node shows an
    // error (a failed first load or a request error); a reload of it already
    // in flight settles with that run.
    if (query?._lifecycle.problems.error || query?._lifecycle.reloading)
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
  private readonly initialWindow: WindowOptions | undefined
  private currentWindow: WindowOptions | undefined
  private settledWindow: WindowOptions | undefined
  private activeWindowOperation:
    { generation: number; failed: boolean; error?: unknown } | undefined

  private maybeRunGraphFn: (() => void) | undefined
  private loadMoreFn: (() => void) | undefined
  private readonly builderDependencies = new Set<
    CollectionConfigBuilder<any, any>
  >()

  private graphCache: D2 | undefined
  private inputsCache: Record<string, RootStreamBuilder<unknown>> | undefined
  private pipelineCache: ResultStream | undefined
  public sourceWhereClausesCache:
    Map<string, BasicExpression<boolean>> | undefined
  private valueResolverCache: ValueResolver | undefined
  private includesRuntimeCache: IncludesRuntime | undefined
  private bucketFacadesCache:
    ReturnType<typeof materializeCompilation>[`facades`] | undefined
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
      participant: Deferred<void>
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
  // A deferred request supplies the inheritance base before it can start the
  // physical window operation that updates currentWindow.
  private deferredWindowRequest: WindowOptions | undefined
  private readonly sourceRecoveryObservers = new Set<SourceRecoveryWaiter>()
  private readonly sourceRecoveryListeners = new WeakMap<
    Promise<void>,
    Set<SourceRecoveryListener>
  >()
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
    this.initialWindow =
      this.query.orderBy?.length || this.query.singleResult
        ? {
            offset: this.query.offset ?? 0,
            limit: this.query.singleResult
              ? Math.min(this.query.limit ?? 1, 1)
              : (this.query.limit ?? Infinity),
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
        [LIVE_QUERY_INTERNAL]: {
          getBuilder: () => this,
          hasCustomGetKey: !!this.config.getKey,
          hasJoins: this.hasJoins(this.query),
          hasDistinct: !!this.query.distinct,
        },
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
      if (!this.query.orderBy?.length && (options.offset ?? 0) !== 0)
        throw new SetWindowRequiresOrderByError()
      if (
        (options.limit ?? this.initialWindow!.limit) !==
        this.initialWindow!.limit
      )
        throw new SetWindowFindOneLimitError()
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

    validateLimit(options.limit)
    if (this.fatalQueryError) return Promise.reject(this.fatalQueryError.error)

    // Keep caller-owned objects out of the long-lived query state. A caller may
    // reuse and mutate its options object after this operation settles.
    const baseWindow =
      this.deferredWindowRequest ??
      this.currentWindow ??
      this.settledWindow ??
      this.initialWindow
    const requestedWindow: WindowOptions = {
      offset: options.offset ?? baseWindow?.offset,
      limit: options.limit ?? baseWindow?.limit,
    }
    const request = ++this.windowRequestGeneration
    const syncRun = this.syncRunGeneration
    this.deferredWindowRequest = undefined
    const failedRecovery = this.failedSourceRecovery()
    if (failedRecovery) return (this.latestWindowRequest = failedRecovery)
    const sourceRecovery = this.pendingSourceRecovery()
    if (sourceRecovery.length) {
      this.deferredWindowRequest = requestedWindow
      const resume = async (): Promise<void> => {
        try {
          const recovery = this.waitForSourceRecovery(sourceRecovery, syncRun)
          await recovery.promise
          recovery.finish()
          if (syncRun !== this.syncRunGeneration)
            throw new LoadSubsetOperationAbortedError()
          if (this.fatalQueryError) throw this.fatalQueryError.error
          // A newer call wins, even if this deferred one resumes after it.
          if (request !== this.windowRequestGeneration) {
            await this.latestWindowRequest
            return
          }
          // A failed replay rejects the call. Otherwise it applies the window.
          const settlement = this.setWindow(requestedWindow)
          // The resumed call settles on behalf of this one.
          this.latestWindowRequest = deferred
          if (settlement !== true) await settlement
        } finally {
          if (this.deferredWindowRequest === requestedWindow)
            this.deferredWindowRequest = undefined
        }
      }
      const deferred = resume()
      return (this.latestWindowRequest = deferred)
    }
    const windowOperationGeneration = ++this.windowOperationGeneration
    const loadOperation =
      this.liveQueryCollection?._sync.beginLoadSubsetOperation()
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
      failed: boolean
      error?: unknown
    } = { generation: windowOperationGeneration, failed: false }
    this.activeWindowOperation = operation
    this.windowFailed = false
    if (this.pendingOrderedLoads.size === 0) this.orderedLoadFailed = false
    try {
      // The window and all source work it causes form one synchronous
      // publication. This makes operation tracking see requests scheduled by
      // the graph rather than declaring the window settled too early.
      this.currentWindow = requestedWindow
      withPublicationContext(() => {
        windowFn(requestedWindow)
        this.maybeRunGraphFn?.()
      })
      if (operation.failed) throw operation.error
    } catch (error) {
      if (windowOperationGeneration === this.windowOperationGeneration) {
        this.windowFailed = true
        this.currentWindow = this.settledWindow
      }
      loadOperation?.cancel()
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
        // A completed move can follow a superseding request in this run only.
        if (
          syncRun === this.syncRunGeneration &&
          request !== this.windowRequestGeneration
        ) {
          return this.latestWindowRequest
        }
        return undefined
      },
      (error) => {
        if (windowOperationGeneration === this.windowOperationGeneration) {
          this.windowFailed = true
          this.currentWindow = this.settledWindow
        }
        throw error
      },
    ))
  }

  getWindow(): { offset: number; limit: number } | undefined {
    // A windowed query or an ordered findOne returns its window. An unordered
    // findOne returns its fixed result: offset 0 and its compiled limit.
    const window = this.settledWindow ?? this.initialWindow
    if (!this.windowFn || !window) {
      return undefined
    }
    return {
      offset: window.offset ?? 0,
      limit: window.limit ?? 0,
    }
  }

  isLazySource(sourceId: string): boolean {
    return this.lazySources.has(sourceId)
  }

  beginDemand(planId: string): number {
    const generation = ++this.demandGeneration
    const previous = this.activeDemands.get(planId)
    const participant = createDeferred<void>()
    void participant.promise.catch(() => {})
    this.trackSubsetLoadOperationPromise(participant.promise)
    this.activeDemands.set(planId, {
      generation,
      settled: false,
      participant,
    })
    previous?.participant.resolve()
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
      demand.participant.resolve()
    } catch (error) {
      demand.participant.reject(error)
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
    demand.participant.reject(normalized)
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
        subscription.failReplacement(normalized, () =>
          this.rejectPausedGraphWaiters(normalized),
        )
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
      this.activeWindowOperation.failed = true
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
    demand?.participant.resolve()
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
    this.rejectPausedGraphWaiters(errors[0])
    if (this.reportFailedRequest(`replay:${sourceId}`, errors)) return
    this.failQuery(errors[0]!.message, errors[0])
  }

  private rejectPausedGraphWaiters(error: unknown): void {
    // Reject existing graph waiters. Keep the task and applied receipts;
    // future requests read the replay verdict from its owning subscription.
    const paused = this.pausedGraph
    if (paused) {
      paused.completion.reject(error)
      paused.completion = createPausedGraphCompletion()
    }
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

  private pendingSourceRecovery(): Array<Promise<void>> {
    const pending = Object.values(this.subscriptions).flatMap((subscription) =>
      subscription.pendingTruncateReplacement
        ? [subscription.pendingTruncateReplacement]
        : [],
    )
    if (this.pausedGraph) pending.push(this.pausedGraph.completion.promise)
    return pending
  }

  private listenersForSourceRecovery(
    completion: Promise<void>,
  ): Set<SourceRecoveryListener> {
    const existing = this.sourceRecoveryListeners.get(completion)
    if (existing) return existing

    // Native Promise reactions cannot be detached. Register one per replay
    // and hold only the listeners of windows still waiting for its verdict.
    const listeners = new Set<SourceRecoveryListener>()
    this.sourceRecoveryListeners.set(completion, listeners)
    const settle = (failure?: SourceRecoveryFailure) => {
      this.sourceRecoveryListeners.delete(completion)
      for (const notify of listeners) notify(failure)
    }
    void completion.then(
      () => settle(),
      (error: unknown) => settle({ error }),
    )
    return listeners
  }

  private waitForSourceRecovery(
    initial: Array<Promise<void>>,
    syncRun: number,
  ) {
    const result = createDeferred<void>()
    const pending = new Map<Promise<void>, SourceRecoveryListener>()
    let failure: SourceRecoveryFailure | undefined
    const stop = () => {
      this.sourceRecoveryObservers.delete(waiter)
      for (const [completion, listener] of pending)
        this.sourceRecoveryListeners.get(completion)?.delete(listener)
      pending.clear()
    }
    const waiter: SourceRecoveryWaiter = {
      observe: (completion) => {
        if (!result.isPending() || pending.has(completion)) return
        const listener: SourceRecoveryListener = (outcome) => {
          pending.delete(completion)
          if (
            outcome &&
            (getTruncateReplayDiscard(completion) !== `same-run` ||
              syncRun !== this.syncRunGeneration)
          ) {
            waiter.reject(outcome.error)
          } else if (pending.size === 0) {
            result.resolve()
          }
        }
        pending.set(completion, listener)
        this.listenersForSourceRecovery(completion).add(listener)
      },
      reject: (error) => {
        failure = { error }
        stop()
        result.reject(error)
      },
    }
    this.sourceRecoveryObservers.add(waiter)
    for (const completion of initial) waiter.observe(completion)
    return {
      promise: result.promise,
      finish: () => {
        // A terminal failure can arrive after the final replay settled,
        // before this window's Promise continuation gets control.
        stop()
        if (failure) throw failure.error
      },
    }
  }

  observeSourceRecovery(completion: Promise<void>): void {
    for (const waiter of this.sourceRecoveryObservers)
      waiter.observe(completion)
  }

  private rejectSourceRecoveryWaiters(error: unknown): void {
    for (const waiter of this.sourceRecoveryObservers) waiter.reject(error)
  }

  private failedSourceRecovery(): Promise<void> | undefined {
    for (const subscription of Object.values(this.subscriptions)) {
      const failure = subscription.failedTruncateReplacement
      if (failure) return failure
    }
    return undefined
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

  private pauseGraph(): void {
    let paused = this.pausedGraph
    if (!paused) {
      const completion = createPausedGraphCompletion()
      paused = this.pausedGraph = { completion, pendingApplications: 0 }
      // Window operations can wait for publication without making the
      // completion a participant in the publication barrier it awaits.
      this.trackSubsetLoadOperationPromise(completion.promise)
    }
    paused.task = setTimeout(() => {
      paused.task = undefined
      this.scheduleGraphRun()
    }, 0)
  }

  private trackRootApplication(receipt: SyncAppliedReceipt): void {
    if (receipt === true) return
    this.trackSubsetLoadOperationPromise(receipt)
    const paused = this.pausedGraph
    if (!paused) return
    paused.pendingApplications++
    void receipt.then(
      () => {
        if (this.pausedGraph !== paused) return
        if (--paused.pendingApplications === 0) this.scheduleGraphRun()
      },
      (error: unknown) => {
        if (this.pausedGraph === paused) this.finishPausedGraph(() => error)
      },
    )
  }

  private finishPausedGraph(failure?: () => unknown): void {
    const paused = this.pausedGraph
    if (!paused) return
    this.pausedGraph = undefined
    clearTimeout(paused.task)
    if (failure) paused.completion.reject(failure())
    else paused.completion.resolve()
  }

  // Every graph turn checks ordered demand after D2 reaches a checkpoint.
  // The source loader owns the fixed-point latches that prevent repeat requests.
  maybeRunGraph() {
    if (this.isGraphRunning || this.pausedGraph?.task !== undefined) {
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
    this.pauseGraphRequested = false
    const syncRunGeneration = this.syncRunGeneration

    try {
      const config = this.currentSyncConfig
      const { begin, commit } = config
      const syncState = this.currentSyncState
      const isCurrentSyncRun = () =>
        syncRunGeneration === this.syncRunGeneration &&
        this.currentSyncConfig === config &&
        this.currentSyncState === syncState

      if (this.hasFatalQueryError()) {
        return
      }

      // Always run the graph if subscribed (eager execution)
      if (syncState.subscribedToAllCollections) {
        let checkedLoaders = false
        while (syncState.graph.pendingWork() || !checkedLoaders) {
          if (syncState.graph.pendingWork()) {
            try {
              syncState.graph.run(this.shouldPauseGraph)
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
            if (!isCurrentSyncRun() || this.fatalQueryError) return
            if (this.shouldPauseGraph()) {
              // Only a lazy-demand tap requests this pause. The tap forwards
              // its input to a connected operator before D2 returns here.
              this.pauseGraph()
              return
            }
          }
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
        // An ordered failure belongs to its own operation. A later move
        // can retry it once this graph turn has settled.
        if (
          isCurrentSyncRun() &&
          this.pausedGraph?.pendingApplications === 0 &&
          this.isResultComplete()
        ) {
          this.finishPausedGraph()
        }
      }
    } catch (error) {
      if (syncRunGeneration === this.syncRunGeneration)
        this.finishPausedGraph(() => error)
      throw error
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

  private getSyncConfig(): SyncConfig<TResult> {
    return {
      rowUpdateMode: `full`,
      sync: this.syncFn.bind(this),
    }
  }

  private syncFn(config: SyncMethods<TResult>) {
    const syncRunGeneration = ++this.syncRunGeneration
    // Store reference to the live query collection for error state transitions
    this.liveQueryCollection = config.collection
    this.reloadSnapshotPending = config.collection._lifecycle.reloading
    // Reset error state from any previous sync run so a restarted sync can become ready again.
    this.fatalQueryError = undefined
    this.lastSubsetError = undefined
    // Store config and syncState as instance properties for the duration of this sync run
    this.currentSyncConfig = config

    const syncState: SyncState = {
      messagesCount: 0,
      subscribedToAllCollections: false,
      unsubscribeCallbacks: new Set<() => void>(),
    }
    syncState.unsubscribeCallbacks.add(
      config.collection._lifecycle.onCrash((error) => {
        this.enterErrorState(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `Live query Collection crashed`
            : codedMessage(264),
          error,
        )
      }),
    )

    let tornDown = false
    const teardown = () => {
      if (tornDown) return
      tornDown = true
      if (this.syncRunGeneration === syncRunGeneration) {
        this.syncRunGeneration++
        this.sourceRecoveryObservers.clear()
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
    this.deferredWindowRequest = undefined
    this.finishPausedGraph(() => new LoadSubsetOperationAbortedError())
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
    this.fatalQueryError = undefined
    this.reloadSnapshotPending = false

    // Reset caches so a fresh graph/pipeline is compiled on next start
    // This avoids reusing a finalized D2 graph across GC restarts
    this.graphCache = undefined
    this.inputsCache = undefined
    this.pipelineCache = undefined
    this.sourceWhereClausesCache = undefined
    this.valueResolverCache = undefined
    this.bucketFacadesCache = undefined
    this.includesRuntimeCache = undefined

    // Reset lazy source alias state
    this.lazySources.clear()
    for (const demand of this.activeDemands.values()) {
      demand.participant.reject(new LoadSubsetOperationAbortedError())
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
    this.graphCache = new D2()
    const inputs = createSourceRecord<RootStreamBuilder<unknown>>()
    for (const source of this.collectionSources) {
      inputs[source.sourceId] = this.graphCache.newInput<any>()
    }
    this.inputsCache = inputs

    const compilation = compileCollectionQuery(
      this.query,
      this.inputsCache as Record<string, KeyedStream>,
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
    this.pipelineCache = materialized.pipeline
    this.sourceWhereClausesCache = compilation.sourceWhereClauses
    this.valueResolverCache =
      `resolve` in materialized ? materialized.resolve : undefined
    this.bucketFacadesCache = materialized.facades
    this.includesRuntimeCache = includesRuntime

    const missingSources = this.collectionSources
      .map((source) => source.sourceId)
      .filter((sourceId) => !Object.hasOwn(this.inputsCache!, sourceId))
    if (missingSources.length > 0) {
      throw new MissingAliasInputsError(missingSources)
    }
  }

  private maybeCompileBasePipeline() {
    if (!this.graphCache || !this.inputsCache || !this.pipelineCache) {
      this.compileBasePipeline()
    }
    return {
      graph: this.graphCache!,
      inputs: this.inputsCache!,
      pipeline: this.pipelineCache!,
    }
  }

  private extendPipelineWithChangeProcessing(
    config: SyncMethods<TResult>,
    syncState: SyncState,
  ): FullSyncState {
    const { begin, commit } = config
    const { graph, inputs, pipeline } = this.maybeCompileBasePipeline()

    // Accumulator for changes across all output callbacks within a single graph run.
    // This allows us to batch all changes from intermediate join states into a single
    // transaction, avoiding duplicate key errors when joins produce multiple outputs
    // for the same key (e.g., first output with null, then output with joined data).
    let pendingChanges: Map<unknown, Changes<TResult>> = new Map()
    let rootOffer: { hasNewOutput: boolean } | undefined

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
    const facadeCompilations = this.bucketFacadesCache
    const includesRuntime = this.includesRuntimeCache
    const bucketFacades =
      facadeCompilations && includesRuntime
        ? includesRuntime.createBucketFacades(
            this.id,
            facadeCompilations,
            (count) => {
              syncState.messagesCount += count
            },
            this.valueResolverCache!,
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
      if (rootOffer) {
        rootOffer.hasNewOutput ||= hasParentChanges || hasChildChanges
        bucketFacades?.publishHeldChildOnlyIfReady()
        return
      }
      // A reload's run holds its result until it is complete, then commits
      // it as a snapshot, also an empty one.
      const snapshot = this.reloadSnapshotPending
      if (snapshot && !this.isResultComplete()) return
      const writesRoot = hasParentChanges || snapshot

      if (
        !writesRoot &&
        !hasChildChanges &&
        !bucketFacades?.hasChildOnlyHold()
      ) {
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
      let withdrawOffer: (() => void) | undefined
      const state = config.collection._state
      const relatedFacades = facadeCompilations?.length
        ? bucketFacades
        : undefined
      const generation = this.syncRunGeneration
      if (
        !writesRoot &&
        relatedFacades?.handleChildOnlyHold(() =>
          this.scheduleGraphRunIfSyncRunCurrent(generation),
        )
      )
        return
      try {
        if (!writesRoot) facadePublication = bucketFacades?.flush()
        rootPublication =
          writesRoot && !relatedFacades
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
        facadePublication?.prepare()
        if (writesRoot) {
          const layoutChanged = hasOrderOnlyMove(changesToApply)
          let publication: SyncPublicationIdentity | undefined
          if (relatedFacades) {
            const offeredRoot = pendingChanges
            const offeredFacades = relatedFacades.offerPendingChanges()
            const offer = (rootOffer = { hasNewOutput: false })
            pendingChanges = new Map()
            const current = () =>
              this.currentSyncState === syncState && rootOffer === offer
            const finish = () => {
              const finished = rootOffer
              rootOffer = undefined
              if (finished?.hasNewOutput)
                queueMicrotask(() =>
                  this.scheduleGraphRunIfSyncRunCurrent(generation),
                )
            }
            withdrawOffer = () => {
              if (!current()) return
              mergeRootChanges(offeredRoot, pendingChanges)
              pendingChanges = offeredRoot
              offeredFacades.restore()
              finish()
            }
            publication = config.collection._sync.createPublicationIdentity({
              layoutChanged,
              stage: (deferred, resume, canApply) => {
                const prepare = offeredFacades.stage(deferred, resume, canApply)
                const accept = prepare.accept
                return Object.assign(prepare, {
                  accept: () => {
                    accept()
                    if (current()) {
                      this.reloadSnapshotPending = false
                      finish()
                    }
                  },
                })
              },
            })
          } else if (layoutChanged) {
            publication = config.collection._sync.createPublicationIdentity({
              layoutChanged,
            })
          }
          begin(snapshot || publication ? { snapshot, publication } : undefined)
          let lookup: ((key: string | number) => boolean) | undefined
          const hasSyncedKey = (key: string | number) => {
            // A snapshot replaces every row, so no earlier row exists for
            // the batch it holds.
            if (snapshot) return false
            lookup ??= state.createSyncedKeyLookup()
            return lookup(key)
          }
          changesToApply.forEach(
            this.applyChanges.bind(this, config, hasSyncedKey),
          )
          const receipt = commit()
          if (rootOffer && withdrawOffer) {
            const accepted = whenSyncAccepted(receipt)
            if (accepted !== true) void accepted.catch(withdrawOffer)
          }
          this.trackRootApplication(receipt)
          if (!relatedFacades) this.reloadSnapshotPending = false
        }
      } catch (error) {
        rootPublication?.discard()
        facadePublication?.rollback()
        withdrawOffer?.()
        throw error
      }
      if (!withdrawOffer) pendingChanges = new Map()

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
    if (this.fatalQueryError) return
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
    if (this.fatalQueryError || !this.isResultComplete()) return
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
    const failure = error ?? new Error(message)
    if (!this.enterErrorState(message, failure)) return
    this.liveQueryCollection?._lifecycle.fail(failure)
  }

  /**
   * The query can no longer serve reads: a crashed source, a graph failure,
   * or a contract violation such as a source cleaned up under this query.
   */
  private crashQuery(message: string, error?: unknown) {
    const failure = error ?? new Error(message)
    this.enterErrorState(message, failure)
    this.liveQueryCollection?._lifecycle.crash(failure)
  }

  /** Returns false when the query already ended. */
  private enterErrorState(message: string, error: unknown): boolean {
    if (this.fatalQueryError) return false
    this.fatalQueryError = { error }
    this.rejectSourceRecoveryWaiters(error)
    this.liveQueryCollection?._sync.rejectLoadSubsetOperations(() => error)
    this.finishPausedGraph(() => error)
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

      const dependencyBuilder = getCollectionBuilder(collection)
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
          collection.on(`health:change`, () =>
            this.liveQueryCollection?._emitHealthChange(),
          ),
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
        lazyCallbacks.setDemand = (plan, keys) => {
          // A replay-held graph may receive cached rows while starting new
          // asynchronous demand. Re-entry can keep reading and releasing
          // that same cache before its already queued answer can run.
          const replaying =
            this.isGraphRunning &&
            Object.values(this.subscriptions).some(
              (source) => source.hasPendingReloadReplay,
            )
          const pending = collectionSubscriber.setDemand(
            subscription,
            plan,
            keys,
          )
          if (replaying && pending) this.pauseGraphRequested = true
        }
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

/** Recover an unaccepted root offer ahead of graph output that followed it. */
function mergeRootChanges<T>(
  older: Map<unknown, Changes<T>>,
  newer: Map<unknown, Changes<T>>,
): void {
  for (const [key, change] of newer) {
    if (change.deletes > 0) {
      accumulateChanges(older, [
        [key, [change.previousValue, change.previousOrderByIndex]],
        -change.deletes,
      ])
    }
    if (change.inserts > 0) {
      accumulateChanges(older, [
        [key, [change.value, change.orderByIndex]],
        change.inserts,
      ])
    }
  }
}
