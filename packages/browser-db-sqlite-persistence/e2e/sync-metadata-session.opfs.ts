/** The exact independent session judgment runs over real OPFS worker adapters. */
import { SQLiteCorePersistenceAdapter } from '@tanstack/db-sqlite-persistence-core'
import {
  retainOracleCleanupObservation,
  withOracleCleanup,
} from '../../db/tests/oracle-cleanup'
import { openBrowserWASQLiteOPFSDatabase } from '../src/opfs-database'
import { BrowserWASQLiteDriver } from '../src/wa-sqlite-driver'
import { createPageMetadataDriver } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-page-driver'
import { recordMetadataRecreation } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-record'
import { observeMetadataFreshRuns } from '../../db-sqlite-persistence-core/tests/sync-metadata-fresh-run-driver'
import { sessionGrammarPaths } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-paths'
import { runSessionGrammarRequest } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-grammar-host'
import { runGuardedCancellation } from '../../db-sqlite-persistence-core/tests/sync-metadata-guarded-cancellation-driver'
import type {
  SessionGrammarRequest,
  SessionGrammarResult,
} from '../../db-sqlite-persistence-core/tests/sync-metadata-session-grammar-host'
import type { CancellationHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-guarded-cancellation-oracle'
import type { MetadataRecreationHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-history-oracle'
import type { RecreationFault } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-record'

export async function openMetadataOPFSHost(
  pullSinceReloadThreshold?: number,
  sourceProgressAdmission = false,
) {
  const closes: Array<() => Promise<void> | void> = []
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    await withOracleCleanup(() => undefined, closes)
  }
  try {
    const adapters: Array<SQLiteCorePersistenceAdapter> = []
    for (let index = 0; index < 2; index++) {
      const database = await openBrowserWASQLiteOPFSDatabase({
        databaseName: `metadata-session.sqlite`,
      })
      closes.unshift(() => database.close?.())
      adapters.push(
        new SQLiteCorePersistenceAdapter({
          driver: new BrowserWASQLiteDriver({ database }),
          schemaVersion: 1,
          pullSinceReloadThreshold,
          sourceProgressAdmission,
        }),
      )
    }
    return { adapters, close }
  } catch (error) {
    return withOracleCleanup(() => {
      throw error
    }, [close])
  }
}
/** One shared session grammar history over real OPFS worker adapters. */
async function runSessionGrammarOPFS(request: SessionGrammarRequest) {
  const host = await openMetadataOPFSHost(
    request.reloadThreshold,
    request.sourceProgress === true,
  )
  return retainOracleCleanupObservation<
    SessionGrammarResult & { cleanupErrors?: ReadonlyArray<string> }
  >(
    () =>
      runSessionGrammarRequest(request, () =>
        createPageMetadataDriver(
          request,
          host.adapters,
          host.close,
          undefined,
          {
            pullSinceReloadThreshold: request.reloadThreshold,
          },
        ),
      ),
    [host.close],
  )
}
async function runGuardedCancellationOPFS(history: CancellationHistory) {
  const closes: Array<() => Promise<void>> = []
  return retainOracleCleanupObservation(async () => {
    const host = await openMetadataOPFSHost(undefined, true)
    closes.unshift(host.close)
    return runGuardedCancellation(
      history,
      () => createPageMetadataDriver(history, host.adapters, host.close),
      async () => {
        const fresh = await openMetadataOPFSHost(undefined, true)
        closes.unshift(fresh.close)
        return observeMetadataFreshRuns(
          fresh.adapters,
          history.path === `on-demand`,
          fresh.close,
        )
      },
    )
  }, [() => withOracleCleanup(() => undefined, closes)])
}
async function runMetadataRecreationOPFS(
  history: MetadataRecreationHistory,
  fault?: RecreationFault,
) {
  const closes: Array<() => Promise<void>> = []
  return retainOracleCleanupObservation(async () => {
    const host = await openMetadataOPFSHost()
    closes.unshift(host.close)
    return recordMetadataRecreation(
      history,
      () => createPageMetadataDriver(history, host.adapters, host.close),
      async () => {
        const fresh = await openMetadataOPFSHost()
        closes.unshift(fresh.close)
        return observeMetadataFreshRuns(
          fresh.adapters,
          sessionGrammarPaths[history.path].onDemand === true,
          fresh.close,
        )
      },
      fault,
    )
  }, [() => withOracleCleanup(() => undefined, closes)])
}
declare global {
  interface Window {
    runGuardedCancellationOPFS: typeof runGuardedCancellationOPFS
    runMetadataRecreationOPFS: typeof runMetadataRecreationOPFS
    runSessionGrammarOPFS: typeof runSessionGrammarOPFS
  }
}
window.runGuardedCancellationOPFS = runGuardedCancellationOPFS
window.runMetadataRecreationOPFS = runMetadataRecreationOPFS
window.runSessionGrammarOPFS = runSessionGrammarOPFS
