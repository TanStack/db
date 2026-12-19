export type MetadataStorageSnapshot = {
  latestRowVersion: number
  resetEpoch: number
  rows: ReadonlyArray<{
    key: string | number
    value?: unknown
    metadata?: unknown
  }>
}

/**
 * Record actual reads within one hydration scope. An atomic read carries its
 * own rows and certificate. Legacy subset rows acquire a certificate only
 * when equal before/after row versions AND reset epochs surround those reads.
 * A position-only read never manufactures rows; a changed certificate drops
 * that attempt. The recorder computes no expected metadata.
 */
export function createMetadataSnapshotRecorder(
  output: Array<MetadataStorageSnapshot>,
  coherent?: (
    snapshot: MetadataStorageSnapshot,
    kind: `atomic` | `legacy`,
  ) => void,
) {
  let before: MetadataStorageSnapshot | undefined
  let rows: Array<MetadataStorageSnapshot[`rows`][number]> = []
  let read = false
  return {
    atomic: (snapshot: MetadataStorageSnapshot) => {
      output.push(structuredClone(snapshot))
      coherent?.(structuredClone(snapshot), `atomic`)
    },
    position: (snapshot: MetadataStorageSnapshot) => {
      output.push(structuredClone(snapshot))
      if (
        before &&
        read &&
        before.latestRowVersion === snapshot.latestRowVersion &&
        before.resetEpoch === snapshot.resetEpoch
      ) {
        const coherentSnapshot = {
          latestRowVersion: snapshot.latestRowVersion,
          resetEpoch: snapshot.resetEpoch,
          rows: [
            ...new Map(
              [...before.rows, ...rows].map((row) => [
                row.key,
                structuredClone(row),
              ]),
            ).values(),
          ],
        }
        output.push(coherentSnapshot)
        coherent?.(structuredClone(coherentSnapshot), `legacy`)
      }
      before = structuredClone(snapshot)
      rows = []
      read = false
    },
    subset: (observed: MetadataStorageSnapshot[`rows`]) => {
      if (!before) return
      rows.push(...structuredClone(observed))
      read = true
    },
  }
}

/** One injective relation for opaque provenance identities, never input data. */
export function projectMetadataProvenanceIdentities(
  value: unknown,
  identity: (value: string) => string,
): unknown {
  if (Array.isArray(value))
    return value.map((item) =>
      projectMetadataProvenanceIdentities(item, identity),
    )
  if (value === null || typeof value !== `object`) return value
  const opaque = new Set([
    `txId`,
    `rpcId`,
    `claimId`,
    `cacheGenerationClaimId`,
    `leaderId`,
    `clientId`,
    `senderId`,
  ])
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (
        typeof item === `string` &&
        (opaque.has(key) ||
          ((key === `collectionId` || key === `storageCollectionId`) &&
            item.startsWith(`tanstack-db-cache:`)))
      )
        return [key, identity(item)]
      if (
        (key === `journalTxIds` || key === `missedIds`) &&
        Array.isArray(item)
      )
        return [key, item.map(identity)]
      return [key, projectMetadataProvenanceIdentities(item, identity)]
    }),
  )
}
