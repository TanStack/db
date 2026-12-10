/** Native receiving path: one actual SQLite file and two independent adapters. */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserCollectionCoordinator } from '../../browser-db-sqlite-persistence/src/browser-coordinator'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { SQLiteCorePersistenceAdapter } from '../src'
import { createMetadataSQLiteDriver } from './sync-metadata-sqlite-driver'
import { recordMetadataCacheLineage } from './sync-metadata-cache-lineage-driver'
import type { MetadataLineageHost } from './sync-metadata-cache-lineage-driver'
import type { MetadataLineageHistory } from './sync-metadata-cache-lineage-oracle'

type NativeFixtureFaults = {
  afterAcquisition?: () => void
  afterRelease?: (resource: `driver` | `database` | `directory`) => void
}
/** Fault hooks run after real acquisition/release; they never supply values. */
export async function openNativeMetadataLineageHost(
  faults: NativeFixtureFaults = {},
): Promise<MetadataLineageHost> {
  const directory = mkdtempSync(join(tmpdir(), `metadata-cache-lineage-`))
  const releases: Array<() => unknown> = [
    () => {
      rmSync(directory, { recursive: true, force: true })
      faults.afterRelease?.(`directory`)
    },
  ]
  try {
    const database = new DatabaseSync(join(directory, `state.sqlite`))
    releases.unshift(() => {
      database.close()
      faults.afterRelease?.(`database`)
    })
    const native = createMetadataSQLiteDriver(database)
    releases.unshift(async () => {
      await native.dispose()
      faults.afterRelease?.(`driver`)
    })
    faults.afterAcquisition?.()
    let now = 1_000
    const options = {
      driver: native.driver,
      schemaVersion: 1,
      cacheGenerationClaimTtlMs: 1_000_000,
      now: () => now,
      sourceProgressAdmission: true,
    }
    return {
      adapters: [
        new SQLiteCorePersistenceAdapter(options),
        new SQLiteCorePersistenceAdapter(options),
      ],
      setNow: (value) => {
        now = value
      },
      createCoordinator: (adapter, _role, dbName) =>
        new BrowserCollectionCoordinator({ adapter, dbName }),
      query: (sql, params) =>
        native.driver.query<Record<string, unknown>>(sql, params),
      close: () => withOracleCleanup(() => undefined, releases),
    }
  } catch (error) {
    return withOracleCleanup(() => {
      throw error
    }, releases)
  }
}
export async function receiveNativeMetadataCacheLineage(
  history: MetadataLineageHistory,
) {
  return recordMetadataCacheLineage(history, () =>
    openNativeMetadataLineageHost(),
  )
}
