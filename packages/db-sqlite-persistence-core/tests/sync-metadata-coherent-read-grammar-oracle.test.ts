// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that a named peer write that commits between a recovery's response and its
 * storage read yields to the metadata that read infers, checked on this tab's
 * source reads (`metadata.row.get`), its rows and the stored metadata after
 * every step. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
 * `src/persisted.ts#PersistedCollectionRuntime.recoverFromSeqGapUnsafe` and
 * `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`. The
 * law, its authority and its limits are in
 * `sync-metadata-coherent-read-grammar-oracle.ts`.
 *
 * ```ts
 * peer writes M after this tab's recovery response, before the recovery reads storage // → the metadata the read infers wins over M
 * a read that finds only metadata this tab already knows                              // → supplies no authority against M
 * M's withheld notice arrives later                                                   // → reveals M at its original position
 * ```
 *
 * The coherent read over native SQLite and two real Browser coordinators.
 */
import { registerCoherentReadGrammar } from './sync-metadata-coherent-read-grammar-oracle'
import { runSessionGrammarRequest } from './sync-metadata-session-grammar-host'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'

registerCoherentReadGrammar({
  property: `sync-metadata-session.sqlite-coherent-read`,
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
