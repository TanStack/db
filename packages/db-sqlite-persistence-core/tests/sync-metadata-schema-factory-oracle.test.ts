// @vitest-environment node
/** Each registration resolves real schema-aware factories over native SQLite. */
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
