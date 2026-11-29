import { CancelledError, hashKey } from '@tanstack/query-core'
import type { Query, QueryKey, QueryObserver } from '@tanstack/query-core'
import type {
  Collection,
  LoadSubsetOptions,
  SyncConfig,
  SyncPersistenceCapabilityV1,
  compileSingleRowExpression,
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

export interface QueryExtensionsContext {
  isEager: boolean
  isOnDemand: boolean
  metadata: SyncMetadata | undefined
  persistence: SyncPersistenceCapabilityV1 | null
  collection: Collection<any, any, any, any, any>
  getKey: (item: any) => string | number
  observers: Map<string, AnyObserver>
  unsubscribes: Map<string, () => void>
  queryRefCounts: Map<string, number>
  effectivePersistedGcTimes: Map<string, number>
  fetchStartGenerations: Map<string, number>
  hashToQueryKey: Map<string, QueryKey>
  errorRevisions: Map<string, number>
  fullSourceDependents: Map<string, number>
  fullSourceHash: string | undefined
  queryToRows: Map<string, Set<string | number>>
  rowToQueries: Map<string | number, Set<string>>
  retainedQueriesPendingRevalidation: Set<string>
  directWriteKeyGenerations: Map<string | number, number>
  unownedDirectWritePositions: Map<string | number, number>
  acceptedRowPositions: Map<string | number, number>
  persistedRetentionTimers: Map<string, ReturnType<typeof setTimeout>>
  acquisitionRefetches: Map<string, number>
  getQuery: (observer: AnyObserver) => AnyQuery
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
    compileSingleRowExpression: typeof compileSingleRowExpression
    getLoadSubsetDemandKey: typeof getLoadSubsetDemandKey
    makeComparator: typeof makeComparator
    toBooleanPredicate: typeof toBooleanPredicate
  }
  hooks: {
    genKey: (opts: LoadSubsetOptions) => QueryKey
    unsubPending: (hash: string) => void
    invalidateApp: (hash: string) => void
    recovered: (hash: string) => void
    cleanupOne: (hash: string) => void
    unsubAll: () => void
    subOne: (observer: AnyObserver, hash: string) => void
  }
}

function isStoredLoadSubsetOptions(value: unknown): value is LoadSubsetOptions {
  return value !== null && typeof value === `object`
}

export function createQueryExtensions(c: QueryExtensionsContext) {
  let maintenance: Promise<void> = Promise.resolve()
  const orderedPageResults = new WeakMap<
    AnyQuery,
    {
      readKey: string
      leadingValue: ReturnType<typeof compileSingleRowExpression>
      compare: (a: unknown, b: unknown) => number
      keys: string
      last: { value: unknown } | undefined
    }
  >()
  let invalidationTimer: ReturnType<typeof setTimeout> | undefined

  const runMaintenance = (task: () => Promise<void>) => {
    maintenance = maintenance.then(task, task)
    return maintenance
  }

  const cancelExpiry = (hashedQueryKey: string) => {
    const timer = c.persistedRetentionTimers.get(hashedQueryKey)
    if (timer) {
      clearTimeout(timer)
      c.persistedRetentionTimers.delete(hashedQueryKey)
    }
  }

  const loadBaseline = async (
    hashedQueryKey: string,
    incomingItemsAreEmpty = false,
  ): Promise<
    Map<string | number, { value: any; owners: Set<string> }>
  > => {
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
      c.addRowOwners(row.key, ownerSet)
      if (ownerSet.has(hashedQueryKey)) {
        baseline.set(row.key, { value: row.value, owners: ownerSet })
      }
    })
    return baseline
  }

  const cleanupPlaceholder = async (hashedQueryKey: string) => {
    if (!c.metadata) return
    const [recoveryEpoch] = c.getRecoveryState()
    const baseline = await loadBaseline(hashedQueryKey)
    const [curEpoch, curPending] = c.getRecoveryState()
    if (recoveryEpoch !== curEpoch || curPending) return
    const rowsToDelete: Array<any> = []
    c.begin()
    baseline.forEach(({ value: oldItem, owners }, rowKey) => {
      owners.delete(hashedQueryKey)
      c.setPersistedOwners(rowKey, owners)
      if (c.removeRowOwner(rowKey, hashedQueryKey)) rowsToDelete.push(oldItem)
    })
    rowsToDelete.forEach((row) => c.write({ type: `delete`, value: row }))
    c.metadata.collection.delete(
      `${QUERY_COLLECTION_GC_PREFIX}${hashedQueryKey}`,
    )
    c.commit()
    c.queryToRows.delete(hashedQueryKey)
  }

  const scheduleExpiry = (entry: PersistedQueryRetentionEntry) => {
    if (entry.mode !== `ttl`) return
    cancelExpiry(entry.queryHash)
    const delay = Math.max(0, entry.expiresAt - Date.now())
    const timer = setTimeout(() => {
      c.persistedRetentionTimers.delete(entry.queryHash)
      void runMaintenance(async () => {
        const currentEntry = c.metadata?.collection.get(
          `${QUERY_COLLECTION_GC_PREFIX}${entry.queryHash}`,
        )
        const parsed = c.parseRetention(currentEntry, entry.queryHash)
        if (parsed?.mode !== `ttl`) return
        if (parsed.expiresAt > Date.now()) return scheduleExpiry(parsed)
        await cleanupPlaceholder(entry.queryHash)
      })
    }, delay)
    c.persistedRetentionTimers.set(entry.queryHash, timer)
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
        await cleanupPlaceholder(parsed.queryHash)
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
    const next = {
      readKey:
        previous?.readKey ?? c.db.getLoadSubsetDemandKey({ where, orderBy })!,
      leadingValue:
        previous?.leadingValue ??
        c.db.compileSingleRowExpression(orderBy[0]!.expression),
      compare:
        previous?.compare ?? c.db.makeComparator(orderBy[0]!.compareOptions),
      keys: JSON.stringify(
        rows.map((row) => JSON.stringify(c.getKey(row))).sort(),
      ),
      last: undefined as { value: unknown } | undefined,
    }
    for (const row of rows) {
      const value: unknown = next.leadingValue(row)
      if (next.last === undefined || next.compare(value, next.last.value) > 0)
        next.last = { value }
    }
    orderedPageResults.set(query, next)
    if (
      invalidationTimer !== undefined ||
      c.acquisitionRefetches.has(hashedQueryKey) ||
      previous?.last === undefined
    )
      return
    const end = previous.last.value
    const endMovedEarlier =
      next.last === undefined || next.compare(next.last.value, end) < 0
    const hasLaterPage = () =>
      [...c.observers.values()].some((observer) => {
        const other = orderedPageResults.get(c.getQuery(observer))
        return (
          other !== undefined &&
          other !== next &&
          other.readKey === next.readKey &&
          (other.last === undefined || next.compare(other.last.value, end) > 0)
        )
      })
    if (endMovedEarlier || (previous.keys !== next.keys && hasLaterPage())) {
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
    const scope = c.observers.get(hashedQueryKey)?.options.meta?.loadSubsetOptions
    if (
      !isStoredLoadSubsetOptions(scope) ||
      scope.limit !== undefined ||
      scope.offset !== undefined ||
      scope.cursor !== undefined
    ) {
      return
    }
    const matches = scope.where
      ? c.db.compileSingleRowExpression(scope.where)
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
      c.effectivePersistedGcTimes.get(hashedQueryKey)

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
      c.observers.delete(hashedQueryKey)
      c.hooks.recovered(hashedQueryKey)
      if (observer?.getCurrentQuery().state.fetchStatus !== `fetching`)
        c.fetchStartGenerations.delete(hashedQueryKey)
      c.hashToQueryKey.delete(hashedQueryKey)
      c.errorRevisions.delete(hashedQueryKey)
      c.queryRefCounts.set(hashedQueryKey, 0)
      return
    }
    c.hooks.cleanupOne(hashedQueryKey)
  }

  const unloadSubset = (options: LoadSubsetOptions) => {
    const requestedHash = hashKey(c.hooks.genKey(options))
    const dependentCount = options.refetch
      ? undefined
      : c.fullSourceDependents.get(requestedHash)
    if (dependentCount !== undefined) {
      if (dependentCount === 1) c.fullSourceDependents.delete(requestedHash)
      else c.fullSourceDependents.set(requestedHash, dependentCount - 1)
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
    c.persistedRetentionTimers.forEach((timer) => clearTimeout(timer))
    c.persistedRetentionTimers.clear()
    c.finishRecovery()
    c.observers.forEach((observer, hashedQueryKey) => {
      if ((c.queryRefCounts.get(hashedQueryKey) ?? 0) > 0) {
        c.hooks.subOne(observer, hashedQueryKey)
      }
    })
  }

  return {
    runMaintenance,
    cancelExpiry,
    loadBaseline,
    consumeStartupRetention,
    recordOrderedPage,
    collectScopedDirectRows,
    cleanupIfIdle,
    unloadSubset,
    restartAfterScopedRecovery,
    clearTimers() {
      clearTimeout(invalidationTimer)
      invalidationTimer = undefined
    },
  }
}
