// @vitest-environment node
/**
 * This oracle owns, on real OPFS worker adapters in Chromium, the promise that
 * reconciling an already public source result rereads no rows, while an earlier
 * or later peer write still reaches the source and its live query, checked on
 * the public source, a live query over it, and the reads the reload makes. It
 * owns
 * `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
 * `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`
 * and `src/browser-coordinator.ts`. The law, its authority and its limits are
 * in `reload-reconciliation-campaign-oracle.ts`.
 *
 * ```ts
 * collection.utils.reload() while the source result is already public // → rereads no rows
 * a peer write before or after the reload, its notice delayed         // → reaches the public source and the live query
 * an election disposed during its writer-lock wait                    // → reserves no durable term; its live neighbour reserves once after release
 * ```
 *
 * Real Chromium/OPFS receives the reload owner's same source-history judgment.
 */
import { afterAll, beforeAll } from 'vitest'
import { reloadWriterWaitOptions } from '../../db-sqlite-persistence-core/tests/reload-writer-wait-campaign-oracle'
import { reloadReconciliationOptions } from '../../db-sqlite-persistence-core/tests/reload-reconciliation-campaign-oracle'
import { oracleProperty } from '../../db/tests/oracle-property'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './reload-class.opfs'
import { realHostBudget, withRealHost } from '../../db/tests/real-host-budget'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/reload-class.opfs.html?reconciliation=1`,
    ready: `runReloadReconciliation`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)

const receive: Parameters<typeof reloadWriterWaitOptions>[0] = async (
  history,
) => {
  if (!host) throw new Error(`The Chromium reload receiver did not start`)
  const { browserErrors, ...result } = await host.captureFreshHistory((page) =>
    page.evaluate((input) => window.runReloadReconciliation(input), history),
  )
  return {
    ...result,
    cleanupErrors: [...(result.cleanupErrors ?? []), ...browserErrors],
  }
}
const options = reloadReconciliationOptions(receive)
withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  ...options,
  check: options.check,
  id: `sqlite-reload.reconciliation.chromium-opfs`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/browser-coordinator.ts`,
  ],
  timeout: 180_000,
})

const writerWaitOptions = reloadWriterWaitOptions(receive)
withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  ...writerWaitOptions,
  check: writerWaitOptions.check,
  id: `sqlite-reload.writer-wait.chromium-opfs`,
  owns: [
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.acquireLeadership`,
    `src/browser-coordinator.ts`,
  ],
  timeout: 180_000,
})
