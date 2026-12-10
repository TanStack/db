/**
 * Native SQLite receives the independently specified per-page decode law. The
 * mutation-refusal property of the same suite registers in
 * `batch-decode-mutation-refusal-oracle.property.test.ts`, so that CI can run
 * the two properties' parts as separate processes.
 */
import { observeNativeBatchDecode } from './batch-decode-driver'
import { registerNativeBatchDecode } from './batch-decode-oracle-suite'
import { openNativeReceivingDatabase } from './native-receiving-host'

registerNativeBatchDecode(
  `adapter.powersync.batch-decode`,
  (h, id) => observeNativeBatchDecode(openNativeReceivingDatabase, h, id),
  {
    owns: [`src/powersync.ts#powerSyncCollectionOptions`],
  },
)
