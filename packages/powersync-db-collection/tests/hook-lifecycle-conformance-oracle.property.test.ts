/**
 * This oracle owns native PowerSync's promise for the work its load hooks
 * return, checked on load settlement, rows, health and cleanup calls over the
 * installed Node SDK. It owns `src/powersync.ts#powerSyncCollectionOptions`.
 *
 * ```ts
 * collection.preload()                                 // → rejects, when onLoad throws or rejects
 *                                                      // → admits the initial SQLite read, when onLoad succeeds
 * subscription.requestSnapshot({ onLoadSubsetResult }) // → rejects that attempt and keeps the ready source's health, when onLoadSubset fails
 *                                                      // → settles only after its rows' applied receipts, when onLoadSubset succeeds
 * collection.cleanup()                                 // → waits for a pending hook and calls the cleanup it returns once
 * subscription.unsubscribe()                           // → admits no rows and calls the returned cleanup once, when its onLoadSubset is pending
 * ```
 *
 * The law, its model and its check live in `hook-lifecycle-oracle.ts` and
 * `hook-lifecycle-oracle-suite.ts`.
 *
 * Real native PowerSync SQLite receives the hook lifecycle judgment.
 */
import { observePowerSyncHooks } from './hook-lifecycle-driver'
import { registerPowerSyncHooks } from './hook-lifecycle-oracle-suite'
import { openNativeReceivingDatabase } from './native-receiving-host'

registerPowerSyncHooks(
  `adapter.powersync.hook-lifecycle`,
  (h, id) => observePowerSyncHooks(openNativeReceivingDatabase, h, id),
  {
    owns: [`src/powersync.ts#powerSyncCollectionOptions`],
  },
)
