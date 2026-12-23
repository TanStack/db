// @vitest-environment node
/**
 * This oracle owns, for the direct PowerSync adapter under worker/OPFS
 * persistence in Chromium, the promise that on-demand Sync Streams belong to
 * the queries that need them, and that a subset load is ready only on applied
 * rows. It owns `powerSyncCollectionOptions` and `createSubsetHandlers`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...powerSyncCollectionOptions({ client, table, getSubscriptions }), persistence }))
 *   // → a query's load is ready only after its rows apply, and not when a stream error came after provider synchronization
 *   // → a failed stream that another query still holds keeps source health unhealthy; its recovery clears every earlier failure
 *   // → when getSubscriptions throws, only that request rejects, with the authored error; peers and a retry stay usable
 *   // → cleanup, also from inside getSubscriptions, leaves no provider stream running
 *   // → a request whose signal aborts keeps no SDK lease and never becomes success
 * ```
 *
 * `db-adapter-conformance/tests/on-demand-streams-oracle.ts` states the law,
 * and `on-demand-streams-oracle-suite.ts` registers it for every host.
 *
 * Worker/OPFS persistence decorates the actual Chromium SDK receiver. This is
 * the same on-demand grammar, model, comparison and calibrated campaign used
 * by the direct and Node persistence receivers; no narrower browser histories
 * substitute for it. Saved data and reopen durability are outside this law.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerOnDemandStreamsConformance } from '../../db-adapter-conformance/tests/on-demand-streams-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/powersync-direct-receiving.opfs.html`,
    ready: `runDirectPersistedOnDemandStreams`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

registerOnDemandStreamsConformance(
  `adapter.powersync-direct.on-demand-streams.persisted-chromium-opfs`,
  async (history, id) => {
    const host = browser
    if (!host)
      throw new Error(`Chromium persisted on-demand host did not start`)
    return captureBrowserHistory(host, () =>
      host.page.evaluate(
        ({ history: input, id: collectionId }) =>
          window.runDirectPersistedOnDemandStreams(input, collectionId),
        { history, id },
      ),
    )
  },
  {
    owns: [
      `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`,
      `../powersync-direct-db-collection/src/subsets.ts#createSubsetHandlers`,
    ],
    receivingPath: `Real installed SDK in actual Chromium with controlled HTTP, public persistence wrapper and actual worker/OPFS storage. No deployed-service or saved-row/restart-durability claim.`,
  },
)
