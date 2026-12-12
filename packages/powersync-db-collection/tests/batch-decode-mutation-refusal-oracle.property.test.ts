/**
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
