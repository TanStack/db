// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that row metadata follows the exact admitting cache claims and the current
 * core sync run, checked on every receiver's rows and metadata after each
 * claim, restart and write. It owns `src/persisted.ts`,
 * `src/sqlite-core-adapter.ts` and `src/broadcast-coordinator.ts`. The law, its
 * authority and its limits are in
 * `sync-metadata-cache-lineage-campaign-oracle.ts`.
 *
 * ```ts
 * metadata.row.get(key) after a cache claim changes         // → follows the exact admitting claim and the current sync run
 * a retired live claim                                      // → keeps its authority
 * an expired claim                                          // → cannot borrow peer or head authority
 * collection.cleanup(), then a restart on unchanged storage // → restores fresh source and hydration authority
 * ```
 *
 * Actual native SQLite, Browser coordinator and Node Web Locks receiving.
 */
import { registerMetadataCacheLineage } from './sync-metadata-cache-lineage-campaign-oracle'
import { receiveNativeMetadataCacheLineage } from './sync-metadata-cache-lineage-native-driver'

registerMetadataCacheLineage({
  property: `sync-metadata-session.sqlite-cache-lineage`,
  owns: [
    `src/persisted.ts`,
    `src/sqlite-core-adapter.ts`,
    `src/broadcast-coordinator.ts`,
  ],
  receive: receiveNativeMetadataCacheLineage,
})
