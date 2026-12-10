import { defineConfig } from 'vitest/config'
import adapterConfig from './vitest.adapter-oracles.config.js'

export default defineConfig({
  ...adapterConfig,
  test: {
    ...adapterConfig.test,
    name: `electric-oracles-postgres-chromium`,
    include: [
      `e2e/electric-receiving-cuts.browser.test.ts`,
      `e2e/electric-covered-delivery-oracle.browser.test.ts`,
      `e2e/electric-interleaved-delivery-oracle.browser.test.ts`,
      `e2e/electric-source-prefix-oracle.browser.test.ts`,
    ],
  },
})
