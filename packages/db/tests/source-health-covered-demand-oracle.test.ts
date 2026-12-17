/** Native and minified Node receivers share Chromium's bounded judgment. */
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
