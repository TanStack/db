/** Real main-side Node factory; the renderer retains each schema resolution. */
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { serialize } from 'node:v8'
import { BrowserWindow, app, ipcMain } from 'electron'
import { createNodeSQLitePersistence } from '../../../../node-db-sqlite-persistence/src'
import { exposeElectronSQLitePersistence } from '../../../src/main'
import { betterSqliteSurface } from '../better-sqlite-surface'
import { captureMetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'
import type { MetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'

const database = new DatabaseSync(process.env.ATOMIC_RELOAD_DATABASE!)
const removePersistence = exposeElectronSQLitePersistence({
  ipcMain,
  channel: `schema-factory:persistence`,
  persistence: createNodeSQLitePersistence({
    database: betterSqliteSurface(database, () => undefined),
    schemaMismatchPolicy: `reset`,
  }),
})
ipcMain.handle(`schema-factory:catalogue`, () => ({
  registry: database
    .prepare(`SELECT * FROM collection_registry ORDER BY collection_id`)
    .all()
    .map((row) => ({ ...row })),
  committed: database
    .prepare(`SELECT * FROM applied_tx ORDER BY collection_id, tx_id`)
    .all()
    .map((row) => ({ ...row })),
}))
ipcMain.handle(`schema-factory:history`, () => {
  const input = JSON.parse(process.env.ATOMIC_RELOAD_HISTORY!) as {
    historyDiagnosticFault?: boolean
  }
  if (input.historyDiagnosticFault)
    throw new Error(`schema history delivery failed`)
  return input
})
ipcMain.handle(`atomic-reload:result`, (_event, result: unknown) => {
  const mainDiagnostics: Array<MetadataDiagnosticError> = []
  const input = JSON.parse(process.env.ATOMIC_RELOAD_HISTORY!) as {
    mainDiagnosticFault?: boolean
  }
  for (const close of [
    removePersistence,
    () => ipcMain.removeHandler(`schema-factory:catalogue`),
    () => ipcMain.removeHandler(`schema-factory:history`),
    () => database.close(),
    () => {
      if (input.mainDiagnosticFault)
        throw new AggregateError(
          [new RangeError(`schema main cleanup member`)],
          `schema main cleanup failure`,
          { cause: new TypeError(`schema main cleanup cause`) },
        )
    },
  ]) {
    try {
      close()
    } catch (error) {
      mainDiagnostics.push(captureMetadataDiagnosticError(error))
    }
  }
  const envelope =
    result !== null && typeof result === `object`
      ? { ...result, mainDiagnostics }
      : { invalidResult: result, mainDiagnostics }
  writeFileSync(
    process.env.ATOMIC_RELOAD_RESULT!,
    serialize({ result: envelope, cleanupErrors: [] }),
  )
  app.quit()
})
let window: BrowserWindow | undefined
void app.whenReady().then(() => {
  window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: process.env.ATOMIC_RELOAD_PRELOAD,
      contextIsolation: true,
      sandbox: false,
    },
  })
  void window.loadFile(process.env.ATOMIC_RELOAD_PAGE!)
})
