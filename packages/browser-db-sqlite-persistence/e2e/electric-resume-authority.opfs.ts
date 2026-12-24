import { openBrowserWASQLiteOPFSDatabase } from '../src/index'
import { BrowserWASQLiteDriver } from '../src/wa-sqlite-driver'
import { recordGuardedSourceSlot } from '../../db-sqlite-persistence-core/tests/guarded-source-slot-driver'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { recordElectricSeedContinuation } from '../tests/electric-seed-continuation-sdk-driver'
import { recordElectricPrefixAuthority } from '../tests/electric-prefix-authority-sdk-driver'
import type { GuardCollisionHistory } from '../../db-sqlite-persistence-core/tests/guarded-source-slot-oracle'
import type { PrefixAuthorityHistory } from '../../db-sqlite-persistence-core/tests/source-prefix-authority-oracle'
import type {
  SeedContinuationHistory,
  seedContinuationModel,
} from '../../db-sqlite-persistence-core/tests/source-progress-seed-continuation-oracle'

async function runElectricSeedContinuation(
  history: SeedContinuationHistory,
  authored: ReturnType<typeof seedContinuationModel>,
) {
  const uniqueId = crypto.randomUUID()
  const id = `electric-seed-${uniqueId}`
  return recordElectricSeedContinuation(
    history,
    authored,
    // The VFS allows 64 path bytes, including SQLite's journal suffix.
    () =>
      openBrowserWASQLiteOPFSDatabase({
        databaseName: `es-${uniqueId}.sqlite`,
      }),
    id,
  )
}
async function runElectricPrefixAuthority(history: PrefixAuthorityHistory) {
  const uniqueId = crypto.randomUUID()
  const id = `electric-prefix-${uniqueId}`
  return recordElectricPrefixAuthority(
    history,
    await openBrowserWASQLiteOPFSDatabase({
      databaseName: `ep-${uniqueId}.sqlite`,
    }),
    id,
  )
}

/**
 * This receiver supplies real OPFS SQLite and a persisted Collection. The shared
 * recorder injects a malformed allocated position; it makes no claim that an
 * Electric SDK or an elected Browser coordinator produces that fault.
 */
async function runGuardedSourceSlot(history: GuardCollisionHistory) {
  const database = await openBrowserWASQLiteOPFSDatabase({
    databaseName: `gs-${crypto.randomUUID()}.sqlite`,
  })
  const driver = new BrowserWASQLiteDriver({ database })
  return retainOracleCleanupObservation(
    () => recordGuardedSourceSlot(history, driver),
    [() => driver.close()],
  )
}

declare global {
  interface Window {
    runElectricSeedContinuation: typeof runElectricSeedContinuation
    runElectricPrefixAuthority: typeof runElectricPrefixAuthority
    runGuardedSourceSlot: typeof runGuardedSourceSlot
  }
}
window.runElectricSeedContinuation = runElectricSeedContinuation
window.runElectricPrefixAuthority = runElectricPrefixAuthority
window.runGuardedSourceSlot = runGuardedSourceSlot
