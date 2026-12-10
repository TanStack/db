/** Renderer/runtime and actual SQLite host advance the same controlled clock. */
import { createElectronSQLitePersistence } from '../../../src/renderer'
import { ElectronCollectionCoordinator } from '../../../src/electron-coordinator'
import { recordMetadataCacheLineage } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-driver'
import { captureMetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'
import type {
  MetadataLineageHost,
  MetadataLineageResult,
} from '../../../../db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-driver'
import type { MetadataLineageHistory } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-oracle'
import type { MetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'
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
  let lineage: MetadataLineageResult | undefined
  const boundaryDiagnostics: Array<MetadataDiagnosticError> = []
  const wallClock = Date.now
  let now = 1_000
  Date.now = () => now
  try {
    const history = (await bridge.invoke(
      `cache-lineage:history`,
    )) as MetadataLineageHistory
    lineage = await recordMetadataCacheLineage(
      history,
      async (): Promise<MetadataLineageHost> => {
        const persistence = createElectronSQLitePersistence({
          invoke,
          channel: `cache-lineage:persistence`,
        })
        const resolution = persistence.resolvePersistenceForCollection?.({
          collectionId: `metadata-items`,
          mode: `sync-present`,
          schemaVersion: 1,
        })
        if (!resolution)
          throw new Error(`lineage IPC factory supplied no adapter resolution`)
        const adapter = resolution.adapter
        if (
          !adapter.claimCacheGeneration ||
          !adapter.rotateCacheGeneration ||
          !adapter.releaseCacheGenerationClaim ||
          !adapter.renewCacheGenerationClaim
        )
          throw new Error(`lineage IPC adapter lacks cache claim operations`)
        // Independent observing wrappers retain the actual factory's shared
        // claim-routing map and queued IPC operations. No result is fabricated.
        const resolved = Object.assign({}, adapter, {
          claimCacheGeneration: adapter.claimCacheGeneration,
          rotateCacheGeneration: adapter.rotateCacheGeneration,
          releaseCacheGenerationClaim: adapter.releaseCacheGenerationClaim,
          renewCacheGenerationClaim: adapter.renewCacheGenerationClaim,
        })
        return {
          adapters: [{ ...resolved }, { ...resolved }],
          createCoordinator: (current, _role, dbName) =>
            new ElectronCollectionCoordinator({ adapter: current, dbName }),
          setNow: async (value) => {
            const actual = await bridge.invoke(`cache-lineage:clock`, value)
            if (actual !== value)
              throw new Error(`lineage IPC clock did not advance with runtime`)
            now = value
          },
          query: (sql, params) =>
            bridge.invoke(`cache-lineage:query`, sql, params) as ReturnType<
              MetadataLineageHost[`query`]
            >,
          close: () => {},
        }
      },
    )
  } catch (error) {
    boundaryDiagnostics.push(captureMetadataDiagnosticError(error))
  } finally {
    Date.now = wallClock
  }
  await bridge.invoke(`atomic-reload:result`, {
    lineage,
    boundaryDiagnostics,
    cleanupErrors: [],
  })
}
void run().catch((error: unknown) => {
  console.error(captureMetadataDiagnosticError(error))
  throw error
})
