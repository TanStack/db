import { readFile } from 'node:fs/promises'
import { defineConfig, mergeConfig } from 'vitest/config'
import { tanstackViteConfig } from '@tanstack/vite-config'
import packageJson from './package.json'

const config = defineConfig({
  plugins: [
    {
      name: `query-eager-runtime`,
      enforce: `pre`,
      async load(id) {
        if (!id.endsWith(`/src/query-eager-sync.ts`)) return
        const runtime = id.replace(/query-eager-sync\.ts$/, `query-sync.ts`)
        this.addWatchFile(runtime)
        const source = await readFile(runtime, `utf8`)
        const marker = `const advancedRuntime = true as boolean`
        if (!source.includes(marker))
          this.error(`Cannot specialize the eager Query DB runtime`)
        return source.replace(
          marker,
          `const advancedRuntime = false as boolean`,
        )
      },
    },
  ],
  test: {
    name: packageJson.name,
    include: [`tests/**/*.test.ts`],
    exclude: [`e2e/**/*`],
    environment: `jsdom`,
    coverage: { enabled: true, provider: `istanbul`, include: [`src/**/*`] },
    typecheck: {
      enabled: true,
      include: [`tests/**/*.test.ts`, `tests/**/*.test-d.ts`],
      // oracleProperty registers runtime tests that the type-test collector
      // cannot discover. These files remain in the TypeScript program.
      exclude: [
        `tests/offline-executor-refresh-oracle.test.ts`,
        `tests/ownership-lifecycle.oracle.test.ts`,
        `tests/ordered-include-publication-query-oracle.test.ts`,
        `tests/persisted-rejected-write-cutoff-oracle.test.ts`,
        `tests/persisted-direct-ownership-oracle.test.ts`,
        `tests/immediate-eager-materialization-oracle.test.ts`,
        `tests/scope-omission-reacquisition-oracle.test.ts`,
        `tests/ownership-settlement.oracle.test.ts`,
        `tests/ownership-bottom.oracle.test.ts`,
        `tests/ownership-upper.oracle.test.ts`,
        `tests/ownership-confirmation.oracle.test.ts`,
      ],
    },
  },
})

export default mergeConfig(
  config,
  tanstackViteConfig({
    entry: `./src/index.ts`,
    srcDir: `./src`,
  }),
)
