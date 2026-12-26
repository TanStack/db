// @vitest-environment node
/**
 * This oracle owns, in real Chromium, the promise that two Collections over one
 * RxCollection mirror it independently, checked on both Collections' rows
 * and status after joining, after one cleanup and after a later change. It
 * owns `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * createCollection(rxdbCollectionOptions({ rxCollection })) // → each of two such Collections holds the whole RxCollection's rows
 * collectionA.cleanup()                                     // → releases only A's subscription and rows; B keeps its rows, status 'ready'
 *                                                           // → B receives later RxDB changes
 * ```
 *
 * `shared-client-oracle.ts` states the law and registers it. This
 * receiver runs real RxDB storage in a Chromium page through
 * `rxdb-receiving.html`.
 *
 * Chromium supplies the same real RxCollection shared-provider premises.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../../browser-db-sqlite-persistence/tests/adapter-chromium-host'
import { registerRxdbSharedClient } from './shared-client-oracle'
import type { observeRxdbSharedClient } from './shared-client-driver'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/rxdb-db-collection/tests/rxdb-receiving.html`,
    ready: `runRxdbSharedClient`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)
registerRxdbSharedClient(
  `adapter.rxdb.shared-client.chromium`,
  async (history, id) => {
    if (!browser) throw new Error(`RxDB Chromium receiver did not start`)
    const host = browser
    return captureBrowserHistory(host, () =>
      host.page.evaluate(
        ({ h, key }) =>
          (
            window as unknown as {
              runRxdbSharedClient: typeof observeRxdbSharedClient
            }
          ).runRxdbSharedClient(h, key),
        { h: history, key: id },
      ),
    )
  },
  { owns: [`src/rxdb.ts#rxdbCollectionOptions`] },
)
