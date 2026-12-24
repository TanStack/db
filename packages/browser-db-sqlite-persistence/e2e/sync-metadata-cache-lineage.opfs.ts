/** Actual OPFS worker; both adapters and the runtime use the same test clock. */
import { SQLiteCorePersistenceAdapter } from '@tanstack/db-sqlite-persistence-core'
import { openBrowserWASQLiteOPFSDatabase } from '../src/opfs-database'
import { BrowserWASQLiteDriver } from '../src/wa-sqlite-driver'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { recordMetadataCacheLineage } from '../../db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-driver'
import type { MetadataLineageHost } from '../../db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-driver'
import type { MetadataLineageHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-oracle'

async function runMetadataCacheLineageOPFS(history: MetadataLineageHistory) {
  return recordMetadataCacheLineage(
    history,
    async (): Promise<MetadataLineageHost> => {
      const database = await openBrowserWASQLiteOPFSDatabase({
        databaseName: `metadata-cache-lineage.sqlite`,
      })
      try {
        const driver = new BrowserWASQLiteDriver({ database })
        let now = 1_000
        const options = {
          driver,
          schemaVersion: 1,
          now: () => now,
          cacheGenerationClaimTtlMs: 1_000_000,
          sourceProgressAdmission: true,
        }
        return {
          adapters: [
            new SQLiteCorePersistenceAdapter(options),
            new SQLiteCorePersistenceAdapter(options),
          ] as const,
          setNow: (value: number) => {
            now = value
          },
          createCoordinator: (adapter, _role, dbName) =>
            new BrowserCollectionCoordinator({ adapter, dbName }),
          query: (sql: string, params?: ReadonlyArray<unknown>) =>
            driver.query<Record<string, unknown>>(sql, params),
          close: () => database.close?.(),
        }
      } catch (error) {
        try {
          await database.close?.()
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            `lineage OPFS setup and close failed`,
            { cause: error },
          )
        }
        throw error
      }
    },
  )
}
declare global {
  interface Window {
    runMetadataCacheLineageOPFS: typeof runMetadataCacheLineageOPFS
  }
}
window.runMetadataCacheLineageOPFS = runMetadataCacheLineageOPFS
