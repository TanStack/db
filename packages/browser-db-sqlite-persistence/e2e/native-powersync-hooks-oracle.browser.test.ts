// @vitest-environment node
/**
 * This oracle owns, on native PowerSync over real browser SQLite, the
 * lifecycle of the `onLoad` and `onLoadSubset` hooks: who owns the work they
 * start and the cleanup they return. It owns `powerSyncCollectionOptions`.
 *
 * ```ts
 * powerSyncCollectionOptions({ database, table, onLoad })
 *   // → a throwing or rejecting onLoad fails initial loading with status 'error'; a successful one admits the initial read
 * powerSyncCollectionOptions({ database, table, syncMode: 'on-demand', onLoadSubset })
 *   // → a failing onLoadSubset rejects only that load, and the source stays ready
 *   // → a successful subset load fulfills only after its rows apply
 * await collection.cleanup() // → waits for a pending hook and calls the cleanup it returns once; a retired hook publishes no rows
 * ```
 *
 * Real browser SQLite receives the same generated native hook lifecycle law.
 * `powersync-db-collection/tests/hook-lifecycle-oracle-suite.ts` and
 * `hook-lifecycle-oracle.ts` state the law and its limits. This receiver adds
 * the browser PowerSync SQLite path in Chromium.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerPowerSyncHooks } from '../../powersync-db-collection/tests/hook-lifecycle-oracle-suite'
import { startAdapterChromium } from '../tests/adapter-chromium-host'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/native-powersync-receiving.opfs.html`,
    ready: `runNativePowerSyncHooks`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

registerPowerSyncHooks(
  `adapter.powersync.hook-lifecycle.chromium`,
  async (history, id) => {
    const host = browser
    if (!host)
      throw new Error(`Native Chromium hook receiving host did not start`)
    const observed = await host.captureFreshHistory((page) =>
      page.evaluate(
        ({ history: input, id: key }) =>
          window.runNativePowerSyncHooks(input, key),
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
