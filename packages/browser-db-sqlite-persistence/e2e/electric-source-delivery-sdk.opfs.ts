import { openBrowserWASQLiteOPFSDatabase } from '../src/index'
import { recordElectricResetDelivery } from '../tests/electric-reset-delivery-driver'
import { recordElectricGuardedAdmissionSDK } from '../tests/electric-guarded-admission-sdk-driver'
import { recordElectricCausalOutageSDK } from '../tests/electric-causal-outage-sdk-driver'
import { recordElectricDelivery } from '../tests/electric-source-delivery-sdk-driver'
import type {
  CausalOutageFault,
  CausalOutageHistory,
} from '../../electric-db-collection/tests/electric-causal-outage-oracle'
import type { ElectricAdmissionPlan } from '../../electric-db-collection/tests/electric-guarded-admission-oracle'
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

async function runElectricGuardedAdmission(plan: ElectricAdmissionPlan) {
  const handle = `eg-${crypto.randomUUID()}`
  const diagnostics: Array<{ checkpoint: string; value: unknown }> = []
  const recorded = await recordElectricGuardedAdmissionSDK(
    plan,
    () => openBrowserWASQLiteOPFSDatabase({ databaseName: `${handle}.sqlite` }),
    handle,
    (checkpoint, value) => diagnostics.push({ checkpoint, value }),
  )
  return { ...recorded, diagnostics }
}

async function runElectricCausalOutage(
  history: CausalOutageHistory,
  fault?: CausalOutageFault,
) {
  const handle = `eco-${crypto.randomUUID()}`
  const database = await openBrowserWASQLiteOPFSDatabase({
    databaseName: `${handle}.sqlite`,
  })
  return recordElectricCausalOutageSDK(history, database, handle, fault)
}

declare global {
  interface Window {
    runElectricDelivery: typeof runElectricDelivery
    runElectricResetDelivery: typeof runElectricResetDelivery
    runElectricGuardedAdmission: typeof runElectricGuardedAdmission
    runElectricCausalOutage: typeof runElectricCausalOutage
  }
}
window.runElectricDelivery = runElectricDelivery
window.runElectricResetDelivery = runElectricResetDelivery

window.runElectricGuardedAdmission = runElectricGuardedAdmission
window.runElectricCausalOutage = runElectricCausalOutage
