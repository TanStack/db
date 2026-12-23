import { tanstackViteConfig } from '@tanstack/vite-config'
import { defineConfig, mergeConfig } from 'vitest/config'
import packageJson from './package.json' with { type: 'json' }

const config = defineConfig({
  test: {
    passWithNoTests: true,
    name: packageJson.name,
    dir: `./tests`,
    environment: `node`,
    coverage: { enabled: true, provider: `istanbul`, include: [`src/**/*`] },
    typecheck: { enabled: true },
    setupFiles: 'tests/setup.ts',
  },
})

export default mergeConfig(
  config,
  tanstackViteConfig({
    cjs: false,
    entry: `./src/index.ts`,
    srcDir: `./src`,
  }),
)
