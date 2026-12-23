/**
 * This oracle owns, for the direct PowerSync adapter in Chromium, the promise
 * that its `parse` decoder admits one coherent batch or refuses it whole, and
 * that a refusal fails the right load or health. It owns
 * `powerSyncCollectionOptions`.
 *
 * ```ts
 * createCollection(powerSyncCollectionOptions({ client, table, parse }))
 *   // → each row keeps its id and the Date and boolean values that parse authored
 *   // → when parse throws on any row of a batch, no row of that batch becomes public
 *   // → an eager initial refusal fails source loading; an on-demand refusal fails the query's load and the source stays ready; a live refusal keeps the ready rows and reports a terminal sync error
 *   // → a valid cached startup becomes ready without a configuration failure
 *   // → each released acquisition and each stopped run releases its resources once
 * ```
 *
 * Chromium receives the shared decoder admission judgment through real SDKs.
 * `db-adapter-conformance/tests/decode-refusal-oracle.ts` states the law, and
 * `decode-refusal-oracle-suite.ts` registers it for every host.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerDecodeRefusal } from '../../db-adapter-conformance/tests/decode-refusal-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'
import type {
  DecodeHistory,
  DecodeObservation,
} from '../../db-adapter-conformance/tests/decode-refusal-oracle'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/powersync-direct-receiving.opfs.html`,
    ready: `runDirectDecodeRefusal`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)
registerDecodeRefusal(
  `adapter-conformance.decode-refusal.powersync-direct.chromium`,
  async (history, id) => {
    const active = browser
    if (!active) throw new Error(`Chromium receiver not initialized`)
    const captured = await captureBrowserHistory(active, () =>
      active.page.evaluate(
        async ({ history: h, id: collectionId }) =>
          (
            window as unknown as {
              runDirectDecodeRefusal: (
                history: DecodeHistory,
                id: string,
              ) => Promise<DecodeObservation>
            }
          ).runDirectDecodeRefusal(h, collectionId),
        { history, id },
      ),
    )
    return captured
  },
  {
    owns: [
      `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`,
    ],
  },
)
