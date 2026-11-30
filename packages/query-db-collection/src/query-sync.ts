import * as extensionModule from './query-extensions'
import type { LoadSubsetOptions, SyncConfigRes } from '@tanstack/db'
import type {
  QueryKey,
  QueryObserverResult,
  QueryObserver as QueryObserverType,
} from '@tanstack/query-core'
import type { InvalidQueryResultError as InvalidQueryResult } from './errors'
import type {
  AnyQuery,
  ExceptionalResultSettlement,
  QuerySubsetRequest,
  QuerySyncBindings,
  QuerySyncStart,
} from './query'

type QueryExtensionsModule = typeof extensionModule

// The build specializes the eager entry from this same runtime.
const advancedRuntime = true as boolean

export function startQuerySync(
  [
    params,
    syncSession,
    capability,
    retention,
    onDemand,
    prepared,
    cacheWatch,
  ]: QuerySyncStart,
  bindings: QuerySyncBindings,
): SyncConfigRes {
  const isOnDemand = advancedRuntime && onDemand
  const isEager = !isOnDemand
  const [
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
    hashKey,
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
    compileSingleRowExpression,
    getLoadSubsetDemandKey,
    makeComparator,
    toBooleanPredicate,
    QUERY_COLLECTION_GC_PREFIX,
    queryKey,
    LoadSubsetOperationAbortedError,
    cancelPreWriteFetch,
    enabled,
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
  ] = bindings
  const {
    begin,
    write,
    commit,
    markReady,
    fail,
    reportError,
    reportHealthy,
    invalidateLoadedSubsets,
    collection,
    metadata,
  } = params

  // Readiness of this sync run. A reload calls `sync` again while the
  // Collection still shows the previous run's status, so status cannot say
  // whether this run has reached its first ready.
  let runReady = false
  let runFailed = false
  const readyRun = () => {
    if (runReady || runFailed) return
    runReady = true
    markReady()
  }
  // A failure before this run's first ready fails its load; after it, a
  // failureReason, since TanStack Query fetches again. Core ignores a later
  // fail() in the same run; `runFailed` keeps a failed run from becoming
  // ready.
  const failBeforeReady = (error: unknown): boolean => {
    if (runReady) return false
    runFailed = true
    fail(error)
    return true
  }

  // Each running `refetch: true` acquisition on a Query hash.
  const acquisitionRefetches = new Map<string, number>()
  let ext:
    ReturnType<QueryExtensionsModule[`createQueryExtensions`]> | undefined
  const persistence = advancedRuntime ? capability : null
  if (advancedRuntime && isOnDemand) {
    patchScopedCaches[0] = (changedKeys, patchRows) => {
      const affectedOwners = new Set(
        changedKeys.flatMap((key) => [...(rowToQueries.get(key) ?? [])]),
      )
      const activeQueries = new Set<AnyQuery>()

      for (const [hashedQueryKey, observer] of observers) {
        const query = getQuery(observer)
        if (activeQueries.has(query)) continue
        // Resolved disjoint scopes cannot contain this accepted key. A query
        // still fetching or awaiting its first result may hold provisional
        // cached rows, so inspect those entries before their owner is known.
        if (
          !affectedOwners.has(hashedQueryKey) &&
          hasAppliedOwnership(hashedQueryKey) &&
          query.state.fetchStatus !== `fetching` &&
          !pendingResultApplications.has(hashedQueryKey)
        )
          continue
        activeQueries.add(query)
        const data = query.state.data
        const rows = select && data !== undefined ? select(data) : data
        if (!Array.isArray(rows)) continue
        const { patched, touched } = patchRows(rows)
        if (!touched) continue
        updateCacheDataForKey(query.queryKey, patched, rows)
      }

      return activeQueries
    }
  }

  // Track whether sync has been started
  let syncStarted = false
  let startupRetentionSettled = false
  const pendingStartupLoads = new Map<LoadSubsetOptions, Set<object>>()
  const retainedQueriesPendingRevalidation = new Set<string>()
  const observedErrorUpdates = new WeakMap<AnyQuery, number>()
  // Per Query: a result application that started before that Query's
  // latest failure does not establish its recovery.
  const errorRevisions = new Map<string, number>()
  const errorRevisionOf = (hashedQueryKey: string) =>
    errorRevisions.get(hashedQueryKey) ?? 0
  const bumpErrorRevision = (hashedQueryKey: string) => {
    errorRevisions.set(hashedQueryKey, errorRevisionOf(hashedQueryKey) + 1)
  }
  const failedResultApplications = new Map<string, unknown>()
  // A failed fetch or result application after Collection readiness is a
  // failureReason, since TanStack Query fetches again. Each observed Query
  // still failing keeps one failure listed: its latest error, so a Query
  // that fails on every refetch does not grow the list. A Query that
  // recovers removes its own failure, so the other Queries' failures keep
  // their places; once no Query fails, the failureReason clears. Core lists
  // one failure per error value, so a value stays listed while any failing
  // Query still holds it.
  const failingQueries = new Map<string, unknown>()
  const reportUnheld = (error: unknown) => {
    for (const held of failingQueries.values()) if (held === error) return
    reportHealthy(error)
  }
  const reportFailing = (hashedQueryKey: string, error: unknown) => {
    const previous = failingQueries.get(hashedQueryKey)
    failingQueries.set(hashedQueryKey, error)
    if (!runReady) return
    // Announce the new failure before removing the replaced one, so the
    // failureReason never clears in between.
    reportError(error)
    if (previous !== undefined) reportUnheld(previous)
  }
  const reportRecovered = (hashedQueryKey: string) => {
    const error = failingQueries.get(hashedQueryKey)
    if (!failingQueries.delete(hashedQueryKey) || !runReady) return
    if (failingQueries.size === 0) reportHealthy()
    else reportUnheld(error)
  }
  const retireObserver = (
    hashedQueryKey: string,
    getRetiredQuery: () => ReturnType<typeof getQuery> | undefined,
  ) => {
    observers.delete(hashedQueryKey)
    reportRecovered(hashedQueryKey)
    // Persisted retention reads the observer after the recovery notification.
    if (getRetiredQuery()?.state.fetchStatus !== `fetching`)
      fetchStartGenerations.delete(hashedQueryKey)
    hashToQueryKey.delete(hashedQueryKey)
    errorRevisions.delete(hashedQueryKey)
  }
  const exceptionalResultSettlements = new WeakMap<
    QueryObserverResult<unknown, unknown>,
    ExceptionalResultSettlement
  >()
  const pendingExceptionalResultSettlements = new Set<
    ExceptionalResultSettlement & { type: `pending` }
  >()
  const deferredRefreshes = new Map<
    Promise<void>,
    Map<string, Promise<QueryObserverResult<unknown, unknown>>>
  >()
  const readExceptionalResultSettlement = (
    result: QueryObserverResult<unknown, unknown>,
  ) => exceptionalResultSettlements.get(result)
  const writeExceptionalResultSettlement = (
    result: QueryObserverResult<unknown, unknown>,
    settlement: ExceptionalResultSettlement,
  ) => {
    exceptionalResultSettlements.set(result, settlement)
  }
  getExceptionalResultSettlement[0] = readExceptionalResultSettlement
  type ResultApplicationController = AbortController & {
    rollback?: () => void
    settleRefetchAtFetchBoundary?: () => void
  }
  const resultApplicationControllers = new Map<
    string,
    ResultApplicationController
  >()

  const invalidatePendingResultApplication = (hashedQueryKey: string) => {
    const controller = resultApplicationControllers.get(hashedQueryKey)
    controller?.rollback?.()
    pendingResultApplications.delete(hashedQueryKey)
    failedResultApplications.delete(hashedQueryKey)
    resultApplicationControllers.delete(hashedQueryKey)
    controller?.abort()
  }

  const waitForCurrentResultApplication = async (
    hashedQueryKey: string,
  ): Promise<void> => {
    for (;;) {
      const application = pendingResultApplications.get(hashedQueryKey)
      if (!application) return
      try {
        await application
      } catch (error) {
        if (
          pendingResultApplications.get(hashedQueryKey) === application ||
          (failedResultApplications.has(hashedQueryKey) &&
            failedResultApplications.get(hashedQueryKey) === error)
        ) {
          throw error
        }
      }
    }
  }

  const ownPendingWait = (
    hash: string,
    reject: (error: unknown) => void,
    cancellation: () => Error,
    release: () => void,
  ) => {
    const pending = pendingReadyUnsubscribes.get(hash) ?? new Set()
    let active = true
    const finish = (settle: () => void) => {
      if (!active) return
      active = false
      release()
      pending.delete(cancel)
      if (pending.size === 0) pendingReadyUnsubscribes.delete(hash)
      settle()
    }
    const cancel = () => finish(() => reject(cancellation()))
    pending.add(cancel)
    pendingReadyUnsubscribes.set(hash, pending)
    return [finish, () => active] as const
  }

  const waitForAuthoritativeObserverResult = (
    observer: QueryObserverType<Array<any>, any, Array<any>, Array<any>, any>,
    hashedQueryKey: string,
    createCancellationError: () => Error,
    acceptsResult: (result: QueryObserverResult<any, any>) => boolean = () =>
      true,
  ): Promise<QueryObserverResult<Array<any>, any>> =>
    new Promise((resolve, reject) => {
      let unsubscribe = () => {}
      const [finish] = ownPendingWait(
        hashedQueryKey,
        reject,
        createCancellationError,
        () => unsubscribe(),
      )

      unsubscribe = observer.subscribe((result) => {
        queueMicrotask(() => {
          if (
            (result.isSuccess && !collection.deferDataRefresh) ||
            (result.isError && !result.isFetching)
          ) {
            if (acceptsResult(result)) finish(() => resolve(result))
          }
        })
      })
    })

  const getDeferredRefresh = (
    hashedQueryKey: string,
    barrier: Promise<void>,
  ): Promise<QueryObserverResult<unknown, unknown>> => {
    const barrierRefreshes = deferredRefreshes.get(barrier) ?? new Map()
    const existing = barrierRefreshes.get(hashedQueryKey)
    if (existing) return existing

    const refresh = barrier.then(async () => {
      const observer = observers.get(hashedQueryKey)
      if (!observer) throw new CancelledError()

      let replacement = await observer.refetch()
      for (;;) {
        if (!replacement.isSuccess) return replacement
        // Let the result handler classify the replacement before reading
        // its Collection application settlement.
        await new Promise<void>((resolve) => queueMicrotask(resolve))
        if (collection.deferDataRefresh) {
          replacement = await waitForAuthoritativeObserverResult(
            observer,
            hashedQueryKey,
            () => new CancelledError(),
          )
          continue
        }
        const replacementSettlement =
          readExceptionalResultSettlement(replacement)
        if (replacementSettlement?.type === `rejected`) {
          throw replacementSettlement.error
        }
        if (replacementSettlement?.type === `pending`) {
          return replacementSettlement.promise
        }
        const application = getResultApplicationSettlement(hashedQueryKey)
        if (application !== true) await application
        return replacement
      }
    })

    barrierRefreshes.set(hashedQueryKey, refresh)
    deferredRefreshes.set(barrier, barrierRefreshes)
    const removeRefresh = () => {
      if (barrierRefreshes.get(hashedQueryKey) !== refresh) return
      barrierRefreshes.delete(hashedQueryKey)
      if (barrierRefreshes.size === 0) deferredRefreshes.delete(barrier)
    }
    void refresh.then(removeRefresh, removeRefresh)
    return refresh
  }

  const scheduleDeferredResultSettlement = (
    hashedQueryKey: string,
    result: QueryObserverResult<unknown, unknown>,
    refresh: Promise<QueryObserverResult<unknown, unknown>>,
  ): ExceptionalResultSettlement & { type: `pending` } => {
    const existing = readExceptionalResultSettlement(result)
    if (existing?.type === `pending`) return existing

    let rejectSettlement!: (error: unknown) => void
    const promise = new Promise<QueryObserverResult<unknown, unknown>>(
      (resolve, reject) => {
        rejectSettlement = reject
        void refresh.then(resolve, reject)
      },
    )
    // Automatic refreshes may have no public waiter. Their Query and
    // application paths retain diagnostics; this prevents an unhandled
    // rejection while preserving the rejection for a public refetch waiter.
    void promise.catch(() => {})
    const settlement = {
      type: `pending` as const,
      promise,
      reject: rejectSettlement,
    }
    writeExceptionalResultSettlement(result, settlement)
    pendingExceptionalResultSettlements.add(settlement)

    void promise.then(
      () => {
        pendingExceptionalResultSettlements.delete(settlement)
      },
      () => {
        pendingExceptionalResultSettlements.delete(settlement)
      },
    )

    return settlement
  }

  const getResultApplicationSettlement = (
    hashedQueryKey: string,
  ): true | Promise<void> => {
    const pending = pendingResultApplications.get(hashedQueryKey)
    if (pending) {
      return waitForCurrentResultApplication(hashedQueryKey)
    }

    if (failedResultApplications.has(hashedQueryKey)) {
      return Promise.reject(failedResultApplications.get(hashedQueryKey))
    }

    return true
  }

  const getRowMetadata = (rowKey: string | number) =>
    metadata?.row.get(rowKey) as Record<string, unknown> | undefined

  const getOwnersFromMetadata = (
    rowMetadata: unknown,
    rowKey?: string | number,
  ) => {
    if (!rowMetadata || typeof rowMetadata !== `object`)
      return new Set<string>()
    const queryMetadata = (rowMetadata as Record<string, unknown>)
      .queryCollection
    if (!queryMetadata || typeof queryMetadata !== `object`)
      return new Set<string>()
    const owners = (queryMetadata as Record<string, unknown>).owners
    if (!owners || typeof owners !== `object`) return new Set<string>()
    const result = new Set(Object.keys(owners as Record<string, true>))
    if (rowKey === undefined) return result
    result.forEach((owner) => {
      const rows = queryToRows.get(owner)
      if (rows && !rows.has(rowKey)) result.delete(owner)
    })
    return result
  }

  const getPersistedOwners = (rowKey: string | number) =>
    getOwnersFromMetadata(getRowMetadata(rowKey), rowKey)

  const setPersistedOwners = (rowKey: string | number, owners: Set<string>) => {
    if (!metadata) return
    const currentMetadata = { ...(getRowMetadata(rowKey) ?? {}) }
    if (owners.size === 0) {
      delete currentMetadata.queryCollection
      if (Object.keys(currentMetadata).length === 0) {
        metadata.row.delete(rowKey)
      } else {
        metadata.row.set(rowKey, currentMetadata)
      }
      return
    }
    metadata.row.set(rowKey, {
      ...currentMetadata,
      queryCollection: {
        owners: Object.fromEntries(
          Array.from(owners.values()).map((owner) => [owner, true]),
        ),
      },
    })
  }

  const parsePersistedQueryRetentionEntry = (
    value: unknown,
    expectedHash: string,
  ):
    | { queryHash: string; mode: `until-revalidated` }
    | { queryHash: string; mode: `ttl`; expiresAt: number }
    | undefined => {
    if (!value || typeof value !== `object`) return undefined
    const record = value as Record<string, unknown>
    if (record.queryHash !== expectedHash) return undefined
    if (record.mode === `until-revalidated`) {
      return { queryHash: expectedHash, mode: `until-revalidated` }
    }
    if (
      record.mode === `ttl` &&
      typeof record.expiresAt === `number` &&
      Number.isFinite(record.expiresAt)
    ) {
      return {
        queryHash: expectedHash,
        mode: `ttl`,
        expiresAt: record.expiresAt,
      }
    }
    return undefined
  }

  const getHydratedOwnedRowsForQueryBaseline = (hashedQueryKey: string) => {
    const knownRows = queryToRows.get(hashedQueryKey)
    if (knownRows) return new Set(knownRows)
    const ownedRows = new Set<string | number>()
    const hydratedOwners = Array.from(
      collection._state.acceptedSyncedEntries(),
      ([rowKey]) => [rowKey, getPersistedOwners(rowKey)] as const,
    )
    for (const [rowKey, owners] of hydratedOwners) {
      if (owners.size === 0) {
        if (
          isEager &&
          persistence !== null &&
          !unownedDirectWritePositions.has(rowKey)
        )
          ownedRows.add(rowKey)
        continue
      }
      addRowOwners(rowKey, owners)
      if (owners.has(hashedQueryKey)) ownedRows.add(rowKey)
    }
    return ownedRows
  }

  // The sync session's read already falls back to applied metadata, and a
  // staged clear reads as undefined, so it must not fall back again.
  const addRowOwners = (
    rowKey: string | number,
    owners: ReadonlySet<string>,
  ) => {
    rowToQueries.delete(rowKey)
    for (const owner of owners) addRowOwner(rowKey, owner)
  }

  const ensureExtensions = (mod: QueryExtensionsModule) => {
    if (ext) return ext
    ext = mod.createQueryExtensions({
      isOnDemand: isOnDemand,
      metadata,
      persistence,
      collection,
      getKey: getKey,
      observers: observers,
      unsubscribes: unsubscribes,
      queryRefCounts: queryRefCounts,
      getPersistedGcTime: (key) =>
        persistedGcTime ?? findCachedQuery(key)?.gcTime,
      fullSourceHash:
        isOnDemand && typeof queryKey !== `function`
          ? hashKey(baseKey)
          : undefined,
      baseKey: baseKey,
      newObserver: (key, hash, opts) => createQueryObserver(key, hash, opts),
      recordRetention: (hash, entry) => recordRetention(hash, entry),
      validateQueryKeyPrefix: validateQueryKeyPrefix,
      refetchAcquisition: (observer, hash, force) =>
        force
          ? refetchAndWaitForApplication(observer, hash)
          : refetchOrWaitForEnabledQuery(observer, hash),
      waitForApplication: (observer, hash) =>
        waitForQueryReadyAndApplied(observer, hash),
      getResultApplicationSettlement,
      needsFreshResult: (query) => {
        const patch = queryCollectionDirectCachePatches.get(query)
        return (
          unpatchedCacheVersions.has(query) ||
          (patch !== undefined &&
            (patch.owner !== cacheOwnerToken ||
              patch.session !== syncSession)) ||
          (directWriteGeneration[0] > 0 &&
            query.state.dataUpdateCount >
              (queryCollectionSuccessfulFetchVersions.get(query) ?? 0)) ||
          !hasCurrentCacheGenerationFetch(query)
        )
      },
      hasAppliedFullSource: (hash, query, result) =>
        hasCurrentCacheGenerationFetch(query) &&
        !pendingResultApplications.has(hash) &&
        !failedResultApplications.has(hash) &&
        getRecordedResultApplicationSettlement(hash, result) !== undefined,
      devBuild: devBuild,
      queryToRows: queryToRows,
      rowToQueries: rowToQueries,
      retainedQueriesPendingRevalidation,
      directWriteKeyGenerations: directWriteKeyGenerations,
      unownedDirectWritePositions: unownedDirectWritePositions,
      acceptedRowPositions: acceptedRowPositions,
      acquisitionRefetches,
      getQuery: getQuery,
      retireObserver,
      addRowOwners: addRowOwners,
      removeRowOwner: removeRowOwner,
      getOwnersFromMetadata,
      getPersistedOwners,
      setPersistedOwners,
      parseRetention: parsePersistedQueryRetentionEntry,
      getHydratedBaseline: getHydratedOwnedRowsForQueryBaseline,
      begin,
      write,
      commit,
      invalidateLoadedSubsets,
      isSessionActive: () => activeSyncSession[0] === syncSession,
      getRecoveryState: () => [
        scopedRecoveryEpoch[0],
        scopedRecoveryPending[0],
      ],
      beginRecovery: () => {
        scopedRecoveryPending[0] = true
        return ++scopedRecoveryEpoch[0]
      },
      finishRecovery: () => {
        latestAcceptedRowPosition[0] = 0
        requiredCacheGenerationFetchStart[0] =
          nextQueryCollectionAuthorityPosition[0]
        scopedRecoveryPending[0] = false
      },
      db: {
        compileSingleRowExpression,
        getLoadSubsetDemandKey: getLoadSubsetDemandKey,
        makeComparator: makeComparator,
        toBooleanPredicate: toBooleanPredicate,
      },
      hooks: {
        genKey: (opts) => generateQueryKeyFromOptions(opts),
        unsubPending: (h) => unsubscribePendingReadyListeners(h),
        invalidateApp: invalidatePendingResultApplication,
        cleanupOne: (h) => cleanupQueryInternal(h),
        unsubAll: () => unsubscribeFromQueries(),
        subOne: (obs, h) => subscribeToQuery(obs, h),
      },
    })
    return ext
  }
  const startupRetentionEntries = advancedRuntime ? retention : undefined
  const hasStartupRetention =
    startupRetentionEntries !== undefined && startupRetentionEntries.length > 0
  const hasExpiredStartupRetention =
    hasStartupRetention &&
    startupRetentionEntries.some(({ key, value }) => {
      const parsed = parsePersistedQueryRetentionEntry(
        value,
        key.slice(QUERY_COLLECTION_GC_PREFIX.length),
      )
      return parsed?.mode === `ttl` && parsed.expiresAt <= Date.now()
    })
  if (
    advancedRuntime &&
    (isOnDemand || persistence !== null || hasStartupRetention)
  ) {
    ensureExtensions(extensionModule)
  }

  // A warm extension module still owes the same retention maintenance
  // before on-demand acquisitions can start.
  const waitForStartup =
    advancedRuntime &&
    (hasExpiredStartupRetention || (isOnDemand && hasStartupRetention))
  startupRetentionSettled = !waitForStartup
  const startupRetentionMaintenancePromise =
    advancedRuntime && hasStartupRetention && ext
      ? ext
          .runMaintenance(() => ext!.consumeStartupRetention())
          .then(() => {
            startupRetentionSettled = true
          })
      : Promise.resolve()

  const cancelPersistedRetentionExpiry = (hashedQueryKey: string) => {
    ext?.cancelExpiry(hashedQueryKey)
  }
  /**
   * Generate a consistent query key from LoadSubsetOptions.
   * CRITICAL: Must use identical logic in both createQueryFromOpts and unloadSubset
   * so that refcount increment/decrement operations target the same hashedQueryKey.
   * Inconsistent keys would cause refcount leaks and prevent proper cleanup.
   */
  const generateQueryKeyFromOptions = (opts: LoadSubsetOptions): QueryKey => {
    if (typeof queryKey === `function`) {
      // Refetch starts another acquisition for the same semantic demand. It
      // must not create a second Query cache or unload identity.
      const { refetch: _refetch, ...queryKeyOptions } = opts
      return queryKey(queryKeyOptions)
    } else if (advancedRuntime && isOnDemand) {
      // A static on-demand key is extended by exact semantic demand so
      // equivalent predicates share one entry while distinct windows do not.
      const demandKey = getLoadSubsetDemandKey(opts)
      return demandKey !== undefined ? [...queryKey, demandKey] : queryKey
    } else {
      // Static queryKey in eager mode: use as-is
      return queryKey
    }
  }

  const waitForQueryReadyAndApplied = (
    observer: QueryObserverType<Array<any>, any, Array<any>, Array<any>, any>,
    hashedQueryKey: string,
    acceptsResult?: (result: QueryObserverResult<any, any>) => boolean,
  ): Promise<void> =>
    waitForAuthoritativeObserverResult(
      observer,
      hashedQueryKey,
      () => new LoadSubsetOperationAbortedError(),
      acceptsResult,
    )
      .then((result) => {
        if (result.isError) throw result.error
      })
      .then(() => {
        const settlement = getResultApplicationSettlement(hashedQueryKey)
        return settlement === true ? undefined : settlement
      })

  const refetchAndWaitForApplication = async (
    observer: QueryObserverType<Array<any>, any, Array<any>, Array<any>, any>,
    hashedQueryKey: string,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const [finish, isActive] = ownPendingWait(
        hashedQueryKey,
        reject,
        () => new LoadSubsetOperationAbortedError(),
        () => {
          if (!advancedRuntime) return
          const remaining = acquisitionRefetches.get(hashedQueryKey)! - 1
          if (remaining === 0) acquisitionRefetches.delete(hashedQueryKey)
          else acquisitionRefetches.set(hashedQueryKey, remaining)
        },
      )
      // This acquisition's result answers the loader; it reports no shift.
      if (advancedRuntime) {
        acquisitionRefetches.set(
          hashedQueryKey,
          (acquisitionRefetches.get(hashedQueryKey) ?? 0) + 1,
        )
      }

      const refetch = async () => {
        const waitsForDeferredApplication = !!collection.deferDataRefresh
        cancelPreWriteFetch(getQuery(observer), hashedQueryKey)
        if (advancedRuntime) {
          for (;;) {
            if (!isActive()) return
            try {
              await observer.refetch({ throwOnError: true })
            } catch (error) {
              const fetchStart = queryCollectionCurrentFetchStarts.get(
                getQuery(observer),
              )
              if (
                requiredCacheGenerationFetchStart[0] === undefined ||
                fetchStart === undefined ||
                fetchStart > requiredCacheGenerationFetchStart[0]
              ) {
                throw error
              }
              // An old in-flight fetch may fail after the cache rotates. Its
              // failure cannot settle the replacement generation's demand.
              continue
            }
            // A refetch may join an old in-flight Query fetch. Its result does
            // not establish the new persisted cache generation, so start a
            // fetch after that old work settles instead of waiting forever for
            // a notification no one has arranged.
            await new Promise<void>((resume) => queueMicrotask(resume))
            if (!isActive()) return
            if (hasCurrentCacheGenerationFetch(getQuery(observer))) {
              break
            }
          }
        } else {
          if (!isActive()) return
          await observer.refetch({ throwOnError: true })
          await new Promise<void>((resume) => queueMicrotask(resume))
          if (!isActive()) return
        }
        if (
          waitsForDeferredApplication ||
          (advancedRuntime &&
            !hasCurrentCacheGenerationFetch(getQuery(observer)))
        ) {
          await waitForQueryReadyAndApplied(observer, hashedQueryKey)
          return
        }
        const settlement = getResultApplicationSettlement(hashedQueryKey)
        if (settlement !== true) await settlement
      }
      void refetch().then(
        () => finish(resolve),
        (error: unknown) => finish(() => reject(error)),
      )
    })

  const refetchOrWaitForEnabledQuery = (
    observer: QueryObserverType<Array<any>, any, Array<any>, Array<any>, any>,
    hashedQueryKey: string,
  ): Promise<void> => {
    const query = getQuery(observer)
    const queryEnabled =
      typeof enabled === `function` ? enabled(query) : enabled !== false
    if (queryEnabled)
      return refetchAndWaitForApplication(observer, hashedQueryKey)

    // An explicit utility refetch can still start this disabled Query. Until
    // then, neither a locally edited cache nor an old cache generation may
    // settle its acquisition as though a physical result had arrived.
    const cachedVersion = query.state.dataUpdateCount
    return waitForQueryReadyAndApplied(observer, hashedQueryKey, (result) => {
      if (result.isError) return true
      const current = getQuery(observer)
      return (
        current.state.dataUpdateCount > cachedVersion &&
        queryCollectionSuccessfulFetchVersions.get(current) ===
          current.state.dataUpdateCount &&
        (!advancedRuntime || hasCurrentCacheGenerationFetch(current))
      )
    })
  }

  const createQueryFromOpts = (
    opts: LoadSubsetOptions = {},
  ): true | Promise<void> => {
    if (!advancedRuntime) {
      const key = getBaseQueryKey()
      return createQueryObserver(key, hashKey(key), opts)
    }
    if (!startupRetentionSettled) {
      if (runFailed) return startupRetentionMaintenancePromise
      // Immutable request data may be reused; ownership belongs to each call.
      const acquisition = {}
      const pending = pendingStartupLoads.get(opts) ?? new Set<object>()
      pending.add(acquisition)
      pendingStartupLoads.set(opts, pending)
      const retirePending = () => {
        if (!pendingStartupLoads.get(opts)?.delete(acquisition)) {
          throw new LoadSubsetOperationAbortedError()
        }
        if (pending.size === 0) pendingStartupLoads.delete(opts)
        if (opts.signal?.aborted) throw new LoadSubsetOperationAbortedError()
      }
      return startupRetentionMaintenancePromise.then(
        () => {
          retirePending()
          const resumed = createQueryFromOpts(opts)
          return resumed === true ? undefined : resumed
        },
        (error: unknown) => {
          retirePending()
          throw error
        },
      )
    }

    const installed = ext
    if (isOnDemand && installed) return installed.acquireSubset(opts)
    const key = prepared?.[0] ?? generateQueryKeyFromOptions(opts)
    const hash = hashKey(key)
    recordRetention(
      hash,
      metadata?.collection.get(`${QUERY_COLLECTION_GC_PREFIX}${hash}`),
    )
    return createQueryObserver(key, hash, opts)
  }

  const recordRetention = (hash: string, entry: unknown) => {
    if (parsePersistedQueryRetentionEntry(entry, hash) !== undefined)
      retainedQueriesPendingRevalidation.add(hash)
    ext?.cancelExpiry(hash)
  }

  // A whole-collection initializer cannot assert membership in a subset.
  // A defined function also overrides default initial data from Query Core.
  const subsetInitialData = {
    initialData: () => undefined,
    initialDataUpdatedAt: undefined,
    placeholderData: undefined,
  }

  const prepareSubsetRequest = (
    hash: string,
    {
      subscription: _subscription,
      refetch: _refetch,
      ...options
    }: LoadSubsetOptions,
  ): QuerySubsetRequest => ({
    options,
    initialDataOptions: subsetInitialData,
    hasDependents: () => ext?.hasFullSourceDependents(hash) ?? false,
    canRetry: (error, query, key) => {
      // Retry a released acquisition's abort only while the same physical
      // Query is still fetching and has another observer.
      const isAbortError =
        typeof error === `object` &&
        error !== null &&
        `name` in error &&
        error.name === `AbortError`
      return (
        options.signal?.aborted === true &&
        (error === options.signal.reason || isAbortError) &&
        query !== undefined &&
        query.getObserversCount() > 0 &&
        findCachedQuery(key) === query &&
        query.state.fetchStatus === `fetching`
      )
    },
  })

  const createQueryObserver = (
    key: QueryKey,
    hashedQueryKey: string,
    opts: LoadSubsetOptions,
  ): true | Promise<void> => {
    const localObserver =
      (advancedRuntime && prepared ? prepared[1] : undefined) ??
      openQueryObserver(
        key,
        hashedQueryKey,
        advancedRuntime && isOnDemand
          ? prepareSubsetRequest(hashedQueryKey, opts)
          : undefined,
      )
    const localQuery = getQuery(localObserver)
    ext?.recordGcTime(hashedQueryKey, key)

    // Check if data already exists in QueryClient cache (persisted within gcTime from
    // a previous observer). This avoids creating unnecessary promises and subscription
    // delays when recreating an observer for data that's already cached.
    const cachedData = queryClient.getQueryData(key)
    if (cachedData !== undefined) {
      const directPatch = queryCollectionDirectCachePatches.get(localQuery)
      const foreignDirectPatch =
        isOnDemand &&
        directPatch !== undefined &&
        (directPatch.owner !== cacheOwnerToken ||
          directPatch.session !== syncSession)
      const unverifiedCacheEdit =
        directWriteGeneration[0] > 0 &&
        localQuery.state.dataUpdateCount >
          (queryCollectionSuccessfulFetchVersions.get(localQuery) ?? 0)
      // A fresh persisted Collection has no in-memory position for a row
      // written by a prior instance, whether that row has a subset owner
      // or not. If it collides with cached Query data, fetch on acquisition
      // to establish their order. The write itself starts no request.
      let unknownPersistedRowOrder = false
      if (persistence?.scanPersistedRows !== undefined) {
        try {
          const cachedRows = select ? select(cachedData) : cachedData
          unknownPersistedRowOrder =
            Array.isArray(cachedRows) &&
            cachedRows.some((row) => {
              const rowKey = getKey(row)
              return (
                collection._state.getAcceptedSyncedRow(rowKey) !== undefined &&
                !unownedDirectWritePositions.has(rowKey) &&
                !rowToQueries.has(rowKey)
              )
            })
        } catch {
          // The result handler classifies selection and key errors and
          // attaches their application outcome to the refetch.
        }
      }
      // Still subscribe if sync is active so we receive future updates
      if (syncStarted || collection.subscriberCount > 0) {
        subscribeToQuery(
          localObserver,
          hashedQueryKey,
          foreignDirectPatch || unverifiedCacheEdit || unknownPersistedRowOrder
            ? {
                data: localQuery.state.data,
                version: localQuery.state.dataUpdateCount,
                fetchStart: queryCollectionCurrentFetchStarts.get(localQuery),
              }
            : undefined,
        )
      }
      const currentResult = getResult(localObserver)
      if (
        (advancedRuntime && opts.refetch) ||
        unpatchedCacheVersions.has(localQuery) ||
        foreignDirectPatch ||
        unverifiedCacheEdit ||
        unknownPersistedRowOrder
      ) {
        return advancedRuntime && opts.refetch
          ? refetchAndWaitForApplication(localObserver, hashedQueryKey)
          : refetchOrWaitForEnabledQuery(localObserver, hashedQueryKey)
      }
      if (
        advancedRuntime &&
        !hasCurrentCacheGenerationFetch(getQuery(localObserver))
      ) {
        return refetchOrWaitForEnabledQuery(localObserver, hashedQueryKey)
      }
      if (currentResult.isError && !currentResult.isFetching) {
        return Promise.reject(currentResult.error)
      }
      if (!currentResult.isSuccess) {
        return waitForQueryReadyAndApplied(localObserver, hashedQueryKey)
      }
      if (collection.deferDataRefresh) {
        return waitForQueryReadyAndApplied(localObserver, hashedQueryKey)
      }
      return getResultApplicationSettlement(hashedQueryKey)
    }

    // A pending Query fetch may have started before a private startup cache
    // rotation. Subscribe first, then join it and require another fetch if
    // its result cannot establish the replacement generation.
    if (advancedRuntime && requiredCacheGenerationFetchStart[0] !== undefined) {
      if (syncStarted || collection.subscriberCount > 0) {
        subscribeToQuery(localObserver, hashedQueryKey)
      }
      return refetchOrWaitForEnabledQuery(localObserver, hashedQueryKey)
    }

    // If sync has started or there are subscribers to the collection, subscribe to the query straight away
    // This creates the main subscription that handles data updates
    if (syncStarted || collection.subscriberCount > 0) {
      subscribeToQuery(localObserver, hashedQueryKey)
    }

    // Admit the main subscription before creating a waiting caller. If
    // admission throws, no orphaned readiness rejection escapes rollback.
    return waitForQueryReadyAndApplied(localObserver, hashedQueryKey)
  }

  type UpdateHandler = Parameters<QueryObserverType[`subscribe`]>[0]

  const validateSuccessfulResultItems = (
    resultQueryKey: QueryKey,
    result: QueryObserverResult<any, any>,
  ): { items: Array<any> } | { error: InvalidQueryResult } => {
    const rawData = result.data
    const newItemsArray = select ? select(rawData) : rawData

    const source = select ? `select()` : `queryFn`
    if (!Array.isArray(newItemsArray)) {
      return {
        error: new InvalidQueryResultError(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `@tanstack/query-db-collection: ${source} must return an array of objects. Got: ${typeof newItemsArray} for queryKey ${JSON.stringify(resultQueryKey)}`
            : `InvalidQueryResultError`,
        ),
      }
    }

    const invalidItemIndex = newItemsArray.findIndex(
      (item) => item === null || typeof item !== `object`,
    )
    if (invalidItemIndex !== -1) {
      const invalidItem = newItemsArray[invalidItemIndex]
      const invalidItemDescription =
        invalidItem === null ? `null` : typeof invalidItem
      return {
        error: new InvalidQueryResultError(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `@tanstack/query-db-collection: ${source} must return an array of objects. Invalid item at index ${invalidItemIndex}: ${invalidItemDescription} for queryKey ${JSON.stringify(resultQueryKey)}`
            : `InvalidQueryResultError(${invalidItemIndex})`,
        ),
      }
    }

    return { items: newItemsArray }
  }

  /**
   * Rows of a fetch that started at `fetchStart`: each key that an accepted
   * direct write claimed after that start takes its accepted row, and every
   * other key takes the fetched row.
   */
  const mergeOlderRows = (
    items: Array<any>,
    fetchStart: number,
    hashedQueryKey: string,
  ): Array<any> => {
    const rows = new Map(items.map((row) => [getKey(row), row]))
    for (const [key, generation] of directWriteKeyGenerations) {
      if (generation <= fetchStart) continue
      // A scoped result must not acquire an unrelated direct insert.
      if (
        isOnDemand &&
        !rows.has(key) &&
        !queryToRows.get(hashedQueryKey)?.has(key)
      )
        continue
      const accepted = collection._state.getAcceptedSyncedRow(key)
      if (accepted === undefined) rows.delete(key)
      else rows.set(key, accepted)
    }
    return Array.from(rows.values())
  }

  /** Settles once no direct write waits for earlier commits. */
  const directWritesSettled = async (): Promise<void> => {
    while (pendingDirectWrites[0]) await pendingDirectWrites[0]
  }

  const validateSuccessfulResultItemsForApplication = (
    resultQueryKey: QueryKey,
    result: QueryObserverResult<any, any>,
  ): Array<any> => {
    const validation = validateSuccessfulResultItems(resultQueryKey, result)
    if (`error` in validation) {
      writeExceptionalResultSettlement(result, {
        type: `rejected`,
        error: validation.error,
      })
      throw validation.error
    }
    return validation.items
  }

  const applySuccessfulResult = (
    queryKey: QueryKey,
    result: QueryObserverResult<any, any>,
    applicationToken: ResultApplicationController,
    persistedBaseline?: Map<
      string | number,
      {
        value: any
        owners: Set<string>
      }
    >,
    signal?: AbortSignal,
    validatedItems?: Array<any>,
  ): true | Promise<void> => {
    const hashedQueryKey = hashKey(queryKey)

    if (collection.status === `cleaned-up` || signal?.aborted) {
      throw new LoadSubsetOperationAbortedError()
    }

    if (isMutationPublicationBlocked()) {
      applicationToken.settleRefetchAtFetchBoundary?.()
    }

    const newItemsArray =
      validatedItems ??
      validateSuccessfulResultItemsForApplication(queryKey, result)

    // Diff against accepted rows: an earlier result or direct write can be
    // accepted while it waits behind a persisting optimistic transaction.
    // During a reload these are the kept rows, which the result edits as a
    // refetch does.
    const currentSyncedItems: Map<string | number, any> = new Map(
      collection._state.acceptedSyncedEntries(),
    )
    const shouldUsePersistedBaseline =
      advancedRuntime && persistedBaseline !== undefined
    const previouslyOwnedRows = shouldUsePersistedBaseline
      ? new Set(persistedBaseline.keys())
      : getHydratedOwnedRowsForQueryBaseline(hashedQueryKey)
    const currentQuery = findCachedQuery(queryKey)
    const cachedRemoteFetchStart =
      currentQuery !== undefined &&
      queryCollectionSuccessfulFetchData.get(currentQuery) ===
        currentQuery.state.data
        ? queryCollectionSuccessfulFetchStarts.get(currentQuery)
        : undefined
    if (isEager) {
      // A later complete fetch also settles same-run ownerless direct rows.
      // Restored ownerless rows are included in the hydrated baseline above.
      unownedDirectWritePositions.forEach((directPosition, key) => {
        if (
          currentSyncedItems.has(key) &&
          cachedRemoteFetchStart !== undefined &&
          cachedRemoteFetchStart > directPosition
        )
          previouslyOwnedRows.add(key)
      })
    } else if (
      cachedRemoteFetchStart !== undefined &&
      (unownedDirectWritePositions.size > 0 ||
        persistence?.scanPersistedRows !== undefined)
    ) {
      ext?.collectScopedDirectRows(
        hashedQueryKey,
        currentSyncedItems,
        cachedRemoteFetchStart,
        previouslyOwnedRows,
      )
    }

    const newItemsMap = new Map<string | number, any>()
    newItemsArray.forEach((item) => {
      const key = getKey(item)
      const acceptedPosition = acceptedRowPositions.get(key)
      newItemsMap.set(
        key,
        cachedRemoteFetchStart !== undefined &&
          acceptedPosition !== undefined &&
          acceptedPosition > cachedRemoteFetchStart &&
          currentSyncedItems.has(key)
          ? currentSyncedItems.get(key)
          : item,
      )
    })
    const settledDirectPositions = new Map<string | number, number>()
    const removedRows = new Set<string | number>()

    // Application replaces this entry rather than mutating it.
    const previousOwnedRows = queryToRows.get(hashedQueryKey)
    const affectedRowKeys = new Set([
      ...previouslyOwnedRows,
      ...newItemsMap.keys(),
    ])
    const previousOwnersByRow = new Map<
      string | number,
      Set<string> | undefined
    >()
    affectedRowKeys.forEach((key) => {
      const owners = rowToQueries.get(key)
      previousOwnersByRow.set(key, owners ? new Set(owners) : undefined)
    })
    let transactionActive = false
    let resultTransaction: { applicationStarted: boolean } | undefined

    const restoreOwnershipTracking = () => {
      // Core flips this at its no-cancel point before publication can reenter.
      if (resultTransaction?.applicationStarted) return
      // A wrapped sync may reserve and apply its core transaction entirely
      // inside commit(), so there is no pending transaction to capture above.
      // In that case the collection's committed metadata is the publication
      // boundary; pending wrapper metadata is intentionally not consulted.
      if (
        resultTransaction === undefined &&
        Array.from(affectedRowKeys).every((key) => {
          const trackedOwners = rowToQueries.get(key) ?? new Set<string>()
          const publishedOwners = getOwnersFromMetadata(
            collection._state.syncedMetadata.get(key),
          )
          return (
            trackedOwners.size === publishedOwners.size &&
            Array.from(trackedOwners).every((owner) =>
              publishedOwners.has(owner),
            )
          )
        })
      ) {
        return
      }
      if (!observers.has(hashedQueryKey)) return
      if (
        resultApplicationControllers.get(hashedQueryKey) !== applicationToken
      ) {
        return
      }

      if (previousOwnedRows === undefined) {
        queryToRows.delete(hashedQueryKey)
      } else {
        queryToRows.set(hashedQueryKey, previousOwnedRows)
      }
      previousOwnersByRow.forEach((owners, key) => {
        if (owners === undefined) {
          rowToQueries.delete(key)
        } else {
          rowToQueries.set(key, owners)
        }
      })
    }
    applicationToken.rollback = restoreOwnershipTracking

    const failApplication = (error: unknown): never => {
      restoreOwnershipTracking()

      if (transactionActive) {
        const cancellation = new AbortController()
        cancellation.abort()
        try {
          commit(cancellation.signal)
        } catch {
          // Preserve the application error that caused the rollback.
        }
      }
      throw error
    }

    try {
      // From this point onward the result, including an empty result, is the
      // authoritative ownership baseline until this query is cleaned up.
      queryToRows.set(hashedQueryKey, new Set(previouslyOwnedRows))

      begin()
      transactionActive = true
      if (metadata) {
        metadata.collection.delete(
          `${QUERY_COLLECTION_GC_PREFIX}${hashedQueryKey}`,
        )
      }

      previouslyOwnedRows.forEach((key) => {
        const oldItem =
          (advancedRuntime ? persistedBaseline?.get(key)?.value : undefined) ??
          currentSyncedItems.get(key)
        const newItem = newItemsMap.get(key)
        if (!newItem) {
          const directPosition = unownedDirectWritePositions.get(key)
          if (directPosition !== undefined)
            settledDirectPositions.set(key, directPosition)
          const owners = getPersistedOwners(key)
          owners.delete(hashedQueryKey)
          setPersistedOwners(key, owners)
          const needToRemove = removeRowOwner(key, hashedQueryKey)
          // A superseded result's row can still be waiting for durable
          // storage, so delete by key even when no stored row is known.
          if (needToRemove) {
            write({ type: `delete`, key })
            removedRows.add(key)
          }
        } else if (oldItem && !deepEquals(oldItem, newItem)) {
          write({ type: `update`, value: newItem })
        }
      })

      newItemsMap.forEach((newItem, key) => {
        const directPosition = unownedDirectWritePositions.get(key)
        if (
          !previouslyOwnedRows.has(key) &&
          directPosition !== undefined &&
          (cachedRemoteFetchStart ?? 0) <= directPosition
        ) {
          // Replaying a pre-write cache entry cannot claim a direct row's
          // lifetime. A later physical fetch may claim it.
          return
        }
        if (
          directPosition !== undefined &&
          cachedRemoteFetchStart !== undefined &&
          cachedRemoteFetchStart > directPosition
        ) {
          settledDirectPositions.set(key, directPosition)
        }
        const owners = getPersistedOwners(key)
        const addsOwner = !owners.has(hashedQueryKey)
        const insertsRow = !currentSyncedItems.has(key)
        if (addsOwner) {
          owners.add(hashedQueryKey)
        }
        addRowOwner(key, hashedQueryKey)
        if (insertsRow) {
          write({ type: `insert`, value: newItem })
        } else if (
          !previouslyOwnedRows.has(key) &&
          (result.isFetchedAfterMount ||
            (isEager && persistence !== null && directPosition === undefined) ||
            (directPosition !== undefined &&
              cachedRemoteFetchStart !== undefined &&
              cachedRemoteFetchStart > directPosition)) &&
          !deepEquals(currentSyncedItems.get(key), newItem)
        ) {
          // A result that first claims a restored peer row must apply its
          // returned value too. Same-run direct rows retain fetch precedence.
          write({ type: `update`, value: newItem })
        }
        if (addsOwner || insertsRow) {
          // An insert clears stale metadata for its key. Stage ownership
          // afterward so rows and ownership commit as one state change.
          setPersistedOwners(key, owners)
        }
      })

      resultTransaction = collection._state.pendingSyncedTransactions.at(-1)
      // No asynchronous work occurs between this check and commit. If a
      // mutation started during fetch or baseline loading, explicit refetch
      // callers stop at the Query fetch boundary while the application stays
      // in the normal publication queue.
      if (isMutationPublicationBlocked()) {
        applicationToken.settleRefetchAtFetchBoundary?.()
      }
      // An accepted sync transaction always applies, so a later result or
      // cleanup must not cancel it or roll back the ownership it records.
      const applied = commit()
      applicationToken.rollback = undefined
      transactionActive = false
      if (advancedRuntime) {
        retainedQueriesPendingRevalidation.delete(hashedQueryKey)
        cancelPersistedRetentionExpiry(hashedQueryKey)
      }

      // Readiness counts accepted rows; the application, which settles a
      // subset load, waits for them to be visible.
      const finishApplication = () => {
        // Record the page only once its rows are accepted. A failed
        // application keeps the previous page, so a retry still reports.
        if (currentQuery) {
          if (advancedRuntime)
            ext?.recordOrderedPage(currentQuery, hashedQueryKey, newItemsArray)
        }
        removedRows.forEach((key) => {
          if (collection._state.getAcceptedSyncedRow(key) === undefined)
            acceptedRowPositions.delete(key)
        })
        const recordFetchPosition = (position: number) => {
          newItemsMap.forEach((_item, key) => {
            if (collection._state.getAcceptedSyncedRow(key) === undefined)
              return
            if (position > (acceptedRowPositions.get(key) ?? 0))
              acceptedRowPositions.set(key, position)
          })
          latestAcceptedRowPosition[0] = Math.max(
            latestAcceptedRowPosition[0],
            position,
          )
        }
        if (cachedRemoteFetchStart !== undefined) {
          recordFetchPosition(cachedRemoteFetchStart)
        } else if (currentQuery) {
          // Observer callbacks run before QueryCache's success notification.
          // Only that physical success can assign a fetch position.
          const appliedData = currentQuery.state.data
          queueMicrotask(() => {
            if (
              queryCollectionSuccessfulFetchData.get(currentQuery) ===
              appliedData
            ) {
              const position =
                queryCollectionSuccessfulFetchStarts.get(currentQuery)
              if (position !== undefined) recordFetchPosition(position)
            }
          })
        }
        settledDirectPositions.forEach((position, key) => {
          if (unownedDirectWritePositions.get(key) === position)
            unownedDirectWritePositions.delete(key)
        })
        if (!signal?.aborted) {
          // A later successful refetch does not revive a failed initial
          // load; only a reload does.
          readyRun()
        }
      }
      const accepted = whenSyncAccepted(applied)
      if (accepted === true) finishApplication()
      else void accepted.then(finishApplication, () => undefined)
      if (applied !== true) {
        return applied.then(() => undefined, failApplication)
      }
      return true
    } catch (error) {
      return failApplication(error)
    }
  }

  // The first eager result can arrive before persisted restore publishes.
  // Its ownership baseline must include durable rows still absent in memory.
  const needsPersistedBaseline = (queryHash: string) =>
    advancedRuntime &&
    (retainedQueriesPendingRevalidation.has(queryHash) ||
      (isEager && persistence !== null && !queryToRows.has(queryHash)))

  const reconcileSuccessfulResult = async (
    queryKey: QueryKey,
    result: QueryObserverResult<any, any>,
    applicationToken: ResultApplicationController,
    signal: AbortSignal,
    selectedItems?: Array<any>,
    fetchStart?: number,
  ) => {
    const hashedQueryKey = hashKey(queryKey)
    // Validate before persistence I/O so the public refetch can observe this
    // result's application rejection instead of fulfilling early.
    const validatedItems =
      selectedItems ??
      validateSuccessfulResultItemsForApplication(queryKey, result)
    const installed = ext ?? ensureExtensions(extensionModule)
    return installed.reconcileResult(
      hashedQueryKey,
      validatedItems.length === 0,
      () => {
        if (
          collection.status === `cleaned-up` ||
          resultApplicationControllers.get(hashedQueryKey) !== applicationToken
        ) {
          throw new LoadSubsetOperationAbortedError()
        }
        const generation = directWriteGeneration[0]
        const query = findCachedQuery(queryKey)
        const physicalStart =
          query && queryCollectionCurrentFetchStarts.get(query)
        const isOlder = fetchStart !== undefined && fetchStart < generation
        return {
          apply: (baseline) =>
            applySuccessfulResult(
              queryKey,
              result,
              applicationToken,
              baseline,
              signal,
              isOlder
                ? mergeOlderRows(validatedItems, fetchStart, hashedQueryKey)
                : validatedItems,
            ),
          record: () => {
            if (
              isOlder &&
              fetchStartGenerations.get(hashedQueryKey) === fetchStart &&
              query &&
              queryCollectionCurrentFetchStarts.get(query) === physicalStart
            ) {
              fetchStartGenerations.set(hashedQueryKey, generation)
            }
          },
        }
      },
    )
  }

  const trackResultApplication = (
    hashedQueryKey: string,
    application: Promise<void>,
    isFetching: boolean,
    applicationErrorRevision: number,
  ): void => {
    pendingResultApplications.set(hashedQueryKey, application)
    const finish = () => {
      if (pendingResultApplications.get(hashedQueryKey) === application) {
        pendingResultApplications.delete(hashedQueryKey)
        return true
      }
      return false
    }
    void application.then(
      () => {
        if (finish()) {
          failedResultApplications.delete(hashedQueryKey)
          // Applying cached data during a fetch does not establish recovery.
          if (
            !isFetching &&
            applicationErrorRevision === errorRevisionOf(hashedQueryKey)
          ) {
            reportRecovered(hashedQueryKey)
          }
        }
      },
      (error) => {
        if (!finish()) return
        failedResultApplications.set(hashedQueryKey, error)
        bumpErrorRevision(hashedQueryKey)
        console.error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `[QueryCollection] Error applying query ${String(hashToQueryKey.get(hashedQueryKey))}:`
            : `QueryCollection`,
          error,
        )
        if (!failBeforeReady(error)) reportFailing(hashedQueryKey, error)
      },
    )
  }

  const enqueueResultApplication = (
    hashedQueryKey: string,
    result: QueryObserverResult<any, any>,
    apply: (
      signal: AbortSignal,
      applicationToken: ResultApplicationController,
    ) => true | Promise<void>,
  ): void => {
    invalidatePendingResultApplication(hashedQueryKey)
    const currentErrorRevision = errorRevisionOf(hashedQueryKey)
    const controller: ResultApplicationController = new AbortController()
    let settleRefetchAtFetchBoundary = () => {}
    const fetchBoundary = new Promise<void>((resolve) => {
      settleRefetchAtFetchBoundary = resolve
    })
    controller.settleRefetchAtFetchBoundary = settleRefetchAtFetchBoundary
    resultApplicationControllers.set(hashedQueryKey, controller)
    let application: true | Promise<void>
    try {
      application = apply(controller.signal, controller)
    } catch (error) {
      application = Promise.reject(error)
    }
    if (application === true) {
      // Keep a causal witness for refetch callers without turning the
      // Collection's synchronous readiness signal back into a Promise.
      if (resultApplicationControllers.get(hashedQueryKey) === controller) {
        recordResultApplicationSettlement(
          hashedQueryKey,
          result,
          Promise.resolve(),
        )
        resultApplicationControllers.delete(hashedQueryKey)
        failedResultApplications.delete(hashedQueryKey)
        if (
          !result.isFetching &&
          currentErrorRevision === errorRevisionOf(hashedQueryKey)
        ) {
          reportRecovered(hashedQueryKey)
        }
      }
      return
    }
    const refetchSettlement = Promise.race([application, fetchBoundary])
    // Most applications are observer-driven and have no explicit refetch
    // caller. Keep their derived settlement from becoming an unhandled
    // rejection; a refetch that captures this promise still observes the
    // original rejection when throwOnError is enabled.
    void refetchSettlement.catch(() => undefined)
    recordResultApplicationSettlement(hashedQueryKey, result, refetchSettlement)
    const cleanupController = () => {
      if (resultApplicationControllers.get(hashedQueryKey) === controller) {
        resultApplicationControllers.delete(hashedQueryKey)
      }
    }
    void application.then(cleanupController, cleanupController)
    if (resultApplicationControllers.get(hashedQueryKey) === controller) {
      trackResultApplication(
        hashedQueryKey,
        application,
        result.isFetching,
        currentErrorRevision,
      )
    }
  }

  // eslint-disable-next-line no-shadow
  const makeQueryResultHandler = (queryKey: QueryKey) => {
    const hashedQueryKey = hashKey(queryKey)
    const observerEpoch = scopedRecoveryEpoch[0]
    const handleQueryResult: UpdateHandler = (result) => {
      if (
        activeSyncSession[0] !== syncSession ||
        (advancedRuntime &&
          (scopedRecoveryPending[0] ||
            observerEpoch !== scopedRecoveryEpoch[0]))
      ) {
        return
      }
      const observer = observers.get(hashedQueryKey)
      const observedQuery = observer?.getCurrentQuery()
      if (observer && observedQuery) {
        trackOwnedCacheQuery(observedQuery, hashedQueryKey)
      }
      // A direct cache write cannot establish fetched result authority or
      // clear a recorded fetch error.
      if (writingDirectCache[0]) return
      if (observedQuery) {
        const fetchStart = queryCollectionCurrentFetchStarts.get(observedQuery)
        if (
          result.isError &&
          requiredCacheGenerationFetchStart[0] !== undefined &&
          fetchStart !== undefined &&
          fetchStart <= requiredCacheGenerationFetchStart[0]
        ) {
          return
        }
        if (result.isSuccess) {
          if (
            result.isFetching &&
            !collection.deferDataRefresh &&
            hasAppliedOwnership(hashedQueryKey) &&
            queryCollectionSuccessfulFetchData.get(observedQuery) ===
              observedQuery.state.data
          ) {
            // Fetch startup repeats the last cached server result. An
            // already-owned scope has applied it; replay cannot undo a
            // direct write that is still waiting for its sync commit.
            return
          }
          if (
            advancedRuntime &&
            !hasCurrentCacheGenerationFetch(observedQuery)
          ) {
            // Observer callbacks precede the cache success event that
            // records this fetch's persisted cache generation.
            queueMicrotask(() => {
              const currentObserver = observers.get(hashedQueryKey)
              if (
                currentObserver &&
                currentObserver === observer &&
                hasCurrentCacheGenerationFetch(getQuery(currentObserver))
              ) {
                handleQueryResult(getResult(currentObserver))
              }
            })
            return
          }
          if (
            (directWriteGeneration[0] > 0 ||
              latestAcceptedRowPosition[0] >
                (queryCollectionCurrentFetchStarts.get(observedQuery) ??
                  latestAcceptedRowPosition[0])) &&
            observedQuery.state.dataUpdateCount >
              (queryCollectionSuccessfulFetchVersions.get(observedQuery) ?? 0)
          ) {
            // Query observers run before the cache success event. Wait for
            // that event to distinguish a physical fetch from a local
            // setQueryData edit. The latter cannot replace a direct write.
            const version = observedQuery.state.dataUpdateCount
            if (awaitingFetchSuccessVersions.get(observedQuery) !== version) {
              awaitingFetchSuccessVersions.set(observedQuery, version)
              queueMicrotask(() => {
                const currentObserver = observers.get(hashedQueryKey)
                if (
                  currentObserver === observer &&
                  observedQuery.state.data === result.data &&
                  observedQuery.state.dataUpdateCount === version
                )
                  handleQueryResult(result)
              })
              return
            }
            if (
              directWriteGeneration[0] > 0 &&
              queryCollectionSuccessfulFetchData.get(observedQuery) !==
                observedQuery.state.data
            )
              return
          }
          const currentFetchStart =
            queryCollectionCurrentFetchStarts.get(observedQuery)
          if (
            !result.isFetching &&
            (unownedDirectWritePositions.size > 0 ||
              persistence?.scanPersistedRows !== undefined) &&
            currentFetchStart !== undefined &&
            currentFetchStart !==
              queryCollectionSuccessfulFetchStarts.get(observedQuery) &&
            !awaitingFetchSuccessNotification.has(result)
          ) {
            // Query observers run before the cache success event. Let that
            // event identify whether this result came from a physical fetch
            // or a local cache edit before assigning direct-row authority.
            awaitingFetchSuccessNotification.add(result)
            queueMicrotask(() => {
              const currentObserver = observers.get(hashedQueryKey)
              if (currentObserver?.getCurrentResult() === result)
                handleQueryResult(result)
            })
            return
          }
          const unpatchedVersion = unpatchedCacheVersions.get(observedQuery)
          if (unpatchedVersion !== undefined) {
            if (observedQuery.state.dataUpdateCount <= unpatchedVersion) return
            unpatchedCacheVersions.delete(observedQuery)
          }
        }
      }
      if (result.isSuccess && collection.deferDataRefresh) {
        // A direct write cannot bypass the held publication boundary, even
        // when a derived select needs its fetched rows merged later.
        if (result.isFetching) {
          void getDeferredRefresh(hashedQueryKey, collection.deferDataRefresh)
          return
        }
        scheduleDeferredResultSettlement(
          hashedQueryKey,
          result,
          getDeferredRefresh(hashedQueryKey, collection.deferDataRefresh),
        )
        return
      }
      if (
        result.isSuccess &&
        !result.isFetching &&
        (pendingDirectWrites[0] !== undefined ||
          (fetchStartGenerations.get(hashedQueryKey) ??
            directWriteGeneration[0]) < directWriteGeneration[0])
      ) {
        // This fetch started before a direct write, or a direct write still
        // waits. Once no write waits, take the keys that accepted writes
        // claimed after this fetch started from the accepted rows, and the
        // rest from this result. Settle its waiter after those rows apply.
        const query = observer?.getCurrentQuery()
        const fetchStart = fetchStartGenerations.get(hashedQueryKey) ?? 0
        if (readExceptionalResultSettlement(result)?.type === `pending`) return
        const validation = validateSuccessfulResultItems(queryKey, result)
        if (query && `items` in validation) {
          deferredResults[0]++
          const refresh = (async () => {
            await directWritesSettled()
            const current = observers.get(hashedQueryKey)
            if (current?.getCurrentQuery() !== query) {
              throw new CancelledError()
            }
            const merged = mergeOlderRows(
              validation.items,
              fetchStart,
              hashedQueryKey,
            )
            // Subscribe before the cache update, so its notification
            // cannot be missed.
            let unsubscribe = () => {}
            const notified = new Promise<void>((resolve) => {
              unsubscribe = current.subscribe(() => resolve())
            })
            const before = getResult(current)
            try {
              fetchStartGenerations.set(
                hashedQueryKey,
                directWriteGeneration[0],
              )
              const patched = updateCacheDataForKey(queryKey, merged)
              if (!patched) {
                // A derived select has no inverse into its response. Apply
                // the merged rows directly while leaving its cache envelope
                // intact and marked against later stale replay.
                enqueueResultApplication(
                  hashedQueryKey,
                  result,
                  (signal, token) =>
                    advancedRuntime && needsPersistedBaseline(hashedQueryKey)
                      ? reconcileSuccessfulResult(
                          queryKey,
                          result,
                          token,
                          signal,
                          merged,
                          fetchStart,
                        )
                      : applySuccessfulResult(
                          queryKey,
                          result,
                          token,
                          undefined,
                          signal,
                          merged,
                        ),
                )
                const application =
                  getResultApplicationSettlement(hashedQueryKey)
                if (application !== true) await application
                return getResult(current)
              }
              // Rows equal to the cache leave the current result unchanged,
              // so no notification follows. Handle it now: it is no longer
              // stale.
              if (getResult(current) === before) handleQueryResult(before)
              else await notified
            } finally {
              unsubscribe()
            }
            // Let the handler classify the merged result first.
            await new Promise<void>((resolve) => queueMicrotask(resolve))
            const application = getResultApplicationSettlement(hashedQueryKey)
            if (application !== true) await application
            return getResult(current)
          })()
          const settled = () => {
            deferredResults[0]--
          }
          void refresh.then(settled, settled)
          scheduleDeferredResultSettlement(hashedQueryKey, result, refresh)
          return
        }
      }
      if (result.isSuccess) {
        if (
          advancedRuntime &&
          retainedQueriesPendingRevalidation.has(hashedQueryKey)
        ) {
          const query = findCachedQuery(queryKey)
          if (query?.state.dataUpdateCount === 0) {
            // Initial data seeds Query state without a fetch. It must not
            // satisfy persistence retention that lasts until revalidation.
            if (!result.isFetching) {
              observers
                .get(hashedQueryKey)
                ?.refetch()
                .catch(() => {
                  // Errors handled by the next handleQueryResult invocation
                })
            }
            return
          }
          if (result.isFetching) return
        }
        enqueueResultApplication(hashedQueryKey, result, (signal, token) =>
          advancedRuntime && needsPersistedBaseline(hashedQueryKey)
            ? reconcileSuccessfulResult(
                queryKey,
                result,
                token,
                signal,
                undefined,
                fetchStartGenerations.get(hashedQueryKey) ??
                  directWriteGeneration[0],
              )
            : applySuccessfulResult(queryKey, result, token, undefined, signal),
        )
      }

      if (
        observedQuery &&
        result.errorUpdateCount < (observedErrorUpdates.get(observedQuery) ?? 0)
      ) {
        observedErrorUpdates.delete(observedQuery)
      }
      // Retry attempts can re-notify the previous error before the fetch settles.
      if (result.isError && result.fetchStatus === `idle`) {
        const isNewError =
          !observedQuery ||
          result.errorUpdateCount !== observedErrorUpdates.get(observedQuery)
        if (isNewError) {
          if (observedQuery) {
            observedErrorUpdates.set(observedQuery, result.errorUpdateCount)
          }
          bumpErrorRevision(hashedQueryKey)
        }

        console.error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `[QueryCollection] Error observing query ${String(queryKey)}:`
            : `QueryCollection`,
          result.error,
        )

        // A failure before the first successful snapshot leaves no usable
        // collection state. Later refetch failures keep the last ready
        // snapshot available and report a failureReason.
        // A re-notified error is the same failure, so it is not reported
        // again.
        if (!failBeforeReady(result.error) && isNewError)
          reportFailing(hashedQueryKey, result.error)
      }
    }
    return handleQueryResult
  }

  const isSubscribed = (hashedQueryKey: string) => {
    return unsubscribes.has(hashedQueryKey)
  }

  applyRefetchResultWhenUnsubscribed[0] = (hashedQueryKey, result) => {
    if (isSubscribed(hashedQueryKey)) return false
    const trackedQueryKey = hashToQueryKey.get(hashedQueryKey)
    if (!trackedQueryKey) return false
    makeQueryResultHandler(trackedQueryKey)(result)
    return true
  }

  const subscribeToQuery = (
    observer: QueryObserverType<Array<any>, any, Array<any>, Array<any>, any>,
    hashedQueryKey: string,
    ignoredCacheSnapshot?: {
      data: unknown
      version: number
      fetchStart: number | undefined
    },
  ) => {
    if (!isSubscribed(hashedQueryKey)) {
      // Cache removal does not retire eager ownership. Reattach the observer
      // to the current cache entry before subscribing to its updates.
      if (isEager) observer.setOptions(observer.options)
      const cachedQueryKey = hashToQueryKey.get(hashedQueryKey)!
      const handleQueryResult = makeQueryResultHandler(cachedQueryKey)
      const applyResult = (result: QueryObserverResult<any, any>) => {
        if (ignoredCacheSnapshot && result.isSuccess) {
          const query = getQuery(observer)
          if (
            query.state.data === ignoredCacheSnapshot.data &&
            query.state.dataUpdateCount === ignoredCacheSnapshot.version &&
            (query.state.fetchStatus !== `idle` ||
              queryCollectionCurrentFetchStarts.get(query) ===
                ignoredCacheSnapshot.fetchStart)
          )
            return
        }
        handleQueryResult(result)
      }
      const unsubscribeFn = observer.subscribe(applyResult)
      unsubscribes.set(hashedQueryKey, unsubscribeFn)

      // Process the current result immediately if available
      // This ensures data is synced when resubscribing to a query with cached data
      const currentResult = getResult(observer)
      if (currentResult.isSuccess || currentResult.isError) {
        applyResult(currentResult)
      }
    }
  }

  const subscribeToQueries = () => {
    observers.forEach((observer, hashedQueryKey) =>
      subscribeToQuery(observer, hashedQueryKey),
    )
  }

  const unsubscribeFromQueries = () => {
    unsubscribes.forEach((unsubscribeFn) => {
      unsubscribeFn()
    })
    unsubscribes.clear()
  }

  ensureEagerSubscription[0] = () => {
    if (!isEager) return
    observers.forEach((observer, key) => {
      const query = getQuery(observer)
      if (queryClient.getQueryCache().get(query.queryHash) !== query) {
        subscribeToQuery(observer, key)
      }
    })
  }

  // Mark that sync has started
  syncStarted = true

  let retireEagerStartup: (() => void) | undefined
  // Admission settles before the first fetch, including disabled Queries.
  if (isEager) {
    const start = () => {
      const result = createQueryFromOpts({})
      if (result instanceof Promise) {
        // Fetch and application errors are reported by the result handler.
        void result.catch(() => {})
      }
      return true as const
    }
    if (advancedRuntime && waitForStartup) {
      const ready = new Promise<true | void>((resolve, reject) => {
        retireEagerStartup = () => resolve()
        void startupRetentionMaintenancePromise
          .then(() => {
            if (activeSyncSession[0] === syncSession) resolve(start())
          })
          .catch(reject)
      })
      eagerStartup[0] = ready
      const clearStartup = () => {
        if (eagerStartup[0] === ready) eagerStartup[0] = undefined
      }
      void ready.then(clearStartup, (error: unknown) => {
        clearStartup()
        if (activeSyncSession[0] === syncSession && !runFailed)
          failBeforeReady(error)
      })
    } else start()
  } else if (startupRetentionSettled) {
    readyRun()
  }
  if (advancedRuntime && hasStartupRetention) {
    void startupRetentionMaintenancePromise.then(
      () => {
        if (isOnDemand) readyRun()
      },
      (error: unknown) => {
        if (activeSyncSession[0] !== syncSession) return
        if (!waitForStartup || !failBeforeReady(error)) reportError(error)
      },
    )
  }

  // Always subscribe when sync starts (this could be from preload(), startSync config, or first subscriber)
  // We'll dynamically unsubscribe/resubscribe based on subscriber count to maintain staleTime behavior
  subscribeToQueries()

  // Ensure we process any existing query data (QueryObserver doesn't invoke its callback automatically with initial state)
  observers.forEach((observer, hashedQueryKey) => {
    const query = getQuery(observer)
    const directPatch = queryCollectionDirectCachePatches.get(query)
    if (
      isOnDemand &&
      directPatch &&
      (directPatch.owner !== cacheOwnerToken ||
        directPatch.session !== syncSession)
    )
      return
    const cachedQueryKey = hashToQueryKey.get(hashedQueryKey)!
    const handleQueryResult = makeQueryResultHandler(cachedQueryKey)
    handleQueryResult(getResult(observer))
  })

  /**
   * Perform row-level cleanup and remove all tracking for a query.
   * Callers are responsible for ensuring the query is safe to cleanup.
   */
  const unsubscribePendingReadyListeners = (hashedQueryKey: string) => {
    pendingReadyUnsubscribes.get(hashedQueryKey)?.forEach((unsubscribe) => {
      unsubscribe()
    })
    pendingReadyUnsubscribes.delete(hashedQueryKey)
  }

  const cleanupQueryInternal = (hashedQueryKey: string) => {
    const query = observers.get(hashedQueryKey)?.getCurrentQuery()
    unsubscribes.get(hashedQueryKey)?.()
    unsubscribes.delete(hashedQueryKey)
    unsubscribePendingReadyListeners(hashedQueryKey)
    if (advancedRuntime) {
      cancelPersistedRetentionExpiry(hashedQueryKey)
      retainedQueriesPendingRevalidation.delete(hashedQueryKey)
    }
    invalidatePendingResultApplication(hashedQueryKey)

    const nextOwnersByRow = removeQueryOwnership(hashedQueryKey)
    const ownershipTombstone = queryToRows.get(hashedQueryKey)
    const retireOwnership = () => {
      if (queryToRows.get(hashedQueryKey) === ownershipTombstone)
        queryToRows.delete(hashedQueryKey)
    }
    const rowsToDelete: Array<any> = []

    nextOwnersByRow.forEach((nextOwners, rowKey) => {
      const row = collection._state.getAcceptedSyncedRow(rowKey)
      if (nextOwners.size === 0 && row) {
        rowsToDelete.push(row)
      }
    })

    const shouldWriteMetadata =
      metadata !== undefined && nextOwnersByRow.size > 0
    const retentionKey = `${QUERY_COLLECTION_GC_PREFIX}${hashedQueryKey}`
    const hasRetentionMarker =
      metadata?.collection.get(retentionKey) !== undefined
    const needsTransaction =
      shouldWriteMetadata || rowsToDelete.length > 0 || hasRetentionMarker
    if (needsTransaction) {
      // Releasing a Query's rows is housekeeping, not a Query result.
      begin()
    }

    nextOwnersByRow.forEach((owners, rowKey) => {
      if (shouldWriteMetadata) {
        setPersistedOwners(rowKey, owners)
      }
    })

    if (rowsToDelete.length > 0) {
      rowsToDelete.forEach((row) => {
        write({ type: `delete`, value: row })
      })
    }

    if (hasRetentionMarker) {
      metadata.collection.delete(retentionKey)
    }

    const applied = needsTransaction ? commit() : true
    const retireDeletedPositions = () => {
      rowsToDelete.forEach((row) => {
        const key = getKey(row)
        if (collection._state.getAcceptedSyncedRow(key) === undefined)
          acceptedRowPositions.delete(key)
      })
    }
    const accepted = whenSyncAccepted(applied)
    if (accepted === true) retireDeletedPositions()
    else void accepted.then(retireDeletedPositions, () => undefined)
    if (applied === true) retireOwnership()
    else void applied.then(retireOwnership, () => undefined)

    retireObserver(hashedQueryKey, () => query)
    queryRefCounts.delete(hashedQueryKey)
    ext?.forgetGcTime(hashedQueryKey)
  }

  const cleanupQueryIfIdle = (hashedQueryKey: string) => {
    if (ext) ext.cleanupIfIdle(hashedQueryKey)
    else cleanupQueryInternal(hashedQueryKey)
  }

  /**
   * Force cleanup used by explicit collection cleanup.
   * Ignores refcounts/hasListeners and removes everything.
   */
  const forceCleanupQuery = (hashedQueryKey: string) => {
    cleanupQueryInternal(hashedQueryKey)
  }

  const removeObserver = (hashedKey: string) => {
    if (isEager) {
      unsubscribes.get(hashedKey)?.()
      unsubscribes.delete(hashedKey)
      unsubscribePendingReadyListeners(hashedKey)
      if (collection.subscriberCount > 0) ensureEagerSubscription[0]()
    } else {
      cleanupQueryIfIdle(hashedKey)
    }
  }
  const unsubscribeQueryCache =
    advancedRuntime && cacheWatch
      ? cacheWatch(removeObserver)
      : watchQueryCache(removeObserver)

  const cleanup = () => {
    if (activeSyncSession[0] === syncSession) {
      activeSyncSession[0] = undefined
      if (advancedRuntime) patchScopedCaches[0] = undefined
    }
    if (advancedRuntime) retireEagerStartup?.()
    if (advancedRuntime) ext?.clearOnDemandState()
    if (advancedRuntime) pendingStartupLoads.clear()
    ensureEagerSubscription[0] = () => {}
    applyRefetchResultWhenUnsubscribed[0] = () => false
    unsubscribeFromCollectionEvents()
    unsubscribeFromQueries()
    if (advancedRuntime) ext?.clearRetentionTimers()
    pendingExceptionalResultSettlements.forEach((settlement) => {
      settlement.reject(new CancelledError())
    })
    pendingExceptionalResultSettlements.clear()
    deferredRefreshes.clear()
    if (getExceptionalResultSettlement[0] === readExceptionalResultSettlement) {
      getExceptionalResultSettlement[0] = () => undefined
    }

    const allHashedKeys = new Set([...observers.keys(), ...queryToRows.keys()])

    // Force cleanup all queries (explicit cleanup path)
    // This ignores hasListeners and always cleans up
    for (const hashedKey of allHashedKeys) {
      forceCleanupQuery(hashedKey)
    }

    // Unsubscribe from cache events (cleanup already happened above)
    unsubscribeQueryCache()

    releaseQueryCache(allHashedKeys)
  }

  /**
   * Unload a query subset - the subscription-based cleanup path (on-demand mode).
   *
   * Called when a live query subscription unsubscribes (via collection._sync.unloadSubset()).
   *
   * Flow:
   * 1. Receives the same predicates that were passed to loadSubset
   * 2. Computes the queryKey using generateQueryKeyFromOptions (same logic as loadSubset)
   * 3. Decrements refcount
   * 4. If refcount reaches 0:
   *    - Checks hasListeners() to detect invalidateQueries cycles
   *    - If hasListeners is true: resets refcount (TanStack Query keeping observer alive)
   *    - If hasListeners is false: calls forceCleanupQuery() to perform row-level GC
   *
   * The hasListeners() check prevents premature cleanup during invalidateQueries:
   * - invalidateQueries causes temporary unsubscribe/resubscribe
   * - During unsubscribe, our refcount drops to 0
   * - But observer.hasListeners() is still true (TanStack Query's internal listeners)
   * - We skip cleanup and reset refcount, allowing resubscribe to succeed
   *
   * Ordinary in-flight requests may continue after this observer unsubscribes and remain
   * cached by TanStack Query. A pending explicit refetch is acquisition-scoped: releasing
   * its final owner rejects that caller and unsubscribes this observer, which lets Query
   * cancel the transport when no peer observer still owns it.
   */
  const unloadSubset = (options: LoadSubsetOptions) => {
    // No observer lease exists until startup maintenance has finished.
    const pending = pendingStartupLoads.get(options)
    if (pending) {
      pending.delete(pending.values().next().value!)
      if (pending.size === 0) pendingStartupLoads.delete(options)
      return
    }
    ext!.unloadSubset(options)
  }

  const restartAfterScopedRecovery = (
    cacheRotated: Promise<void>,
  ): Promise<void> => {
    return (
      ext ?? ensureExtensions(extensionModule)
    ).restartAfterScopedRecovery(cacheRotated)
  }

  // Create deduplicated loadSubset wrapper for non-eager modes
  // This prevents redundant snapshot requests when multiple concurrent
  // live queries request overlapping or subset predicates
  const loadSubsetDedupe = isEager ? undefined : createQueryFromOpts

  // Install this listener only after synchronous admission has succeeded.
  const unsubscribeFromCollectionEvents = collection.on(
    `subscribers:change`,
    ({ subscriberCount }) => {
      if (subscriberCount > 0) {
        subscribeToQueries()
      } else if (subscriberCount === 0) {
        unsubscribeFromQueries()
      }
    },
  )

  return {
    loadSubset: advancedRuntime ? loadSubsetDedupe : undefined,
    unloadSubset: advancedRuntime && !isEager ? unloadSubset : undefined,
    restartAfterScopedRecovery:
      advancedRuntime && isOnDemand ? restartAfterScopedRecovery : undefined,
    cleanup,
  }
}
