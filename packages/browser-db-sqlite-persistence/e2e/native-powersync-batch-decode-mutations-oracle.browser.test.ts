// @vitest-environment node
/**
 * This oracle owns, on native PowerSync over real browser SQLite, the promise
 * that a mutation is confirmed only by its own Collection's staged SQLite
 * operation, and that a fatal decoder refusal rejects the waiting handlers.
 * It owns `powerSyncCollectionOptions`,
 * `PowerSyncTransactor.applyTransaction` and `PendingOperationStore.ts`.
 *
 * ```ts
 * await collection.insert(row).isPersisted.promise
 *   // → fulfills only after this Collection stages the observed SQLite operation; a same-table peer's staging does not stand in
 *   // → rejects when a fatal decoder refusal comes first, also for a handler admitted after the refusal
 * await collection.cleanup() // → a restarted sync run does not revive the retired request's outcome
 * ```
 *
 * `powersync-db-collection/tests/batch-decode-oracle-suite.ts` states the law
 * and its limits.
 *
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
