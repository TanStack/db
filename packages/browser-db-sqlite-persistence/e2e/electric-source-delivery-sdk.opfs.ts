import { openBrowserWASQLiteOPFSDatabase } from '../src/index'
import { recordElectricResetDelivery } from '../tests/electric-reset-delivery-driver'
import { recordElectricDelivery } from '../tests/electric-source-delivery-sdk-driver'
import type { ElectricResetDelivery } from '../tests/electric-reset-delivery-driver'
import type { ElectricDelivery } from '../tests/electric-source-delivery-sdk-driver'

async function runElectricDelivery(plan: ElectricDelivery) {
  const handle = `ed-${crypto.randomUUID()}`
  const database = await openBrowserWASQLiteOPFSDatabase({
    databaseName: `${handle}.sqlite`,
  })
  return recordElectricDelivery(plan, database, handle)
}
async function runElectricResetDelivery(plan: ElectricResetDelivery) {
  const handle = `er-${crypto.randomUUID()}`
  const database = await openBrowserWASQLiteOPFSDatabase({
    databaseName: `${handle}.sqlite`,
  })
  return recordElectricResetDelivery(plan, database, handle)
}

declare global {
  interface Window {
    runElectricDelivery: typeof runElectricDelivery
    runElectricResetDelivery: typeof runElectricResetDelivery
  }
}
window.runElectricDelivery = runElectricDelivery
window.runElectricResetDelivery = runElectricResetDelivery
