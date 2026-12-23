import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // This config serves pages to Playwright and runs no Vitest tests. Without an
  // empty include, a search for the config that runs a test file, such as
  // oracle-replay's, finds it before the package's Vitest configs and runs that
  // file under Vitest's defaults.
  test: { include: [] },
  resolve: {
    alias: {
      '@tanstack/db': fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      '@tanstack/db-ivm': fileURLToPath(
        new URL('../db-ivm/src/index.ts', import.meta.url),
      ),
    },
  },
})
