// @vitest-environment node
/** The actual Chromium host supplies observations to the shared comparison. */
import { afterAll, beforeAll } from 'vitest'
import { registerMetadataCleanupLineage } from '../../db-sqlite-persistence-core/tests/sync-metadata-cleanup-lineage-campaign-oracle'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './sync-metadata-cleanup-lineage.opfs'
import { realHostBudget } from '../../db/tests/real-host-budget'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/sync-metadata-cleanup-lineage.opfs.html`,
    ready: `runMetadataCleanupLineageOPFS`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)
registerMetadataCleanupLineage({
  property: `sync-metadata-session.opfs-cleanup-lineage`,
  realHost: realHostBudget(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
    `src/browser-coordinator.ts`,
    `src/opfs-database.ts`,
  ],
  receive: async (history) => {
    if (!host) throw new Error(`cleanup lineage Chromium host did not start`)
    const { result, browserErrors, cleanupErrors } =
      await host.captureFreshHistory(async (page) => ({
        result: await page.evaluate(
          (input) => window.runMetadataCleanupLineageOPFS(input),
          history,
        ),
        cleanupErrors: [] as Array<string>,
      }))
    return {
      ...result,
      cleanupErrors: [
        ...result.cleanupErrors,
        ...[...browserErrors, ...cleanupErrors].map((message) => ({
          name: `Error`,
          message,
        })),
      ],
    }
  },
})
