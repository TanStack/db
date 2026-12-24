/**
 * # A cache write is not acceptance of its originating local delivery.
 *
 * D21 places that acceptance at core handoff. A signal aborted before handoff
 * abandons the delivery; a later abort cannot undo an accepted transaction.
 * The backend-authority clarification of 2026-12-07 does not make local cache
 * storage a new acceptance boundary. A completed cache write and actual peer
 * delivery remain facts when the originating local delivery is abandoned.
 *
 * The existing SessionModel supplies all row, metadata, seed and restore rules.
 * Its three projections retain local source history, independently authored
 * durable events, and the named metadata that a peer receives. They share input
 * values, never production classifications or observed values. D22 seed losses
 * survive abandonment. Every metadata write targets a row that exists, as the
 * sync API requires (decision 23).
 *
 * Histories cross partial/full/on-demand paths, elected roles, four signal
 * timings, row/metadata/replacement effects, seed timing and sibling dependency.
 * A held replacement's truncate can be abandoned while a later truncate is
 * queued behind it; the later truncate is independent and applies.
 * The receiving recorder is sync-metadata-guarded-cancellation-driver.ts.
 * Comparisons occur before coordinator invocation, while its real reply is
 * held, at source settlement before another input, after actual row-and-token
 * restore, and after fresh Collections read reopened storage.
 *
 * Limits: two source keys, one guarded transaction and at most one successor;
 * no lost storage reply, leadership change, cleanup interrupt or cache rotation.
 * A peer has no optimistic hold. Real hosts supply separate receiving evidence.
 */
import {
  absentMarker,
  compareApplied,
  createSessionModel,
} from '../../db/tests/sync-metadata-session-oracle'
import { sessionGrammarPaths } from './sync-metadata-session-paths'
import type {
  ReceiptState,
  SessionModel,
  SessionObservation,
  SessionPeerReplica,
} from '../../db/tests/sync-metadata-session-oracle'
import type { CancellationResult } from './sync-metadata-guarded-cancellation-driver'
import type {
  ApplyCommittedTxResponse,
  PersistedTx,
  TxCommitted,
} from '../src/persisted'

export type CancellationHistory = {
  path: `partial` | `full` | `on-demand`
  role: 0 | 1
  phase: `pre-aborted` | `before-writer` | `after-durable` | `after-accepted`
  effect: `row` | `metadata` | `replace`
  successor:
    | `none`
    | `independent`
    | `same-key-independent`
    | `dependent`
    | `read-dependent`
    | `truncate`
  seed: `none` | `before` | `during`
  bareSeed: boolean
  guarded: boolean
  value: number
  repeats: number
  /** Model-only construction obligation, independent of the authored profile. */
  requiredState?: string
}
export type CancellationCheckpoint =
  | `baseline`
  | `before coordinator invocation`
  | `cancelled before coordinator invocation`
  | `durable result held`
  | `successor queued`
  | `core accepted`
  | `cancelled with result held`
  | `source settled`
  | `row-and-token restored`

export const cancellationName = (h: CancellationHistory) =>
  `${h.path}; leader ${h.role}; ${h.guarded ? `guarded` : `ordinary`} ${h.effect}; ${h.phase}; ${h.successor}; seed ${h.seed}${h.seed === `none` ? `` : h.bareSeed ? ` bare` : ` metadata`}`
export const cancellationToken = (h: CancellationHistory) =>
  `source Q ${h.value}`
export const cancellationValue = (h: CancellationHistory, index: number) => ({
  source: h.value,
  index,
})
export const cancellationSeed = (h: CancellationHistory) => ({
  row: { id: 1, v: { seed: h.value }, seedOnly: h.value },
  metadata: h.bareSeed ? undefined : { seed: h.value },
})
export const cancellationCuts = (
  h: CancellationHistory,
): Array<CancellationCheckpoint> => [
  `baseline`,
  ...(h.phase === `before-writer`
    ? ([
        `before coordinator invocation`,
        `cancelled before coordinator invocation`,
      ] as const)
    : []),
  ...(h.phase === `pre-aborted` ? [] : ([`durable result held`] as const)),
  ...(h.successor === `none` ? [] : ([`successor queued`] as const)),
  ...(h.phase === `after-accepted` ? ([`core accepted`] as const) : []),
  ...(h.phase === `after-durable`
    ? ([`cancelled with result held`] as const)
    : []),
  `source settled`,
  ...(cancellationStops(h) ? [] : ([`row-and-token restored`] as const)),
]
export const cancellationRejects = (h: CancellationHistory) =>
  h.phase === `pre-aborted` || (h.guarded && h.phase !== `after-accepted`)
export const cancellationStops = (h: CancellationHistory) =>
  cancellationRejects(h) &&
  (h.successor === `dependent` || h.successor === `read-dependent`)

/**
 * Reach measures the authored crossing, independently of a correctness verdict.
 * Wrong production can stay ready where the model requires a crash, causing
 * the recorder to perform its final restore. That suffix does not erase the
 * fully observed deciding prefix. The semantic comparison still rejects it.
 */
export function cancellationObservedCutsReachState(
  h: CancellationHistory,
  observed: ReadonlyArray<string>,
) {
  const required = cancellationCuts(h)
  if (required.some((checkpoint, index) => observed[index] !== checkpoint))
    return false
  const suffix = observed.slice(required.length)
  return (
    suffix.length === 0 ||
    (cancellationStops(h) &&
      suffix.length === 1 &&
      suffix[0] === `row-and-token restored`)
  )
}

/** Whether a stored row carries a `DbClient` seed's own field. */
const mergesSeed = (rows: Record<string, unknown>) =>
  Object.values(rows).some(
    (row) => typeof row === `object` && row !== null && `seedOnly` in row,
  )

function seed(model: SessionModel, h: CancellationHistory) {
  const input = cancellationSeed(h)
  model.seed(
    1,
    input.row,
    input.metadata === undefined
      ? { present: false }
      : { present: true, value: input.metadata },
  )
}
function prefix(h: CancellationHistory) {
  return createSessionModel(sessionGrammarPaths[h.path])
}
function authorQ(
  model: SessionModel,
  h: CancellationHistory,
  effectiveRow?: unknown,
) {
  model.begin()
  model.write(`collection`, `cursor`, {
    present: true,
    value: cancellationToken(h),
  })
  if (h.effect === `replace`) {
    model.truncate()
    model.writeRow(
      2,
      { id: 2, v: cancellationValue(h, h.repeats - 1) },
      `insert`,
      true,
    )
  } else
    for (let index = 0; index < h.repeats; index++) {
      const value = cancellationValue(h, index)
      if (h.effect === `row`) {
        const before = model.sourceRow(1)
        model.writeRow(
          1,
          effectiveRow ?? {
            ...(!sessionGrammarPaths[h.path].fullRows && before.present
              ? (before.value as object)
              : {}),
            id: 1,
            v: value,
          },
          `update`,
        )
      } else
        model.write(`rowMetadata`, 1, {
          present: true,
          value,
        })
    }
}
function authorSuccessor(model: SessionModel, h: CancellationHistory) {
  model.begin()
  if (h.successor === `truncate`) {
    // A truncate reads nothing the abandoned delivery wrote, so it is an
    // independent successor (D6, D21): it applies after that delivery is
    // abandoned, as any accepted truncate does.
    model.truncate()
    model.commit()
    return
  }
  const sameKey =
    h.successor === `dependent` || h.successor === `same-key-independent`
  const key = sameKey ? 1 : 2
  const before = model.sourceRow(key)
  model.writeRow(
    key,
    {
      ...(h.successor === `dependent` &&
      !sessionGrammarPaths[h.path].fullRows &&
      before.present
        ? (before.value as object)
        : {}),
      id: key,
      v: { successor: h.value },
    },
    sameKey ? `update` : `insert`,
    !sameKey,
  )
  model.commit()
}

/**
 * The local fold retains Q while deferred so that D22 judges intervening seeds
 * against it. Abandonment uses the existing loss-preserving transition. Only a
 * genuinely independent successor commutes after that transition. Read-derived
 * dependency is authored by the history, not inferred from production's flags.
 */
export function cancellationModel(
  h: CancellationHistory,
  checkpoint: CancellationCheckpoint,
) {
  const local = prefix(h)
  const durable = prefix(h)
  const baseline = local.observe()
  const atBaseline = checkpoint === `baseline`
  const beforeWriter =
    checkpoint === `before coordinator invocation` ||
    checkpoint === `cancelled before coordinator invocation`
  const settled =
    checkpoint === `source settled` || checkpoint === `row-and-token restored`
  const restored = checkpoint === `row-and-token restored`
  const successorIssued =
    h.successor !== `none` &&
    (settled ||
      checkpoint === `successor queued` ||
      checkpoint === `cancelled with result held`)
  const stored = !atBaseline && !beforeWriter && h.phase !== `pre-aborted`
  if (!atBaseline && h.seed === `before`) {
    seed(local, h)
    seed(durable, h)
  }
  if (!atBaseline && h.phase !== `pre-aborted`) {
    if (h.phase === `after-accepted` && checkpoint === `core accepted`)
      local.hold()
    else if (h.guarded) local.holdBeforeHandoff()
    authorQ(local, h)
    const row = local.sourceRow(1)
    local.commit()
    if (stored) {
      // D17: store the issue-time effective source row, including seed fields.
      // Durable metadata still follows SessionModel's D9/D18 write rules.
      authorQ(durable, h, row.present ? row.value : undefined)
      durable.commit()
    }
    if (h.seed === `during` && !beforeWriter) seed(local, h)
    if (settled && cancellationRejects(h)) local.abandon()
    if (settled) local.release()
    if (successorIssued && (!settled || !cancellationStops(h)))
      authorSuccessor(local, h)
    if (settled && h.successor !== `none` && !cancellationStops(h))
      authorSuccessor(durable, h)
  }
  const source = atBaseline ? baseline : local.observe()
  if (!atBaseline) {
    const accepted = !h.guarded || h.phase === `after-accepted`
    let receipt: ReceiptState = settled
      ? cancellationRejects(h)
        ? `rejected`
        : `applied`
      : accepted &&
          (h.phase !== `after-accepted` || checkpoint === `core accepted`)
        ? (source.receipts[0] ?? `pending`)
        : `pending`
    // The persistence coordinator contract holds this wrapper receipt through
    // its durable suffix, even when ordinary source rows already published.
    // README.md, Coordinator contract: a later persistence failure rejects it.
    if (!h.guarded && !settled) receipt = `pending`
    if (
      h.phase === `after-accepted` &&
      checkpoint === `core accepted` &&
      h.effect !== `replace`
    )
      receipt = `pending`
    source.receipts = [
      receipt,
      ...(successorIssued
        ? ([
            settled
              ? cancellationStops(h)
                ? `rejected`
                : `applied`
              : `pending`,
          ] as Array<ReceiptState>)
        : []),
    ]
    if (restored) {
      local.replaceDurableProjection(durable.durableProjection())
      local.observeUnknownStorage()
      local.receiveCollectionMetadataSnapshot(durable.observe().list)
      const after = local.observe()
      Object.assign(source, after, { receipts: source.receipts })
    }
  }
  return {
    source,
    peer: durable.expectedPeerReplica(),
    durable: {
      rows: durable.storedRows(),
      metadata: durable.storedRowMetadata(),
      cursor: durable.observe().collection.cursor,
    },
    status: settled && cancellationStops(h) ? `crashed` : `ready`,
    // The accepted progress law compares a DECLARED predecessor. It does not
    // specify that an ordinary writer without a progress declaration changes
    // this flag. Keep recording that later fact without inventing such a rule.
    // A stored row that merges a held seed's fields (D17) is not the
    // provider's materialization, so its token certifies nothing (glossary,
    // source progress token; the seed-continuation law).
    compatible:
      stored &&
      h.guarded &&
      !(settled && h.successor !== `none` && !cancellationStops(h))
        ? !mergesSeed(durable.storedRows())
        : undefined,
  }
}

const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === `object` && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
        )
      : item,
  )
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
type OrdinaryProgress = {
  source: number
  durable: number
  peer: number
  qApplied: boolean
  sApplied: boolean
}

export const cancellationExpectations = (h: CancellationHistory) =>
  cancellationCuts(h).map((checkpoint) => {
    const expected = cancellationModel(h, checkpoint)
    const alternatives: Array<
      ReturnType<typeof cancellationModel> & { progress: OrdinaryProgress }
    > = []
    if (
      !h.guarded &&
      checkpoint !== `baseline` &&
      checkpoint !== `source settled` &&
      checkpoint !== `row-and-token restored`
    ) {
      // Invoking S does not await its acceptance. Whole ordinary transactions
      // may advance through source publication, storage, and peer delivery.
      // The only promise here is an ordered coherent prefix, not a deadline
      // tied to delivery of Q's particular RPC return (README source ordering).
      const successorIssued =
        h.successor !== `none` &&
        (checkpoint === `successor queued` ||
          checkpoint === `cancelled with result held`)
      const preceding = cancellationModel(
        { ...h, successor: `none` },
        checkpoint,
      )
      const applied = cancellationModel(h, `source settled`)
      // The durable read follows the synchronous public cut. S can publish
      // and store during that await, so [Q source, S durable, Q peer] is legal.
      const prefixes = successorIssued
        ? [
            [0, 0, 0],
            [1, 0, 0],
            [1, 1, 0],
            [1, 1, 1],
            [0, 1, 0],
          ]
        : [[0, 0, 0]]
      for (const [sourcePrefix, durablePrefix, peerPrefix] of prefixes)
        for (const qReceipt of [`pending`, `applied`] as const)
          for (const sReceipt of sourcePrefix === 1 && durablePrefix === 1
            ? ([`pending`, `applied`] as const)
            : ([`pending`] as const)) {
            const source: SessionObservation = {
              ...expected.source,
              base:
                sourcePrefix === 1
                  ? applied.source.base
                  : preceding.source.base,
              receipts: [qReceipt, ...(successorIssued ? [sReceipt] : [])],
            }
            alternatives.push({
              ...expected,
              progress: {
                source: sourcePrefix!,
                durable: durablePrefix!,
                peer: peerPrefix!,
                qApplied: qReceipt === `applied`,
                sApplied: successorIssued && sReceipt === `applied`,
              },
              source,
              durable:
                durablePrefix === 1 ? applied.durable : preceding.durable,
              peer: peerPrefix === 1 ? applied.peer : preceding.peer,
            })
          }
    }
    return { checkpoint, ...expected, alternatives }
  })
function replyPremiseFailure(h: CancellationHistory, r: CancellationResult) {
  const request = r.proof.submitted
  const reply = r.proof.reply
  if (
    !request ||
    !reply ||
    !same(request, reply.request) ||
    (h.guarded
      ? request.sourceProgress?.guard !== true ||
        request.sourceProgress.key !== `cursor` ||
        request.sourceProgress.previous !== undefined
      : request.sourceProgress !== undefined)
  )
    return `the held result is not bound to the actual submitted source transaction`
  if (reply.outcome !== `returned` || !reply.response.ok)
    return `the actual coordinator did not confirm a successful durable write`
  return undefined
}

/** Receiving facts establish the schedule; they never select expected values. */
function cutPremiseFailure(
  h: CancellationHistory,
  r: CancellationResult,
  cut: CancellationResult[`cuts`][number],
) {
  if (
    cut.durable &&
    (cut.durableOrder === undefined || cut.durableOrder <= cut.order)
  )
    return `the diagnostic durable observation has no later observation order`
  const aborted =
    cut.checkpoint === `source settled` ||
    cut.checkpoint === `row-and-token restored` ||
    cut.checkpoint === `cancelled before coordinator invocation` ||
    cut.checkpoint === `cancelled with result held` ||
    (h.phase === `before-writer` && cut.checkpoint === `durable result held`)
  if (cut.signalAborted !== aborted)
    return `signal ordering does not establish the declared cancellation phase`
  if (cut.checkpoint === `core accepted` && r.proof.accepted !== true)
    return `core acceptance was not established before cancellation`
  if (
    !h.guarded &&
    cut.checkpoint === `durable result held` &&
    !same(
      cut.source.base,
      cancellationModel({ ...h, successor: `none` }, cut.checkpoint).source
        .base,
    )
  )
    return `the ordinary control did not establish public Q before cancellation`
  if (
    cut.checkpoint === `successor queued` &&
    (h.successor === `read-dependent` ||
      (h.successor === `dependent` && h.path === `full`)) &&
    r.proof.readDependency !== cancellationToken(h)
  )
    return `the source read did not establish the successor's pending prerequisite`
  if (cut.checkpoint === `durable result held`) {
    const failure = replyPremiseFailure(h, r)
    if (failure) return failure
    const reply = r.proof.reply!
    const baseline = r.cuts[0]?.durable
    if (
      reply.outcome === `returned` &&
      reply.response.ok &&
      cut.durable &&
      (cut.durable.latestRowVersion !== reply.response.latestRowVersion ||
        cut.durable.latestTerm !== reply.response.term ||
        cut.durable.latestSeq !== reply.response.seq ||
        !baseline ||
        cut.durable.resetEpoch !== baseline.resetEpoch ||
        cut.durable.latestRowVersion <= baseline.latestRowVersion)
    )
      return `the held snapshot does not certify the actual durable reply position`
  }
  return undefined
}

/** Receipt success needs a certificate already received at its public cut.
 * A successful diagnostic read that completes later cannot supply that fact.
 */
function successorWasDurableBeforeCut(
  h: CancellationHistory,
  r: CancellationResult,
  cut: CancellationResult[`cuts`][number],
) {
  const successor = cut.sourceCommits.find(
    (entry) => entry.txId !== r.proof.submitted?.txId,
  )
  if (!successor) return false
  const target = r.proof.target
  if (!target) return false
  const storageId =
    target.kind === `managed` ? target.storageCollectionId : target.collectionId
  const key =
    h.successor === `dependent` || h.successor === `same-key-independent`
      ? 1
      : 2
  const row = cancellationModel(h, `source settled`).durable.rows[key]
  const positions: Array<{ term: number; seq: number; rowVersion: number }> = []
  for (const input of cut.sourceInputs.inputs) {
    if (input.kind === `local source commit reply`) {
      const reply = input.value as {
        request: { collectionId: string; tx: PersistedTx }
        response: ApplyCommittedTxResponse
      }
      if (
        reply.request.tx.txId === successor.txId &&
        reply.request.collectionId === storageId &&
        reply.request.tx.cacheGenerationClaimId ===
          (target.kind === `managed` ? target.claimId : undefined) &&
        reply.response.ok &&
        same(reply.request.tx.mutations, successor.mutations) &&
        same(
          reply.request.tx.rowMetadataMutations,
          successor.rowMetadataMutations,
        )
      )
        positions.push({
          term: reply.response.term,
          seq: reply.response.seq,
          rowVersion: reply.response.latestRowVersion,
        })
    }
    if (input.kind === `received envelope`) {
      const envelope = input.value as {
        collectionId: string
        payload: TxCommitted
      }
      const notice = envelope.payload
      if (
        envelope.collectionId === storageId &&
        notice.txId === successor.txId &&
        !notice.requiresFullReload &&
        same(notice.changedRows, [{ key, value: row }]) &&
        same(
          notice.rowMetadataMutations ?? [],
          successor.rowMetadataMutations ?? [],
        ) &&
        notice.deletedKeys.length === 0
      )
        positions.push({
          term: notice.term,
          seq: notice.seq,
          rowVersion: notice.latestRowVersion,
        })
    }
  }
  const q = r.proof.reply
  if (q?.outcome !== `returned` || !q.response.ok) return false
  const qVersion = q.response.latestRowVersion
  return (
    positions.length > 0 &&
    positions.every(
      (position) =>
        same(position, positions[0]) &&
        position.rowVersion > qVersion &&
        (!cut.durable || position.rowVersion <= cut.durable.latestRowVersion),
    )
  )
}
export function cancellationPremiseFailure(
  h: CancellationHistory,
  r: CancellationResult,
) {
  const fail = (message: string) => ({
    checkpoint: `cancellation receiving`,
    message,
    law: `cancellation receiving premise`,
  })
  if (h.requiredState !== cancellationName(h))
    return fail(`the generated construction omitted its required profile`)
  if (!same(r.proof.roles, [h.role === 0, h.role === 1]) || !r.proof.cancelled)
    return fail(`missing elected roles or actual signal cancellation`)
  if (
    !r.proof.target ||
    (r.proof.target.kind === `managed`) !== (h.path === `on-demand`)
  )
    return fail(`missing actual receiving storage target`)
  const events = r.proof.events
  if (
    events.commit === undefined ||
    events.cancel === undefined ||
    (h.seed !== `none` && events.seed === undefined) ||
    (h.phase !== `pre-aborted` && events.replyReleased === undefined) ||
    (h.phase === `after-accepted` && events.optimisticReleased === undefined) ||
    (h.successor !== `none` && events.successor === undefined)
  )
    return fail(`missing actual input-order evidence`)
  if (h.phase !== `pre-aborted`) {
    const replyFailure = replyPremiseFailure(h, r)
    if (replyFailure) return fail(replyFailure)
    if (h.phase === `before-writer`) {
      const before = r.cuts.find(
        (cut) => cut.checkpoint === `before coordinator invocation`,
      )
      const cancelled = r.cuts.find(
        (cut) => cut.checkpoint === `cancelled before coordinator invocation`,
      )
      if (
        !before ||
        !cancelled ||
        before.signalAborted ||
        !cancelled.signalAborted ||
        !same(before.durable, cancelled.durable)
      )
        return fail(
          `the actual pre-invocation snapshot and cancellation are missing`,
        )
    }
    if (
      (h.successor === `read-dependent` ||
        (h.successor === `dependent` && h.path === `full`)) &&
      r.proof.readDependency !== cancellationToken(h)
    )
      return fail(
        `the disjoint source read did not observe its pending prerequisite`,
      )
  }
  for (const cut of r.cuts) {
    const failure = cutPremiseFailure(h, r, cut)
    if (failure) return fail(failure)
    if (!cut.durable)
      return fail(`missing durable observation at ${cut.checkpoint}`)
  }
  return undefined
}
export function checkGuardedCancellation(
  h: CancellationHistory,
  r: CancellationResult,
  expectations = cancellationExpectations(h),
) {
  const fail = (checkpoint: string, message: string, law: string) => ({
    checkpoint,
    message,
    law,
  })
  const premise = cancellationPremiseFailure(h, r)
  if (h.requiredState !== cancellationName(h)) return premise
  if (premise && r.cuts.length === 0 && r.diagnostics.length)
    return fail(
      r.diagnostics[0]!.checkpoint,
      JSON.stringify(r.diagnostics),
      `cancellation receiving execution`,
    )
  if (!same(r.proof.roles, [h.role === 0, h.role === 1]))
    return fail(
      `receiving setup`,
      `the elected receiving roles were not established`,
      `cancellation receiving premise`,
    )
  const completed = expectations.find(
    (cut) => cut.checkpoint === `source settled`,
  )!
  // Publications and source cuts keep one observation order. Check each public
  // fact before a later diagnostic can hide it, including a failed durable read.
  const seeded = prefix(h)
  if (h.seed === `before`) seed(seeded, h)
  const after = (name: keyof CancellationResult[`proof`][`events`]) =>
    r.proof.events[name] ?? Infinity
  const stages = [{ rows: expectations[0]!.source.base, after: -1 }]
  if (h.seed === `before`)
    stages.push({ rows: seeded.observe().base, after: after(`seed`) })
  if (!cancellationRejects(h))
    stages.push({
      rows: cancellationModel({ ...h, successor: `none` }, `source settled`)
        .source.base,
      after: Math.max(
        after(`commit`),
        h.guarded ? after(`replyReleased`) : -1,
        h.phase === `after-accepted` && h.effect !== `replace`
          ? after(`optimisticReleased`)
          : -1,
      ),
    })
  if (h.successor !== `none` && !cancellationStops(h))
    stages.push({
      rows: completed.source.base,
      after: Math.max(
        after(`successor`),
        cancellationRejects(h) ? after(`cancel`) : -1,
      ),
    })
  const publications = [...r.publications].sort((a, b) => a.order - b.order)
  let publicationIndex = 0
  let publicationStage = 0
  let ordinaryExplanations: Array<OrdinaryProgress> = [
    { source: 0, durable: 0, peer: 0, qApplied: false, sApplied: false },
  ]
  const acceptPublicSnapshot = (
    rows: Record<string, unknown>,
    order: number,
  ) => {
    const stage = stages.findIndex(
      (candidate, index) =>
        index >= publicationStage &&
        candidate.after < order &&
        same(rows, candidate.rows),
    )
    if (stage < 0)
      return fail(
        `source publication before restore`,
        JSON.stringify({ stages, publicationStage, actual: { order, rows } }),
        `source publications follow receiving inputs and commit order`,
      )
    publicationStage = stage
    return undefined
  }
  const checkPublicationsBefore = (order: number) => {
    while (
      publicationIndex < publications.length &&
      publications[publicationIndex]!.order < order
    ) {
      const publication = publications[publicationIndex++]!
      const mismatch = acceptPublicSnapshot(publication.rows, publication.order)
      if (mismatch) return mismatch
    }
    return undefined
  }
  for (const [index, cut] of r.cuts.entries()) {
    const publicationFailure = checkPublicationsBefore(cut.order)
    if (publicationFailure) return publicationFailure
    const expectation = expectations[index]
    if (!expectation || cut.checkpoint !== expectation.checkpoint)
      return fail(
        cut.checkpoint,
        `unexpected observation cut`,
        `cancellation observation cuts`,
      )
    const cutFailure = cutPremiseFailure(h, r, cut)
    if (cutFailure)
      return fail(cut.checkpoint, cutFailure, `cancellation receiving premise`)
    const successorCertified =
      !h.guarded &&
      h.successor !== `none` &&
      successorWasDurableBeforeCut(h, r, cut)
    if (
      !h.guarded &&
      h.successor !== `none` &&
      cut.source.receipts[1] === `applied` &&
      !successorCertified
    )
      return fail(
        cut.checkpoint,
        `no source certificate preceded the applied successor receipt`,
        `ordinary receipt success has prior certified durability`,
      )
    const compare = (expected: ReturnType<typeof cancellationModel>) => {
      // Abort requests no finite source-settlement deadline while a submitted
      // result is held. Preserve the raw source observation, but judge that local
      // outcome at settlement. The already established replica facts still apply.
      const localDecidingCut =
        !h.guarded ||
        !cut.signalAborted ||
        cut.checkpoint === `source settled` ||
        cut.checkpoint === `row-and-token restored`
      if (localDecidingCut) {
        const source = compareApplied(
          index,
          `settle`,
          expected.source,
          cut.source,
        )
        if (source)
          return fail(cut.checkpoint, JSON.stringify(source), source.law)
      }
      if (cut.checkpoint === `source settled`) {
        if (cancellationRejects(h) && r.failure?.name !== `AbortError`)
          return fail(
            cut.checkpoint,
            JSON.stringify(r.failure),
            `abandonment reports AbortError`,
          )
        if (cancellationStops(h) && r.sameFailure !== true)
          return fail(
            cut.checkpoint,
            `dependent suffix lost its deciding failure identity`,
            `dependent suffix preserves the deciding failure`,
          )
      }
      if (localDecidingCut && cut.status !== expected.status)
        return fail(
          cut.checkpoint,
          JSON.stringify({ expected: expected.status, actual: cut.status }),
          `cancellation preserves independent work and rejects dependent suffixes`,
        )
      if (!same(cut.peer, expected.peer))
        return fail(
          cut.checkpoint,
          JSON.stringify({ expected: expected.peer, actual: cut.peer }),
          `peer delivery is independent of local abandonment`,
        )
      if (cut.peerCursor !== expected.durable.cursor)
        return fail(
          cut.checkpoint,
          JSON.stringify({
            expected: expected.durable.cursor,
            actual: cut.peerCursor,
          }),
          `peer delivery preserves the durable source position`,
        )
      if (!cut.durable)
        return fail(
          cut.checkpoint,
          `missing durable observation`,
          `cancellation receiving execution`,
        )
      const durable = cut.durable
      const rows = Object.fromEntries(
        [1, 2].map((key) => [
          key,
          durable.rows.find((row) => row.key === key)?.value ?? absentMarker,
        ]),
      )
      const metadata = Object.fromEntries(
        [1, 2].map((key) => [
          key,
          durable.rows.find((row) => row.key === key)?.metadata ?? absentMarker,
        ]),
      )
      const cursor =
        durable.collectionMetadata.find((entry) => entry.key === `cursor`)
          ?.value ?? absentMarker
      if (
        !same(rows, expected.durable.rows) ||
        !same(metadata, expected.durable.metadata) ||
        cursor !== expected.durable.cursor
      )
        return fail(
          cut.checkpoint,
          JSON.stringify({
            expected: expected.durable,
            actual: { rows, metadata, cursor },
          }),
          `durable replication is independent of local abandonment`,
        )
      if (
        expected.compatible !== undefined &&
        durable.sourceProgressCompatible !== expected.compatible
      )
        return fail(
          cut.checkpoint,
          JSON.stringify({
            expected: expected.compatible,
            actual: durable.sourceProgressCompatible,
          }),
          `source continuation needs compatible durable evidence`,
        )
      if (cut.checkpoint === `row-and-token restored`) {
        // readSourceProgress returns the shared token as well as installing it.
        // No source write occurs between this read and the recorded snapshot.
        const restored = r.restore
        if (
          !restored ||
          typeof restored !== `object` ||
          ((`token` in restored ? restored.token : undefined) ??
            absentMarker) !== expected.durable.cursor ||
          !(`compatible` in restored) ||
          typeof restored.compatible !== `boolean` ||
          restored.compatible !== durable.sourceProgressCompatible ||
          (expected.compatible !== undefined &&
            restored.compatible !== expected.compatible)
        )
          return fail(
            cut.checkpoint,
            JSON.stringify({
              expected: {
                token: expected.durable.cursor,
                compatible: expected.compatible,
                snapshotCompatible: durable.sourceProgressCompatible,
              },
              actual: restored,
            }),
            `a source-progress read returns the current shared position and evidence`,
          )
      }
      return undefined
    }
    const differences = expectation.alternatives.length
      ? expectation.alternatives.map((candidate) =>
          successorCertified &&
          (candidate.progress.source !== 1 || candidate.progress.durable !== 1)
            ? fail(
                cut.checkpoint,
                `a received S certificate already established its source and durable prefix`,
                `ordinary source certificates preserve their committed prefix`,
              )
            : compare(candidate),
        )
      : [compare(expectation)]
    if (differences.every((difference) => difference !== undefined))
      return expectation.alternatives.length
        ? fail(
            cut.checkpoint,
            JSON.stringify(differences),
            `ordinary observations refine one coherent committed prefix`,
          )
        : differences[0]
    if (expectation.alternatives.length) {
      const advancing = expectation.alternatives.filter(
        (candidate, candidateIndex) =>
          differences[candidateIndex] === undefined &&
          ordinaryExplanations.some(
            (prior) =>
              prior.source <= candidate.progress.source &&
              prior.durable <= candidate.progress.durable &&
              prior.peer <= candidate.progress.peer &&
              prior.durable <= candidate.progress.source &&
              (!prior.qApplied || candidate.progress.qApplied) &&
              (!prior.sApplied || candidate.progress.sApplied),
          ),
      )
      if (!advancing.length)
        return fail(
          cut.checkpoint,
          JSON.stringify({
            prior: ordinaryExplanations,
            current: expectation.alternatives
              .filter(
                (_candidate, candidateIndex) =>
                  differences[candidateIndex] === undefined,
              )
              .map((candidate) => candidate.progress),
          }),
          `ordinary observations keep one monotonic committed prefix`,
        )
      ordinaryExplanations = advancing.map((candidate) => candidate.progress)
    }
    if (cut.checkpoint !== `row-and-token restored`) {
      const mismatch = acceptPublicSnapshot(cut.source.base, cut.order)
      if (mismatch) return mismatch
    }
  }
  const publicationFailure = checkPublicationsBefore(Infinity)
  if (publicationFailure) return publicationFailure
  if (premise) return premise
  if (r.diagnostics.length)
    return fail(
      r.diagnostics[0]!.checkpoint,
      JSON.stringify(r.diagnostics),
      `cancellation receiving execution`,
    )
  if (!r.completed || r.cuts.length !== cancellationCuts(h).length || !r.fresh)
    return fail(
      `cancellation completion`,
      `missing source or fresh-restore observation`,
      `cancellation observation cuts`,
    )
  const expectedFresh: SessionPeerReplica = {
    rows: completed.durable.rows,
    rowMetadata: completed.durable.metadata,
  }
  if (
    r.fresh.replicas.length !== 2 ||
    r.fresh.replicas.some((replica) => !same(replica, expectedFresh))
  )
    return fail(
      `fresh restore`,
      JSON.stringify({ expected: expectedFresh, actual: r.fresh }),
      `fresh sync runs restore durable objects rather than cancelled local intent`,
    )
  if (
    r.fresh.sourceCursors.length !== 2 ||
    r.fresh.sourceCursors.some((cursor) => cursor !== completed.durable.cursor)
  )
    return fail(
      `fresh restore`,
      JSON.stringify({
        expected: completed.durable.cursor,
        actual: r.fresh.sourceCursors,
      }),
      `fresh sync runs restore the durable source position`,
    )
  if (r.cleanupErrors.length || r.fresh.cleanupErrors.length)
    return fail(
      `cleanup`,
      JSON.stringify({
        original: r.cleanupErrors,
        fresh: r.fresh.cleanupErrors,
      }),
      `cancellation receiving cleanup`,
    )
  return undefined
}
