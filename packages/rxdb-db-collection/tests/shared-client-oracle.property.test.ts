/**
 * This oracle owns, in Node, the promise that two Collections over one
 * RxCollection mirror it independently, checked on both Collections' rows
 * and status after joining, after one cleanup and after a later change. It
 * owns `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * createCollection(rxdbCollectionOptions({ rxCollection })) // → each of two such Collections holds the whole RxCollection's rows
 * collectionA.cleanup()                                     // → releases only A's subscription and rows; B keeps its rows, status 'ready'
 *                                                           // → B receives later RxDB changes
 * ```
 *
 * `shared-client-oracle.ts` states the law and registers it. This
 * receiver runs it over installed RxDB memory storage.
 *
 * Node receives the RxDB shared-provider law through installed memory storage.
 */
import { registerRxdbSharedClient } from './shared-client-oracle'
import { observeRxdbSharedClient } from './shared-client-driver'

registerRxdbSharedClient(
  `adapter.rxdb.shared-client`,
  observeRxdbSharedClient,
  {
    owns: [`src/rxdb.ts#rxdbCollectionOptions`],
  },
)
