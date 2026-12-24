/**
 * This file receives the shared moves oracle on the Electric adapter: a
 * Collection over a shape whose WHERE clause has a subquery holds the posts of
 * active users, checked on its entries and change callbacks after each authored
 * step, in eager, on-demand and progressive sync. It owns
 * `src/electric.ts#createElectricSync` and `src/tag-index.ts`.
 *
 * ```ts
 * createCollection(electricCollectionOptions({ shapeOptions: { params: { where: `"userId" IN (SELECT id FROM users WHERE "isActive" = true)` } }, syncMode }))
 * collection.entries()               // → exactly the owned posts whose user is active, each under its own key
 * UPDATE users SET "isActive" = true  // → that user's posts move in
 * UPDATE users SET "isActive" = false // → that user's posts move out, and a later snapshot does not re-include them
 * collection.subscribeChanges(cb)     // → its change callbacks reconstruct its rows
 * ```
 *
 * `db-collection-e2e/src/suites/moves-oracle.suite.ts` states the full law,
 * its histories and its comparison. This receiver supplies real PostgreSQL and
 * Electric, and creates the users and posts tables that the suite's histories
 * write, through the setup in `electric-e2e-config.ts` that the ordinary
 * suites of `electric.e2e.test.ts` also use, each with its own tables.
 */
import { describe } from 'vitest'
import { createMovesTestSuite } from '../../db-collection-e2e/src/index'
import { useElectricE2EConfig } from './electric-e2e-config'

describe(`Electric Collection E2E moves oracle`, () => {
  const getConfig = useElectricE2EConfig(
    'packages/electric-db-collection/e2e/electric-moves-oracle.e2e.test.ts',
  )

  createMovesTestSuite(getConfig as any, {
    owns: [`src/electric.ts#createElectricSync`, `src/tag-index.ts`],
  })
})
