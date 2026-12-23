// @vitest-environment node
/**
 * This oracle owns, on RxDB with persistence on the controlled and the
 * node-sqlite host, the promise that cleanup owns a sync run's held initial
 * receipt: the Collection ends empty and cleaned up, and no rejected receipt
 * continuation escapes. It owns
 * `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * await collection.cleanup() // → status 'cleaned-up' with no rows, whether the initial receipt was still held or had applied
 *                            // → no detached rejection escapes from the receipt's continuation
 * ```
 *
 * `powersync-direct-db-collection/tests/initial-receipt-oracle.ts` states the
 * law, and `initial-receipt-oracle-suite.ts` registers it for every host.
 *
 * Real RxDB initial queries and actual persistence deferred receipts receive
 * the shared cleanup grammar and judgment on controlled and Node SQLite hosts.
 * The baseline read stays held until the actual source receipt exists. A child
 * process records native detached rejections after cleanup settles.
 */
import { registerInitialReceiptConformance } from '../../powersync-direct-db-collection/tests/initial-receipt-oracle-suite'
import { observeNodeRxdbPersistedInitialReceipt } from './persisted-initial-receipt-node-driver'

for (const { host, property } of [
  {
    host: `controlled`,
    property: `adapter.rxdb.persisted-initial-receipt.controlled`,
  },
  {
    host: `node-sqlite`,
    property: `adapter.rxdb.persisted-initial-receipt.node-sqlite`,
  },
] as const)
  registerInitialReceiptConformance(
    property,
    (history) => observeNodeRxdbPersistedInitialReceipt(history, host),
    {
      owns: [`src/rxdb.ts#rxdbCollectionOptions`],
      limits: `Three source keys including an empty result, actual RxDB memory-storage queries, a genuine persisted deferred receipt, ${host} persistence, and native Node detached-rejection events. No saved-demand completeness, remote replication, browser events, or accepted receipt held after admission.`,
      receiveFault: (history, mode) =>
        observeNodeRxdbPersistedInitialReceipt(
          history,
          host,
          mode === `mismatch-and-cleanup`,
          true,
        ),
    },
  )
