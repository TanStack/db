/**
 * One complete observed history must have one permitted account. Durable
 * reads use the exact claim recorded for each role. A live peer supplies the
 * origin's durable observation, never authority for the receiver's access.
 * Public rows and metadata are captured before these diagnostic reads.
 *
 * Missing receiving evidence fails separately from a value mismatch already
 * captured. This preserves a product violation if a later inspection fails.
 */
import { pass, violation } from '../../db/tests/oracle-property'
import { absentMarker } from '../../db/tests/sync-metadata-session-oracle'
import {
  metadataLineageAccounts,
  metadataLineageState,
} from './sync-metadata-cache-lineage-oracle'
import type {
  MetadataLineageCut,
  MetadataLineageResult,
} from './sync-metadata-cache-lineage-driver'
import type {
  LineageDurableProjection,
  LineageExpectedCut,
  MetadataLineageHistory,
} from './sync-metadata-cache-lineage-oracle'

// Object key order is not a promised observation. Arrays retain their order;
// only metadata.list's explicitly unordered entries are sorted by its driver.
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === `object`)
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, canonical(entry)]),
    )
  return value
}
export const sameLineageValue = (left: unknown, right: unknown) =>
  JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))
export function lineageSnapshotProjection(
  snapshot: Extract<
    MetadataLineageCut[`reads`][number],
    { kind: `fulfilled` }
  >[`snapshot`],
): LineageDurableProjection {
  const rows: Record<string, unknown> = { 1: absentMarker, 2: absentMarker }
  const rowMetadata: Record<string, unknown> = {
    1: absentMarker,
    2: absentMarker,
  }
  for (const row of snapshot.rows) {
    rows[row.key] = row.value
    rowMetadata[row.key] =
      row.metadata === undefined ? absentMarker : row.metadata
  }
  return {
    rows,
    rowMetadata,
    collection: snapshot.collectionMetadata
      .map(({ key, value }) => [key, value] as [string, unknown])
      .sort(([a], [b]) => a.localeCompare(b)),
  }
}
// Authority is an exact durable claim, rather than the last returned claim
// object. A renewal may extend its deadline; equality with now is expired.
function exactClaim(
  rows: ReadonlyArray<Record<string, unknown>>,
  target: { claimId: string; storageCollectionId: string },
) {
  return rows.find(
    (row) =>
      row.claim_id === target.claimId &&
      row.physical_id === target.storageCollectionId,
  )
}
function liveClaim(
  rows: ReadonlyArray<Record<string, unknown>>,
  target: { claimId: string; storageCollectionId: string },
  now: number,
) {
  const row = exactClaim(rows, target)
  return typeof row?.expires_at_ms === `number` && row.expires_at_ms > now
}
function difference(actual: MetadataLineageCut, expected: LineageExpectedCut) {
  const wrong = (law: string, value: unknown, owed: unknown) =>
    violation(
      actual.name,
      JSON.stringify({ actual: value, expected: owed }),
      law,
    )
  if (actual.name !== expected.name)
    return wrong(`lineage receiving cut order`, actual.name, expected.name)
  if (expected.receipt && actual.receipt?.state !== expected.receipt)
    return wrong(
      `originating receipt preserves claim authority`,
      actual.receipt,
      expected.receipt,
    )
  if (
    expected.source &&
    !expected.source.some((projection) =>
      sameLineageValue(actual.source, projection),
    )
  )
    return wrong(
      `current sync run reads its own metadata`,
      actual.source,
      expected.source,
    )
  if (
    expected.refusal === `durability-terminal` &&
    (actual.receipt?.isDurabilityError !== true || actual.status !== `crashed`)
  )
    return wrong(
      `expired source fails with local durability error`,
      { receipt: actual.receipt, status: actual.status },
      `local durability error and crashed Collection`,
    )
  if (
    expected.refusal === `abandoned-recovery` &&
    (actual.receipt?.isCancellation !== true || actual.status === `crashed`)
  )
    return wrong(
      `abandoned old work has a rejected receipt`,
      { receipt: actual.receipt, status: actual.status },
      `local cancellation and private recovery`,
    )
  const status =
    expected.refusal === `durability-terminal` ? `crashed` : `ready`
  if (actual.status !== status)
    return wrong(
      `active current run retains Collection availability`,
      actual.status,
      status,
    )
  if (!actual.claimsAtCut)
    return wrong(
      `lineage receiving completes`,
      `missing pre-read claim catalogue`,
      `observed durable authority`,
    )
  const refused = [
    ...([`S0`, `R0`] as const).filter((role) => {
      const claim = actual.roles[role]
      return claim && !liveClaim(actual.claimsAtCut!, claim, actual.now)
    }),
    ...(expected.receiverRefused ? [`receiver`] : []),
  ]
  for (const role of refused) {
    const read = actual.reads.find((entry) => entry.role === role)
    if (!read)
      return wrong(
        `lineage receiving completes`,
        { role, missingRead: true },
        `actual diagnostic read`,
      )
    if (read.kind !== `rejected`)
      return wrong(`expired exact claim cannot borrow peer authority`, read, {
        role,
        kind: `rejected`,
      })
  }
  for (const [role, projection] of [
    [`P0`, expected.origin],
    [`W1`, expected.head],
    [`receiver`, expected.receiver],
  ] as const) {
    if (!projection) continue
    const read = actual.reads.find((entry) => entry.role === role)
    if (!read)
      return wrong(
        `lineage receiving completes`,
        { role, missingRead: true },
        `actual diagnostic read`,
      )
    if (read.kind !== `fulfilled`)
      return wrong(`required claim reads its own durable projection`, read, {
        role,
        projection,
      })
    const target =
      role === `receiver`
        ? actual.receiver
        : actual.roles[role] && {
            kind: `managed`,
            storageCollectionId: actual.roles[role].storageCollectionId,
            claimId: actual.roles[role].claimId,
          }
    if (!sameLineageValue(read.target, target))
      return wrong(
        `durable observation uses the actual role target`,
        read.target,
        target,
      )
    if (!sameLineageValue(lineageSnapshotProjection(read.snapshot), projection))
      return wrong(
        `cache generation keeps its own durable metadata`,
        { role, projection: lineageSnapshotProjection(read.snapshot) },
        projection,
      )
  }
  return undefined
}

/** Qualification is measured from actual claims, requests and core runs. */
export function metadataLineagePremiseFailure(
  history: MetadataLineageHistory,
  result: MetadataLineageResult,
): string | undefined {
  const initial = result.cuts[0]
  const held = result.cuts.find((cut) => cut.name.startsWith(`source held`))
  if (!initial || !held) return `missing initial or held source cut`
  if (
    !sameLineageValue(
      result.initialLeadership,
      history.role === 0 ? [true, false] : [false, true],
    )
  )
    return `the selected coordinator was not elected`
  const { S0, R0, P0 } = held.roles
  if (
    !S0 ||
    !R0 ||
    !P0 ||
    S0.expiresAtMs === undefined ||
    R0.expiresAtMs === undefined ||
    P0.expiresAtMs === undefined ||
    new Set([S0.claimId, R0.claimId, P0.claimId]).size !== 3 ||
    S0.storageCollectionId !== R0.storageCollectionId ||
    P0.storageCollectionId !== R0.storageCollectionId
  )
    return `setup, receiver and peer lack distinct actual claims on the origin`
  if (
    !result.operations.some(
      (operation) =>
        operation.target.kind === `managed` &&
        operation.target.claimId === R0.claimId &&
        operation.target.storageCollectionId === R0.storageCollectionId,
    )
  )
    return `no runtime operation used the receiver's actual claim`
  if (history.profile !== `same-storage-restart`) {
    const collision = result.collision
    if (
      !collision ||
      collision.source.rowVersion !== collision.head.latestRowVersion ||
      collision.source.term !== collision.head.latestTerm ||
      collision.source.seq !== collision.head.latestSeq
    )
      return `head and source positions did not actually collide`
    if (held.roles.W1?.storageCollectionId === R0.storageCollectionId)
      return `head was not a distinct storage generation`
  }
  if (history.remoteReplacement) {
    const phases =
      history.profile === `expired-receiver-demand`
        ? ([`private`, `head`] as const)
        : ([`head`] as const)
    const oldPeer = {
      kind: `managed`,
      storageCollectionId: P0.storageCollectionId,
      claimId: P0.claimId,
    }
    for (const phase of phases) {
      const route = result.replacementRoutes?.find(
        (entry) => entry.phase === phase,
      )
      const authority = phase === `private` ? held.roles.private : held.roles.W1
      const current = result.cuts.find(
        (cut) =>
          cut.name ===
          (phase === `private`
            ? `receiver recovered privately`
            : `Collection restarted`),
      )
      if (
        !route ||
        !authority ||
        !current ||
        route.target.kind !== `managed` ||
        route.target.storageCollectionId !== authority.storageCollectionId ||
        !sameLineageValue(route.target, current.receiver) ||
        route.coreRun !== current.coreRun ||
        route.callbackIndex !== current.callbackIndex ||
        !sameLineageValue(route.leaderRoles, [false, true]) ||
        !result.providerRegistrations?.some(
          (entry) =>
            entry.collectionId === authority.storageCollectionId &&
            entry.forwarded,
        ) ||
        !route.peerBindings.some((target) =>
          sameLineageValue(target, oldPeer),
        ) ||
        !route.peerBindings.some((target) =>
          sameLineageValue(target, route.target),
        )
      )
        return `replacement follower lacks actual old and new generation bindings`
      const target = route.target
      const requests = result.requests.filter(
        (request) =>
          request.collectionId === target.storageCollectionId &&
          request.coreRun === current.coreRun &&
          request.callbackIndex === current.callbackIndex,
      )
      if (!requests.length)
        return `replacement follower received no new-run source request`
      for (const request of requests) {
        const applied = result.applications.filter(
          (application) =>
            application.tx.txId === request.tx.txId &&
            application.state === `fulfilled`,
        )
        if (
          !sameLineageValue(request.leaderRoles, [false, true]) ||
          request.receiptState !== `applied` ||
          !applied.length ||
          applied.some(
            (application) =>
              application.adapter !== 0 ||
              !sameLineageValue(application.leaderRoles, [false, true]),
          )
        )
          return `replacement source write did not reach the actual follower leader adapter`
      }
    }
  }
  const expired = result.cuts.find((cut) => cut.name === `claim expired`)
  if (history.profile.startsWith(`expired-`)) {
    const role = history.profile === `expired-setup` ? `S0` : `R0`
    const authority = held.roles[role]!
    const proof = result.expiry
    const expiryCut =
      history.profile === `expired-receiver-write`
        ? result.cuts.find((cut) => cut.name === `source settled after expiry`)
        : expired
    if (
      !proof ||
      !expiryCut ||
      !expiryCut.claimsAtCut ||
      proof.role !== role ||
      proof.claimId !== authority.claimId ||
      proof.storageCollectionId !== authority.storageCollectionId ||
      !Number.isFinite(proof.expiresAtMs) ||
      !(proof.beforeNow < proof.expiresAtMs) ||
      proof.now !== proof.expiresAtMs + (history.expiryOffset ?? 1) ||
      expiryCut.now !== proof.now ||
      exactClaim(proof.before, authority)?.expires_at_ms !==
        proof.expiresAtMs ||
      !liveClaim(proof.before, authority, proof.beforeNow) ||
      liveClaim(expiryCut.claimsAtCut, authority, expiryCut.now)
    )
      return `latest exact claim expiry was not reached`
    for (const survivor of [held.roles.P0, held.roles.W1]) {
      if (
        survivor &&
        (!liveClaim(proof.before, survivor, proof.now) ||
          !liveClaim(expiryCut.claimsAtCut, survivor, expiryCut.now))
      )
        return `peer/head did not retain live exact authority across expiry`
    }
    if (role === `S0` && !liveClaim(expiryCut.claimsAtCut, R0, expiryCut.now))
      return `setup-only expiry did not preserve the receiver's exact authority`
    if (
      history.renewBeforeExpiry &&
      (proof.renewedFromExpiresAtMs === undefined ||
        !(proof.expiresAtMs > proof.renewedFromExpiresAtMs) ||
        !result.renewals.some(
          (renewal) =>
            renewal.adapter === 1 &&
            renewal.claimId === authority.claimId &&
            renewal.storageCollectionId === authority.storageCollectionId &&
            renewal.atNow < proof.renewedFromExpiresAtMs! &&
            renewal.atNow <= proof.beforeNow &&
            renewal.expiresAtMs === proof.expiresAtMs,
        ))
    )
      return `receiver deadline extension was not recorded before actual expiry`
  } else if (result.expiry)
    return `non-expiry history supplied an expiry construction`
  const recovered = result.cuts.find(
    (cut) => cut.name === `receiver recovered privately`,
  )
  if (
    history.profile === `expired-receiver-demand` &&
    (!recovered ||
      recovered.coreRun !== initial.coreRun ||
      recovered.callbackIndex <= initial.callbackIndex ||
      recovered.callbacks[initial.callbackIndex]?.cleanup !== true ||
      recovered.receiver?.kind !== `managed` ||
      recovered.receiver.storageCollectionId === R0.storageCollectionId ||
      recovered.receiver.storageCollectionId ===
        held.roles.W1?.storageCollectionId)
  )
    return `private callback replacement was not distinct from a core restart and the head`
  if (history.profile === `expired-receiver-write`) {
    const settled = result.cuts.find(
      (cut) => cut.name === `source settled after expiry`,
    )
    if (
      !settled ||
      !held.claimsAtCut ||
      !liveClaim(held.claimsAtCut, R0, held.now)
    )
      return `source request did not cross receiver expiry while its peer stayed live`
    if (settled.receipt?.isCancellation) {
      if (
        settled.coreRun !== initial.coreRun ||
        settled.callbackIndex <= initial.callbackIndex ||
        settled.receiver?.kind !== `managed` ||
        settled.receiver.storageCollectionId === R0.storageCollectionId ||
        settled.receiver.storageCollectionId ===
          held.roles.W1?.storageCollectionId ||
        settled.callbacks[initial.callbackIndex]?.cleanup !== true
      )
        return `abandoned work did not retire its callback and recover privately in the same core run`
      if (
        !result.lateAttempts.some(
          (entry) =>
            entry.checkpoint === settled.name &&
            entry.callbackIndex === initial.callbackIndex,
        )
      )
        return `the abandoned callback was never attempted after replacement`
    }
  } else {
    const restarted = result.cuts.find(
      (cut) => cut.name === `Collection restarted`,
    )
    if (
      !restarted ||
      restarted.receiver?.kind !== `managed` ||
      held.receiver?.kind !== `managed` ||
      restarted.coreRun <= initial.coreRun ||
      restarted.callbackIndex <= held.callbackIndex ||
      restarted.receiver.claimId === held.receiver.claimId
    )
      return `actual cleanup/restart did not install a fresh core run and claim`
    const expectedStorage =
      history.profile === `same-storage-restart`
        ? R0.storageCollectionId
        : held.roles.W1?.storageCollectionId
    if (restarted.receiver.storageCollectionId !== expectedStorage)
      return `restart did not use the selected storage generation`
    for (let index = 0; index < restarted.callbackIndex; index++) {
      if (
        restarted.callbacks[index]?.cleanup !== true ||
        !result.lateAttempts.some(
          (entry) =>
            entry.checkpoint === restarted.name &&
            entry.callbackIndex === index,
        )
      )
        return `an obsolete callback was not cleaned up and attempted after actual restart`
    }
  }
  if (history.requiredState !== metadataLineageState(history))
    return `generated construction changed its required lineage profile`
  return undefined
}

/** Authority facts are judged at their cut, after that cut's public values. */
function authorityDifference(
  history: MetadataLineageHistory,
  result: MetadataLineageResult,
  cut: MetadataLineageCut,
) {
  const wrong = (law: string, details: unknown) =>
    violation(cut.name, JSON.stringify(details), law)
  if (
    result.requests.length < cut.requestCount ||
    result.applications.length < cut.applicationCount ||
    cut.requestStates.length !== cut.requestCount ||
    cut.applicationStates.length !== cut.applicationCount
  )
    return wrong(
      `lineage receiving completes`,
      `missing per-cut request/application states`,
    )
  if (cut.name.startsWith(`source held`) && cut.requestCount < 1)
    return wrong(
      `lineage receiving completes`,
      `missing actual held source request`,
    )
  const requests = result.requests.slice(0, cut.requestCount)
  const applications = result.applications
    .slice(0, cut.applicationCount)
    .map((entry, index) => ({ ...entry, state: cut.applicationStates[index] }))
  for (const [index, request] of requests.entries()) {
    const target = request.admittingTarget
    const callback = cut.callbacks[request.callbackIndex]
    if (!target || !callback)
      return wrong(
        `lineage receiving completes`,
        `missing source callback/target authority`,
      )
    if (
      target.kind !== `managed` ||
      request.collectionId !== target.storageCollectionId ||
      request.tx.cacheGenerationClaimId !== target.claimId ||
      !sameLineageValue(target, callback.target) ||
      request.coreRun !== callback.coreRun
    )
      return wrong(`source work retains its admitting cache claim`, {
        request,
        callback,
      })
    if (
      cut.name.startsWith(`source held`) &&
      index === 0 &&
      !sameLineageValue(target, cut.receiver)
    )
      return wrong(`source work retains its admitting cache claim`, {
        target,
        receiver: cut.receiver,
      })
    const applied = applications.filter(
      (entry) =>
        entry.tx.txId === request.tx.txId && entry.state === `fulfilled`,
    )
    if (cut.requestStates[index] === `applied` && !applied.length)
      return wrong(`lineage receiving completes`, {
        missingActualApply: request.tx.txId,
      })
    for (const application of applied) {
      if (
        !sameLineageValue(application.target, target) ||
        application.tx.cacheGenerationClaimId !==
          request.tx.cacheGenerationClaimId
      )
        return wrong(`source application retains its admitting cache claim`, {
          request,
          application,
        })
    }
  }
  if (
    history.profile === `expired-receiver-write` &&
    [
      `source settled after expiry`,
      `new source refused after terminal failure`,
      `fresh source admitted after abandonment`,
    ].includes(cut.name)
  ) {
    const held = result.cuts.find((entry) =>
      entry.name.startsWith(`source held`),
    )
    const original = result.requests[0]
    const applied = cut.catalogue?.committed
    const before = held?.catalogue?.committed
    if (!original || !before || !applied)
      return wrong(
        `lineage receiving completes`,
        `missing original request or complete durable transaction catalogues`,
      )
    if (applied.some((entry) => entry.tx_id === original.tx.txId))
      return wrong(`rejected source never transplants into private storage`, {
        original,
        applied,
      })
    if (
      before.some(
        (entry) => !applied.some((later) => sameLineageValue(entry, later)),
      )
    )
      return wrong(`source refusal preserves prior durable transactions`, {
        before,
        applied,
      })
    for (const apply of applications.filter(
      (entry) =>
        entry.tx.txId === original.tx.txId && entry.state === `fulfilled`,
    )) {
      if (!sameLineageValue(apply.target, original.admittingTarget))
        return wrong(`rejected source never transplants into private storage`, {
          original,
          apply,
        })
    }
  }
  if (cut.name === `new source refused after terminal failure`) {
    const admission = result.terminalAdmission
    if (!admission)
      return wrong(
        `lineage receiving completes`,
        `missing new-work admission and public read observation`,
      )
    if (
      admission.before !== admission.after ||
      (!admission.publicReadError && admission.publicRow !== absentMarker)
    )
      return wrong(
        `terminal persistence failure refuses new source work`,
        admission,
      )
  }
  return undefined
}

export function checkMetadataLineage(
  history: MetadataLineageHistory,
  result: MetadataLineageResult,
) {
  const accounts = metadataLineageAccounts(history)
  let best:
    { progress: number; verdict: ReturnType<typeof violation> } | undefined
  for (const account of accounts) {
    let found: typeof best
    for (
      let index = 0;
      index < Math.min(result.cuts.length, account.length);
      index++
    ) {
      const actual = result.cuts[index]!
      const expected = account[index]!
      let verdict =
        difference(actual, expected) ??
        authorityDifference(history, result, actual)
      if (!verdict) {
        for (const attempt of result.lateAttempts.filter(
          (entry) => entry.checkpoint === actual.name,
        )) {
          if (
            !expected.source?.some((source) =>
              sameLineageValue(source, attempt.source),
            ) ||
            attempt.status !== `ready`
          ) {
            verdict = violation(
              actual.name,
              JSON.stringify({ attempt, expected }),
              `every obsolete callback preserves current metadata`,
            )
            break
          }
        }
      }
      if (verdict) {
        found = { progress: index, verdict }
        break
      }
    }
    if (!found) {
      if (
        result.diagnostics.length ||
        result.cleanupErrors.length ||
        !result.completed ||
        result.cuts.length !== account.length
      )
        return violation(
          `receiving diagnostics`,
          JSON.stringify({
            diagnostics: result.diagnostics,
            cleanupErrors: result.cleanupErrors,
            completed: result.completed,
            cuts: result.cuts.map((cut) => cut.name),
            expected: account.map((cut) => cut.name),
          }),
          `lineage receiving completes`,
        )
      const failure = metadataLineagePremiseFailure(history, result)
      return failure
        ? violation(
            metadataLineageState(history),
            failure,
            `selected lineage state is reached`,
          )
        : pass
    }
    if (!best || found.progress > best.progress) best = found
  }
  return best!.verdict
}
