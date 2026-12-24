import {
  DEFAULT_APPLIED_TX_PRUNE_MAX_AGE_SECONDS,
  DEFAULT_APPLIED_TX_PRUNE_MAX_ROWS,
  SingleProcessCoordinator,
  createSQLiteCorePersistenceAdapter,
} from '@tanstack/db-sqlite-persistence-core'
import { BrowserCollectionCoordinator } from './browser-coordinator'
import { BrowserWASQLiteDriver } from './wa-sqlite-driver'
import type {
  PersistedCollectionCoordinator,
  PersistedCollectionMode,
  PersistedCollectionPersistence,
  SQLiteCoreAdapterOptions,
  SQLiteDriver,
} from '@tanstack/db-sqlite-persistence-core'
import type { BrowserWASQLiteDatabase } from './wa-sqlite-driver'

export type { BrowserWASQLiteDatabase } from './wa-sqlite-driver'

type BrowserSQLiteCoreSchemaMismatchPolicy =
  `sync-present-reset` | `sync-absent-error` | `reset`

export type BrowserWASQLiteSchemaMismatchPolicy =
  BrowserSQLiteCoreSchemaMismatchPolicy | `throw`

export type BrowserWASQLitePersistenceOptions = Omit<
  SQLiteCoreAdapterOptions,
  `driver` | `schemaVersion` | `schemaMismatchPolicy`
> & {
  database: BrowserWASQLiteDatabase
  coordinator?: PersistedCollectionCoordinator
  schemaMismatchPolicy?: BrowserWASQLiteSchemaMismatchPolicy
}

function normalizeSchemaMismatchPolicy(
  policy: BrowserWASQLiteSchemaMismatchPolicy,
): BrowserSQLiteCoreSchemaMismatchPolicy {
  if (policy === `throw`) {
    return `sync-absent-error`
  }

  return policy
}

function resolveSchemaMismatchPolicy(
  explicitPolicy: BrowserWASQLiteSchemaMismatchPolicy | undefined,
  mode: PersistedCollectionMode,
): BrowserSQLiteCoreSchemaMismatchPolicy {
  if (explicitPolicy) {
    return normalizeSchemaMismatchPolicy(explicitPolicy)
  }

  return mode === `sync-present` ? `sync-present-reset` : `sync-absent-error`
}

function createAdapterCacheKey(
  schemaMismatchPolicy: BrowserSQLiteCoreSchemaMismatchPolicy,
  schemaVersion: number | undefined,
): string {
  const schemaVersionKey =
    schemaVersion === undefined ? `schema:default` : `schema:${schemaVersion}`
  return `${schemaMismatchPolicy}|${schemaVersionKey}`
}

function createInternalSQLiteDriver(
  options: BrowserWASQLitePersistenceOptions,
): SQLiteDriver {
  return new BrowserWASQLiteDriver({
    database: options.database,
  })
}

function resolveAdapterBaseOptions(
  options: BrowserWASQLitePersistenceOptions,
): Omit<
  SQLiteCoreAdapterOptions,
  `driver` | `schemaVersion` | `schemaMismatchPolicy`
> {
  return {
    appliedTxPruneMaxRows:
      options.appliedTxPruneMaxRows ?? DEFAULT_APPLIED_TX_PRUNE_MAX_ROWS,
    appliedTxPruneMaxAgeSeconds:
      options.appliedTxPruneMaxAgeSeconds ??
      DEFAULT_APPLIED_TX_PRUNE_MAX_AGE_SECONDS,
    pullSinceReloadThreshold: options.pullSinceReloadThreshold,
    cacheGenerationClaimTtlMs: options.cacheGenerationClaimTtlMs,
    now: options.now,
  }
}

/**
 * Creates a shared browser wa-sqlite persistence instance that can be reused by
 * many collections on the same database. This is single-tab wiring using
 * SingleProcessCoordinator semantics (no election required).
 */
export function createBrowserWASQLitePersistence(
  options: BrowserWASQLitePersistenceOptions,
): PersistedCollectionPersistence {
  const { coordinator, schemaMismatchPolicy } = options
  const driver = createInternalSQLiteDriver(options)
  const adapterBaseOptions = resolveAdapterBaseOptions(options)
  const resolvedCoordinator = coordinator ?? new SingleProcessCoordinator()
  const adapterCache = new Map<
    string,
    ReturnType<typeof createSQLiteCorePersistenceAdapter>
  >()

  const getAdapterForCollection = (
    mode: PersistedCollectionMode,
    schemaVersion: number | undefined,
  ) => {
    const resolvedSchemaMismatchPolicy = resolveSchemaMismatchPolicy(
      schemaMismatchPolicy,
      mode,
    )
    const cacheKey = createAdapterCacheKey(
      resolvedSchemaMismatchPolicy,
      schemaVersion,
    )
    const cachedAdapter = adapterCache.get(cacheKey)
    if (cachedAdapter) {
      return cachedAdapter
    }

    const adapter = createSQLiteCorePersistenceAdapter({
      ...adapterBaseOptions,
      driver,
      sourceProgressAdmission:
        resolvedCoordinator instanceof BrowserCollectionCoordinator,
      schemaMismatchPolicy: resolvedSchemaMismatchPolicy,
      ...(schemaVersion === undefined ? {} : { schemaVersion }),
    })
    adapterCache.set(cacheKey, adapter)
    return adapter
  }

  const createCollectionPersistence = (
    collectionId: string | undefined,
    mode: PersistedCollectionMode,
    schemaVersion: number | undefined,
  ): PersistedCollectionPersistence => {
    const adapter = getAdapterForCollection(mode, schemaVersion)
    if (resolvedCoordinator instanceof BrowserCollectionCoordinator) {
      if (collectionId === undefined) {
        resolvedCoordinator.setAdapter(adapter)
      } else {
        resolvedCoordinator.setAdapterForCollection(collectionId, adapter)
      }
    }
    return {
      adapter,
      coordinator: resolvedCoordinator,
    }
  }

  const defaultPersistence = createCollectionPersistence(
    undefined,
    `sync-absent`,
    undefined,
  )
  if (resolvedCoordinator instanceof BrowserCollectionCoordinator) {
    resolvedCoordinator.setAdapter(defaultPersistence.adapter)
  }

  return {
    ...defaultPersistence,
    resolvePersistenceForCollection: ({ collectionId, mode, schemaVersion }) =>
      createCollectionPersistence(collectionId, mode, schemaVersion),
    resolvePersistenceForMode: (mode) =>
      createCollectionPersistence(undefined, mode, undefined),
  }
}
