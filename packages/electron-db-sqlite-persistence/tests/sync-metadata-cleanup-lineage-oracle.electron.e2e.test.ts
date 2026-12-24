/**
 * This oracle owns, on two Electron renderer IPC adapters over one main-process
 * SQLite host, the promise that cleanup invalidates a held old recovery, and a
 * restart on unchanged storage restores durable metadata, checked on the
 * restarted Collection's rows and metadata after the old notice and callback
 * arrive. It owns `src/renderer.ts`, `src/main.ts`,
 * `src/electron-coordinator.ts`,
 * `../db-sqlite-persistence-core/src/persisted.ts`,
 * `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts` and
 * `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`. The law, its
 * authority and its limits are in
 * `sync-metadata-cleanup-lineage-campaign-oracle.ts`.
 *
 * ```ts
 * collection.cleanup() during a held old recovery       // → invalidates that recovery
 * a restart of the same Collection on unchanged storage // → uses a fresh claim and restores durable metadata
 * the old run's notice and callback arrive later        // → the restart keeps its own later rows and metadata
 * ```
 *
 * Actual renderer/main/SQLite receiving for the shared cleanup judgment.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerMetadataCleanupLineage } from '../../db-sqlite-persistence-core/tests/sync-metadata-cleanup-lineage-campaign-oracle'
import { realHostBudget } from '../../db/tests/real-host-budget'
import { createMetadataElectronFixture } from './sync-metadata-electron-fixture'
import { receiveElectronScenario } from './atomic-subset-reload-electron-driver'
import type { MetadataCleanupLineageResult } from '../../db-sqlite-persistence-core/tests/sync-metadata-cleanup-lineage-driver'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'

let fixture:
  Awaited<ReturnType<typeof createMetadataElectronFixture>> | undefined
beforeAll(async () => {
  fixture = await createMetadataElectronFixture()
}, 120_000)
afterAll(() => fixture?.close())
registerMetadataCleanupLineage({
  property: `sync-metadata-session.electron-cleanup-lineage`,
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
    if (!fixture)
      throw new Error(`cleanup lineage Electron fixture did not start`)
    const result = await receiveElectronScenario<{
      cleanupLineage?: MetadataCleanupLineageResult
      diagnostics?: Array<{
        checkpoint: string
        error: MetadataDiagnosticError
      }>
      cleanupErrors: Array<string>
    }>(history, fixture.output)
    if (!result.cleanupLineage)
      throw new Error(
        `Electron cleanup-lineage receiver failed before recording`,
        { cause: result },
      )
    return {
      ...result.cleanupLineage,
      diagnostics: [
        ...result.cleanupLineage.diagnostics,
        ...(result.diagnostics ?? []),
      ],
      cleanupErrors: [
        ...result.cleanupLineage.cleanupErrors,
        ...result.cleanupErrors.map((message) => ({ name: `Error`, message })),
      ],
    }
  },
})
