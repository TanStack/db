/**
 * This oracle owns TrailBase's promise under the shared persisted-startup law,
 * on the controlled and node-sqlite storage hosts, checked on the
 * Collection's rows at the first result, after it is durable, after a refresh
 * and after a reopen. It owns `src/trailbase.ts#trailBaseCollectionOptions`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...trailBaseCollectionOptions(config), persistence })).preload() // → the complete eager result replaces the saved rows
 *                                                                                                             // → that result is durable before a later refresh, and after a reopen
 *                                                                                                             // → the saved snapshot until that result arrives, when the initial render is network-first
 *                                                                                                             // → a surviving peer keeps only its own rows
 * ```
 *
 * `persisted-startup-oracle.ts` in `packages/db-adapter-conformance` states
 * the laws and the model.
 *
 * TrailBase's complete eager initial result receives the shared persistence
 * replacement law. The shared suite crosses old/new membership, empty results,
 * changed overlap values and both restore orders on each storage host.
 */
import { describe } from 'vitest'
import {
  persistedStartupHistories,
  persistedStartupHistoryArb,
} from '../../db-adapter-conformance/tests/persisted-startup-oracle'
import { registerPersistedStartupConformance } from '../../db-adapter-conformance/tests/persisted-startup-oracle-suite'
import { trailBaseStartupAdapter } from './persisted-startup-driver'

const historyArb = persistedStartupHistoryArb(`collection`)
describe(`persisted startup conformance: TrailBase`, () => {
  registerPersistedStartupConformance({
    property: `adapter.trailbase.persisted-startup`,
    adapter: trailBaseStartupAdapter,
    // The receiving path judges persisted startup through this adapter entry.
    // The shared model owns replacement; this list lets the gap CLI credit it.
    owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
    histories: persistedStartupHistories,
    arbitrary: historyArb,
  })
})
