// @vitest-environment node
/** Chromium supplies the actual factory; the shared oracle supplies judgment. */
import { afterAll, beforeAll } from 'vitest'
import { registerSchemaFactory } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-campaign-oracle'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './sync-metadata-schema-factory.opfs'
import { realHostBudget } from '../../db/tests/real-host-budget'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/sync-metadata-schema-factory.opfs.html`,
    ready: `runSchemaFactoryOPFS`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)
registerSchemaFactory({
  property: `sync-metadata-session.opfs-schema-factory`,
  realHost: realHostBudget(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
    `src/browser-persistence.ts`,
    `src/browser-coordinator.ts`,
    `src/opfs-database.ts`,
  ],
  receive: async (history, fault) => {
    if (!host) throw new Error(`schema factory OPFS host did not start`)
    const { browserErrors, cleanupErrors, result } =
      await host.captureFreshHistory(async (page) => ({
        result: await page.evaluate(
          (input) => window.runSchemaFactoryOPFS(input),
          { history, fault },
        ),
        cleanupErrors: [] as Array<string>,
      }))
    return {
      ...result,
      cleanupErrors: [
        ...result.cleanupErrors,
        ...[...cleanupErrors, ...browserErrors].map((message) => ({
          name: `Error`,
          message,
        })),
      ],
    }
  },
})
