/**
 * This oracle owns, for the direct PowerSync adapter on Node, the promise that
 * a write stays optimistic until its handler settles and then shows the
 * confirmed row without flicker. It owns `powerSyncCollectionOptions`.
 *
 * ```ts
 * collection.insert(row) // onInsert commits to the backend, then awaits collection.utils.confirmWrites()
 *   // → the backend commit comes before collection.utils.confirmWrites() resolves
 *   // → the row stays optimistic until onInsert settles, then shows the confirmed row with no flicker to the old row
 *   // → the transaction's outcome is onInsert's own outcome
 * ```
 *
 * Node receives the shared mutation law through the actual direct adapter.
 * `mutation-confirmation-registration-oracle.ts` states the law and its
 * limits.
 */
import { registerMutationConfirmation } from './mutation-confirmation-registration-oracle'
import { runDirectMutationConfirmation } from './mutation-confirmation-driver'

registerMutationConfirmation(
  `powersync-direct.mutation-confirmation`,
  runDirectMutationConfirmation,
  {
    owns: [`src/index.ts#powerSyncCollectionOptions`],
  },
)
