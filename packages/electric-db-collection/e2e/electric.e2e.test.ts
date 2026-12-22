/**
 * Electric Collection E2E Tests
 *
 * end-to-end tests using actual Postgres + Electric sync
 */

import { afterAll, afterEach, beforeAll, describe } from 'vitest'
import {
  createCollationTestSuite,
  createDeduplicationTestSuite,
  createLiveUpdatesUnitTestSuite,
  createMutationsTestSuite,
} from '../../db-collection-e2e/src/index'
import { createMovesTestSuite } from './suites/moves-oracle.suite'
import { createProgressiveTestSuite } from './suites/progressive.suite'
import { createElectricE2EConfig } from './electric-e2e-config'
import type { ElectricE2EConfig } from './electric-e2e-config'

describe(`Electric Collection E2E Tests`, () => {
  let config: ElectricE2EConfig

  beforeAll(async () => {
    config = await createElectricE2EConfig(
      `packages/electric-db-collection/e2e/electric.e2e.test.ts`,
    )
  }, 60000) // 60 second timeout for setup

  afterEach(async () => {
    if (config.afterEach) {
      await config.afterEach()
    }
  })

  afterAll(async () => {
    await config.teardown()
  })

  // Helper to get config
  function getConfig() {
    return Promise.resolve(config)
  }

  // The four witness suites run as oracles in collection-oracles.e2e.test.ts.
  createDeduplicationTestSuite(getConfig)
  createCollationTestSuite(getConfig)
  createMutationsTestSuite(getConfig)
  createLiveUpdatesUnitTestSuite(getConfig)
  createProgressiveTestSuite(getConfig)
  createMovesTestSuite(getConfig as any, {
    owns: [`src/electric.ts#createElectricSync`, `src/tag-index.ts`],
  })
})
