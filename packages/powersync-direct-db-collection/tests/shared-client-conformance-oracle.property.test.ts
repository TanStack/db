/**
 * This oracle owns, for the direct PowerSync adapter on Node, the promise that
 * source Collections on one client and table share the provider
 * independently. It owns `powerSyncCollectionOptions`.
 *
 * ```ts
 * createCollection(powerSyncCollectionOptions({ client, table: 'items', streams })) // twice, on one client
 *   // → each Collection shows every row synced for the table, including a healthy peer's changes during a scoped rejection
 *   // → each Collection's health keeps its distinct stream errors until recovery or release
 * await first.cleanup() // → the peer keeps its resources and later delivery; the retired run's pending SDK waits are released
 * createCollection(powerSyncCollectionOptions({ client, table: 'items' })) // → with no streams, starts on the cached rows without a remote checkpoint
 * ```
 *
 * Real standalone SDK receives the shared same-table composition judgment.
 * `db-adapter-conformance/tests/shared-client-oracle.ts` states the law, and
 * `shared-client-oracle-suite.ts` registers it for every host.
 */
import { registerSharedClientConformance } from '../../db-adapter-conformance/tests/shared-client-oracle-suite'
import { observeDirectSharedClient } from './shared-client-driver'

registerSharedClientConformance(
  `adapter.powersync-direct.shared-client`,
  observeDirectSharedClient,
  {
    owns: [`src/index.ts#powerSyncCollectionOptions`],
  },
)
