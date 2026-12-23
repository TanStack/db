// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that a withheld named peer transaction's late notice reveals it at its
 * original position and refines the unknown read through it, without authoring
 * it again, checked on this tab's source reads (`metadata.row.get`), its rows
 * and the stored metadata after every step. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
 * `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
 * `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe` and
 * `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`. The
 * law, its authority and its limits are in
 * `sync-metadata-named-detail-grammar-oracle.ts`.
 *
 * ```ts
 * peer deletes row 1 in X with its notice withheld; this tab reconciles through X // → a held seed keeps row 1; the read infers only X's durable delete
 * X's notice arrives after a local update N of row 1                              // → N keeps the kind and merged row it was issued with
 * N writes no metadata                                                            // → row 1 keeps its metadata
 * a later unknown read                                                            // → judges only the stored objects that changed (D15)
 * ```
 *
 * Actual SQLite exact-ID reconciliation and original named callback.
 */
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
