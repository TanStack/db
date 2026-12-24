// @vitest-environment node
/** Node storage host for the shared sync metadata production recorder. */
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { BrowserCollectionCoordinator } from '../../browser-db-sqlite-persistence/src/browser-coordinator'
import {
  SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY,
  SQLiteCorePersistenceAdapter,
} from '../src'
import { createMetadataSQLiteDriver } from './sync-metadata-sqlite-driver'
import { createMetadataReceivingDriver } from './sync-metadata-session-receiving-driver'
import type {
  MetadataReceivingDriver,
  SQLiteSetupProbe,
} from './sync-metadata-session-receiving-driver'
import type { SessionGrammar } from '../../db/tests/sync-metadata-session-oracle'

export type { SQLiteSetupProbe } from './sync-metadata-session-receiving-driver'
let run = 0

export async function createSQLiteDriver(
  productionPath: SessionGrammar,
  peerLeader?: 0 | 1,
  pullSinceReloadThreshold?: number,
  setupProbe?: SQLiteSetupProbe,
  recordLifecycle = false,
): Promise<MetadataReceivingDriver> {
  const setupResources: Array<{ name: string; release: () => unknown }> = []
  const acquired = (name: string, release: () => unknown) => {
    setupResources.push({ name, release })
    setupProbe?.acquired(name, release)
  }
  try {
    const database = new DatabaseSync(`:memory:`)
    acquired(`database`, () => database.close())
    const { driver, drained, dispose } = createMetadataSQLiteDriver(database)
    acquired(`driver`, dispose)
    Object.defineProperty(driver, SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY, {
      value: {},
    })
    const adapters = [
      new SQLiteCorePersistenceAdapter({ driver, pullSinceReloadThreshold }),
      new SQLiteCorePersistenceAdapter({ driver, pullSinceReloadThreshold }),
    ]
    const dbName = `sync-metadata-receiving-${process.pid}-${run++}`
    return await createMetadataReceivingDriver(
      productionPath,
      peerLeader,
      pullSinceReloadThreshold,
      {
        adapters,
        collectionId: `metadata-items`,
        dbName,
        createCoordinator: (adapter) =>
          new BrowserCollectionCoordinator({ dbName, adapter }),
        drained: async () => {
          await drained()
        },
        dispose,
        close: () => database.close(),
        acquired,
        setupProbe,
        sameValue: isDeepStrictEqual,
        recordLifecycle,
      },
    )
  } catch (error) {
    const failures: Array<unknown> = [error]
    for (const { name, release } of [...setupResources].reverse()) {
      try {
        await release()
        setupProbe?.released(name)
      } catch (cleanupError) {
        failures.push(cleanupError)
      }
    }
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        `SQLite fixture setup and cleanup failed`,
        { cause: error },
      )
    throw error
  }
}
