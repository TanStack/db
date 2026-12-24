import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // The Chromium receivers run under vitest.browser-oracles.config.ts.
    exclude: [`e2e/**`, `**/node_modules/**`, `**/*-oracle.browser.test.ts`],
    typecheck: {
      enabled: true,
      include: [`tests/**/*.test.ts`],
      // oracleProperty registers runtime tests that the type-test collector
      // cannot discover. These files remain in the TypeScript program.
      exclude: [
        `tests/collection-publication-query-oracle.test.ts`,
        `tests/eager-reload-conformance-oracle.property.test.ts`,
        `tests/offline-executor-refresh-oracle.test.ts`,
        `tests/ownership-lifecycle.oracle.test.ts`,
        `tests/persisted-rejected-write-cutoff-oracle.test.ts`,
        `tests/persisted-direct-ownership-oracle.test.ts`,
        `tests/immediate-eager-materialization-oracle.test.ts`,
        `tests/scope-omission-reacquisition-oracle.test.ts`,
        `tests/ownership-settlement.oracle.test.ts`,
        `tests/ownership-bottom.oracle.test.ts`,
        `tests/ownership-upper.oracle.test.ts`,
        `tests/ownership-confirmation.oracle.test.ts`,
        `tests/documented-mutations-oracle.test.ts`,
        // These register their histories only through oracleProperty, so the
        // static type-test collector finds no suite in them; `tsc --noEmit`
        // and the typecheck program still check them.
        `tests/reload-housekeeping-oracle.test.ts`,
        `tests/failing-queries-oracle.test.ts`,
        `tests/optimistic-ordered-refetch-oracle.test.ts`,
        `tests/refetch-ordered-prefix-oracle.test.ts`,
        `tests/mutation-handler-types-oracle.test.ts`,
        // The Chromium receiver runs under vitest.browser-oracles.config.ts.
        `tests/*-oracle.browser.test.ts`,
      ],
    },
  },
})
