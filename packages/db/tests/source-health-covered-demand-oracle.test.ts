/**
 * This receiver owns lazy join demand across a source replay as Node runs it,
 * checked on the live query's rows, publications, health and the source's
 * `loadSubset` requests. It owns `src/query/live/subset-demand-controller.ts`,
 * `src/query/live/collection-subscriber.ts`,
 * `CollectionConfigBuilder.setWindow`, `src/collection/lifecycle.ts` and
 * `src/collection/health-tree.ts`.
 *
 * ```ts
 * children.reload()                              // → once it succeeds, a parent update that changes no join key starts no load
 *                                                // → after it fails, an unchanged parent update retries the key that never loaded
 * query.utils.setWindow({ offset: 0, limit: 2 }) // → waits for lazy demand that replay recovery started
 * source.reload()                                // → health keeps the retired problem until the new run reports
 * ```
 *
 * `source-health-covered-demand-oracle.ts` states the full laws, model and
 * check. Native and minified Node receivers share Chromium's bounded
 * judgment; this file registers them with the Node driver.
 */
import {
  registerCoveredDemandReceiver,
  registerFailedChurnReceiver,
  registerHeldSourceReportReceiver,
  registerRecoveryPendingReceiver,
  registerReplayRecoveryReceiver,
} from './source-health-covered-demand-oracle.js'
import { receiveCoveredDemand } from './source-health-covered-demand-driver.js'

registerCoveredDemandReceiver({
  id: `source-health.covered-demand.node`,
  owns: [
    `src/query/live/subset-demand-controller.ts`,
    `src/query/live/collection-subscriber.ts`,
  ],
  receive: receiveCoveredDemand,
})

registerRecoveryPendingReceiver({
  id: `source-health.recovery-pending.node`,
  owns: [
    `src/query/live/subset-demand-controller.ts`,
    `src/query/live/collection-subscriber.ts`,
    `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.setWindow`,
  ],
  receive: receiveCoveredDemand,
})

registerReplayRecoveryReceiver({
  id: `source-health.replay-recovery.node`,
  owns: [
    `src/query/live/subset-demand-controller.ts`,
    `src/query/live/collection-subscriber.ts`,
  ],
  receive: receiveCoveredDemand,
})

registerFailedChurnReceiver({
  id: `source-health.failed-churn.node`,
  owns: [
    `src/query/live/subset-demand-controller.ts`,
    `src/query/live/collection-subscriber.ts`,
  ],
  receive: receiveCoveredDemand,
})

registerHeldSourceReportReceiver({
  id: `source-health.held-source-reports.node`,
  owns: [`src/collection/lifecycle.ts`, `src/collection/health-tree.ts`],
  receive: receiveCoveredDemand,
})
