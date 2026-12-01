import { createCollection } from './collection/index.js'
import { validateCollectionIndexing } from './collection/validate-indexing.js'
import {
  collectionOptionsBrand,
  collectionOptionsClaim,
  collectionOptionsFactory,
  hasCollectionOptionsBrand,
} from './collection-options.js'
import { TransactionScope } from './transactions.js'
import { getBuilderFromConfig } from './query/live/collection-registry.js'
import { createLiveQueryCollection } from './query/live-query-collection.js'
import { createLiveQueryObserver } from './live-query-observer.js'
import { LiveQueryObserverClient } from './live-query-observer-client.js'
import { createDeferred } from './deferred.js'
import {
  getLiveQueryHash,
  getLiveQueryRowOptions,
  getPreparedLiveQuerySources,
  prepareLiveQueryValue,
  resumeDeferredLiveQueryCollections,
} from './live-query-options.js'
import { codedMessage, devBuild } from './error-message.js'
import { truncatesSourceKey } from './collection/state.js'
import type { LiveQueryObserverClientHost } from './live-query-observer-client.js'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type { Collection } from './collection/index.js'
import type { CollectionOptionsIdentity } from './collection-options.js'
import type { Deferred } from './deferred.js'
import type {
  CollectionConfig,
  InferSchemaInput,
  InferSchemaOutput,
  NonSingleResult,
  SingleResult,
  TransactionConfig,
  UtilsRecord,
} from './types.js'
import type {
  DeferredLiveQueryCollections,
  LiveQueryOptions,
  LiveQueryRowOptions,
} from './live-query-options.js'
import type {
  CollectionStateManager,
  PendingMetadataWrite,
  SourceTruncate,
} from './collection/state.js'

const collectionConfigFactory: unique symbol = Symbol.for(
  `@tanstack/db.collectionConfig.factory`,
) as never

type AnyCollectionConfig = CollectionConfig<any, any, any, any>

export type CollectionOptions<
  T extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
  TSchema extends StandardSchemaV1 = never,
  TUtils extends UtilsRecord = UtilsRecord,
> = CollectionOptionsIdentity<T, TKey, TSchema, TUtils, DbClient>

type AnyCollectionOptions = CollectionOptions<any, any, any, any>
type AnyCollection = Collection<any, any, any, any, any>

function sameSourcesAtEachPosition(
  left: ReadonlyArray<AnyCollection>,
  right: ReadonlyArray<AnyCollection>,
): boolean {
  return (
    left.length === right.length &&
    left.every((source, index) => source === right[index])
  )
}

type DescriptorFromConfig<TConfig extends AnyCollectionConfig> =
  TConfig extends {
    getKey: (item: infer T) => infer TKey
  }
    ? CollectionOptions<
        Extract<T, object>,
        Extract<TKey, string | number>,
        TConfig extends {
          schema: infer TSchema extends StandardSchemaV1
        }
          ? TSchema
          : never,
        TConfig extends {
          utils: infer TUtils extends UtilsRecord
        }
          ? TUtils
          : UtilsRecord
      > &
        (TConfig extends SingleResult ? SingleResult : NonSingleResult)
    : never

type CollectionConfigWithFactory<TConfig extends AnyCollectionConfig> =
  TConfig & {
    readonly [collectionConfigFactory]: (client: DbClient) => TConfig
  }

/**
 * Adds a fresh-config materializer to an adapter options object.
 *
 * Adapter option creators should use this so a module-scoped descriptor can be
 * materialized safely by more than one DbClient.
 */
export function withCollectionConfigFactory<
  TConfig extends AnyCollectionConfig,
>(
  config: TConfig,
  factory: (client: DbClient) => TConfig,
  claim?: () => void | (() => void),
): CollectionConfigWithFactory<TConfig> {
  Object.defineProperty(config, collectionConfigFactory, {
    value: factory,
    enumerable: false,
  })
  if (claim) {
    Object.defineProperty(config, collectionOptionsClaim, {
      value: claim,
      enumerable: true,
    })
  }
  return config as CollectionConfigWithFactory<TConfig>
}

export type CollectionMaterializeOptions<T extends object> = {
  initialData?: Array<T>
}

export type DehydratedCollectionRow<
  T extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> = {
  key: TKey
  value: T
  metadata?: unknown
}

export type DehydratedCollectionChunk<
  T extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> = {
  collectionId: string
  rows: Array<DehydratedCollectionRow<T, TKey>>
  syncMeta?: unknown
}

export type DehydratedLiveQuery = {
  queryHash: string
  dehydratedAt: number
  /** Earlier ordinary markup may precede a shared Suspense result. */
  initialSnapshot?: DehydratedLiveQueryResult
  snapshot?: DehydratedLiveQueryResult
  promise?: Promise<DehydratedLiveQueryResult>
}

export type DehydratedLiveQueryResult<
  T extends object = object,
  TKey extends string | number = string | number,
> = {
  rows: Array<DehydratedCollectionRow<T, TKey>>
  /** An initial SSR view may precede query readiness. Omitted means ready. */
  status?: `loading` | `error`
}

export type DehydratedDbState = {
  collections: Array<DehydratedCollectionChunk>
  liveQueries?: Array<DehydratedLiveQuery>
}

export type DbClientLiveQueryState = `pending` | `success` | `error`

export type DbClientLiveQuery = {
  readonly queryHash: string
  readonly dehydratedAt: number
  readonly status: DbClientLiveQueryState
  readonly promise: Promise<void>
  /** Initial hydration view retained while a local preload completes. */
  readonly initialSnapshot?: DehydratedLiveQueryResult
  readonly snapshot?: DehydratedLiveQueryResult
  readonly error?: unknown
}

export type DbClientEvent =
  | {
      type: `liveQueryAdded` | `liveQueryUpdated`
      query: DbClientLiveQuery
    }
  | {
      type: `liveQueryStreamError`
      error: unknown
    }

export type DehydrateDbClientOptions = {
  shouldDehydrateCollection?: (collection: Collection) => boolean
  shouldDehydrateLiveQuery?: (query: DbClientLiveQuery) => boolean
}

type CollectionRecord = {
  collection: AnyCollection
  shouldDehydrate: boolean
  hydrated: boolean
}

type LiveQueryRecord = {
  rowOptions?: LiveQueryRowOptions
  queryHash: string
  sources?: ReadonlyArray<AnyCollection>
  dehydratedAt: number
  status: DbClientLiveQueryState
  promise: Promise<void>
  resultPromise: Promise<DehydratedLiveQueryResult>
  succeed: (snapshot: DehydratedLiveQueryResult) => void
  fail: (error: unknown) => void
  initialSnapshot?: DehydratedLiveQueryResult
  snapshot?: DehydratedLiveQueryResult
  error?: unknown
}

export type DbClientOptions = Record<string, unknown>

export function collectionOptions<
  T extends StandardSchemaV1,
  TKey extends string | number,
  TUtils extends UtilsRecord,
>(
  options: CollectionConfig<InferSchemaOutput<T>, TKey, T, TUtils> & {
    schema: T
  } & NonSingleResult,
): CollectionOptions<InferSchemaOutput<T>, TKey, T, TUtils> & NonSingleResult
export function collectionOptions<
  T extends StandardSchemaV1,
  TKey extends string | number,
  TUtils extends UtilsRecord,
>(
  options: CollectionConfig<InferSchemaOutput<T>, TKey, T, TUtils> & {
    schema: T
  } & SingleResult,
): CollectionOptions<InferSchemaOutput<T>, TKey, T, TUtils> & SingleResult
export function collectionOptions<
  T extends object,
  TKey extends string | number = string | number,
  TUtils extends UtilsRecord = UtilsRecord,
>(
  options: CollectionConfig<T, TKey, never, TUtils> & {
    schema?: never
  } & NonSingleResult,
): CollectionOptions<T, TKey, never, TUtils> & NonSingleResult
export function collectionOptions<
  T extends object,
  TKey extends string | number = string | number,
  TUtils extends UtilsRecord = UtilsRecord,
>(
  options: CollectionConfig<T, TKey, never, TUtils> & {
    schema?: never
  } & SingleResult,
): CollectionOptions<T, TKey, never, TUtils> & SingleResult
export function collectionOptions<TConfig extends AnyCollectionConfig>(
  id: string,
  factory: (client: DbClient) => TConfig,
): DescriptorFromConfig<TConfig>
export function collectionOptions(
  optionsOrId: AnyCollectionConfig | string,
  explicitFactory?: (client: DbClient) => unknown,
): any {
  const config = typeof optionsOrId === `string` ? undefined : optionsOrId
  const id = typeof optionsOrId === `string` ? optionsOrId : optionsOrId.id

  if (!id) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `collectionOptions requires a non-empty explicit id so the descriptor is stable across DbClient instances and SSR boundaries.`
        : codedMessage(88),
    )
  }

  if (typeof optionsOrId === `string` && !explicitFactory) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `collectionOptions("${id}") requires a factory as its second argument.`
        : codedMessage(89, { id }),
    )
  }

  const reusableFactory:
    ((client: DbClient) => AnyCollectionConfig) | undefined = config
    ? (config as CollectionConfigWithFactory<AnyCollectionConfig>)[
        collectionConfigFactory
      ]
    : (explicitFactory as
        ((client: DbClient) => AnyCollectionConfig) | undefined)

  let owner: DbClient | undefined
  const materialize = (client: DbClient): AnyCollectionConfig => {
    let materialized: AnyCollectionConfig

    if (reusableFactory) {
      materialized = reusableFactory(client)
    } else {
      if (owner && owner !== client) {
        throw new Error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `Collection descriptor "${id}" was created from a concrete config that cannot be safely reused across DbClient instances. ` +
                `Use collectionOptions("${id}", (client) => adapterCollectionOptions(...)) or an adapter options creator that supports DbClient materialization.`
            : codedMessage(90, { id }),
        )
      }
      owner = client
      materialized = config!
    }

    if (materialized.id !== undefined && materialized.id !== id) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Collection descriptor "${id}" materialized a config with id "${materialized.id}". Descriptor and collection ids must match.`
          : codedMessage(91, { id, materializedId: materialized.id }),
      )
    }

    return materialized.id === id ? materialized : { ...materialized, id }
  }

  const descriptor = {
    id,
    ...((config as { singleResult?: boolean } | undefined)?.singleResult ===
    true
      ? { singleResult: true as const }
      : {}),
  } as Record<PropertyKey, unknown>

  Object.defineProperties(descriptor, {
    [collectionOptionsBrand]: {
      value: true,
      enumerable: false,
    },
    [collectionOptionsFactory]: {
      value: materialize,
      enumerable: false,
    },
  })

  return Object.freeze(descriptor) as CollectionOptions<
    any,
    string | number,
    any,
    UtilsRecord
  >
}

export function isCollectionOptions(
  value: unknown,
): value is CollectionOptions<any, string | number, any, UtilsRecord> {
  return hasCollectionOptionsBrand(value)
}

/**
 * A late hydration seed cannot supersede committed adapter work. Row data
 * and row metadata are separate objects, so each has its own lookup. A
 * wrapping sync's committed transactions that it has not handed to this
 * Collection yet count as committed adapter work.
 */
function createAdapterAuthorityLookups<TKey extends string | number>(
  state: CollectionStateManager<any, TKey, any, any>,
): {
  rows: (key: TKey) => boolean
  metadata: (key: TKey) => boolean
} {
  const rowKeys = new Set<TKey>()
  const metadataKeys = new Set<TKey>()
  // The latest source truncate, with the held seeds a schema reset kept.
  let truncate: SourceTruncate<TKey> | undefined =
    state.hasAppliedAdapterTruncate
      ? {
          truncate: true,
          preserveHydrationSeedKeys: state.adapterTruncateKeptKeys,
          sourceTruncate: true,
        }
      : undefined
  for (const transaction of [
    ...state
      .getPendingSyncTransactions()
      .filter((pending) => pending.committed),
    ...state.getStagedSyncTransactions(),
  ]) {
    if (
      transaction.truncate &&
      (!transaction.preserveHydrationSeedKeys || transaction.sourceTruncate)
    )
      truncate = transaction
    for (const operation of transaction.operations)
      if (!transaction.preserveHydrationSeedKeys?.has(operation.key as TKey))
        rowKeys.add(operation.key as TKey)
    for (const key of transaction.rowMetadataWrites.keys())
      if (!(
        transaction.preserveHydrationMetadata?.get(key) ??
        transaction.preserveHydrationSeedKeys?.has(key)
      ))
        metadataKeys.add(key)
  }
  return {
    rows: (key) =>
      (truncate !== undefined && truncatesSourceKey(truncate, key)) ||
      rowKeys.has(key) ||
      state.appliedAdapterKeys?.get(key) === true ||
      (state.syncedData.has(key) && !state.hydrationSeedKeys.has(key)),
    // A key whose row an applied adapter write deleted is in the map too.
    metadata: (key) =>
      (truncate !== undefined && truncatesSourceKey(truncate, key)) ||
      metadataKeys.has(key) ||
      state.appliedAdapterKeys?.has(key) === true,
  }
}

export class DbClient {
  private collectionsById = new Map<string, CollectionRecord>()
  private pendingHydration = new Map<string, Array<DehydratedCollectionChunk>>()
  private liveQueries = new Map<string, LiveQueryRecord>()
  // A committed reader cannot consume a later boundary's server snapshot.
  // Retain transported records for server getters until this client cleans up.
  private hydratedLiveQueries = new Map<string, LiveQueryRecord>()
  private ssrQueryWaiters = new Map<
    string,
    Deferred<void> | { cause: unknown }
  >()
  private ssrStreamFailure: { cause: unknown } | undefined
  private preloadedLiveQueries = new Map<
    string,
    {
      collection: AnyCollection
      observer: { dispose: () => void }
      sources: ReadonlyArray<AnyCollection>
    }
  >()
  private liveQueryResources = new Map<object, () => Promise<void>>()
  private listeners = new Set<(event: DbClientEvent) => void>()
  private ssrStreamingEnabled = false
  private ssrServerCleanupEnabled = false
  private lastLiveQueryTimestamp = 0
  private readonly transactionScope = new TransactionScope()

  constructor(private readonly options: DbClientOptions = {}) {}

  getDependency<T>(key: string): T | undefined {
    return this.options[key] as T | undefined
  }

  requireDependency<T>(key: string): T {
    const dependency = this.getDependency<T>(key)
    if (dependency === undefined) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `DbClient is missing the required "${key}" dependency. Pass it explicitly when constructing the client: new DbClient({ ${key} }).`
          : codedMessage(92, { key }),
      )
    }
    return dependency
  }

  get activeTransaction() {
    return this.transactionScope.getActiveTransaction()
  }

  createTransaction<T extends object = Record<string, unknown>>(
    config: TransactionConfig<T>,
  ) {
    return this.transactionScope.createTransaction(config)
  }

  preloadLiveQuery(options: LiveQueryOptions): Promise<void> {
    const deferredCollections: DeferredLiveQueryCollections = new Set()
    let started:
      | {
          result: Promise<void>
          registration?: { queryHash: string; record: LiveQueryRecord }
        }
      | undefined
    let primaryFailure: { error: unknown } | undefined
    try {
      started = this.startLiveQueryPreload(options, deferredCollections)
    } catch (error) {
      primaryFailure = { error }
    }

    let resumeFailure: { error: unknown } | undefined
    try {
      resumeDeferredLiveQueryCollections(deferredCollections, true)
    } catch (error) {
      resumeFailure = { error }
    }
    if (primaryFailure) throw primaryFailure.error
    if (resumeFailure) {
      const registration = started?.registration
      if (
        registration &&
        this.liveQueries.get(registration.queryHash) === registration.record
      ) {
        registration.record.fail(resumeFailure.error)
        this.discardPreloadedLiveQuery(registration.queryHash)
      }
      void started?.result.catch(() => {})
      throw resumeFailure.error
    }
    return started!.result
  }

  private discardPreloadedLiveQuery(queryHash: string): void {
    const preloaded = this.preloadedLiveQueries.get(queryHash)
    if (!preloaded) return
    preloaded.observer.dispose()
    void preloaded.collection.cleanup({ dependents: true }).catch(() => {})
    this.preloadedLiveQueries.delete(queryHash)
  }

  private startLiveQueryPreload(
    options: LiveQueryOptions,
    deferredCollections: DeferredLiveQueryCollections,
  ): {
    result: Promise<void>
    registration?: { queryHash: string; record: LiveQueryRecord }
  } {
    const prepared = prepareLiveQueryValue(options, this, deferredCollections)
    validateCollectionIndexing(prepared as LiveQueryOptions)
    const queryHash = getLiveQueryHash(prepared, options.queryKey)
    const sources = getPreparedLiveQuerySources(prepared)
    const existing = this.liveQueries.get(queryHash)
    const rowOptions = getLiveQueryRowOptions(prepared)
    this._assertLiveQuerySources(queryHash, sources, rowOptions)
    if (
      existing &&
      (existing.status === `pending` ||
        (existing.status === `success` &&
          existing.snapshot?.status === undefined))
    ) {
      return { result: existing.promise }
    }

    this.discardPreloadedLiveQuery(queryHash)

    const collection = createLiveQueryCollection({
      ...(prepared as LiveQueryOptions),
      startSync: true,
    }) as AnyCollection
    const observer = createLiveQueryObserver(collection, {
      client: this,
      queryHash,
      mode: `wholesale`,
    })
    this.preloadedLiveQueries.set(queryHash, {
      collection,
      observer,
      sources,
    })

    const result = this._registerLiveQuery(
      queryHash,
      collection.preload().then(() => observer.dehydrate()),
      sources,
      rowOptions,
    )
    return {
      result,
      registration: { queryHash, record: this.liveQueries.get(queryHash)! },
    }
  }

  collection<
    T extends StandardSchemaV1,
    TKey extends string | number,
    TUtils extends UtilsRecord,
  >(
    options: CollectionOptions<InferSchemaOutput<T>, TKey, T, TUtils> &
      NonSingleResult,
    materializeOptions?: CollectionMaterializeOptions<InferSchemaInput<T>>,
  ): Collection<InferSchemaOutput<T>, TKey, TUtils, T, InferSchemaInput<T>> &
    NonSingleResult
  collection<
    T extends StandardSchemaV1,
    TKey extends string | number,
    TUtils extends UtilsRecord,
  >(
    options: CollectionOptions<InferSchemaOutput<T>, TKey, T, TUtils> &
      SingleResult,
    materializeOptions?: CollectionMaterializeOptions<InferSchemaInput<T>>,
  ): Collection<InferSchemaOutput<T>, TKey, TUtils, T, InferSchemaInput<T>> &
    SingleResult
  collection<
    T extends object,
    TKey extends string | number = string | number,
    TUtils extends UtilsRecord = UtilsRecord,
  >(
    options: CollectionOptions<T, TKey, never, TUtils> & NonSingleResult,
    materializeOptions?: CollectionMaterializeOptions<T>,
  ): Collection<T, TKey, TUtils, never, T> & NonSingleResult
  collection<
    T extends object,
    TKey extends string | number = string | number,
    TUtils extends UtilsRecord = UtilsRecord,
  >(
    options: CollectionOptions<T, TKey, never, TUtils> & SingleResult,
    materializeOptions?: CollectionMaterializeOptions<T>,
  ): Collection<T, TKey, TUtils, never, T> & SingleResult
  collection(
    options: AnyCollectionOptions,
    materializeOptions?: CollectionMaterializeOptions<any>,
  ): AnyCollection {
    return this.materializeCollection(options, materializeOptions, false)
  }

  /** @internal */
  _materializeCollectionForRender<
    T extends object,
    TKey extends string | number,
    TSchema extends StandardSchemaV1,
    TUtils extends UtilsRecord,
  >(
    options: CollectionOptions<T, TKey, TSchema, TUtils>,
  ): Collection<
    T,
    TKey,
    TUtils,
    TSchema,
    [TSchema] extends [never] ? T : InferSchemaInput<TSchema>
  > {
    return this.materializeCollection(options, undefined, true)
  }

  private materializeCollection(
    options: AnyCollectionOptions,
    materializeOptions: CollectionMaterializeOptions<any> | undefined,
    deferSyncStart: boolean,
  ): AnyCollection {
    const existing = this.collectionsById.get(options.id)
    if (existing) {
      return this.reuseMaterializedCollection(existing, deferSyncStart)
    }

    const config = options[collectionOptionsFactory](this)
    const materializedDuringFactory = this.collectionsById.get(options.id)
    if (materializedDuringFactory) {
      return this.reuseMaterializedCollection(
        materializedDuringFactory,
        deferSyncStart,
      )
    }

    const shouldStartSync = config.startSync === true
    const collection = createCollection({
      ...config,
      startSync: false,
    } as any)
    collection._setTransactionScope(this.transactionScope)
    collection._state.enableHydrationAuthorityTracking()
    if (deferSyncStart) {
      collection._deferSyncStart()
    }

    this.collectionsById.set(collection.id, {
      collection,
      shouldDehydrate: !deferSyncStart,
      hydrated: this.pendingHydration.has(collection.id),
    })

    if (materializeOptions?.initialData?.length) {
      this.applyRows(
        collection,
        {
          collectionId: collection.id,
          rows: materializeOptions.initialData.map((value) => ({ value })),
        },
        `initialData`,
      )
    }

    const pendingChunks = this.pendingHydration.get(collection.id)
    if (pendingChunks) {
      for (const chunk of pendingChunks) {
        this.applyRows(collection, chunk, `hydration`)
      }
      this.pendingHydration.delete(collection.id)
    }

    if (shouldStartSync) {
      collection.startSyncImmediate()
    }

    return collection
  }

  private reuseMaterializedCollection(
    record: CollectionRecord,
    deferSyncStart: boolean,
  ): AnyCollection {
    if (deferSyncStart) {
      record.collection._deferSyncStart()
    } else {
      record.shouldDehydrate = true
    }
    return record.collection
  }

  dehydrate(options: DehydrateDbClientOptions = {}): DehydratedDbState {
    const collections: Array<DehydratedCollectionChunk> = []

    for (const {
      collection,
      shouldDehydrate,
    } of this.collectionsById.values()) {
      const collectionDecision = options.shouldDehydrateCollection?.(collection)
      if (
        getBuilderFromConfig(collection.config) ||
        collectionDecision === false ||
        (!shouldDehydrate && collectionDecision !== true)
      ) {
        continue
      }

      const rows = Array.from(collection._state.syncedData.entries()).map(
        ([key, value]) => {
          const metadata = collection._state.syncedMetadata.get(key)
          return {
            key,
            value,
            ...(metadata === undefined ? {} : { metadata }),
          }
        },
      )

      collections.push({
        collectionId: collection.id,
        rows,
        syncMeta: collection.config.sync.exportSyncMeta?.(),
      })
    }

    const liveQueries = Array.from(this.liveQueries.values()).flatMap(
      (query): Array<DehydratedLiveQuery> => {
        const decision = options.shouldDehydrateLiveQuery?.(query)
        const shouldDehydrate =
          decision ??
          (query.status === `success` || query.snapshot !== undefined)
        if (!shouldDehydrate || query.status === `error`) {
          return []
        }

        return [
          {
            queryHash: query.queryHash,
            dehydratedAt: query.dehydratedAt,
            ...(query.initialSnapshot &&
            query.initialSnapshot !== query.snapshot
              ? { initialSnapshot: query.initialSnapshot }
              : {}),
            ...(query.snapshot ? { snapshot: query.snapshot } : {}),
            ...(query.status === `pending` &&
            (!query.snapshot || this.ssrStreamingEnabled || decision === true)
              ? { promise: query.resultPromise }
              : {}),
          },
        ]
      },
    )

    return {
      collections,
      ...(liveQueries.length > 0 ? { liveQueries } : {}),
    }
  }

  hydrate(state: DehydratedDbState): void {
    for (const chunk of state.collections) {
      const record = this.collectionsById.get(chunk.collectionId)
      if (record) {
        record.hydrated = true
        this.applyRows(record.collection, chunk, `hydration`)
        continue
      }

      const pendingChunks = this.pendingHydration.get(chunk.collectionId) ?? []
      pendingChunks.push(chunk)
      this.pendingHydration.set(chunk.collectionId, pendingChunks)
    }

    for (const dehydratedQuery of state.liveQueries ?? []) {
      this.hydrateLiveQuery(dehydratedQuery)
    }
  }

  applyCollectionChunk(chunk: DehydratedCollectionChunk): void {
    this.hydrate({ collections: [chunk] })
  }

  subscribe(listener: (event: DbClientEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** @internal Supply transport behavior without coupling ordinary observers to SSR. */
  _bindLiveQueryObserver<T extends object, TKey extends string | number>(
    collection: Collection<T, TKey, any> | null,
    queryHash: string | undefined,
    suspendUntilReady: boolean,
    host: LiveQueryObserverClientHost<T, TKey>,
  ): LiveQueryObserverClient<T, TKey> {
    return new LiveQueryObserverClient(
      this,
      collection,
      queryHash,
      suspendUntilReady,
      host,
    )
  }

  /** @internal Normalized source transport carries rows, not readiness. */
  _hasSsrCollectionSnapshot(collection: AnyCollection): boolean {
    const sources = getBuilderFromConfig(
      collection.config,
    )?.getSourceCollections()
    if (sources)
      return sources.every((source) => this._hasSsrCollectionSnapshot(source))
    const record = this.collectionsById.get(collection.id)
    return (
      record?.collection === collection &&
      (record.shouldDehydrate || record.hydrated)
    )
  }

  /** @internal */
  _setSsrStreamingEnabled(enabled: boolean): void {
    if (enabled && !this.ssrStreamingEnabled) {
      this.ssrStreamFailure = undefined
      this.ssrQueryWaiters.clear()
    } else if (!enabled && this.ssrStreamingEnabled && !this.ssrStreamFailure)
      this.failSsrQueryWaiters(
        new Error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `The DB stream ended before the server-rendered query snapshot arrived.`
            : codedMessage(253),
        ),
      )
    this.ssrStreamingEnabled = enabled
  }

  /** @internal Wait for transport without claiming or starting a local source. */
  _waitForSsrLiveQuery(
    queryHash: string,
    forHydration = false,
  ): Promise<void> | undefined {
    let waiter = this.ssrQueryWaiters.get(queryHash)
    if (waiter && `cause` in waiter) throw waiter.cause
    if (!forHydration || this.hydratedLiveQueries.has(queryHash)) return
    if (this.ssrStreamFailure) {
      this.ssrQueryWaiters.set(queryHash, this.ssrStreamFailure)
      throw this.ssrStreamFailure.cause
    }
    if (!this.ssrStreamingEnabled) return
    if (!waiter) {
      waiter = createDeferred<void>()
      waiter.promise.catch(() => {})
      this.ssrQueryWaiters.set(queryHash, waiter)
    }
    return waiter.promise
  }

  private failSsrQueryWaiters(cause: unknown): void {
    // The wrapper distinguishes a terminal undefined cause from an open stream.
    this.ssrStreamFailure ??= { cause }
    for (const [queryHash, waiter] of this.ssrQueryWaiters) {
      this.ssrQueryWaiters.set(queryHash, this.ssrStreamFailure)
      if (`promise` in waiter) waiter.reject(this.ssrStreamFailure.cause)
    }
  }

  /** @internal */
  _isSsrStreamingEnabled(): boolean {
    return this.ssrStreamingEnabled
  }

  /** @internal */
  _setSsrServerCleanupEnabled(enabled: boolean): void {
    this.ssrServerCleanupEnabled = enabled
  }

  /** @internal */
  _isSsrServerCleanupEnabled(): boolean {
    return this.ssrServerCleanupEnabled
  }

  /** @internal */
  _getLiveQuery(
    queryHash: string,
    forServerSnapshot = false,
  ): DbClientLiveQuery | undefined {
    return (
      (forServerSnapshot && this.hydratedLiveQueries.get(queryHash)) ||
      this.liveQueries.get(queryHash)
    )
  }

  /** @internal Reject incompatible local sources or row behavior for a reusable stream. */
  _assertLiveQuerySources(
    queryHash: string,
    sources: ReadonlyArray<AnyCollection>,
    rowOptions?: LiveQueryRowOptions,
  ): void {
    const record = this.liveQueries.get(queryHash)
    // A failed or consumed stream has no result to reuse and claims no sources.
    if (!record || record.status === `error`) return
    const priorSources =
      record.sources ?? this.preloadedLiveQueries.get(queryHash)?.sources
    if (
      (priorSources && !sameSourcesAtEachPosition(priorSources, sources)) ||
      (rowOptions &&
        record.rowOptions &&
        rowOptions.some(
          (option, index) => option !== record.rowOptions![index],
        ))
    ) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `DbClient cannot reuse live query "${queryHash}" with different source Collections or getKey/schema options. Use the same Collection objects and options, or a distinct query key.`
          : codedMessage(234, { queryHash }),
      )
    }
    record.rowOptions ??= rowOptions
    // Hydration has a portable hash but no server-side Collection objects.
    // The first local consumer claims them for later same-hash requests.
    if (!record.sources) record.sources = [...sources]
  }

  /** @internal */
  _consumeLiveQueryResult(queryHash: string, dehydratedAt: number): void {
    const record = this.liveQueries.get(queryHash)
    if (record?.dehydratedAt === dehydratedAt) {
      this.liveQueries.delete(queryHash)
    }
  }

  /** @internal Capture the first server view without starting acquisition. */
  _captureServerQuery(
    queryHash: string,
    snapshot: DehydratedLiveQueryResult,
    sources?: ReadonlyArray<AnyCollection>,
    rowOptions?: LiveQueryRowOptions,
  ): void {
    const existing = this.liveQueries.get(queryHash)
    if (existing) {
      if (sources) this._assertLiveQuerySources(queryHash, sources, rowOptions)
      if (
        existing.snapshot &&
        (snapshot.status === undefined || existing.initialSnapshot)
      )
        return
      if (snapshot.status !== undefined) existing.initialSnapshot ??= snapshot
      existing.snapshot ??= snapshot
      // A queued promise cannot carry an ordinary reader's later initial view.
      // Advance transport without replacing that promise or its source claim.
      existing.dehydratedAt = this.nextLiveQueryTimestamp()
      this.emit({ type: `liveQueryUpdated`, query: existing })
      return
    }
    const record = this.createLiveQueryRecord(
      queryHash,
      this.nextLiveQueryTimestamp(),
    )
    record.rowOptions = rowOptions
    record.sources = sources
    if (snapshot.status !== undefined) record.initialSnapshot = snapshot
    this.liveQueries.set(queryHash, record)
    this.emit({ type: `liveQueryAdded`, query: record })
    record.succeed(snapshot)
  }

  /** @internal */
  _registerLiveQuery(
    queryHash: string,
    promise: Promise<DehydratedLiveQueryResult>,
    sources?: ReadonlyArray<AnyCollection>,
    rowOptions?: LiveQueryRowOptions,
  ): Promise<void> {
    // Observe even a rejected incoming promise when a source conflict discards it.
    void Promise.resolve(promise).catch(() => {})
    if (sources) this._assertLiveQuerySources(queryHash, sources, rowOptions)
    const existing = this.liveQueries.get(queryHash)
    if (
      existing &&
      (existing.status === `pending` ||
        (existing.status === `success` &&
          existing.snapshot?.status === undefined))
    ) {
      return existing.promise
    }

    const record = this.createLiveQueryRecord(
      queryHash,
      this.nextLiveQueryTimestamp(),
    )
    record.rowOptions = rowOptions
    record.sources = sources
    record.initialSnapshot = existing?.initialSnapshot

    this.liveQueries.set(queryHash, record)
    this.emit({ type: `liveQueryAdded`, query: record })
    Promise.resolve(promise).then(record.succeed, record.fail)
    return record.promise
  }

  /** @internal */
  _registerLiveQueryResource(
    owner: object,
    cleanup: () => Promise<void>,
  ): () => void {
    this.liveQueryResources.set(owner, cleanup)
    return () => {
      if (this.liveQueryResources.get(owner) === cleanup) {
        this.liveQueryResources.delete(owner)
      }
    }
  }

  /** @internal */
  _failPendingLiveQueries(error: unknown): void {
    this.failSsrQueryWaiters(error)
    for (const record of this.liveQueries.values()) {
      if (record.status === `pending`) record.fail(error)
    }
    this.emit({ type: `liveQueryStreamError`, error })
  }

  async cleanup(): Promise<void> {
    try {
      const materializedCollections = Array.from(
        this.collectionsById.values(),
        ({ collection }) => collection,
      )
      const preloadedQueries = Array.from(this.preloadedLiveQueries.values())
      const liveQueryCollections = new Set([
        ...preloadedQueries.map(({ collection }) => collection),
        ...materializedCollections.filter((collection) =>
          getBuilderFromConfig(collection.config),
        ),
      ])

      for (const { observer } of preloadedQueries) observer.dispose()

      const cleanupResults = [
        ...(await Promise.allSettled(
          Array.from(this.liveQueryResources.values(), (cleanup) => cleanup()),
        )),
        ...(await Promise.allSettled(
          Array.from(liveQueryCollections, (collection) =>
            collection.cleanup({ dependents: true }),
          ),
        )),
        ...(await Promise.allSettled(
          materializedCollections
            .filter((collection) => !liveQueryCollections.has(collection))
            .map((collection) => collection.cleanup({ dependents: true })),
        )),
      ]
      const failure = cleanupResults.find(
        (result): result is PromiseRejectedResult =>
          result.status === `rejected`,
      )
      if (failure) throw failure.reason
    } finally {
      this._setSsrStreamingEnabled(false)
      this.transactionScope.clear()
      this.collectionsById.clear()
      this.pendingHydration.clear()
      this.liveQueries.clear()
      this.hydratedLiveQueries.clear()
      this.preloadedLiveQueries.clear()
      this.liveQueryResources.clear()
      this.listeners.clear()
      this.ssrServerCleanupEnabled = false
      this.lastLiveQueryTimestamp = 0
    }
  }

  private hydrateLiveQuery(dehydratedQuery: DehydratedLiveQuery): void {
    const existing = this.liveQueries.get(dehydratedQuery.queryHash)
    // Browser preload time cannot order server transport versions. Apply the
    // active-record guard only when that active record came from transport.
    if (
      existing &&
      existing === this.hydratedLiveQueries.get(dehydratedQuery.queryHash) &&
      existing.dehydratedAt >= dehydratedQuery.dehydratedAt
    ) {
      return
    }

    const record = this.createLiveQueryRecord(
      dehydratedQuery.queryHash,
      dehydratedQuery.dehydratedAt,
    )
    if (existing?.status === `error`) {
      this.discardPreloadedLiveQuery(dehydratedQuery.queryHash)
    } else {
      record.sources = existing?.sources
      record.rowOptions = existing?.rowOptions
    }
    this.liveQueries.set(record.queryHash, record)
    if (existing?.status === `pending`) {
      void record.resultPromise.then(existing.succeed, existing.fail)
    }
    record.initialSnapshot =
      dehydratedQuery.initialSnapshot ?? dehydratedQuery.snapshot
    this.hydratedLiveQueries.set(record.queryHash, record)
    const waiter = this.ssrQueryWaiters.get(record.queryHash)
    if (waiter && `promise` in waiter) waiter.resolve()
    this.ssrQueryWaiters.delete(record.queryHash)
    if (dehydratedQuery.promise) record.snapshot = dehydratedQuery.snapshot
    this.emit({ type: `liveQueryAdded`, query: record })

    if (dehydratedQuery.snapshot && !dehydratedQuery.promise) {
      record.succeed(dehydratedQuery.snapshot)
    } else if (dehydratedQuery.promise) {
      Promise.resolve(dehydratedQuery.promise).then(record.succeed, record.fail)
    } else {
      record.fail(
        new Error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `Dehydrated live query "${dehydratedQuery.queryHash}" has neither a snapshot nor a promise.`
            : codedMessage(93, { queryHash: dehydratedQuery.queryHash }),
        ),
      )
    }
  }

  private nextLiveQueryTimestamp(): number {
    this.lastLiveQueryTimestamp = Math.max(
      Date.now(),
      this.lastLiveQueryTimestamp + 1,
    )
    return this.lastLiveQueryTimestamp
  }

  private createLiveQueryRecord(
    queryHash: string,
    dehydratedAt: number,
  ): LiveQueryRecord {
    this.lastLiveQueryTimestamp = Math.max(
      this.lastLiveQueryTimestamp,
      dehydratedAt,
    )

    let resolveResult!: (snapshot: DehydratedLiveQueryResult) => void
    let rejectResult!: (error: unknown) => void
    let settled = false
    const resultPromise = new Promise<DehydratedLiveQueryResult>(
      (resolve, reject) => {
        resolveResult = resolve
        rejectResult = reject
      },
    )
    const promise = resultPromise.then(() => undefined)
    resultPromise.catch(() => {})
    promise.catch(() => {})

    const record: LiveQueryRecord = {
      queryHash,
      dehydratedAt,
      status: `pending`,
      promise,
      resultPromise,
      succeed: (snapshot) => {
        if (settled) return
        settled = true
        record.status = `success`
        record.snapshot = snapshot
        resolveResult(snapshot)
        if (this.liveQueries.get(queryHash) === record) {
          this.emit({ type: `liveQueryUpdated`, query: record })
        }
      },
      fail: (error) => {
        if (settled) return
        settled = true
        record.status = `error`
        record.error = error
        rejectResult(error)
        if (this.liveQueries.get(queryHash) === record) {
          this.emit({ type: `liveQueryUpdated`, query: record })
        }
      },
    }

    return record
  }

  private emit(event: DbClientEvent): void {
    for (const listener of this.listeners) {
      listener(event)
    }
  }

  private applyRows(
    collection: Collection<any, string | number, any, any, any>,
    chunk: Omit<DehydratedCollectionChunk, `rows`> & {
      rows: Array<
        Omit<DehydratedCollectionRow, `key`> & {
          key?: string | number
        }
      >
    },
    seedKind?: `initialData` | `hydration`,
  ): void {
    // A hydration seed supplies only the row data and row metadata that no
    // committed adapter write has written; each object is judged alone.
    const hydrating = seedKind === `hydration`
    const authority = createAdapterAuthorityLookups(collection._state)
    const seeds = chunk.rows.map((row) => {
      const value = collection.validateData(row.value, `insert`)
      return { ...row, key: collection.config.getKey(value), value }
    })
    const rows = seeds.filter((row) => !hydrating || !authority.rows(row.key))
    const rowMetadataWrites = new Map<string | number, PendingMetadataWrite>()

    for (const row of seeds) {
      if (hydrating && authority.metadata(row.key)) continue
      if (hydrating)
        collection._state.noteHydratedMetadata(
          row.key,
          row.metadata === undefined,
        )
      // The latest seed wins whole, so one without metadata clears it.
      if (row.metadata !== undefined)
        rowMetadataWrites.set(row.key, { type: `set`, value: row.metadata })
      else if (hydrating) rowMetadataWrites.set(row.key, { type: `delete` })
    }

    if (seedKind) {
      for (const row of rows) {
        collection._state.hydrationSeedKeys.add(row.key)
        if (seedKind === `hydration`) {
          collection._state.hydratedKeys.add(row.key)
        }
      }
    }

    if (rows.length > 0 || rowMetadataWrites.size > 0) {
      const applied = createDeferred<void>()
      // Nothing awaits a seed's receipt; cleanup may still reject it.
      void applied.promise.catch(() => undefined)
      collection._state.acceptSyncTransaction({
        committed: true,
        applicationStarted: false,
        appliedSuccessfully: false,
        layoutChanged: false,
        // A seed replaces any earlier seed of its row whole.
        operations: rows.map((row) => ({
          type: `insert` as const,
          key: row.key,
          value: row.value,
        })),
        rowMetadataWrites,
        // An accepted transaction's metadata writes are never rebuilt.
        explicitRowMetadataWrites: new Map(),
        collectionMetadataWrites: new Map(),
        applied,
        // A seed chunk keeps its keys' seed status.
        preserveHydrationSeedKeys: seedKind
          ? new Set([
              ...rows.map((row) => row.key),
              ...rowMetadataWrites.keys(),
            ])
          : undefined,
      })
    }

    if (chunk.syncMeta !== undefined) {
      const currentMeta = collection.config.sync.exportSyncMeta?.()
      const mergedMeta =
        currentMeta === undefined
          ? chunk.syncMeta
          : (collection.config.sync.mergeSyncMeta?.(
              currentMeta,
              chunk.syncMeta,
            ) ?? chunk.syncMeta)
      collection.config.sync.importSyncMeta?.(mergedMeta)
    }
  }
}
