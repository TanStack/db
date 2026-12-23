// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that a Collection keeps its originating schema-bound adapter after another
 * Collection resolves the same logical ID, and its stale durable operations
 * cannot change current-schema data, checked on the current-schema rows and on
 * each operation's outcome. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.persistAndBroadcastExternalSyncTransactionUnsafe`,
 * `src/persisted.ts#SingleProcessCoordinator.requestApplyCommittedTx` and
 * `src/sqlite-core-adapter.ts`. The law, its authority and its limits are in
 * `sync-metadata-schema-factory-campaign-oracle.ts`.
 *
 * ```ts
 * a stale Collection reads, writes directly or applies source work after a newer schema resolution // → rejects without changing current-schema data
 * same-schema source work                                                                          // → becomes completely durable, or rejects with the named durability failure and admits no suffix
 * ```
 *
 * Each registration resolves real schema-aware factories over native SQLite.
 */
import { receiveNativeSchemaFactory } from '../../browser-db-sqlite-persistence/tests/sync-metadata-schema-factory-native-driver'
import { registerSchemaFactory } from './sync-metadata-schema-factory-campaign-oracle'

registerSchemaFactory({
  property: `sync-metadata-session.node-schema-factory`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.persistAndBroadcastExternalSyncTransactionUnsafe`,
    `src/persisted.ts#SingleProcessCoordinator.requestApplyCommittedTx`,
    `src/sqlite-core-adapter.ts`,
  ],
  receive: (history, fault) =>
    receiveNativeSchemaFactory(history, `node`, fault),
})
registerSchemaFactory({
  property: `sync-metadata-session.browser-schema-factory-native`,
  owns: [
    `src/persisted.ts`,
    `src/broadcast-coordinator.ts`,
    `src/sqlite-core-adapter.ts`,
  ],
  receive: (history, fault) =>
    receiveNativeSchemaFactory(history, `browser`, fault),
})
