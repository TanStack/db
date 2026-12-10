import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const packageDirectory = dirname(fileURLToPath(import.meta.url))

// These Vitest properties still drive real Chromium and OPFS. They run in the
// adapter-browser CI group, after Playwright installs its Chromium runtime.
export default defineConfig({
  root: packageDirectory,
  resolve: {
    alias: {
      '@tanstack/db': resolve(packageDirectory, `../db/src`),
      '@tanstack/db-ivm': resolve(packageDirectory, `../db-ivm/src`),
      '@tanstack/db-sqlite-persistence-core': resolve(
        packageDirectory,
        `../db-sqlite-persistence-core/src`,
      ),
      '@tanstack/query-db-collection': resolve(
        packageDirectory,
        `../query-db-collection/src`,
      ),
    },
  },
  test: {
    name: `adapter-oracles-chromium`,
    include: [
      `tests/trailbase-hydration-oracle.test.ts`,
      `tests/trailbase-eager-live-source-oracle.test.ts`,
      `tests/trailbase-browser-fidelity.test.ts`,
      `tests/opfs-fixture-cleanup.test.ts`,
      `tests/native-browser-context-oracle.test.ts`,
      `tests/query-rejected-write-cutoff-browser-fidelity.test.ts`,
      `tests/persisted-baseline-lifecycle-oracle.test.ts`,
      `tests/follower-rotation-opfs-oracle.test.ts`,
      `e2e/query-*-oracle.browser.test.ts`,
      `e2e/electric-source-delivery-sdk-oracle.browser.test.ts`,
      `e2e/electric-resume-authority-sdk-oracle.browser.test.ts`,
      `e2e/electric-resume-authority-receiving.browser.test.ts`,
      `e2e/sync-metadata-session-oracle.browser.test.ts`,
      `e2e/sync-metadata-schema-factory-oracle.browser.test.ts`,
      `e2e/sync-metadata-schema-local-mutation-oracle.browser.test.ts`,
      `e2e/sync-metadata-cache-lineage-oracle.browser.test.ts`,
      `e2e/sync-metadata-cleanup-lineage-oracle.browser.test.ts`,
      `e2e/sync-metadata-recreation-oracle.browser.test.ts`,
      `e2e/opfs-request-order-oracle.browser.test.ts`,
      `e2e/atomic-subset-reload-oracle.browser.test.ts`,
      `e2e/reload-reconciliation-oracle.browser.test.ts`,
      `e2e/reload-writer-wait-recording.browser.test.ts`,
      `e2e/adapter-persisted-demand-oracle.browser.test.ts`,
      `e2e/adapter-persisted-demand-peer-oracle.browser.test.ts`,
      `e2e/adapter-persisted-demand-acceptance-oracle.browser.test.ts`,
      `e2e/persisted-source-fifo-oracle.browser.test.ts`,
      `e2e/reload-class-oracle.browser.test.ts`,
      `e2e/resume-row-projection-oracle.browser.test.ts`,
      `e2e/powersync-direct-*-oracle.browser.test.ts`,
      `e2e/native-powersync-*-oracle.browser.test.ts`,
      `e2e/trailbase-*-oracle.browser.test.ts`,
    ],
    environment: `jsdom`,
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: { enabled: false },
  },
})
