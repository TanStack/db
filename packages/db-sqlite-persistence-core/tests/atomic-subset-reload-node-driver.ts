/** Native Node resources for the shared atomic reload receiving loop. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { SQLiteCorePersistenceAdapter } from '../src'
import { createSerializedNodeSqliteDriver } from './helpers/node-sqlite-driver'
import { runAtomicSubsetReload } from './atomic-subset-reload-driver'
import type { AtomicReloadHistory } from './atomic-subset-reload-oracle'

// Register each resource immediately after acquisition. The cleanup guard
// snapshots this growing list even when a later construction step refuses.
export async function runNodeAtomicSubsetReload(
  history: AtomicReloadHistory,
  dependencies: {
    createDirectory?: () => string
    removeDirectory?: (directory: string) => void
    openDatabase?: (filename: string) => DatabaseSync
    createAdapter?: (database: DatabaseSync) => SQLiteCorePersistenceAdapter
  } = {},
) {
  const directory =
    dependencies.createDirectory?.() ??
    mkdtempSync(join(tmpdir(), `atomic-subset-reload-`))
  const filename = join(directory, `shared.sqlite`)
  const open =
    dependencies.openDatabase ?? ((path: string) => new DatabaseSync(path))
  const databases: Array<DatabaseSync> = []
  const adapters: Array<SQLiteCorePersistenceAdapter> = []
  const cleanups: Array<() => unknown> = [
    () =>
      dependencies.removeDirectory
        ? dependencies.removeDirectory(directory)
        : rmSync(directory, { recursive: true, force: true }),
  ]
  return retainOracleCleanupObservation(async () => {
    for (let index = 0; index < 2; index++) {
      const database = open(filename)
      databases.push(database)
      cleanups.unshift(() => database.close())
      adapters.push(
        dependencies.createAdapter?.(database) ??
          new SQLiteCorePersistenceAdapter({
            driver: createSerializedNodeSqliteDriver(database),
            schemaVersion: 1,
            pullSinceReloadThreshold: 0,
          }),
      )
    }
    return runAtomicSubsetReload(history, {
      reader: adapters[0]!,
      peer: adapters[1]!,
      collectionId: `atomic-subset-reload`,
      reset: async (target) => {
        for (const schemaVersion of [2, 1]) {
          const adapter = new SQLiteCorePersistenceAdapter({
            driver: createSerializedNodeSqliteDriver(databases[1]!),
            schemaVersion,
            schemaMismatchPolicy: `reset`,
          })
          await adapter.loadResumeSnapshot(target, { includeRows: false })
        }
      },
    })
  }, cleanups)
}
