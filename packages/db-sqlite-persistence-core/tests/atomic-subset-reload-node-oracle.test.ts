// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { oracleProperty } from '../../db/tests/oracle-property'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { SQLiteCorePersistenceAdapter } from '../src'
import { createSerializedNodeSqliteDriver } from './helpers/node-sqlite-driver'
import {
  atomicSubsetReloadOptions,
  atomicSubsetReloadRetirementOptions,
} from './atomic-subset-reload-campaign-oracle'
import { runAtomicSubsetReload } from './atomic-subset-reload-driver'

const runNode: Parameters<typeof atomicSubsetReloadOptions>[0] = async (
  history,
) => {
  const directory = mkdtempSync(join(tmpdir(), `atomic-subset-reload-`))
  const filename = join(directory, `shared.sqlite`)
  const databases = [new DatabaseSync(filename), new DatabaseSync(filename)]
  const adapters = databases.map(
    (database) =>
      new SQLiteCorePersistenceAdapter({
        driver: createSerializedNodeSqliteDriver(database),
        schemaVersion: 1,
        pullSinceReloadThreshold: 0,
      }),
  )
  return retainOracleCleanupObservation(
    () =>
      runAtomicSubsetReload(history, {
        reader: adapters[0]!,
        peer: adapters[1]!,
        collectionId: `atomic-subset-reload`,
        reset: async (target) => {
          // A real schema reset advances collection_reset_epoch. Return to
          // schema1 before resuming its still-current receiving adapter.
          for (const schemaVersion of [2, 1]) {
            const adapter = new SQLiteCorePersistenceAdapter({
              driver: createSerializedNodeSqliteDriver(databases[1]!),
              schemaVersion,
              schemaMismatchPolicy: `reset`,
            })
            await adapter.loadResumeSnapshot(target, { includeRows: false })
          }
        },
      }),
    [
      ...databases.map((database) => () => database.close()),
      () => rmSync(directory, { recursive: true, force: true }),
    ],
  )
}

const options = atomicSubsetReloadOptions(runNode)
const retirementOptions = atomicSubsetReloadRetirementOptions(runNode)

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
