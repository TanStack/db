// @vitest-environment node
/**
 * This oracle owns, on native Node with the installed Electric SDK, the
 * Electric source-delivery laws of
 * `source-progress-seed-continuation-oracle.ts`,
 * `electric-prefix-authority-oracle.ts`, checked on the Collection's rows,
 * health, waits and durable continuation after each delivery. It owns
 * `src/browser-persistence.ts`,
 * `../db-sqlite-persistence-core/src/persisted.ts` and
 * `../electric-db-collection/src/electric.ts#electricCollectionOptions`. Each
 * module states its law, authority and limits.
 *
 * ```ts
 * a partial source write over a hydration seed, then a compatible token // → certifies the provider's complete row, not the merged seed
 *                                                                       // → the applied source write decides the public and durable rows
 * a stale SDK callback after raw physical loss of a reinserted row      // → is not recorded as a source deletion
 * a consistent control                                                  // → keeps its complete source result
 * ```
 */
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
