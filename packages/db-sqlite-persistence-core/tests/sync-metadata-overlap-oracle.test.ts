// @vitest-environment node
/** An explicit metadata write equal to a seed, over native SQLite. */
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
