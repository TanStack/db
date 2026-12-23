// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that a metadata write that applies after its row's delete is dropped, and a
 * metadata-free recreation does not revive it, checked at each committed action
 * in every receiving sync run and in durable storage. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.applyCommittedTx` and
 * `src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`. The
 * law, its authority and its limits are in
 * `sync-metadata-recreation-campaign-oracle.ts`.
 *
 * ```ts
 * begin(); write({ type: 'delete', key }); metadata.row.set(key, m); commit() // → the set is dropped (decision 23)
 * a later metadata-free update that recreates the row                         // → revives no metadata, in any sync run or in storage
 * a later metadata write, delete, truncate or reset                           // → decides the row's metadata
 * ```
 *
 * Same session judgment over controlled persistence and actual native SQLite.
 */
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
