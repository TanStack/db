// @vitest-environment node
/**
 * This oracle owns, for the direct PowerSync adapter in Chromium, the
 * boundary between an on-demand request and its source: stream errors,
 * cancellation, receipts and acquisition release. It owns
 * `powerSyncCollectionOptions` and `createSubsetHandlers`.
 *
 * ```ts
 * createCollection(powerSyncCollectionOptions({ client, table, getSubscriptions }))
 *   // → a rejected current stream keeps the service error, also when an unrelated durable receipt rejects
 *   // → a source receipt that cleanup abandons rejects with AbortError and changes no source health
 *   // → accepted checkpoint rows, complete or partial-priority, survive cancellation; the load waits for their receipt, not for a later unrelated one
 *   // → a storage failure crashes the source with its own cause
 *   // → releasing an acquisition cancels its pending SDK wait while a healthy peer stays active
 * ```
 *
 * Chromium receives the exact same boundary grammar and comparison as Node.
 * `db-adapter-conformance/tests/on-demand-streams-oracle-suite.ts` states the
 * law and its limits.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerOnDemandBoundaryConformance } from '../../db-adapter-conformance/tests/on-demand-streams-oracle-suite'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../tests/adapter-chromium-host'
import type {
  OnDemandBoundaryHistory,
  OnDemandBoundaryObservation,
} from '../../db-adapter-conformance/tests/on-demand-streams-oracle'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/powersync-direct-receiving.opfs.html`,
    ready: `runDirectRequestBoundary`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)
registerOnDemandBoundaryConformance(
  `adapter.powersync-direct.request-boundary.chromium`,
  async (history, id) => {
    const host = browser
    if (!host) throw new Error(`Chromium request-boundary host did not start`)
    return captureBrowserHistory(host, () =>
      host.page.evaluate(
        ({ history: input, id: collectionId }) =>
          (
            window as unknown as {
              runDirectRequestBoundary: (
                h: OnDemandBoundaryHistory,
                id: string,
              ) => Promise<OnDemandBoundaryObservation>
            }
          ).runDirectRequestBoundary(input, collectionId),
        { history, id },
      ),
    )
  },
  {
    owns: [
      `../powersync-direct-db-collection/src/index.ts#powerSyncCollectionOptions`,
      `../powersync-direct-db-collection/src/subsets.ts#createSubsetHandlers`,
    ],
  },
)
