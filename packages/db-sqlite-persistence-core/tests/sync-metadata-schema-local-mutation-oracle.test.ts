// @vitest-environment node
/** Each registration resolves real schema-aware factories over native SQLite. */
import { createNativeSchemaFactoryHost } from '../../browser-db-sqlite-persistence/tests/sync-metadata-schema-factory-native-driver'
import { registerLocalMutationSchema } from './sync-metadata-schema-local-mutation-oracle'
import { recordLocalMutationSchema } from './sync-metadata-schema-local-mutation-driver'

registerLocalMutationSchema({
  property: `sync-metadata-session.node-schema-local-mutation`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.persistCollectionMutationsUnsafe`,
    `src/sqlite-core-adapter.ts`,
  ],
  host: `Node factory with its single-process coordinator`,
  receive: (h) =>
    recordLocalMutationSchema(h, () => createNativeSchemaFactoryHost(`node`)),
})
registerLocalMutationSchema({
  property: `sync-metadata-session.browser-schema-local-mutation-native`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.persistCollectionMutationsUnsafe`,
    `src/broadcast-coordinator.ts`,
    `src/sqlite-core-adapter.ts`,
  ],
  host: `Browser factory with a real BrowserCollectionCoordinator over native wa-sqlite`,
  receive: (h) =>
    recordLocalMutationSchema(h, () =>
      createNativeSchemaFactoryHost(`browser`),
    ),
})
