// @vitest-environment node
/** A later write learned only from the retained journal, over native SQLite. */
import { registerJournalOnlyGrammar } from './sync-metadata-journal-only-grammar-oracle'
import { runSessionGrammarRequest } from './sync-metadata-session-grammar-host'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'

registerJournalOnlyGrammar({
  property: `sync-metadata-session.sqlite-journal-only-n`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})
