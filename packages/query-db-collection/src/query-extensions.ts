import { compileSingleRowExpression } from '@tanstack/db'
import { CancelledError, hashKey } from '@tanstack/query-core'
import type {
  Query,
  QueryKey,
  QueryObserver,
  QueryObserverResult,
} from '@tanstack/query-core'
import type {
  Collection,
  LoadSubsetOptions,
  SyncConfig,
  SyncPersistenceCapabilityV1,
  getLoadSubsetDemandKey,
  makeComparator,
  toBooleanPredicate,
} from '@tanstack/db'

export const QUERY_COLLECTION_GC_PREFIX = `queryCollection:gc:`

export type PersistedQueryRetentionEntry =
  | {
      queryHash: string
      mode: `until-revalidated`
    }
  | {
      queryHash: string
      mode: `ttl`
      expiresAt: number
    }

type AnyQuery = Query<any, any, any, any>
type AnyObserver = QueryObserver<Array<any>, any, Array<any>, Array<any>, any>
type SyncParams = Parameters<SyncConfig<any>[`sync`]>[0]
type SyncMetadata = NonNullable<SyncParams[`metadata`]>
type PersistedBaseline = Map<
  string | number,
  { value: any; owners: Set<string> }
>

export interface QueryExtensionsContext {
  isOnDemand: boolean
  metadata: SyncMetadata | undefined
  persistence: SyncPersistenceCapabilityV1 | null
  collection: Collection<any, any, any, any, any>
  getKey: (item: any) => string | number
  observers: Map<string, AnyObserver>
  unsubscribes: Map<string, () => void>
  queryRefCounts: Map<string, number>
  getPersistedGcTime: (key: QueryKey) => number | undefined
  fullSourceHash: string | undefined
  baseKey: QueryKey
  newObserver: (
    key: QueryKey,
    hash: string,
    opts: LoadSubsetOptions,
  ) => true | Promise<void>
  recordRetention: (hash: string, entry: unknown) => void
  validateQueryKeyPrefix: (key: QueryKey) => void
  refetchAcquisition: (
    observer: AnyObserver,
    hash: string,
    force: boolean,
  ) => Promise<void>
  waitForApplication: (observer: AnyObserver, hash: string) => Promise<void>
  getResultApplicationSettlement: (hash: string) => true | Promise<void>
  needsFreshResult: (query: AnyQuery) => boolean
  hasAppliedFullSource: (
    hash: string,
    query: AnyQuery,
    result: QueryObserverResult,
  ) => boolean
  devBuild: () => boolean
  queryToRows: Map<string, Set<string | number>>
  rowToQueries: Map<string | number, Set<string>>
  retainedQueriesPendingRevalidation: Set<string>
  directWriteKeyGenerations: Map<string | number, number>
  unownedDirectWritePositions: Map<string | number, number>
  acceptedRowPositions: Map<string | number, number>
  acquisitionRefetches: Map<string, number>
  getQuery: (observer: AnyObserver) => AnyQuery
  retireObserver: (
    hash: string,
    getRetiredQuery: () => AnyQuery | undefined,
  ) => void
  addRowOwners: (rowKey: string | number, owners: Set<string>) => void
  removeRowOwner: (rowKey: string | number, hashedQueryKey: string) => boolean
  getOwnersFromMetadata: (
    rowMetadata: unknown,
    rowKey?: string | number,
  ) => Set<string>
  getPersistedOwners: (rowKey: string | number) => Set<string>
  setPersistedOwners: (rowKey: string | number, owners: Set<string>) => void
  parseRetention: (
    value: unknown,
    expectedHash: string,
  ) => PersistedQueryRetentionEntry | undefined
  getHydratedBaseline: (hashedQueryKey: string) => Set<string | number>
  begin: SyncParams[`begin`]
  write: SyncParams[`write`]
  commit: SyncParams[`commit`]
  invalidateLoadedSubsets: () => void
  isSessionActive: () => boolean
  getRecoveryState: () => [number, boolean]
  beginRecovery: () => number
  finishRecovery: () => void
  db: {
    getLoadSubsetDemandKey: typeof getLoadSubsetDemandKey
    makeComparator: typeof makeComparator
    toBooleanPredicate: typeof toBooleanPredicate
  }
  hooks: {
    genKey: (opts: LoadSubsetOptions) => QueryKey
    unsubPending: (hash: string) => void
    invalidateApp: (hash: string) => void
    cleanupOne: (hash: string) => void
    unsubAll: () => void
    subOne: (observer: AnyObserver, hash: string) => void
  }
}

function isStoredLoadSubsetOptions(value: unknown): value is LoadSubsetOptions {
  return value !== null && typeof value === `object`
}

export function createQueryExtensions(c: QueryExtensionsContext) {
  // Keep an existing demand on its full-source observer until its last release.
  const fullSourceDependents = new Map<string, number>()
  const sharesFullSource = (
    options: LoadSubsetOptions,
    requestedHash: string,
    retainedRequestedEntry: unknown,
  ) => {
    const fullHash = c.fullSourceHash
    const fullObserver =
      fullHash === undefined ? undefined : c.observers.get(fullHash)
    const hasDependent = fullSourceDependents.has(requestedHash)
    if (hasDependent && fullObserver === undefined) {
      throw new Error(
        c.devBuild() && process.env.NODE_ENV !== `production`
          ? `A full-source dependent lost its Query observer`
          : `MissingQueryObserver`,
      )
    }
    if (options.refetch || fullHash === undefined || fullHash === requestedHash)
      return false
    // A refetch can create an exact observer without transferring existing
    // acquisitions away from the full-source observer.
    if (hasDependent) return true
    if (
      fullObserver === undefined ||
      c.parseRetention(retainedRequestedEntry, requestedHash) !== undefined ||
      c.observers.has(requestedHash) ||
      (c.queryRefCounts.get(fullHash) ?? 0) <= 0
    ) {
      return false
    }
    const query = fullObserver.getCurrentQuery()
    const result = fullObserver.getCurrentResult()
    return (
      result.isSuccess &&
      query.state.fetchStatus === `idle` &&
      c.hasAppliedFullSource(fullHash, query, result)
    )
  }

  const acquireSubset = (options: LoadSubsetOptions): true | Promise<void> => {
    const requestedKey = c.hooks.genKey(options)
    const requestedHash = hashKey(requestedKey)
    const retained = c.metadata?.collection.get(
      `${QUERY_COLLECTION_GC_PREFIX}${requestedHash}`,
    )
    const shares = sharesFullSource(options, requestedHash, retained)
    const key = shares ? c.baseKey : requestedKey
    const hash = shares ? c.fullSourceHash! : requestedHash
    c.recordRetention(
      hash,
      shares
        ? c.metadata?.collection.get(`${QUERY_COLLECTION_GC_PREFIX}${hash}`)
        : retained,
    )
    const observer = c.observers.get(hash)
    if (!observer) return c.newObserver(key, hash, options)

    c.validateQueryKeyPrefix(key)
    c.queryRefCounts.set(hash, (c.queryRefCounts.get(hash) || 0) + 1)
    if (shares) {
      fullSourceDependents.set(
        requestedHash,
        (fullSourceDependents.get(requestedHash) ?? 0) + 1,
      )
    }

    const result = observer.getCurrentResult()
    const force = options.refetch === true
    if (force || c.needsFreshResult(c.getQuery(observer)))
      return c.refetchAcquisition(observer, hash, force)
    if (result.isSuccess && !c.collection.deferDataRefresh)
      return c.getResultApplicationSettlement(hash)
    if (result.isError && !result.isFetching)
      return Promise.reject(result.error)
    return c.waitForApplication(observer, hash)
  }

  let maintenance: Promise<void> = Promise.resolve()
  type OrderedPageResult = {
    readKey: string
    // Key membership and the full order values of the last row are
    // independent of extraction order. No last row means an empty page.
    keys: string
    last?: Array<unknown>
  }
  const orderedPageResults = new WeakMap<AnyQuery, OrderedPageResult>()
  const effectivePersistedGcTimes = new Map<string, number>()
  const persistedRetentionTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >()
  let invalidationTimer: ReturnType<typeof setTimeout> | undefined

  const runMaintenance = (task: () => Promise<void>) => {
    maintenance = maintenance.then(task, task)
    return maintenance
  }

  const clearRetentionTimers = () => {
    persistedRetentionTimers.forEach((timer) => clearTimeout(timer))
    persistedRetentionTimers.clear()
  }

  const cancelExpiry = (hashedQueryKey: string) => {
    const timer = persistedRetentionTimers.get(hashedQueryKey)
    if (timer) {
      clearTimeout(timer)
      persistedRetentionTimers.delete(hashedQueryKey)
    }
  }

  const loadBaseline = async (
    hashedQueryKey: string,
    incomingItemsAreEmpty = false,
    installOwners = true,
  ): Promise<Map<string | number, { value: any; owners: Set<string> }>> => {
    const [recoveryEpoch] = c.getRecoveryState()
    const knownRows = c.queryToRows.get(hashedQueryKey)
    if (
      knownRows &&
      (knownRows.size > 0 || incomingItemsAreEmpty) &&
      Array.from(knownRows).every((rowKey) => c.collection.has(rowKey))
    ) {
      const baseline = new Map<
        string | number,
        { value: any; owners: Set<string> }
      >()
      knownRows.forEach((rowKey) => {
        const value = c.collection.get(rowKey)
        const owners = c.rowToQueries.get(rowKey)
        if (value && owners) {
          baseline.set(rowKey, { value, owners: new Set(owners) })
        }
      })
      return baseline
    }

    const scanPersisted = c.persistence?.scanPersistedRows
    if (!scanPersisted) {
      const baseline = new Map<
        string | number,
        { value: any; owners: Set<string> }
      >()
      c.getHydratedBaseline(hashedQueryKey).forEach((rowKey) => {
        const value = c.collection.get(rowKey)
        const owners = c.rowToQueries.get(rowKey)
        if (value && owners) {
          baseline.set(rowKey, { value, owners: new Set(owners) })
        }
      })
      return baseline
    }

    const baseline = new Map<
      string | number,
      { value: any; owners: Set<string> }
    >()
    const scannedRows = await scanPersisted()
    const [curEpoch, curPending] = c.getRecoveryState()
    if (recoveryEpoch !== curEpoch || curPending) return baseline

    const scannedOwners = scannedRows.map((row) =>
      c.getOwnersFromMetadata(row.metadata, row.key),
    )
    scannedRows.forEach((row, index) => {
      const ownerSet = scannedOwners[index]!
      if (ownerSet.size === 0) return
      if (installOwners) c.addRowOwners(row.key, ownerSet)
      if (ownerSet.has(hashedQueryKey)) {
        baseline.set(row.key, { value: row.value, owners: ownerSet })
      }
    })
    return baseline
  }

  const reconcileResult = async (
    hash: string,
    empty: boolean,
    prepare: () => {
      apply: (baseline: PersistedBaseline | undefined) => true | Promise<void>
      record: () => void
    },
  ) => {
    let baseline: PersistedBaseline | undefined
    // Eager restore already owns the complete row read and its key evidence.
    // Await its acceptance before diffing rather than scanning it again.
    if (!c.isOnDemand && !c.retainedQueriesPendingRevalidation.has(hash))
      await c.persistence?.hydrateBaseline()
    else baseline = await loadBaseline(hash, empty)
    const { apply, record } = prepare()
    await apply(baseline)
    record()
  }

  const cleanupPlaceholder = async ({
    queryHash: hashedQueryKey,
    expiresAt,
  }: Extract<PersistedQueryRetentionEntry, { mode: `ttl` }>) => {
    if (!c.metadata) return
    const [recoveryEpoch] = c.getRecoveryState()
    const baseline = await loadBaseline(hashedQueryKey, false, false)
    const [curEpoch, curPending] = c.getRecoveryState()
    const retentionKey = `${QUERY_COLLECTION_GC_PREFIX}${hashedQueryKey}`
    const current = c.parseRetention(
      c.metadata.collection.get(retentionKey),
      hashedQueryKey,
    )
    // A result can apply or another release can establish fresh expiry while
    // the read is held. Its entry and owner metadata have current authority.
    if (
      !c.isSessionActive() ||
      recoveryEpoch !== curEpoch ||
      curPending ||
      current?.mode !== `ttl` ||
      current.expiresAt !== expiresAt
    )
      return
    const rowsToDelete: Array<any> = []
    c.begin()
    baseline.forEach(({ value: oldItem, owners }, rowKey) => {
      const currentOwners = new Set([
        ...owners,
        ...c.getPersistedOwners(rowKey),
      ])
      c.addRowOwners(rowKey, currentOwners)
      currentOwners.delete(hashedQueryKey)
      c.setPersistedOwners(rowKey, currentOwners)
      if (c.removeRowOwner(rowKey, hashedQueryKey)) rowsToDelete.push(oldItem)
    })
    rowsToDelete.forEach((row) => c.write({ type: `delete`, value: row }))
    c.metadata.collection.delete(retentionKey)
    c.commit()
    c.queryToRows.delete(hashedQueryKey)
  }

  const scheduleExpiry = (entry: PersistedQueryRetentionEntry) => {
    if (entry.mode !== `ttl`) return
    cancelExpiry(entry.queryHash)
    const delay = Math.max(0, entry.expiresAt - Date.now())
    const timer = setTimeout(() => {
      persistedRetentionTimers.delete(entry.queryHash)
      void runMaintenance(async () => {
        const currentEntry = c.metadata?.collection.get(
          `${QUERY_COLLECTION_GC_PREFIX}${entry.queryHash}`,
        )
        const parsed = c.parseRetention(currentEntry, entry.queryHash)
        if (parsed?.mode !== `ttl`) return
        if (parsed.expiresAt > Date.now()) return scheduleExpiry(parsed)
        await cleanupPlaceholder(parsed)
      })
    }, delay)
    persistedRetentionTimers.set(entry.queryHash, timer)
  }

  const consumeStartupRetention = async () => {
    if (!c.metadata) return
    const entries = c.metadata.collection.list(QUERY_COLLECTION_GC_PREFIX)
    const now = Date.now()
    for (const { key, value } of entries) {
      const hashedQueryKey = key.slice(QUERY_COLLECTION_GC_PREFIX.length)
      const parsed = c.parseRetention(value, hashedQueryKey)
      if (!parsed) continue
      if (parsed.mode === `ttl` && parsed.expiresAt <= now) {
        await cleanupPlaceholder(parsed)
      } else if (parsed.mode === `ttl`) {
        scheduleExpiry(parsed)
      }
    }
  }

  const recordOrderedPage = (
    query: AnyQuery,
    hashedQueryKey: string,
    rows: Array<Record<string, unknown>>,
  ) => {
    if (!c.isOnDemand) return
    const options = query.meta?.loadSubsetOptions
    if (!isStoredLoadSubsetOptions(options) || !options.orderBy?.length) return
    const previous = orderedPageResults.get(query)
    const { where, orderBy } = options
    const order = orderBy.map(({ expression, compareOptions }) => ({
      value: compileSingleRowExpression(expression),
      compare: c.db.makeComparator(compareOptions),
    }))
    const compare = (a: Array<unknown>, b: Array<unknown>) =>
      order.reduce(
        (result, term, index) => result || term.compare(a[index], b[index]),
        0,
      )
    const next: OrderedPageResult = {
      readKey:
        previous?.readKey ?? c.db.getLoadSubsetDemandKey({ where, orderBy })!,
      keys: JSON.stringify(
        rows
          .map((row) => {
            const key = c.getKey(row)
            return `${typeof key}:${String(key)}`
          })
          .sort(),
      ),
    }
    for (const row of rows) {
      const values = order.map(({ value }) => value(row))
      const last = next.last
      // Every authored term matters: a secondary-column change can move
      // the endpoint while its leading value stays equal. Within the
      // supported homogeneous column domains, tied tuples are interchangeable.
      if (last === undefined || compare(values, last) > 0) next.last = values
    }
    orderedPageResults.set(query, next)
    if (
      invalidationTimer !== undefined ||
      c.acquisitionRefetches.has(hashedQueryKey) ||
      previous === undefined
    )
      return
    // Another page with the same predicate and order ends deeper in the
    // order. An empty page counts: it continues from an earlier page's end.
    const hasLaterPage = (end: Array<unknown>) =>
      [...c.observers.values()].some((observer) => {
        const other = orderedPageResults.get(c.getQuery(observer))
        return (
          other !== undefined &&
          other !== next &&
          other.readKey === next.readKey &&
          (other.last === undefined || compare(other.last, end) > 0)
        )
      })
    // One report per queued burst, after the establishing writes are accepted.
    // An empty page gaining an endpoint needs its leading tie acquired too.
    const end = previous.last
    const needsRepair =
      end === undefined
        ? next.last !== undefined
        : next.last === undefined ||
          compare(next.last, end) < 0 ||
          (previous.keys !== next.keys && hasLaterPage(end))
    if (needsRepair) {
      invalidationTimer = setTimeout(() => {
        invalidationTimer = undefined
        if (c.isSessionActive()) c.invalidateLoadedSubsets()
      }, 0)
    }
  }

  const collectScopedDirectRows = (
    hashedQueryKey: string,
    currentSyncedItems: Map<string | number, any>,
    cachedRemoteFetchStart: number,
    previouslyOwnedRows: Set<string | number>,
  ) => {
    const scope =
      c.observers.get(hashedQueryKey)?.options.meta?.loadSubsetOptions
    if (
      !isStoredLoadSubsetOptions(scope) ||
      scope.limit !== undefined ||
      scope.offset !== undefined ||
      scope.cursor !== undefined
    ) {
      return
    }
    const matches = scope.where
      ? compileSingleRowExpression(scope.where)
      : undefined
    const hasScan = c.persistence?.scanPersistedRows !== undefined
    currentSyncedItems.forEach((row, key) => {
      const directPosition = c.unownedDirectWritePositions.get(key)
      if (
        directPosition === undefined
          ? !hasScan || c.getPersistedOwners(key).size > 0
          : cachedRemoteFetchStart <= directPosition
      )
        return
      try {
        if (matches && !c.db.toBooleanPredicate(matches(row))) return
      } catch {
        return
      }
      previouslyOwnedRows.add(key)
    })
  }

  const cleanupIfIdle = (hashedQueryKey: string) => {
    const refcount = c.queryRefCounts.get(hashedQueryKey) || 0
    const observer = c.observers.get(hashedQueryKey)
    const effectivePersistedGcTime =
      effectivePersistedGcTimes.get(hashedQueryKey)

    if (refcount <= 0) {
      c.unsubscribes.get(hashedQueryKey)?.()
      c.unsubscribes.delete(hashedQueryKey)
      c.hooks.unsubPending(hashedQueryKey)
    }
    if (refcount > 0) return
    if (observer?.hasListeners()) {
      c.queryRefCounts.set(hashedQueryKey, 0)
      return
    }
    if (
      effectivePersistedGcTime !== undefined &&
      c.metadata &&
      c.persistence?.scanPersistedRows
    ) {
      c.hooks.invalidateApp(hashedQueryKey)
      c.begin()
      c.metadata.collection.set(
        `${QUERY_COLLECTION_GC_PREFIX}${hashedQueryKey}`,
        {
          queryHash: hashedQueryKey,
          mode:
            effectivePersistedGcTime === Number.POSITIVE_INFINITY
              ? `until-revalidated`
              : `ttl`,
          ...(effectivePersistedGcTime === Number.POSITIVE_INFINITY
            ? {}
            : { expiresAt: Date.now() + effectivePersistedGcTime }),
        },
      )
      c.commit()
      if (effectivePersistedGcTime !== Number.POSITIVE_INFINITY) {
        scheduleExpiry({
          queryHash: hashedQueryKey,
          mode: `ttl`,
          expiresAt: Date.now() + effectivePersistedGcTime,
        })
      }
      c.unsubscribes.get(hashedQueryKey)?.()
      c.unsubscribes.delete(hashedQueryKey)
      c.retireObserver(hashedQueryKey, () => observer?.getCurrentQuery())
      c.queryRefCounts.set(hashedQueryKey, 0)
      return
    }
    c.hooks.cleanupOne(hashedQueryKey)
  }

  const unloadSubset = (options: LoadSubsetOptions) => {
    const requestedHash = hashKey(c.hooks.genKey(options))
    const dependentCount = options.refetch
      ? undefined
      : fullSourceDependents.get(requestedHash)
    if (dependentCount !== undefined) {
      if (dependentCount === 1) fullSourceDependents.delete(requestedHash)
      else fullSourceDependents.set(requestedHash, dependentCount - 1)
    }
    const hashedQueryKey =
      dependentCount === undefined ? requestedHash : c.fullSourceHash!

    const newCount = (c.queryRefCounts.get(hashedQueryKey) || 0) - 1
    if (newCount <= 0) {
      c.queryRefCounts.set(hashedQueryKey, 0)
      cleanupIfIdle(hashedQueryKey)
    } else {
      c.queryRefCounts.set(hashedQueryKey, newCount)
    }
  }

  const restartAfterScopedRecovery = async (
    cacheRotated: Promise<void>,
  ): Promise<void> => {
    const recoveryEpoch = c.beginRecovery()
    c.hooks.unsubAll()
    for (const hashedQueryKey of c.observers.keys()) {
      c.hooks.unsubPending(hashedQueryKey)
      c.hooks.invalidateApp(hashedQueryKey)
    }

    await cacheRotated
    if (!c.isSessionActive()) throw new CancelledError()
    const [curEpoch] = c.getRecoveryState()
    if (recoveryEpoch !== curEpoch) return

    c.queryToRows.clear()
    c.rowToQueries.clear()
    c.retainedQueriesPendingRevalidation.clear()
    c.directWriteKeyGenerations.clear()
    c.unownedDirectWritePositions.clear()
    c.acceptedRowPositions.clear()
    clearRetentionTimers()
    c.finishRecovery()
    c.observers.forEach((observer, hashedQueryKey) => {
      if ((c.queryRefCounts.get(hashedQueryKey) ?? 0) > 0) {
        c.hooks.subOne(observer, hashedQueryKey)
      }
    })
  }

  return {
    acquireSubset,
    hasFullSourceDependents(hash: string) {
      return hash === c.fullSourceHash && fullSourceDependents.size > 0
    },
    recordGcTime(hash: string, key: QueryKey) {
      const duration = c.getPersistedGcTime(key)
      if (duration === undefined) effectivePersistedGcTimes.delete(hash)
      else effectivePersistedGcTimes.set(hash, duration)
    },
    forgetGcTime(hash: string) {
      effectivePersistedGcTimes.delete(hash)
    },
    runMaintenance,
    cancelExpiry,
    clearRetentionTimers,
    reconcileResult,
    consumeStartupRetention,
    recordOrderedPage,
    collectScopedDirectRows,
    cleanupIfIdle,
    unloadSubset,
    restartAfterScopedRecovery,
    clearOnDemandState() {
      fullSourceDependents.clear()
      clearTimeout(invalidationTimer)
      invalidationTimer = undefined
    },
  }
}
