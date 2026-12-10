import { InvalidSyncPersistenceCapabilityError } from './errors'
import type { SyncPersistenceCapabilityV1 } from './types'

/**
 * @internal
 * Unstable cross-package protocol for persistence-aware collection adapters.
 * Application code should not construct or depend on this value directly.
 */
export const SYNC_PERSISTENCE_PROTOCOL =
  `@tanstack/db/sync-persistence` as const
/** @internal See {@link SYNC_PERSISTENCE_PROTOCOL}. */
export const SYNC_PERSISTENCE_VERSION = 1 as const
/** @internal The writer rejected a source transaction before applying any changes. */
export const SYNC_SOURCE_POSITION_CHANGED = `SYNC_SOURCE_POSITION_CHANGED`

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === `object` && value !== null
}

function requireFunction(
  value: Record<string, unknown>,
  key: string,
  path = key,
): void {
  if (typeof value[key] !== `function`) {
    throw new InvalidSyncPersistenceCapabilityError(
      `${path} must be a function`,
    )
  }
}

/**
 * Validates the cross-package structural persistence protocol before a sync
 * adapter uses it. Null explicitly means that the collection has no
 * persistence capability; undefined means a wrapper dropped the required
 * field. Any advertised capability must be complete.
 *
 * @internal This is adapter infrastructure, not an application API.
 */
export function validateSyncPersistenceCapability<
  TKey extends string | number = string | number,
>(value: unknown): SyncPersistenceCapabilityV1<TKey> | null {
  if (value === null) return null
  if (!isRecord(value)) {
    throw new InvalidSyncPersistenceCapabilityError(
      `expected null or a complete capability object`,
    )
  }
  if (value.protocol !== SYNC_PERSISTENCE_PROTOCOL) {
    throw new InvalidSyncPersistenceCapabilityError(
      `protocol must be "${SYNC_PERSISTENCE_PROTOCOL}"`,
    )
  }
  if (value.version !== SYNC_PERSISTENCE_VERSION) {
    throw new InvalidSyncPersistenceCapabilityError(
      `version must be ${SYNC_PERSISTENCE_VERSION}`,
    )
  }
  for (const key of [
    `managedCacheGeneration`,
    `startupCacheGenerationRotated`,
  ]) {
    if (value[key] !== undefined && typeof value[key] !== `boolean`) {
      throw new InvalidSyncPersistenceCapabilityError(
        `${key} must be a boolean`,
      )
    }
  }
  for (const key of [
    `hydrateBaseline`,
    `reserveCommitTurn`,
    `scanPersistedRows`,
  ]) {
    requireFunction(value, key)
  }
  if (value.startScopedRecovery !== undefined) {
    requireFunction(value, `startScopedRecovery`)
  }

  const resumeSnapshot = value.resumeSnapshot
  if (!isRecord(resumeSnapshot)) {
    throw new InvalidSyncPersistenceCapabilityError(
      `resumeSnapshot must be an object`,
    )
  }
  for (const key of [`certify`, `getKeySetEvidence`, `expectCurrentCommit`]) {
    requireFunction(resumeSnapshot, key, `resumeSnapshot.${key}`)
  }
  if (resumeSnapshot.expectSourceProgress !== undefined) {
    for (const key of [`expectSourceProgress`, `getSourceProgressCompatible`]) {
      requireFunction(resumeSnapshot, key, `resumeSnapshot.${key}`)
    }
  }
  if (resumeSnapshot.hasAppliedSourcePrefix !== undefined) {
    requireFunction(
      resumeSnapshot,
      `hasAppliedSourcePrefix`,
      `resumeSnapshot.hasAppliedSourcePrefix`,
    )
  }
  if (resumeSnapshot.readSourceProgress !== undefined)
    requireFunction(
      resumeSnapshot,
      `readSourceProgress`,
      `resumeSnapshot.readSourceProgress`,
    )

  return value as SyncPersistenceCapabilityV1<TKey>
}
