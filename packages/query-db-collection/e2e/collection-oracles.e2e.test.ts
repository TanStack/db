/**
 * The public collection oracles, run against Query collections over the
 * finite in-memory backend of query-e2e-config.ts. Each oracle judges
 * `queryCollectionOptions`, the adapter entry that builds those collections,
 * so the gap report can mutate it and count the oracles' kills.
 */
import { afterAll, afterEach, beforeAll } from 'vitest'
import {
  joinsOracle,
  liveUpdatesOracle,
  paginationOracle,
  paginationRequestsOracle,
  predicatesOracle,
} from '@tanstack/db/collection-oracles'
import { createQueryE2EConfig } from './query-e2e-config'
import type { QueryE2EConfig } from './query-e2e-config'

let config: QueryE2EConfig

beforeAll(async () => {
  config = await createQueryE2EConfig(
    `packages/query-db-collection/e2e/collection-oracles.e2e.test.ts`,
  )
})

afterEach(async () => {
  await config.afterEach?.()
})

afterAll(async () => {
  await config.teardown()
})

// The joins and live-updates histories write the backend between loads. A
// reacquired released subset would project its retained Query cache entry,
// as query-collection.md states, and miss the new history's owned rows, so
// each history starts with no released entry left. That also makes every
// history's subsets reach the backend, where paginationRequestsOracle reads
// them.
const getConfig = () => {
  config.dropReleasedSubsets()
  return Promise.resolve(config)
}

predicatesOracle(getConfig, { owns: [`src/query.ts#queryCollectionOptions`] })
paginationOracle(getConfig, { owns: [`src/query.ts#queryCollectionOptions`] })
paginationRequestsOracle(getConfig, {
  owns: [`src/query.ts#queryCollectionOptions`],
})
joinsOracle(getConfig, { owns: [`src/query.ts#queryCollectionOptions`] })
liveUpdatesOracle(getConfig, { owns: [`src/query.ts#queryCollectionOptions`] })
