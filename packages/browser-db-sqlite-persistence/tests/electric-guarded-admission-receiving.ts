import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { recordElectricGuardedAdmissionSDK } from './electric-guarded-admission-sdk-driver'
import { createWASQLiteTestDatabase } from './helpers/wa-sqlite-test-db'
import type { startAdapterChromium } from './adapter-chromium-host'
import type { ElectricGuardedCleanupResource } from './electric-guarded-admission-sdk-driver'
import type { BrowserWASQLiteDatabase } from '../src/browser-persistence'
import type { ElectricAdmissionPlan } from '../../electric-db-collection/tests/electric-guarded-admission-oracle'
import type {} from '../e2e/electric-source-delivery-sdk.opfs'

/** The exact native callback registered by the SDK oracle, including tempdir cleanup. */
export async function receiveElectricGuardedAdmissionNative(
  plan: ElectricAdmissionPlan,
  options: {
    openDatabase?: (filename: string) => Promise<BrowserWASQLiteDatabase>
    removeDirectory?: (directory: string) => Promise<void>
    afterCleanup?: (resource: ElectricGuardedCleanupResource) => void
    diagnostic?: (checkpoint: string, value: unknown) => void
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), `electric-guarded-admission-`))
  return retainOracleCleanupObservation(
    () =>
      recordElectricGuardedAdmissionSDK(
        plan,
        () =>
          options.openDatabase
            ? options.openDatabase(join(directory, `cache.sqlite`))
            : Promise.resolve(
                createWASQLiteTestDatabase({
                  filename: join(directory, `cache.sqlite`),
                }),
              ),
        basename(directory),
        options.diagnostic,
        options.afterCleanup,
      ),
    [
      () =>
        options.removeDirectory
          ? options.removeDirectory(directory)
          : rm(directory, { recursive: true, force: true }),
    ],
  )
}

/** A completed OPFS trace reaches the shared comparison before diagnostics fail. */
export async function receiveElectricGuardedAdmissionOPFS(
  browser: Pick<
    Awaited<ReturnType<typeof startAdapterChromium>>,
    `captureFreshHistory`
  >,
  plan: ElectricAdmissionPlan,
) {
  const result = await browser.captureFreshHistory(async (page) => ({
    recorded: await page.evaluate(
      (input) => window.runElectricGuardedAdmission(input),
      plan,
    ),
    cleanupErrors: [] as ReadonlyArray<string>,
  }))
  console.info(
    `Electric SDK OPFS receiving boundaries`,
    JSON.stringify(result.recorded.diagnostics),
  )
  return {
    trace: result.recorded.trace,
    cleanupErrors: [
      ...result.recorded.cleanupErrors,
      ...result.cleanupErrors,
      ...result.browserErrors,
    ],
  }
}
