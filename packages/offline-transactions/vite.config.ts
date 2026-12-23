import { defineConfig, mergeConfig } from 'vitest/config'
import { tanstackViteConfig } from '@tanstack/vite-config'
import { stripOracleProbes } from '../../scripts/strip-oracle-probes.mjs'

const config = defineConfig({
  // The published build carries no oracle state probes.
  plugins: [stripOracleProbes()],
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
    entry: [`./src/index.ts`, `./src/react-native/index.ts`],
    srcDir: `./src`,
    externalDeps: [`react-native`, `@react-native-community/netinfo`],
  }),
)
