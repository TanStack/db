// @vitest-environment node
/** Actual native SQLite admission and certified source reply. */
import { runSessionGrammarRequest } from './sync-metadata-session-grammar-host'
import { registerGuardedOrderGrammar } from './sync-metadata-guarded-order-grammar-oracle'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'

registerGuardedOrderGrammar({
  property: `sync-metadata-session.sqlite-guarded-order`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recordDurableSourceCommit`,
    `src/persisted.ts#PersistedCollectionRuntime.noteRunWrites`,
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})
