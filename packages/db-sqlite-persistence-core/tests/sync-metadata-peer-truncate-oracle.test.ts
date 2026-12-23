// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that a peer's truncate or row delete is judged by what storage holds, checked
 * on this tab's source reads (`metadata.row.get`), its rows and the stored
 * metadata after every step. It owns
 * `src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.publishCommittedTx`,
 * `src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.handleReconcileCommittedTx`,
 * `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe` and
 * `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe`. The
 * law, its authority and its limits are in
 * `sync-metadata-peer-truncate-grammar-oracle.ts`.
 *
 * ```ts
 * a peer truncates or deletes row 1; this tab learns it by a full reload // → the reload infers only the stored objects that changed
 *                                                                        // → a dropped row is a source delete and clears its metadata
 * newer local metadata during an older reconciliation                    // → survives
 * fresh named writes afterward                                           // → apply
 * ```
 *
 * The actual SQLite/coordinator path supplies source-operation evidence.
 */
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
