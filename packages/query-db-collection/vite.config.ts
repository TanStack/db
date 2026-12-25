import { readFile } from 'node:fs/promises'
import { defineConfig, mergeConfig } from 'vitest/config'
import { tanstackViteConfig } from '@tanstack/vite-config'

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
  // Tests run under vitest.config.ts, which Vitest prefers over this build config.
  // This config claims no tests, so a search for the config that runs a test
  // file, such as oracle-replay's, cannot pick it and run the file under build
  // settings.
  test: { include: [] },
})

export default mergeConfig(
  config,
  tanstackViteConfig({
    cjs: false,
    entry: `./src/index.ts`,
    srcDir: `./src`,
  }),
)
