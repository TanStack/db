/** Native and minified Node receivers share Chromium's bounded judgment. */
import { registerCoveredDemandReceiver } from './source-health-covered-demand-oracle.js'
import { receiveCoveredDemand } from './source-health-covered-demand-driver.js'

registerCoveredDemandReceiver({
  id: `source-health.covered-demand.node`,
  owns: [
    `src/query/live/subset-demand-controller.ts`,
    `src/query/live/collection-subscriber.ts`,
  ],
  receive: receiveCoveredDemand,
})
