/**
 * Claim and cleanup composition reuse the independent SessionModel values.
 *
 * Cache retirement, claim expiry and Collection cleanup are different events.
 * A valid old claim keeps its generation. An expired receiver cannot borrow a
 * live peer's claim. Recovery before a new source write may replace the
 * provider callback inside the same core sync run. Collection cleanup ends
 * that run. Its replacement restores only the selected generation's durable
 * projection. Late callbacks have no authority over either replacement.
 *
 * Authority: issue-2056-cache-eviction-design.md, the glossary's claim and sync
 * run definitions, and SessionModel's D9/D18/23 metadata rules. A write already
 * public when storage rejects may stop with the documented terminal durability
 * error. This law demands no public rollback after that rejection.
 *
 * SessionModel remains the value reference. The additional authority judgment
 * relates authored claim roles and distinct storage/core-run identities; it
 * does not copy the wrapper's recovery queues or infer authority from a token.
 * The history asks the head writer to use the held source request's position.
 * This is a legal adaptive INPUT that creates a cross-generation collision.
 * Expected row/metadata values come only from the history below.
 *
 * Expiry histories choose the latest durable exact-claim deadline, with and
 * without an actual renewal extension. Equality with that deadline is expired.
 * A separately renewed peer/head stays live. These facts qualify the history;
 * they supply no expected row or metadata values. Active completed cuts retain
 * ready status; a permitted terminal refusal instead requires crashed status.
 * Changed-storage replacement callbacks may forward their fresh writes through
 * the peer coordinator. This route retains the initiating callback's claim;
 * it changes no SessionModel row or metadata prediction.
 */
import fc from 'fast-check'
import {
  SessionModel,
  absentMarker,
  cachedMetadata,
  cachedRow,
} from '../../db/tests/sync-metadata-session-oracle'
import type { SessionObservation } from '../../db/tests/sync-metadata-session-oracle'

export const metadataLineageProfiles = [
  `valid-retired`,
  `expired-setup`,
  `expired-receiver-demand`,
  `expired-receiver-write`,
  `same-storage-restart`,
] as const
export type MetadataLineageProfile = (typeof metadataLineageProfiles)[number]
export type MetadataLineageHistory = {
  family: `metadata-cache-lineage`
  profile: MetadataLineageProfile
  role: 0 | 1
  fullRows: boolean
  metadata: `set` | `clear`
  value: number
  token: string
  repeats: number
  updates: number
  renewBeforeExpiry?: boolean
  expiryOffset?: 0 | 1
  remoteReplacement?: boolean
  requiredState?: string
}
const remoteReplacementProfiles = new Set<MetadataLineageProfile>([
  `valid-retired`,
  `expired-setup`,
  `expired-receiver-demand`,
])
export const metadataLineageState = (
  h: Pick<
    MetadataLineageHistory,
    | `profile`
    | `role`
    | `fullRows`
    | `metadata`
    | `renewBeforeExpiry`
    | `expiryOffset`
    | `remoteReplacement`
  >,
) =>
  `${h.profile}: ${h.role === 0 ? `local` : `follower`} ${h.fullRows ? `full` : `partial`} source with ${h.metadata} metadata${h.renewBeforeExpiry ? ` after renewal` : ``}${h.expiryOffset === 0 ? ` at expiry` : ``}${h.remoteReplacement ? ` with forwarded replacement writes` : ``}`
const existingProfilesForReach = metadataLineageProfiles.flatMap((profile) =>
  ([0, 1] as const).flatMap((role) =>
    [false, true].flatMap((fullRows) =>
      ([`set`, `clear`] as const).flatMap((metadata) =>
        (profile.startsWith(`expired-receiver`)
          ? [false, true]
          : [false]
        ).flatMap((renewBeforeExpiry) =>
          (profile.startsWith(`expired-`)
            ? [0 as const, 1 as const]
            : [1 as const]
          ).map((expiryOffset) => ({
            profile,
            role,
            fullRows,
            metadata,
            renewBeforeExpiry,
            expiryOffset,
            remoteReplacement: false,
          })),
        ),
      ),
    ),
  ),
)
// Preserve the existing profile order and names before adding receiving routes.
export const metadataLineageProfilesForReach = [
  ...existingProfilesForReach,
  ...existingProfilesForReach
    .filter(({ profile }) => remoteReplacementProfiles.has(profile))
    .map((profile) => ({ ...profile, remoteReplacement: true })),
]
const input = fc.record({
  family: fc.constant(`metadata-cache-lineage` as const),
  profile: fc.constantFrom(...metadataLineageProfiles),
  role: fc.constantFrom(0 as const, 1 as const),
  fullRows: fc.boolean(),
  metadata: fc.constantFrom(`set` as const, `clear` as const),
  value: fc.integer({ min: -100_000, max: 100_000 }),
  token: fc.string({ minLength: 1, maxLength: 32 }),
  repeats: fc.integer({ min: 1, max: 3 }),
  updates: fc.integer({ min: 1, max: 2 }),
  renewBeforeExpiry: fc.boolean(),
  expiryOffset: fc.constantFrom(0 as const, 1 as const),
  remoteReplacement: fc.boolean(),
})
export const metadataLineageArbitrary = input.map(
  (history): MetadataLineageHistory => {
    const selected = {
      ...history,
      renewBeforeExpiry:
        history.profile.startsWith(`expired-receiver`) &&
        history.renewBeforeExpiry,
      expiryOffset: history.profile.startsWith(`expired-`)
        ? history.expiryOffset
        : (1 as const),
      remoteReplacement:
        remoteReplacementProfiles.has(history.profile) &&
        history.remoteReplacement,
    }
    return { ...selected, requiredState: metadataLineageState(selected) }
  },
  (value: unknown) => {
    if (!value || typeof value !== `object`)
      throw new Error(`invalid cache-lineage history`)
    const { requiredState, ...history } = value as MetadataLineageHistory
    const canonical = {
      ...history,
      renewBeforeExpiry: history.renewBeforeExpiry ?? false,
      expiryOffset: history.expiryOffset ?? (1 as const),
      remoteReplacement: history.remoteReplacement ?? false,
    }
    if (
      !input.canShrinkWithoutContext(canonical) ||
      (!history.profile.startsWith(`expired-receiver`) &&
        canonical.renewBeforeExpiry) ||
      (!history.profile.startsWith(`expired-`) &&
        canonical.expiryOffset !== 1) ||
      (!remoteReplacementProfiles.has(history.profile) &&
        canonical.remoteReplacement) ||
      requiredState !== metadataLineageState(canonical)
    )
      throw new Error(`invalid cache-lineage construction`)
    return canonical
  },
)

export type LineageSourceProjection = Pick<
  SessionObservation,
  `base` | `rowMetadata` | `collection` | `list` | `prefixList`
>
export type LineageDurableProjection = {
  rows: Record<string, unknown>
  rowMetadata: Record<string, unknown>
  collection: Array<[string, unknown]>
}
export const lineageToken = (h: MetadataLineageHistory, stage: string) =>
  `${h.token}:${stage}`
export const lineageHead = (h: MetadataLineageHistory) => ({
  row: { id: 1, v: { head: h.value }, headOnly: true },
  metadata: { head: h.value, retained: [`head`, h.token] },
  document: { head: h.value, descriptor: h.token },
  token: lineageToken(h, `head`),
})
export const lineageSourcePayload = (
  h: MetadataLineageHistory,
  stage: number,
) => ({
  row: { id: 1, v: { source: h.value, stage }, sourceOnly: true },
  metadata: { source: h.value, stage, nested: [h.token, { live: true }] },
  document: { source: h.value, stage, descriptor: h.token },
  token: lineageToken(h, `source-${stage}`),
})
export const lineageFreshSeed = (h: MetadataLineageHistory) => ({
  row: { id: 1, v: { hydration: h.value }, seedOnly: true },
  metadata: { hydration: h.value, nested: [h.token] },
})
export const lineageSourceProjection = (
  model: SessionModel,
): LineageSourceProjection => {
  const { base, rowMetadata, collection, list, prefixList } = model.observe()
  return structuredClone({ base, rowMetadata, collection, list, prefixList })
}
export const lineageDurableProjection = (
  model: SessionModel,
): LineageDurableProjection => ({
  rows: structuredClone(model.storedRows()),
  rowMetadata: structuredClone(model.storedRowMetadata()),
  collection: structuredClone(model.observe().list),
})

/** A cached restore supplies row objects; collection metadata has no seed API. */
function initialModel(h: MetadataLineageHistory, head: boolean): SessionModel {
  const model = new SessionModel(h.fullRows, true, true)
  const value = lineageHead(h)
  model.seed(
    1,
    head ? value.row : cachedRow,
    { present: true, value: head ? value.metadata : cachedMetadata },
    true,
  )
  // This model-only initial frame supplies the known persisted collection
  // keys. Its synthetic receipt is not an authored source receipt.
  model.begin()
  model.write(`collection`, `cursor`, {
    present: true,
    value: head ? value.token : lineageToken(h, `seed`),
  })
  model.write(`collection`, `gc:a`, {
    present: true,
    value: head ? value.document : { seed: h.value },
  })
  model.commit()
  return model
}
/** Cleanup discards source-write authority, including on unchanged storage. */
export function lineageRestoredModel(
  h: Pick<MetadataLineageHistory, `fullRows`>,
  durable: LineageDurableProjection,
) {
  const model = new SessionModel(h.fullRows, true, true)
  for (const key of [1, 2] as const) {
    if (durable.rows[key] === absentMarker) continue
    const metadata = durable.rowMetadata[key]
    model.seed(
      key,
      durable.rows[key],
      metadata === absentMarker
        ? { present: false }
        : { present: true, value: metadata },
      true,
    )
  }
  model.begin()
  for (const [key, value] of durable.collection)
    model.write(`collection`, key, { present: true, value })
  model.commit()
  return model
}
export function lineageApplySource(
  model: SessionModel,
  h: MetadataLineageHistory,
  stage: number,
) {
  const payload = lineageSourcePayload(h, stage)
  model.begin()
  if (stage === 0) model.writeRow(1, payload.row, `insert`, true)
  model.write(
    `rowMetadata`,
    1,
    h.metadata === `set`
      ? { present: true, value: payload.metadata }
      : { present: false },
  )
  model.write(`collection`, `cursor`, { present: true, value: payload.token })
  model.write(`collection`, `gc:a`, { present: true, value: payload.document })
  model.commit()
}

export type LineageExpectedCut = {
  name: string
  receipt?: `pending` | `applied` | `rejected`
  refusal?: `durability-terminal` | `abandoned-recovery`
  source?: ReadonlyArray<LineageSourceProjection>
  origin: LineageDurableProjection
  head?: LineageDurableProjection
  receiver?: LineageDurableProjection
  receiverRefused?: true
}
/**
 * The source projection and completed durable facts have separate clocks.
 * Ordinary source publication can precede a durable rejection. Before the
 * reply, keep the old durable projection even though the source model has
 * accepted its local frame. No rollback prediction is invented after failure.
 */
function metadataLineageExpectations(
  h: MetadataLineageHistory,
  refusal: `durability-terminal` | `abandoned-recovery`,
): Array<LineageExpectedCut> {
  let model = initialModel(h, false)
  const origin = lineageDurableProjection(model)
  const headModel = initialModel(h, true)
  let head = lineageDurableProjection(headModel)
  const cuts: Array<LineageExpectedCut> = []
  const record = (
    name: string,
    receiver = lineageDurableProjection(model),
    source = lineageSourceProjection(model),
    old = origin,
  ) =>
    cuts.push({
      name,
      source: [source],
      origin: structuredClone(old),
      ...(name === `receiver restored` || h.profile === `same-storage-restart`
        ? {}
        : { head: structuredClone(head) }),
      receiver: structuredClone(receiver),
    })
  record(`receiver restored`)
  record(
    h.profile === `same-storage-restart`
      ? `receiver storage remains current`
      : `head retired receiver storage`,
  )
  if (h.profile === `expired-setup` || h.profile === `expired-receiver-demand`)
    record(`claim expired`)
  if (h.profile === `expired-receiver-demand`) {
    cuts.at(-1)!.receiver = undefined
    cuts.at(-1)!.receiverRefused = true
    model.begin()
    model.truncate()
    model.commit()
    record(`receiver recovered privately`, {
      rows: { 1: absentMarker, 2: absentMarker },
      rowMetadata: { 1: absentMarker, 2: absentMarker },
      collection: [],
    })
    model.begin()
    model.writeRow(1, { id: 1, v: { privatePrefix: h.value } }, `insert`, true)
    model.write(`collection`, `cursor`, {
      present: true,
      value: lineageToken(h, `private-prefix`),
    })
    model.write(`collection`, `gc:a`, {
      present: true,
      value: { privatePrefix: h.value },
    })
    model.commit()
    record(`private source prefix`)
    cuts.at(-1)!.receipt = `applied`
  }
  const receiverBefore =
    h.profile === `expired-receiver-demand`
      ? lineageDurableProjection(model)
      : origin
  const beforeSource = lineageSourceProjection(model)
  lineageApplySource(model, h, 0)
  record(
    h.profile === `same-storage-restart`
      ? `source held on current storage`
      : `source held against colliding head position`,
    receiverBefore,
  )
  // The durable reply has not returned. The source reads its own committed
  // intent, while a correct wrapper may still be withholding public rows.
  const committedSource = lineageSourceProjection(model)
  cuts.at(-1)!.source = [
    committedSource,
    { ...structuredClone(committedSource), base: beforeSource.base },
  ]
  if (
    h.profile === `expired-receiver-write` &&
    refusal === `abandoned-recovery`
  )
    cuts.at(-1)!.source = [
      { ...structuredClone(committedSource), base: beforeSource.base },
    ]
  cuts.at(-1)!.receipt = `pending`
  if (h.profile === `expired-receiver-write`) {
    if (refusal === `durability-terminal`) {
      cuts.push({
        name: `source settled after expiry`,
        receipt: `rejected`,
        refusal,
        origin,
        head,
      })
      cuts.push({
        name: `new source refused after terminal failure`,
        receipt: `rejected`,
        refusal,
        origin,
        head,
      })
    } else {
      // The old frame never reached core. Discard its intent, then enact the
      // ordinary same-run truncate. Only fresh callback work may fill G2.
      const recovered = initialModel(h, false)
      recovered.begin()
      recovered.truncate()
      recovered.commit()
      cuts.push({
        name: `source settled after expiry`,
        receipt: `rejected`,
        refusal,
        source: [lineageSourceProjection(recovered)],
        origin,
        head,
        receiver: {
          rows: { 1: absentMarker, 2: absentMarker },
          rowMetadata: { 1: absentMarker, 2: absentMarker },
          collection: [],
        },
      })
      lineageApplySource(recovered, h, 0)
      cuts.push({
        name: `fresh source admitted after abandonment`,
        receipt: `applied`,
        source: [lineageSourceProjection(recovered)],
        origin,
        head,
        receiver: lineageDurableProjection(recovered),
      })
    }
    return cuts
  }
  const originAfter = () =>
    h.profile === `expired-receiver-demand`
      ? origin
      : lineageDurableProjection(model)
  record(
    `source committed`,
    lineageDurableProjection(model),
    lineageSourceProjection(model),
    originAfter(),
  )
  cuts.at(-1)!.receipt = `applied`
  for (let stage = 1; stage < h.repeats; stage++) {
    lineageApplySource(model, h, stage)
    record(
      `metadata successor ${stage}`,
      lineageDurableProjection(model),
      lineageSourceProjection(model),
      originAfter(),
    )
  }
  for (let update = 0; update < h.updates; update++) {
    model.begin()
    model.writeRow(1, { id: 1, v: { later: h.value, update } }, `update`)
    model.write(`collection`, `cursor`, {
      present: true,
      value: lineageToken(h, `update-${update}`),
    })
    model.commit()
    record(
      `metadata-free update ${update}`,
      lineageDurableProjection(model),
      lineageSourceProjection(model),
      originAfter(),
    )
  }
  model.begin()
  model.writeRow(2, { id: 2, v: { recreated: h.value } }, `insert`, true)
  model.write(`collection`, `cursor`, {
    present: true,
    value: lineageToken(h, `recreated`),
  })
  model.commit()
  record(
    `missing row recreated`,
    lineageDurableProjection(model),
    lineageSourceProjection(model),
    originAfter(),
  )
  if (h.profile === `expired-receiver-demand`)
    record(
      `obsolete callback ignored`,
      lineageDurableProjection(model),
      lineageSourceProjection(model),
      originAfter(),
    )
  const finalOrigin = originAfter()
  const restored =
    h.profile === `same-storage-restart`
      ? lineageDurableProjection(model)
      : head
  model = lineageRestoredModel(h, restored)
  record(
    `Collection restarted`,
    restored,
    lineageSourceProjection(model),
    finalOrigin,
  )
  record(
    `old callbacks ignored after restart`,
    restored,
    lineageSourceProjection(model),
    finalOrigin,
  )
  const seed = lineageFreshSeed(h)
  model.seed(1, seed.row, { present: true, value: seed.metadata })
  record(
    `fresh run accepts hydration seed`,
    restored,
    lineageSourceProjection(model),
    finalOrigin,
  )
  lineageApplySource(model, h, 0)
  const finalDurable = lineageDurableProjection(model)
  if (h.profile !== `same-storage-restart`) head = finalDurable
  const afterFreshSourceOrigin =
    h.profile === `same-storage-restart` ? finalDurable : finalOrigin
  // The fresh run's source now has authority. A later seed stays beneath it.
  record(
    `fresh source supersedes hydration`,
    finalDurable,
    lineageSourceProjection(model),
    afterFreshSourceOrigin,
  )
  cuts.at(-1)!.receipt = `applied`
  model.seed(
    1,
    { ...seed.row, v: { lateHydration: h.value } },
    { present: true, value: { lateHydration: h.value } },
  )
  record(
    `source authority rejects later hydration`,
    finalDurable,
    lineageSourceProjection(model),
    afterFreshSourceOrigin,
  )
  return cuts
}

/** Each complete observed trace must refine one of these complete accounts. */
export function metadataLineageAccounts(
  h: MetadataLineageHistory,
): Array<Array<LineageExpectedCut>> {
  return h.profile === `expired-receiver-write`
    ? [
        metadataLineageExpectations(h, `durability-terminal`),
        metadataLineageExpectations(h, `abandoned-recovery`),
      ]
    : [metadataLineageExpectations(h, `durability-terminal`)]
}
