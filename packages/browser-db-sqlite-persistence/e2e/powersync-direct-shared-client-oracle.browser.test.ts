// @vitest-environment node
/**
 * This oracle owns, for the direct PowerSync adapter in Chromium, the promise
 * that source Collections on one client and table share the provider
 * independently. It owns `powerSyncCollectionOptions`.
 *
 * ```ts
 * createCollection(powerSyncCollectionOptions({ client, table: 'items', streams })) // twice, on one client
 *   // → each Collection shows every row synced for the table, including a healthy peer's changes during a scoped rejection
 *   // → each Collection's health keeps its distinct stream errors until recovery or release
 * await first.cleanup() // → the peer keeps its resources and later delivery; the retired run's pending SDK waits are released
 * createCollection(powerSyncCollectionOptions({ client, table: 'items' })) // → with no streams, starts on the cached rows without a remote checkpoint
 * ```
 *
 * Actual Chromium receives the same histories, model, cuts and calibrations.
 * `db-adapter-conformance/tests/shared-client-oracle.ts` states the law, and
 * `shared-client-oracle-suite.ts` registers it for every host.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerSharedClientConformance } from '../../db-adapter-conformance/tests/shared-client-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'
import type {
  SharedClientHistory,
  SharedClientObservation,
} from '../../db-adapter-conformance/tests/shared-client-oracle'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/powersync-direct-receiving.opfs.html`,
    ready: `runDirectSharedClient`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)
registerSharedClientConformance(
  `adapter.powersync-direct.shared-client.chromium`,
  async (history, id) => {
    const host = browser
    if (!host)
      throw new Error(`Chromium shared-client receiving host did not start`)
    return captureBrowserHistory(host, () =>
      host.page.evaluate(
        ({ history: input, id: collectionId }) =>
          (
            window as unknown as {
              runDirectSharedClient: (
                history: SharedClientHistory,
                id: string,
              ) => Promise<SharedClientObservation>
            }
          ).runDirectSharedClient(input, collectionId),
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
