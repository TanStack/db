// @vitest-environment node
/**
 * This oracle owns, on Chromium OPFS with the installed Electric SDK, the
 * Electric source-delivery laws of `electric-reset-delivery-oracle.ts`,
 * `electric-guarded-admission-oracle.ts`, `electric-causal-outage-oracle.ts`,
 * `electric-source-delivery-sdk-oracle.ts`, checked on the Collection's rows,
 * health, waits and durable continuation after each delivery. It owns
 * `src/browser-persistence.ts` and
 * `../electric-db-collection/src/electric.ts#electricCollectionOptions`. Each
 * module states its law, authority and limits.
 *
 * ```ts
 * a subset load completes after a 409 reset                 // → the durable reset marker stays until live up-to-date
 * a reopen before live up-to-date                           // → uses a fresh log
 * live up-to-date                                           // → keeps the replacement and the applied subset rows and permits a complete continuation
 * complete replica-full rows for a key the Collection lacks // → establish the key
 * an unknown partial update at the established position     // → fails its whole callback
 * a reported outage                                         // → stays until an up-to-date applies
 * ```
 */
import { afterAll, beforeAll } from 'vitest'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import { receiveElectricGuardedAdmissionOPFS } from '../tests/electric-guarded-admission-receiving'
import { registerElectricResetDelivery } from '../tests/electric-reset-delivery-oracle'
import { registerElectricGuardedAdmission } from '../../electric-db-collection/tests/electric-guarded-admission-oracle'
import { registerElectricCausalOutage } from '../../electric-db-collection/tests/electric-causal-outage-oracle'
import { registerElectricDelivery } from '../tests/electric-source-delivery-sdk-oracle'
import { realHostBudget } from '../../db/tests/real-host-budget'
import type { ElectricAdmissionPlan } from '../../electric-db-collection/tests/electric-guarded-admission-oracle'
import type {} from './electric-source-delivery-sdk.opfs'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/electric-source-delivery-sdk.opfs.html`,
    ready: `runElectricDelivery`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await browser?.close()
}, 120_000)

registerElectricDelivery(
  async (plan) => {
    if (!browser) throw new Error(`Electric receiving browser did not start`)
    const { browserErrors, ...observation } = await browser.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runElectricDelivery(input), plan),
    )
    return {
      ...observation,
      cleanupErrors: [...observation.cleanupErrors, ...browserErrors],
    }
  },
  {
    id: `browser.electric-source-delivery-sdk.opfs`,
    realHost: realHostBudget(),
    host: `Chromium OPFS with Browser coordination`,
    owns: [
      `src/browser-persistence.ts`,
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
    ],
  },
)

registerElectricResetDelivery(
  async (plan) => {
    if (!browser) throw new Error(`Electric receiving browser did not start`)
    const { browserErrors, ...observation } = await browser.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runElectricResetDelivery(input), plan),
    )
    return {
      ...observation,
      cleanupErrors: [...observation.cleanupErrors, ...browserErrors],
    }
  },
  {
    id: `browser.electric-reset-delivery-sdk.opfs`,
    realHost: realHostBudget(),
    host: `Chromium OPFS with Browser coordination`,
    owns: [
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
    ],
  },
)

registerElectricGuardedAdmission(
  async (plan) => {
    if (!browser) throw new Error(`Electric receiving browser did not start`)
    return receiveElectricGuardedAdmissionOPFS(browser, plan)
  },
  {
    id: `browser.electric-guarded-admission-sdk.opfs`,
    realHost: realHostBudget(),
    host: `installed Electric SDK, controlled HTTP and real Chromium OPFS with two Browser coordinators`,
    owns: [
      `src/browser-persistence.ts`,
      `src/browser-coordinator.ts`,
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
    ],
    // The history's page raises an error during teardown, then its real
    // context closes and reports failure. The receiver owes both reports.
    cleanupFault: {
      receive: (plan) => receiveWithTeardownFaults(plan),
      reports:
        /^(?=[^]*injected guarded page error)(?=[^]*injected guarded context close)/,
    },
  },
)

async function receiveWithTeardownFaults(plan: ElectricAdmissionPlan) {
  if (!browser) throw new Error(`Electric receiving browser did not start`)
  const chromium = browser.page.context().browser()!
  const newContext = chromium.newContext.bind(chromium)
  chromium.newContext = async (options) => {
    const context = await newContext(options)
    const close = context.close.bind(context)
    context.close = async () => {
      const page = context.pages()[0]!
      const delivered = page.waitForEvent(`pageerror`)
      await page.evaluate(() => {
        setTimeout(() => {
          throw new Error(`injected guarded page error`)
        }, 0)
      })
      await delivered
      await close()
      throw new Error(`injected guarded context close`)
    }
    return context
  }
  try {
    return await receiveElectricGuardedAdmissionOPFS(browser, plan)
  } finally {
    chromium.newContext = newContext
  }
}

registerElectricCausalOutage(
  async (history, fault) => {
    if (!browser)
      throw new Error(`Electric causal-health receiving browser did not start`)
    const result = await browser.captureFreshHistory((page) =>
      page.evaluate(
        (input) => window.runElectricCausalOutage(input.history, input.fault),
        { history, fault },
      ),
    )
    const { browserErrors, ...recording } = result
    return {
      ...recording,
      cleanupErrors: [...recording.cleanupErrors, ...browserErrors],
    }
  },
  {
    id: `browser.electric-causal-outage-sdk.opfs`,
    realHost: realHostBudget(),
    host: `installed Electric SDK and real Chromium OPFS with a Browser coordinator`,
    owns: [
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
      `../db-sqlite-persistence-core/src/persisted.ts#createWrappedSyncConfig`,
      `src/browser-coordinator.ts#BrowserCollectionCoordinator.requestApplyCommittedTx`,
    ],
  },
)
