// @vitest-environment node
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
