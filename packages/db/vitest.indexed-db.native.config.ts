import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    name: '@tanstack/db (native IndexedDB oracles)',
    include: ['tests/indexed-db/cross-tab-native-oracle.browser.test.ts'],
    environment: 'node',
    fileParallelism: false,
    maxWorkers: 1,
    coverage: { enabled: false },
    typecheck: { enabled: false },
  },
})
