/** Actual IPC host over real node:sqlite; no better-sqlite3 ABI claim. */
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync } from 'node:fs'
import { serialize } from 'node:v8'
import { BrowserWindow, app, ipcMain } from 'electron'
import {
  SQLiteCorePersistenceAdapter,
  SingleProcessCoordinator,
} from '@tanstack/db-sqlite-persistence-core'
import { createMetadataSQLiteDriver } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-sqlite-driver'
import { captureMetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'
import { exposeElectronSQLitePersistence } from '../../../src/main'
import type { SQLInputValue } from 'node:sqlite'
import type { MetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'

const database = new DatabaseSync(process.env.ATOMIC_RELOAD_DATABASE!)
const native = createMetadataSQLiteDriver(database)
let now = 1_000
const coordinator = new SingleProcessCoordinator()
const removePersistence = exposeElectronSQLitePersistence({
  ipcMain,
  channel: `cache-lineage:persistence`,
  persistence: {
    adapter: new SQLiteCorePersistenceAdapter({
      driver: native.driver,
      schemaVersion: 1,
      now: () => now,
      cacheGenerationClaimTtlMs: 1_000_000,
    }),
    coordinator,
  },
})
ipcMain.handle(
  `cache-lineage:history`,
  () => JSON.parse(process.env.ATOMIC_RELOAD_HISTORY!) as unknown,
)
ipcMain.handle(`cache-lineage:clock`, (_event, value: number) => {
  now = value
  return now
})
ipcMain.handle(
  `cache-lineage:query`,
  (_event, sql: string, params: Array<SQLInputValue> = []) =>
    database
      .prepare(sql)
      .all(...params)
      .map((row) => ({ ...row })),
)
ipcMain.handle(`atomic-reload:result`, async (_event, result: object) => {
  const mainDiagnostics: Array<MetadataDiagnosticError> = []
  for (const close of [
    removePersistence,
    () => ipcMain.removeHandler(`cache-lineage:history`),
    () => ipcMain.removeHandler(`cache-lineage:clock`),
    () => ipcMain.removeHandler(`cache-lineage:query`),
    native.dispose,
    () => database.close(),
  ]) {
    try {
      await close()
    } catch (error) {
      mainDiagnostics.push(captureMetadataDiagnosticError(error))
    }
  }
  writeFileSync(
    process.env.ATOMIC_RELOAD_RESULT!,
    serialize({ result: { ...result, mainDiagnostics }, cleanupErrors: [] }),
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
