/**
 * This oracle owns the promise of TrailBase's built-in mutation handlers to
 * wait for their own source confirmation, checked on the transaction's
 * settlement through the installed SDK in Node. It owns
 * `src/trailbase.ts#trailBaseCollectionOptions`.
 *
 * ```ts
 * collection.insert(row).when('settled') // → fulfills only after the backend response and a new source event for that key arrive
 *                                        // → an older event for that key does not fulfill it
 *                                        // → rejects promptly once the response is available and the source has stopped
 *                                        // → fulfills when the response follows an event accepted before closure, cleanup or restart
 * ```
 *
 * `update` and `delete` owe the same. `mutation-events-sdk-oracle.ts` states
 * the laws and the model, and `mutation-events-sdk-oracle-suite.ts` registers
 * them.
 *
 * Real SDK/Node receives the shared mutation response/event judgment.
 */
import { observeMutationEvent } from './mutation-events-sdk-driver'
import { registerMutationEventConformance } from './mutation-events-sdk-oracle-suite'

registerMutationEventConformance(
  `trailbase.mutation-events.sdk`,
  observeMutationEvent,
  { owns: [`src/trailbase.ts#trailBaseCollectionOptions`] },
)
