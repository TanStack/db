// @vitest-environment node
/**
 * This oracle owns, in real Chromium, the promise that an RxDB Collection's
 * built-in insert, update and delete handlers settle their transaction by
 * their own Promise, checked on the rows and transaction outcome before and
 * after settlement. It owns `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * collection.insert(row)                         // → the optimistic row overlays the source rows while the handler persists it to RxDB
 *                                                // → the transaction completes or fails as the handler's own Promise does
 *                                                // → the accepted RxDB write applies when optimistic state drops, also after a handler rejection
 * collection.update(key, change) or .delete(key) // → the same three results, for the updated or deleted row
 * ```
 *
 * `mutation-source-batch-oracle.ts` states the law and registers it. This
 * receiver runs the RxDB handlers in a Chromium page through
 * `rxdb-receiving.html` and joins the page's errors to the observation.
 *
 * Actual Chromium receives the same RxDB CRUD source-batch judgment.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../../browser-db-sqlite-persistence/tests/adapter-chromium-host'
import { registerRxdbMutationSourceBatch } from './mutation-source-batch-oracle'
import type { observeRxdbMutation } from './mutation-driver'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/rxdb-db-collection/tests/rxdb-receiving.html`,
    ready: `runRxdbMutation`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)
registerRxdbMutationSourceBatch(
  `adapter.rxdb.mutation-source-batch.chromium`,
  async (history, id) => {
    if (!browser)
      throw new Error(`RxDB Chromium mutation receiver did not start`)
    const host = browser
    return captureBrowserHistory(host, () =>
      host.page.evaluate(
        ({ h, key }) =>
          (
            window as unknown as { runRxdbMutation: typeof observeRxdbMutation }
          ).runRxdbMutation(h, key),
        { h: history, key: id },
      ),
    )
  },
  { owns: [`src/rxdb.ts#rxdbCollectionOptions`] },
)
