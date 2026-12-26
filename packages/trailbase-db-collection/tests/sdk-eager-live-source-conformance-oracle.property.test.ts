/**
 * This oracle owns TrailBase's promise under the shared eager live-source
 * laws through the installed `trailbase` SDK, checked on the Collection's
 * status, rows, change publications and health after every step. It owns
 * `src/trailbase.ts#trailBaseCollectionOptions`.
 *
 * ```ts
 * collection.preload()            // → status 'loading' until the first complete list applies, then 'ready' with its rows
 *                                 // → rejects with the failure, status 'error', when the source fails before ready
 *                                 // → keeps 'ready' and its rows and reports the error, when the stream fails after ready
 * collection.subscribeChanges(cb) // → one publication per committed change, each row complete with its values as delivered
 * collection.cleanup()            // → releases the source subscription once; a restart is a fresh sync run
 * ```
 *
 * `eager-live-source-oracle-suite.ts` registers the shared laws that
 * `packages/db-adapter-conformance` states.
 *
 * The existing eager law receives actual installed SDK routing and SSE decoding.
 * The same model, legal histories, public observations and checker remain the
 * judge. Complete wire frames are the transport premise; no live service or
 * arbitrary split-frame claim follows from this receiver.
 */
import { trailBaseSdkConformanceDriver } from './sdk-conformance-driver'
import { observeTrailBaseEagerHistory } from './eager-live-source-framework-oracle'
import { registerTrailBaseEager } from './eager-live-source-oracle-suite'

const driver = trailBaseSdkConformanceDriver()
registerTrailBaseEager(
  {
    property: `adapter-conformance.eager-live-source.trailbase-sdk`,
    defaultRuns: 600,
    owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
    receivingPath: `Real installed SDK routing, JSON list and complete SSE frames at Client.fetch; native ReadableStream. No deployed service or arbitrary split-frame claim.`,
  },
  driver,
  (history, corrupt) => observeTrailBaseEagerHistory(driver, history, corrupt),
)
