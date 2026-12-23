import {
  DestroyRef,
  assertInInjectionContext,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core'
import {
  configPool,
  createLiveQueryObserver,
  getPublicCollection,
  isCollection,
  resolveLiveQueryValue,
} from '@tanstack/db'
import type {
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
  PooledLiveQueries,
  QueryBuilder,
  SingleResult,
} from '@tanstack/db'
import type { Signal } from '@angular/core'

const DEFAULT_GC_TIME_MS = 1

export * from '@tanstack/db'

/**
 * The result of calling `injectLiveQuery`.
 * Contains reactive signals for the query state and data.
 */
/** The status and flag signals every `injectLiveQuery` result has. */
export type InjectLiveQueryFlags = {
  /** A signal containing the current status of the collection */
  status: Signal<CollectionStatus | `disabled`>
  /** A signal that is false only while the query is disabled */
  isEnabled: Signal<boolean>
} & {
  [K in keyof LiveQueryStatusFlags]: Signal<LiveQueryStatusFlags[K]>
}

export interface InjectLiveQueryResult<
  TContext extends Context,
> extends InjectLiveQueryFlags {
  /** A signal containing the complete state map of results keyed by their ID */
  state: Signal<Map<string | number, GetResult<TContext>>>
  /** A signal containing the results as an array, or single result for findOne queries */
  data: Signal<InferResultType<TContext>>
  /** A signal containing the underlying collection instance (undefined for a disabled query) */
  collection: Signal<
    Collection<GetResult<TContext>, string | number, {}> | undefined
  >
}

/** A query that can be disabled has no `data` or `state` while disabled. */
export type InjectConditionalLiveQueryResult<TContext extends Context> = Omit<
  InjectLiveQueryResult<TContext>,
  `data` | `state` | `collection`
> & {
  state: Signal<Map<string | number, GetResult<TContext>> | undefined>
  data: Signal<InferResultType<TContext> | undefined>
  collection: Signal<
    Collection<GetResult<TContext>, string | number, {}> | undefined
  >
}

export interface InjectLiveQueryResultWithCollection<
  TResult extends object = any,
  TKey extends string | number = string | number,
  TUtils extends Record<string, any> = {},
> extends InjectLiveQueryFlags {
  state: Signal<Map<TKey, TResult>>
  data: Signal<Array<TResult>>
  collection: Signal<Collection<TResult, TKey, TUtils> | null>
}

export interface InjectLiveQueryResultWithSingleResultCollection<
  TResult extends object = any,
  TKey extends string | number = string | number,
  TUtils extends Record<string, any> = {},
> extends InjectLiveQueryFlags {
  state: Signal<Map<TKey, TResult>>
  data: Signal<TResult | undefined>
  collection: Signal<(Collection<TResult, TKey, TUtils> & SingleResult) | null>
}

export function injectLiveQuery<
  TContext extends Context,
  TParams extends any,
>(options: {
  params: () => TParams
  /** Pass `pooledLiveQueries` to share one partition among equal-shape queries. */
  pool?: PooledLiveQueries
  /** Retention after the last subscriber leaves; omitted or `undefined` uses 1 ms. */
  gcTime?: number
  query: (args: {
    params: TParams
    q: InitialQueryBuilder
  }) => QueryBuilder<TContext>
}): InjectLiveQueryResult<TContext>
export function injectLiveQuery<
  TContext extends Context,
  TParams extends any,
>(options: {
  params: () => TParams
  /** Pass `pooledLiveQueries` to share one partition among equal-shape queries. */
  pool?: PooledLiveQueries
  /** Retention after the last subscriber leaves; omitted or `undefined` uses 1 ms. */
  gcTime?: number
  query: (args: {
    params: TParams
    q: InitialQueryBuilder
  }) => QueryBuilder<TContext> | undefined | null
}): InjectConditionalLiveQueryResult<TContext>
export function injectLiveQuery<TContext extends Context>(
  queryFn: (q: InitialQueryBuilder) => QueryBuilder<TContext>,
): InjectLiveQueryResult<TContext>
export function injectLiveQuery<TContext extends Context>(
  queryFn: (
    q: InitialQueryBuilder,
  ) => QueryBuilder<TContext> | undefined | null,
): InjectConditionalLiveQueryResult<TContext>
export function injectLiveQuery<TContext extends Context>(
  config: LiveQueryHookConfig<TContext>,
): InjectLiveQueryResult<TContext>
// Pre-created collection without singleResult
export function injectLiveQuery<
  TResult extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
>(
  liveQueryCollection: Collection<TResult, TKey, TUtils> & NonSingleResult,
): InjectLiveQueryResultWithCollection<TResult, TKey, TUtils>
// Pre-created collection with singleResult
export function injectLiveQuery<
  TResult extends object,
  TKey extends string | number,
  TUtils extends Record<string, any>,
>(
  liveQueryCollection: Collection<TResult, TKey, TUtils> & SingleResult,
): InjectLiveQueryResultWithSingleResultCollection<TResult, TKey, TUtils>
export function injectLiveQuery(opts: any) {
  assertInInjectionContext(injectLiveQuery)

  let pendingWindow: (() => void) | undefined
  let previousCollection: ReturnType<typeof resolveLiveQueryValue> = null
  const resolveNext = (
    value: unknown,
    pool?: PooledLiveQueries,
    gcTime?: number,
  ) =>
    (previousCollection = resolveLiveQueryValue(value, {
      gcTime: gcTime ?? DEFAULT_GC_TIME_MS,
      pool,
      previousCollection,
      windowOwner: resolveNext,
      onWindowChange: (move) => {
        pendingWindow = move
      },
    }))
  const resolveInput = () => {
    // Check if it's an existing collection
    if (isCollection(opts)) {
      previousCollection = null
      return opts
    }

    if (typeof opts === `function`) {
      return resolveNext(opts)
    }

    // Handle LiveQueryCollectionConfig objects. Default startSync/gcTime to
    // match the query-fn and reactive-options paths, but let an explicit value
    // in the config win — otherwise a bare `{ query }` never syncs.
    if (opts && typeof opts === `object` && typeof opts.query === `function`) {
      if (typeof opts.params === `function`) {
        // The pool is checked first, so a disabled query rejects it too.
        const pool = configPool(opts)
        return resolveNext(
          (q: InitialQueryBuilder) => opts.query({ params: opts.params(), q }),
          pool,
          opts.gcTime,
        )
      }
      return resolveNext(opts)
    }

    throw new Error(`Invalid options provided to injectLiveQuery`)
  }
  // Once the injector is destroyed, every field shows the last snapshot a
  // read showed, with the input and Collection it belongs to; a later input
  // change builds no Collection, and a first read after it subscribes
  // nothing.
  // Set at destruction. Only the public `collection` reads the signal, which
  // schedules no effect's work; the rest reads the flag, since an input that
  // changed has already invalidated what it would recompute.
  let destroyedFlag = false
  const destroyed = signal(false)
  type Resolved = {
    collection: ReturnType<typeof resolveLiveQueryValue>
    move: (() => void) | undefined
  }
  let last: Resolved | undefined
  let shown:
    | { resolved: Resolved; snapshot: LiveQuerySnapshot<any, string | number> }
    | undefined
  const resolved = computed<Resolved>(() => {
    if (destroyedFlag && last) return last
    pendingWindow = undefined
    const collection = resolveInput()
    return (last = { collection, move: pendingWindow })
  })
  const collection = computed(() => resolved().collection)

  // Bumped by each publication of the attached observer.
  const publications = signal(0)
  const publish = () => publications.update((count) => count + 1)
  // One observer per resolved input, attached as soon as it is built, so
  // every read, before and after the first effect, shows the current input's
  // status and rows. Building the next one disposes the last, and the
  // injector's destruction disposes the current one. Reading the input also
  // lets a compile rejection propagate.
  let attached: LiveQueryObserver<any, string | number> | undefined
  const observer = computed(() => {
    attached?.dispose()
    const current = (attached = createLiveQueryObserver<any, string | number>(
      collection(),
      { mode: `wholesale` },
    ))
    // A destroyed binding's observer stays detached: it reads its Collection
    // without subscribing.
    if (!destroyedFlag) untracked(() => current.subscribe(publish))
    return current
  })
  inject(DestroyRef).onDestroy(() => {
    destroyedFlag = true
    destroyed.set(true)
    attached?.dispose()
  })
  const snapshot = computed(() => {
    publications()
    if (destroyedFlag && shown) return shown.snapshot
    const current = observer().getSnapshot()
    shown = { resolved: untracked(resolved), snapshot: current }
    return current
  })
  const field = (key: keyof LiveQuerySnapshot<any, string | number>) =>
    computed(() => snapshot()[key])

  // Attaches the observer at mount even when nothing reads a field, then
  // applies a pending window move to the attached Collection.
  effect(() => {
    const { move } = resolved()
    observer()
    untracked(() => move?.())
  })

  return {
    state: field(`state`),
    data: field(`data`),
    // Loosely typed so the impl return stays compatible with every overload
    // (the shared `isCollection` guard narrows the computed to `Collection | null`).
    collection: computed(
      () =>
        getPublicCollection(
          destroyed() && shown ? shown.resolved.collection : collection(),
        ) ?? undefined,
    ) as Signal<any>,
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
