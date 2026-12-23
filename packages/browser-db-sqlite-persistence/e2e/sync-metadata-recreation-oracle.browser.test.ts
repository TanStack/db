// @vitest-environment node
/**
 * This oracle owns, on real OPFS worker adapters in Chromium, the promise that
 * a metadata write that applies after its row's delete is dropped, and a
 * metadata-free recreation does not revive it, checked at each committed action
 * in every receiving sync run and in durable storage. It owns
 * `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.applyCommittedTx`,
 * `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`
 * and `src/browser-coordinator.ts`. The law, its authority and its limits are
 * in `sync-metadata-recreation-campaign-oracle.ts`.
 *
 * ```ts
 * begin(); write({ type: 'delete', key }); metadata.row.set(key, m); commit() // → the set is dropped (decision 23)
 * a later metadata-free update that recreates the row                         // → revives no metadata, in any sync run or in storage
 * a later metadata write, delete, truncate or reset                           // → decides the row's metadata
 * ```
 *
 * Actual OPFS close/reopen receives the same recreation law and comparison.
 */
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
