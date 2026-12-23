// @vitest-environment node
/** Actual OPFS close/reopen receives the same recreation law and comparison. */
import { afterAll, beforeAll } from 'vitest'
import { registerMetadataRecreation } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-campaign-oracle'
import { recreationVariants } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-history-oracle'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './sync-metadata-session.opfs'
import { realHostBudget } from '../../db/tests/real-host-budget'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/sync-metadata-session.opfs.html`,
    ready: `runMetadataRecreationOPFS`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)
registerMetadataRecreation({
  property: `sync-metadata-session.opfs-recreation`,
  realHost: realHostBudget(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.applyCommittedTx`,
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/browser-coordinator.ts`,
  ],
  variants: recreationVariants,
  receive: async (history, fault) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate(
          (input) =>
            window.runMetadataRecreationOPFS(input.history, input.fault),
          { history, fault },
        ),
    )
    return {
      ...result,
      cleanupErrors: [...result.cleanupErrors, ...browserErrors],
    }
  },
})
