// @vitest-environment node
/**
 * This oracle owns the TrailBase adapter's eager live-source promise as a real
 * browser page receives it: `trailBaseCollectionOptions` in src/trailbase.ts
 * keeps the initial gate, complete rows and field values, per-change
 * publications, failure identity, post-ready health, and restart and
 * exactly-once resource release that the shared eager laws require. The
 * check is the same as the Node receiver's, and the page supplies the
 * native ReadableStream.
 *
 * ```ts
 * runTrailBaseEager(history, corruptValues) // → the states reached and the public observations of the history
 * ```
 *
 * The laws are READY-2/3/4, HEALTH-1/5, PUB-1/2/3, FID-1/4 and LIFE-2/5/10 of
 * db-adapter-conformance/src/eager-live-source-oracle.ts. The receiving path
 * is a controlled RecordApi with already decoded events, in Chromium. No
 * deployed service, mutation acknowledgement, on-demand loading, reload, or
 * SDK fetch and SSE claim follows.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  captureBrowserHistory,
  startAdapterChromium,
} from '../../browser-db-sqlite-persistence/tests/adapter-chromium-host'
import { registerTrailBaseEager } from './eager-live-source-oracle-suite'
import { trailBaseConformanceDriver } from './conformance-driver'
import type { EagerLiveSourceHistory } from '../../db-adapter-conformance/src'
import type { EagerHistoryResult } from './eager-live-source-framework-oracle'

const property = `adapter-conformance.eager-live-source.trailbase.chromium`

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  // The page is the browser package's TrailBase receiving page; it exposes
  // runTrailBaseEager beside the hydration receiver.
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/trailbase-lifecycle.html`,
    ready: `runTrailBaseEager`,
  })
}, 120000)
afterAll(async () => {
  await host?.close()
})
registerTrailBaseEager(
  {
    property,
    defaultRuns: 600,
    owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
  },
  trailBaseConformanceDriver(),
  async (history, corruptValues) => {
    return captureBrowserHistory(host!, () =>
      host!.page.evaluate(
        async ({ history: h, corruptValues: corrupt }) => {
          const receive = (
            window as unknown as {
              runTrailBaseEager: (
                history: EagerLiveSourceHistory,
                corruptValues: boolean,
              ) => Promise<EagerHistoryResult>
            }
          ).runTrailBaseEager
          return receive(h, corrupt ?? false)
        },
        { history, corruptValues },
      ),
    )
  },
)
