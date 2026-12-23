// @vitest-environment node
/**
 * This receiver owns PowerSync Direct's construction-failure promise in real
 * Chromium, checked on the construction observation the page returns. It owns
 * `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`.
 *
 * ```ts
 * createCollection(powerSyncCollectionOptions({ client, table })) // → keeps its primary failure and releases every acquired resource once, when sync construction throws
 * collection.cleanup()                                             // → idempotent; a surviving same-table peer keeps its resources and later delivery
 * ```
 *
 * Chromium receives the same construction grammar and ownership comparison.
 * `registerSharedConstructionConformance` in
 * `db-adapter-conformance/tests/shared-client-oracle-suite.ts` states the full
 * law, model, grammar and check; `shared-client-oracle.ts` states its limits.
 * This receiver adds the host: the real installed SDK in actual Chromium,
 * reached through `powersync-direct-receiving.opfs.html`.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerSharedConstructionConformance } from '../../db-adapter-conformance/tests/shared-client-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'
import type {
  SharedConstructionHistory,
  SharedConstructionObservation,
} from '../../db-adapter-conformance/tests/shared-client-oracle'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/powersync-direct-receiving.opfs.html`,
    ready: `runDirectConstruction`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)
registerSharedConstructionConformance(
  `adapter.powersync-direct.construction.chromium`,
  async (history, id) => {
    const host = browser
    if (!host) throw new Error(`Construction Chromium host did not start`)
    return captureBrowserHistory(host, () =>
      host.page.evaluate(
        ({ history: input, id: collectionId }) =>
          (
            window as unknown as {
              runDirectConstruction: (
                h: SharedConstructionHistory,
                id: string,
              ) => Promise<SharedConstructionObservation>
            }
          ).runDirectConstruction(input, collectionId),
        { history, id },
      ),
    )
  },
  {
    owns: [
      `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`,
    ],
  },
)
