/**
 * This oracle owns native PowerSync's promise for when a local mutation's
 * transaction settles, checked on its settlement and the Collection's rows
 * over the installed Node SDK. It owns
 * `src/powersync.ts#powerSyncCollectionOptions`,
 * `src/PowerSyncTransactor.ts#PowerSyncTransactor.applyTransaction` and
 * `src/PendingOperationStore.ts`.
 *
 * ```ts
 * collection.update(key, (row) => { row.value = 2 }) // → its transaction fulfills only after its own Collection stages the SQLite operation
 *                                                    // → rejects, not waits, when fatal decoder refusal stops the sync run
 * peer.insert(row)                                   // → does not confirm the other Collection's mutation on the same table
 * ```
 *
 * The full law, its model and its check live in `batch-decode-oracle.ts` and
 * `batch-decode-oracle-suite.ts`; this receiver adds the Node host.
 *
 * Native SQLite receives the mutation-refusal law of the batch-decode suite:
 * a native mutation fulfills only after its own Collection stages the observed
 * operation, and fatal decoder refusal rejects unconfirmed handlers. The decode
 * property registers in `batch-decode-conformance-oracle.property.test.ts`.
 */
import { registerNativeMutationRefusal } from './batch-decode-oracle-suite'
import { observeNativeMutationRefusal } from './batch-decode-mutation-driver'
import { openNativeReceivingDatabase } from './native-receiving-host'

registerNativeMutationRefusal(
  `adapter.powersync.batch-decode.mutations`,
  (history, id) =>
    observeNativeMutationRefusal(openNativeReceivingDatabase, history, id),
  {
    owns: [
      `src/powersync.ts#powerSyncCollectionOptions`,
      `src/PowerSyncTransactor.ts#PowerSyncTransactor.applyTransaction`,
      `src/PendingOperationStore.ts`,
    ],
  },
)
