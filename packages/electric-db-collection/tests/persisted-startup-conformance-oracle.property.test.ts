/**
 * This oracle owns a persisted Electric Collection's promise that its complete
 * eager initial result replaces the saved rows, checked at the first result,
 * after it is durable, after a refresh and after a reopen. It owns
 * `src/electric.ts#electricCollectionOptions`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...electricCollectionOptions(config), persistence })).preload() // → the complete result replaces every saved row
 *                                                                                                              // → that result is durable before a later refresh, and after a reopen
 *                                                                                                              // → the saved snapshot until that result arrives, when the initial render is network-first
 * ```
 *
 * The shared suite
 * `db-adapter-conformance/tests/persisted-startup-oracle-suite.ts` and its
 * model `persisted-startup-oracle.ts` state the full law and check. This
 * receiver adds Electric's collection-wide source on each storage host.
 *
 * Electric's complete eager initial result receives the shared persistence
 * replacement law. The shared suite crosses old/new membership, empty results,
 * changed overlap values and both restore orders on each storage host.
 */
import { describe } from 'vitest'
import {
  persistedStartupHistories,
  persistedStartupHistoryArb,
} from '../../db-adapter-conformance/tests/persisted-startup-oracle'
import { registerPersistedStartupConformance } from '../../db-adapter-conformance/tests/persisted-startup-oracle-suite'
import { electricStartupAdapter } from './persisted-startup-driver'

const historyArb = persistedStartupHistoryArb(`collection`)
describe(`persisted startup conformance: Electric`, () => {
  registerPersistedStartupConformance({
    property: `adapter.electric.persisted-startup`,
    adapter: electricStartupAdapter,
    // The receiving path judges persisted startup through this adapter entry.
    // The shared model owns replacement; this list lets the gap CLI credit it.
    owns: [`src/electric.ts#electricCollectionOptions`],
    histories: persistedStartupHistories,
    arbitrary: historyArb,
  })
})
