// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { registerElectricGuardedAdmission } from '../../electric-db-collection/tests/electric-guarded-admission-oracle'
import { registerElectricCausalOutage } from '../../electric-db-collection/tests/electric-causal-outage-oracle'
import { recordElectricCausalOutageSDK } from './electric-causal-outage-sdk-driver'
import { receiveElectricGuardedAdmissionNative } from './electric-guarded-admission-receiving'
import { recordElectricResetDelivery } from './electric-reset-delivery-driver'
import { registerElectricResetDelivery } from './electric-reset-delivery-oracle'
import { recordElectricDelivery } from './electric-source-delivery-sdk-driver'
import { registerElectricDelivery } from './electric-source-delivery-sdk-oracle'
import { createWASQLiteTestDatabase } from './helpers/wa-sqlite-test-db'

async function withDatabase<
  T extends { cleanupErrors?: ReadonlyArray<string> },
>(
  run: (
    database: ReturnType<typeof createWASQLiteTestDatabase>,
    id: string,
  ) => Promise<T>,
) {
  const directory = await mkdtemp(join(tmpdir(), `electric-delivery-`))
  return retainOracleCleanupObservation(
    () =>
      run(
        createWASQLiteTestDatabase({
          filename: join(directory, `cache.sqlite`),
        }),
        basename(directory),
      ),
    [() => rm(directory, { recursive: true, force: true })],
  )
}

registerElectricDelivery(
  (plan) => withDatabase((db, id) => recordElectricDelivery(plan, db, id)),
  {
    id: `browser.electric-source-delivery-sdk`,
    host: `native Node SQLite with Browser coordination`,
    owns: [
      `src/browser-persistence.ts`,
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
    ],
  },
)

registerElectricResetDelivery(
  (plan) => withDatabase((db, id) => recordElectricResetDelivery(plan, db, id)),
  {
    id: `browser.electric-reset-delivery-sdk`,
    host: `native Node SQLite with Browser coordination`,
    owns: [
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
    ],
  },
)

registerElectricGuardedAdmission(receiveElectricGuardedAdmissionNative, {
  id: `browser.electric-guarded-admission-sdk`,
  host: `installed Electric SDK, controlled HTTP and native SQLite with two Browser coordinators`,
  owns: [
    `src/browser-persistence.ts`,
    `src/browser-coordinator.ts`,
    `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
  ],
  // Every collection, provider, coordinator and database release and the
  // directory removal run first; each then fails. A reported release failure
  // shows that its release ran, so the receiver owes all five reports.
  cleanupFault: {
    receive: (plan) =>
      receiveElectricGuardedAdmissionNative(plan, {
        afterCleanup: (resource) => {
          throw new Error(`injected ${resource} release`)
        },
        removeDirectory: async (directory) => {
          await rm(directory, { recursive: true, force: true })
          throw new Error(`injected directory removal`)
        },
      }),
    reports:
      /^(?=[^]*injected collection release)(?=[^]*injected provider release)(?=[^]*injected coordinator release)(?=[^]*injected database release)(?=[^]*injected directory removal)/,
  },
})

registerElectricCausalOutage(
  (history, fault) =>
    withDatabase((database, id) =>
      recordElectricCausalOutageSDK(history, database, id, fault),
    ),
  {
    id: `browser.electric-causal-outage-sdk`,
    host: `installed Electric SDK and native SQLite with a real Browser coordinator`,
    owns: [
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
      `../db-sqlite-persistence-core/src/persisted.ts#createWrappedSyncConfig`,
      `src/browser-coordinator.ts#BrowserCollectionCoordinator.requestApplyCommittedTx`,
    ],
  },
)
