// @vitest-environment node
/**
 * This oracle owns, on native PowerSync over real browser SQLite in on-demand
 * mode, the promise that the source rows follow the union of the active
 * subset predicates. It owns `powerSyncCollectionOptions`.
 *
 * ```ts
 * collection.subscribeChanges(cb).requestSnapshot({ where: eq(rank, 2) })
 *   // → the Collection holds the source rows that match any active predicate
 * collection.subscribeChanges(cb).requestSnapshot({})
 *   // → with no predicate, every source row
 * subscription.unsubscribe() // → rows a surviving predicate supports stay, with their live values
 * ```
 *
 * Actual Chromium SQLite receives the same generated predicate-union law.
 * `powersync-db-collection/tests/demand-union-oracle-suite.ts` states the law
 * and its limits.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerDemandUnion } from '../../powersync-db-collection/tests/demand-union-oracle-suite'
import { startAdapterChromium } from '../tests/adapter-chromium-host'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/native-powersync-union.opfs.html`,
    ready: `runNativePowerSyncUnion`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)
registerDemandUnion(
  `adapter.powersync.demand-union.chromium`,
  async (history, id) => {
    const host = browser
    if (!host)
      throw new Error(`Native Chromium union receiving host did not start`)
    return host.captureFreshHistory((page) =>
      page.evaluate(
        ({ history: input, id: key }) =>
          window.runNativePowerSyncUnion(input, key),
        { history, id },
      ),
    )
  },
  {
    owns: [
      `../powersync-db-collection/src/powersync.ts#powerSyncCollectionOptions`,
    ],
  },
)
