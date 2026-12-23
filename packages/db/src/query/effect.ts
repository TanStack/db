import { D2, output } from '@tanstack/db-ivm'
import { createSourceRecord } from '../utils/source-record.js'
import { createDeferred, resolveOnAbort } from '../deferred.js'
import { reportUncaught, runAllCallbacks } from '../utils/callbacks.js'
import { normalizeError } from '../utils/error.js'
import { samePublishedValue, sameRowValue } from '../utils.js'
import { isSilentReplacement } from '../collection/change-events.js'
import { codedMessage, devBuild } from '../error-message.js'
import { buildHealthTree, healthNode } from '../collection/health-tree.js'
import { isFailedStatus } from '../live-query-primitives.js'
import { getIndexRuntimeFromReader } from '../indexes/index-runtime.js'
import { compileQuery } from './compiler/index.js'
import { normalizeExpressionPaths } from './compiler/expressions.js'
import { getBuilderFromConfig } from './live/collection-registry.js'
import { scheduleQueryGraphRun } from './live/graph-scheduler.js'
import {
  getLoadedOnDemandRuntime,
  hasPendingJoinedWork as hasPendingJoinedSourceWork,
  loadOnDemandRuntime,
} from './live/on-demand-runtime.js'
import {
  buildQueryFromConfig,
  computeSubscriptionOrderByHints,
  extractCollectionFromSource,
  extractCollectionSources,
  extractCollectionsFromQuery,
  reconcileChangesForD2,
  sendChangesToInput,
  sourcePermitsInitialReadiness,
  splitUpdates,
} from './live/utils.js'
import type { OrderedSourceLoader } from './live/ordered-source-loader.js'
import type { SubsetDemandController } from './live/subset-demand-controller.js'
import type { RootStreamBuilder } from '@tanstack/db-ivm'
import type { Collection } from '../collection/index.js'
import type { CollectionSubscription } from '../collection/subscription.js'
import type { InitialQueryBuilder, QueryBuilder } from './builder/index.js'
import type { Context } from './builder/types.js'
import type { BasicExpression, QueryIR } from './ir.js'
import type { OrderByOptimizationInfo } from './compiler/order-by.js'
import type { GraphDependency } from './live/graph-scheduler.js'
import type {
  LazyCollectionCallbacks,
  LazyDemandPlan,
} from './compiler/joins.js'
import type {
  ChangeMessage,
  CollectionDependent,
  CollectionStatus,
  HealthNode,
  KeyedStream,
  StringCollationConfig,
} from '../types.js'

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

/** Event types for query result deltas */
export type DeltaType = 'enter' | 'exit' | 'update'

/** Delta event emitted when a row enters, exits, or updates within a query result */
export type DeltaEvent<
  TRow extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> =
  | {
      type: 'enter'
      key: TKey
      /** Current value for the entering row */
      value: TRow
      metadata?: Record<string, unknown>
    }
  | {
      type: 'exit'
      key: TKey
      /** Current value for the exiting row */
      value: TRow
      metadata?: Record<string, unknown>
    }
  | {
      type: 'update'
      key: TKey
      /** Current value after the update */
      value: TRow
      /** Previous value before the batch */
      previousValue: TRow
      metadata?: Record<string, unknown>
    }

/** Context passed to effect handlers */
export interface EffectContext {
  /** ID of this effect (auto-generated if not provided) */
  effectId: string
  /** Aborted when effect.dispose() is called */
  signal: AbortSignal
}

/** Query input - can be a builder function or a prebuilt query */
export type EffectQueryInput<TContext extends Context> =
  ((q: InitialQueryBuilder) => QueryBuilder<TContext>) | QueryBuilder<TContext>

type EffectEventHandler<
  TRow extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> = (event: DeltaEvent<TRow, TKey>, ctx: EffectContext) => void | Promise<void>

type EffectBatchHandler<
  TRow extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> = (
  events: Array<DeltaEvent<TRow, TKey>>,
  ctx: EffectContext,
) => void | Promise<void>

/** Effect configuration */
export interface EffectConfig<
  TRow extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> {
  /** Optional ID for debugging/tracing */
  id?: string

  /** Query to watch for deltas */
  query: EffectQueryInput<any>

  /** Called once for each row entering the query result */
  onEnter?: EffectEventHandler<TRow, TKey>

  /** Called once for each row updating within the query result */
  onUpdate?: EffectEventHandler<TRow, TKey>

  /** Called once for each row exiting the query result */
  onExit?: EffectEventHandler<TRow, TKey>

  /** Called once per graph run with all delta events from that batch */
  onBatch?: EffectBatchHandler<TRow, TKey>

  /** Error handler for exceptions thrown by effect callbacks */
  onError?: (error: Error, event: DeltaEvent<TRow, TKey>) => void

  /**
   * Called when a source crashes, fails its first load before the effect's
   * initial-query readiness, or is cleaned up while the effect reads it, when
   * a subset load the effect requests from a source, or its release, fails,
   * before or after that readiness, and when a step of the effect's own graph
   * throws (a `fn.select` that fails, a row that hashing rejects). A cascade
   * cleanup that ends the effect does not call it.
   * The effect is automatically disposed after this callback fires. If not
   * provided, the error is logged to console.error.
   */
  onSourceError?: (error: Error) => void

  /**
   * Called after the effect's initial-query readiness whenever its health tree
   * changes. A sync problem after initial-query readiness does not dispose the
   * effect; read the health tree to decide what to do.
   */
  onHealthChange?: (health: HealthNode) => void

  /**
   * Skip deltas during initial collection load.
   * Defaults to false (process all deltas including initial sync).
   * Set to true for effects that should only process new changes.
   */
  skipInitial?: boolean
}

/** Handle returned by createEffect */
export interface Effect {
  /**
   * Dispose the effect and await in-flight handlers. Calls during one cleanup
   * attempt, including calls from abort/release callbacks, share its outcome.
   */
  dispose: () => Promise<void>
  /** Whether this effect has been disposed */
  readonly disposed: boolean
}

// ---------------------------------------------------------------------------
// Internal Types
// ---------------------------------------------------------------------------

/** Accumulated changes for a single key within a graph run */
interface EffectChanges<T> {
  deletes: number
  inserts: number
  /** Value from the latest insert (the newest/current value) */
  insertValue?: T
  /** Value from the first delete (the oldest/previous value before the batch) */
  deleteValue?: T
}

// ---------------------------------------------------------------------------
// Global Counter
// ---------------------------------------------------------------------------

let effectCounter = 0

// ---------------------------------------------------------------------------
// createEffect
// ---------------------------------------------------------------------------

/**
 * Creates a reactive effect that fires handlers when rows enter, exit, or
 * update within a query result. Effects process deltas only — they do not
 * maintain or require the full materialised query result.
 *
 * @example
 * ```typescript
 * const effect = createEffect({
 *   query: (q) => q.from({ msg: messagesCollection })
 *     .where(({ msg }) => eq(msg.role, 'user')),
 *   onEnter: async (event) => {
 *     await generateResponse(event.value)
 *   },
 * })
 *
 * // Later: stop the effect
 * await effect.dispose()
 * ```
 */
/** The error that ends an Effect whose source crashed or failed its first load. */
function stoppedSourceError(collectionId: string, status: CollectionStatus) {
  return new Error(
    devBuild() && process.env.NODE_ENV !== `production`
      ? `Source collection '${collectionId}' entered ${status} state`
      : codedMessage(135, { collectionId, status }),
  )
}

export function createEffect<
  TRow extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
>(config: EffectConfig<TRow, TKey>): Effect {
  const id = config.id ?? `live-query-effect-${++effectCounter}`

  // AbortController for signalling disposal to handlers
  const abortController = new AbortController()

  const ctx: EffectContext = {
    effectId: id,
    signal: abortController.signal,
  }

  // Track in-flight async handler promises so dispose() can await them
  const inFlightHandlers = new Set<Promise<void>>()
  let disposed = false

  // Callback invoked by the pipeline runner with each batch of delta events
  const onBatchProcessed = (events: Array<DeltaEvent<TRow, TKey>>) => {
    if (disposed) return
    if (events.length === 0) return

    // Batch handler
    if (config.onBatch) {
      try {
        const result = config.onBatch(events, ctx)
        if (result instanceof Promise) {
          const tracked = result.catch((error) => {
            reportError(error, events[0]!, config.onError)
          })
          trackPromise(tracked, inFlightHandlers)
        }
      } catch (error) {
        // For batch handler errors, report with first event as context
        reportError(error, events[0]!, config.onError)
      }
    }

    for (const event of events) {
      if (abortController.signal.aborted) break

      const handler = getHandlerForEvent(event, config)
      if (!handler) continue

      try {
        const result = handler(event, ctx)
        if (result instanceof Promise) {
          const tracked = result.catch((error) => {
            reportError(error, event, config.onError)
          })
          trackPromise(tracked, inFlightHandlers)
        }
      } catch (error) {
        reportError(error, event, config.onError)
      }
    }
  }

  // The dispose function is referenced by both the returned Effect object
  // and the onSourceError callback, so we define it first.
  let disposalPromise: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    if (disposalPromise) return disposalPromise
    // Abort and source-release callbacks may synchronously call dispose again.
    // Publish the shared result before entering either user callback boundary.
    const completion = createDeferred<void>()
    const attempt = completion.promise
    disposalPromise = attempt
    disposed = true

    // Abort signal for in-flight handlers
    abortController.abort()

    void (async () => {
      // Tear down the pipeline (unsubscribe from sources, etc.)
      let cleanupFailed = false
      let cleanupError: unknown
      try {
        runner.dispose()
      } catch (error) {
        cleanupFailed = true
        cleanupError = error
      }

      // Wait for any in-flight async handlers to settle
      if (inFlightHandlers.size > 0) {
        await Promise.allSettled([...inFlightHandlers])
      }

      if (cleanupFailed) throw cleanupError
    })().then(completion.resolve, completion.reject)
    void attempt.then(
      () => {},
      () => {
        if (disposalPromise === attempt) disposalPromise = undefined
      },
    )
    return attempt
  }

  const effect: Effect = {
    dispose,
    get disposed() {
      return disposed
    },
  }

  // Create and start the pipeline
  const runner = new EffectPipelineRunner<TRow, TKey>({
    effect,
    query: config.query,
    skipInitial: config.skipInitial ?? false,
    onBatchProcessed,
    onHealthChange: config.onHealthChange,
    onSourceError: (error: Error) => {
      if (disposed) return

      if (config.onSourceError) {
        try {
          config.onSourceError(error)
        } catch (callbackError) {
          console.error(
            devBuild() && process.env.NODE_ENV !== `production`
              ? `[Effect '${id}'] onSourceError callback threw:`
              : codedMessage(220, { id }),
            callbackError,
          )
        }
      } else {
        console.error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `[Effect '${id}'] ${error.message}. Disposing effect.`
            : codedMessage(221, { id, message: error.message }),
        )
      }

      // Auto-dispose — the effect can no longer function
      void dispose().catch((cleanupError) => {
        console.error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `[Effect '${id}'] failed to dispose after a source error:`
            : codedMessage(222, { id }),
          cleanupError,
        )
      })
    },
  })
  try {
    runner.start()
  } catch (error) {
    try {
      runner.dispose()
    } catch (cleanupError) {
      console.error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `[Effect '${id}'] failed to dispose after a startup error:`
          : codedMessage(223, { id }),
        cleanupError,
      )
    }
    throw error
  }

  return effect
}

// ---------------------------------------------------------------------------
// EffectPipelineRunner
// ---------------------------------------------------------------------------

interface EffectPipelineRunnerConfig<
  TRow extends object,
  TKey extends string | number,
> {
  query: EffectQueryInput<any>
  skipInitial: boolean
  onBatchProcessed: (events: Array<DeltaEvent<TRow, TKey>>) => void
  /** Called when a source collection enters error or cleaned-up state */
  onSourceError: (error: Error) => void
  onHealthChange?: (health: HealthNode) => void
  /** The Effect's handle, so its source subscriptions can name it. */
  effect: Effect
}

/**
 * A pending truncate replay inherits the hold. It can abort the acquisition
 * or start in an adapter unload as that acquisition finishes successfully.
 */
function followHeldAcquisition(
  acquisition: Promise<unknown>,
  pendingReplacement: () => Promise<void> | undefined,
  handlers: {
    settled: (succeeded: boolean) => void
    replaced: (replacement: Promise<void>) => void
  },
): void {
  const settle = (succeeded: boolean) => {
    const replacement = pendingReplacement()
    if (replacement) handlers.replaced(replacement)
    else handlers.settled(succeeded)
  }
  void acquisition.then(
    () => settle(true),
    () => settle(false),
  )
}

/**
 * Internal class that manages a D2 pipeline for effect delta processing.
 *
 * Sets up the IVM graph, subscribes to source collections, runs the graph
 * when changes arrive, and classifies output multiplicities into DeltaEvents.
 *
 * Unlike CollectionConfigBuilder, this does not publish results to a
 * Collection.
 */
class EffectPipelineRunner<TRow extends object, TKey extends string | number> {
  private readonly query: QueryIR
  private readonly queryCompareOptions: StringCollationConfig
  private readonly collections: Record<string, Collection<any, any, any>>
  private readonly collectionSources: ReturnType<
    typeof extractCollectionSources
  >

  private graph: D2 | undefined
  private inputs: Record<string, RootStreamBuilder<unknown>> | undefined
  private sourceWhereClauses: Map<string, BasicExpression<boolean>> | undefined

  // Mutable objects passed to compileQuery by reference.
  // The join compiler captures these references and reads them later when
  // the graph runs, so they must be populated before the first graph run.
  private readonly subscriptions = createSourceRecord<CollectionSubscription>()
  private readonly lazySourcesCallbacks =
    createSourceRecord<LazyCollectionCallbacks>()
  private readonly lazySources = new Set<string>()
  private demand: SubsetDemandController | undefined
  // OrderBy optimization info populated by the compiler when limit is present
  private readonly optimizableOrderByCollections =
    createSourceRecord<OrderByOptimizationInfo>()

  // Ordered subscription state for cursor-based loading
  private readonly orderedLoaders = new Map<string, OrderedSourceLoader>()
  // An asynchronous authoritative repair may update the private D2 state in
  // several prefix/tie/refill steps. Keep their net Effect delta private until
  // the final participant settles, matching live-query Collection publication.
  private readonly pendingOrderedPublications = new Set<Promise<unknown>>()
  private readonly pendingInitialLoads = new Set<Promise<unknown>>()
  private orderedPublicationFailed = false

  // Subscription management
  private readonly unsubscribeCallbacks = new Set<() => void>()
  // Exact row last contributed to D2 per lexical source key.
  private readonly sentToD2RowsBySource = new Map<
    string,
    Map<string | number, Record<string, unknown>>
  >()

  // Output accumulator
  private pendingChanges: Map<unknown, EffectChanges<TRow>> = new Map()
  // Unordered deltas need prior membership, not retained values. Ordered
  // repairs additionally need the preceding coherent values across graph runs.
  private publishedRows: Set<unknown> | Map<unknown, TRow> = new Set()

  // Deep-equal source replacements wait until the rest of a batch has run, so
  // the outputs they alone touch can be told from those of other changes.
  private readonly pendingSilentChanges = new Map<
    string,
    Map<string | number, ChangeMessage<any, string | number>>
  >()
  private applyingSilentChanges = false
  // Other changes that arrive while replacements run, such as rows a join loads
  // for a replaced reference. They run after them, keeping their provenance.
  private readonly normalDuringSilent: Array<
    [string, Array<ChangeMessage<any, string | number>>]
  > = []
  // Output keys that a change other than a deep-equal replacement touched.
  private readonly normallyChangedKeys = new Set<unknown>()

  // skipInitial state
  private readonly skipInitial: boolean
  private initialLoadComplete = false
  // The Effect's initial gate: latched when every
  // initial load has settled, with or without skipInitial. After it,
  // a sync problem does not dispose the Effect.
  private reachedReady = false
  private reportedTree: HealthNode | undefined
  private readonly onHealthChange: ((health: HealthNode) => void) | undefined
  // This Effect as its sources' `subscribers` list it.
  private readonly dependent: CollectionDependent

  // Scheduler integration
  private subscribedToAllCollections = false
  private readonly builderDependencies = new Set<GraphDependency>()

  // Reentrance guard
  private isGraphRunning = false
  private disposed = false

  private readonly onBatchProcessed: (
    events: Array<DeltaEvent<TRow, TKey>>,
  ) => void
  private readonly onSourceError: (error: Error) => void

  constructor(config: EffectPipelineRunnerConfig<TRow, TKey>) {
    this.skipInitial = config.skipInitial
    this.onBatchProcessed = config.onBatchProcessed
    this.onSourceError = config.onSourceError
    this.onHealthChange = config.onHealthChange
    this.dependent = {
      kind: `effect`,
      active: true,
      end: () => config.effect.dispose(),
    }

    // Parse query
    this.query = buildQueryFromConfig({ query: config.query })
    this.queryCompareOptions = extractCollectionFromSource(
      this.query,
    ).compareOptions

    // Extract source collections
    this.collections = extractCollectionsFromQuery(this.query)
    this.collectionSources = extractCollectionSources(this.query)

    // Compile the pipeline
    this.compilePipeline()
  }

  /** Compile the D2 graph and query pipeline */
  private compilePipeline(): void {
    this.graph = new D2()
    const inputs = createSourceRecord<RootStreamBuilder<unknown>>()
    for (const source of this.collectionSources) {
      inputs[source.sourceId] = this.graph.newInput<any>()
    }
    this.inputs = inputs

    const compilation = compileQuery(
      this.query,
      this.inputs as Record<string, KeyedStream>,
      this.collections,
      // These mutable objects are captured by reference. The join compiler
      // reads them later when the graph runs, so they must be populated
      // (in start()) before the first graph run.
      this.subscriptions,
      this.lazySourcesCallbacks,
      this.lazySources,
      this.optimizableOrderByCollections,
      () => {}, // setWindowFn (no-op — effects don't paginate)
    )

    this.sourceWhereClauses = compilation.sourceWhereClauses

    // Attach the output operator that accumulates changes
    compilation.pipeline.pipe(
      output((data) => {
        const messages = data.getInner()
        messages.reduce(accumulateEffectChanges<TRow>, this.pendingChanges)
        if (!this.applyingSilentChanges) {
          for (const [[key]] of messages) this.normallyChangedKeys.add(key)
        }
      }),
    )

    this.graph.finalize()
  }

  private isDisposed(): boolean {
    return this.disposed
  }

  /** Subscribe to source collections and start processing */
  start(): void {
    if (this.collectionSources.length === 0) {
      // Nothing to subscribe to
      return
    }

    // When not skipping initial, we always process events immediately
    if (!this.skipInitial) {
      this.initialLoadComplete = true
    }

    // We need to defer initial data processing until ALL subscriptions are
    // created, because join pipelines look up subscriptions by alias during
    // the graph run. If we run the graph while some aliases are still missing,
    // the join tap operator will throw.
    //
    // Strategy: subscribe to each collection but buffer incoming changes.
    // After all subscriptions are in place, flush the buffers and switch to
    // direct processing mode.

    const pendingBuffers = new Map<
      string,
      Array<Array<ChangeMessage<any, string | number>>>
    >()

    for (const source of this.collectionSources) {
      if (this.isDisposed()) {
        return
      }

      const { sourceId, alias, collection } = source
      const collectionId = collection.id

      const handleSourceCleanup = () => {
        if (this.disposed) return
        this.onSourceError(
          new Error(
            devBuild() && process.env.NODE_ENV !== `production`
              ? `Source collection '${collectionId}' was cleaned up while effect depends on it`
              : codedMessage(134, { collectionId }),
          ),
        )
      }
      // Observe cleanup before subscription admission, which rejects while
      // cleanup is active. A late Effect still returns its disposed handle.
      const cleanupStartUnsubscribe =
        collection._onCleanupStart(handleSourceCleanup)
      // Registration can dispose the runner before its handle is available.
      if (this.isDisposed()) {
        cleanupStartUnsubscribe()
        return
      }
      this.unsubscribeCallbacks.add(cleanupStartUnsubscribe)

      this.sentToD2RowsBySource.set(sourceId, new Map())

      // Discover dependencies: if source collection is itself a live query
      // collection, its builder must run first during transaction flushes.
      const dependencyBuilder = getBuilderFromConfig(collection.config)
      if (dependencyBuilder) {
        this.builderDependencies.add(dependencyBuilder)
      }

      // Get where clause for this alias (for predicate push-down)
      const whereClause = this.sourceWhereClauses?.get(sourceId)
      const whereExpression = whereClause
        ? normalizeExpressionPaths(whereClause, alias)
        : undefined

      // Initialise buffer for this alias
      const buffer: Array<Array<ChangeMessage<any, string | number>>> = []
      pendingBuffers.set(sourceId, buffer)

      // Lazy aliases (marked by the join compiler) should NOT load initial state
      // eagerly — the join tap operator will load exactly the rows it needs on demand.
      // For on-demand collections, eager loading would trigger a full server fetch
      // for data that should be lazily loaded based on join keys.
      const isLazy = this.lazySources.has(sourceId)

      // Check if this alias has orderBy optimization (cursor-based loading)
      const orderByInfo = this.optimizableOrderByCollections[sourceId]
      let followOrderedReplay: ((completion: Promise<void>) => void) | undefined

      const changeCallback = (
        changes: Array<ChangeMessage<any, string | number>>,
      ) => {
        const bufferedChanges = pendingBuffers.get(sourceId)
        if (bufferedChanges) bufferedChanges.push(changes)
        else this.handleSourceChanges(sourceId, changes)
      }

      // A source that stopped before this Effect sends no status change. End
      // the Effect before any subscription or load reaches that source.
      if (isFailedStatus(collection.status)) {
        this.onSourceError(stoppedSourceError(collectionId, collection.status))
        return
      }

      // Subscribe to source changes
      const subscription = collection.subscribeChanges(changeCallback, {
        ...this.buildSubscriptionOptions(
          alias,
          isLazy,
          orderByInfo,
          whereExpression,
        ),
        owner: this.dependent,
        observesRowIdentity: true,
        onTruncateReplayStart: (completion) => {
          // A replay can replace initial demand before its adapter call returns.
          this.trackInitialLoad(completion)
          followOrderedReplay?.(completion)
        },
        onLoadSubsetError: ({ error }) =>
          this.onSourceError(normalizeError(error)),
        onLoadSubsetResult: (result, { signal }) =>
          this.trackInitialLoad(result, signal),
      })

      // Store subscription immediately so the join compiler can find it
      this.subscriptions[sourceId] = subscription

      const unsubscribe = () => {
        delete this.subscriptions[sourceId]
        subscription.unsubscribe()
      }

      // subscribeChanges can synchronously report a source error and dispose
      // the runner before returning the subscription.
      if (this.isDisposed()) {
        unsubscribe()
        return
      }

      // Own the subscription before any ordered snapshot or lazy demand can
      // throw. A partially started effect has no handle for its caller to
      // dispose, so start() must be able to release every acquired source.
      this.unsubscribeCallbacks.add(unsubscribe)

      if (
        Object.values(this.optimizableOrderByCollections).some((info) =>
          info.joinedFilterSourceIds?.includes(sourceId),
        )
      ) {
        this.unsubscribeCallbacks.add(
          subscription.on(`status:ready`, () => {
            if (!this.disposed) this.scheduleGraphRun()
          }),
        )
      }

      const lazyCallbacks = this.lazySourcesCallbacks[sourceId]
      if (lazyCallbacks) {
        lazyCallbacks.setDemand = (
          plan: LazyDemandPlan,
          keys: ReadonlySet<unknown>,
        ) => this.setDemand(subscription, plan, keys)
        lazyCallbacks.readonlyKeys = true
        for (const plan of lazyCallbacks.plans ?? []) {
          if (plan.initialKeys.size > 0) {
            lazyCallbacks.setDemand(plan, plan.initialKeys)
          }
        }
      }

      // For ordered queries with a limit, track published row values so ordered
      // window repairs only emit updates when the projected value actually changes.
      if (
        orderByInfo ||
        (this.query.limit !== undefined &&
          this.query.orderBy &&
          this.query.orderBy.length > 0)
      ) {
        this.publishedRows = new Map()
      }

      // For ordered aliases with an index or on-demand source, trigger the initial limited snapshot.
      // This loads only the top N rows rather than the entire collection.
      if (orderByInfo) {
        let replayCompletion: Promise<void> | undefined
        const startLoader = (LoaderCtor: typeof OrderedSourceLoader) => {
          if (this.disposed) return
          const loader = new LoaderCtor(
            orderByInfo,
            subscription,
            alias,
            (result, holdPublication) => {
              this.trackInitialLoad(result)
              const holdsInitialPublication =
                this.skipInitial && !this.initialLoadComplete
              if (holdPublication || holdsInitialPublication) {
                this.trackOrderedPublication(
                  Promise.resolve(result),
                  () => subscription.pendingTruncateReplacement,
                )
              }
            },
            () => false,
            undefined,
            () =>
              orderByInfo.joinedFilterSourceIds?.some((joinedSourceId) =>
                this.hasPendingJoinedWork(joinedSourceId),
              ) ?? false,
          )
          this.orderedLoaders.set(sourceId, loader)
          loader.start()
        }
        followOrderedReplay = (replay) => {
          this.orderedLoaders.get(sourceId)?.resetCursor()
          if (replay === replayCompletion) return
          replayCompletion = replay
          void replay
            .then(
              () => {
                if (this.disposed || replayCompletion !== replay) return
                replayCompletion = undefined
                this.orderedLoaders.get(sourceId)?.settleFullSourceReplay()
                this.scheduleGraphRun()
              },
              () => {
                if (replayCompletion === replay) replayCompletion = undefined
              },
            )
            .catch(reportUncaught)
        }
        this.unsubscribeCallbacks.add(
          collection.on(`truncate`, () => {
            if (!subscription.pendingTruncateReplacement)
              this.orderedLoaders.get(sourceId)?.resetCursor()
          }),
        )
        const LoaderCtor =
          getIndexRuntimeFromReader(orderByInfo.index)?.OrderedSourceLoader ??
          getLoadedOnDemandRuntime()?.OrderedSourceLoader
        if (LoaderCtor) {
          startLoader(LoaderCtor)
        } else {
          const pendingStart = loadOnDemandRuntime()
            .then((runtime) => {
              startLoader(runtime.OrderedSourceLoader)
              if (!this.disposed) this.scheduleGraphRun()
            })
            .catch((error: unknown) =>
              this.onSourceError(normalizeError(error)),
            )
          this.trackInitialLoad(pendingStart)
          this.trackOrderedPublication(
            pendingStart,
            () => subscription.pendingTruncateReplacement,
          )
        }
        // The sync adapter reports that served pages may have shifted after
        // its own refetch. Re-establish the window with a bounded repair.
        this.unsubscribeCallbacks.add(
          collection.on(`loadedSubsets:invalidated`, () => {
            if (this.disposed) return
            this.orderedLoaders.get(sourceId)?.revalidateLoadedCoverage()
            this.scheduleGraphRun()
          }),
        )
      }

      // Listen for status changes on source collections
      const handleSourceStatus = (status: CollectionStatus) => {
        if (this.disposed) return

        // A crash ends the effect at any time. A failed first load ends it
        // before its gate; after the gate it is a sync problem in the tree.
        if (
          status === `crashed` ||
          (status === `error` && !this.reachedReady)
        ) {
          this.onSourceError(stoppedSourceError(collectionId, status))
          return
        }

        // Source was manually cleaned up — effect can no longer function
        if (status === `cleaned-up`) {
          handleSourceCleanup()
          return
        }

        // Track source readiness for skipInitial
        if (
          this.skipInitial &&
          !this.initialLoadComplete &&
          this.canCompleteInitialLoad()
        ) {
          this.initialLoadComplete = true
        }
        // health:change follows every status change and reports the tree.
        this.latchReady()
      }
      const statusUnsubscribe = collection.on(`status:change`, ({ status }) =>
        handleSourceStatus(status),
      )
      this.unsubscribeCallbacks.add(statusUnsubscribe)
      this.unsubscribeCallbacks.add(
        collection.on(`health:change`, () => this.reportHealth()),
      )
    }

    // Mark as subscribed so the graph can start running
    this.subscribedToAllCollections = true

    // All subscriptions are now in place. Flush buffered changes by sending
    // data to D2 inputs first (without running the graph), then run the graph
    // once. This prevents intermediate join states from producing duplicates.
    //
    // We remove each alias from pendingBuffers *before* draining, which
    // switches that alias to direct-processing mode. Any new callbacks that
    // fire during the drain (e.g. from requestLimitedSnapshot) will go
    // through handleSourceChanges directly instead of being lost.
    for (const [sourceId, buffer] of pendingBuffers) {
      pendingBuffers.delete(sourceId)

      // Drain all buffered batches. Since we deleted the alias from
      // pendingBuffers above, any new changes arriving during drain go
      // through handleSourceChanges directly (not back into this buffer).
      for (const changes of buffer) {
        this.handleSourceChanges(sourceId, changes, false)
      }
    }

    // Initial graph run to process any synchronously-available data.
    // For skipInitial, this run's output is discarded (initialLoadComplete is still false).
    this.runGraph()
    this.latchReady()

    // After the initial graph run, if all sources are ready,
    // mark initial load as complete so future events are processed.
    if (
      this.skipInitial &&
      !this.initialLoadComplete &&
      this.canCompleteInitialLoad()
    ) {
      this.initialLoadComplete = true
    }
  }

  /** Handle incoming changes from a source collection */
  private handleSourceChanges(
    sourceId: string,
    changes: Array<ChangeMessage<any, string | number>>,
    scheduleGraph = true,
  ): void {
    const normal = changes.filter((change) => {
      if (isSilentReplacement(change)) {
        let silent = this.pendingSilentChanges.get(sourceId)
        if (!silent)
          this.pendingSilentChanges.set(sourceId, (silent = new Map()))
        silent.set(change.key, change)
        return false
      }
      // A later change supersedes a replacement that has not run yet.
      this.pendingSilentChanges.get(sourceId)?.delete(change.key)
      return true
    })
    // An empty batch still settles ordered demand.
    if (normal.length > 0 || changes.length === 0) {
      if (this.applyingSilentChanges)
        this.normalDuringSilent.push([sourceId, normal])
      else this.deliverSourceChanges(sourceId, normal)
    }
    if (scheduleGraph) this.scheduleGraphRun()
  }

  private deliverSourceChanges(
    sourceId: string,
    changes: Array<ChangeMessage<any, string | number>>,
  ): void {
    if (this.optimizableOrderByCollections[sourceId]) {
      const source = this.collectionSources.find(
        (candidate) => candidate.sourceId === sourceId,
      )!
      this.orderedLoaders
        .get(sourceId)
        ?.onSourceChanges(
          changes,
          this.sentToD2RowsBySource.get(sourceId),
          (key) => source.collection._hasOptimisticOverlay(key),
        )
      changes = [...splitUpdates(changes)]
    }
    this.sendChangesToD2(sourceId, changes)
  }

  private setDemand(
    subscription: CollectionSubscription,
    plan: LazyDemandPlan,
    keys: ReadonlySet<unknown>,
  ): void {
    const demand = (this.demand ??= new plan.SubsetDemandController())
    const update = demand.setDemand(subscription, plan, keys)
    if (update.ready instanceof Promise) {
      this.trackInitialLoad(update.ready)
      // Each segment reports its own failure through the subscription. Consume
      // the aggregate rejection so Promise.all does not create a second,
      // detached error channel.
      void update.ready.then(
        () => {
          if (!this.disposed) this.scheduleGraphRun()
        },
        () => {},
      )
    }
  }

  /**
   * Schedule a graph run via the transaction-scoped scheduler.
   *
   * When called within a transaction, the run is deferred until the
   * transaction flushes, coalescing multiple changes into a single graph
   * execution. Without a transaction, the graph runs immediately.
   *
   * Dependencies are discovered from source collections that are themselves
   * live query collections, ensuring parent queries run before effects.
   */
  private scheduleGraphRun(): void {
    scheduleQueryGraphRun(this, this.builderDependencies, () => {
      if (!this.disposed && this.subscribedToAllCollections) this.runGraph()
    })
  }

  /** Track work that still controls initial readiness and callback suppression. */
  private trackInitialLoad(
    result: true | Promise<unknown>,
    signal?: AbortSignal,
  ): void {
    if (!(result instanceof Promise) || this.reachedReady || this.disposed)
      return
    const acquisition = resolveOnAbort(result, signal)
    if (this.pendingInitialLoads.has(acquisition)) return
    this.pendingInitialLoads.add(acquisition)
    const release = () => {
      if (this.pendingInitialLoads.delete(acquisition) && !this.disposed)
        this.scheduleGraphRun()
    }
    // The source-error event disposes the Effect on failure. Release one
    // microtask later to give that event priority. Replay joins the gate at
    // replay start, before the acquisition it replaces can release.
    void acquisition.then(release, () => void Promise.resolve().then(release))
  }

  /** Hold Effect callback publication across one authoritative repair chain. */
  private trackOrderedPublication(
    promise: Promise<unknown>,
    pendingReplacement: () => Promise<void> | undefined,
  ): void {
    if (this.disposed) return
    if (this.pendingOrderedPublications.size === 0) {
      this.orderedPublicationFailed = false
    }
    this.pendingOrderedPublications.add(promise)
    const finish = (succeeded: boolean) => {
      if (!this.pendingOrderedPublications.delete(promise)) return
      if (!succeeded) this.orderedPublicationFailed = true
      if (
        succeeded &&
        !this.orderedPublicationFailed &&
        this.pendingOrderedPublications.size === 0 &&
        !this.disposed
      ) {
        // The repair chain already drove its private D2 state to quiescence.
        // Run once more to publish the accumulated net delta.
        this.scheduleGraphRun()
      }
    }
    // A failed repair chain fails closed until a fresh chain starts. A
    // replacement settles after replay rows reach this Effect's private D2
    // state, so it takes over the same publication hold.
    followHeldAcquisition(promise, pendingReplacement, {
      settled: finish,
      replaced: (replacement) => {
        if (this.pendingOrderedPublications.delete(promise) && !this.disposed)
          this.trackOrderedPublication(replacement, pendingReplacement)
      },
    })
  }

  /**
   * Send changes to the D2 input for the given lexical source.
   * Returns the number of multiset entries sent.
   */
  private sendChangesToD2(
    sourceId: string,
    changes: Array<ChangeMessage<any, string | number>>,
  ): number {
    if (this.disposed || !this.inputs || !this.graph) return 0

    const input = this.inputs[sourceId]
    if (!input) return 0

    const sentRows = this.sentToD2RowsBySource.get(sourceId)!
    const reconciled = reconcileChangesForD2(changes, sentRows)

    return sendChangesToInput(input, reconciled)
  }

  /**
   * Run the D2 graph until quiescence, then emit accumulated events once.
   *
   * All output across the entire while-loop is accumulated into a single
   * batch so that users see one `onBatchProcessed` invocation per scheduler
   * run, even when ordered loading causes multiple graph steps.
   */
  private runGraph(): void {
    if (this.isGraphRunning || this.disposed || !this.graph) return

    this.isGraphRunning = true
    try {
      this.runGraphToQuiescence()
      // Replacements run after other changes. Anything either pass brings,
      // such as a joined load's rows, runs before the batch publishes.
      while (!this.isDisposed() && this.pendingSilentChanges.size > 0) {
        this.applyingSilentChanges = true
        try {
          const silent = [...this.pendingSilentChanges]
          this.pendingSilentChanges.clear()
          for (const [sourceId, changes] of silent) {
            this.deliverSourceChanges(sourceId, [...changes.values()])
          }
          this.runGraphToQuiescence()
        } finally {
          this.applyingSilentChanges = false
        }
        const normal = this.normalDuringSilent.splice(0)
        for (const [sourceId, changes] of normal) {
          this.deliverSourceChanges(sourceId, changes)
        }
        this.runGraphToQuiescence()
      }
      // Emit all accumulated events once the graph reaches quiescence
      this.flushPendingChanges()
      this.latchReady()
      if (
        this.skipInitial &&
        !this.initialLoadComplete &&
        this.canCompleteInitialLoad()
      ) {
        this.initialLoadComplete = true
      }
    } catch (error) {
      // A graph step that throws leaves operator state partly applied, so the
      // Effect fails closed: the source-error path reports once and disposes,
      // as a live query does on the same throw.
      this.onSourceError(normalizeError(error))
    } finally {
      this.isGraphRunning = false
    }
  }

  private runGraphToQuiescence(): void {
    // A handler or provider may have disposed the Effect, clearing the graph.
    if (this.isDisposed()) return
    const graph = this.graph!
    if (!graph.pendingWork()) this.loadMoreIfNeeded()
    // Ordered refill can also dispose the runner between graph steps.
    while (!this.isDisposed() && graph.pendingWork()) {
      graph.run()
      // A handler (via onBatchProcessed) or source error callback may have
      // called dispose() during graph.run(). Stop early to avoid operating
      // on stale state.
      if (this.disposed) break
      // After each step, check if ordered queries need more data.
      // loadMoreIfNeeded may send data to D2 inputs (via requestLimitedSnapshot),
      // causing pendingWork() to return true for the next iteration.
      this.loadMoreIfNeeded()
    }
  }

  /** Classify accumulated changes into DeltaEvents and invoke the callback */
  private flushPendingChanges(): void {
    if (this.pendingChanges.size === 0) {
      this.normallyChangedKeys.clear()
      return
    }

    if (
      this.orderedPublicationFailed ||
      this.pendingOrderedPublications.size > 0
    ) {
      return
    }

    if (this.hasPendingJoinedFilterWork()) {
      return
    }

    const shouldPublish = !this.skipInitial || this.initialLoadComplete

    const events: Array<DeltaEvent<TRow, TKey>> = []

    for (const [key, changes] of this.pendingChanges) {
      const event = classifyDelta<TRow, TKey>(
        key as TKey,
        changes,
        this.publishedRows,
        !this.normallyChangedKeys.has(key),
      )
      if (event) {
        if (event.type === `exit`) this.publishedRows.delete(key)
        else if (this.publishedRows instanceof Map)
          this.publishedRows.set(key, event.value)
        else this.publishedRows.add(key)
        if (shouldPublish) events.push(event)
      }
    }

    this.pendingChanges = new Map()
    this.normallyChangedKeys.clear()

    if (events.length > 0) {
      this.onBatchProcessed(events)
    }
  }

  /** Check the source-readiness part of initial readiness for every source. */
  private sourcesPermitInitialReadiness(): boolean {
    return this.collectionSources.every(({ collection }) =>
      sourcePermitsInitialReadiness(collection),
    )
  }

  /** Latch the Effect's initial gate and report whether it has been reached. */
  private latchReady(): boolean {
    if (!this.reachedReady && this.canCompleteInitialLoad()) {
      this.reachedReady = true
      // A problem the sources already show when the gate opens is the first
      // change the app hears of. A healthy gate's tree is known without an
      // announcement, so a health:change for the status change that opened
      // the gate repeats nothing.
      const tree = this.healthTree()
      if (tree.hasErrors) this.reportHealth()
      else this.reportedTree = tree
    }
    return this.reachedReady
  }

  /** The health tree for this effect's sources, in query order. */
  private healthTree(): HealthNode {
    return healthNode(this, undefined, {
      alias: `root`,
      collectionId: `effect`,
      kind: `live-query`,
      status: this.reachedReady ? `ready` : `loading`,
      failureReason: null,
      error: null,
      reloading: false,
      sources: this.collectionSources.map(({ sourceId, alias, collection }) =>
        buildHealthTree(collection, { alias, id: sourceId }, this),
      ),
    })
  }

  private reportHealth(): void {
    if (this.disposed || !this.reachedReady || !this.onHealthChange) return
    // An unchanged tree keeps its identity; report each change once.
    const tree = this.healthTree()
    if (tree === this.reportedTree) return
    this.reportedTree = tree
    this.onHealthChange(tree)
  }

  private canCompleteInitialLoad(): boolean {
    return (
      !this.orderedPublicationFailed &&
      this.pendingOrderedPublications.size === 0 &&
      this.pendingInitialLoads.size === 0 &&
      !this.hasPendingJoinedFilterWork() &&
      this.sourcesPermitInitialReadiness()
    )
  }

  private hasPendingJoinedFilterWork(): boolean {
    return Object.values(this.optimizableOrderByCollections).some((info) =>
      info.joinedFilterSourceIds?.some((sourceId) =>
        this.hasPendingJoinedWork(sourceId),
      ),
    )
  }

  /**
   * Build subscription options for an alias based on whether it uses ordered
   * loading, is lazy, or should pass orderBy/limit hints.
   */
  private buildSubscriptionOptions(
    alias: string,
    isLazy: boolean,
    orderByInfo: OrderByOptimizationInfo | undefined,
    whereExpression: BasicExpression<boolean> | undefined,
  ): {
    includeInitialState?: boolean
    whereExpression?: BasicExpression<boolean>
    orderBy?: any
    limit?: number
  } {
    if (this.query.limit === 0) {
      return { includeInitialState: false, whereExpression }
    }

    // Ordered aliases explicitly disable initial state — data is loaded
    // via requestLimitedSnapshot/requestSnapshot after subscription setup.
    if (orderByInfo) {
      return { includeInitialState: false, whereExpression }
    }

    const includeInitialState = !isLazy

    // For unordered subscriptions, pass orderBy/limit hints so on-demand
    // collections can optimise server-side fetching.
    const hints = computeSubscriptionOrderByHints(
      this.query,
      alias,
      this.queryCompareOptions,
    )

    return {
      includeInitialState,
      whereExpression,
      ...(hints.orderBy ? { orderBy: hints.orderBy } : {}),
      ...(hints.limit !== undefined ? { limit: hints.limit } : {}),
    }
  }

  /**
   * After each graph run step, check if any ordered query's topK operator
   * needs more data. If so, load more rows via requestLimitedSnapshot.
   */
  private loadMoreIfNeeded(): void {
    for (const loader of this.orderedLoaders.values()) {
      try {
        loader.loadMore()
      } catch (error) {
        if (
          !this.disposed &&
          !Object.values(this.subscriptions).some((subscription) =>
            Object.is(subscription.lastError, error),
          )
        )
          throw error
      }
    }
  }

  private hasPendingJoinedWork(joinedSourceId: string): boolean {
    return hasPendingJoinedSourceWork(
      joinedSourceId,
      this.lazySourcesCallbacks,
      this.subscriptions,
      (planId) => this.demand?.hasPendingDemand(planId) ?? false,
    )
  }

  /** Tear down subscriptions and clear state */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.subscribedToAllCollections = false

    // Release every source in one pass; the first failure wins after the
    // peers finish. A reentrant dispose returns at the guard above, so this
    // call still owns each release exactly once.
    try {
      runAllCallbacks(this.unsubscribeCallbacks)
    } finally {
      this.unsubscribeCallbacks.clear()
      this.clearPipelineState()
    }
  }

  private clearPipelineState(): void {
    this.sentToD2RowsBySource.clear()
    this.pendingChanges.clear()
    this.pendingSilentChanges.clear()
    this.normalDuringSilent.length = 0
    this.normallyChangedKeys.clear()
    this.publishedRows.clear()
    this.pendingOrderedPublications.clear()
    this.pendingInitialLoads.clear()
    this.orderedPublicationFailed = false
    this.lazySources.clear()
    this.demand?.clear()
    this.builderDependencies.clear()
    for (const loader of this.orderedLoaders.values()) loader.dispose()
    this.orderedLoaders.clear()

    // Clear mutable objects
    for (const key of Object.keys(this.lazySourcesCallbacks)) {
      delete this.lazySourcesCallbacks[key]
    }
    for (const key of Object.keys(this.optimizableOrderByCollections)) {
      delete this.optimizableOrderByCollections[key]
    }

    // graph.run() keeps its own stack reference. The disposed guard prevents
    // another step or new input; clearing our references does not destroy it.
    this.graph = undefined
    this.inputs = undefined
    this.sourceWhereClauses = undefined
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getHandlerForEvent<TRow extends object, TKey extends string | number>(
  event: DeltaEvent<TRow, TKey>,
  config: EffectConfig<TRow, TKey>,
): EffectEventHandler<TRow, TKey> | undefined {
  switch (event.type) {
    case `enter`:
      return config.onEnter
    case `exit`:
      return config.onExit
    case `update`:
      return config.onUpdate
  }
}

/**
 * Accumulate D2 output multiplicities into per-key effect changes.
 * Tracks both insert values (new) and delete values (old) separately
 * so that update and exit events can include previousValue.
 */
function accumulateEffectChanges<T>(
  acc: Map<unknown, EffectChanges<T>>,
  [[key, tupleData], multiplicity]: [
    [unknown, [any, string | undefined]],
    number,
  ],
): Map<unknown, EffectChanges<T>> {
  const [value] = tupleData as [T, string | undefined]

  const changes: EffectChanges<T> = acc.get(key) || {
    deletes: 0,
    inserts: 0,
  }

  if (multiplicity < 0) {
    changes.deletes += Math.abs(multiplicity)
    // Keep only the first delete value — this is the pre-batch state
    changes.deleteValue ??= value
  } else if (multiplicity > 0) {
    changes.inserts += multiplicity
    // Always overwrite with the latest insert — this is the post-batch state
    changes.insertValue = value
  }

  acc.set(key, changes)
  return acc
}

/** Interpret a D2 batch against the preceding coherent result membership. */
function classifyDelta<TRow extends object, TKey extends string | number>(
  key: TKey,
  changes: EffectChanges<TRow>,
  publishedRows: ReadonlySet<unknown> | ReadonlyMap<unknown, TRow>,
  // Only deep-equal source replacements touched this output. They reach the
  // graph so that reference predicates can re-evaluate, and a row they leave
  // in the result with an equal value did not change.
  silentReplacement: boolean,
): DeltaEvent<TRow, TKey> | undefined {
  const { inserts, deletes, insertValue, deleteValue } = changes
  const wasPresent = publishedRows.has(key)
  const previousValue =
    publishedRows instanceof Map ? publishedRows.get(key) : deleteValue
  const isPresent = Number(wasPresent) + inserts - deletes > 0

  if (!wasPresent && isPresent) {
    // Row entered the query result
    return { type: `enter`, key, value: insertValue! }
  }

  if (wasPresent && !isPresent) {
    // Row exited the query result — value is the exiting value,
    // previousValue is omitted (it would be identical to value)
    return { type: `exit`, key, value: previousValue! }
  }

  if (
    wasPresent &&
    isPresent &&
    insertValue !== undefined &&
    !(silentReplacement && sameRowValue(previousValue, insertValue)) &&
    (publishedRows instanceof Set ||
      !samePublishedValue(previousValue, insertValue))
  ) {
    // Unordered Effects preserve all graph updates without comparing values.
    // Ordered repairs compare with the preceding coherent publication: -0
    // and 0 are distinct row values (FID-1), and a class instance equals
    // only itself.
    return {
      type: `update`,
      key,
      value: insertValue,
      previousValue: previousValue!,
    }
  }

  // The row was absent at both cuts, or an ordered repair kept an equal value.
  return undefined
}

/** Track a promise in the in-flight set, automatically removing on settlement */
function trackPromise(
  promise: Promise<void>,
  inFlightHandlers: Set<Promise<void>>,
): void {
  inFlightHandlers.add(promise)
  const finish = () => {
    inFlightHandlers.delete(promise)
  }
  void promise.then(finish, finish)
}

/** Report an error to the onError callback or console */
function reportError<TRow extends object, TKey extends string | number>(
  error: unknown,
  event: DeltaEvent<TRow, TKey>,
  onError?: (error: Error, event: DeltaEvent<TRow, TKey>) => void,
): void {
  const normalised = normalizeError(error)
  if (onError) {
    try {
      onError(normalised, event)
    } catch (onErrorError) {
      // Don't let onError errors propagate
      console.error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `[Effect] Error in onError handler:`
          : codedMessage(224),
        onErrorError,
      )
      console.error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `[Effect] Original error:`
          : codedMessage(225),
        normalised,
      )
    }
  } else {
    console.error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `[Effect] Unhandled error in handler:`
        : codedMessage(226),
      normalised,
    )
  }
}
