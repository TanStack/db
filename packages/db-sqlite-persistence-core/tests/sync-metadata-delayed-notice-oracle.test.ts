// @vitest-environment node
/** Native original-transaction delivery through the actual coordinator. */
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
