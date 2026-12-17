import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'
import { chooseTimeZone } from '../db-collection-e2e/support/time-zone'

chooseTimeZone()

const packagesDir = resolve(__dirname, '..')

export default defineConfig({
  test: {
    // Execute oracleProperty's Vitest registration in the active e2e worker.
    server: { deps: { inline: [`@tanstack/oracles`] } },
    include: [`e2e/**/*.e2e.test.ts`],
    globalSetup: `../db-collection-e2e/support/global-setup.ts`,
    fileParallelism: false, // Critical for shared database
    testTimeout: 30000,
    environment: `jsdom`,
  },
  resolve: {
    // One copy of @tanstack/db: the shared witness suites run the collection
    // oracles' drivers from source, so the collections must come from source
    // too. The directory lets `@tanstack/db/collection-oracles` resolve.
    alias: {
      '@tanstack/db': resolve(packagesDir, 'db/src'),
      '@tanstack/db-ivm': resolve(packagesDir, 'db-ivm/src/index.ts'),
    },
  },
})
