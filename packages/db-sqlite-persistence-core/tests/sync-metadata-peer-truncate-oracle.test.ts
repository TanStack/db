// @vitest-environment node
/** The actual SQLite/coordinator path supplies source-operation evidence. */
import { runSessionGrammarRequest } from './sync-metadata-session-grammar-host'
import { registerPeerTruncateGrammar } from './sync-metadata-peer-truncate-grammar-oracle'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'

registerPeerTruncateGrammar({
  property: `sync-metadata-session.sqlite-peer-source-truncate`,
  owns: [
    `src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.publishCommittedTx`,
    `src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.handleReconcileCommittedTx`,
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`,
  ],
  host: `Native SQLite`,
  receive: (request) =>
    runSessionGrammarRequest(request, (grammar) =>
      createSQLiteDriver(grammar, request.role, request.reloadThreshold),
    ),
})
