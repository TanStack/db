// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import {
  registerSeedContinuationProperty,
  seedContinuationModel,
  seedContinuationReceivingCalibrations,
} from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle'
import { recordElectricSeedContinuation } from './electric-seed-continuation-sdk-driver'
import { registerElectricPrefixAuthority } from './electric-prefix-authority-oracle'
import { recordElectricPrefixAuthority } from './electric-prefix-authority-sdk-driver'
import { createWASQLiteTestDatabase } from './helpers/wa-sqlite-test-db'

registerSeedContinuationProperty({
  id: `browser.electric-seed-continuation-sdk`,
  owns: [
    `src/browser-persistence.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
  ],
  driver: async (history) => {
    const directory = await mkdtemp(
      join(tmpdir(), `electric-seed-continuation-`),
    )
    return retainOracleCleanupObservation(
      () =>
        recordElectricSeedContinuation(
          history,
          seedContinuationModel(history),
          async () =>
            createWASQLiteTestDatabase({
              filename: join(directory, `cache.sqlite`),
            }),
          basename(directory),
        ),
      [() => rm(directory, { recursive: true, force: true })],
    )
  },
  calibrations: seedContinuationReceivingCalibrations,
})

registerElectricPrefixAuthority(
  async (history) => {
    const directory = await mkdtemp(
      join(tmpdir(), `electric-prefix-authority-`),
    )
    return retainOracleCleanupObservation(
      () =>
        recordElectricPrefixAuthority(
          history,
          createWASQLiteTestDatabase({
            filename: join(directory, `cache.sqlite`),
          }),
          basename(directory),
        ),
      [() => rm(directory, { recursive: true, force: true })],
    )
  },
  {
    id: `browser.electric-prefix-authority-sdk`,
    host: `native SQLite and Browser coordinator`,
    owns: [
      `src/browser-persistence.ts`,
      `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.hasAppliedSourcePrefix`,
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
    ],
  },
)
