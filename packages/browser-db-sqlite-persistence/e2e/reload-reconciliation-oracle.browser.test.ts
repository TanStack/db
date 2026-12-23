// @vitest-environment node
/** Real Chromium/OPFS receives the reload owner's same source-history judgment. */
import { afterAll, beforeAll } from 'vitest'
import { reloadWriterWaitOptions } from '../../db-sqlite-persistence-core/tests/reload-writer-wait-campaign-oracle'
import { reloadReconciliationOptions } from '../../db-sqlite-persistence-core/tests/reload-reconciliation-campaign-oracle'
import { oracleProperty } from '../../db/tests/oracle-property'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './reload-class.opfs'
import { realHostBases } from '../../db/tests/real-host-budget'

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
oracleProperty({
  ...options,
  histories: { ...options.histories, bases: realHostBases() },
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
oracleProperty({
  ...writerWaitOptions,
  histories: { ...writerWaitOptions.histories, bases: realHostBases() },
  check: writerWaitOptions.check,
  id: `sqlite-reload.writer-wait.chromium-opfs`,
  owns: [
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.acquireLeadership`,
    `src/browser-coordinator.ts`,
  ],
  timeout: 180_000,
})
