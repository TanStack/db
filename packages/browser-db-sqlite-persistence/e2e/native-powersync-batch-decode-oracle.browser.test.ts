// @vitest-environment node
/**
 * This oracle owns, on native PowerSync over real browser SQLite, the promise
 * that decoding admits whole SQLite pages and that a refused page stops the
 * sync run without losing earlier pages. It owns
 * `powerSyncCollectionOptions`.
 *
 * ```ts
 * createCollection(powerSyncCollectionOptions({ database, table, schema, syncBatchSize }))
 *   // → each complete page publishes whole, with its transformed keys and Date and boolean values
 *   // → when a page fails to decode, earlier accepted pages stay, the error is fatal, the watcher is released and that sync run applies no later page
 *   // → a refused page grants no authority over rows hydrated later
 * await collection.cleanup(); await collection.preload() // → a new sync run can load the valid source rows
 * ```
 *
 * `powersync-db-collection/tests/batch-decode-oracle-suite.ts` states the law
 * and its limits.
 *
 * Real browser SQLite receives the same native per-page decoding judgment. The
 * suite's mutation-refusal property has its own receiver,
 * `native-powersync-batch-decode-mutations-oracle.browser.test.ts`, so that
 * the E2E workflow can run the two properties' parts as separate entries.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerNativeBatchDecode } from '../../powersync-db-collection/tests/batch-decode-oracle-suite'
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

registerNativeBatchDecode(
  `adapter.powersync.batch-decode.chromium`,
  async (history, id) => {
    const host = browser
    if (!host)
      throw new Error(`Native Chromium decode receiving host did not start`)
    const observed = await host.captureFreshHistory((page) =>
      page.evaluate(
        ({ history: input, id: key }) =>
          window.runNativePowerSyncBatchDecode(input, key),
        { history, id },
      ),
    )
    return observed
  },
  {
    owns: [
      `../powersync-db-collection/src/powersync.ts#powerSyncCollectionOptions`,
    ],
  },
)
