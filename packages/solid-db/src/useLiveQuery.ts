import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  onCleanup,
  untrack,
} from 'solid-js'
import { ReactiveMap } from '@solid-primitives/map'
import {
  createLiveQueryObserver,
  getPublicCollection,
  isCollection,
  isSingleResultCollection,
  prepareLiveQueryValue,
  resolveLiveQueryValue,
  toBoundaryError,
} from '@tanstack/db'
import { createStore, reconcile } from 'solid-js/store'
import { createRowStore, createStoreReadView } from './store-materialization'
import type { Accessor } from 'solid-js'
import type {
  ChangeMessage,
  Collection,
  CollectionStatus,
  Context,
  GetResult,
  InferResultType,
  InitialQueryBuilder,
  LiveQueryHookConfig,
  LiveQueryObserver,
  LiveQuerySnapshot,
  LiveQueryStatusFlags,
  NonSingleResult,
  QueryBuilder,
  SingleResult,
} from '@tanstack/db'

const DEFAULT_GC_TIME_MS = 1

/**
 * Create a live query using a query function
 * @param queryFn - Query function that defines what data to fetch
 * @returns Accessor that returns data with Suspense support, with state and status information as properties
 * @example
 * // Basic query with object syntax
 * const todosQuery = useLiveQuery((q) =>
 *   q.from({ todos: todosCollection })
 *    .where(({ todos }) => eq(todos.completed, false))
 *    .select(({ todos }) => ({ id: todos.id, text: todos.text }))
 * )
 *
 * @example
 * // With dependencies that trigger re-execution
 * const todosQuery = useLiveQuery(
 *   (q) => q.from({ todos: todosCollection })
 *          .where(({ todos }) => gt(todos.priority, minPriority())),
 * )
 *
 * @example
 * // Join pattern
 * const personIssues = useLiveQuery((q) =>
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
 * // Handle loading and error states
 * const todosQuery = useLiveQuery((q) =>
 *   q.from({ todos: todoCollection })
 * )
 *
 * return (
 *   <Switch>
 *     <Match when={todosQuery.isLoading}>
 *       <div>Loading...</div>
 *     </Match>
 *     <Match when={todosQuery.isLoadingError}>
 *       <div>Error: {todosQuery.status}</div>
 *     </Match>
 *     <Match when={todosQuery.isReady}>
 *       <For each={todosQuery()}>
 *         {(todo) => <li key={todo.id}>{todo.text}</li>}
 *       </For>
 *     </Match>
 *   </Switch>
 * )
 *
 * @example
 * // Use Suspense boundaries
 * const todosQuery = useLiveQuery((q) =>
 *   q.from({ todos: todoCollection })
 * )
 *
 * return (
 *   <Suspense fallback={<div>Loading...</div>}>
 *     <For each={todosQuery()}>
 *       {(todo) => <li key={todo.id}>{todo.text}</li>}
 *     </For>
 *   </Suspense>
 * )
 */

// Overload 1: Accept query function that always returns QueryBuilder
export function useLiveQuery<TContext extends Context>(
  queryFn: (q: InitialQueryBuilder) => QueryBuilder<TContext>,
): Accessor<InferResultType<TContext>> & {
  state: ReactiveMap<string | number, GetResult<TContext>>
  collection: Collection<GetResult<TContext>, string | number, {}>
  status: CollectionStatus
  isEnabled: true
} & LiveQueryStatusFlags

// Overload 1b: Accept query function that can return undefined/null
export function useLiveQuery<TContext extends Context>(
  queryFn: (
    q: InitialQueryBuilder,
  ) => QueryBuilder<TContext> | undefined | null,
): Accessor<InferResultType<TContext> | undefined> & {
  state: ReactiveMap<string | number, GetResult<TContext>> | undefined
  collection: Collection<GetResult<TContext>, string | number, {}> | undefined
  status: CollectionStatus | `disabled`
  isEnabled: boolean
} & LiveQueryStatusFlags

/**
 * Create a live query using configuration object
 * @param config - Configuration object with query and options
 * @returns Accessor that returns data with Suspense support, with state and status information as properties
 * @example
 * // Basic config object usage
 * const todosQuery = useLiveQuery(() => ({
 *   query: (q) => q.from({ todos: todosCollection }),
 *   gcTime: 60000
 * }))
 *
 * @example
 * // With query builder and options
 * const queryBuilder = new Query()
 *   .from({ persons: collection })
 *   .where(({ persons }) => gt(persons.age, 30))
 *   .select(({ persons }) => ({ id: persons.id, name: persons.name }))
 *
 * const personsQuery = useLiveQuery(() => ({ query: queryBuilder }))
 *
 * @example
 * // Handle all states uniformly
 * const itemsQuery = useLiveQuery(() => ({
 *   query: (q) => q.from({ items: itemCollection })
 * }))
 *
 * return (
 *   <Switch fallback={<div>{itemsQuery().length} items loaded</div>}>
 *     <Match when={itemsQuery.isLoading}>
 *       <div>Loading...</div>
 *     </Match>
 *     <Match when={itemsQuery.isLoadingError}>
 *       <div>Something went wrong</div>
 *     </Match>
 *     <Match when={!itemsQuery.isReady}>
 *       <div>Preparing...</div>
 *     </Match>
 *   </Switch>
 * )
 */
// Overload 2: Accept config object
export function useLiveQuery<TContext extends Context>(
  config: Accessor<LiveQueryHookConfig<TContext>>,
): Accessor<InferResultType<TContext>> & {
  state: ReactiveMap<string | number, GetResult<TContext>>
  collection: Collection<GetResult<TContext>, string | number, {}>
  status: CollectionStatus
  isEnabled: true
} & LiveQueryStatusFlags

/**
 * Subscribe to an existing live query collection
 * @param liveQueryCollection - Pre-created live query collection to subscribe to
 * @returns Accessor that returns data with Suspense support, with state and status information as properties
 * @example
 * // Using pre-created live query collection
 * const myLiveQuery = createLiveQueryCollection((q) =>
 *   q.from({ todos: todosCollection }).where(({ todos }) => eq(todos.active, true))
 * )
 * const todosQuery = useLiveQuery(() => myLiveQuery)
 *
 * @example
 * // Access collection methods directly
 * const existingQuery = useLiveQuery(() => existingCollection)
 *
 * // Use collection for mutations
 * const handleToggle = (id) => {
 *   existingQuery.collection.update(id, draft => { draft.completed = !draft.completed })
 * }
 *
 * @example
 * // Handle states consistently
 * const sharedQuery = useLiveQuery(() => sharedCollection)
 *
 * return (
 *  <Switch fallback={<div><For each={sharedQuery()}>{(item) => <Item key={item.id} {...item} />}</For></div>}>
 *    <Match when={sharedQuery.isLoading}>
 *      <div>Loading...</div>
 *    </Match>
 *    <Match when={sharedQuery.isLoadingError}>
 *      <div>Error loading data</div>
 *    </Match>
 *  </Switch>
 * )
 */
// Overload 3: Accept pre-created live query collection (non-single result)
export function useLiveQuery<
  TResult extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
>(
  liveQueryCollection: Accessor<
    Collection<TResult, TKey, TUtils> & NonSingleResult
  >,
): Accessor<Array<TResult>> & {
  state: ReactiveMap<TKey, TResult>
  collection: Collection<TResult, TKey, TUtils>
  status: CollectionStatus
  isEnabled: true
} & LiveQueryStatusFlags

// Overload 3b: Accept pre-created live query collection with singleResult: true
export function useLiveQuery<
  TResult extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
>(
  liveQueryCollection: Accessor<
    Collection<TResult, TKey, TUtils> & SingleResult
  >,
): Accessor<TResult | undefined> & {
  state: ReactiveMap<TKey, TResult>
  collection: Collection<TResult, TKey, TUtils> & SingleResult
  status: CollectionStatus
  isEnabled: true
} & LiveQueryStatusFlags

// Implementation - use function overloads to infer the actual collection type
export function useLiveQuery(
  configOrQueryOrCollection: (queryFn?: any) => any,
) {
  let previousCollection: ReturnType<typeof resolveLiveQueryValue> = null
  const resolveNext = (value: unknown) =>
    (previousCollection = resolveLiveQueryValue(value, {
      gcTime: DEFAULT_GC_TIME_MS,
      previousCollection,
      windowOwner: resolveNext,
    }))
  const collection = createMemo(
    () => {
      const value =
        configOrQueryOrCollection.length === 1
          ? configOrQueryOrCollection
          : configOrQueryOrCollection()
      // Query-input reads define binding dependencies. Compilation can drain
      // source rows synchronously; those reads belong to the result instead.
      const prepared = prepareLiveQueryValue(value, undefined)
      return untrack(() => {
        if (isCollection(prepared)) {
          prepared.startSyncImmediate()
          previousCollection = null
          return prepared as Collection
        }
        return resolveNext(prepared)
      })
    },
    undefined,
    { name: `TanstackDBCollectionMemo` },
  )

  // Reactive state that gets updated granularly through change events
  const state = new ReactiveMap<string | number, any>()

  // Keep the live Collection's result keys private while preserving one stable
  // Solid store per logical row. A row's public $key can belong to an upstream
  // Collection and is therefore not necessarily unique in this result.
  const rowsByKey = new Map<
    string | number,
    { value: any; update: (value: any) => void }
  >()
  let rowsCollection: Collection<any, any, any> | null = null
  const [data, setData] = createStore<Array<any>>([], {
    name: `TanstackDBData`,
  })

  const readData = createStoreReadView(data)

  // Core's observer owns status, flags, and health; a disabled input gets its
  // disabled snapshot. Building it activates nothing: the effect below
  // subscribes. Every read asks the observer, so a read before that
  // subscription, or right after the input changes, shows the true status;
  // `published` makes the read reactive. An unmounted binding keeps its last
  // snapshot, and so does a rejected input: its query callback threw, so it
  // has no observer to ask.
  const observer = createMemo(() => {
    const current = createLiveQueryObserver(collection())
    onCleanup(() => current.dispose())
    return current
  })
  const [published, publish] = createSignal(undefined, { equals: false })
  // The last snapshot a read showed, and the Collection it belongs to: an
  // unmounted binding shows both in every field.
  type Shown = {
    snapshot: LiveQuerySnapshot<any, any>
    collection: ReturnType<typeof collection>
  }
  let released: Shown | undefined
  let shown: Shown | undefined
  const snapshot = () => {
    if (released) return released.snapshot
    published()
    try {
      const current = observer().getSnapshot()
      shown = { snapshot: current, collection: collection() }
      return current
    } catch (error) {
      if (shown) return shown.snapshot
      throw error
    }
  }
  const syncState = (entries: Iterable<[string | number, any]>) => {
    state.clear()
    for (const [key, value] of entries) state.set(key, value)
  }
  // The current Collection's rows, in order, as one store per row: a row
  // keeps its store while its key stays, and a new Collection starts new
  // ones.
  const rowsOf = (currentCollection: Collection<any, any, any>) => {
    if (rowsCollection !== currentCollection) {
      rowsByKey.clear()
      rowsCollection = currentCollection
    }
    const nextRows: Array<any> = []
    const retainedKeys = new Set<string | number>()

    for (const [key, value] of currentCollection.entries()) {
      retainedKeys.add(key)

      const existing = rowsByKey.get(key)
      if (existing) {
        existing.update(value)
        nextRows.push(existing.value)
      } else {
        const row = createRowStore(value)
        rowsByKey.set(key, row)
        nextRows.push(row.value)
      }
    }

    for (const key of rowsByKey.keys()) {
      if (!retainedKeys.has(key)) rowsByKey.delete(key)
    }
    return nextRows
  }
  // Helper to sync data array from collection in correct order
  const syncDataFromCollection = (
    currentCollection: Collection<any, any, any>,
  ) => {
    const nextRows = rowsOf(currentCollection)
    setData((previous) => reconcile(nextRows, { key: null })(previous))
  }
  // The Collection the effect below subscribed to. Until it subscribes to
  // the current one, as at setup, where the component body reads, or inside
  // a batch, before Solid runs that effect, a read brings the views to the
  // Collection's rows first (`data`) or reads them from its snapshot
  // (`state`), so they match the status read with them.
  let subscribedCollection: Collection<any, any, any> | undefined
  const unsubscribed = (currentCollection: Collection<any, any, any>) =>
    !released && subscribedCollection !== currentCollection

  // Generation guard for the resource's async continuations: Solid discards a
  // superseded fetch's *return value*, but the writes below are side effects
  // into hook-scoped state and would still run — resurrecting rows/status from
  // a collection that has already been replaced.
  let resourceGeneration = 0
  let localWait:
    | {
        observer: LiveQueryObserver<any, any>
        collection: Collection<any, any, any>
        ready: boolean
      }
    | undefined
  // The Collections this binding saw ready, from a publication or a read.
  const readyCollections = new WeakSet<Collection<any, any, any>>()
  const releaseLocalWait = () => {
    localWait?.observer.dispose()
    localWait = undefined
  }
  onCleanup(() => {
    if (!shown) snapshot()
    released = shown
    resourceGeneration++
    releaseLocalWait()
  })

  const [getDataResource] = createResource(
    () => ({ currentCollection: collection() }),
    async ({ currentCollection }) => {
      const generation = ++resourceGeneration
      releaseLocalWait()
      if (!currentCollection) return data
      const preloader = createLiveQueryObserver(currentCollection)
      localWait = {
        observer: preloader,
        collection: currentCollection,
        ready: false,
      }
      try {
        await preloader.preload()
      } catch {
        // The settled load ends the suspense. A failure before readiness
        // shows in the status, and reading the data throws it; a cleanup that
        // abandons the load is no failure.
        if (generation === resourceGeneration) releaseLocalWait()
        return data
      }
      if (generation !== resourceGeneration) return data
      localWait.ready = true
      // `preload` waits for readiness but does not itself
      // retain the Collection after it settles. Hold one observer
      // subscription across Solid's ready-before-commit Suspense gap.
      preloader.subscribe(() => {})
      // Solid disposes a provisional effect only after the resource settles
      // and Suspense re-evaluates the branch. Check on the next turn: a real
      // commit still owns the Collection, while a suspended branch keeps the
      // preload observer until its later commit or root cleanup.
      setTimeout(() => {
        if (
          localWait?.observer === preloader &&
          subscribedCollection === currentCollection
        ) {
          releaseLocalWait()
        }
      }, 0)
      // Show the loaded rows before Suspense reveals a branch whose effects
      // have not subscribed yet.
      batch(() => {
        syncState(currentCollection.entries())
        syncDataFromCollection(currentCollection)
        publish()
      })
      return data
    },
    {
      name: `TanstackDBData`,
      deferStream: false,
      initialValue: data,
    },
  )

  createEffect(() => {
    const currentCollection = collection()
    const currentObserver = observer()
    // Clear any keys carried over from a previous collection before the new
    // observer re-seeds via `includeInitialState` (which only inserts current
    // rows, never deletes stale ones). Without this, switching collections
    // leaves the dropped keys in `state` until the async resource reconciles.
    state.clear()
    if (!currentCollection) {
      rowsCollection = null
      setData([])
      return
    }

    // The shared observer owns subscription, the ready-race, and status; Solid
    // materializes into its keyed ReactiveMap (granular) + reconciled store.
    const unsubscribe = currentObserver.subscribe(
      (changes: Array<ChangeMessage<any>> | undefined) => {
        // Readiness counts when the observer publishes it, even if the
        // Collection crashes before a reader runs, as inside one batch.
        if (currentObserver.getSnapshot().isReady)
          readyCollections.add(currentCollection)
        batch(() => {
          if (changes) {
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
            // Cleanup and other status-only publications carry no row deltas.
            // Rebuild the keyed view so it cannot diverge from ordered data.
            syncState(currentObserver.getSnapshot().state ?? [])
          }
          syncDataFromCollection(currentCollection)
          publish()
        })
      },
    )
    subscribedCollection = currentCollection
    if (localWait?.ready && localWait.collection === currentCollection) {
      releaseLocalWait()
    }
    // An already-ready empty collection produces no initial row batch. Bring
    // ordered data in line synchronously instead of waiting for the resource
    // continuation to correct the previous collection's rows.
    batch(() => {
      syncDataFromCollection(currentCollection)
      publish()
    })

    onCleanup(() => {
      if (subscribedCollection === currentCollection) {
        subscribedCollection = undefined
      }
      unsubscribe()
    })
  })

  // Reading `data` throws for the nearest <ErrorBoundary> only while the
  // current Collection was never ready. After its first ready a failure keeps
  // the rows readable, and the flags and `health` report it. Data readers
  // follow this memo, not every publication.
  const failedBeforeReady = createMemo(() => {
    const currentCollection = collection()
    const { isReady, isLoadingError, isCrashed } = snapshot()
    if (!currentCollection) return false
    if (isReady) readyCollections.add(currentCollection)
    return (
      (isLoadingError || isCrashed) && !readyCollections.has(currentCollection)
    )
  })

  // A disabled query has no data. A failure before readiness goes to the
  // nearest <ErrorBoundary>; a first load still pending suspends.
  function getData() {
    const currentCollection = collection()
    if (!currentCollection) return undefined
    if (failedBeforeReady()) {
      throw toBoundaryError(untrack(snapshot).health?.error?.cause)
    }
    getDataResource()
    if (unsubscribed(currentCollection))
      untrack(() => syncDataFromCollection(currentCollection))
    return isSingleResultCollection(currentCollection) ? readData[0] : readData
  }

  Object.defineProperties(getData, {
    collection: {
      get() {
        return (
          getPublicCollection(released ? released.collection : collection()) ??
          undefined
        )
      },
    },
    state: {
      get() {
        const currentCollection = collection()
        if (!currentCollection) return undefined
        return unsubscribed(currentCollection) ? snapshot().state : state
      },
    },
  })
  for (const field of [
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
    Object.defineProperty(getData, field, { get: () => snapshot()[field] })
  }
  return getData
}
