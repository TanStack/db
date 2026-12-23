/**
 * This oracle owns Query Collection's synchronous eager materialization in
 * Node, checked on the Collection's rows and status when `createCollection`
 * returns. It owns `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * createCollection(queryCollectionOptions({ initialData, startSync: true })) // → its rows and status 'ready', when createCollection returns
 *                                                                           // → the exact-key cached rows instead, when the QueryClient already holds that key
 *                                                                           // → starts no request, when the Query is fresh and disabled
 * ```
 *
 * Node receiver of the established synchronous eager materialization cut.
 * The shared module `immediate-eager-materialization-oracle.ts` states the
 * full law, its model and its check; this receiver adds the Node production
 * path from `immediate-eager-materialization-driver.ts`.
 */
import { oracleProperty } from '../../db/tests/oracle-property'
import { immediateEagerMaterializationOptions } from './immediate-eager-materialization-oracle'
import { observeImmediateEagerMaterialization } from './immediate-eager-materialization-driver'

const options = immediateEagerMaterializationOptions(async (h, id, observe) => {
  await observeImmediateEagerMaterialization(h, id, observe)
}, 'node')
oracleProperty({
  owns: ['src/query.ts#queryCollectionOptions'],
  ...options,
  check: (h, trace, expected) => options.check(h, trace, expected),
})
