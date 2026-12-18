/**
 * The public collection oracles, run against TrailBase collections over the
 * TrailBase server of trailbase-e2e-config.ts. Each oracle judges
 * `trailBaseCollectionOptions`, the adapter entry that builds those
 * collections, so the gap report can mutate it and count the oracles' kills.
 * Each history gets fresh collections, and the previous history's are
 * cleaned up first: each collection is registered for release as it is
 * created, so a setup that fails part way leaks none. The subset requests
 * that TrailBase receives are record API filters, which this consumer does
 * not translate back, so `paginationRequestsOracle` does not run here.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  joinsOracle,
  liveUpdatesOracle,
  paginationOracle,
  predicatesOracle,
} from '@tanstack/db/collection-oracles'
import { createTrailBaseE2E } from './trailbase-e2e-config'

let e2e: Awaited<ReturnType<typeof createTrailBaseE2E>>
const owned: Array<() => Promise<void>> = []
// Attempt every release, in reverse order, before reporting any failure.
const releaseOwned = async () => {
  const errors: Array<unknown> = []
  for (const cleanup of owned.splice(0).reverse()) {
    try {
      await cleanup()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1)
    throw new AggregateError(errors, `TrailBase collection cleanup failed`)
}

beforeAll(async () => {
  e2e = await createTrailBaseE2E(
    `packages/trailbase-db-collection/e2e/collection-oracles.e2e.test.ts`,
  )
}, 120000)

afterAll(releaseOwned)

const getConfig = async () => {
  await releaseOwned()
  return e2e.getConfig((collection) => {
    owned.push(() => collection.cleanup())
  })
}

predicatesOracle(getConfig, {
  owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
})
paginationOracle(getConfig, {
  owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
})
joinsOracle(getConfig, {
  owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
})
liveUpdatesOracle(getConfig, {
  owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
})
