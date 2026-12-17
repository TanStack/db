/**
 * The public collection oracles, run against TrailBase collections over the
 * TrailBase server of trailbase-e2e-config.ts. Each oracle judges
 * `trailBaseCollectionOptions`, the adapter entry that builds those
 * collections, so the gap report can mutate it and count the oracles' kills.
 * Each history gets fresh collections, and the previous history's are
 * cleaned up first. The subset requests that TrailBase receives are record
 * API filters, which this consumer does not translate back, so
 * `paginationRequestsOracle` does not run here.
 */
import { afterAll, beforeAll } from 'vitest'
import {
  joinsOracle,
  liveUpdatesOracle,
  paginationOracle,
  predicatesOracle,
} from '@tanstack/db/collection-oracles'
import { createTrailBaseE2E } from './trailbase-e2e-config'
import type { E2ETestConfig } from '../../db-collection-e2e/src/types'

let e2e: Awaited<ReturnType<typeof createTrailBaseE2E>>
let current: E2ETestConfig | undefined

beforeAll(async () => {
  e2e = await createTrailBaseE2E(
    `packages/trailbase-db-collection/e2e/collection-oracles.e2e.test.ts`,
  )
}, 120000)

afterAll(async () => {
  await current?.teardown()
})

const getConfig = async () => {
  await current?.teardown()
  current = await e2e.getConfig(() => {})
  return current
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
