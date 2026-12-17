/**
 * Supabase Collection E2E Tests
 *
 * End-to-end tests against a local Supabase stack (PostgREST + Realtime), using
 * the shared test suites from @tanstack/db-collection-e2e. The stack is booted
 * by ./global-setup.ts and its schema lives in supabase/migrations.
 */

import { afterEach, beforeEach, describe } from 'vitest'
import {
  createCollationTestSuite,
  createDeduplicationTestSuite,
  createMutationsTestSuite,
} from '@tanstack/db-collection-e2e'
import { createSupabaseE2E } from './supabase-e2e-config'

/**
 * Shared-suite cases that cannot pass against the local Supabase stack, by test
 * name, with the reason. The suites cannot be edited to accommodate Supabase,
 * so each case is skipped here and reported as skipped.
 */
const unsupportedCases = new Map<string, string>([
  [
    'should maintain query state during data changes',
    // Verified: the same steps pass when the live query under test is held by a
    // subscriber, so the collection itself keeps up with the changes.
    'Realtime delivers a change about 500ms after it is committed. This case ' +
      'inserts eleven rows one by one, waiting for each to be delivered, which ' +
      'takes longer than the five seconds a live query without subscribers ' +
      'survives, so the live query under test is garbage collected mid-test.',
  ],
])

describe('Supabase Collection E2E Tests', async () => {
  beforeEach(({ task, skip }) => {
    const reason = unsupportedCases.get(task.name)
    if (reason) skip(reason)
  })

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
      throw new AggregateError(errors, 'Supabase collection cleanup failed')
  })

  const e2e = await createSupabaseE2E(
    `packages/supabase-db-collection/e2e/supabase.e2e.test.ts`,
  )
  const getConfig = () => e2e.getConfig(own)

  // The four witness suites run as oracles in collection-oracles.e2e.test.ts.
  createDeduplicationTestSuite(getConfig)
  createCollationTestSuite(getConfig)
  createMutationsTestSuite(getConfig)
})
