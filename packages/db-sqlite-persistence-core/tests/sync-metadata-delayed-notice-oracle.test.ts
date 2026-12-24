// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the sync
 * metadata session receiving laws of
 * `sync-metadata-delayed-notice-grammar-oracle.ts`,
 * `sync-metadata-coherent-late-journal-grammar-oracle.ts`, checked on this
 * tab's source reads (`metadata.row.get`), its rows and the stored metadata
 * after every step. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
 * `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe` and
 * `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`. Each
 * module states its law, authority and limits.
 *
 * ```ts
 * peer commits metadata M on row 2 with its notice withheld; a later effect, a baseline read, then M's notice // → a later same-key write or a known source truncate wins over M
 *                                                                                                             // → an unrelated write or a metadata-free update keeps M
 * an actually dropped row                                                                                     // → is a source delete: its clear governs older M and later seeds
 * fresh named metadata afterward                                                                              // → applies
 * a coherent read finds peer write M in storage                                                               // → infers M; M's late notice keeps it
 * a later peer write N loses its notice, and a later delivered write exposes the journal                      // → N applies at its original position after M, also a named clear or a write equal to what this tab reads
 * ```
 *
 * Native original-transaction delivery through the actual coordinator.
 */
import { registerDelayedNoticeGrammar } from './sync-metadata-delayed-notice-grammar-oracle'
import { runSessionGrammarRequest } from './sync-metadata-session-grammar-host'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'
// The coherent read now runs on the shared grammar:
// sync-metadata-coherent-read-grammar-oracle.test.ts.
import { registerLateJournalGrammar } from './sync-metadata-coherent-late-journal-grammar-oracle'

registerLateJournalGrammar({
  property: `sync-metadata-session.sqlite-coherent-late-journal`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.sqlite-delayed-notice-dropped-row`,
  variant: `dropped-row`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.sqlite-delayed-notice`,
  variant: `ordinary`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.sqlite-delayed-notice-informed-recovery`,
  variant: `informed-recovery`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.sqlite-delayed-notice-unwritten-prefix`,
  variant: `unwritten-prefix`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})
