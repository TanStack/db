import { defineConfig, mergeConfig } from 'vitest/config'
import { tanstackViteConfig } from '@tanstack/vite-config'
import packageJson from './package.json'

const runElectronFullE2E = process.env.TANSTACK_DB_ELECTRON_E2E_ALL === `1`

const config = defineConfig({
  test: {
    name: packageJson.name,
    include: [`tests/**/*.test.ts`],
    exclude: [`tests/**/*.e2e.test.ts`],
    environment: `node`,
    setupFiles: [`../db-sqlite-persistence-core/tests/node-web-locks-setup.ts`],
    fileParallelism: !runElectronFullE2E,
    testTimeout: runElectronFullE2E ? 120_000 : undefined,
    hookTimeout: runElectronFullE2E ? 180_000 : undefined,
    coverage: { enabled: true, provider: `istanbul`, include: [`src/**/*`] },
    typecheck: {
      enabled: true,
      include: [`tests/**/*.test.ts`, `tests/**/*.test-d.ts`],
      // These oracles register their tests at run time (through
      // oracleProperty or a register helper), so the typecheck collector
      // finds no suite in them.
      exclude: [
        `**/node_modules/**`,
        `tests/atomic-subset-reload-oracle.electron.e2e.test.ts`,
        `tests/reload-class-oracle.test.ts`,
        `tests/reload-sql-recording-oracle.test.ts`,
        `tests/reload-class-oracle.electron.e2e.test.ts`,
        `tests/sync-metadata-cache-lineage-oracle.electron.e2e.test.ts`,
        `tests/sync-metadata-cleanup-lineage-oracle.electron.e2e.test.ts`,
        `tests/sync-metadata-recreation-oracle.electron.e2e.test.ts`,
        `tests/sync-metadata-schema-factory-oracle.electron.e2e.test.ts`,
        `tests/sync-metadata-schema-local-mutation-oracle.electron.e2e.test.ts`,
        `tests/sync-metadata-session-oracle.electron.e2e.test.ts`,
      ],
    },
  },
})

export default mergeConfig(
  config,
  tanstackViteConfig({
    entry: [`./src/index.ts`, `./src/main.ts`, `./src/renderer.ts`],
    srcDir: `./src`,
  }),
)
