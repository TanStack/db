/** Two actual fresh sync runs read an existing cache without authoring a seed. */
import { DbClient, collectionOptions, whenSyncAccepted } from '@tanstack/db'
import { captureMetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import { createDeferred } from '../../db/src/deferred'
import { BrowserCollectionCoordinator } from '../../browser-db-sqlite-persistence/src/browser-coordinator'
import { absentMarker } from '../../db/tests/sync-metadata-session-oracle'
import {
  retainOracleCleanupObservation,
  withOracleCleanup,
} from '../../db/tests/oracle-cleanup'
import { persistedCollectionOptions } from '../src'
import { metadataReceivingCollectionId } from './sync-metadata-session-page-driver'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import type { SyncConfig } from '@tanstack/db'
import type { PersistenceAdapter } from '../src'
import type { MetadataReceivingCoordinator } from './sync-metadata-session-receiving-driver'

type Row = { id: number; v: unknown }
type Actions = Parameters<SyncConfig<Row, number>[`sync`]>[0]
export async function observeMetadataFreshRuns(
  adapters: ReadonlyArray<PersistenceAdapter>,
  onDemand: boolean,
  close: () => Promise<void>,
  createCoordinator = (
    adapter: PersistenceAdapter,
    dbName: string,
  ): MetadataReceivingCoordinator =>
    new BrowserCollectionCoordinator({ dbName, adapter }),
) {
  const resources: Array<() => unknown> = [close]
  const cleanupDiagnostics: Array<MetadataDiagnosticError> = []
  return retainOracleCleanupObservation(async () => {
    const dbName = `metadata-fresh-${Date.now()}-${Math.random()}`
    const sources: Array<Actions> = []
    const entered = adapters.map(() => createDeferred<void>())
    const collections = adapters.map((adapter, index) => {
      const coordinator = createCoordinator(adapter, dbName)
      resources.unshift(() => coordinator.dispose())
      const client = new DbClient()
      const collection = client.collection(
        collectionOptions(
          persistedCollectionOptions<Row, number>({
            id: metadataReceivingCollectionId,
            getKey: (row) => row.id,
            ...(onDemand ? { syncMode: `on-demand` as const } : {}),
            sync: {
              sync: (actions) => {
                sources[index] = actions
                entered[index]!.resolve()
                actions.begin()
                actions.commit()
                actions.markReady()
                return onDemand ? { loadSubset: () => true } : undefined
              },
            },
            persistence: { adapter, coordinator },
          }),
        ),
      )
      resources.unshift(() => collection.cleanup())
      return collection
    })
    for (const collection of collections) collection.startSyncImmediate()
    await Promise.all(entered.map(({ promise }) => promise))
    const demands = collections.map(() => ({}))
    if (onDemand)
      await Promise.all(
        collections.map((collection, index) =>
          collection._sync.loadSubset(demands[index]!),
        ),
      )
    else
      await Promise.all(collections.map((collection) => collection.preload()))
    for (const source of sources) {
      source.begin()
      await whenSyncAccepted(source.commit())
    }
    const read = (value: unknown) =>
      value === undefined ? absentMarker : value
    const replicas = collections.map((collection, index) => ({
      rows: Object.fromEntries(
        [1, 2].map((key) => [key, read(collection.base.get(key))]),
      ),
      rowMetadata: Object.fromEntries(
        [1, 2].map((key) => [
          key,
          read(sources[index]!.metadata!.row.get(key)),
        ]),
      ),
    }))
    if (onDemand)
      for (const [index, collection] of collections.entries())
        collection._sync.unloadSubset(demands[index]!)
    const sourceCursors = sources.map((source) =>
      read(source.metadata!.collection.get(`cursor`)),
    )
    return {
      replicas,
      sourceCursors,
      cleanupErrors: [] as Array<string>,
      cleanupDiagnostics,
    }
  }, [
    () =>
      withOracleCleanup(
        () => undefined,
        resources.map((release) => async () => {
          try {
            await release()
          } catch (error) {
            cleanupDiagnostics.push(captureMetadataDiagnosticError(error))
            throw error
          }
        }),
      ),
  ])
}
