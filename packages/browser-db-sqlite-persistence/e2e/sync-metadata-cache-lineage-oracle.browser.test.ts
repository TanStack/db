// @vitest-environment node
/**
 * This oracle owns, on real OPFS worker adapters in Chromium, the promise that
 * row metadata follows the exact admitting cache claims and the current core
 * sync run, checked on every receiver's rows and metadata after each claim,
 * restart and write. It owns `../db-sqlite-persistence-core/src/persisted.ts`,
 * `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
 * `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
 * `src/browser-coordinator.ts` and `src/opfs-database.ts`. The law, its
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
 * The actual Chromium host supplies observations to the shared comparison.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerMetadataCacheLineage } from '../../db-sqlite-persistence-core/tests/sync-metadata-cache-lineage-campaign-oracle'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './sync-metadata-cache-lineage.opfs'
import { realHostBudget } from '../../db/tests/real-host-budget'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/sync-metadata-cache-lineage.opfs.html`,
    ready: `runMetadataCacheLineageOPFS`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)
registerMetadataCacheLineage({
  property: `sync-metadata-session.opfs-cache-lineage`,
  realHost: realHostBudget(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
    `src/browser-coordinator.ts`,
    `src/opfs-database.ts`,
  ],
  receive: async (history) => {
    if (!host) throw new Error(`cache lineage Chromium host did not start`)
    const { result, browserErrors, cleanupErrors } =
      await host.captureFreshHistory(async (page) => ({
        result: await page.evaluate(
          (input) => window.runMetadataCacheLineageOPFS(input),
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
