/**
 * This oracle owns native PowerSync's promise for SQLite pages that its
 * schema decodes or refuses, checked on the Collection's rows, status and
 * error after the source batch, over the installed Node SDK. It owns
 * `src/powersync.ts#powerSyncCollectionOptions`.
 *
 * ```ts
 * collection.preload() // → earlier accepted pages stay; the refused page adds no rows
 *                      // → rejects, when an initial eager page is refused
 *                      // → keeps a ready source's rows with a terminal sync error, when a live page is refused
 * collection.cleanup() // → then a new sync run can admit the corrected source rows
 * ```
 *
 * The full law, its model and its check live in `batch-decode-oracle.ts` and
 * `batch-decode-oracle-suite.ts`; this receiver adds the Node host.
 *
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
