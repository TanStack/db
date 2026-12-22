/**
 * Collection oracles: the laws that a collection adapter must satisfy, each
 * with its independent expected results, ready to run against a real
 * backend.
 *
 * An adapter seeds its backend with `generateSeedData()`, captures the rows
 * with `captureSeedData`, and returns a `CollectionOracleConfig` with eager
 * and on-demand collections over that backend. Each oracle registers an
 * `oracleProperty` from `@tanstack/oracles`, and its `owns` option names the
 * adapter code it judges, so `oracle-gaps` can report what the oracles leave
 * unjudged. See the "Testing Collection Adapters" guide.
 */
export type {
  OracleUser,
  OraclePost,
  OracleComment,
  CollectionOracleFixture,
  CollectionOracleTables,
  CollectionOracleMutations,
  CollectionOracleConfig,
  GetCollectionOracleConfig,
  CollectionOracleRequestsConfig,
  GetCollectionOracleRequestsConfig,
} from './types.js'
export type { CollectionOracleOptions } from './options.js'
export { generateSeedData, captureSeedData } from './fixture.js'
export type { FixtureDiagnostics, FixtureValue } from './fixture-artifact.js'

export { predicatesOracle } from './predicates-oracle.js'
export { paginationOracle } from './pagination-oracle.js'
export { paginationRequestsOracle } from './pagination-requests-oracle.js'
export { joinsOracle } from './joins-oracle.js'
export { liveUpdatesOracle } from './live-updates-oracle.js'

// Helpers for an adapter's own tests that own backend rows and queries.
export {
  waitFor,
  waitForQueryData,
  withQueryCleanup,
  withOwnedUsers,
  userFixture,
  captureUserRows,
  assertUserRows,
  waitForUserRows,
  waitForOwnedUser,
} from './support.js'
export type { OwnedUsers } from './support.js'
