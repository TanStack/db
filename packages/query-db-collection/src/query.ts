import {
  CancelledError,
  QueryObserver,
  hashKey,
  partialMatchKey,
} from '@tanstack/query-core'
import {
  LoadSubsetOperationAbortedError,
  deepEquals,
  getLoadSubsetDemandKey,
  makeComparator,
  toBooleanPredicate,
  validateSyncPersistenceCapability,
  whenSyncAccepted,
  withCollectionConfigFactory,
  withCollectionSyncConfigFactory,
} from '@tanstack/db'
import { parsePersistedQueryRetentionEntry } from './query-retention'
import {
  GetKeyRequiredError,
  InitialDataInOnDemandModeError,
  InvalidQueryResultError,
  QueryClientRequiredError,
  QueryFnRequiredError,
  QueryKeyRequiredError,
  devBuild,
} from './errors'
import { createWriteUtils } from './manual-sync'
import { runCleanupWithLocalTeardown } from './cleanup'
import { startQuerySync as startEagerSync } from './query-eager-sync'
import type { UpdateCacheData } from './manual-sync'
import type * as AdvancedSync from './query-sync'
import type {
  BaseCollectionConfig,
  ChangeMessage,
  CollectionConfig,
  DeleteMutationFnParams,
  InsertMutationFnParams,
  LoadSubsetOptions,
  SyncAppliedReceipt,
  SyncConfig,
  SyncConfigRes,
  SyncPersistenceCapabilityV1,
  UpdateMutationFnParams,
} from '@tanstack/db'
import type {
  FetchStatus,
  Query,
  QueryCache,
  QueryClient,
  QueryFunctionContext,
  QueryKey,
  QueryObserverOptions,
  QueryObserverResult,
} from '@tanstack/query-core'
import type { StandardSchemaV1 } from '@standard-schema/spec'

// Re-export for external use
export type { SyncOperation } from './manual-sync'

// Schema output type inference helper (matches electric.ts pattern)
type InferSchemaOutput<T> = T extends StandardSchemaV1
  ? StandardSchemaV1.InferOutput<T> extends object
    ? StandardSchemaV1.InferOutput<T>
    : Record<string, unknown>
  : Record<string, unknown>

// Schema input type inference helper (matches electric.ts pattern)
type InferSchemaInput<T> = T extends StandardSchemaV1
  ? StandardSchemaV1.InferInput<T> extends object
    ? StandardSchemaV1.InferInput<T>
    : Record<string, unknown>
  : Record<string, unknown>

type TQueryKeyBuilder<TQueryKey> = (opts: LoadSubsetOptions) => TQueryKey

type AdvancedSyncModule = typeof AdvancedSync
let advancedSync: AdvancedSyncModule | Promise<AdvancedSyncModule> | undefined

function loadAdvancedSync() {
  if (!advancedSync) {
    advancedSync = import('./query-sync').then(
      (module) => (advancedSync = module),
      (error: unknown) => {
        advancedSync = undefined
        throw error
      },
    )
    // Speculative callers may never start a sync run.
    void advancedSync.catch(() => {})
  }
  return advancedSync
}

const queryObserverOptionKeys = [
  `enabled`,
  `refetchInterval`,
  `retry`,
  `retryDelay`,
  `staleTime`,
  `gcTime`,
  `refetchOnWindowFocus`,
  `refetchOnReconnect`,
  `refetchOnMount`,
  `networkMode`,
] as const

type QueryObserverOptionKey = (typeof queryObserverOptionKeys)[number]

type QueryObserverOptionValues = Pick<
  QueryObserverOptions<Array<any>, any, Array<any>, Array<any>, any>,
  QueryObserverOptionKey
>

function takeQueryObserverOptions(
  config: Partial<QueryObserverOptionValues>,
  collectionOptions: Partial<QueryObserverOptionValues>,
): Partial<QueryObserverOptionValues> {
  const options: Partial<QueryObserverOptionValues> = {}

  for (const key of queryObserverOptionKeys) {
    const value = Object.hasOwn(collectionOptions, key)
      ? collectionOptions[key]
      : config[key]
    delete collectionOptions[key]
    if (value !== undefined) {
      ;(options as Record<QueryObserverOptionKey, unknown>)[key] = value
    }
  }

  return options
}

type QueryCollectionHandlerUtils<
  T extends object,
  TKey extends string | number,
  TSchema extends StandardSchemaV1,
  TError,
> = QueryCollectionUtils<
  T,
  TKey,
  [TSchema] extends [never] ? T : InferSchemaInput<TSchema>,
  TError
>

/**
 * Configuration options for creating a Query Collection
 * @template T - The explicit type of items stored in the collection
 * @template TQueryFn - The queryFn type
 * @template TError - The type of errors that can occur during queries
 * @template TQueryKey - The type of the query key
 * @template TKey - The type of the item keys
 * @template TSchema - The schema type for validation
 */
export interface QueryCollectionConfig<
  T extends object = object,
  TQueryFn extends (context: QueryFunctionContext<any>) => any = (
    context: QueryFunctionContext<any>,
  ) => any,
  TError = unknown,
  TQueryKey extends QueryKey = QueryKey,
  TKey extends string | number = string | number,
  TSchema extends StandardSchemaV1 = never,
  TQueryData = Awaited<ReturnType<TQueryFn>>,
> extends Omit<
  BaseCollectionConfig<
    T,
    TKey,
    TSchema,
    QueryCollectionHandlerUtils<T, TKey, TSchema, TError>
  >,
  `onInsert` | `onUpdate` | `onDelete`
> {
  /** Mutation handlers must await an explicit refetch or write confirmed data before settling. */
  onInsert?: (
    params: InsertMutationFnParams<
      T,
      TKey,
      QueryCollectionHandlerUtils<T, TKey, TSchema, TError>
    >,
  ) => Promise<void>
  onUpdate?: (
    params: UpdateMutationFnParams<
      T,
      TKey,
      QueryCollectionHandlerUtils<T, TKey, TSchema, TError>
    >,
  ) => Promise<void>
  onDelete?: (
    params: DeleteMutationFnParams<
      T,
      TKey,
      QueryCollectionHandlerUtils<T, TKey, TSchema, TError>
    >,
  ) => Promise<void>
  /** The query key used by TanStack Query to identify this query */
  queryKey: TQueryKey | TQueryKeyBuilder<TQueryKey>
  /** Function that fetches data from the server. Must return the complete collection state */
  queryFn: TQueryFn extends (
    context: QueryFunctionContext<TQueryKey>,
  ) => Promise<Array<any>> | Array<any>
    ? (context: QueryFunctionContext<TQueryKey>) => Promise<Array<T>> | Array<T>
    : TQueryFn
  /**
   * Extracts the row array TanStack DB materializes from the Query response.
   * The Query cache keeps the original response shape.
   */
  select?: (data: TQueryData) => Array<T>
  /** The TanStack Query client instance */
  queryClient: QueryClient

  // Query-specific options
  /** Whether the query should automatically run (default: true) */
  enabled?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`enabled`]
  refetchInterval?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`refetchInterval`]
  retry?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`retry`]
  retryDelay?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`retryDelay`]
  staleTime?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`staleTime`]
  gcTime?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`gcTime`]
  refetchOnWindowFocus?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`refetchOnWindowFocus`]
  refetchOnReconnect?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`refetchOnReconnect`]
  refetchOnMount?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`refetchOnMount`]
  networkMode?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`networkMode`]
  /**
   * Data used to initialize the TanStack Query cache for an eager collection.
   * The value has the original Query response shape and is projected through
   * the collection's select option before rows are materialized.
   */
  initialData?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`initialData`]
  /** The timestamp TanStack Query uses to determine initialData freshness. */
  initialDataUpdatedAt?: QueryObserverOptions<
    TQueryData,
    TError,
    Array<T>,
    TQueryData,
    TQueryKey
  >[`initialDataUpdatedAt`]
  persistedGcTime?: number

  /**
   * Metadata to pass to the query.
   * Available in queryFn via context.meta
   *
   * @example
   * // Using meta for error context
   * queryFn: async (context) => {
   *   try {
   *     return await api.getTodos(userId)
   *   } catch (error) {
   *     // Use meta for better error messages
   *     throw new Error(
   *       context.meta?.errorMessage || 'Failed to load todos'
   *     )
   *   }
   * },
   * meta: {
   *   errorMessage: `Failed to load todos for user ${userId}`
   * }
   */
  meta?: Record<string, unknown>
}

/**
 * Type for the refetch utility function
 * Returns QueryObserverResults from TanStack Query after the applicable
 * boundary. Normally this waits until each accepted result has been applied to
 * the Collection. While a user mutation is persisting or its handler is
 * active, refetch retains the Query fetch boundary because normal application
 * is queued behind that transaction. At the application boundary,
 * `throwOnError` applies to both Query fetch and Collection application
 * failures. At the fetch boundary it applies only to Query fetch failure; a
 * later application failure is recorded by the Collection error utilities.
 * At the application boundary, a successful Query result that the adapter
 * cannot apply rejects with `InvalidQueryResultError` regardless of
 * `throwOnError`. At the fetch boundary, that failure is recorded by the
 * Collection error utilities. If application is deferred at the application
 * boundary, the promise waits for the replacement result to apply.
 */
export type RefetchFn = (opts?: {
  throwOnError?: boolean
}) => Promise<Array<QueryObserverResult<any, any> | void>>

/**
 * Utility methods available on Query Collections for direct writes and manual operations.
 * Direct writes bypass optimistic mutations and write to the synced data store.
 * Direct writes do not trigger a Query refetch. On-demand cache edits are
 * best-effort and do not establish scoped result authority.
 * @template TItem - The type of items stored in the collection
 * @template TKey - The type of the item keys
 * @template TInsertInput - The type accepted for insert operations
 * @template TError - The type of errors that can occur during queries
 */
export interface QueryCollectionUtils<
  TItem extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
  TInsertInput extends object = TItem,
  // Kept so existing four-argument references still type-check.
  _TError = unknown,
> {
  // Keep this interface closed: extending UtilsRecord would make every
  // nonexistent adapter utility appear as `any`.
  /** Manually refetch and await the applicable fetch or application boundary. */
  refetch: RefetchFn
  /** Insert items without an optimistic update. Resolves when the sync commit applies. */
  writeInsert: (data: TInsertInput | Array<TInsertInput>) => Promise<void>
  /** Update items without an optimistic update. Resolves when the sync commit applies. */
  writeUpdate: (
    updates: Partial<TItem> | Array<Partial<TItem>>,
  ) => Promise<void>
  /** Delete items without an optimistic update. Resolves when the sync commit applies. */
  writeDelete: (keys: TKey | Array<TKey>) => Promise<void>
  /** Insert or update items without an optimistic update. Resolves when the sync commit applies. */
  writeUpsert: (data: Partial<TItem> | Array<Partial<TItem>>) => Promise<void>
  /** Execute direct writes as one atomic batch. Resolves when the sync commit applies. */
  writeBatch: (callback: () => void) => Promise<void>

  // Query Observer State (getters). Failures appear in `collection.health`
  // and each live query's `health` tree.
  /** Check if query is currently fetching (initial or background) */
  isFetching: boolean
  /** Check if query is refetching in background (not initial fetch) */
  isRefetching: boolean
  /** Check if query is loading for the first time (no data yet) */
  isLoading: boolean
  /** Get timestamp of last successful data update (in milliseconds) */
  dataUpdatedAt: number
  /**
   * Get the aggregate observer fetch status. Returns `fetching` if any
   * observer is fetching, otherwise `paused` if any observer is paused, and
   * `idle` when every observer is idle or no observers exist.
   */
  fetchStatus: `fetching` | `paused` | `idle`
}

/**
 * Internal state object for tracking query observer and errors
 */
interface QueryCollectionState {
  observers: Map<
    string,
    QueryObserver<Array<any>, any, Array<any>, Array<any>, any>
  >
}

const QUERY_COLLECTION_GC_PREFIX = `queryCollection:gc:`

export type AnyQuery = Query<any, any, any, any>

export type ExceptionalResultSettlement =
  | {
      type: `pending`
      promise: Promise<QueryObserverResult<unknown, unknown>>
      reject: (error: unknown) => void
    }
  | { type: `rejected`; error: unknown }

const nextQueryCollectionAuthorityPosition = [0] as [number]
const queryCollectionFetchActionStarts = new WeakMap<object, number>()
const queryCollectionCurrentFetchStarts = new WeakMap<AnyQuery, number>()
const queryCollectionSuccessfulFetchStarts = new WeakMap<AnyQuery, number>()
const queryCollectionSuccessfulFetchData = new WeakMap<AnyQuery, unknown>()
const queryCollectionSuccessfulFetchVersions = new WeakMap<AnyQuery, number>()
const queryCollectionCacheOwners = new WeakMap<AnyQuery, Set<object>>()
const queryCollectionDirectCachePatches = new WeakMap<
  AnyQuery,
  { owner: object; session: object | undefined }
>()

/**
 * Implementation class for QueryCollectionUtils with explicit dependency injection
 * for better testability and architectural clarity
 */
class QueryCollectionUtilsImpl implements QueryCollectionUtils {
  private state: QueryCollectionState

  // Write methods
  declare public refetch: RefetchFn
  declare public writeInsert: QueryCollectionUtils[`writeInsert`]
  declare public writeUpdate: QueryCollectionUtils[`writeUpdate`]
  declare public writeDelete: QueryCollectionUtils[`writeDelete`]
  declare public writeUpsert: QueryCollectionUtils[`writeUpsert`]
  declare public writeBatch: QueryCollectionUtils[`writeBatch`]

  constructor(
    state: QueryCollectionState,
    refetch: RefetchFn,
    writeUtils: ReturnType<typeof createWriteUtils>,
  ) {
    this.state = state

    Object.assign(this, { refetch }, writeUtils)
  }

  private hasObserverState(flag: `isFetching` | `isRefetching` | `isLoading`) {
    for (const observer of this.state.observers.values()) {
      if (observer.getCurrentResult()[flag]) return true
    }
    return false
  }

  // Getters for QueryObserver state
  public get isFetching() {
    return this.hasObserverState(`isFetching`)
  }

  public get isRefetching() {
    return this.hasObserverState(`isRefetching`)
  }

  public get isLoading() {
    return this.hasObserverState(`isLoading`)
  }

  public get dataUpdatedAt() {
    let max = 0
    for (const observer of this.state.observers.values()) {
      const updatedAt = observer.getCurrentResult().dataUpdatedAt
      if (updatedAt > max) max = updatedAt
    }
    return max
  }

  public get fetchStatus(): FetchStatus {
    let aggregate: FetchStatus = `idle`
    for (const observer of this.state.observers.values()) {
      const fetchStatus = observer.getCurrentResult().fetchStatus
      if (fetchStatus === `fetching`) return `fetching`
      if (fetchStatus === `paused`) aggregate = `paused`
    }
    return aggregate
  }
}

/**
 * Creates query collection options for use with a standard Collection.
 * This integrates TanStack Query with TanStack DB for automatic synchronization.
 *
 * Supports automatic type inference following the priority order:
 * 1. Schema inference (highest priority)
 * 2. QueryFn return type inference (second priority)
 *
 * @template T - Type of the schema if a schema is provided otherwise it is the type of the values returned by the queryFn
 * @template TError - The type of errors that can occur during queries
 * @template TQueryKey - The type of the query key
 * @template TKey - The type of the item keys
 * @param config - Configuration options for the Query collection
 * @returns Collection options with utilities for direct writes and manual operations
 *
 * @example
 * // Type inferred from queryFn return type (NEW!)
 * const todosCollection = createCollection(
 *   queryCollectionOptions({
 *     queryKey: ['todos'],
 *     queryFn: async () => {
 *       const response = await fetch('/api/todos')
 *       return response.json() as Todo[] // Type automatically inferred!
 *     },
 *     queryClient,
 *     getKey: (item) => item.id, // item is typed as Todo
 *   })
 * )
 *
 * @example
 * // Explicit type
 * const todosCollection = createCollection<Todo>(
 *   queryCollectionOptions({
 *     queryKey: ['todos'],
 *     queryFn: async () => fetch('/api/todos').then(r => r.json()),
 *     queryClient,
 *     getKey: (item) => item.id,
 *   })
 * )
 *
 * @example
 * // Schema inference
 * const todosCollection = createCollection(
 *   queryCollectionOptions({
 *     queryKey: ['todos'],
 *     queryFn: async () => fetch('/api/todos').then(r => r.json()),
 *     queryClient,
 *     schema: todoSchema, // Type inferred from schema
 *     getKey: (item) => item.id,
 *   })
 * )
 *
 * @example
 * // With persistence handlers
 * const todosCollection = createCollection(
 *   queryCollectionOptions({
 *     queryKey: ['todos'],
 *     queryFn: fetchTodos,
 *     queryClient,
 *     getKey: (item) => item.id,
 *     onInsert: async ({ transaction }) => {
 *       await api.createTodos(transaction.mutations.map(m => m.modified))
 *     },
 *     onUpdate: async ({ transaction }) => {
 *       await api.updateTodos(transaction.mutations)
 *     },
 *     onDelete: async ({ transaction }) => {
 *       await api.deleteTodos(transaction.mutations.map(m => m.key))
 *     }
 *   })
 * )
 *
 * @example
 * // The select option extracts the items array from a response with metadata
 * const todosCollection = createCollection(
 *   queryCollectionOptions({
 *     queryKey: ['todos'],
 *     queryFn: async () => fetch('/api/todos').then(r => r.json()),
 *     select: (data) => data.items, // Extract the array of items
 *     queryClient,
 *     schema: todoSchema,
 *     getKey: (item) => item.id,
 *   })
 * )
 */
// Overload for when schema is provided and select present
export function queryCollectionOptions<
  T extends StandardSchemaV1,
  TQueryFn extends (context: QueryFunctionContext<any>) => any,
  TError = unknown,
  TQueryKey extends QueryKey = QueryKey,
  TKey extends string | number = string | number,
  TQueryData = Awaited<ReturnType<TQueryFn>>,
>(
  config: Omit<
    QueryCollectionConfig<
      InferSchemaOutput<T>,
      TQueryFn,
      TError,
      TQueryKey,
      TKey,
      T,
      TQueryData
    >,
    `select`
  > & {
    schema: T
    select: (data: TQueryData) => Array<InferSchemaOutput<T>>
  },
): CollectionConfig<
  InferSchemaOutput<T>,
  TKey,
  T,
  QueryCollectionUtils<InferSchemaOutput<T>, TKey, InferSchemaInput<T>, TError>
> & {
  schema: T
  utils: QueryCollectionUtils<
    InferSchemaOutput<T>,
    TKey,
    InferSchemaInput<T>,
    TError
  >
}

// Overload for when no schema is provided and select present
export function queryCollectionOptions<
  T extends object,
  TQueryFn extends (context: QueryFunctionContext<any>) => any = (
    context: QueryFunctionContext<any>,
  ) => any,
  TError = unknown,
  TQueryKey extends QueryKey = QueryKey,
  TKey extends string | number = string | number,
  TQueryData = Awaited<ReturnType<TQueryFn>>,
>(
  config: QueryCollectionConfig<
    T,
    TQueryFn,
    TError,
    TQueryKey,
    TKey,
    never,
    TQueryData
  > & {
    schema?: never // prohibit schema
    select: (data: TQueryData) => Array<T>
  },
): CollectionConfig<
  T,
  TKey,
  never,
  QueryCollectionUtils<T, TKey, T, TError>
> & {
  schema?: never // no schema in the result
  utils: QueryCollectionUtils<T, TKey, T, TError>
}

// Overload for when schema is provided
export function queryCollectionOptions<
  T extends StandardSchemaV1,
  TError = unknown,
  TQueryKey extends QueryKey = QueryKey,
  TKey extends string | number = string | number,
>(
  config: QueryCollectionConfig<
    InferSchemaOutput<T>,
    (
      context: QueryFunctionContext<any>,
    ) => Array<InferSchemaOutput<T>> | Promise<Array<InferSchemaOutput<T>>>,
    TError,
    TQueryKey,
    TKey,
    T
  > & {
    schema: T
  },
): CollectionConfig<
  InferSchemaOutput<T>,
  TKey,
  T,
  QueryCollectionUtils<InferSchemaOutput<T>, TKey, InferSchemaInput<T>, TError>
> & {
  schema: T
  utils: QueryCollectionUtils<
    InferSchemaOutput<T>,
    TKey,
    InferSchemaInput<T>,
    TError
  >
}

// Overload for when no schema is provided
export function queryCollectionOptions<
  T extends object,
  TError = unknown,
  TQueryKey extends QueryKey = QueryKey,
  TKey extends string | number = string | number,
>(
  config: QueryCollectionConfig<
    T,
    (context: QueryFunctionContext<any>) => Array<T> | Promise<Array<T>>,
    TError,
    TQueryKey,
    TKey
  > & {
    schema?: never // prohibit schema
  },
): CollectionConfig<
  T,
  TKey,
  never,
  QueryCollectionUtils<T, TKey, T, TError>
> & {
  schema?: never // no schema in the result
  utils: QueryCollectionUtils<T, TKey, T, TError>
}

export function queryCollectionOptions(
  config: QueryCollectionConfig<
    Record<string, unknown>,
    (context: QueryFunctionContext<any>) => any
  >,
): CollectionConfig<
  Record<string, unknown>,
  string | number,
  never,
  QueryCollectionUtils
> & {
  utils: QueryCollectionUtils
} {
  return createQueryRuntime(config).options
}

function createQueryRuntime(
  config: QueryCollectionConfig<
    Record<string, unknown>,
    (context: QueryFunctionContext<any>) => any
  >,
) {
  const {
    queryKey,
    queryFn,
    select,
    queryClient,
    initialData,
    initialDataUpdatedAt,
    persistedGcTime,
    getKey,
    onInsert,
    onUpdate,
    onDelete,
    meta,
    ...baseCollectionConfig
  } = config

  const observerDefaults = takeQueryObserverOptions(
    config,
    baseCollectionConfig,
  )

  // Default to eager sync mode if not provided
  const syncMode = baseCollectionConfig.syncMode ?? `eager`
  const isEager = syncMode === `eager`
  const isOnDemand = syncMode === `on-demand`
  if (isOnDemand) {
    void loadAdvancedSync()
  }

  if (
    isOnDemand &&
    (initialData !== undefined || initialDataUpdatedAt !== undefined)
  ) {
    throw new InitialDataInOnDemandModeError()
  }

  const initialDataObserverOptions = {
    ...(initialData !== undefined && { initialData }),
    ...(initialDataUpdatedAt !== undefined && { initialDataUpdatedAt }),
    // Observer-local placeholder data never becomes a Collection snapshot.
    placeholderData: undefined,
  }

  // Compute the base query key once for cache lookups.
  // All derived keys (from on-demand predicates or function-based queryKey) must
  // share this prefix so that queryCache.findAll({ queryKey: baseKey }) can find them.
  const getBaseQueryKey = (): QueryKey =>
    typeof queryKey === `function` ? queryKey({}) : queryKey
  const baseKey = getBaseQueryKey()

  /**
   * Validates that a derived query key extends the base key prefix.
   * TanStack Query uses prefix matching in findAll(), so all keys for this collection
   * must start with baseKey for stale cache updates to work correctly.
   */
  const validateQueryKeyPrefix = (key: QueryKey): void => {
    if (devBuild() && process.env.NODE_ENV !== `production`) {
      if (typeof queryKey !== `function`) return
      const isValidPrefix =
        key.length >= baseKey.length &&
        baseKey.every((segment, i) => deepEquals(segment, key[i]))
      if (!isValidPrefix) {
        console.warn(
          `[QueryCollection] queryKey function must return keys that extend the base key prefix. ` +
            `Base: ${JSON.stringify(baseKey)}, Got: ${JSON.stringify(key)}. ` +
            `This can cause stale cache issues.`,
        )
      }
    }
  }

  // Validate required parameters

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!queryKey) {
    throw new QueryKeyRequiredError()
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!queryFn) {
    throw new QueryFnRequiredError()
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!queryClient) {
    throw new QueryClientRequiredError()
  }

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!getKey) {
    throw new GetKeyRequiredError()
  }

  // Maps each physical Query's `queryHash` to the logical subset hashes whose
  // observers resolve to it, keeping fetch-start attribution O(1). Backed by a
  // reverse lookup so observer retirement prunes entries eagerly (zero leak).
  const physicalToLogicalHashes = new Map<string, Set<string>>()
  const logicalToPhysicalHash = new Map<string, string>()

  const removePhysicalIndex = (logicalHash: string): void => {
    const physicalHash = logicalToPhysicalHash.get(logicalHash)
    if (physicalHash === undefined) return
    logicalToPhysicalHash.delete(logicalHash)
    const logicals = physicalToLogicalHashes.get(physicalHash)
    if (logicals) {
      logicals.delete(logicalHash)
      if (logicals.size === 0) physicalToLogicalHashes.delete(physicalHash)
    }
  }

  /** State object to hold error tracking and observer reference */
  class IndexedObserverMap extends Map<
    string,
    QueryObserver<Array<any>, any, Array<any>, Array<any>, any>
  > {
    override delete(key: string): boolean {
      removePhysicalIndex(key)
      return super.delete(key)
    }
    override clear(): void {
      physicalToLogicalHashes.clear()
      logicalToPhysicalHash.clear()
      super.clear()
    }
  }
  const observers = new IndexedObserverMap()
  const state: QueryCollectionState = { observers }
  const getQueryCache = (): QueryCache => queryClient.getQueryCache()
  const findCachedQuery = (targetKey: QueryKey): AnyQuery | undefined => {
    const queryHash = queryClient.defaultQueryOptions({
      queryKey: targetKey,
    }).queryHash
    return queryHash
      ? getQueryCache().get(queryHash)
      : getQueryCache().find({ queryKey: targetKey, exact: true })
  }
  const getQuery = (
    observer: QueryObserver<Array<any>, any, Array<any>, Array<any>, any>,
  ): AnyQuery => observer.getCurrentQuery()
  const getResult = (
    observer: QueryObserver<Array<any>, any, Array<any>, Array<any>, any>,
  ): QueryObserverResult<Array<any>, any> => observer.getCurrentResult()
  let activeMutationHandlerCount = 0
  const eagerStartup: [Promise<SyncConfigRes | true | void>?] = []

  // Query Cache fetch actions give each request a stable identity. Observer
  // results and their exact Collection applications are attached to that
  // identity so unrelated same-key cache work cannot become a refetch
  // obligation merely because it happened before the call returned.
  type FetchApplicationRecord = {
    result?: QueryObserverResult<any, any>
    settlement?: Promise<void>
  }
  const resultApplicationSettlements = new WeakMap<
    QueryObserverResult<any, any>,
    Map<string, Promise<void>>
  >()
  const fetchApplicationRecords = new WeakMap<
    AnyQuery,
    Map<number, Map<string, FetchApplicationRecord>>
  >()
  // Query-cache ownership is scoped to this sync run and keyed by the
  // actual Query object. Weak membership survives subset unload without
  // retaining entries after Query Core garbage-collects them.
  let ownedCacheQueries = new WeakSet<AnyQuery>()
  const cacheOwnerToken = {}
  let trackedCacheQueries = new Set<AnyQuery>()
  const logicalHashesByQuery = new WeakMap<AnyQuery, Set<string>>()

  // A rotated persisted cache generation requires a successful fetch that
  // started after rotation. Direct writes have no such fetch requirement.
  const requiredCacheGenerationFetchStart: [number | undefined] = [void 0]
  const scopedRecoveryEpoch = [0] as [number]
  const scopedRecoveryPending = [false] as [boolean]
  const trackCacheQuery = (query: AnyQuery, logicalHash?: string): void => {
    trackedCacheQueries.add(query)
    if (logicalHash !== undefined) {
      const hashes = logicalHashesByQuery.get(query) ?? new Set<string>()
      hashes.add(logicalHash)
      logicalHashesByQuery.set(query, hashes)
    }
  }

  const trackOwnedCacheQuery = (query: AnyQuery, logicalHash: string): void => {
    ownedCacheQueries.add(query)
    trackCacheQuery(query, logicalHash)
    const owners = queryCollectionCacheOwners.get(query) ?? new Set<object>()
    owners.add(cacheOwnerToken)
    queryCollectionCacheOwners.set(query, owners)
  }

  const getLogicalHashes = (query: AnyQuery): Set<string> =>
    logicalHashesByQuery.get(query) ?? new Set([hashKey(query.queryKey)])

  const getFetchApplicationRecord = (
    query: AnyQuery,
    fetchStart: number,
    hashedQueryKey: string,
  ): FetchApplicationRecord => {
    const recordsByStart =
      fetchApplicationRecords.get(query) ??
      new Map<number, Map<string, FetchApplicationRecord>>()
    fetchApplicationRecords.set(query, recordsByStart)
    const recordsByHash =
      recordsByStart.get(fetchStart) ??
      new Map<string, FetchApplicationRecord>()
    recordsByStart.set(fetchStart, recordsByHash)
    const record = recordsByHash.get(hashedQueryKey) ?? {}
    recordsByHash.set(hashedQueryKey, record)
    return record
  }

  const getRecordedResultApplicationSettlement = (
    hashedQueryKey: string,
    result: QueryObserverResult<any, any>,
  ): Promise<void> | undefined =>
    resultApplicationSettlements.get(result)?.get(hashedQueryKey)

  const recordResultApplicationSettlement = (
    hashedQueryKey: string,
    result: QueryObserverResult<any, any>,
    settlement: Promise<void>,
  ): void => {
    const settlementsByHash =
      resultApplicationSettlements.get(result) ?? new Map()
    settlementsByHash.set(hashedQueryKey, settlement)
    resultApplicationSettlements.set(result, settlementsByHash)
  }

  const captureFetchResult = (query: AnyQuery, fetchStart: number): void => {
    const logicals = physicalToLogicalHashes.get(query.queryHash)
    if (!logicals) return
    for (const hashedQueryKey of logicals) {
      const observer = observers.get(hashedQueryKey)
      if (!observer || getQuery(observer) !== query) continue
      const result = getResult(observer)
      const record = getFetchApplicationRecord(
        query,
        fetchStart,
        hashedQueryKey,
      )
      record.result = result
      const settlement = getRecordedResultApplicationSettlement(
        hashedQueryKey,
        result,
      )
      if (settlement) record.settlement = settlement
    }
  }

  const captureFetchApplications = (
    query: AnyQuery,
    fetchStart: number,
  ): void => {
    const recordsByHash = fetchApplicationRecords.get(query)?.get(fetchStart)
    if (!recordsByHash) return
    for (const [hashedQueryKey, record] of recordsByHash) {
      if (!record.result) continue
      const settlement = getRecordedResultApplicationSettlement(
        hashedQueryKey,
        record.result,
      )
      if (settlement) record.settlement = settlement
    }
  }

  const retireFetchApplicationRecords = (
    query: AnyQuery,
    fetchStarts: ReadonlyArray<number>,
  ): void => {
    const recordsByStart = fetchApplicationRecords.get(query)
    if (!recordsByStart) return
    for (const fetchStart of fetchStarts) recordsByStart.delete(fetchStart)
    if (recordsByStart.size === 0) fetchApplicationRecords.delete(query)
  }

  const hasCurrentCacheGenerationFetch = (query: AnyQuery): boolean =>
    requiredCacheGenerationFetchStart[0] === undefined ||
    (queryCollectionSuccessfulFetchStarts.get(query) ?? 0) >
      requiredCacheGenerationFetchStart[0]

  // hashedQueryKey → queryKey
  const hashToQueryKey = new Map<string, QueryKey>()

  // queryKey → Set<RowKey>. Entry presence means ownership is resolved;
  // an empty set represents a resolved query that currently owns no rows.
  const queryToRows = new Map<string, Set<string | number>>()
  // A released query keeps an empty entry until its release publishes, so
  // unpublished metadata cannot restore it as an owner. That entry is not a
  // result applied by a later acquisition of the same query.
  const releasedOwnership = new WeakSet<Set<string | number>>()
  const hasAppliedOwnership = (hashedQueryKey: string) => {
    const ownedRows = queryToRows.get(hashedQueryKey)
    return ownedRows !== undefined && !releasedOwnership.has(ownedRows)
  }

  // RowKey → Set<queryKey>
  const rowToQueries = new Map<string | number, Set<string>>()

  // queryKey → QueryObserver's unsubscribe function
  const unsubscribes = new Map<string, () => void>()
  const pendingReadyUnsubscribes = new Map<string, Set<() => void>>()
  // A fetch that started before a direct write returns older server data.
  // Compare their positions when the fetched result is applied.
  const directWriteGeneration = [0] as [number]
  // Only live rows with no subset owner need a position after acceptance.
  // A later cached result can then be compared with that row's last write,
  // without retaining positions for every key ever written.
  const unownedDirectWritePositions = new Map<string | number, number>()
  // The accepted value of a live key keeps the position of its latest source.
  const acceptedRowPositions = new Map<string | number, number>()
  const latestAcceptedRowPosition = [0] as [number]
  const awaitingFetchSuccessNotification = new WeakSet<object>()
  const awaitingFetchSuccessVersions = new WeakMap<AnyQuery, number>()
  const fetchStartGenerations = new Map<string, number>()
  const cancelPreWriteFetch = (
    query: AnyQuery,
    hashedQueryKey: string,
  ): void => {
    const fetchStart =
      queryCollectionCurrentFetchStarts.get(query) ??
      fetchStartGenerations.get(hashedQueryKey)
    if (
      query.state.fetchStatus === `fetching` &&
      (fetchStart ?? directWriteGeneration[0]) < directWriteGeneration[0]
    ) {
      // Query Core otherwise reuses an empty-cache request from before the write.
      void query.cancel({ silent: true })
    }
  }
  const pendingResultApplications = new Map<string, Promise<void>>()
  // The generation of the latest direct write to each key.
  const directWriteKeyGenerations = new Map<string | number, number>()
  // Direct writes that wait for earlier commits. A result that arrives
  // meanwhile is handled after them.
  const pendingDirectWrites: [Promise<void> | undefined] = [void 0]
  // True while a direct write puts its accepted rows into the cache.
  const writingDirectCache = [false] as [boolean]
  // A derived select can leave an older cache envelope untouched. Its current
  // successful result must not be replayed after a direct write.
  const unpatchedCacheVersions = new WeakMap<AnyQuery, number>()
  // Results deferred behind direct writes that have not applied yet.
  const deferredResults = [0] as [number]

  // queryKey → reference count (how many loadSubset calls are active)
  // Reference counting for QueryObserver lifecycle management
  // =========================================================
  // Tracks how many live query subscriptions are using each QueryObserver.
  // Multiple live queries with identical predicates share the same QueryObserver for efficiency.
  //
  // Lifecycle:
  // - Increment: when createQueryFromOpts creates or reuses an observer
  // - Decrement: when subscription.unsubscribe() passes predicates to collection._sync.unloadSubset()
  // - Reset: when cleanupQuery() is triggered by TanStack Query's cache GC
  //
  // When refcount reaches 0, unloadSubset():
  // 1. Computes the same queryKey from the predicates
  // 2. Uses existing machinery (queryToRows map) to find rows that query loaded
  // 3. Decrements refcount and GCs rows where count reaches 0
  const queryRefCounts = new Map<string, number>()

  // Eager startup holds one reference until cleanup. Cache removal detaches
  // observation, not that ownership or its rows.
  const ensureEagerSubscription: [() => void] = [() => {}]
  const applyRefetchResultWhenUnsubscribed: [
    (hash: string, result: QueryObserverResult<any, any>) => boolean,
  ] = [
    (
      _hashedQueryKey: string,
      _result: QueryObserverResult<any, any>,
    ): boolean => false,
  ]

  const getExceptionalResultSettlement: [
    (
      result: QueryObserverResult<unknown, unknown>,
    ) => ExceptionalResultSettlement | undefined,
  ] = [
    (
      _result: QueryObserverResult<unknown, unknown>,
    ): ExceptionalResultSettlement | undefined => undefined,
  ]
  const activeSyncSession: [object | undefined] = [void 0]

  const addRowOwner = (rowKey: string | number, hashedQueryKey: string) => {
    const owners = rowToQueries.get(rowKey) || new Set<string>()
    owners.add(hashedQueryKey)
    rowToQueries.set(rowKey, owners)

    const ownedRows =
      queryToRows.get(hashedQueryKey) || new Set<string | number>()
    ownedRows.add(rowKey)
    queryToRows.set(hashedQueryKey, ownedRows)
  }

  const removeRowOwner = (rowKey: string | number, hashedQueryKey: string) => {
    const owners = rowToQueries.get(rowKey)
    owners?.delete(hashedQueryKey)
    if (!owners?.size) {
      rowToQueries.delete(rowKey)
    }

    const ownedRows = queryToRows.get(hashedQueryKey)
    ownedRows?.delete(rowKey)

    return !owners?.size
  }

  const removeQueryOwnership = (hashedQueryKey: string) => {
    const nextOwnersByRow = new Map<string | number, Set<string>>()

    queryToRows.get(hashedQueryKey)?.forEach((rowKey) => {
      const nextOwners = new Set(rowToQueries.get(rowKey))
      nextOwners.delete(hashedQueryKey)
      nextOwnersByRow.set(rowKey, nextOwners)
      if (nextOwners.size === 0) rowToQueries.delete(rowKey)
      else rowToQueries.set(rowKey, nextOwners)
    })

    const released = new Set<string | number>()
    releasedOwnership.add(released)
    queryToRows.set(hashedQueryKey, released)
    return nextOwnersByRow
  }

  /**
   * Refetch the query data
   *
   * Uses queryObserver.refetch() because:
   * - Bypasses `enabled: false` to support manual/imperative refetch patterns (e.g., button-triggered fetch)
   * - Lets a manual refetch recover a failing Query, and so clear its
   *   `failureReason`, even when enabled: false
   * - Always refetches THIS specific collection (exact targeting via observer)
   * - Respects retry, retryDelay, and other observer options
   *
   * This matches TanStack Query's hook behavior where refetch() bypasses enabled: false.
   * See: https://tanstack.com/query/latest/docs/framework/react/guides/disabling-queries
   *
   * Used by utils.refetch(), including explicit calls inside mutation handlers.
   *
   * Calls wait for each accepted Query result to be applied to Collection rows
   * unless a user mutation is persisting or its handler is active. Normal
   * publication is blocked behind that transaction, so those calls retain the
   * Query fetch boundary.
   *
   * @returns Promise that resolves with each QueryObserverResult
   */
  const refetch: RefetchFn = async (opts) => {
    const awaitApplications = !isMutationPublicationBlocked()
    const syncSession = activeSyncSession[0]
    // Eager refetch can arrive before import or while retention defers the
    // first observer. A prepared observer may fetch during import.
    while (eagerStartup[0] && hashToQueryKey.size === 0) {
      await eagerStartup[0]
      if (activeSyncSession[0] !== syncSession) {
        if (opts?.throwOnError) throw new LoadSubsetOperationAbortedError()
        return []
      }
    }
    const allQueryKeys = [...hashToQueryKey.values()]
    const startup = awaitApplications ? eagerStartup[0] : undefined

    // A replaced eager Query must reattach before refetch. An idle observer
    // on the same Query is applied explicitly below to avoid an extra fetch.
    ensureEagerSubscription[0]()
    const recoveryEpoch = scopedRecoveryEpoch[0]
    const recoveryChanged = () =>
      scopedRecoveryPending[0] || recoveryEpoch !== scopedRecoveryEpoch[0]
    const refetchPromises = allQueryKeys.map(async (trackedQueryKey) => {
      if (scopedRecoveryPending[0]) throw new CancelledError()
      const hashedQueryKey = hashKey(trackedQueryKey)
      const queryObserver = observers.get(hashedQueryKey)
      if (!queryObserver) return undefined
      let readExceptionalSettlement = getExceptionalResultSettlement[0]

      let query = getQuery(queryObserver)
      let startingResult: QueryObserverResult<any, any>
      let fetchStart: number | undefined
      let fetchRecord: FetchApplicationRecord | undefined
      let result: QueryObserverResult<any, any>
      const recordCausalResult = (
        observedResult: QueryObserverResult<any, any>,
      ): QueryObserverResult<any, any> => {
        const appliedUnsubscribed = applyRefetchResultWhenUnsubscribed[0](
          hashedQueryKey,
          observedResult,
        )
        const nextCausalResult = appliedUnsubscribed
          ? observedResult
          : (fetchRecord?.result ?? observedResult)
        if (fetchRecord) {
          fetchRecord.result = nextCausalResult
          fetchRecord.settlement ??= getRecordedResultApplicationSettlement(
            hashedQueryKey,
            nextCausalResult,
          )
        }
        return nextCausalResult
      }
      try {
        cancelPreWriteFetch(query, hashedQueryKey)
        const fetch = queryObserver.refetch({
          throwOnError: opts?.throwOnError,
        })
        query = getQuery(queryObserver)
        startingResult = getResult(queryObserver)
        fetchStart = queryCollectionCurrentFetchStarts.get(query)
        if (fetchStart !== undefined) {
          fetchRecord = getFetchApplicationRecord(
            query,
            fetchStart,
            hashedQueryKey,
          )
        }
        result = await fetch
      } catch (error) {
        if (recoveryChanged()) {
          throw new CancelledError()
        }
        recordCausalResult(getResult(queryObserver))
        throw error
      }
      if (recoveryChanged()) throw new CancelledError()

      if (startup && !isMutationPublicationBlocked()) {
        // The cold eager observer starts transport before the persisted
        // result handlers are installed. Keep the physical fetch, then join
        // its application. A newer fetch may have superseded it in the gap.
        const installed = await startup
        readExceptionalSettlement = getExceptionalResultSettlement[0]
        if (
          !installed ||
          (fetchStart !== queryCollectionCurrentFetchStarts.get(query) &&
            !getRecordedResultApplicationSettlement(hashedQueryKey, result))
        ) {
          if (opts?.throwOnError) throw new LoadSubsetOperationAbortedError()
          return result
        }
      }
      const causalResult = recordCausalResult(result)

      // Query observers can report success before the Query cache records the
      // fetch authority used by the result handler. Let that queued handler
      // classify this result before reading its exceptional settlement.
      await new Promise<void>((resolve) => queueMicrotask(resolve))
      const exceptionalSettlement =
        readExceptionalSettlement(causalResult) ??
        readExceptionalSettlement(result)
      const settlement =
        fetchRecord?.settlement ??
        getRecordedResultApplicationSettlement(hashedQueryKey, result) ??
        getRecordedResultApplicationSettlement(hashedQueryKey, startingResult)
      if (
        activeSyncSession[0] !== syncSession &&
        exceptionalSettlement === undefined &&
        settlement === undefined
      ) {
        throw new CancelledError()
      }
      if (awaitApplications) {
        if (exceptionalSettlement?.type === `rejected`) {
          throw exceptionalSettlement.error
        }
        if (exceptionalSettlement?.type === `pending`) {
          const replacement = await exceptionalSettlement.promise
          if (recoveryEpoch !== scopedRecoveryEpoch[0]) {
            throw new CancelledError()
          }
          if (!replacement.isSuccess && opts?.throwOnError) {
            throw replacement.error
          }
          return replacement
        }
      }

      if (awaitApplications && !isMutationPublicationBlocked() && settlement) {
        if (opts?.throwOnError) {
          await settlement
        } else {
          await settlement.catch(() => undefined)
        }
      }
      if (recoveryEpoch !== scopedRecoveryEpoch[0]) throw new CancelledError()
      return causalResult
    })

    return await Promise.all(refetchPromises)
  }

  const isMutationPublicationBlocked = (): boolean => {
    if (activeMutationHandlerCount > 0) return true
    for (const transaction of writeContext?.collection._state.transactions.values() ??
      []) {
      if (transaction.state === `persisting`) return true
    }
    return false
  }

  const ownedByAnotherCollection = (query: AnyQuery): boolean => {
    for (const owner of queryCollectionCacheOwners.get(query) ?? []) {
      if (owner !== cacheOwnerToken) return true
    }
    return false
  }

  /**
   * Updates a single query key in the cache with new items, handling both direct arrays
   * and wrapped response formats (when `select` is used).
   */
  const updateCacheDataForKey = (
    key: QueryKey,
    items: Array<any>,
    selectedItems?: Array<any>,
  ): boolean => {
    const query = findCachedQuery(key)
    const markUnpatchable = (): void => {
      if (query) unpatchedCacheVersions.set(query, query.state.dataUpdateCount)
    }
    if (isOnDemand && query && ownedByAnotherCollection(query)) {
      // Neither a local write nor its merge with an older fetch can become
      // another Collection's fetched result through the shared cache.
      markUnpatchable()
      return false
    }
    if (
      query?.state.status === `pending` &&
      query.state.fetchStatus !== `idle`
    ) {
      // An unfinished request cannot be completed by a direct write. An idle
      // eager raw-row cache still participates in the cache-seeding contract.
      markUnpatchable()
      return false
    }
    const writeCache = (data: unknown): void => {
      if (query) {
        queryCollectionDirectCachePatches.set(query, {
          owner: cacheOwnerToken,
          session: activeSyncSession[0],
        })
        // An idle eager seed needs a coherent Query status. Keep its zero
        // freshness timestamp; other edits preserve fetch and error state.
        query.setState(
          query.state.status === `pending`
            ? { data, status: `success` }
            : { data },
        )
        unpatchedCacheVersions.delete(query)
      } else {
        queryClient.setQueryData(key, data)
        const seededQuery = findCachedQuery(key)
        if (seededQuery)
          queryCollectionDirectCachePatches.set(seededQuery, {
            owner: cacheOwnerToken,
            session: activeSyncSession[0],
          })
      }
    }
    if (select) {
      const oldData = query?.state.data
      if (!oldData || typeof oldData !== `object`) {
        markUnpatchable()
        return false
      }
      if (Array.isArray(oldData)) {
        writeCache(items)
        return true
      }

      // Only a direct array property can be replaced without an inverse for
      // select. A derived projection may change each row's response shape.
      const selectedArray = selectedItems ?? select(oldData)
      if (!Array.isArray(selectedArray)) {
        markUnpatchable()
        return false
      }
      const property = Object.keys(oldData).find(
        (name) => (oldData as Record<string, unknown>)[name] === selectedArray,
      )
      if (property === undefined) {
        markUnpatchable()
        return false
      }
      writeCache({ ...oldData, [property]: items })
      return true
    } else {
      // Raw row writes must not overwrite a different cache format. Avoid even
      // a no-op setQueryData: it marks unrelated data fresh and clears invalidation.
      const previous = query?.state.data
      if (previous === undefined || Array.isArray(previous)) {
        writeCache(items)
        return true
      }
      return false
    }
  }

  // A direct write takes its position when it is called, so a fetch that
  // starts later counts as newer even if the write applies later.
  const reserveDirectWrite = (): number => {
    directWriteGeneration[0] = ++nextQueryCollectionAuthorityPosition[0]
    // A query that is not fetching holds no rows older than this write. A
    // deferred result keeps its own fetch start until it is merged.
    for (const [hashedQueryKey, observer] of observers) {
      if (
        getQuery(observer).state.fetchStatus !== `fetching` &&
        !pendingResultApplications.has(hashedQueryKey)
      )
        fetchStartGenerations.set(hashedQueryKey, directWriteGeneration[0])
    }
    return directWriteGeneration[0]
  }

  // Only an accepted write gains precedence over an older fetch.
  const claimDirectWriteKeys = (
    keys: Array<string | number>,
    position: number,
  ): void => {
    // Only a fetch in flight, or a deferred result, can return rows older
    // than this write. Without one, the per-key positions are not needed.
    let older =
      deferredResults[0] > 0 ||
      pendingDirectWrites[0] !== undefined ||
      pendingResultApplications.size > 0
    if (!older) {
      for (const query of trackedCacheQueries) {
        if (query.state.fetchStatus === `fetching`) {
          older = true
          break
        }
      }
    }
    if (!older) directWriteKeyGenerations.clear()
    else for (const key of keys) directWriteKeyGenerations.set(key, position)
  }

  const noteWaitingDirectWrite = (waiting: Promise<void>): void => {
    const clear = () => {
      if (pendingDirectWrites[0] === tail) pendingDirectWrites[0] = undefined
    }
    const tail = Promise.all([pendingDirectWrites[0], waiting]).then(
      clear,
      clear,
    )
    pendingDirectWrites[0] = tail
  }

  const updateCacheData: UpdateCacheData<any> = (
    getItems,
    changedKeys,
    position,
  ) => {
    writingDirectCache[0] = true
    try {
      const acceptedItems = getItems(changedKeys)
      const accepted = new Map(
        acceptedItems.map((item) => [getKey(item), item]),
      )
      writeDirectCache(getItems, changedKeys, accepted)
      // A deleted row ends its fetched ownership lifetime. A later direct
      // insert of the same key must not inherit that old subset's owners.
      for (const key of changedKeys) {
        if (accepted.has(key)) {
          acceptedRowPositions.set(key, position)
          latestAcceptedRowPosition[0] = Math.max(
            latestAcceptedRowPosition[0],
            position,
          )
          if ((rowToQueries.get(key)?.size ?? 0) === 0)
            unownedDirectWritePositions.set(key, position)
          else unownedDirectWritePositions.delete(key)
          continue
        }
        unownedDirectWritePositions.delete(key)
        acceptedRowPositions.delete(key)
        for (const owner of [...(rowToQueries.get(key) ?? [])]) {
          removeRowOwner(key, owner)
        }
      }
    } finally {
      writingDirectCache[0] = false
    }
  }

  const patchScopedCaches: [
    | ((
        keys: Array<string | number>,
        patch: (rows: Array<any>) => {
          patched: Array<any>
          touched: boolean
        },
      ) => Set<AnyQuery>)
    | undefined,
  ] = [undefined]

  // A direct write patches keys already present in active on-demand cache
  // entries. It cannot infer membership or window replacements from one row,
  // so inserted rows acquire no subset owner. Inactive entries under the base
  // key are removed so a later owner fetches its scope instead of reviving
  // stale rows. Unrelated Query entries belong outside that key prefix.
  // Eager collections retain their full-result cache patch.
  const writeDirectCache = (
    getItems: Parameters<UpdateCacheData<any>>[0],
    changedKeys: Array<string | number>,
    accepted: Map<string | number, any>,
  ): void => {
    const changed = new Set(changedKeys)
    const patchRows = (rows: Array<any>) => {
      const present = new Set<string | number>()
      let touched = false
      const patched = rows.flatMap((row) => {
        const key = getKey(row)
        present.add(key)
        if (!changed.has(key)) return [row]
        touched = true
        const next = accepted.get(key)
        return next === undefined ? [] : [next]
      })
      return { patched, present, touched }
    }

    if (isOnDemand) {
      const activeQueries = patchScopedCaches[0]?.(changedKeys, patchRows)

      for (const query of [...trackedCacheQueries]) {
        if (activeQueries?.has(query)) continue
        if (ownedByAnotherCollection(query) || query.getObserversCount() > 0)
          continue
        getQueryCache().remove(query)
      }
      return
    }

    const allCached = [...trackedCacheQueries]

    if (allCached.length > 0) {
      for (const query of allCached) {
        const data = query.state.data
        const rows = select && data !== undefined ? select(data) : data
        if (!Array.isArray(rows)) {
          updateCacheDataForKey(query.queryKey, getItems())
          continue
        }
        const { patched, present } = patchRows(rows)
        for (const key of changedKeys) {
          const next = accepted.get(key)
          if (!present.has(key) && next !== undefined) patched.push(next)
        }
        updateCacheDataForKey(query.queryKey, patched, rows)
      }
    } else {
      // Fallback: no queries in cache yet, seed the base query key.
      // This handles the case where updateCacheData is called before any queries are created.
      updateCacheDataForKey(baseKey, getItems())
    }
  }

  // Create write context for manual write operations
  let writeContext: {
    collection: any
    queryClient: QueryClient
    queryKey: Array<unknown>
    getKey: (item: any) => string | number
    begin: () => void
    write: (message: Omit<ChangeMessage<any>, `key`>) => void
    commit: () => SyncAppliedReceipt
    updateCacheData?: UpdateCacheData<any>
    reserveDirectWrite?: () => number
    claimDirectWriteKeys?: (
      keys: Array<string | number>,
      position: number,
    ) => void
    noteWaitingDirectWrite?: (waiting: Promise<void>) => void
    earlierCommits?: () => Promise<void> | undefined
  } | null = null

  const watchQueryCache = (remove: (hash: string) => void) =>
    getQueryCache().subscribe((event) => {
      const query = event.query
      if (event.type === `added` && partialMatchKey(query.queryKey, baseKey)) {
        trackCacheQuery(query)
      }

      if (!trackedCacheQueries.has(query)) return

      let hashedKey: string | undefined
      if (event.type === `updated`) {
        const { action } = event
        const success = action.type === `success` && !action.manual
        const failure = action.type === `error`
        if (action.type === `fetch`) {
          // Every Collection observing a shared Query records this physical
          // fetch's position, regardless of whose queryFn starts it.
          let fetchStart = queryCollectionFetchActionStarts.get(action)
          if (fetchStart === undefined) {
            fetchStart = ++nextQueryCollectionAuthorityPosition[0]
            queryCollectionFetchActionStarts.set(action, fetchStart)
          }
          hashedKey = hashKey(query.queryKey)
          fetchStartGenerations.set(hashedKey, fetchStart)
          // Query Core can coalesce distinct logical subset keys into one
          // physical Query. Every observer must use that fetch's position.
          const logicals = physicalToLogicalHashes.get(query.queryHash)
          if (logicals) {
            for (const logicalHash of logicals) {
              const observer = observers.get(logicalHash)
              if (!observer) {
                logicals.delete(logicalHash)
                continue
              }
              if (getQuery(observer) === query) {
                fetchStartGenerations.set(logicalHash, fetchStart)
              }
            }
            if (logicals.size === 0) {
              physicalToLogicalHashes.delete(query.queryHash)
            }
          }
          queryCollectionCurrentFetchStarts.set(query, fetchStart)
          const obsoleteFetchStarts = [
            ...(fetchApplicationRecords.get(query)?.keys() ?? []),
          ].filter((start) => start !== fetchStart)
          if (obsoleteFetchStarts.length > 0) {
            queueMicrotask(() =>
              retireFetchApplicationRecords(query, obsoleteFetchStarts),
            )
          }
          captureFetchResult(query, fetchStart)
        } else if (success) {
          // An observer can directly edit this Query while Query Core is
          // still notifying observers of the fetch. Its success action is
          // the fetched payload; the current Query state may already hold
          // the later local edit and must keep that provenance.
          if (query.state.data === action.data)
            queryCollectionDirectCachePatches.delete(query)
          queryCollectionSuccessfulFetchData.set(query, action.data)
          queryCollectionSuccessfulFetchVersions.set(
            query,
            query.state.dataUpdateCount,
          )
        }
        const fetchStart = queryCollectionCurrentFetchStarts.get(query)
        if (
          fetchStart !== undefined &&
          (success ||
            failure ||
            (action.type === `setState` && action.state.fetchStatus === `idle`))
        ) {
          if (success)
            queryCollectionSuccessfulFetchStarts.set(query, fetchStart)
          if (success || failure) captureFetchResult(query, fetchStart)
          // The observer can attach its receipt after this cache notification.
          queueMicrotask(() => {
            if (success) captureFetchApplications(query, fetchStart)
            retireFetchApplicationRecords(query, [fetchStart])
          })
        }
      }

      // Ownership uses our stable key, not the Query client's optional
      // custom cache hash function.
      hashedKey ??= hashKey(query.queryKey)
      // A retained fetch no longer needs its start position once it settles
      // or leaves the cache while the subset has no observer lease.
      if (
        !observers.has(hashedKey) &&
        (event.type === `removed` || query.state.fetchStatus !== `fetching`)
      ) {
        fetchStartGenerations.delete(hashedKey)
      }
      if (event.type === `removed`) {
        trackedCacheQueries.delete(query)
        if (hashToQueryKey.has(hashedKey)) remove(hashedKey)
      }
    })

  const releaseQueryCache = (
    allHashedKeys: ReadonlySet<string>,
    removeObserved = isEager,
  ) => {
    fetchStartGenerations.clear()
    unownedDirectWritePositions.clear()
    acceptedRowPositions.clear()
    latestAcceptedRowPosition[0] = 0
    // Removing a Query destroys it and synchronously cancels its retryer.
    // Finish this before a later collection sync can create a replacement.
    for (const query of [...trackedCacheQueries]) {
      const belongsToCleanup = [...getLogicalHashes(query)].some((hash) =>
        allHashedKeys.has(hash),
      )
      if (
        belongsToCleanup &&
        (removeObserved ||
          (ownedCacheQueries.has(query) && query.getObserversCount() === 0))
      ) {
        getQueryCache().remove(query)
      }
    }
    for (const query of trackedCacheQueries) {
      queryCollectionCacheOwners.get(query)?.delete(cacheOwnerToken)
    }
    trackedCacheQueries.clear()
    ownedCacheQueries = new WeakSet<AnyQuery>()
  }

  const openQueryObserver = (
    key: QueryKey,
    hashedQueryKey: string,
    subset?: QuerySubsetRequest,
  ): QueryObserver<Array<any>, any, Array<any>, Array<any>, any> => {
    const requestOptions = subset?.options ?? {}
    const extendedMeta = { ...meta }
    // Query functions need request options, but SSR must not serialize them.
    Object.defineProperty(extendedMeta, `loadSubsetOptions`, {
      value: requestOptions,
      enumerable: false,
      configurable: true,
      writable: true,
    })
    validateQueryKeyPrefix(key)

    const observerOptions: QueryObserverOptions<
      Array<any>,
      any,
      Array<any>,
      Array<any>,
      any
    > = {
      ...observerDefaults,
      ...(subset?.initialDataOptions ?? initialDataObserverOptions),
      queryKey: key,
      queryFn: (context: Parameters<typeof queryFn>[0]) => {
        const logicalHash = hashKey(context.queryKey)
        const physicalQuery = findCachedQuery(context.queryKey)
        fetchStartGenerations.set(
          logicalHash,
          Math.max(
            fetchStartGenerations.get(logicalHash) ?? 0,
            directWriteGeneration[0],
          ),
        )
        // A shared Query can outlive the acquisition that installed this
        // queryFn. Use the Query signal for shared fetches, but preserve its
        // lazy getter so an ignoring provider does not cause Query Core to
        // cancel an unobserved fetch.
        const queryWithSharedSignal = () => {
          const sharedContext = Object.defineProperties(
            {} as typeof context,
            Object.getOwnPropertyDescriptors(context),
          )
          sharedContext.meta = {
            ...context.meta,
            loadSubsetOptions: {
              ...requestOptions,
              get signal() {
                return context.signal
              },
            },
          }
          return queryFn(sharedContext)
        }
        if (
          (queryRefCounts.get(logicalHash) ?? 0) > 1 ||
          (physicalQuery?.getObserversCount() ?? 0) > 1 ||
          subset?.hasDependents() ||
          requestOptions.signal?.aborted
        ) {
          return queryWithSharedSignal()
        }
        const recoverReleasedSignal = (error: unknown) => {
          if (subset?.canRetry(error, physicalQuery, context.queryKey))
            return queryWithSharedSignal()
          throw error
        }
        try {
          return Promise.resolve(queryFn(context)).catch(recoverReleasedSignal)
        } catch (error) {
          return recoverReleasedSignal(error)
        }
      },
      meta: extendedMeta,
      structuralSharing: true,
      notifyOnChangeProps: `all`,
    }

    // Record the physical Query before user observer options can refuse
    // admission. Rollback then sees even a constructor-created empty entry.
    const defaulted = queryClient.defaultQueryOptions(observerOptions)
    const localQuery = getQueryCache().build(queryClient, defaulted)
    trackOwnedCacheQuery(localQuery, hashedQueryKey)
    hashToQueryKey.set(hashedQueryKey, key)
    const localObserver = new QueryObserver<
      Array<any>,
      any,
      Array<any>,
      Array<any>,
      any
    >(queryClient, defaulted)
    removePhysicalIndex(hashedQueryKey)
    observers.set(hashedQueryKey, localObserver)
    logicalToPhysicalHash.set(hashedQueryKey, localQuery.queryHash)
    let logicalSet = physicalToLogicalHashes.get(localQuery.queryHash)
    if (!logicalSet) {
      logicalSet = new Set()
      physicalToLogicalHashes.set(localQuery.queryHash, logicalSet)
    }
    logicalSet.add(hashedQueryKey)
    const physicalFetchStart = queryCollectionCurrentFetchStarts.get(localQuery)
    if (
      physicalFetchStart !== undefined &&
      (localQuery.state.fetchStatus === `fetching` ||
        queryCollectionSuccessfulFetchData.get(localQuery) ===
          localQuery.state.data)
    ) {
      fetchStartGenerations.set(hashedQueryKey, physicalFetchStart)
    }

    // Increment reference count for this query
    queryRefCounts.set(
      hashedQueryKey,
      (queryRefCounts.get(hashedQueryKey) || 0) + 1,
    )

    return localObserver
  }

  const bindings = [
    releaseQueryCache,
    nextQueryCollectionAuthorityPosition,
    watchQueryCache,
    patchScopedCaches,
    openQueryObserver,
    activeSyncSession,
    pendingResultApplications,
    requiredCacheGenerationFetchStart,
    scopedRecoveryPending,
    findCachedQuery,
    baseKey,
    fetchStartGenerations,
    hashKey as (key: QueryKey) => string,
    queryCollectionCurrentFetchStarts,
    directWriteGeneration,
    getQuery,
    observers,
    hashToQueryKey,
    getExceptionalResultSettlement,
    pendingReadyUnsubscribes,
    CancelledError,
    queryToRows,
    unownedDirectWritePositions,
    getKey,
    unsubscribes,
    queryRefCounts,
    persistedGcTime,
    validateQueryKeyPrefix,
    queryCollectionDirectCachePatches,
    unpatchedCacheVersions,
    cacheOwnerToken,
    queryCollectionSuccessfulFetchVersions,
    hasCurrentCacheGenerationFetch,
    getRecordedResultApplicationSettlement,
    devBuild,
    rowToQueries,
    directWriteKeyGenerations,
    acceptedRowPositions,
    removeRowOwner,
    scopedRecoveryEpoch,
    latestAcceptedRowPosition,
    getLoadSubsetDemandKey,
    makeComparator,
    toBooleanPredicate,
    QUERY_COLLECTION_GC_PREFIX,
    queryKey,
    LoadSubsetOperationAbortedError,
    cancelPreWriteFetch,
    observerDefaults.enabled,
    queryClient,
    trackOwnedCacheQuery,
    queryCollectionSuccessfulFetchData,
    select,
    getResult,
    InvalidQueryResultError,
    pendingDirectWrites,
    isMutationPublicationBlocked,
    queryCollectionSuccessfulFetchStarts,
    deepEquals,
    addRowOwner,
    whenSyncAccepted,
    recordResultApplicationSettlement,
    writingDirectCache,
    hasAppliedOwnership,
    awaitingFetchSuccessVersions,
    awaitingFetchSuccessNotification,
    deferredResults,
    updateCacheDataForKey,
    applyRefetchResultWhenUnsubscribed,
    ensureEagerSubscription,
    removeQueryOwnership,
    eagerStartup,
    getBaseQueryKey,
  ] as const

  const openSyncRun = (persistence: SyncPersistenceCapabilityV1 | null) => {
    const syncSession = {}
    patchScopedCaches[0] = undefined
    activeSyncSession[0] = syncSession
    eagerStartup[0] = undefined
    pendingResultApplications.clear()
    scopedRecoveryPending[0] = false
    const rotationPosition =
      persistence?.startupCacheGenerationRotated === true
        ? nextQueryCollectionAuthorityPosition[0]
        : undefined
    requiredCacheGenerationFetchStart[0] = rotationPosition
    // Rebuild on every start so caches created while sync was stopped are owned.
    trackedCacheQueries = new Set(
      getQueryCache().findAll({ queryKey: baseKey }),
    )
    for (const query of trackedCacheQueries) {
      const fetchStart = queryCollectionCurrentFetchStarts.get(query)
      const fetchStatus = query.state.fetchStatus
      if (fetchStatus === `fetching`) {
        const queryHash = hashKey(query.queryKey)
        fetchStartGenerations.set(
          queryHash,
          fetchStart ??
            fetchStartGenerations.get(queryHash) ??
            directWriteGeneration[0],
        )
      }
      if (
        rotationPosition !== undefined &&
        fetchStatus !== `idle` &&
        fetchStart === undefined
      ) {
        // Work started before the cache listener cannot establish a
        // replacement persisted cache generation.
        queryCollectionCurrentFetchStarts.set(query, rotationPosition)
      }
    }

    return syncSession
  }
  const startCollectionSync = (params: QuerySyncParams): SyncConfigRes => {
    const metadata = params.metadata
    const capability = metadata
      ? validateSyncPersistenceCapability(metadata.persistence)
      : null
    const retention = metadata?.collection.list(QUERY_COLLECTION_GC_PREFIX)
    const onDemand = isOnDemand
    const session = openSyncRun(capability)
    const existingQueries = [...trackedCacheQueries]
    let stopWatching: (() => void) | undefined
    const isCurrentRun = () => activeSyncSession[0] === session
    const stopBeforeInstall = () => {
      if (!isCurrentRun()) return
      activeSyncSession[0] = undefined
      eagerStartup[0] = undefined
      stopWatching?.()
      // A subscription can throw after Query Core attaches the observer.
      observers.forEach((observer) => observer.destroy())
      const hashes = new Set(hashToQueryKey.keys())
      unsubscribes.clear()
      observers.clear()
      hashToQueryKey.clear()
      queryRefCounts.clear()
      for (const query of existingQueries) ownedCacheQueries.delete(query)
      releaseQueryCache(hashes, false)
    }
    const input: QuerySyncStart = [
      params,
      session,
      capability,
      retention,
      onDemand,
      stopBeforeInstall,
    ]
    try {
      if (!onDemand && capability === null && !retention?.length)
        return startEagerSync(input, bindings)

      const runtime = loadAdvancedSync()
      const run = (module: AdvancedSyncModule) =>
        module.startQuerySync(input, bindings)
      if (!(runtime instanceof Promise)) return run(runtime)

      const expired = retention?.some(({ key, value }) => {
        const entry = parsePersistedQueryRetentionEntry(
          value,
          key.slice(QUERY_COLLECTION_GC_PREFIX.length),
        )
        return entry?.mode === `ttl` && entry.expiresAt <= Date.now()
      })
      let removeQuery: ((hash: string) => void) | undefined
      stopWatching = watchQueryCache((hash) => removeQuery?.(hash))
      input[7] = (remove) => {
        removeQuery = remove
        return stopWatching!
      }
      if (!onDemand && !expired) {
        const key = getBaseQueryKey()
        const observer = openQueryObserver(key, hashKey(key))
        // Hold the Query lease until the installed runtime subscribes.
        input[6] = [key, observer, observer.subscribe(() => {})]
      }

      let installed: SyncConfigRes | undefined
      let retireStartup!: () => void
      const pending = new Map<LoadSubsetOptions, Set<() => void>>()
      const startup = new Promise<SyncConfigRes | void>((resolve, reject) => {
        retireStartup = resolve
        void runtime
          .then((module) => {
            if (isCurrentRun()) {
              eagerStartup[0] = undefined
              installed = run(module)
              input[6]?.[2]()
            }
            resolve(installed)
          })
          .catch(reject)
      })
      if (!onDemand) eagerStartup[0] = startup
      void startup.catch((error: unknown) => {
        if (!isCurrentRun()) return
        stopBeforeInstall()
        params.fail(error)
      })

      return {
        loadSubset: onDemand
          ? (options) => {
              if (installed) return installed.loadSubset!(options)
              return new Promise<void>((resolve, reject) => {
                const owners = pending.get(options) ?? new Set()
                const signal = options.signal
                const detach = () => {
                  if (!owners.delete(abort)) return false
                  if (owners.size === 0) pending.delete(options)
                  signal?.removeEventListener(`abort`, abort)
                  return true
                }
                const abort = () => {
                  if (detach()) reject(new LoadSubsetOperationAbortedError())
                }
                owners.add(abort)
                pending.set(options, owners)
                signal?.addEventListener(`abort`, abort, { once: true })
                void startup
                  .then((result) => {
                    if (signal?.aborted) return abort()
                    if (!detach()) return
                    const settled = result?.loadSubset?.(options)
                    resolve(settled === true ? undefined : settled)
                  })
                  .catch((error: unknown) => {
                    detach()
                    reject(error)
                  })
              })
            }
          : undefined,
        unloadSubset: onDemand
          ? (options) => {
              const abort = pending.get(options)?.values().next().value
              if (abort) abort()
              else installed?.unloadSubset?.(options)
            }
          : undefined,
        restartAfterScopedRecovery: onDemand
          ? (rotated) =>
              installed
                ? installed.restartAfterScopedRecovery?.(rotated)
                : startup.then((result) =>
                    result?.restartAfterScopedRecovery?.(rotated),
                  )
          : undefined,
        cleanup: () => {
          for (const owners of pending.values())
            for (const abort of owners) abort()
          if (!installed) {
            retireStartup()
            stopBeforeInstall()
          }
          return installed?.cleanup?.()
        },
      }
    } catch (error) {
      stopBeforeInstall()
      throw error
    }
  }

  const enhancedInternalSync: SyncConfig<any>[`sync`] = (syncParams) => {
    // A direct write validates against every earlier commit, so track when
    // the last commit is accepted.
    let earlierCommits: Promise<void> | undefined
    const commit: typeof syncParams.commit = (signal) => {
      const applied = syncParams.commit(signal)
      const accepted = whenSyncAccepted(applied)
      if (accepted !== true) {
        const clear = () => {
          if (earlierCommits === tail) earlierCommits = undefined
        }
        const tail = accepted.then(clear, clear)
        earlierCommits = tail
      }
      return applied
    }
    const params = { ...syncParams, commit }
    const { begin, write, collection } = params
    // Store references for manual write operations
    const currentWriteContext = {
      collection,
      queryClient,
      queryKey: getBaseQueryKey() as Array<unknown>,
      getKey: getKey as (item: any) => string | number,
      begin,
      write,
      commit,
      updateCacheData,
      reserveDirectWrite,
      claimDirectWriteKeys,
      noteWaitingDirectWrite,
      earlierCommits: () => earlierCommits,
    }
    // Pair the QueryClient mount with this sync run so focus and reconnect
    // events work for standalone clients.
    queryClient.mount()
    writeContext = currentWriteContext
    const cleanup = (syncCleanup?: SyncConfigRes[`cleanup`]) => {
      if (writeContext === currentWriteContext) writeContext = null
      return runCleanupWithLocalTeardown(syncCleanup, () =>
        queryClient.unmount(),
      )
    }
    try {
      const sync = startCollectionSync(params)
      return { ...sync, cleanup: () => cleanup(sync.cleanup) }
    } catch (error) {
      cleanup()
      throw error
    }
  }

  // Create write utils using the manual-sync module
  const writeUtils = createWriteUtils<any, string | number, any>(
    () => writeContext,
  )

  // Explicit refetches use the fetch boundary while any handler is active.
  const runMutationHandler = <TParams>(
    handler: ((params: TParams) => Promise<void>) | undefined,
  ): ((params: TParams) => Promise<void>) | undefined =>
    handler &&
    (async (params) => {
      activeMutationHandlerCount++
      try {
        await handler(params)
      } finally {
        activeMutationHandlerCount--
      }
    })

  // Create utils instance with state and dependencies passed explicitly
  const utils: QueryCollectionUtils = new QueryCollectionUtilsImpl(
    state,
    refetch,
    writeUtils,
  )

  const sync = withCollectionSyncConfigFactory(
    { sync: enhancedInternalSync },
    (source, utilities, startSyncIfIdle) => {
      const boundUtilities = utilities as Record<
        string,
        (...args: Array<any>) => any
      >
      for (const name of Object.keys(writeUtils)) {
        const write = boundUtilities[name]!
        boundUtilities[name] = (...args) => {
          startSyncIfIdle()
          return write(...args)
        }
      }
      return source
    },
  )

  const options = {
    ...baseCollectionConfig,
    getKey,
    syncMode,
    sync,
    onInsert: runMutationHandler(onInsert),
    onUpdate: runMutationHandler(onUpdate),
    onDelete: runMutationHandler(onDelete),
    utils,
  }

  const collectionOptions: CollectionConfig<
    Record<string, unknown>,
    string | number,
    never,
    QueryCollectionUtils
  > & { utils: QueryCollectionUtils } = withCollectionConfigFactory(
    options,
    (client) =>
      queryCollectionOptions({
        ...config,
        queryClient:
          client.getDependency<QueryClient>(`queryClient`) ??
          config.queryClient,
        id: options.id,
      }) as typeof options,
  )
  return { bindings, options: collectionOptions }
}

type PreparedEagerQuery = [
  key: QueryKey,
  query: QueryObserver<Array<any>, any, Array<any>, Array<any>, any>,
  release: () => void,
]

type QueryRuntime = ReturnType<typeof createQueryRuntime>
export type QuerySyncBindings = QueryRuntime[`bindings`]
export interface QuerySubsetRequest {
  options: LoadSubsetOptions
  initialDataOptions: {
    initialData: () => undefined
    initialDataUpdatedAt: undefined
    placeholderData: undefined
  }
  hasDependents: () => boolean
  canRetry: (
    error: unknown,
    query: AnyQuery | undefined,
    key: QueryKey,
  ) => boolean
}

type QuerySyncParams = Parameters<SyncConfig<any>[`sync`]>[0]
type RetentionEntries = ReturnType<
  NonNullable<QuerySyncParams[`metadata`]>[`collection`][`list`]
>
export type QuerySyncStart = [
  params: QuerySyncParams,
  session: object,
  capability: SyncPersistenceCapabilityV1 | null,
  retention: RetentionEntries | undefined,
  onDemand: boolean,
  rollbackAdmission: () => void,
  prepared?: PreparedEagerQuery,
  adoptCacheWatch?: (remove: (hash: string) => void) => () => void,
]
