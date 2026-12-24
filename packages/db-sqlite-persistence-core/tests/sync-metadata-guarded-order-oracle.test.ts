// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that a source-progress guard changes admission, not metadata's commit order,
 * checked on this tab's source reads (`metadata.row.get`), its rows and the
 * stored metadata after every step. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
 * `src/persisted.ts#PersistedCollectionRuntime.recordDurableSourceCommit`,
 * `src/persisted.ts#PersistedCollectionRuntime.noteRunWrites` and
 * `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`. The
 * law, its authority and its limits are in
 * `sync-metadata-guarded-order-grammar-oracle.ts`.
 *
 * ```ts
 * peer metadata M withheld; this tab's guarded write N is accepted // → N supersedes M on the same object, or on every object when N truncates
 * the guarded write N is refused                                   // → writes nothing; a later seed and then M decide the row
 * ```
 *
 * Actual native SQLite admission and certified source reply.
 */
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
