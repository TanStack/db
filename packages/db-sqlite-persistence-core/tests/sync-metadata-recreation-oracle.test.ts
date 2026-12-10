// @vitest-environment node
/** Same session judgment over controlled persistence and actual native SQLite. */
import { registerMetadataRecreation } from './sync-metadata-recreation-campaign-oracle'
import { recreationVariants } from './sync-metadata-recreation-history-oracle'
import { recordMetadataRecreation } from './sync-metadata-recreation-record'
import { receiveNativeRecreation } from './sync-metadata-recreation-native-driver'
import { createPersistedDriver } from './sync-metadata-session-persisted-driver'
import { sessionGrammarPaths } from './sync-metadata-session-paths'

registerMetadataRecreation({
  property: `sync-metadata-session.controlled-recreation`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.applyCommittedTx`,
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
  ],
  variants: [...recreationVariants, `reset`],
  roles: [undefined],
  realPeer: false,
  coldRestore: false,
  receive: (history, fault) => {
    const path = sessionGrammarPaths[history.path]
    return recordMetadataRecreation(
      history,
      () =>
        createPersistedDriver(
          true,
          true,
          false,
          true,
          path.fullRows,
          path.onDemand,
        ),
      undefined,
      fault,
    )
  },
})
registerMetadataRecreation({
  property: `sync-metadata-session.sqlite-recreation`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.applyCommittedTx`,
    `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadResumeSnapshot`,
  ],
  variants: recreationVariants,
  receive: receiveNativeRecreation,
})
