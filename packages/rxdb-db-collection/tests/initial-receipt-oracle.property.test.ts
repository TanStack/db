// @vitest-environment node
/**
 * This oracle owns, on RxDB in Node, the promise that cleanup owns a sync
 * run's held initial receipt: the Collection ends empty and cleaned up, and
 * no rejected receipt continuation escapes. It owns
 * `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * await collection.cleanup() // → status 'cleaned-up' with no rows, whether the initial receipt was still held or had applied
 *                            // → no detached rejection escapes from the receipt's continuation
 * ```
 *
 * `powersync-direct-db-collection/tests/initial-receipt-oracle.ts` states the
 * law, and `initial-receipt-oracle-suite.ts` registers it for every host.
 * This receiver runs real RxDB memory storage and records Node's own
 * detached-error events.
 *
 * Actual RxDB storage and Node events receive the shared receipt cleanup law.
 */
import { registerInitialReceiptConformance } from '../../powersync-direct-db-collection/tests/initial-receipt-oracle-suite'
import { observeRxdbInitialReceiptNode } from './initial-receipt-node-driver'

registerInitialReceiptConformance(
  `adapter.rxdb.initial-receipt-cleanup`,
  observeRxdbInitialReceiptNode,
  {
    owns: [`src/rxdb.ts#rxdbCollectionOptions`],
    limits: `Three source keys from real RxDB memory storage, one genuine core applied receipt held by a persisting optimistic transaction, cleanup before/after application, and actual Node detached errors. No durable wrapper, server replication or arbitrary storage engine claim.`,
  },
)
