/** Native file-backed receiver, followed by two runs on a reopened SQLite file. */
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { BrowserCollectionCoordinator } from '../../browser-db-sqlite-persistence/src/browser-coordinator'
import {
  retainOracleCleanupObservation,
  withOracleCleanup,
} from '../../db/tests/oracle-cleanup'
import {
  SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY,
  SQLiteCorePersistenceAdapter,
} from '../src'
import { createMetadataSQLiteDriver } from './sync-metadata-sqlite-driver'
import { createMetadataReceivingDriver } from './sync-metadata-session-receiving-driver'
import { metadataReceivingCollectionId } from './sync-metadata-session-page-driver'
import { observeMetadataFreshRuns } from './sync-metadata-fresh-run-driver'
import { sessionGrammarPaths } from './sync-metadata-session-paths'
import { recordMetadataRecreation } from './sync-metadata-recreation-record'
import type { MetadataRecreationHistory } from './sync-metadata-recreation-history-oracle'
import type { RecreationFault } from './sync-metadata-recreation-record'

export async function receiveNativeRecreation(
  history: MetadataRecreationHistory,
  fault?: RecreationFault,
) {
  const directory = mkdtempSync(join(tmpdir(), `metadata-recreation-`))
  const filename = join(directory, `state.sqlite`)
  const resources: Array<() => unknown> = [
    () => rmSync(directory, { recursive: true, force: true }),
  ]
  let run = 0
  const open = () => {
    const database = new DatabaseSync(filename)
    let closed = false
    const close = () => {
      if (!closed) {
        closed = true
        database.close()
      }
    }
    resources.unshift(close)
    const { driver, drained, dispose } = createMetadataSQLiteDriver(database)
    resources.unshift(dispose)
    Object.defineProperty(driver, SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY, {
      value: {},
    })
    const adapters = [0, 1].map(
      () => new SQLiteCorePersistenceAdapter({ driver }),
    )
    return { adapters, drained, dispose, close }
  }
  return retainOracleCleanupObservation(async () => {
    const host = open()
    let driverReturned = false
    const dbName = `recreation-${process.pid}-${Date.now()}-${run++}`
    return recordMetadataRecreation(
      history,
      async () => {
        const driver = await createMetadataReceivingDriver(
          sessionGrammarPaths[history.path],
          history.role,
          undefined,
          {
            ...host,
            collectionId: metadataReceivingCollectionId,
            dbName,
            drained: async () => {
              await host.drained()
            },
            createCoordinator: (adapter) =>
              new BrowserCollectionCoordinator({ dbName, adapter }),
            acquired: (_name, release) =>
              resources.unshift(() => (driverReturned ? undefined : release())),
            sameValue: isDeepStrictEqual,
          },
        )
        driverReturned = true
        return driver
      },
      async () => {
        const fresh = open()
        return observeMetadataFreshRuns(
          fresh.adapters,
          sessionGrammarPaths[history.path].onDemand === true,
          async () => {
            await fresh.dispose()
            fresh.close()
          },
        )
      },
      fault,
    )
  }, [() => withOracleCleanup(() => undefined, resources)])
}
