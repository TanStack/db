import { receiveCoveredDemand } from '../tests/source-health-covered-demand-driver.js'

declare global {
  interface Window {
    receiveCoveredDemand: typeof receiveCoveredDemand
  }
}
window.receiveCoveredDemand = receiveCoveredDemand
