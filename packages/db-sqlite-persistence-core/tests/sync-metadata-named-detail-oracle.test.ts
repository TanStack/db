// @vitest-environment node
/** Actual SQLite exact-ID reconciliation and original named callback. */
import { runSessionGrammarRequest } from './sync-metadata-session-grammar-host'
import { registerNamedDetailGrammar } from './sync-metadata-named-detail-grammar-oracle'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'

registerNamedDetailGrammar({
  property: `sync-metadata-session.sqlite-named-detail`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})
