/**
 * # TrailBase on the shared eager live-source conformance oracle
 *
 * This oracle owns TrailBase's promise under the shared eager live-source
 * laws, over a controlled RecordApi and native ReadableStream, checked on the
 * Collection's status, rows, change publications and health after every
 * step. It owns `src/trailbase.ts#trailBaseCollectionOptions`.
 *
 * ```ts
 * collection.preload()            // → status 'loading' until the first complete list applies, then 'ready' with its rows
 *                                 // → rejects with the failure, status 'error', when the source fails before ready
 *                                 // → keeps 'ready' and its rows and reports the error, when the stream fails after ready
 * collection.subscribeChanges(cb) // → one publication per committed change, each row complete with its values as delivered
 * collection.cleanup()            // → releases the source subscription once; a restart is a fresh sync run
 * ```
 *
 * A receiving driver for `packages/db-adapter-conformance`. The shared
 * module states the laws (READY-2/3/4, HEALTH-1, PUB-1/2/3, FID-4,
 * LIFE-2/5/10, HEALTH-5), the model, the history grammar, and the check. This file supplies only the
 * TrailBase production driver in `conformance-driver.ts` and the campaigns;
 * it states no expected results.
 *
 * TrailBase declares two of the oracle's optional capabilities:
 * `duplicate-key-delivery`, because a paged list can return one record twice
 * (PUB-3 under `duplicateInsert: replace`), and `source-failure-after-ready`,
 * because the change stream can error after ready (HEALTH-1). It declares no
 * other: it lists once per sync run, carries no txid, and does not
 * resubscribe. Those laws stay with `lifecycle-oracle.property.test.ts`, which also owns on-demand
 * loading, page and event fencing, cancellation, and timers. The claim is
 * limited to the controlled RecordApi.
 */
import { trailBaseConformanceDriver } from './conformance-driver'
import { observeTrailBaseEagerHistory } from './eager-live-source-framework-oracle'
import { registerTrailBaseEager } from './eager-live-source-oracle-suite'

const property = `adapter-conformance.eager-live-source.trailbase`
const driver = trailBaseConformanceDriver()

registerTrailBaseEager(
  {
    property,
    defaultRuns: 600,
    owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
  },
  driver,
  (history, corruptValues) =>
    observeTrailBaseEagerHistory(driver, history, corruptValues),
)
