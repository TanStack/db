// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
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
