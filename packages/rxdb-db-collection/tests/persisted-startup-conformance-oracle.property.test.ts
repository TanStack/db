/**
 * This oracle owns, on RxDB, the promise that a complete eager source result
 * replaces its persisted baseline, checked on the Collection's rows at the
 * first result, after it is durable, after a refresh and after a reopen, on
 * the controlled and the node-sqlite host. It owns
 * `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...rxdbCollectionOptions({ rxCollection }), persistence })).preload() // → the source's complete result replaces the saved rows
 *                                                                                                                  // → that result is durable before a later refresh, and after a reopen
 *                                                                                                                  // → the saved snapshot until that result arrives, when the initial render is network-first
 *                                                                                                                  // → a surviving peer keeps only its own rows
 * ```
 *
 * `db-adapter-conformance/tests/persisted-startup-oracle-suite.ts` registers
 * the law, and `persisted-startup-oracle.ts` holds its model and checks. This
 * receiver runs the RxDB startup adapter in `persisted-startup-driver.ts`
 * and opts in to scoped startup commits: an ordinary startup commit is kept
 * without a full replacement.
 *
 * RxDB's complete eager initial result receives the shared persistence
 * replacement law. The shared suite crosses old/new membership, empty results,
 * changed overlap values and both restore orders on each storage host.
 */
import { describe } from 'vitest'
import {
  persistedStartupHistoryArb,
  persistedStartupSingleCommitHistories,
} from '../../db-adapter-conformance/tests/persisted-startup-oracle'
import { registerPersistedStartupConformance } from '../../db-adapter-conformance/tests/persisted-startup-oracle-suite'
import { rxdbStartupAdapter } from './persisted-startup-driver'

const historyArb = persistedStartupHistoryArb(`collection`, false, true)
describe(`persisted startup conformance: RxDB`, () => {
  registerPersistedStartupConformance({
    property: `adapter.rxdb.persisted-startup`,
    adapter: rxdbStartupAdapter,
    // The receiving path judges persisted startup through this adapter entry.
    // The shared model owns replacement; this list lets the gap CLI credit it.
    owns: [`src/rxdb.ts#rxdbCollectionOptions`],
    histories: persistedStartupSingleCommitHistories,
    arbitrary: historyArb,
    scopedStartupCommit: true,
  })
})
