import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const packageDirectory = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  // This config serves pages to Playwright and runs no Vitest tests. Without an
  // empty include, a search for the config that runs a test file, such as
  // oracle-replay's, finds it before the package's Vitest configs and runs that
  // file under Vitest's defaults.
  test: { include: [] },
  base: `./`,
  define: { __SUPABASE_DB_COLLECTION_VERSION__: JSON.stringify(`test`) },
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
  server: {
    proxy: {
      '/electric': {
        target: process.env.ELECTRIC_URL ?? `http://127.0.0.1:3000`,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/electric/, ``),
      },
    },
    fs: {
      allow: [resolve(packageDirectory, `../..`)],
    },
  },
})
