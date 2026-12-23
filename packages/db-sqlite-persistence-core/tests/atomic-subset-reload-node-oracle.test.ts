// @vitest-environment node
/**
 * This oracle owns, on Node SQLite, the promise that every full reload
 * publishes collection metadata and both active demands from one durable
 * revision, checked on the public rows, both demands' results and collection
 * metadata after each reload. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe` and
 * `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadResumeSnapshotUnscheduled`.
 * The law, its authority and its limits are in
 * `atomic-subset-reload-campaign-oracle.ts`.
 *
 * ```ts
 * a notice, gap or reset reloads two active demands // → both demands and collection metadata come from one durable revision, never a mix of peer commits
 * collection.cleanup() during a reload              // → admits no further read of the ended sync run
 * ```
 */
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  atomicSubsetReloadOptions,
  atomicSubsetReloadRetirementOptions,
} from './atomic-subset-reload-campaign-oracle'
import { runNodeAtomicSubsetReload as runNode } from './atomic-subset-reload-node-driver'

const options = atomicSubsetReloadOptions(runNode)
const retirementOptions = atomicSubsetReloadRetirementOptions(runNode, {
  refusal: true,
})

oracleProperty({
  id: `persistence.atomic-subset-reload-node`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadResumeSnapshotUnscheduled`,
  ],
  ...options,
  check: options.check,
})

oracleProperty({
  id: `persistence.atomic-subset-reload-retirement-node`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
  ],
  ...retirementOptions,
  check: retirementOptions.check,
})
