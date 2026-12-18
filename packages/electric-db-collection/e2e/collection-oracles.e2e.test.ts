/**
 * The public collection oracles, run against Electric collections over the
 * real Postgres and Electric service of electric-e2e-config.ts. Each oracle
 * judges `electricCollectionOptions`, the adapter entry that builds those
 * collections, so the gap report can mutate it and count the oracles' kills.
 * The subset requests that Electric sends are SQL text, which this consumer
 * does not translate back, so `paginationRequestsOracle` does not run here.
 */
import { afterAll, afterEach, beforeAll } from 'vitest'
import {
  joinsOracle,
  liveUpdatesOracle,
  paginationOracle,
  predicatesOracle,
} from '@tanstack/db/collection-oracles'
import { createElectricE2EConfig } from './electric-e2e-config'
import type { ElectricE2EConfig } from './electric-e2e-config'

let config: ElectricE2EConfig

beforeAll(async () => {
  config = await createElectricE2EConfig(
    `packages/electric-db-collection/e2e/collection-oracles.e2e.test.ts`,
  )
}, 60000)

afterEach(async () => {
  await config.afterEach?.()
})

afterAll(async () => {
  await config.teardown()
})

const getConfig = () => Promise.resolve(config)

predicatesOracle(getConfig, {
  owns: [
    `src/electric.ts#electricCollectionOptions`,
    `src/sql-compiler.ts#compileSQL`,
  ],
})
paginationOracle(getConfig, {
  owns: [
    `src/electric.ts#electricCollectionOptions`,
    `src/sql-compiler.ts#compileSQL`,
  ],
})
joinsOracle(getConfig, {
  owns: [
    `src/electric.ts#electricCollectionOptions`,
    `src/sql-compiler.ts#compileSQL`,
  ],
})
liveUpdatesOracle(getConfig, {
  owns: [
    `src/electric.ts#electricCollectionOptions`,
    `src/sql-compiler.ts#compileSQL`,
  ],
})
