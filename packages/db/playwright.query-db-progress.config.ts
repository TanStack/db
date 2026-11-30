import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e/query-db-progress',
  workers: 1,
  outputDir: 'test-results/query-db-progress',
  use: { browserName: 'chromium' },
})
