/**
 * This oracle owns, for the direct PowerSync adapter on Node, the promise that
 * an eager reload replaces the retained rows with the complete new result,
 * and that a terminal initial-gate failure rejects the load it ends. It owns
 * `powerSyncCollectionOptions`.
 *
 * ```ts
 * await collection.reload()
 *   // → the previous rows stay public until the new sync run delivers a complete result
 *   // → then the rows equal that result, and keys it omits are gone
 *   // → rejects on a terminal initial-gate failure, keeping the retained rows and status
 * await collection.preload()
 *   // → rejects on a terminal initial-gate failure, also for a fresh Collection that shares the failed provider
 *   // → a new sync run afterwards can still succeed
 * ```
 *
 * `db-adapter-conformance/tests/eager-reload-oracle.ts` states the reload
 * law, and `eager-reload-oracle-suite.ts` registers both properties for every
 * host.
 *
 * The direct adapter receives the unchanged complete-result reload judgment
 * through its real SDK and controlled PowerSync protocol. The additional
 * shared failure grammar checks initial-gate rejection, shared-provider joins,
 * and failure of reload before a complete replacement can be published.
 */
import {
  registerEagerGateFailureConformance,
  registerEagerReloadConformance,
} from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import {
  directEagerGateAdapter,
  directEagerReloadAdapter,
} from './eager-reload-driver'

registerEagerReloadConformance(
  `adapter.powersync-direct.eager-reload`,
  directEagerReloadAdapter,
  {
    owns: [`src/index.ts#powerSyncCollectionOptions`],
    replacement: `truncate`,
  },
)
registerEagerGateFailureConformance(
  `adapter.powersync-direct.eager-gate-failure`,
  directEagerGateAdapter,
  {
    owns: [`src/index.ts#powerSyncCollectionOptions`],
  },
)
