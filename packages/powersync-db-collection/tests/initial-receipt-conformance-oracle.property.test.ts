/**
 * This oracle owns native PowerSync's promise that cleanup retires an eager
 * sync run whose initial applied receipt is held or has applied, checked on
 * the public snapshot after cleanup settles and on Node detached-rejection
 * events. It owns `src/powersync.ts#powerSyncCollectionOptions`.
 *
 * ```ts
 * collection.cleanup() // → an empty cleaned-up public snapshot, while the initial receipt is held or after it applied
 *                      // → no detached rejection escapes, when the held receipt later rejects
 * ```
 *
 * The law, its model and its check live in
 * `powersync-direct-db-collection/tests/initial-receipt-oracle.ts` and its
 * suite; this receiver adds persisted acceptance on the controlled and the
 * node-sqlite storage host.
 *
 * Native PowerSync's real SQLite startup receives the shared initial-receipt
 * cleanup law through actual persisted acceptance on each Node storage host.
 * The imported grammar, model and comparison judge both cleanup schedules.
 */
import { registerInitialReceiptConformance } from '../../powersync-direct-db-collection/tests/initial-receipt-oracle-suite'
import { observeNodePowerSyncInitialReceipt } from './initial-receipt-driver'

for (const { host, property } of [
  {
    host: `controlled`,
    property: `adapter.powersync.initial-receipt-cleanup.persisted-controlled`,
  },
  {
    host: `node-sqlite`,
    property: `adapter.powersync.initial-receipt-cleanup.persisted-node-sqlite`,
  },
] as const)
  registerInitialReceiptConformance(
    property,
    (history) => observeNodePowerSyncInitialReceipt(history, host),
    {
      owns: [`src/powersync.ts#powerSyncCollectionOptions`],
      receiveFault: (history, mode) =>
        observeNodePowerSyncInitialReceipt(history, host, mode),
      limits: `Three source keys including an empty result, real native PowerSync SQLite reads, actual persisted deferred receipt and cleanup, ${host} wrapper storage, and native Node detached-rejection events. This does not cover remote PowerSync replication, saved-row durability, browser events, or accepted core receipts held by optimistic transactions.`,
    },
  )
