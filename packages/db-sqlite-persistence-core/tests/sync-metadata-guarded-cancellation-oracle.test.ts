// @vitest-environment node
/** Native receiving path for the existing session model's D21 composition. */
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
