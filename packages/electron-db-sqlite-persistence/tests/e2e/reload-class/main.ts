/**
 * Real Electron main process for the reload class oracle's Electron app
 * driver. It serves the real Electron main handler over the real `ipcMain`,
 * with the real Node persistence over a `node:sqlite` connection. Electron's
 * ABI cannot load better-sqlite3's native module, so a small adapter gives
 * `node:sqlite` the better-sqlite3 surface the Node driver uses. Test-only
 * channels open a new app session (a fresh main-process persistence), record
 * statements, run raw SQL, and arm the oracle's hold seams in this process,
 * where the adapter runs.
 */
import { DatabaseSync } from 'node:sqlite'
import { BrowserWindow, app, ipcMain } from 'electron'
import { createNodeSQLitePersistence } from '../../../../node-db-sqlite-persistence/src'
import { exposeElectronSQLitePersistence } from '../../../src/main'
import { inProcessSeams } from '../../../../db-sqlite-persistence-core/tests/reload-class-oracle'
import {
  betterSqliteSurface,
  sqliteBinding as binding,
} from '../better-sqlite-surface'
import type { RecordedSql } from './sql-recording'
import type {
  HeldCall,
  ReloadSeams,
} from '../../../../db-sqlite-persistence-core/tests/reload-class-oracle'

export const RESULT_PREFIX = `__TANSTACK_DB_RELOAD_CLASS__:`

let window: BrowserWindow | undefined
let recording = false
let recordingFrame = 0
let sessionSequence = 0
let activeSession = 0
const recordingEntries: Array<RecordedSql> = []
let session: { close: () => void } | undefined
const holds = new Map<string, HeldCall>()

const send = (channel: string, ...args: Array<unknown>) =>
  window?.webContents.send(channel, ...args)

ipcMain.handle(`reload:session`, (_event, filename: string) => {
  session?.close()
  const sessionId = ++sessionSequence
  activeSession = sessionId
  const database = new DatabaseSync(filename)
  const dispose = exposeElectronSQLitePersistence({
    ipcMain,
    persistence: createNodeSQLitePersistence({
      database: betterSqliteSurface(database, (sql, params) => {
        if (recording && activeSession === sessionId) {
          const entry = {
            frame: recordingFrame,
            sequence: recordingEntries.length + 1,
            session: sessionId,
            sql,
            params: [...params],
          }
          recordingEntries.push(entry)
          send(`reload:sql`, entry)
        }
      }),
      schemaMismatchPolicy: `reset`,
    }),
  })
  session = {
    close: () => {
      if (activeSession === sessionId) activeSession = 0
      dispose()
      database.close()
    },
  }
})
ipcMain.handle(`reload:close-session`, () => {
  session?.close()
  session = undefined
})
ipcMain.handle(`reload:record`, (_event, frame: number, on: boolean) => {
  // Stop and capture run in one main-process turn. A statement before stop
  // belongs to this frame even when its one-way notice is still in flight.
  const finalEntries = on ? [] : [...recordingEntries]
  recording = on
  recordingFrame = frame
  recordingEntries.length = 0
  return finalEntries
})
// An acknowledged snapshot closes the observation cut without assuming that
// an invoke reply and every earlier one-way SQL notice share a delivery queue.
ipcMain.handle(`reload:trace`, () => ({
  frame: recordingFrame,
  entries: recordingEntries,
}))
ipcMain.handle(
  `reload:raw`,
  (_event, filename: string, sql: string, params: Array<unknown>) => {
    const database = new DatabaseSync(filename)
    try {
      const statement = database.prepare(sql)
      return statement.columns().length > 0
        ? statement.all(...params.map(binding)).map((row) => ({ ...row }))
        : (statement.run(...params.map(binding)), [])
    } finally {
      database.close()
    }
  },
)
ipcMain.handle(`reload:raw-exec`, (_event, filename: string, sql: string) => {
  const database = new DatabaseSync(filename)
  try {
    database.exec(sql)
  } finally {
    database.close()
  }
})
ipcMain.handle(
  `reload:hold`,
  (_event, token: string, seam: keyof ReloadSeams, storageId: string) => {
    const held = inProcessSeams[seam](storageId)
    holds.set(token, held)
    // Tell the renderer once the held call arrives.
    const watch = () => {
      if (!holds.has(token)) return
      if (held.isHeld()) send(`reload:held`, token)
      else setImmediate(watch)
    }
    watch()
  },
)
ipcMain.handle(`reload:release`, (_event, token: string) => {
  holds.get(token)?.release()
})
ipcMain.handle(`reload:uninstall`, (_event, token: string) => {
  holds.get(token)?.uninstall()
  holds.delete(token)
})
ipcMain.handle(`reload:result`, (_event, result: string) => {
  process.stdout.write(`${RESULT_PREFIX}${result}\n`)
  app.quit()
})
ipcMain.handle(`reload:history`, () =>
  process.env.RELOAD_CLASS_HISTORY
    ? (JSON.parse(process.env.RELOAD_CLASS_HISTORY) as unknown)
    : undefined,
)

void app.whenReady().then(() => {
  window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: process.env.RELOAD_CLASS_PRELOAD,
      contextIsolation: true,
      sandbox: false,
    },
  })
  void window.loadFile(process.env.RELOAD_CLASS_PAGE!, {
    query: { dir: process.env.RELOAD_CLASS_DB_DIR! },
  })
})
