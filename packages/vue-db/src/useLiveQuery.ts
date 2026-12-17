import {
  computed,
  customRef,
  getCurrentScope,
  onScopeDispose,
  reactive,
  shallowRef,
  toValue,
  triggerRef,
  watchEffect,
} from 'vue'
import {
  createLiveQueryObserver,
  getPublicCollection,
  isCollection,
  resolveLiveQueryValue,
} from '@tanstack/db'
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
import type { ComputedRef, MaybeRefOrGetter } from 'vue'

const DEFAULT_GC_TIME_MS = 1

/** Copy a snapshot's ordered rows; a single-result query's `data` is one row. */
function snapshotRows(data: unknown): Array<any> {
  if (Array.isArray(data)) return [...data]
  return data === undefined ? [] : [data]
}

/** The status and flag refs every `useLiveQuery` result has. */
export type UseLiveQueryFlags = {
  status: ComputedRef<CollectionStatus>
} & {
  [K in keyof LiveQueryStatusFlags]: ComputedRef<LiveQueryStatusFlags[K]>
}

/**
 * Return type for useLiveQuery hook
 * @property state - Reactive Map of query results (key → item)
 * @property data - Reactive array of query results in order, or single result for findOne queries
 * @property collection - The underlying query collection instance
 * @property status - Current query status
 * @property isEnabled - False only for a disabled query
 * @property isLoading - True while initial query data is loading
 * @property isReady - True when query has received first data and is ready
 * @property isIdle - True when query hasn't started yet
 * @property isLoadingError - True when the first load failed
 * @property isCleanedUp - True when query has been cleaned up
 */
export interface UseLiveQueryReturn<
  TContext extends Context,
> extends UseLiveQueryFlags {
  state: ComputedRef<Map<string | number, GetResult<TContext>>>
  data: ComputedRef<InferResultType<TContext>>
  collection: ComputedRef<Collection<GetResult<TContext>, string | number, {}>>
  isEnabled: ComputedRef<true>
}

/** A query that can be disabled: then it has no `data`, `state` or `collection`. */
export type ConditionalUseLiveQueryReturn<TContext extends Context> = Omit<
  UseLiveQueryReturn<TContext>,
  `state` | `data` | `collection` | `status` | `isEnabled`
> & {
  state: ComputedRef<Map<string | number, GetResult<TContext>> | undefined>
  data: ComputedRef<InferResultType<TContext> | undefined>
  collection: ComputedRef<
    Collection<GetResult<TContext>, string | number, {}> | undefined
  >
  status: ComputedRef<CollectionStatus | `disabled`>
  isEnabled: ComputedRef<boolean>
}

export interface UseLiveQueryReturnWithCollection<
  T extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
> extends UseLiveQueryFlags {
  state: ComputedRef<Map<TKey, T>>
  data: ComputedRef<Array<T>>
  collection: ComputedRef<Collection<T, TKey, TUtils>>
  isEnabled: ComputedRef<true>
}

export interface UseLiveQueryReturnWithSingleResultCollection<
  T extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
> extends UseLiveQueryFlags {
  state: ComputedRef<Map<TKey, T>>
  data: ComputedRef<T | undefined>
  collection: ComputedRef<Collection<T, TKey, TUtils> & SingleResult>
  isEnabled: ComputedRef<true>
}

/**
 * Create a live query using a query function
 * @param queryFn - Query function that defines what data to fetch
 * @param deps - Array of reactive dependencies that trigger query re-execution when changed
 * @returns Reactive object with query data, state, and status information
 * @example
 * // Basic query with object syntax
 * const { data, isLoading } = useLiveQuery((q) =>
 *   q.from({ todos: todosCollection })
 *    .where(({ todos }) => eq(todos.completed, false))
 *    .select(({ todos }) => ({ id: todos.id, text: todos.text }))
 * )
 *
 * @example
 * // With reactive dependencies
 * const minPriority = ref(5)
 * const { data, state } = useLiveQuery(
 *   (q) => q.from({ todos: todosCollection })
 *          .where(({ todos }) => gt(todos.priority, minPriority.value)),
 *   [minPriority] // Re-run when minPriority changes
 * )
 *
 * @example
 * // Join pattern
 * const { data } = useLiveQuery((q) =>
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
 * const { data, isLoading, isLoadingError, status } = useLiveQuery((q) =>
 *   q.from({ todos: todoCollection })
 * )
 *
 * // In template:
 * // <div v-if="isLoading">Loading...</div>
 * // <div v-else-if="isLoadingError">Error: {{ status }}</div>
 * // <ul v-else>
 * //   <li v-for="todo in data" :key="todo.id">{{ todo.text }}</li>
 * // </ul>
 */
// Overload 1: Accept query function that always returns QueryBuilder
export function useLiveQuery<TContext extends Context>(
  queryFn: (q: InitialQueryBuilder) => QueryBuilder<TContext>,
  deps?: Array<MaybeRefOrGetter<unknown>>,
): UseLiveQueryReturn<TContext>

// Overload 1b: Accept query function that can return undefined/null
export function useLiveQuery<TContext extends Context>(
  queryFn: (
    q: InitialQueryBuilder,
  ) => QueryBuilder<TContext> | undefined | null,
  deps?: Array<MaybeRefOrGetter<unknown>>,
): ConditionalUseLiveQueryReturn<TContext>

/**
 * Create a live query using configuration object
 * @param config - Configuration object with query and options
 * @param deps - Array of reactive dependencies that trigger query re-execution when changed
 * @returns Reactive object with query data, state, and status information
 * @example
 * // Basic config object usage
 * const { data, status } = useLiveQuery({
 *   query: (q) => q.from({ todos: todosCollection }),
 *   gcTime: 60000
 * })
 *
 * @example
 * // With reactive dependencies
 * const filter = ref('active')
 * const { data, isReady } = useLiveQuery({
 *   query: (q) => q.from({ todos: todosCollection })
 *                  .where(({ todos }) => eq(todos.status, filter.value))
 * }, [filter])
 *
 * @example
 * // Handle all states uniformly
 * const { data, isLoading, isReady, isLoadingError } = useLiveQuery({
 *   query: (q) => q.from({ items: itemCollection })
 * })
 *
 * // In template:
 * // <div v-if="isLoading">Loading...</div>
 * // <div v-else-if="isLoadingError">Something went wrong</div>
 * // <div v-else-if="!isReady">Preparing...</div>
 * // <div v-else>{{ data.length }} items loaded</div>
 */
// Overload 2: Accept config object
export function useLiveQuery<TContext extends Context>(
  config: LiveQueryHookConfig<TContext>,
  deps?: Array<MaybeRefOrGetter<unknown>>,
): UseLiveQueryReturn<TContext>

/**
 * Subscribe to an existing query collection (can be reactive)
 * @param liveQueryCollection - Pre-created query collection to subscribe to (can be a ref)
 * @returns Reactive object with query data, state, and status information
 * @example
 * // Using pre-created query collection
 * const myLiveQuery = createLiveQueryCollection((q) =>
 *   q.from({ todos: todosCollection }).where(({ todos }) => eq(todos.active, true))
 * )
 * const { data, collection } = useLiveQuery(myLiveQuery)
 *
 * @example
 * // Reactive query collection reference
 * const selectedQuery = ref(todosQuery)
 * const { data, collection } = useLiveQuery(selectedQuery)
 *
 * // Switch queries reactively
 * selectedQuery.value = archiveQuery
 *
 * @example
 * // Access query collection methods directly
 * const { data, collection, isReady } = useLiveQuery(existingQuery)
 *
 * // Use underlying collection for mutations
 * const handleToggle = (id) => {
 *   collection.value.update(id, draft => { draft.completed = !draft.completed })
 * }
 *
 * @example
 * // Handle states consistently
 * const { data, isLoading, isLoadingError } = useLiveQuery(sharedQuery)
 *
 * // In template:
 * // <div v-if="isLoading">Loading...</div>
 * // <div v-else-if="isLoadingError">Error loading data</div>
 * // <div v-else>
 * //   <Item v-for="item in data" :key="item.id" v-bind="item" />
 * // </div>
 */
// Overload 3: Accept pre-created live query collection (can be reactive) - non-single result
export function useLiveQuery<
  TResult extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
>(
  liveQueryCollection: MaybeRefOrGetter<
    Collection<TResult, TKey, TUtils> & NonSingleResult
  >,
): UseLiveQueryReturnWithCollection<TResult, TKey, TUtils>

// Overload 4: Accept pre-created live query collection with singleResult: true
export function useLiveQuery<
  TResult extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
>(
  liveQueryCollection: MaybeRefOrGetter<
    Collection<TResult, TKey, TUtils> & SingleResult
  >,
): UseLiveQueryReturnWithSingleResultCollection<TResult, TKey, TUtils>

// Implementation
export function useLiveQuery(
  configOrQueryOrCollection: any,
  deps: Array<MaybeRefOrGetter<unknown>> = [],
): ConditionalUseLiveQueryReturn<any> {
  let previousCollection: ReturnType<typeof resolveLiveQueryValue> = null
  const resolveNext = (value: unknown) =>
    (previousCollection = resolveLiveQueryValue(value, {
      gcTime: DEFAULT_GC_TIME_MS,
      previousCollection,
      windowOwner: resolveNext,
    }))
  const resolveInput = () => {
    // Unwrap refs before preparing the query.
    // NOTE: Don't call toValue on functions - toValue treats functions as getters and calls them!
    let unwrappedParam = configOrQueryOrCollection
    if (typeof configOrQueryOrCollection !== `function`) {
      try {
        unwrappedParam = toValue(configOrQueryOrCollection)
      } catch {
        // Use the original input if unwrapping fails.
      }
    }

    // Check if it's already a collection
    const inputIsCollection = isCollection(unwrappedParam)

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
      // Start an idle Collection while resolving, so a sync that throws on
      // start throws from the setup read below in every build.
      if (unwrappedParam.status === `idle`) unwrappedParam.startSyncImmediate()
      previousCollection = null
      return unwrappedParam
    }

    // Reference deps to make computed reactive to them
    deps.forEach((dep) => toValue(dep))

    // The shared resolver prepares query callbacks and disabled inputs.
    return resolveNext(unwrappedParam)
  }
  // Set when the binding's scope ends: an unmounted binding keeps the result
  // it showed last, Collection and all, and builds nothing for a later input.
  let unmounted = false
  if (getCurrentScope())
    onScopeDispose(() => {
      unmounted = true
    })
  // The input's live-query Collection and one observer over it, or the value
  // resolving the input threw, whatever it is. Building the observer
  // subscribes to nothing: the effect below attaches it. A Vue computed that
  // throws serves its previous value on the next read, so this one never
  // throws; each reader rethrows the error or shows no rows.
  type Binding =
    | {
        ok: true
        collection: ReturnType<typeof resolveInput>
        observer: LiveQueryObserver<any, any>
      }
    | { ok: false; error: unknown }
  const binding = computed((): Binding => {
    try {
      const collection = resolveInput()
      return {
        ok: true,
        collection,
        observer: createLiveQueryObserver(collection),
      }
    } catch (error) {
      return { ok: false, error }
    }
  })

  // The observer the effect below attached, at setup and then at each Vue
  // pre-flush after the input changes. Its rows are in the reactive keyed
  // map, updated granularly, and the ordered array.
  const attached = shallowRef<LiveQueryObserver<any, any>>()
  const state = reactive(new Map<string | number, any>())
  // Readers follow `publications`, which each publication triggers once, so
  // one source write reaches a synchronous watcher once.
  let internalData: Array<any> = []
  // Triggered by each publication of the attached observer.
  const publications = shallowRef()

  // Every read projects the current observer's snapshot, so status, every
  // flag, health and `isEnabled` show the current input as soon as it
  // changes: before the effect attaches the observer, a detached read catches
  // up from the Collection itself. `shown` is the last snapshot a read or a
  // publication gave and the binding it came from: a rejected input, which
  // has no observer, keeps showing it, and an unmounted binding shows it in
  // every field, its Collection too.
  let shown!: {
    binding: Extract<Binding, { ok: true }>
    snapshot: LiveQuerySnapshot<any, any>
  }
  const showing = () => (unmounted ? shown.binding : binding.value)
  const snapshot = (): LiveQuerySnapshot<any, any> => {
    void publications.value
    const now = showing()
    if (!unmounted && now.ok)
      shown = { binding: now, snapshot: now.observer.getSnapshot() }
    return shown.snapshot
  }
  // Each read evaluates its value: a computed would serve a read before the
  // effect attaches the observer from its cache after the Collection under it
  // changed. The refs it reads keep every read reactive.
  const read = <T>(evaluate: () => T) =>
    customRef(() => ({
      get: evaluate,
      set: () => {},
    })) as unknown as ComputedRef<T>
  const field = <K extends keyof LiveQuerySnapshot<any, any>>(key: K) =>
    read(() => snapshot()[key])
  // Rows come from the attached observer's map and array. Until the effect
  // attaches the current observer they come from its snapshot; a rejected
  // input has no observer and shows none.
  const rows = <T>(
    fromSnapshot: (current: LiveQuerySnapshot<any, any>) => T,
    attachedRows: (current: LiveQuerySnapshot<any, any>) => T,
  ) =>
    read(() => {
      const now = showing()
      if (!now.ok) return undefined
      if (now.observer === attached.value) return attachedRows(snapshot())
      return fromSnapshot(snapshot())
    })

  // Resolve at setup, so an input that cannot resolve throws from
  // useLiveQuery in every build: Vue rethrows an effect's error only in
  // development.
  const initial = binding.value
  if (!initial.ok) throw initial.error
  snapshot()

  // Attach the current observer. The shared observer owns subscription, the
  // ready-race, and status; Vue materializes into its own reactive map
  // (granular) + ordered array.
  watchEffect((onInvalidate) => {
    // watchEffect runs the previous observer's cleanup before this callback.
    // A rejected input attaches no observer, so the readers show no rows; the
    // map and array keep their last rows until an input compiles, as a value
    // a caller kept does in every adapter.
    const bound = binding.value
    attached.value = bound.ok ? bound.observer : undefined
    if (!bound.ok) throw bound.error
    state.clear()
    internalData = []
    const current = bound.observer
    // Write the views and trigger readers without reading a ref: the effect
    // must track only the binding.
    const publish = () => {
      shown = { binding: bound, snapshot: current.getSnapshot() }
      internalData = snapshotRows(shown.snapshot.data)
      triggerRef(publications)
    }

    // Initial rows arrive as the observer's first delta (includeInitialState);
    // apply them and every subsequent delta granularly to the reactive map.
    current.subscribe((changes: Array<ChangeMessage<any>> | undefined) => {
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
        state.clear()
        for (const [key, value] of current.getSnapshot().state ?? []) {
          state.set(key, value)
        }
      }
      publish()
    })
    publish()

    // Cleanup when effect is invalidated
    onInvalidate(() => {
      current.dispose()
    })
  })

  return {
    // A disabled query has no rows: its `data` and `state` are undefined.
    state: rows(
      (current) => current.state as Map<string | number, any> | undefined,
      (current) => (current.isEnabled ? state : undefined),
    ),
    // An array query's snapshot data is an array. A findOne query's is its
    // row, and a disabled query's is undefined, which the emptied ordered
    // array gives as its first element.
    data: rows(
      (current) => current.data,
      (current) =>
        Array.isArray(current.data) ? internalData : internalData[0],
    ),
    // A rejected input keeps the Collection the binding showed last.
    collection: read(() => {
      const now = showing()
      return (
        getPublicCollection(
          now.ok ? now.collection : shown.binding.collection,
        ) ?? undefined
      )
    }),
    status: field(`status`),
    isEnabled: field(`isEnabled`),
    isLoading: field(`isLoading`),
    isReady: field(`isReady`),
    isIdle: field(`isIdle`),
    isLoadingError: field(`isLoadingError`),
    isCrashed: field(`isCrashed`),
    isCleanedUp: field(`isCleanedUp`),
    isSyncError: field(`isSyncError`),
    health: field(`health`),
  }
}
