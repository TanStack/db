/**
 * Runs the receiving fixture's histories in one Electron main process. Each
 * history gets its own database file, its own IPC handlers (which the fixture
 * removes when it reports), and a fresh renderer in an in-memory session
 * partition, so no renderer state, storage or handler crosses histories.
 * Production's main module keeps no module state, and the renderer's
 * (`nextRequestId`) starts again in each fresh window.
 *
 * Without `ATOMIC_RELOAD_SERVE`, the fixture runs the one history that its
 * environment names and quits, as a per-history launch does.
 */
import { createInterface } from 'node:readline'
import { BrowserWindow, app } from 'electron'

export type ServedHistoryRequest = {
  /** The history as JSON, as `ATOMIC_RELOAD_HISTORY` carries it. */
  history: string
  database: string
  result: string
}

type StartHistory = (request: ServedHistoryRequest, finish: () => void) => void

export const servedHistoryDonePrefix = `__ELECTRON_HISTORY_DONE__:`

let historyCount = 0
const openWindows = new Set<BrowserWindow>()

/** The renderer window of the current history. */
export function openHistoryWindow(): BrowserWindow {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: process.env.ATOMIC_RELOAD_PRELOAD,
      contextIsolation: true,
      sandbox: false,
      // Without `persist:`, a partition lives in memory only.
      partition: `history-${historyCount}`,
    },
  })
  openWindows.add(window)
  window.once(`closed`, () => openWindows.delete(window))
  void window.loadFile(process.env.ATOMIC_RELOAD_PAGE!)
  return window
}

async function closeHistoryWindows(): Promise<void> {
  await Promise.all(
    [...openWindows].map(
      (window) =>
        new Promise<void>((resolve) => {
          if (window.isDestroyed()) return resolve()
          window.once(`closed`, () => resolve())
          window.destroy()
        }),
    ),
  )
}

export function serveElectronHistories(start: StartHistory): void {
  if (!process.env.ATOMIC_RELOAD_SERVE) {
    void app.whenReady().then(() =>
      start(
        {
          history: process.env.ATOMIC_RELOAD_HISTORY!,
          database: process.env.ATOMIC_RELOAD_DATABASE!,
          result: process.env.ATOMIC_RELOAD_RESULT!,
        },
        () => app.quit(),
      ),
    )
    return
  }
  // Between histories no window is open; the server ends with its input.
  app.on(`window-all-closed`, () => {})
  void app.whenReady().then(async () => {
    const lines = createInterface({ input: process.stdin })
    let running = false
    // The parent ends input after the last history; input that ends during a
    // history means the parent is gone. Every finished history has released
    // its handlers, database and windows, so the server exits at once.
    process.stdin.once(`end`, () => {
      console.error(`served history input ended (running: ${running})`)
      app.exit(running ? 1 : 0)
    })
    try {
      for await (const line of lines) {
        if (!line.trim()) continue
        const { id, ...request } = JSON.parse(line) as ServedHistoryRequest & {
          id: number
        }
        historyCount++
        running = true
        await new Promise<void>((finish) => start(request, finish))
        await closeHistoryWindows()
        running = false
        process.stdout.write(`${servedHistoryDonePrefix}${id}\n`)
      }
    } catch (error) {
      console.error(`served history loop failed:`, error)
      app.exit(1)
      return
    }
    app.exit(0)
  })
}
