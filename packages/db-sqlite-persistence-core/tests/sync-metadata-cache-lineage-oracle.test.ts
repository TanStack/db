// @vitest-environment node
/** Actual native SQLite, Browser coordinator and Node Web Locks receiving. */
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
