/** Real Electron main process for the shared atomic subset-reload oracle. */
import { DatabaseSync } from 'node:sqlite'
import { serialize } from 'node:v8'
import { BrowserWindow, app, ipcMain } from 'electron'
import {
  SQLiteCorePersistenceAdapter,
  SingleProcessCoordinator,
} from '@tanstack/db-sqlite-persistence-core'
import { createMetadataSQLiteDriver } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-sqlite-driver'
import { exposeElectronSQLitePersistence } from '../../../src/main'
import type {
  PersistedStorageTarget,
  SQLiteDriver,
} from '@tanstack/db-sqlite-persistence-core'

const disposals: Array<() => void | Promise<void>> = []
let window: BrowserWindow | undefined
let peerDriver: SQLiteDriver
const filename = process.env.ATOMIC_RELOAD_DATABASE!
for (const role of [`reader`, `peer`]) {
  const database = new DatabaseSync(filename)
  const { driver, dispose } = createMetadataSQLiteDriver(database)
  if (role === `peer`) peerDriver = driver
  const coordinator = new SingleProcessCoordinator()
  const removeHandler = exposeElectronSQLitePersistence({
    ipcMain,
    channel: `atomic-reload:${role}`,
    persistence: {
      adapter: new SQLiteCorePersistenceAdapter({
        driver,
        schemaVersion: 1,
        pullSinceReloadThreshold: 0,
      }),
      coordinator,
    },
  })
  disposals.unshift(removeHandler, dispose, () => database.close())
}

ipcMain.handle(
  `atomic-reload:reset`,
  async (_event, target: PersistedStorageTarget) => {
    // Native schema resets advance the actual epoch and clear persisted data.
    // Returning to schema 1 lets the existing reader and peer keep operating.
    for (const schemaVersion of [2, 1]) {
      const resetting = new SQLiteCorePersistenceAdapter({
        driver: peerDriver,
        schemaVersion,
        schemaMismatchPolicy: `reset`,
      })
      await resetting.loadResumeSnapshot(target, { includeRows: false })
    }
  },
)
ipcMain.handle(`atomic-reload:history`, () =>
  JSON.parse(process.env.ATOMIC_RELOAD_HISTORY!),
)
ipcMain.handle(`atomic-reload:result`, async (_event, result: unknown) => {
  const cleanupErrors: Array<string> = []
  for (const dispose of disposals) {
    try {
      await dispose()
    } catch (error) {
      cleanupErrors.push(String(error))
    }
  }
  // v8 preserves undefined entries and values from the actual IPC result.
  process.stdout.write(
    `__ATOMIC_SUBSET_RELOAD__:${serialize({ result, cleanupErrors }).toString(`base64`)}\n`,
  )
  app.quit()
})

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
