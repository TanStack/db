/**
 * This oracle owns, on two Electron renderer IPC adapters over one main-process
 * SQLite host, the promise that row metadata follows the exact admitting cache
 * claims and the current core sync run, checked on every receiver's rows and
 * metadata after each claim, restart and write. It owns `src/renderer.ts`,
 * `src/main.ts`, `src/electron-coordinator.ts`,
 * `../db-sqlite-persistence-core/src/persisted.ts`,
 * `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts` and
 * `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`. The law, its
 * authority and its limits are in
 * `sync-metadata-cache-lineage-campaign-oracle.ts`.
 *
 * ```ts
 * metadata.row.get(key) after a cache claim changes         // → follows the exact admitting claim and the current sync run
 * a retired live claim                                      // → keeps its authority
 * an expired claim                                          // → cannot borrow peer or head authority
 * collection.cleanup(), then a restart on unchanged storage // → restores fresh source and hydration authority
 * ```
 *
 * Actual renderer/main/SQLite receiving for the shared lineage judgment.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerMetadataCacheLineage } from '../../db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-campaign-oracle'
import { realHostBudget } from '../../db/tests/real-host-budget'
import { createMetadataElectronFixture } from './sync-metadata-electron-fixture'
import { receiveElectronScenario } from './atomic-subset-reload-electron-driver'
import type { MetadataLineageResult } from '../../db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-driver'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'

let fixture:
  Awaited<ReturnType<typeof createMetadataElectronFixture>> | undefined
beforeAll(async () => {
  fixture = await createMetadataElectronFixture({
    fixtureName: `sync-metadata-cache-lineage`,
  })
}, 120_000)
afterAll(() => fixture?.close())
registerMetadataCacheLineage({
  property: `sync-metadata-session.electron-cache-lineage`,
  realHost: realHostBudget(),
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
  ],
  receive: async (history) => {
    if (!fixture) throw new Error(`lineage Electron fixture did not start`)
    const result = await receiveElectronScenario<{
      lineage?: MetadataLineageResult
      boundaryDiagnostics: Array<MetadataDiagnosticError>
      mainDiagnostics: Array<MetadataDiagnosticError>
      cleanupErrors: Array<string>
    }>(history, fixture.output)
    if (!result.lineage)
      throw new Error(
        `Electron cache-lineage receiver failed before recording`,
        { cause: result },
      )
    return {
      ...result.lineage,
      diagnostics: [
        ...result.lineage.diagnostics,
        ...result.boundaryDiagnostics.map((error) => ({
          checkpoint: `renderer boundary`,
          error,
        })),
      ],
      cleanupErrors: [
        ...result.lineage.cleanupErrors,
        ...result.mainDiagnostics,
        ...result.cleanupErrors.map((message) => ({ name: `Error`, message })),
      ],
    }
  },
})
