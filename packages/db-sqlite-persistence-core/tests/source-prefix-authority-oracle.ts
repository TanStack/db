/**
 * A source deletion proves omission only while the physical key set remains
 * trustworthy. The authored source log deletes, reinserts, and optionally
 * deletes one key again. Untracked physical loss is an invariant witness:
 * SQLite's real key trigger, rather than a fabricated response, must supply
 * incompatible evidence. Exact-token identity with no missing keys makes no
 * omission claim and remains a separate neighboring promise.
 * Empty source advances may separate deletion witnesses from one another and
 * from the callback endpoint. Distance changes no membership law: every
 * requested missing key still needs a deletion in the certified prefix. An
 * additional key never deleted by that prefix cannot borrow another key's
 * authority. Query-return rows, bytes, and batches are diagnostic work data.
 *
 * Authority: SyncPersistenceCapabilityV1.resumeSnapshot.hasAppliedSourcePrefix,
 * the glossary's source progress token, and the November 25 source-publication
 * decision in issue-2209-investigation.md. This module owns only the independent
 * judgment. Native SQLite and real host/SDK receiving drivers supply observations;
 * no oracle runtime, production helper, or provider classifier lives here.
 */
export const prefixLosses = [
  `raw-after-reinsert`,
  `present-after-reinsert`,
  `tracked-delete`,
] as const
export type PrefixAuthorityHistory = {
  loss: (typeof prefixLosses)[number]
  key: string
  value: number
  olderEdges: number
  /** Empty source edges inside the prefix that this proof must establish. */
  proofGap?: number
  additionalMissing?: `tracked` | `unproven`
}
export type PrefixAuthorityResult = {
  cleanupErrors?: ReadonlyArray<string>
  proof: boolean
  exactIdentity: boolean
  keyEvidence: string
  sourceCompatible: boolean
  present: boolean
  fetchedPayloads?: number
  fetchedBytes?: number
  queryBatches?: ReadonlyArray<{ rows: number; bytes: number }>
  chain?: {
    committedGapRows: number
    relevantRows: number
    missingKeys: ReadonlyArray<string>
    extraDeletionRows: number
  }
  reached: string
}
export function prefixAuthorityModel(history: PrefixAuthorityHistory) {
  return {
    proof:
      history.loss === `tracked-delete` &&
      history.additionalMissing !== `unproven`,
    present: history.loss === `present-after-reinsert`,
    // A physical fault changes storage, not the independently authored source.
    providerPresent: history.loss !== `tracked-delete`,
    keyEvidence:
      history.loss === `raw-after-reinsert` ? `incompatible` : `consistent`,
  }
}

export const prefixAdditionalKey = (history: PrefixAuthorityHistory) =>
  `extra:${history.key}`
export const prefixRequestedKeys = (history: PrefixAuthorityHistory) => [
  history.key,
  ...(history.additionalMissing ? [prefixAdditionalKey(history)] : []),
]
/** Authored edges after `from`: delete, reinsert, optional later deletions. */
export const prefixProofDistance = (history: PrefixAuthorityHistory) =>
  2 +
  (history.loss === `tracked-delete` ? 1 : 0) +
  (history.additionalMissing === `tracked` ? 1 : 0) +
  (history.proofGap ?? 0)

/**
 * Empty source advances change proof distance without changing membership.
 * A second tracked deletion remains valid across that distance. A requested
 * key with no deletion witness must refuse, however long the valid first-key
 * prefix is. 64/128 name neighboring input sizes, not public work thresholds.
 */
export const prefixDeepConstructions = [64, 128].flatMap((center) =>
  ([`tracked`, `unproven`] as const).map((additionalMissing) => ({
    name: `deep ${additionalMissing === `tracked` ? `valid proof` : `missing-key refusal`} near ${center}`,
    center,
    additionalMissing,
    loss: `tracked-delete` as PrefixAuthorityHistory[`loss`],
  })),
)
export function prefixAuthorityRequiredStates(
  history: PrefixAuthorityHistory,
): Array<string> {
  return [
    history.loss,
    ...prefixDeepConstructions
      .filter(
        (profile) =>
          history.loss === profile.loss &&
          history.additionalMissing === profile.additionalMissing &&
          Math.abs(prefixProofDistance(history) - profile.center) <= 2,
      )
      .map(({ name }) => name),
  ]
}

export function prefixAuthorityReached(
  history: PrefixAuthorityHistory,
  actual: PrefixAuthorityResult | undefined,
): Array<string> {
  if (!actual || actual.reached !== history.loss) return []
  if (
    (history.proofGap !== undefined || history.additionalMissing) &&
    (!actual.chain ||
      actual.chain.committedGapRows !== (history.proofGap ?? 0) ||
      actual.chain.relevantRows !== prefixProofDistance(history) ||
      actual.chain.extraDeletionRows !==
        (history.additionalMissing === `tracked` ? 1 : 0) ||
      JSON.stringify(actual.chain.missingKeys) !==
        JSON.stringify(prefixRequestedKeys(history)))
  )
    return []
  return prefixAuthorityRequiredStates(history)
}
export type PrefixAuthorityDifference = {
  checkpoint: string
  difference: string
  law?: string
}
export function checkPrefixAuthority(
  history: PrefixAuthorityHistory,
  actual: PrefixAuthorityResult | undefined,
  expected = prefixAuthorityModel(history),
): PrefixAuthorityDifference | undefined {
  if (!actual)
    return {
      checkpoint: `source-prefix proof return`,
      difference: `Missing native proof observation`,
    }
  if (
    actual.keyEvidence !== expected.keyEvidence ||
    actual.present !== expected.present ||
    !actual.sourceCompatible
  )
    return {
      checkpoint: `native loss premise`,
      difference: `The actual SQLite keys/evidence do not establish the authored source-loss history`,
      law: `source-prefix premise`,
    }
  if (actual.proof !== expected.proof)
    return {
      checkpoint: `source-prefix proof return`,
      difference: `The omission proof disagrees with authored source membership and physical integrity`,
      law: `source-prefix omission authority`,
    }
  if (!actual.exactIdentity)
    return {
      checkpoint: `exact source identity`,
      difference: `An unchanged source token lost identity evidence`,
      law: `source-prefix exact identity`,
    }
  if (
    prefixAuthorityRequiredStates(history).some(
      (state) => !prefixAuthorityReached(history, actual).includes(state),
    )
  )
    return {
      checkpoint: `source-prefix reach`,
      difference: `The physical/source history was not observed`,
      law: `source-prefix reach`,
    }
  return undefined
}
