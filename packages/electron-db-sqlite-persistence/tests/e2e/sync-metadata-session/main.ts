/** Real Electron main/SQLite host for the shared sync metadata session judgment. */
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { serialize } from 'node:v8'
import { ipcMain } from 'electron'
import {
  SQLiteCorePersistenceAdapter,
  SingleProcessCoordinator,
} from '@tanstack/db-sqlite-persistence-core'
import { captureMetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'
import { createMetadataSQLiteDriver } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-sqlite-driver'
import { exposeElectronSQLitePersistence } from '../../../src/main'
import { openHistoryWindow, serveElectronHistories } from '../served-history'
import type { SessionDiagnostic } from '../../../../db/tests/sync-metadata-session-oracle'

serveElectronHistories((served, finish) => {
  const disposals: Array<() => void | Promise<void>> = []
  const filename = served.database
  const metadataScenario = JSON.parse(served.history) as {
    family?: string
    reloadThreshold?: number
  }
  // A shared session grammar request names its retained journal's size, as the
  // Node and OPFS hosts apply it to their adapters; the cleanup-lineage and
  // recreation histories always reload.
  const pullSinceReloadThreshold =
    metadataScenario.family === `session-grammar`
      ? metadataScenario.reloadThreshold
      : 0
  for (const role of [`reader`, `peer`]) {
    const database = new DatabaseSync(filename)
    const { driver, dispose } = createMetadataSQLiteDriver(database)
    const coordinator = new SingleProcessCoordinator()
    const removeHandler = exposeElectronSQLitePersistence({
      ipcMain,
      channel: `atomic-reload:${role}`,
      persistence: {
        adapter: new SQLiteCorePersistenceAdapter({
          driver,
          schemaVersion: 1,
          pullSinceReloadThreshold,
        }),
        coordinator,
      },
    })
    disposals.unshift(removeHandler, dispose, () => database.close())
  }

  ipcMain.handle(`atomic-reload:history`, () => JSON.parse(served.history))
  disposals.unshift(
    () => ipcMain.removeHandler(`atomic-reload:history`),
    () => ipcMain.removeHandler(`atomic-reload:result`),
  )
  ipcMain.handle(`atomic-reload:result`, async (_event, result: unknown) => {
    const cleanupErrors: Array<string> = []
    const diagnostics: Array<SessionDiagnostic> = []
    const recordFailure = (error: unknown) => {
      const failure = captureMetadataDiagnosticError(error)
      cleanupErrors.push(`${failure.name}: ${failure.message}`)
      diagnostics.push({ step: -1, checkpoint: `main cleanup`, error: failure })
    }
    for (const dispose of disposals) {
      try {
        await dispose()
      } catch (error) {
        recordFailure(error)
      }
    }
    const request = JSON.parse(served.history) as {
      diagnosticFault?: string
      diagnosticPaddingBytes?: number
    }
    if (
      request.diagnosticFault === `main cleanup` ||
      request.diagnosticFault === `peer-then-main-cleanup`
    )
      recordFailure(
        new AggregateError(
          [new RangeError(`nested main cleanup member`)],
          `later main cleanup failure`,
          { cause: new TypeError(`main cleanup cause`) },
        ),
      )
    const completed =
      result !== null &&
      typeof result === `object` &&
      `diagnostics` in result &&
      Array.isArray(result.diagnostics)
        ? { ...result, diagnostics: [...result.diagnostics, ...diagnostics] }
        : result
    // v8 preserves undefined entries and values from the actual IPC result.
    const transported =
      request.diagnosticPaddingBytes &&
      completed &&
      typeof completed === `object`
        ? {
            ...completed,
            transportPadding: `x`.repeat(request.diagnosticPaddingBytes),
          }
        : completed
    // Electron diagnostics can interleave with stdout writes. Keep the exact V8
    // result bytes in the parent's private directory, read only after child close.
    writeFileSync(
      served.result,
      serialize({ result: transported, cleanupErrors }),
    )
    finish()
  })

  openHistoryWindow()
})
