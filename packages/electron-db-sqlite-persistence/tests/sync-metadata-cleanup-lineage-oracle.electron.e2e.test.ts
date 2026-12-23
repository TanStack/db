/** Actual renderer/main/SQLite receiving for the shared cleanup judgment. */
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
