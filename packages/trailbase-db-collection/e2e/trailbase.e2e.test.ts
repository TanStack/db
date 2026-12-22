/**
 * TrailBase Collection E2E Tests
 *
 * End-to-end tests using actual TrailBase server with sync.
 * Uses shared test suites from @tanstack/db-collection-e2e.
 */

import { afterEach, describe } from 'vitest'
import {
  createCollationTestSuite,
  createDeduplicationTestSuite,
  createLiveUpdatesUnitTestSuite,
  createMutationsTestSuite,
} from '../../db-collection-e2e/src/index'
import { createTrailBaseE2E } from './trailbase-e2e-config'

describe(`TrailBase Collection E2E Tests`, async () => {
  const cleanups: Array<() => Promise<void>> = []
  const own = (collection: { cleanup: () => Promise<void> }) => {
    cleanups.push(() => collection.cleanup())
  }
  afterEach(async () => {
    const errors: Array<unknown> = []
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1)
      throw new AggregateError(errors, 'TrailBase collection cleanup failed')
  })

  const e2e = await createTrailBaseE2E(
    `packages/trailbase-db-collection/e2e/trailbase.e2e.test.ts`,
  )
  const getConfig = () => e2e.getConfig(own)

  // The four witness suites run as oracles in collection-oracles.e2e.test.ts.
  createDeduplicationTestSuite(getConfig)
  createCollationTestSuite(getConfig)
  createMutationsTestSuite(getConfig)
  createLiveUpdatesUnitTestSuite(getConfig)
})
