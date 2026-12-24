/**
 * This oracle owns, for the direct PowerSync adapter on Node, the promise that
 * on-demand Sync Streams belong to the queries that need them, and that a
 * subset load is ready only on applied rows. It owns
 * `powerSyncCollectionOptions` and `createSubsetHandlers`.
 *
 * ```ts
 * createCollection(powerSyncCollectionOptions({ client, table, getSubscriptions }))
 *   // → a query's load is ready only after its rows apply, and not when a stream error came after provider synchronization
 *   // → a failed stream that another query still holds keeps source health unhealthy; its recovery clears every earlier failure
 *   // → cleanup, also from inside getSubscriptions, leaves no provider stream running
 * ```
 *
 * Direct PowerSync receives the shared on-demand ownership/settlement law.
 * The model, legal grammar, public composition, comparison and constructions
 * live in db-adapter-conformance/tests/on-demand-streams-*. This file supplies
 * only the receiver and its judged production functions. Protocol events pass
 * through the installed SDK; no deployed-service or browser result is claimed.
 */
import { registerOnDemandStreamsConformance } from '../../db-adapter-conformance/tests/on-demand-streams-oracle-suite'
import { directOnDemandStreamsAdapter } from './on-demand-streams-driver'

registerOnDemandStreamsConformance(
  `adapter.powersync-direct.on-demand-streams`,
  directOnDemandStreamsAdapter(),
  {
    owns: [
      `src/index.ts#powerSyncCollectionOptions`,
      `src/subsets.ts#createSubsetHandlers`,
    ],
  },
)
