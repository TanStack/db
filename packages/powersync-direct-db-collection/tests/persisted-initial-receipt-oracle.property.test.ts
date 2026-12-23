/**
 * This oracle owns, for the direct PowerSync adapter under the public
 * persistence wrapper on Node, the promise that cleanup owns a sync run's
 * held initial receipt: the Collection ends empty and cleaned up, and no
 * rejected receipt continuation escapes. It owns `powerSyncCollectionOptions`.
 *
 * ```ts
 * await collection.cleanup()
 *   // → status 'cleaned-up' with no rows, whether the initial receipt was still held or had applied
 *   // → no detached rejection escapes from the receipt's continuation
 * ```
 *
 * `initial-receipt-oracle.ts` states the law, and
 * `initial-receipt-oracle-suite.ts` registers it for every host.
 *
 * Actual persisted receipts receive the same initial-cleanup law as the direct
 * controlled receipt owner. Each host holds its first persisted row read; the
 * wrapper itself creates, applies or rejects the receipt. Child processes keep
 * native detached-rejection observations separate from Vitest's own handlers.
 */
import { registerInitialReceiptConformance } from './initial-receipt-oracle-suite'
import { observeNodePersistedInitialReceipt } from './persisted-initial-receipt-node-driver'

for (const { host, property } of [
  {
    host: `controlled`,
    property: `adapter.powersync-direct.initial-receipt-cleanup.persisted-controlled`,
  },
  {
    host: `node-sqlite`,
    property: `adapter.powersync-direct.initial-receipt-cleanup.persisted-node-sqlite`,
  },
] as const)
  registerInitialReceiptConformance(
    property,
    (history) => observeNodePersistedInitialReceipt(history, host),
    {
      owns: [`src/index.ts#powerSyncCollectionOptions`],
      limits: `Three source keys, one complete initial transaction, actual persistence applied receipt and cleanup, ${host} storage, and native Node detached-rejection events. This checks receiving cancellation through persistence; it does not establish saved-row durability, browser events or a deployed PowerSync service.`,
    },
  )
