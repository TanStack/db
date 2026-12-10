/**
 * A later factory resolution does not rebind an earlier Collection's adapter.
 * The coordinator contract in the persistence README requires the adapter
 * owned by the originating Collection. A warmed descriptor rejects after an
 * actual newer-schema reset; current-schema data and metadata remain intact.
 * Same-schema resolutions preserve the old descriptor's authority. Effect-free
 * commits retain their documented no-durable-work semantics.
 *
 * SessionModel supplies the current run's rows and metadata. The additional
 * independent rule is a relation: a rejected stale operation changes none of
 * the current durable snapshot, registry, committed IDs or public observations.
 * Numeric stream positions are observed and preserved, never predicted by
 * copying the coordinator's allocation algorithm.
 *
 * RFC1659 invariant 7 and the README's durability failure contract permit
 * complete truthful durability or named terminal refusal at an allocation
 * contradiction. An occupied distinct payload establishes a contradiction;
 * a certified direct write crossing an active coordinator establishes allocation
 * uncertainty. Either permits refusal under the existing durability contract.
 * Known-free coordinator-only requests still owe success. Refusal preserves
 * durable facts and stops the run; it need not roll back already public rows.
 * This safety rule does not promise allocator refresh or availability.
 * The README's public receipt contract also requires the exported local error
 * class. The recorder captures that instanceof fact before IPC serialization;
 * portable diagnostic names alone cannot prove the local receipt's identity.
 *
 * The recorder is sync-metadata-schema-factory-driver.ts. Each history retains
 * V1, resolves V2 through the same real factory, attempts a direct or originating
 * source operation, then resolves a fresh current-schema Collection and writes
 * again. Public and durable cuts precede that continuation and cleanup.
 * Limits: eager Collections, one actual schema replacement, one stale operation,
 * two row keys, and factories supplied by the receiving host. This does not
 * establish cache-claim expiry, retired-generation access or OPFS/Electron
 * receiving unless their actual factories run this same judgment.
 */
import {
  absentMarker,
  createSessionModel,
} from '../../db/tests/sync-metadata-session-oracle'
import type {
  SchemaFactoryCut,
  SchemaFactoryPublicCut,
  SchemaFactoryRefusalProbe,
  SchemaFactoryResult,
} from './sync-metadata-schema-factory-driver'
import type { PersistedTx } from '../src/persisted'

export type SchemaFactoryHistory = {
  operation: `snapshot` | `direct-write` | `source-write` | `empty-source`
  resolution: `same-schema` | `new-schema`
  currentWriter: `source` | `direct`
  value: number
  repeats: number
  /** Model-only obligation carried by each generated construction. */
  requiredState?: string
}
export const schemaFactoryName = (h: SchemaFactoryHistory) =>
  `${h.resolution}; current ${h.currentWriter}; originating ${h.operation}`
export const schemaFactoryPayload = (
  h: SchemaFactoryHistory,
  stage: 1 | 2 | 3 | 4 | 5,
): {
  key: 1 | 2
  row: { id: number; v: unknown }
  metadata: unknown
  cursor: string
  collection: unknown
} => ({
  key: stage === 1 || stage === 3 ? 1 : 2,
  row: {
    id: stage === 1 || stage === 3 ? 1 : 2,
    v: { stage, value: h.value, repeats: h.repeats },
  },
  metadata: { stage, payload: [h.value, h.repeats] },
  cursor: `schema-source:${stage}:${h.value}:${h.repeats}`,
  collection: { stage, nested: [h.repeats, h.value] },
})
/** The shared row/metadata laws compute values; schema identity only admits work. */
export function schemaFactoryExpected(
  h: SchemaFactoryHistory,
  stage: 1 | 2 | 3 | 4,
) {
  const model = createSessionModel({
    name: `schema factory current run`,
    maxDepth: 1,
    seeds: false,
  })
  const value = schemaFactoryPayload(h, stage)
  model.begin()
  model.writeRow(value.key, value.row, `insert`)
  model.write(`rowMetadata`, value.key, {
    present: true,
    value: value.metadata,
  })
  model.write(`collection`, `cursor`, { present: true, value: value.cursor })
  model.write(`collection`, `gc:a`, { present: true, value: value.collection })
  model.commit()
  return {
    source: model.observe(),
    rows: model.storedRows(),
    metadata: model.storedRowMetadata(),
  }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const fail = (checkpoint: string, message: string, law: string) => ({
  checkpoint,
  message,
  law,
})
export const schemaFactoryRejects = (h: SchemaFactoryHistory) =>
  h.resolution === `new-schema` && h.operation !== `empty-source`
type CompleteCut = SchemaFactoryCut &
  Required<Pick<SchemaFactoryCut, `snapshot` | `registry` | `committed`>>
const complete = (cut: SchemaFactoryCut | undefined): cut is CompleteCut =>
  !!cut?.snapshot && !!cut.registry && !!cut.committed
const orderedMetadata = (
  values: ReadonlyArray<{ key: string; value: unknown }>,
) =>
  values
    .map((entry) => [entry.key, entry.value] as [string, unknown])
    .sort(([a], [b]) => a.localeCompare(b))
const orderedRecords = (records: ReadonlyArray<Record<string, unknown>>) =>
  [...records].sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b)),
  )
const snapshotValue = (snapshot: CompleteCut[`snapshot`]) => ({
  ...snapshot,
  rows: [...snapshot.rows].sort((a, b) =>
    JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)),
  ),
  collectionMetadata: orderedMetadata(snapshot.collectionMetadata),
})
const publicValue = (cut: SchemaFactoryPublicCut) => ({
  publicRows: cut.publicRows,
  rowMetadata: cut.rowMetadata,
  collectionMetadata: [...cut.collectionMetadata].sort(([a], [b]) =>
    a.localeCompare(b),
  ),
})
const cutValue = (cut: CompleteCut) => ({
  ...publicValue(cut),
  snapshot: snapshotValue(cut.snapshot),
  registry: orderedRecords(cut.registry),
  committed: orderedRecords(cut.committed),
})
const durableValue = (cut: CompleteCut) => ({
  snapshot: snapshotValue(cut.snapshot),
  registry: orderedRecords(cut.registry),
  committed: orderedRecords(cut.committed),
})
const registeredSchema = (cut: CompleteCut) =>
  cut.registry.find((row) => row.collection_id === `schema-items`)
    ?.schema_version

/** Complete source position identity excludes only opaque transaction names. */
const sourcePosition = (tx: PersistedTx) => ({
  term: tx.term,
  seq: tx.seq,
  rowVersion: tx.rowVersion,
  truncate: tx.truncate,
  mutations: tx.mutations,
  rowMetadataMutations: tx.rowMetadataMutations,
  collectionMetadataMutations: tx.collectionMetadataMutations,
  sourceProgress: tx.sourceProgress,
})

/**
 * These certificates justify a permitted refusal, never a successful receipt.
 * The catalogue binds an occupied slot to a prior complete captured payload.
 * Direct-write crossing instead binds actual before/after storage certificates
 * to a coordinator that had already started. A fresh run must have read that
 * direct write's cursor. No coordinator allocation rule is reproduced here.
 */
export function schemaFactoryRefusalPermitted(
  result: SchemaFactoryResult,
  before: SchemaFactoryCut,
  checkpoint:
    `originating operation settled` | `fresh current-schema continuation`,
) {
  if (!complete(before)) return false
  const attempts = result.sourceCalls.filter(
    (call) => call.checkpoint === checkpoint,
  )
  const occupied = attempts.some(
    (call) =>
      !before.committed.some((row) => row.tx_id === call.request.txId) &&
      before.committed.some(
        (row) =>
          row.collection_id === call.collectionId &&
          row.term === call.request.term &&
          row.seq === call.request.seq &&
          result.sourceCalls.some(
            (prior) =>
              prior.checkpoint !== checkpoint &&
              prior.response?.ok === true &&
              prior.collectionId === call.collectionId &&
              prior.request.txId === row.tx_id &&
              prior.request.term === row.term &&
              prior.request.seq === row.seq &&
              prior.request.rowVersion === row.row_version &&
              !same(
                sourcePosition(prior.request),
                sourcePosition(call.request),
              ),
          ),
      ),
  )
  const directCrossing = result.directWrites.some(
    (write) =>
      write.sourceStartsBefore > 0 &&
      write.after.latestRowVersion > write.before.latestRowVersion &&
      before.committed.some(
        (row) =>
          row.tx_id === write.request.txId &&
          row.term === write.request.term &&
          row.seq === write.request.seq &&
          row.row_version === write.request.rowVersion,
      ) &&
      same(snapshotValue(write.after), snapshotValue(before.snapshot)) &&
      (checkpoint === `originating operation settled` ||
        result.sourceStarts.some(
          (start) =>
            start.runtime === 2 &&
            same(
              start.cursor,
              write.after.collectionMetadata.find(
                (entry) => entry.key === `cursor`,
              )?.value,
            ),
        )),
  )
  return occupied || directCrossing
}

/** Reach requires the complete actual lifecycle, independently of its data verdict. */
export function schemaFactoryPremiseFailure(
  h: SchemaFactoryHistory,
  result: SchemaFactoryResult,
) {
  const currentSchema = h.resolution === `new-schema` ? 2 : 1
  if (
    result.executedState !== schemaFactoryName(h) ||
    h.requiredState !== schemaFactoryName(h) ||
    !complete(result.warmed) ||
    !complete(result.before) ||
    !complete(result.after) ||
    !complete(result.freshStart) ||
    !complete(result.fresh) ||
    !result.attempted ||
    !result.attemptCompleted
  )
    return fail(
      `schema receiving facts`,
      `missing actual factory lifecycle or completed operation cuts`,
      `schema factory receiving premise`,
    )
  if (
    registeredSchema(result.warmed) !== 1 ||
    [result.before, result.after, result.freshStart, result.fresh].some(
      (cut) => registeredSchema(cut) !== currentSchema,
    ) ||
    (h.resolution === `new-schema`
      ? result.before.snapshot.resetEpoch <= result.warmed.snapshot.resetEpoch
      : result.before.snapshot.resetEpoch !==
        result.warmed.snapshot.resetEpoch) ||
    [result.after, result.freshStart, result.fresh].some(
      (cut) => cut.snapshot.resetEpoch !== result.before!.snapshot!.resetEpoch,
    )
  )
    return fail(
      `schema receiving facts`,
      `actual schema and epoch do not establish the requested lifecycle`,
      `schema factory receiving premise`,
    )
  if (h.currentWriter === `direct` && result.oldStatusBefore !== `ready`)
    return fail(
      `schema receiving facts`,
      `the originating source was not live before its late operation`,
      `schema factory receiving premise`,
    )
  return undefined
}

/**
 * Judge chronological prefixes. A future missing cut never erases an earlier
 * public value or durable mismatch. Diagnostic fields are checked only after
 * the public reads captured before that I/O have been judged.
 */
export function checkSchemaFactory(
  h: SchemaFactoryHistory,
  result: SchemaFactoryResult,
) {
  const currentSchema = h.resolution === `new-schema` ? 2 : 1
  const missing = (checkpoint: string) =>
    fail(
      checkpoint,
      JSON.stringify(result.diagnostics),
      result.diagnostics.length
        ? `schema factory receiving completes without fixture errors`
        : `schema factory receiving premise`,
    )
  const refusalMismatch = (
    before: CompleteCut,
    after: SchemaFactoryCut | undefined,
    error: SchemaFactoryResult[`error`],
    errorIsDurability: boolean | undefined,
    status: string | undefined,
    probe: SchemaFactoryRefusalProbe | undefined,
    checkpoint:
      `originating operation settled` | `fresh current-schema continuation`,
  ) => {
    const attempts = result.sourceCalls.filter(
      (call) => call.checkpoint === checkpoint,
    )
    if (
      error?.name !== `PersistedCollectionDurabilityError` ||
      errorIsDurability !== true ||
      status !== `crashed` ||
      attempts.length > 1
    )
      return fail(
        checkpoint,
        JSON.stringify({ error, errorIsDurability, status, attempts }),
        `durability refusal rejects with its named error and stops without retry`,
      )
    if (!complete(after)) return missing(checkpoint)
    if (!same(durableValue(before), durableValue(after)))
      return fail(
        checkpoint,
        JSON.stringify({ before, after }),
        `refused durable work preserves every prior durable fact`,
      )
    if (
      !probe ||
      !probe.error ||
      probe.status !== `crashed` ||
      probe.callsBefore !== probe.callsAfter ||
      result.sourceCalls.some(
        (call) =>
          call.checkpoint ===
          (checkpoint === `originating operation settled`
            ? `originating refusal suffix`
            : `fresh refusal suffix`),
      )
    )
      return fail(
        checkpoint,
        JSON.stringify(probe),
        `a crashed source run admits no suffix`,
      )
    if (
      !probe.publicBefore ||
      !probe.publicAfter ||
      !same(publicValue(probe.publicBefore), publicValue(probe.publicAfter))
    )
      return fail(
        `${checkpoint}: refused suffix`,
        JSON.stringify(probe),
        `a crashed source run admits no suffix`,
      )
    if (!complete(probe.after)) return missing(`${checkpoint}: refused suffix`)
    if (!same(durableValue(after), durableValue(probe.after)))
      return fail(
        `${checkpoint}: refused suffix`,
        JSON.stringify({ after, suffix: probe.after }),
        `a crashed source run admits no suffix`,
      )
    return undefined
  }
  const successfulReceiptMismatch = (
    after: CompleteCut,
    checkpoint: string,
    before?: CompleteCut,
  ) => {
    const certified = result.sourceCalls.some((call) => {
      const response = call.response
      if (call.checkpoint !== checkpoint || !response?.ok) return false
      return after.committed.some(
        (row) =>
          row.collection_id === call.collectionId &&
          row.tx_id === call.request.txId &&
          row.term === response.term &&
          row.seq === response.seq &&
          row.row_version === response.latestRowVersion &&
          row.term === after.snapshot.latestTerm &&
          row.seq === after.snapshot.latestSeq &&
          row.row_version === after.snapshot.latestRowVersion &&
          (!before ||
            !before.committed.some((prior) => prior.tx_id === row.tx_id)),
      )
    })
    if (
      !certified ||
      (before &&
        (after.snapshot.latestRowVersion <= before.snapshot.latestRowVersion ||
          !before.committed.every((prior) =>
            after.committed.some((next) => same(prior, next)),
          )))
    )
      return fail(
        checkpoint,
        JSON.stringify({ before, after, calls: result.sourceCalls }),
        `a successful source receipt certifies its own durable identity and position`,
      )
    return undefined
  }
  if (
    result.executedState !== schemaFactoryName(h) ||
    h.requiredState !== schemaFactoryName(h)
  )
    return fail(
      `schema receiving facts`,
      `the constructed profile changed`,
      `schema factory receiving premise`,
    )
  const publicMismatch = (
    cut: SchemaFactoryPublicCut | undefined,
    stage: 1 | 2 | 3 | 4,
    checkpoint: string,
  ) => {
    if (!cut) return undefined
    const expected = schemaFactoryExpected(h, stage).source
    return !same(cut.publicRows, expected.base) ||
      !same(cut.rowMetadata, expected.rowMetadata) ||
      !same(publicValue(cut).collectionMetadata, expected.list)
      ? fail(
          checkpoint,
          JSON.stringify({ expected, actual: cut }),
          `current-schema Collections expose correct public rows and metadata`,
        )
      : undefined
  }
  const durableMismatch = (
    cut: SchemaFactoryCut | undefined,
    stage: 1 | 2 | 3 | 4,
    checkpoint: string,
  ) => {
    if (!cut?.snapshot) return undefined
    const expected = schemaFactoryExpected(h, stage)
    const rows = Object.fromEntries(
      [1, 2].map((key) => [
        key,
        cut.snapshot!.rows.find((row) => row.key === key)?.value ??
          absentMarker,
      ]),
    )
    const metadata = Object.fromEntries(
      [1, 2].map((key) => [
        key,
        cut.snapshot!.rows.find((row) => row.key === key)?.metadata ??
          absentMarker,
      ]),
    )
    const keys = Object.entries(expected.rows)
      .filter(([, value]) => value !== absentMarker)
      .map(([key]) => Number(key))
      .sort()
    return !same([...cut.snapshot.rows.map((row) => row.key)].sort(), keys) ||
      !same(rows, expected.rows) ||
      !same(metadata, expected.metadata) ||
      !same(
        orderedMetadata(cut.snapshot.collectionMetadata),
        expected.source.list,
      )
      ? fail(
          checkpoint,
          JSON.stringify({ expected, actual: cut }),
          `factory resolution preserves authored durable rows and metadata`,
        )
      : undefined
  }
  const warmed =
    publicMismatch(result.warmed, 1, `warmed original schema`) ??
    durableMismatch(result.warmed, 1, `warmed original schema`)
  if (warmed) return warmed
  if (!complete(result.warmed)) return missing(`warmed original schema`)
  if (registeredSchema(result.warmed) !== 1)
    return fail(
      `warmed original schema`,
      `the original descriptor was not warmed at schema 1`,
      `schema factory receiving premise`,
    )
  const warmReceipt = successfulReceiptMismatch(
    result.warmed,
    `warmed original schema`,
  )
  if (warmReceipt) return warmReceipt
  const baseline =
    publicMismatch(result.before, 2, `current-schema baseline`) ??
    durableMismatch(result.before, 2, `current-schema baseline`)
  if (baseline) return baseline
  if (!complete(result.before)) return missing(`current-schema baseline`)
  const before = result.before
  if (h.currentWriter === `source`) {
    const baselineReceipt = successfulReceiptMismatch(
      before,
      `current-schema baseline`,
      h.resolution === `same-schema` ? result.warmed : undefined,
    )
    if (baselineReceipt) return baselineReceipt
  }
  if (
    registeredSchema(before) !== currentSchema ||
    (h.resolution === `new-schema`
      ? before.snapshot.resetEpoch <= result.warmed.snapshot.resetEpoch
      : before.snapshot.resetEpoch !== result.warmed.snapshot.resetEpoch)
  )
    return fail(
      `current-schema baseline`,
      `the actual factory resolution did not establish this schema/epoch`,
      `schema factory receiving premise`,
    )
  if (
    !result.attempted ||
    !result.attemptCompleted ||
    (h.currentWriter === `direct` && result.oldStatusBefore !== `ready`)
  )
    return missing(`originating operation settled`)
  const rejects = schemaFactoryRejects(h)
  const collisionRefusal =
    !rejects &&
    h.operation === `source-write` &&
    result.error !== undefined &&
    schemaFactoryRefusalPermitted(
      result,
      before,
      `originating operation settled`,
    )
  const acceptedWrite =
    !rejects &&
    !result.error &&
    (h.operation === `source-write` || h.operation === `direct-write`)
  const unchanged =
    rejects ||
    collisionRefusal ||
    h.operation === `snapshot` ||
    h.operation === `empty-source`
  if (
    result.after &&
    unchanged &&
    !same(publicValue(before), publicValue(result.after))
  )
    return fail(
      `originating operation settled`,
      JSON.stringify({ before, after: result.after, error: result.error }),
      `stale or effect-free operations preserve current-schema state`,
    )
  if (
    result.after?.snapshot &&
    unchanged &&
    !same(snapshotValue(before.snapshot), snapshotValue(result.after.snapshot))
  )
    return fail(
      `originating operation settled`,
      JSON.stringify({ before, after: result.after, error: result.error }),
      `stale or effect-free operations preserve current-schema state`,
    )
  if (
    complete(result.after) &&
    unchanged &&
    !same(cutValue(before), cutValue(result.after))
  )
    return fail(
      `originating operation settled`,
      JSON.stringify({ before, after: result.after, error: result.error }),
      `stale or effect-free operations preserve current-schema state`,
    )
  if (!collisionRefusal && rejects !== (result.error !== undefined))
    return fail(
      `originating operation settled`,
      JSON.stringify({ expectedRejection: rejects, error: result.error }),
      `schema-bound operations report their required outcome`,
    )
  if (
    !rejects &&
    h.operation === `snapshot` &&
    (!result.snapshotReply ||
      !same(
        snapshotValue(result.snapshotReply),
        snapshotValue(before.snapshot),
      ))
  )
    return fail(
      `originating snapshot returned`,
      JSON.stringify({
        expected: before.snapshot,
        actual: result.snapshotReply,
      }),
      `originating descriptors read the current complete snapshot`,
    )
  if (
    collisionRefusal ||
    (rejects &&
      h.operation === `source-write` &&
      result.oldStatusBefore === `ready`)
  ) {
    const refusal = refusalMismatch(
      before,
      result.after,
      result.error,
      result.errorIsDurability,
      result.oldStatusAfter,
      result.originatingRefusal,
      `originating operation settled`,
    )
    if (refusal) return refusal
  }
  if (!rejects && !result.error && h.operation === `source-write`) {
    const origin = publicMismatch(
      result.originalAfter,
      3,
      `originating source receipt applied`,
    )
    if (origin) return origin
    if (!result.originalAfter)
      return missing(`originating source receipt applied`)
  }
  const after = durableMismatch(
    result.after,
    acceptedWrite ? 3 : 2,
    `originating operation settled`,
  )
  if (after) return after
  if (!complete(result.after)) return missing(`originating operation settled`)
  if (
    registeredSchema(result.after) !== currentSchema ||
    result.after.snapshot.resetEpoch !== before.snapshot.resetEpoch
  )
    return fail(
      `originating operation settled`,
      `the operation changed the established schema or epoch`,
      `schema-bound operations preserve the current schema and epoch`,
    )
  if (
    acceptedWrite &&
    (result.after.snapshot.latestRowVersion <=
      before.snapshot.latestRowVersion ||
      !before.committed.every((prior) =>
        result.after!.committed!.some((next) => same(prior, next)),
      ) ||
      !result.after.committed.some(
        (next) => !before.committed.some((prior) => prior.tx_id === next.tx_id),
      ))
  )
    return fail(
      `originating operation settled`,
      JSON.stringify({ before, after: result.after }),
      `accepted durable work preserves prior committed facts and advances its position`,
    )
  if (acceptedWrite && h.operation === `source-write`) {
    const receipt = successfulReceiptMismatch(
      result.after,
      `originating operation settled`,
      before,
    )
    if (receipt) return receipt
  }
  const startupStage = acceptedWrite ? 3 : 2
  const startup =
    publicMismatch(
      result.freshStart,
      startupStage,
      `fresh current-schema startup`,
    ) ??
    durableMismatch(
      result.freshStart,
      startupStage,
      `fresh current-schema startup`,
    )
  if (startup) return startup
  if (!complete(result.freshStart))
    return missing(`fresh current-schema startup`)
  if (
    !same(
      snapshotValue(result.after.snapshot),
      snapshotValue(result.freshStart.snapshot),
    ) ||
    !result.after.committed.every((prior) =>
      result.freshStart!.committed!.some((next) => same(prior, next)),
    )
  )
    return fail(
      `fresh current-schema startup`,
      JSON.stringify({ after: result.after, startup: result.freshStart }),
      `fresh current-schema resolution preserves the complete durable baseline`,
    )
  if (
    registeredSchema(result.freshStart) !== currentSchema ||
    result.freshStart.snapshot.resetEpoch !== before.snapshot.resetEpoch
  )
    return fail(
      `fresh current-schema startup`,
      `fresh resolution silently changed the current schema/epoch`,
      `fresh current-schema resolution retains its schema and epoch`,
    )
  if (result.freshError) {
    if (
      !schemaFactoryRefusalPermitted(
        result,
        result.freshStart,
        `fresh current-schema continuation`,
      )
    )
      return fail(
        `fresh current-schema continuation`,
        JSON.stringify(result.freshError),
        `known-free coordinator-only source work succeeds`,
      )
    const refusal = refusalMismatch(
      result.freshStart,
      result.fresh,
      result.freshError,
      result.freshErrorIsDurability,
      result.freshStatusAfter,
      result.freshRefusal,
      `fresh current-schema continuation`,
    )
    if (refusal) return refusal
  }
  const fresh = result.freshError
    ? undefined
    : (publicMismatch(result.fresh, 4, `fresh current-schema continuation`) ??
      durableMismatch(result.fresh, 4, `fresh current-schema continuation`))
  if (fresh) return fresh
  if (!complete(result.fresh))
    return missing(`fresh current-schema continuation`)
  if (!result.freshError) {
    const receipt = successfulReceiptMismatch(
      result.fresh,
      `fresh current-schema continuation`,
      result.freshStart,
    )
    if (receipt) return receipt
  }
  if (
    registeredSchema(result.fresh) !== currentSchema ||
    result.fresh.snapshot.resetEpoch !== before.snapshot.resetEpoch
  )
    return fail(
      `fresh current-schema continuation`,
      `fresh continuation changed the current schema/epoch`,
      `fresh current-schema resolution retains its schema and epoch`,
    )
  if (result.diagnostics.length || !result.completed)
    return missing(result.diagnostics[0]?.checkpoint ?? `completion`)
  if (result.cleanupErrors.length)
    return fail(
      `cleanup`,
      JSON.stringify(result.cleanupErrors),
      `schema factory resources are released`,
    )
  return undefined
}
