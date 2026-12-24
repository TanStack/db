/**
 * Compare each captured public cut before later storage/cleanup diagnostics.
 * Actual claim and callback identities qualify same-storage restart; neither
 * a callback replacement in the old run nor a setup claim can stand in for it.
 */
import { pass, violation } from '../../db/tests/oracle-property'
import {
  cleanupLineageModel,
  cleanupLineageName,
} from './sync-metadata-cleanup-lineage-oracle'
import {
  lineageSnapshotProjection,
  sameLineageValue,
} from './sync-metadata-cache-lineage-check-oracle'
import type { MetadataCleanupLineageHistory } from './sync-metadata-cleanup-lineage-oracle'
import type { MetadataCleanupLineageResult } from './sync-metadata-cleanup-lineage-driver'

export function cleanupLineagePremiseFailure(
  h: MetadataCleanupLineageHistory,
  result: MetadataCleanupLineageResult,
): string | undefined {
  const initial = result.cuts[0]
  const held = result.cuts.find((cut) => cut.name === `recovery held`)
  const cleaned = result.cuts.find((cut) => cut.name === `cleanup settled`)
  const restarted = result.cuts.find((cut) => cut.name === `new run restored`)
  if (!initial || !held || !cleaned || !restarted)
    return `missing actual lifecycle cuts`
  const prefix = [`response`, `read`, `application`].slice(
    0,
    [`response`, `read`, `application`].indexOf(h.phase) + 1,
  )
  let previous = -1
  for (const phase of prefix) {
    const next = result.events.findIndex(
      (event, index) => index > previous && event === phase,
    )
    if (next < 0)
      return `actual recovery did not reach the selected held boundary`
    previous = next
  }
  if (
    !sameLineageValue(
      result.leadership,
      h.role === 0 ? [true, false] : [false, true],
    )
  )
    return `actual elected role did not match the history`
  if (
    !result.original ||
    result.original.request.txId !== result.original.notice.txId ||
    result.original.request.rowVersion !==
      result.original.notice.latestRowVersion ||
    !result.originalDelivered
  )
    return `the exact original committed notice was not held and later delivered`
  if (
    initial.target?.kind !== `managed` ||
    restarted.target?.kind !== `managed`
  )
    return `actual receiver targets were not recorded`
  if (
    initial.target.storageCollectionId !==
      restarted.target.storageCollectionId ||
    initial.target.claimId === restarted.target.claimId
  )
    return `restart did not replace its claim on the same storage generation`
  for (const cut of [initial, restarted]) {
    const target = cut.target
    if (
      target?.kind !== `managed` ||
      !cut.claims.some(
        (entry) =>
          entry.adapter === 0 &&
          entry.coreRun === cut.coreRun &&
          entry.claim.claimId === target.claimId &&
          entry.claim.storageCollectionId === target.storageCollectionId,
      )
    )
      return `a setup/peer/old-run claim was substituted for the actual receiver claim`
  }
  // Restart may allocate another monotonic identity after cleanup invalidates
  // the old run. The contract does not fix where that increment happens.
  if (
    cleaned.status !== `cleaned-up` ||
    cleaned.coreRun <= initial.coreRun ||
    restarted.coreRun < cleaned.coreRun ||
    restarted.callbackIndex <= initial.callbackIndex
  )
    return `actual cleanup and core restart were not distinct from callback replacement`
  if (
    cleaned.callbacks[initial.callbackIndex]?.cleaned !== true ||
    restarted.callbacks[restarted.callbackIndex]?.coreRun !== restarted.coreRun
  )
    return `old/new callback lifetime was not recorded`
  if (result.oldClaimRead?.kind !== `rejected` || !result.oldCallback)
    return `old claim refusal or obsolete callback attempt was not measured`
  if (h.requiredState !== cleanupLineageName(h))
    return `generated construction changed its required cleanup profile`
  return undefined
}
export function checkMetadataCleanupLineage(
  h: MetadataCleanupLineageHistory,
  result: MetadataCleanupLineageResult,
) {
  const expected = cleanupLineageModel(h)
  for (
    let index = 0;
    index < Math.min(expected.length, result.cuts.length);
    index++
  ) {
    const actual = result.cuts[index]!
    const owed = expected[index]!
    if (actual.name !== owed.name)
      return violation(
        actual.name,
        JSON.stringify({ actual: actual.name, expected: owed.name }),
        `cleanup lineage receiving cut order`,
      )
    if (!sameLineageValue(actual.source, owed.source))
      return violation(
        actual.name,
        JSON.stringify({ actual: actual.source, expected: owed.source }),
        `cleanup and restart preserve the current run metadata`,
      )
    if (!owed.statuses.some((status) => status === actual.status))
      return violation(
        actual.name,
        JSON.stringify({ actual: actual.status, expected: owed.statuses }),
        `active current run retains Collection availability`,
      )
    if (owed.durable) {
      if (!actual.snapshot)
        return violation(
          actual.name,
          `missing actual receiver snapshot`,
          `cleanup lineage receiving completes`,
        )
      const projection = lineageSnapshotProjection(actual.snapshot)
      if (!sameLineageValue(projection, owed.durable))
        return violation(
          actual.name,
          JSON.stringify({ actual: projection, expected: owed.durable }),
          `old callbacks preserve fresh durable metadata`,
        )
    }
  }
  if (
    !result.completed ||
    result.cuts.length !== expected.length ||
    result.diagnostics.length ||
    result.cleanupErrors.length
  )
    return violation(
      `receiving diagnostics`,
      JSON.stringify({
        completed: result.completed,
        diagnostics: result.diagnostics,
        cleanupErrors: result.cleanupErrors,
        cuts: result.cuts.map((cut) => cut.name),
        expected: expected.map((cut) => cut.name),
      }),
      `cleanup lineage receiving completes`,
    )
  const failure = cleanupLineagePremiseFailure(h, result)
  return failure
    ? violation(
        cleanupLineageName(h),
        failure,
        `selected cleanup lineage state is reached`,
      )
    : pass
}
