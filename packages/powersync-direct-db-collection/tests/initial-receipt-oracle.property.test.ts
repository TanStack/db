/**
 * This oracle owns, for the direct PowerSync adapter on Node, the promise that
 * cleanup owns a sync run's held initial receipt: the Collection ends empty
 * and cleaned up, and no rejected receipt continuation escapes. It owns
 * `powerSyncCollectionOptions`.
 *
 * ```ts
 * await collection.cleanup()
 *   // → status 'cleaned-up' with no rows, whether the initial receipt was still held or had applied
 *   // → no detached rejection escapes from the receipt's continuation
 * ```
 *
 * Native Node receives the cleanup law with actual detached-error events.
 * `initial-receipt-oracle.ts` states the law, and
 * `initial-receipt-oracle-suite.ts` registers it for every host.
 */
import { observeInitialReceipt } from './initial-receipt-driver'
import { registerInitialReceiptConformance } from './initial-receipt-oracle-suite'

registerInitialReceiptConformance(
  `adapter.powersync-direct.initial-receipt-cleanup`,
  observeInitialReceipt,
  {
    owns: [`src/index.ts#powerSyncCollectionOptions`],
    limits: `Three numeric source keys, one complete initial transaction, one cleanup, and actual Node detached-rejection events at a controlled asynchronous commit boundary. This does not establish SQLite durability, native browser cancellation, or a real PowerSync network service.`,
  },
)
