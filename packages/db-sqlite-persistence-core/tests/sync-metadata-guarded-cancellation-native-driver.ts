/** File-backed native receiver; fresh Collections use a reopened connection. */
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
import { runGuardedCancellation } from './sync-metadata-guarded-cancellation-driver'
import type { CancellationHistory } from './sync-metadata-guarded-cancellation-oracle'

export async function receiveNativeGuardedCancellation(
  history: CancellationHistory,
) {
  const directory = mkdtempSync(join(tmpdir(), `metadata-cancellation-`))
  const filename = join(directory, `state.sqlite`)
  const resources: Array<() => unknown> = [
    () => rmSync(directory, { recursive: true, force: true }),
  ]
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
      () =>
        new SQLiteCorePersistenceAdapter({
          driver,
          sourceProgressAdmission: true,
        }),
    )
    return { adapters, drained, dispose, close }
  }
  return retainOracleCleanupObservation(async () => {
    const host = open()
    let returned = false
    const dbName = `metadata-cancellation-${process.pid}-${Date.now()}-${Math.random()}`
    return runGuardedCancellation(
      history,
      async () => {
        const driver = await createMetadataReceivingDriver(
          sessionGrammarPaths[history.path],
          history.role,
          undefined,
          {
            ...host,
            drained: async () => {
              await host.drained()
            },
            collectionId: metadataReceivingCollectionId,
            dbName,
            createCoordinator: (adapter) =>
              new BrowserCollectionCoordinator({ dbName, adapter }),
            acquired: (_name, release) =>
              resources.unshift(() => (returned ? undefined : release())),
            sameValue: isDeepStrictEqual,
          },
        )
        returned = true
        return driver
      },
      async () => {
        const fresh = open()
        return observeMetadataFreshRuns(
          fresh.adapters,
          history.path === `on-demand`,
          async () => {
            await fresh.dispose()
            fresh.close()
          },
        )
      },
    )
  }, [() => withOracleCleanup(() => undefined, resources)])
}
