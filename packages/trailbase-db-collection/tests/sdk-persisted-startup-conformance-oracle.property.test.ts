/**
 * This oracle owns TrailBase's promise under the shared persisted-startup law
 * through the installed `trailbase` SDK, checked on the Collection's rows at
 * the first result, after it is durable, after a refresh and after a reopen.
 * It owns `src/trailbase.ts#trailBaseCollectionOptions`.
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
 * Actual installed SDK receives the shared persisted startup law unchanged.
 */
import {
  persistedStartupHistories,
  persistedStartupHistoryArb,
} from '../../db-adapter-conformance/tests/persisted-startup-oracle'
import { registerPersistedStartupConformance } from '../../db-adapter-conformance/tests/persisted-startup-oracle-suite'
import { trailBaseSdkStartupAdapter } from './sdk-persisted-startup-driver'

registerPersistedStartupConformance({
  property: `adapter.trailbase.persisted-startup.sdk`,
  adapter: trailBaseSdkStartupAdapter,
  owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
  histories: persistedStartupHistories,
  arbitrary: persistedStartupHistoryArb(`collection`),
})
