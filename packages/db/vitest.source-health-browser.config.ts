import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

/** Explicit Node registrar; child Chromium receives immutable static bytes. */
export default defineConfig({
  root: import.meta.dirname,
  resolve: {
    alias: {
      '@tanstack/db-ivm': resolve(
        import.meta.dirname,
        `../db-ivm/src/index.ts`,
      ),
    },
  },
  test: {
    name: `source-health-chromium`,
    include: [
      `tests/source-health-initial-load-oracle.browser.test.ts`,
      `tests/source-health-covered-demand-oracle.browser.test.ts`,
    ],
    environment: `node`,
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: { enabled: false },
  },
})
