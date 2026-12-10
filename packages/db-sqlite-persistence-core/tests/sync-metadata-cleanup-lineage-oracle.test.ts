// @vitest-environment node
/** Real SQLite/Collection/coordinator receiving for cleanup lineage. */
import { registerMetadataCleanupLineage } from './sync-metadata-cleanup-lineage-campaign-oracle'
import { recordMetadataCleanupLineage } from './sync-metadata-cleanup-lineage-driver'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'
import { sessionGrammarPaths } from './sync-metadata-session-paths'

registerMetadataCleanupLineage({
  property: `sync-metadata-session.sqlite-cleanup-lineage`,
  owns: [
    `src/persisted.ts`,
    `src/broadcast-coordinator.ts`,
    `src/sqlite-core-adapter.ts`,
  ],
  receive: (history) =>
    recordMetadataCleanupLineage(history, () =>
      createSQLiteDriver(
        { ...sessionGrammarPaths[`on-demand`], fullRows: history.fullRows },
        history.role,
        0,
        undefined,
        true,
      ),
    ),
})
