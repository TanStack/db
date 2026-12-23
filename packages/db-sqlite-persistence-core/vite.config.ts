import { defineConfig, mergeConfig } from 'vitest/config'
import { tanstackViteConfig } from '@tanstack/vite-config'
import packageJson from './package.json'

const config = defineConfig({
  test: {
    name: packageJson.name,
    include: [`tests/**/*.test.ts`],
    exclude: [`tests/sqlite-core-adapter-oracle.test.ts`],
    environment: `jsdom`,
    setupFiles: [`./tests/node-web-locks-setup.ts`],
    coverage: { enabled: true, provider: `istanbul`, include: [`src/**/*`] },
    typecheck: {
      enabled: true,
      include: [`tests/**/*.test.ts`, `tests/**/*.test-d.ts`],
      // These oracles register their tests at run time through
      // oracleProperty, so the typecheck collector finds no suite in them.
      // Vitest still type-checks them through the project's tsc run.
      exclude: [
        `tests/collection-public-snapshot-persisted-oracle.test.ts`,
        `tests/source-prefix-contract-oracle.test.ts`,
        `tests/persisted-row-shape-oracle.test.ts`,
        `tests/atomic-subset-reload-node-oracle.test.ts`,
        `tests/eager-reload-peer-publication-oracle.test.ts`,
        `tests/scoped-recovery-peer-publication-oracle.test.ts`,
        `**/node_modules/**`,
        `tests/persisted-options-oracle.test.ts`,
        `tests/reserved-commit-sqlite-adapter-oracle.test.ts`,
        `tests/sqlite-boolean-arity-oracle.test.ts`,
        `tests/sqlite-mixed-kind-order-oracle.test.ts`,
        `tests/remote-subset-wire-cursor-oracle.test.ts`,
        `tests/sqlite-unbindable-literal-oracle.test.ts`,

        `tests/collection-setup-reopen-oracle.test.ts`,
        `tests/persisted-demand-coverage-campaign-oracle.test.ts`,
        `tests/sync-metadata-session-persisted-oracle.test.ts`,
        `tests/sync-metadata-session-sqlite-oracle.test.ts`,
        `tests/sync-metadata-recreation-oracle.test.ts`,
        `tests/sync-metadata-overlap-oracle.test.ts`,
        `tests/sync-metadata-delayed-notice-oracle.test.ts`,
        `tests/sync-metadata-guarded-cancellation-oracle.test.ts`,
        `tests/sync-metadata-cache-lineage-oracle.test.ts`,
        `tests/sync-metadata-cleanup-lineage-oracle.test.ts`,
        `tests/sync-metadata-schema-factory-oracle.test.ts`,
        `tests/sync-metadata-buffered-recovery-oracle.test.ts`,
        `tests/shared-logical-scheduling-oracle.test.ts`,
        `tests/persisted-peer-claim-admission-oracle.test.ts`,
        `tests/persisted-peer-gap-demand-oracle.test.ts`,
        `tests/persisted-peer-read-authority-oracle.test.ts`,
        `tests/persisted-targeted-row-authority-oracle.test.ts`,
        `tests/persisted-retired-peer-work-oracle.test.ts`,
        `tests/persisted-reload-replacement-oracle.test.ts`,
        `tests/persisted-reset-recovery-oracle.test.ts`,
        `tests/persisted-row-metadata-transport-oracle.test.ts`,
        `tests/persisted-readiness-oracle.test.ts`,
        `tests/persisted-sync-problem-oracle.test.ts`,
        `tests/sqlite-resume-snapshot-oracle.test.ts`,
        `tests/persisted-optimistic-history-oracle.property.test.ts`,
        `tests/sync-metadata-missing-row-oracle.test.ts`,
        `tests/sync-metadata-recovery-oracle.test.ts`,
        `tests/sync-metadata-coherent-read-grammar-oracle.test.ts`,
        `tests/sync-metadata-guarded-order-oracle.test.ts`,
        `tests/sync-metadata-journal-only-oracle.test.ts`,
        `tests/sync-metadata-named-detail-oracle.test.ts`,
        `tests/sync-metadata-peer-truncate-oracle.test.ts`,
        `tests/sync-metadata-schema-local-mutation-oracle.test.ts`,
      ],
    },
  },
})

export default mergeConfig(
  config,
  tanstackViteConfig({
    entry: [`./src/index.ts`, `./src/broadcast-coordinator.ts`],
    srcDir: `./src`,
  }),
)
