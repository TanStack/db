/** Real Chromium SQLite handles for the shared atomic reload driver. */
import { SQLiteCorePersistenceAdapter } from '@tanstack/db-sqlite-persistence-core'
import { runAtomicSubsetReload } from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-driver'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { openBrowserWASQLiteOPFSDatabase } from '../src/opfs-database'
import { BrowserWASQLiteDriver } from '../src/wa-sqlite-driver'
import type { AtomicReloadHistory } from '../../db-sqlite-persistence-core/tests/atomic-subset-reload-oracle'

async function runAtomicSubsetReloadOPFS(history: AtomicReloadHistory) {
  // Each history has its own origin storage. Open two workers on the same
  // file so the peer's commit goes through a different SQLite connection
  // and a different logical scheduler from the receiving reload.
  const collectionId = `atomic-subset-reload`
  const databaseName = `${collectionId}.sqlite`
  const closeDatabases: Array<() => Promise<void> | void> = []
  const openAdapter = async (
    schemaVersion = 1,
    schemaMismatchPolicy: `sync-present-reset` | `reset` = `sync-present-reset`,
  ) => {
    const database = await openBrowserWASQLiteOPFSDatabase({ databaseName })
    closeDatabases.unshift(() => database.close?.())
    return new SQLiteCorePersistenceAdapter({
      driver: new BrowserWASQLiteDriver({ database }),
      schemaVersion,
      schemaMismatchPolicy,
      pullSinceReloadThreshold: 0,
    })
  }
  return retainOracleCleanupObservation(async () => {
    const reader = await openAdapter()
    const peer = await openAdapter()
    return runAtomicSubsetReload(history, {
      reader,
      peer,
      collectionId,
      reset: async (target) => {
        // Real schema changes advance the durable reset epoch. Restore the
        // initial schema so the still-open reader remains current.
        for (const schemaVersion of [2, 1]) {
          const adapter = await openAdapter(schemaVersion, `reset`)
          await adapter.loadResumeSnapshot(target, { includeRows: false })
        }
      },
    })
  }, closeDatabases)
}

declare global {
  interface Window {
    runAtomicSubsetReloadOPFS: typeof runAtomicSubsetReloadOPFS
  }
}
window.runAtomicSubsetReloadOPFS = runAtomicSubsetReloadOPFS
