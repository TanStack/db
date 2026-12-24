// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that a later write learned only from the journal governs an older withheld
 * notice and later seeds, checked on this tab's source reads
 * (`metadata.row.get`), its rows and the stored metadata after every step. It
 * owns `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
 * `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
 * `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`
 * and `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`.
 * The law, its authority and its limits are in
 * `sync-metadata-journal-only-grammar-oracle.ts`.
 *
 * ```ts
 * peer metadata M withheld; a later write N reaches this tab only through the journal // → N governs M and later seeds, also when N equals what this tab reads or clears it
 * M's late notice                                                                     // → does not author M again after N
 * ```
 *
 * A later write learned only from the retained journal, over native SQLite.
 */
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
