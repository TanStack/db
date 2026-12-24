// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that an explicit metadata write equal to a seed's closes the row's metadata
 * to later seeds, checked on this tab's source reads (`metadata.row.get`), its
 * rows and the stored metadata after every step. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
 * `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe` and
 * `src/persisted.ts#PersistedCollectionRuntime.applyTargetedInvalidationUnsafe`.
 * The law, its authority and its limits are in
 * `sync-metadata-overlap-grammar-oracle.ts`.
 *
 * ```ts
 * metadata.row.set(key, m), with m equal to the seed's metadata // → closes row `key`'s metadata to later seeds
 * metadata.row.delete(key), where the seed had no metadata      // → closes it too
 * a later seed of the row                                       // → still updates the row's data
 * ```
 *
 * An explicit metadata write equal to a seed, over native SQLite.
 */
import { registerOverlapGrammar } from './sync-metadata-overlap-grammar-oracle'
import { runSessionGrammarRequest } from './sync-metadata-session-grammar-host'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'

registerOverlapGrammar({
  property: `sync-metadata-session.sqlite-overlap`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.applyTargetedInvalidationUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})
