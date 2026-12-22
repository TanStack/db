/**
 * This oracle owns native PowerSync's on-demand promise that source rows
 * follow the union of active demands, checked on the source Collection's rows
 * after real SQLite reads and change callbacks consume provider work. It owns
 * `src/powersync.ts#powerSyncCollectionOptions`.
 *
 * ```ts
 * subscription.requestSnapshot({ where })    // → the source holds exactly the rows that some active predicate supports
 * subscription.requestSnapshot({ limit: 2 }) // → with no predicate, supports every row, even with a limit
 * subscription.unsubscribe()                 // → keeps rows another active demand supports, with their live values
 *                                            // → removes rows only the retired demand supported
 * ```
 *
 * The law, its model and its check live in `demand-union-oracle.ts` and
 * `demand-union-oracle-suite.ts`.
 *
 * The installed Node PowerSync SDK receives the union judgment.
 */
import { observeDemandUnion } from './demand-union-driver'
import { registerDemandUnion } from './demand-union-oracle-suite'
import { openNativeReceivingDatabase } from './native-receiving-host'

registerDemandUnion(
  `adapter.powersync.demand-union`,
  (h, id) => observeDemandUnion(openNativeReceivingDatabase, h, id),
  {
    owns: [`src/powersync.ts#powerSyncCollectionOptions`],
  },
)
