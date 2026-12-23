// @vitest-environment node
/**
 * This oracle owns, on Chromium OPFS with the installed Electric SDK, the
 * Electric source-delivery laws of `guarded-source-slot-campaign-oracle.ts`,
 * `source-progress-seed-continuation-oracle.ts`,
 * `electric-prefix-authority-oracle.ts`, checked on the Collection's rows,
 * health, waits and durable continuation after each delivery. It owns
 * `src/browser-persistence.ts`,
 * `../db-sqlite-persistence-core/src/persisted.ts` and
 * `../electric-db-collection/src/electric.ts#electricCollectionOptions`. Each
 * module states its law, authority and limits.
 *
 * ```ts
 * an occupied-slot allocation fault                                     // → applies its unseen successor correctly or rejects before candidate acceptance
 * an exact replay or a duplicate at the same complete position          // → is idempotent
 * a partial source write over a hydration seed, then a compatible token // → certifies the provider's complete row, not the merged seed
 *                                                                       // → the applied source write decides the public and durable rows
 * a stale SDK callback after raw physical loss of a reinserted row      // → is not recorded as a source deletion
 * a consistent control                                                  // → keeps its complete source result
 * ```
 */
import { afterAll, beforeAll } from 'vitest'
import { registerGuardedSourceSlot } from '../../db-sqlite-persistence-core/tests/guarded-source-slot-campaign-oracle'
import {
  registerSeedContinuationProperty,
  seedContinuationModel,
} from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import { registerElectricPrefixAuthority } from '../tests/electric-prefix-authority-oracle'
import type {} from './electric-resume-authority.opfs'
import { realHostBudget } from '../../db/tests/real-host-budget'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/electric-resume-authority.opfs.html`,
    ready: `runElectricSeedContinuation`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

registerSeedContinuationProperty({
  id: `browser.electric-seed-continuation-sdk.opfs`,
  realHost: realHostBudget(),
  owns: [
    `src/browser-persistence.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
  ],
  driver: async (history) => {
    if (!browser)
      throw new Error(`Electric seed receiving browser did not start`)
    const result = await browser.captureFreshHistory((page) =>
      page.evaluate(
        ({ history: input, authored }) =>
          window.runElectricSeedContinuation(input, authored),
        { history, authored: seedContinuationModel(history) },
      ),
    )
    console.info(
      `Electric seed OPFS receiving boundary ${JSON.stringify({
        history,
        receiving: result.receiving,
        after: result.after,
      })}`,
    )
    return {
      ...result,
      cleanupErrors: [...(result.cleanupErrors ?? []), ...result.browserErrors],
    }
  },
})

registerElectricPrefixAuthority(
  async (history) => {
    if (!browser)
      throw new Error(`Electric prefix receiving browser did not start`)
    const result = await browser.captureFreshHistory((page) =>
      page.evaluate(
        (input) => window.runElectricPrefixAuthority(input),
        history,
      ),
    )
    return {
      ...result,
      cleanupErrors: [...(result.cleanupErrors ?? []), ...result.browserErrors],
    }
  },
  {
    id: `browser.electric-prefix-authority-sdk.opfs`,
    realHost: realHostBudget(),
    host: `real Chromium OPFS and Browser coordinator`,
    owns: [
      `src/browser-persistence.ts`,
      `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.hasAppliedSourcePrefix`,
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
    ],
  },
)

// The shared comparison judges the receipt/publication cut before secondary
// browser or cleanup diagnostics. This host supplies OPFS, not an SDK allocator.
registerGuardedSourceSlot(
  async (history) => {
    if (!browser) throw new Error(`Guarded source OPFS browser did not start`)
    const result = await browser.captureFreshHistory((page) =>
      page.evaluate((input) => window.runGuardedSourceSlot(input), history),
    )
    return {
      ...result,
      cleanupErrors: [...(result.cleanupErrors ?? []), ...result.browserErrors],
    }
  },
  {
    id: `sqlite-resume.guarded-source-slot.opfs`,
    realHost: realHostBudget(),
    owns: [
      `src/wa-sqlite-driver.ts`,
      `src/opfs-database.ts`,
      `src/opfs-worker.ts`,
      `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.applyCommittedTxInternal`,
      `../db-sqlite-persistence-core/src/persisted.ts#SingleProcessCoordinator.requestApplyCommittedTx`,
    ],
  },
)
