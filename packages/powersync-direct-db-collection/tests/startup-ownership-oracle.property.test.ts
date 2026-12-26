/**
 * This oracle owns the construction ownership promise of a PowerSync Direct
 * source Collection on the installed standalone SDK in Node, checked after
 * start, after each cleanup, and at the end. It owns
 * `src/index.ts#powerSyncCollectionOptions`.
 *
 * ```ts
 * createCollection(powerSyncCollectionOptions({ client, table, streams }))   // → status 'crashed' with its primary failure, when a listener, subscription value or lease wait throws
 *                                                                           // → every resource it acquired released once, a ready peer untouched
 * collection.cleanup(); collection.cleanup()                                // → each of its resources released once; the peer keeps its rows
 * ```
 *
 * Installed standalone SDK receives the shared construction ownership law.
 * `registerSharedConstructionConformance` in
 * `db-adapter-conformance/tests/shared-client-oracle-suite.ts` states the law,
 * its authority and limits, and `shared-client-oracle.ts` holds its model and
 * history grammar. This receiver adds the real SDK in Node, driven by
 * `observeDirectConstruction`.
 */
import { registerSharedConstructionConformance } from '../../db-adapter-conformance/tests/shared-client-oracle-suite'
import { observeDirectConstruction } from './sync-run-boundary-driver'

registerSharedConstructionConformance(
  `adapter.powersync-direct.construction`,
  observeDirectConstruction,
  { owns: [`src/index.ts#powerSyncCollectionOptions`] },
)
