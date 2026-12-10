/** Collection wiring is configuration evidence, not a product state oracle. */
import { expect, test } from 'vitest'
import browserConfig from '../../browser-db-sqlite-persistence/vite.config'
import electronConfig from '../../electron-db-sqlite-persistence/vite.config'
import config from '../vite.config'

test.each([
  {
    name: `core`,
    packageConfig: config,
    dynamicFiles: [
      `tests/atomic-subset-reload-node-oracle.test.ts`,
      `tests/eager-reload-peer-publication-oracle.test.ts`,
      `tests/scoped-recovery-peer-publication-oracle.test.ts`,
    ],
  },
  {
    name: `Browser`,
    packageConfig: browserConfig,
    dynamicFiles: [`tests/electric-source-delivery-sdk-oracle.test.ts`],
  },
  {
    name: `Electron`,
    packageConfig: electronConfig,
    dynamicFiles: [`tests/atomic-subset-reload-oracle.electron.e2e.test.ts`],
  },
])(
  `$name dynamic oracles stay outside the static typecheck collector`,
  ({ packageConfig, dynamicFiles }) => {
    expect(packageConfig.test?.include).toContain(`tests/**/*.test.ts`)
    expect(packageConfig.test?.typecheck?.enabled).toBe(true)
    for (const file of dynamicFiles)
      expect(packageConfig.test?.typecheck?.exclude).toContain(file)
  },
)
