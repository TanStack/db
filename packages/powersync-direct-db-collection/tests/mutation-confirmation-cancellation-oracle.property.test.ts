/**
 * This oracle owns, for the direct PowerSync adapter on Node, the promise that
 * an aborted confirmation wait rejects its mutation handler and confirms no
 * backend write. It owns `powerSyncCollectionOptions`.
 *
 * ```ts
 * collection.utils.confirmWrites({ signal }) // inside onInsert, onUpdate or onDelete
 *   // → when signal aborts, rejects the handler and confirms no backend write
 *   // → the unconfirmed base rows remain; after collection.cleanup(), the cleared rows remain
 * ```
 *
 * Node receives the shared wait-cancellation projection.
 * `mutation-confirmation-cancellation-registration-oracle.ts` states the law
 * and its limits.
 */
import { registerMutationCancellation } from './mutation-confirmation-cancellation-registration-oracle'
import { runDirectMutationConfirmation } from './mutation-confirmation-driver'

registerMutationCancellation(
  `powersync-direct.mutation-confirmation-cancellation`,
  runDirectMutationConfirmation,
  {
    owns: [`src/index.ts#powerSyncCollectionOptions`],
  },
)
