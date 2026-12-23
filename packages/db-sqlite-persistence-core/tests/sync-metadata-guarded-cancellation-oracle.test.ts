// @vitest-environment node
/**
 * This oracle owns, on Node SQLite through the persisted wrapper, the promise
 * that cancelling a source delivery before core handoff erases no completed
 * durable write or actual peer delivery (D21), checked on this tab's source
 * reads (`metadata.row.get`), its rows and the stored metadata after every
 * step. It owns
 * `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
 * `src/persisted.ts#PersistedCollectionRuntime.recordDurableSourceCommit` and
 * `src/persisted.ts#PersistedCollectionRuntime.noteRunWrites`. The law, its
 * authority and its limits are in
 * `sync-metadata-guarded-cancellation-campaign-oracle.ts`.
 *
 * ```ts
 * cancel a source delivery before core handoff // → completed durable writes and actual peer deliveries stay
 * a later restore                              // → is its own receiving input, not success of the abandoned receipt
 * successors of the cancelled delivery         // → independent ones survive; dependent ones keep their deciding rejection
 * ```
 *
 * Native receiving path for the existing session model's D21 composition.
 */
import { registerGuardedCancellation } from './sync-metadata-guarded-cancellation-campaign-oracle'
import { receiveNativeGuardedCancellation } from './sync-metadata-guarded-cancellation-native-driver'

registerGuardedCancellation({
  property: `sync-metadata-session.sqlite-guarded-cancellation`,
  owns: [
    `src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
    `src/persisted.ts#PersistedCollectionRuntime.recordDurableSourceCommit`,
    `src/persisted.ts#PersistedCollectionRuntime.noteRunWrites`,
  ],
  receive: receiveNativeGuardedCancellation,
})
