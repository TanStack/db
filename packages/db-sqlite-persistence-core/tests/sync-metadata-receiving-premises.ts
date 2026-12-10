import type { MetadataReceivingPremise } from './sync-metadata-session-receiving-driver'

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

/**
 * Transaction IDs are opaque names within one receiving history. Repeatability
 * compares their equality relationships, ordering and batch boundaries, not
 * the random spelling of those names in separate runs. One injective renaming
 * covers the entire premise list, including references across its entries.
 * Raw identities remain in METADATA_RECEIVING_EVIDENCE for diagnosis.
 *
 * This records receiving facts. It predicts no metadata value and changes no
 * model, production input, receiving checkpoint or semantic comparison.
 */
export function projectMetadataReceivingPremises(
  premises: ReadonlyArray<MetadataReceivingPremise>,
): Array<MetadataReceivingPremise> {
  const identities = new Map<string, string>()
  const identity = (value: string) => {
    let name = identities.get(value)
    if (name === undefined) {
      name = `transaction ${identities.size}`
      identities.set(value, name)
    }
    return name
  }
  const batches = (value: ReadonlyArray<Array<string> | null>) =>
    value.map((batch) => (batch === null ? null : batch.map(identity)))
  return premises.map((premise) =>
    premise.kind !== `complete metadata journal`
      ? { ...structuredClone(premise), txId: identity(premise.txId) }
      : {
          ...premise,
          authoredId: identity(premise.authoredId),
          exposingId: identity(premise.exposingId),
          durable: batches(premise.durable),
          received: batches(premise.received),
        },
  )
}
