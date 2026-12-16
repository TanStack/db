 
import { untrack } from 'svelte'
 
import { SvelteMap } from 'svelte/reactivity'
import {
  UnhashableQueryIRError,
  createLiveQueryObserver,
  createLiveQuerySourceIdClaims,
  deepEquals,
  getLiveQueryHash,
  getPublicCollection,
  getStableValueHash,
  identifyLiveQuery,
  isCollection,
  prepareLiveQueryValue,
  rejectLiveQueryInput,
  releaseDeferredOnReclaim,
  resolveLiveQueryValue,
  resumeDeferredLiveQueryCollections,
} from '@tanstack/db'
import { useDbContext } from './db-context.js'
import type {
  ChangeMessage,
  Collection,
  CollectionStatus,
  Context,
  DbClient,
  DeferredLiveQueryCollections,
  GetResult,
  InferResultType,
  InitialQueryBuilder,
  LiveQueryHookConfig,
  LiveQueryKey,
  LiveQueryObserver,
  LiveQuerySnapshot,
  LiveQueryStatusFlags,
  NonSingleResult,
  QueryBuilder,
  SingleResult,
} from '@tanstack/db'

const DEFAULT_GC_TIME_MS = 1

/**
 * Return type for useLiveQuery hook
 * @property state - Reactive Map of query results (key → item)
 * @property data - Reactive array of query results in order, or single item when using findOne()
 * @property collection - The underlying query collection instance
 * @property status - Current query status
 * @property isLoading - True while initial query data is loading
 * @property isReady - True when query has received first data and is ready
 * @property isIdle - True when query hasn't started yet
 * @property isLoadingError - True when the first load failed
 * @property isCrashed - True when local storage or an invariant broke
 * @property isSyncError - True when data is shown and `health` has a problem
 * @property isCleanedUp - True when query has been cleaned up
 * @property isEnabled - False while the query function returns null or undefined
 */
export interface UseLiveQueryReturn<
  T extends object,
  TData = Array<T>,
> extends LiveQueryStatusFlags {
  state: Map<string | number, T>
  data: TData
  collection: Collection<T, string | number, {}>
  status: CollectionStatus
  isEnabled: true
}

/**
 * Return type for a query function that can return null or undefined. While
 * it does, the query is disabled, and `data` and `state` are `undefined`.
 */
export interface ConditionalUseLiveQueryReturn<
  T extends object,
  TData = Array<T>,
> extends LiveQueryStatusFlags {
  state: Map<string | number, T> | undefined
  data: TData | undefined
  collection: Collection<T, string | number, {}> | undefined
  status: CollectionStatus | `disabled`
  isEnabled: boolean
}

export interface UseLiveQueryReturnWithCollection<
  T extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
  TData = Array<T>,
> extends LiveQueryStatusFlags {
  state: Map<TKey, T>
  data: TData
  collection: Collection<T, TKey, TUtils>
  status: CollectionStatus
  isEnabled: true
}

type MaybeGetter<T> = T | (() => T)

export type UseLiveQueryConfig<TContext extends Context> =
  LiveQueryHookConfig<TContext> & {
    queryKey?: MaybeGetter<LiveQueryKey>
    client?: DbClient
  }

function toValue<T>(value: MaybeGetter<T>): T {
  if (typeof value === `function`) {
    return (value as () => T)()
  }
  return value
}

/**
 * Create a live query using a query function
 * @param queryFn - Query function that defines what data to fetch
 * @param deps - Array of reactive dependencies that trigger query re-execution when changed
 * @returns Reactive object with query data, state, and status information
 *
 * @remarks
 * **IMPORTANT - Destructuring in Svelte 5:**
 * Direct destructuring breaks reactivity. To destructure, wrap with `$derived`:
 *
 * ❌ **Incorrect** - Loses reactivity:
 * ```ts
 * const { data, isLoading } = useLiveQuery(...)
 * ```
 *
 * ✅ **Correct** - Maintains reactivity:
 * ```ts
 * // Option 1: Use dot notation (recommended)
 * const query = useLiveQuery(...)
 * // Access: query.data, query.isLoading
 *
 * // Option 2: Wrap with $derived for destructuring
 * const query = useLiveQuery(...)
 * const { data, isLoading } = $derived(query)
 * ```
 *
 * This is a fundamental Svelte 5 limitation, not a library bug. See:
 * https://github.com/sveltejs/svelte/issues/11002
 *
 * @example
 * // Basic query with object syntax (recommended pattern)
 * const todosQuery = useLiveQuery((q) =>
 *   q.from({ todos: todosCollection })
 *    .where(({ todos }) => eq(todos.completed, false))
 *    .select(({ todos }) => ({ id: todos.id, text: todos.text }))
 * )
 * // Access via: todosQuery.data, todosQuery.isLoading, etc.
 *
 * @example
 * // With reactive dependencies
 * let minPriority = $state(5)
 * const todosQuery = useLiveQuery(
 *   (q) => q.from({ todos: todosCollection })
 *          .where(({ todos }) => gt(todos.priority, minPriority)),
 *   [() => minPriority] // Re-run when minPriority changes
 * )
 *
 * @example
 * // Destructuring with $derived (if needed)
 * const query = useLiveQuery((q) =>
 *   q.from({ todos: todosCollection })
 * )
 * const { data, isLoading, isLoadingError } = $derived(query)
 * // Now data, isLoading, and isLoadingError maintain reactivity
 *
 * @example
 * // Join pattern
 * const issuesQuery = useLiveQuery((q) =>
 *   q.from({ issues: issueCollection })
 *    .join({ persons: personCollection }, ({ issues, persons }) =>
 *      eq(issues.userId, persons.id)
 *    )
 *    .select(({ issues, persons }) => ({
 *      id: issues.id,
 *      title: issues.title,
 *      userName: persons.name
 *    }))
 * )
 *
 * @example
 * // Handle loading and error states in template
 * const todosQuery = useLiveQuery((q) =>
 *   q.from({ todos: todoCollection })
 * )
 *
 * // In template:
 * // {#if todosQuery.isLoading}
 * //   <div>Loading...</div>
 * // {:else if todosQuery.isLoadingError}
 * //   <div>Error: {todosQuery.status}</div>
 * // {:else}
 * //   <ul>
 * //     {#each todosQuery.data as todo (todo.id)}
 * //       <li>{todo.text}</li>
 * //     {/each}
 * //   </ul>
 * // {/if}
 */
// Overload 1: Accept query function that always returns QueryBuilder
export function useLiveQuery<TContext extends Context>(
  queryFn: (q: InitialQueryBuilder) => QueryBuilder<TContext>,
  deps?: Array<() => unknown>,
): UseLiveQueryReturn<GetResult<TContext>, InferResultType<TContext>>

// Overload 1b: Accept query function that can return undefined/null
export function useLiveQuery<TContext extends Context>(
  queryFn: (
    q: InitialQueryBuilder,
  ) => QueryBuilder<TContext> | undefined | null,
  deps?: Array<() => unknown>,
): ConditionalUseLiveQueryReturn<GetResult<TContext>, InferResultType<TContext>>

/**
 * Create a live query using configuration object
 * @param config - Configuration object with query and options
 * @param deps - Array of reactive dependencies that trigger query re-execution when changed
 * @returns Reactive object with query data, state, and status information
 * @example
 * // Basic config object usage
 * const todosQuery = useLiveQuery({
 *   query: (q) => q.from({ todos: todosCollection }),
 *   gcTime: 60000
 * })
 *
 * @example
 * // With reactive dependencies
 * let filter = $state('active')
 * const todosQuery = useLiveQuery({
 *   query: (q) => q.from({ todos: todosCollection })
 *                  .where(({ todos }) => eq(todos.status, filter))
 * }, [() => filter])
 *
 * @example
 * // Handle all states uniformly
 * const itemsQuery = useLiveQuery({
 *   query: (q) => q.from({ items: itemCollection })
 * })
 *
 * // In template:
 * // {#if itemsQuery.isLoading}
 * //   <div>Loading...</div>
 * // {:else if itemsQuery.isLoadingError}
 * //   <div>Something went wrong</div>
 * // {:else if !itemsQuery.isReady}
 * //   <div>Preparing...</div>
 * // {:else}
 * //   <div>{itemsQuery.data.length} items loaded</div>
 * // {/if}
 */
// Overload 2: Accept config object
export function useLiveQuery<TContext extends Context>(
  config: UseLiveQueryConfig<TContext>,
  deps?: Array<() => unknown>,
): UseLiveQueryReturn<GetResult<TContext>, InferResultType<TContext>>

/**
 * Subscribe to an existing query collection (can be reactive)
 * @param liveQueryCollection - Pre-created query collection to subscribe to (can be a getter)
 * @returns Reactive object with query data, state, and status information
 * @example
 * // Using pre-created query collection
 * const myLiveQuery = createLiveQueryCollection((q) =>
 *   q.from({ todos: todosCollection }).where(({ todos }) => eq(todos.active, true))
 * )
 * const queryResult = useLiveQuery(myLiveQuery)
 *
 * @example
 * // Reactive query collection reference
 * let selectedQuery = $state(todosQuery)
 * const queryResult = useLiveQuery(() => selectedQuery)
 *
 * // Switch queries reactively
 * selectedQuery = archiveQuery
 *
 * @example
 * // Access query collection methods directly
 * const queryResult = useLiveQuery(existingQuery)
 *
 * // Use underlying collection for mutations
 * const handleToggle = (id) => {
 *   queryResult.collection.update(id, draft => { draft.completed = !draft.completed })
 * }
 *
 * @example
 * // Handle states consistently
 * const queryResult = useLiveQuery(sharedQuery)
 *
 * // In template:
 * // {#if queryResult.isLoading}
 * //   <div>Loading...</div>
 * // {:else if queryResult.isLoadingError}
 * //   <div>Error loading data</div>
 * // {:else}
 * //   {#each queryResult.data as item (item.id)}
 * //     <Item {...item} />
 * //   {/each}
 * // {/if}
 */
// Overload 3: Accept pre-created live query collection WITHOUT SingleResult (returns array)
export function useLiveQuery<
  TResult extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
>(
  liveQueryCollection: MaybeGetter<
    Collection<TResult, TKey, TUtils> & NonSingleResult
  >,
): UseLiveQueryReturnWithCollection<TResult, TKey, TUtils, Array<TResult>>

// Overload 4: Accept pre-created live query collection WITH SingleResult (returns single item)
export function useLiveQuery<
  TResult extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
>(
  liveQueryCollection: MaybeGetter<
    Collection<TResult, TKey, TUtils> & SingleResult
  >,
): UseLiveQueryReturnWithCollection<TResult, TKey, TUtils, TResult | undefined>

// Implementation
export function useLiveQuery(
  configOrQueryOrCollection: any,
  deps: Array<() => unknown> = [],
): ConditionalUseLiveQueryReturn<any, unknown> {
  const context = useDbContext()
  const contextDbClient = context?.client
  // Source Collection IDs this hook's client-backed queries read, kept until
  // it unmounts.
  const sourceIdClaims = createLiveQuerySourceIdClaims()

  // A stable client key keeps the resolved binding; page changes keep only
  // its Collection when the resolver confirms that the plan is unchanged.
  let previous:
    | {
        collection: ReturnType<typeof resolveLiveQueryValue>
        client?: DbClient
        queryKey?: LiveQueryKey
        queryHash?: string
        move?: () => void
        ownsCollection?: boolean
        onPreload: () => void
      }
    | undefined
  const resolved = $derived.by(() => {
    let commitWindow: (() => void) | undefined
    // Try the getter form first; a query callback needs the builder supplied
    // by preparation below, so retain the original input if this call fails.
    let unwrappedParam = configOrQueryOrCollection
    try {
      unwrappedParam = toValue(configOrQueryOrCollection)
    } catch {
      // Use the original input.
    }

    // Check if it's already a collection by checking for specific collection methods
    const inputIsCollection = isCollection(unwrappedParam)
    const dbClient = inputIsCollection
      ? contextDbClient
      : ((unwrappedParam as { client?: DbClient } | null)?.client ??
        contextDbClient)

    if (inputIsCollection) {
      // Warn when passing a collection directly with on-demand sync mode
      // In on-demand mode, data is only loaded when queries with predicates request it
      // Passing the collection directly doesn't provide any predicates, so no data loads
      const syncMode = (unwrappedParam as { config?: { syncMode?: string } })
        .config?.syncMode
      if (syncMode === `on-demand`) {
        console.warn(
          `[useLiveQuery] Warning: Passing a collection with syncMode "on-demand" directly to useLiveQuery ` +
            `will not load any data. In on-demand mode, data is only loaded when queries with predicates request it.\n\n` +
            `Instead, use a query builder function:\n` +
            `  const { data } = useLiveQuery((q) => q.from({ c: myCollection }).select(({ c }) => c))\n\n` +
            `Or switch to syncMode "eager" if you want all data to sync automatically.`,
        )
      }
      // It's already a collection, ensure sync is started for Svelte helpers
      // Only start sync if the collection is in idle state
      if (unwrappedParam.status === `idle`) {
        unwrappedParam.startSyncImmediate()
      }
      return (previous = {
        collection: unwrappedParam,
        client: dbClient,
        queryHash: getStableValueHash(
          [`collection`, unwrappedParam.id],
          `queryKey`,
        ),
        onPreload: () => {},
        move: undefined,
      })
    }

    // Reference deps to make computed reactive to them
    const dependencyValues = deps.map((dep) => toValue(dep))
    const deferredCollections: DeferredLiveQueryCollections = new Set()
    // The compile boundary: a query rejected anywhere after preparation
    // releases the sync starts it deferred, so a later reader can start them.
    try {
      const configuredQueryKey = (
        unwrappedParam as { queryKey?: MaybeGetter<LiveQueryKey> } | null
      )?.queryKey
      const queryKey = configuredQueryKey
        ? toValue(configuredQueryKey)
        : undefined
      if (
        dbClient &&
        queryKey?.length &&
        previous?.collection &&
        previous.client === dbClient &&
        deepEquals(previous.queryKey, queryKey)
      )
        return previous
      const preparedValue = prepareLiveQueryValue(
        unwrappedParam,
        dbClient,
        deferredCollections,
      )

      // A DbClient matches preloaded and hydrated queries by identity hash, so
      // a client-backed query without queryKey needs a stable IR identity and
      // keeps each source Collection ID's object while the hook is mounted.
      const derivedHash =
        dbClient && !queryKey?.length
          ? identifyLiveQuery(
              preparedValue,
              {
                claims: sourceIdClaims,
                client: dbClient,
                bindingName: `useLiveQuery`,
              },
              getLiveQueryHash,
            )
          : undefined

      let queryHash: string | undefined
      try {
        queryHash =
          deps.length > 0 && !queryKey?.length
            ? getStableValueHash(
                [
                  `deps`,
                  dependencyValues,
                  derivedHash ?? getLiveQueryHash(preparedValue),
                ],
                `queryKey`,
              )
            : (derivedHash ?? getLiveQueryHash(preparedValue, queryKey))
      } catch (error) {
        // A dependency value or a client-free query that cannot be hashed
        // leaves hydration without a key; it does not reject the query. An
        // empty key counts as none; a nonempty one must hash.
        if (!(error instanceof UnhashableQueryIRError)) throw error
        if (queryKey?.length) throw error
      }

      let collection: Collection<any, any, any> | null
      if (isCollection(preparedValue)) {
        collection = preparedValue
      } else {
        // Client observers consume page snapshots independently of the local
        // Collection, so this path does not use equality-partition pooling.
        collection = resolveLiveQueryValue(preparedValue, {
          gcTime: DEFAULT_GC_TIME_MS,
          pool: dbClient ? false : undefined,
          previousCollection:
            previous?.ownsCollection && previous.client === dbClient
              ? previous.collection
              : null,
          windowOwner: sourceIdClaims,
          onWindowChange: (move) => {
            commitWindow = move
          },
        })
      }

      // A setup that never subscribes releases its deferred sync starts when
      // garbage collection reclaims the live query it built. A Collection
      // the input supplied is not this setup's to reclaim.
      const cancelReclaimRelease =
        collection && !isCollection(preparedValue)
          ? releaseDeferredOnReclaim(collection, deferredCollections)
          : undefined
      return (previous = {
        collection,
        queryKey: queryKey && [...queryKey],
        ownsCollection: !isCollection(preparedValue),
        move: commitWindow,
        client: dbClient,
        queryHash,
        // The subscribing effect releases the starts, so it drops the
        // reclaim release.
        onPreload: () => {
          cancelReclaimRelease?.()
          resumeDeferredLiveQueryCollections(deferredCollections)
        },
      })
    } catch (error) {
      return rejectLiveQueryInput(deferredCollections, error)
    }
  })

  // Source notifications write Svelte state. Apply moves outside the derived
  // input. Client-backed moves replace the observer for the new page hash;
  // other window moves retain it. A move applies once: an unchanged client key
  // returns the same binding after a rejected read, and replaying its move
  // would undo a later imperative window change.
  $effect.pre(() => {
    const next = resolved
    const move = next.move
    next.move = undefined
    untrack(() => move?.())
  })
  const observerInput = $derived.by(() => {
    const next = resolved
    return next.client ? next : next.collection
  })
  // One observer per Collection or client page identity. Building it
  // subscribes to nothing: the effect below attaches it and disposes it.
  const observer = $derived.by(() => {
    observerInput
    const next = untrack(() => resolved)
    return createLiveQueryObserver(next.collection, next)
  })
  // Resolve at the call, so a rejected input throws from it.
  const initialObserver = untrack(() => observer)
  // A server render and a hydrating mount show the server's view until the
  // effect subscribes.
  const serverSnapshot =
    typeof window === `undefined` || context?.hydrating
      ? initialObserver.getServerSnapshot()
      : undefined

  // Keyed rows of the subscribed observer, updated granularly by its changes.
  const state = new SvelteMap<string | number, any>(serverSnapshot?.state ?? [])
  // The subscribed observer and its last snapshot.
  let published = $state.raw<
    | {
        observer: LiveQueryObserver<any, any>
        snapshot: LiveQuerySnapshot<any, any>
      }
    | undefined
  >(serverSnapshot && { observer: initialObserver, snapshot: serverSnapshot })
  // The last snapshot a read or a publication showed, and the Collection it
  // belongs to: an unmounted binding keeps showing both in every field.
  type Shown = {
    snapshot: LiveQuerySnapshot<any, any>
    collection: Collection<any, any, any> | null | undefined
  }
  let shown: Shown | undefined

  const publish = (
    current: LiveQueryObserver<any, any>,
    collection: Shown[`collection`],
    changes?: Array<ChangeMessage<any>>,
  ) => {
    const snapshot = current.getSnapshot()
    untrack(() => {
      if (changes && changes.length > 0) {
        for (const change of changes) {
          switch (change.type) {
            case `insert`:
            case `update`:
              state.set(change.key, change.value)
              break
            case `delete`:
              state.delete(change.key)
              break
          }
        }
      } else {
        state.clear()
        for (const [key, value] of snapshot.state ?? []) {
          state.set(key, value)
        }
      }
    })
    published = { observer: current, snapshot }
    shown = { snapshot, collection }
  }

  // Subscribe when the Collection or client page identity changes.
  $effect(() => {
    const current = observer
    const next = untrack(() => resolved)
    current.subscribe((changes: Array<ChangeMessage<any>> | undefined) => {
      publish(current, next.collection, changes)
    })
    try {
      next.onPreload()
      publish(current, next.collection)
    } catch (error) {
      current.dispose()
      throw error
    }
    return () => current.dispose()
  })

  // Every read shows the current observer. Until the effect subscribes it, at
  // mount and right after the input changes, a read asks the observer itself.
  // Once subscribed, each field follows its publications through its own
  // derived value, so a row-only publication does not invalidate a status-only
  // consumer. Every read goes through the compiled query, so a query the hook
  // rejected throws on each read instead of serving the previous query's
  // state.
  const unpublished = () => {
    const { collection } = resolved
    const current = observer
    if (published?.observer === current) return undefined
    const snapshot = current.getSnapshot()
    shown = { snapshot, collection }
    return snapshot
  }
  // An unmounted binding keeps the result it showed last, with its
  // Collection, so a source write or an input change after it unmounts does
  // not reach a read, even one it never subscribed.
  let released: Shown | undefined
  $effect.pre(() => () => {
    released = shown
  })
  const view = () => released?.snapshot ?? unpublished()
  // A disabled query has no keyed rows: its `state`, like its `data`, is
  // `undefined`.
  const isEnabled = $derived(published?.snapshot.isEnabled)
  const result = {
    get state() {
      const snapshot = view()
      if (snapshot) return snapshot.state
      return isEnabled ? state : undefined
    },
    get collection() {
      return (
        getPublicCollection(
          released ? released.collection : resolved.collection,
        ) ?? undefined
      )
    },
  }
  for (const field of [
    `data`,
    `status`,
    `isEnabled`,
    `isLoading`,
    `isReady`,
    `isIdle`,
    `isLoadingError`,
    `isCrashed`,
    `isCleanedUp`,
    `isSyncError`,
    `health`,
  ] as const) {
    const value = $derived(published?.snapshot[field])
    Object.defineProperty(result, field, {
      enumerable: true,
      configurable: true,
      get() {
        const snapshot = view()
        return snapshot ? snapshot[field] : value
      },
    })
  }
  return result as typeof result &
    Pick<
      ConditionalUseLiveQueryReturn<any>,
      `state` | `data` | `status` | `isEnabled` | keyof LiveQueryStatusFlags
    >
}
