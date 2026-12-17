/**
 * Query Collection E2E Tests
 *
 * Tests using Query collections with mock backend
 */

import { afterAll, afterEach, beforeAll, describe } from 'vitest'
import {
  createCollationTestSuite,
  createDeduplicationTestSuite,
  createLiveUpdatesUnitTestSuite,
  createMutationsTestSuite,
} from '../../db-collection-e2e/src/index'
import { createQueryE2EConfig } from './query-e2e-config'
import type { E2ETestConfig } from '../../db-collection-e2e/src/types'

describe(`Query Collection E2E Tests`, () => {
  let config: E2ETestConfig

  beforeAll(async () => {
    config = await createQueryE2EConfig(
      'packages/query-db-collection/e2e/query.e2e.test.ts',
    )
  })

  afterEach(async () => {
    if (config.afterEach) {
      await config.afterEach()
    }
  })

  afterAll(async () => {
    await config.teardown()
  })

  function getConfig() {
    return Promise.resolve(config)
  }

  // Run the suites that are not yet oracles. The predicates, pagination,
  // joins, and live-updates cases run as the public collection oracles, with
  // their fixed histories, in collection-oracles.e2e.test.ts.
  createDeduplicationTestSuite(getConfig)
  createCollationTestSuite(getConfig)
  createMutationsTestSuite(getConfig)
  createLiveUpdatesUnitTestSuite(getConfig)
})
