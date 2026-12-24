// @vitest-environment node
/**
 * This oracle owns, on real OPFS worker adapters in Chromium, the promise that
 * a stale schema descriptor's local mutations reject with a durability error
 * and leave current-schema state unchanged, checked on the mutation's outcome
 * and the current-schema rows. It owns
 * `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.persistCollectionMutationsUnsafe`,
 * `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
 * `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
 * `src/browser-persistence.ts`, `src/browser-coordinator.ts` and
 * `src/opfs-database.ts`. The law, its authority and its limits are in
 * `sync-metadata-schema-local-mutation-oracle.ts`.
 *
 * ```ts
 * collection.insert(row), update or delete from a Collection whose schema a newer resolution replaced // → rejects with a durability error
 *                                                                                                     // → current-schema rows and metadata stay unchanged
 * ```
 *
 * Chromium supplies the actual OPFS factory; the shared oracle supplies judgment.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerLocalMutationSchema } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-local-mutation-oracle'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './sync-metadata-schema-factory.opfs'
import { realHostBudget } from '../../db/tests/real-host-budget'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/sync-metadata-schema-factory.opfs.html`,
    ready: `runLocalMutationSchemaOPFS`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)
registerLocalMutationSchema({
  property: `sync-metadata-session.opfs-schema-local-mutation`,
  realHost: realHostBudget(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.persistCollectionMutationsUnsafe`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
    `src/browser-persistence.ts`,
    `src/browser-coordinator.ts`,
    `src/opfs-database.ts`,
  ],
  host: `Browser factory with a real BrowserCollectionCoordinator over the Chromium OPFS worker`,
  receive: async (history) => {
    if (!host) throw new Error(`local mutation OPFS host did not start`)
    const { browserErrors, cleanupErrors, result } =
      await host.captureFreshHistory(async (page) => ({
        result: await page.evaluate(
          (input) => window.runLocalMutationSchemaOPFS(input),
          history,
        ),
        cleanupErrors: [] as Array<string>,
      }))
    return {
      ...result,
      diagnostics: [...result.diagnostics, ...cleanupErrors, ...browserErrors],
    }
  },
})
