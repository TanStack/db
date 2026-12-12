// @vitest-environment node
/**
 * Real browser SQLite receives the native mutation-refusal judgment of the
 * batch-decode suite. The decode property has its own receiver,
 * `native-powersync-batch-decode-oracle.browser.test.ts`.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerNativeMutationRefusal } from '../../powersync-db-collection/tests/batch-decode-oracle-suite'
import { startAdapterChromium } from '../tests/adapter-chromium-host'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/native-powersync-receiving.opfs.html`,
    ready: `runNativePowerSyncBatchDecode`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

registerNativeMutationRefusal(
  `adapter.powersync.batch-decode.mutations.chromium`,
  async (history, id) => {
    const host = browser
    if (!host)
      throw new Error(`Native Chromium mutation receiving host did not start`)
    return host.captureFreshHistory((page) =>
      page.evaluate(
        ({ history: input, id: key }) =>
          window.runNativePowerSyncMutationRefusal(input, key),
        { history, id },
      ),
    )
  },
  {
    owns: [
      `../powersync-db-collection/src/powersync.ts#powerSyncCollectionOptions`,
      `../powersync-db-collection/src/PowerSyncTransactor.ts#PowerSyncTransactor.applyTransaction`,
      `../powersync-db-collection/src/PendingOperationStore.ts`,
    ],
  },
)
