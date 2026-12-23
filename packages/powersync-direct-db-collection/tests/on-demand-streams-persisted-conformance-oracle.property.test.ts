/**
 * This oracle owns, for the direct PowerSync adapter under the public
 * persistence wrapper on Node, the promise that on-demand Sync Streams belong
 * to the queries that need them, and that a subset load is ready only on
 * applied rows. It owns `powerSyncCollectionOptions` and
 * `createSubsetHandlers`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...powerSyncCollectionOptions({ client, table, getSubscriptions }), persistence }))
 *   // → a query's load is ready only after its rows apply, and not when a stream error came after provider synchronization
 *   // → a failed stream that another query still holds keeps source health unhealthy; its recovery clears every earlier failure
 *   // → cleanup, also from inside getSubscriptions, leaves no provider stream running
 * ```
 *
 * `db-adapter-conformance/tests/on-demand-streams-oracle-suite.ts` states the
 * law and its limits.
 *
 * Controlled storage and real Node SQLite receive the same on-demand stream
 * grammar and public judgment through persistedCollectionOptions. Applied
 * receipts now include the wrapper's actual durable handoff. This adds a
 * receiving path, without substituting cached rows or a second error model.
 * No durability across restart is inferred from public-row comparisons.
 */
import { registerOnDemandStreamsConformance } from '../../db-adapter-conformance/tests/on-demand-streams-oracle-suite'
import { createStartupHost } from '../../db-adapter-conformance/tests/persisted-startup-host'
import { persistedDirectOnDemandStreamsAdapter } from './on-demand-streams-persisted-driver'

registerOnDemandStreamsConformance(
  `adapter.powersync-direct.on-demand-streams.persisted-controlled`,
  persistedDirectOnDemandStreamsAdapter(() => createStartupHost(`controlled`)),
  {
    owns: [
      `src/index.ts#powerSyncCollectionOptions`,
      `src/subsets.ts#createSubsetHandlers`,
    ],
    receivingPath: `Real installed SDK through persistedCollectionOptions with controlled storage and HTTP. No saved-row durability, restart, browser, or deployed-service claim.`,
  },
)
registerOnDemandStreamsConformance(
  `adapter.powersync-direct.on-demand-streams.persisted-node-sqlite`,
  persistedDirectOnDemandStreamsAdapter(() => createStartupHost(`node-sqlite`)),
  {
    owns: [
      `src/index.ts#powerSyncCollectionOptions`,
      `src/subsets.ts#createSubsetHandlers`,
    ],
    receivingPath: `Real installed SDK through persistedCollectionOptions with actual Node SQLite and controlled HTTP. No restart durability, browser or deployed-service claim.`,
  },
)
