/**
 * This oracle owns, in Node, the promise that an RxDB Collection's built-in
 * insert, update and delete handlers settle their transaction by their own
 * Promise, checked on the rows and transaction outcome before and after
 * settlement. It owns `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * collection.insert(row)                         // → the optimistic row overlays the source rows while the handler persists it to RxDB
 *                                                // → the transaction completes or fails as the handler's own Promise does
 *                                                // → the accepted RxDB write applies when optimistic state drops, also after a handler rejection
 * collection.update(key, change) or .delete(key) // → the same three results, for the updated or deleted row
 * ```
 *
 * `mutation-source-batch-oracle.ts` states the law and registers it. This
 * receiver runs the RxDB handlers over real RxDB memory storage.
 *
 * Real RxDB handlers receive the existing optimistic-history judgment.
 */
import { observeRxdbMutation } from './mutation-driver'
import { registerRxdbMutationSourceBatch } from './mutation-source-batch-oracle'

registerRxdbMutationSourceBatch(
  `adapter.rxdb.mutation-source-batch`,
  observeRxdbMutation,
  {
    owns: [`src/rxdb.ts#rxdbCollectionOptions`],
  },
)
