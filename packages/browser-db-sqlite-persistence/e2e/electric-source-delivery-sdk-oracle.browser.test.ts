// @vitest-environment node
import { afterAll, beforeAll } from 'vitest'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import { registerElectricResetDelivery } from '../tests/electric-reset-delivery-oracle'
import { registerElectricDelivery } from '../tests/electric-source-delivery-sdk-oracle'
import type {} from './electric-source-delivery-sdk.opfs'

let browser: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  browser = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/electric-source-delivery-sdk.opfs.html`,
    ready: `runElectricDelivery`,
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
    host: `Chromium OPFS with Browser coordination`,
    owns: [
      `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
    ],
  },
)
