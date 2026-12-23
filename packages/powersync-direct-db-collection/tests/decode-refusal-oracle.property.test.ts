/**
 * This oracle owns, for the direct PowerSync adapter on Node, the promise
 * that its `parse` decoder admits one coherent batch or refuses it whole, and
 * that a refusal fails the right load or health. It owns
 * `powerSyncCollectionOptions`.
 *
 * ```ts
 * createCollection(powerSyncCollectionOptions({ client, table, parse }))
 *   // → each row keeps its id and the Date and boolean values that parse authored
 *   // → when parse throws on any row of a batch, no row of that batch becomes public
 *   // → an eager initial refusal fails source loading; an on-demand refusal fails the query's load and the source stays ready; a live refusal keeps the ready rows and reports a sync error
 *   // → a valid cached startup becomes ready without a configuration failure
 * ```
 *
 * `db-adapter-conformance/tests/decode-refusal-oracle.ts` states the law, and
 * `decode-refusal-oracle-suite.ts` registers it for every host.
 *
 * The real standalone SDK receives shared decoder admission histories through
 * controlled NDJSON. The shared family owns values, refusal, publication,
 * health and cleanup judgments. This registration adds no expected answers.
 */
import { registerDecodeRefusal } from '../../db-adapter-conformance/tests/decode-refusal-oracle-suite'
import { directDecodeAdapter } from './decode-refusal-driver'

registerDecodeRefusal(
  `adapter-conformance.decode-refusal.powersync-direct`,
  directDecodeAdapter,
  {
    owns: [`src/index.ts#powerSyncCollectionOptions`],
  },
)
