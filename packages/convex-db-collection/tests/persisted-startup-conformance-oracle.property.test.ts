/**
 * This oracle owns the persisted-startup promise of a Convex Collection: a
 * complete source result replaces its persisted baseline, checked on the
 * Collection's rows at each startup cut. It owns
 * `src/options.ts#convexCollectionOptions`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...convexCollectionOptions(config), persistence }))
 *   // → public and stored rows equal the first complete source result; saved rows it omits are gone
 *   // → the same rows when that result arrived before restore
 *   // → saved rows stay intact at network-first deadline fallback, before any source response
 * ```
 *
 * Convex receives the shared persistence law through complete push snapshots.
 * Its Collection-wide scope has no peer ownership. Nonempty durable rows,
 * omissions, overlapping updates and empty results cross both restore orders.
 * The shared laws, model and cut checks live in
 * `../../db-adapter-conformance/tests/persisted-startup-oracle.ts` and its
 * registration suite; this receiver supplies the Convex adapter driver.
 */
import { describe } from 'vitest'
import {
  persistedStartupHistories,
  persistedStartupHistoryArb,
} from '../../db-adapter-conformance/tests/persisted-startup-oracle'
import { registerPersistedStartupConformance } from '../../db-adapter-conformance/tests/persisted-startup-oracle-suite'
import { convexStartupAdapter } from './persisted-startup-driver'

const historyArb = persistedStartupHistoryArb(`collection`)
// Keep registration visible to Vitest's static typecheck collector as well
// as its runtime collector; the shared suite registers the actual law checks.
describe(`persisted startup conformance: Convex`, () => {
  registerPersistedStartupConformance({
    property: `adapter.convex.persisted-startup`,
    adapter: convexStartupAdapter,
    // The receiving path judges persisted startup through this adapter entry.
    // The shared model owns replacement; this list lets the gap CLI credit it.
    owns: [`src/options.ts#convexCollectionOptions`],
    histories: persistedStartupHistories,
    arbitrary: historyArb,
  })
})
