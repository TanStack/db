/**
 * The shared oracle supplies every expected row and metadata value. This
 * receiver places its Collection in a real Electron renderer. Its reader and
 * peer adapters use separate IPC channels and separate main-process SQLite
 * connections to the same file. The shared driver owns notice scheduling and
 * Collection cleanup. Main owns connection cleanup.
 */
import { runAtomicSubsetReload } from '../../../../db-sqlite-persistence-core/tests/atomic-subset-reload-driver'
import { createElectronSQLitePersistence } from '../../../src/renderer'
import type { AtomicReloadHistory } from '../../../../db-sqlite-persistence-core/tests/atomic-subset-reload-oracle'
import type {
  ElectronPersistenceInvoke,
  ElectronPersistenceResponseEnvelope,
} from '../../../src/protocol'

declare global {
  interface Window {
    reloadBridge: {
      invoke: (channel: string, ...args: Array<unknown>) => Promise<unknown>
      on: (channel: string, listener: (...args: Array<unknown>) => void) => void
    }
  }
}

const bridge = window.reloadBridge
const invoke: ElectronPersistenceInvoke = (channel, request) =>
  bridge.invoke(
    channel,
    request,
  ) as Promise<ElectronPersistenceResponseEnvelope>

async function run() {
  let result: unknown
  try {
    const history = (await bridge.invoke(
      `atomic-reload:history`,
    )) as AtomicReloadHistory
    const reader = createElectronSQLitePersistence({
      invoke,
      channel: `atomic-reload:reader`,
    }).adapter
    const peer = createElectronSQLitePersistence({
      invoke,
      channel: `atomic-reload:peer`,
    }).adapter
    result = await runAtomicSubsetReload(history, {
      reader,
      peer,
      collectionId: `atomic-subset-reload`,
      reset: async (target) => {
        await bridge.invoke(`atomic-reload:reset`, target)
      },
    })
  } catch (error) {
    result = { failedBeforeCheckpoint: String(error) }
  }
  await bridge.invoke(`atomic-reload:result`, result)
}

void run()
