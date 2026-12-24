// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that cleanup invalidates a held old recovery, and a restart on unchanged
 * storage restores durable metadata, checked on the restarted Collection's rows
 * and metadata after the old notice and callback arrive. It owns
 * `src/persisted.ts`, `src/broadcast-coordinator.ts` and
 * `src/sqlite-core-adapter.ts`. The law, its authority and its limits are in
 * `sync-metadata-cleanup-lineage-campaign-oracle.ts`.
 *
 * ```ts
 * collection.cleanup() during a held old recovery       // → invalidates that recovery
 * a restart of the same Collection on unchanged storage // → uses a fresh claim and restores durable metadata
 * the old run's notice and callback arrive later        // → the restart keeps its own later rows and metadata
 * ```
 *
 * Real SQLite/Collection/coordinator receiving for cleanup lineage.
 */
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
