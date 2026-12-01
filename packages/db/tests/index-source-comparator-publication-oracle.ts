import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { createLiveQueryCollection } from '../src/query/index.js'
import { whenSyncAccepted } from '../src/sync-receipt.js'
import { createTransaction } from '../src/transactions.js'
import { withCollectionCleanup } from './index-update-support'
import type { Collection } from '../src/collection/index.js'
import type { BaseIndex, IndexConstructor } from '../src/indexes/base-index.js'
import type { Observation, Verdict } from './oracle-config.js'
import type { SyncConfig } from '../src/types.js'
import type { VirtualRowProps } from '../src/virtual-props.js'

/**
 * The exposed authoritative base excludes accepted writes that have yet to
 * apply (Collection.base). A comparator can admit a valid optimistic mutation.
 * The mutation takes its original from the prior public snapshot, and its
 * callback reads that snapshot with its own optimistic change. Neither reads
 * the proposed source write. The two retained indexes reflect the row views
 * at each publication. An ordinary truncate still exposes its synchronous
 * clear before comparison and keeps its existing bypass of optimistic holds.
 *
 * ```ts
 * sync.commit() // -> rows and every retained index publish together
 * sync.metadata.row.get(4) // -> null when the applied proposal stored null
 * sync.metadata.row.get(5) // -> undefined when the applied proposal deleted it
 * ```
 *
 * During that callback a newly registered built-in index starts with the last
 * published rows, including optimistic state while an earlier transaction
 * persists, by maintainer decision on 2026-11-30. The raw callback loses this
 * registration view when its sync run ends. Cleanup abandons its applied
 * receipt, and a reload preserves the accepted replacement.
 * Row and Collection metadata follow their transaction's verdict: a failed
 * indexed replacement retains prior metadata, and successful application
 * exposes the proposal. Null is a stored value, distinct from an absent entry.
 * The source can read its own accepted metadata while application waits.
 * These histories use bounded numeric rows, both built-in indexes, and string
 * or null metadata. They do not judge arbitrary metadata payloads, custom
 * index storage contracts, or remote provider timing.
 * Every recorded local and ordinary source change carries its complete row,
 * previousValue and virtual properties. The source payload must replay from
 * the prior public rows into its published rows. VirtualOrigin and the
 * optimistic-history contract derive pending/local attribution from authored
 * owners; event sequencing remains free when that replay is valid.
 *
 * One optimistic transaction can edit several rows while queued source work
 * touches only one. An ordinary rollback index update may commit more source
 * work; each resulting publication still exposes complete rows and indexes.
 * A native preparation comparator may instead start another persisting hold
 * and roll back an earlier pending optimistic row. If that rollback publishes
 * while the new hold waits, it becomes the later source before-image. These
 * schedules use controlled index subclasses or supported native comparators;
 * they make no persistence-provider timing claim.
 *
 * Retained readers use authored IndexOptions.name values, not Function.name.
 * The public index name, exact constructor and registered handle remain the
 * same at every cut. The driver varies the built-in constructor spelling
 * during registration, then restores it. This fixture dimension changes no
 * constructor identity or expected row. Bundlers may change that spelling.
 */
export const sourceComparatorPublicationLaw = `An optimistic mutation started by an index comparator takes its original from the public snapshot and publishes against that snapshot. Proposed source rows remain private until their indexes and rows can publish together. A raw truncate callback sees the exposed authoritative base and row metadata cleared, with Collection metadata intact. A built-in index registered there starts with the last published rows while that sync run remains active. Metadata follows its transaction's application verdict: successful publication exposes the proposal, failure retains prior metadata, and a source can read its accepted metadata while application waits. Null is a stored metadata value, distinct from absence. A multi-key optimistic rollback and accepted source writes publish coherent rows, change messages and retained indexes even when an ordinary index update commits more source work. A rollback published while a native comparator's fresh hold waits supplies the later source before-image, including its virtual properties.`

const schedules = [
  `immediate`,
  `held`,
  `truncate`,
  `truncate with first registration`,
  `truncate with first registration over optimistic state`,
] as const
const mutations = [
  `update a peer`,
  `delete a peer`,
  `update the same key`,
] as const
const outcomes = [`returns`, `throws`] as const
const indexTypes = [`BasicIndex`, `BTreeIndex`] as const
const retirements = [`cleanup`, `reload`] as const

interface ComparatorScenario {
  name: string
  index: (typeof indexTypes)[number]
  schedule: (typeof schedules)[number]
  mutation: (typeof mutations)[number]
  outcome: (typeof outcomes)[number]
  replacement?: `omits the last row`
  settlement?: `rejects`
}

interface RetirementScenario {
  name: string
  index: (typeof indexTypes)[number]
  schedule: `truncate retires the sync run`
  retirement: (typeof retirements)[number]
}

interface RollbackSourceScenario {
  name: string
  index: (typeof indexTypes)[number]
  schedule:
    | `rollback commits a source transaction from an index`
    | `a pending optimistic edit commits a source transaction from an index`
  rollback: true
  commitAt: `before storage` | `after storage` | `after rollback` | `after edit`
  peer: `existing` | `absent`
  mutationOrder: `source key first` | `unqueued key first`
  duringEdit?: boolean
}

interface CaptureLifetimeScenario {
  name: string
  index: (typeof indexTypes)[number]
  schedule: `a native comparator replaces an optimistic hold`
  captureLifetime: true
  reblock: boolean
  sourceValue: `new value` | `rolled-back value`
}

type SourceScenario =
  | ComparatorScenario
  | RetirementScenario
  | RollbackSourceScenario
  | CaptureLifetimeScenario

const captureLifetimeScenarios: ReadonlyArray<CaptureLifetimeScenario> =
  indexTypes.flatMap((index) =>
    [false, true].flatMap((reblock) =>
      ([`new value`, `rolled-back value`] as const).map((sourceValue) => ({
        name: `${index} rolls back an optimistic sibling with ${reblock ? `a fresh hold` : `no fresh hold`} and ${sourceValue}`,
        index,
        schedule: `a native comparator replaces an optimistic hold`,
        captureLifetime: true,
        reblock,
        sourceValue,
      })),
    ),
  )

// One transaction owns two rows, but the queued source touches only one.
// The other row's ordinary rollback index write can legally commit a source
// transaction. A delayed commit is the same final-state control. Existing and
// absent peers distinguish an update before-image from a legal insertion.
const rollbackSourceScenarios: ReadonlyArray<RollbackSourceScenario> =
  indexTypes.flatMap((index) =>
    ([`before storage`, `after storage`, `after rollback`] as const).flatMap(
      (commitAt) =>
        ([`existing`, `absent`] as const).flatMap((peer) =>
          ([`source key first`, `unqueued key first`] as const).map(
            (mutationOrder) => ({
              name: `${index} commits to an ${peer} peer ${commitAt} with the ${mutationOrder}`,
              index,
              schedule: `rollback commits a source transaction from an index`,
              rollback: true,
              commitAt,
              peer,
              mutationOrder,
            }),
          ),
        ),
    ),
  )

const pendingIndexScenarios: ReadonlyArray<RollbackSourceScenario> =
  rollbackSourceScenarios
    .filter(
      (scenario) =>
        scenario.peer === `existing` &&
        scenario.mutationOrder === `source key first`,
    )
    .map((scenario) => {
      const commitAt =
        scenario.commitAt === `after rollback`
          ? `after edit`
          : scenario.commitAt
      return {
        ...scenario,
        duringEdit: true,
        commitAt,
        schedule: `a pending optimistic edit commits a source transaction from an index`,
        name: `${scenario.index} commits source from a pending optimistic edit ${commitAt}`,
      }
    })

const comparatorScenarios: ReadonlyArray<ComparatorScenario> =
  indexTypes.flatMap((index) =>
    schedules.flatMap((schedule) =>
      mutations.flatMap((mutation) =>
        outcomes.map((outcome) => ({
          name: `${index} can ${mutation} during ${schedule} application when comparison ${outcome}`,
          index,
          schedule,
          mutation,
          outcome,
        })),
      ),
    ),
  )

export const sourceComparatorCases: ReadonlyArray<SourceScenario> = [
  ...comparatorScenarios,
  ...rollbackSourceScenarios,
  ...captureLifetimeScenarios,
  ...pendingIndexScenarios,
  // Dropping an authoritative row distinguishes replacing an index's rows
  // from adding the replacement to the raw registration's prior snapshot.
  ...indexTypes.flatMap((index) =>
    outcomes.map((outcome): ComparatorScenario => ({
      name: `${index} omits a prior row after raw registration when comparison ${outcome}`,
      index,
      schedule: `truncate with first registration`,
      mutation: `update a peer`,
      outcome,
      replacement: `omits the last row`,
    })),
  ),
  ...indexTypes.flatMap((index) =>
    ([`update a peer`, `delete a peer`] as const).map(
      (mutation): ComparatorScenario => ({
        name: `${index} drops a rejected optimistic ${mutation} during held application`,
        index,
        schedule: `held`,
        mutation,
        outcome: `returns`,
        settlement: `rejects`,
      }),
    ),
  ),
  ...indexTypes.flatMap((index) =>
    retirements.map((retirement): RetirementScenario => ({
      name: `${index} registers after ${retirement} starts during the raw truncate callback`,
      index,
      schedule: `truncate retires the sync run`,
      retirement,
    })),
  ),
]

const metadataStates = {
  published: `source publication retains null metadata and deleted entries stay absent`,
  crashed: `source crash retains prior row and Collection metadata`,
  cleared: `raw truncate clears row metadata before proposed metadata applies`,
} as const

export const sourceComparatorConstructions = [
  ...sourceComparatorCases.map((scenario) => ({
    name: scenario.name,
    scenario,
    metadataMode: `row only` as const,
  })),
  ...sourceComparatorCases.flatMap((scenario) =>
    scenario.schedule === `held` ||
    scenario.schedule === `truncate with first registration`
      ? [
          {
            name: `${scenario.name} with row and Collection metadata`,
            scenario,
            metadataMode: `row and Collection` as const,
          },
        ]
      : [],
  ),
  ...Object.entries(metadataStates).map(([state, name]) => ({
    name,
    metadataMode: `row and Collection` as const,
    scenario: comparatorScenarios.find(
      (scenario) =>
        scenario.index === `BasicIndex` &&
        scenario.schedule === `truncate with first registration` &&
        scenario.mutation === `update a peer` &&
        scenario.outcome === (state === `crashed` ? `throws` : `returns`),
    )!,
  })),
]

// Every earlier scenario keeps its row-only source writes. Enriched histories
// additionally touch the comparator's peer through metadata, so its optimistic
// departure and the source application share a publication. Omitting the last
// row tests replacement membership without removing the comparator's target.
// Width >= 4 keeps those keys distinct; duplicate source keys and a mutation of
// an absent target cannot be constructed by this grammar. The null and deletion
// entries distinguish presence from value without modeling the production queue.
export const sourceComparatorArbitrary = fc.record({
  scenario: fc.constantFrom(...sourceComparatorCases),
  key: fc.integer({ min: 3, max: 20 }),
  width: fc.integer({ min: 4, max: 12 }),
  next: fc.integer({ min: 20, max: 50 }),
  metadataMode: fc.constantFrom(
    `row only` as const,
    `row and Collection` as const,
  ),
  // Shorter than either built-in spelling, so every generated value renames it.
  constructorSpelling: fc.string({ minLength: 1, maxLength: 8 }),
})

export interface SourceComparatorHistory {
  scenario: SourceScenario
  key: number
  width: number
  next: number
  metadataMode: `row only` | `row and Collection`
  constructorSpelling?: string
}

type Row = { id: number; value: number; marker: number }

const optimisticValue = -1
const earlierOptimisticValue = -2
const earlierOptimismPersists = `earlier optimistic transaction persists before raw truncate`
const beforeRawClear = `applied metadata before raw truncate`
const rowMetadata = `prior row metadata`
const collectionMetadataKey = `source marker`
const collectionMetadata = `prior collection metadata`
const nullableMetadataKey = `source nullable marker`
const deletedMetadataKey = `source removed marker`
const sourcePublication = `metadata and rows in the source publication callback`
const sourceCrash = `metadata and rows in the source crash callback`
const optimisticRow = (row: Row, mutation: ComparatorScenario[`mutation`]) => ({
  ...row,
  value: mutation === `update a peer` ? optimisticValue : row.value,
  marker: 1,
})

const registersFromRawTruncate = (schedule: SourceScenario[`schedule`]) =>
  schedule.startsWith(`truncate with first registration`)

function inputRows({
  key,
  width,
  scenario,
}: SourceComparatorHistory): Array<Row> {
  return Array.from({ length: width }, (_, offset) => ({
    id: key + offset,
    value: registersFromRawTruncate(scenario.schedule)
      ? width - offset - 1
      : offset,
    marker: 0,
  }))
}

// Publish an edit, removal, and insertion on keys disjoint from the mutation
// that the comparator starts later. The ordinary truncate bypasses their hold.
function earlierOptimisticChanges(history: SourceComparatorHistory) {
  if (
    history.scenario.schedule !==
    `truncate with first registration over optimistic state`
  )
    return
  const { key, width, next } = history
  return {
    edit: { id: key + 2, value: earlierOptimisticValue, marker: 2 },
    remove: key + 3,
    insert: { id: key + width + 1, value: next + 1, marker: 2 },
  }
}

const rowValues = (row: Row) => [row.id, row.value, row.marker]
type PublishedRow = {
  row: Array<number>
  pending: boolean
  origin: `local` | `remote`
  key: number
  collection: boolean
}
const publishedRow = (
  row: Row,
  pending: boolean,
  origin: `local` | `remote`,
): PublishedRow => ({
  row: rowValues(row),
  pending,
  origin,
  key: row.id,
  collection: true,
})
type PublishedMessage = {
  type: string
  key: number
  value: PublishedRow
  previousValue: PublishedRow | null
}
const sortedRows = (rows: Iterable<Row>) =>
  [...rows].sort((left, right) => left.id - right.id).map(rowValues)

// Metadata is an independent keyed table. A tagged absence survives the
// recorder and JSON comparison; null must never stand in for a cleared entry.
type MetadataEntry = { present: false } | { present: true; value: unknown }
type MetadataSnapshot = {
  row: Array<readonly [number, MetadataEntry]>
  collection: Array<readonly [string, MetadataEntry]>
}
const metadataEntry = (value: unknown): MetadataEntry =>
  value === undefined ? { present: false } : { present: true, value }

function metadataTables(history: SourceComparatorHistory) {
  const { key, width, scenario } = history
  const sameKey =
    `mutation` in scenario && scenario.mutation === `update the same key`
  const sourceId = sameKey ? key : key + width
  const truncating = scenario.schedule.startsWith(`truncate`)
  const row = new Map<number, unknown>(truncating ? [[key, rowMetadata]] : [])
  const collection = new Map<string, unknown>(
    truncating ? [[collectionMetadataKey, collectionMetadata]] : [],
  )
  if (history.metadataMode === `row and Collection`) {
    row.set(key, rowMetadata)
    row.set(key + 1, `prior nullable row metadata`)
    row.set(key + 2, `prior removed row metadata`)
    collection.set(collectionMetadataKey, collectionMetadata)
    collection.set(nullableMetadataKey, `prior nullable collection metadata`)
    collection.set(deletedMetadataKey, `prior removed collection metadata`)
  }
  const proposedRow = scenario.schedule.startsWith(`truncate`)
    ? new Map<number, unknown>()
    : new Map(row)
  proposedRow.set(sourceId, `proposed`)
  const proposedCollection = new Map(collection)
  if (history.metadataMode === `row and Collection`) {
    proposedRow.set(key + 1, null)
    proposedRow.delete(key + 2)
    proposedCollection.set(
      collectionMetadataKey,
      `proposed collection metadata`,
    )
    proposedCollection.set(nullableMetadataKey, null)
    proposedCollection.delete(deletedMetadataKey)
  }
  return { row, collection, proposedRow, proposedCollection }
}

function metadataSnapshot(
  history: SourceComparatorHistory,
  row: ReadonlyMap<number, unknown>,
  collection: ReadonlyMap<string, unknown>,
): MetadataSnapshot {
  return {
    row: Array.from({ length: history.width + 1 }, (_, offset) => [
      history.key + offset,
      metadataEntry(row.get(history.key + offset)),
    ]),
    collection: [
      collectionMetadataKey,
      nullableMetadataKey,
      deletedMetadataKey,
    ].map((key) => [key, metadataEntry(collection.get(key))]),
  }
}
function queriedValues(history: SourceComparatorHistory) {
  const { width, next } = history
  const earlier = earlierOptimisticChanges(history)
  return [
    optimisticValue,
    ...Array.from({ length: width }, (_, index) => index),
    next,
    ...(earlier ? [earlier.edit.value, earlier.insert.value] : []),
  ]
}

const rawClear = `raw truncate callback`
const reloadAnnouncement = `index registration returns during reload health callback`
const adapterCleanup = `index registration returns during retired adapter cleanup`
const afterRetirement = `index registration returns after raw sync run retirement`
const replacementDecision = `the retired raw replacement settles`

function modelRetiredRawRegistration(
  { key, width }: SourceComparatorHistory,
  { retirement }: RetirementScenario,
): ReadonlyArray<Observation> {
  const cleanedUp = retirement === `cleanup`
  const keys = cleanedUp ? [] : [key + width]
  const closedRegistration = { base: [], index: [], oldRunMarker: null }
  return [
    { checkpoint: rawClear, value: { base: [], oldRunMarker: key } },
    ...(cleanedUp
      ? []
      : [{ checkpoint: reloadAnnouncement, value: closedRegistration }]),
    { checkpoint: adapterCleanup, value: closedRegistration },
    { checkpoint: afterRetirement, value: closedRegistration },
    {
      checkpoint: replacementDecision,
      value: {
        base: keys,
        index: keys,
        status: cleanedUp ? `cleaned-up` : `ready`,
        accepted: true,
        applied: cleanedUp ? `AbortError` : `fulfilled`,
      },
    },
  ]
}

const rollbackSourceStart = `a multi-key optimistic transaction waits over one queued source key`
const rollbackSourceEnd = `the rollback and reentrant source transactions settle`
const pendingIndexStart = `a manual optimistic edit can admit a source write from its index`
const pendingIndexEnd = `the manual edit returns with the index-admitted source write applied`
type RollbackIndexView = {
  name: string | undefined
  sameConstructor: boolean
  retainedHandle: boolean
  byValue: Array<number>
  exact: Array<Array<number>>
}
type RollbackSourceView = {
  base: Array<Array<number>>
  rows: Array<Array<number>>
  replica: Array<Array<number>>
  indexes: Array<RollbackIndexView>
}
// The reference recomputes retained index observations from authored rows.
// Production readers below query the retained handles instead.
function modelPublicationView(
  base: ReadonlyMap<number, Row>,
  rows: ReadonlyMap<number, Row>,
  probes: ReadonlyArray<number>,
): RollbackSourceView {
  return {
    base: sortedRows(base.values()),
    rows: sortedRows(rows.values()),
    replica: sortedRows(rows.values()),
    indexes: [`callback`, `BasicIndex`, `BTreeIndex`].map((name) => ({
      name,
      sameConstructor: true,
      retainedHandle: true,
      byValue: [...rows.values()]
        .sort((left, right) => left.value - right.value)
        .map((row) => row.id),
      exact: probes.map((value) =>
        [...rows.values()]
          .filter((row) => row.value === value)
          .map((row) => row.id),
      ),
    })),
  }
}

type RollbackSourcePublication = RollbackSourceView & {
  messages: Array<PublishedMessage>
}
type RollbackSourceObservation = {
  publications: Array<RollbackSourcePublication>
  final: RollbackSourceView
  rawReplica: Array<Array<number>>
  rawMessages: Array<PublishedMessage>
  downstream: Array<Array<number>>
  indexCalls: number
  committedDuringOptimisticAction: boolean
  accepted: Array<boolean>
  applied: Array<string>
  settled: string
  state: string
  error: string | null
}
type RollbackSourceExpectation = {
  before: Array<PublishedRow>
  cuts: Array<RollbackSourceView & { messageRows: Array<PublishedRow> }>
  final: RollbackSourceView
  outcomes?: { state: string; settled: string; receipts: number }
}

function rollbackSourceRows(
  history: SourceComparatorHistory,
  scenario: RollbackSourceScenario,
) {
  return inputRows(history).filter(
    (row) => scenario.peer === `existing` || row.id !== history.key + 1,
  )
}

// Settlement drops both authored row intents at one public boundary. The
// accepted source write on A supplies A's row in that same publication. Q may
// join that publication or follow it, but cannot split row/index visibility.
// These tables enact the optimistic-history settlement law; they contain no
// captured-key cache, index algorithm, or source-drain state machine.
function modelRollbackSourcePublication(
  history: SourceComparatorHistory,
  scenario: RollbackSourceScenario,
): ReadonlyArray<Observation> {
  if (scenario.duringEdit) return modelPendingIndexPublication(history)
  const { key, next } = history
  const prior = new Map(
    rollbackSourceRows(history, scenario).map((row) => [row.id, row]),
  )
  const optimistic = new Map(prior)
  optimistic.set(key, { ...prior.get(key)!, value: optimisticValue })
  optimistic.set(key + 2, {
    ...prior.get(key + 2)!,
    value: earlierOptimisticValue,
  })
  const first = new Map(prior)
  first.set(key, { ...prior.get(key)!, value: next })
  const final = new Map(first)
  final.set(key + 1, { id: key + 1, value: next + 1, marker: 0 })
  const probes = [...queriedValues(history), earlierOptimisticValue, next + 1]
  const view = (
    base: ReadonlyMap<number, Row>,
    rows: ReadonlyMap<number, Row>,
  ): RollbackSourceView => modelPublicationView(base, rows, probes)
  const messageRows = (rows: ReadonlyMap<number, Row>, pending: boolean) =>
    [...rows.values()]
      .sort((left, right) => left.id - right.id)
      .map((row) => {
        const local = pending && (row.id === key || row.id === key + 2)
        return publishedRow(row, local, local ? `local` : `remote`)
      })
  return [
    { checkpoint: rollbackSourceStart, value: view(prior, optimistic) },
    {
      checkpoint: rollbackSourceEnd,
      value: {
        before: messageRows(optimistic, true),
        cuts: [first, final].map((rows) => ({
          ...view(rows, rows),
          messageRows: messageRows(rows, false),
        })),
        final: view(final, final),
      } satisfies RollbackSourceExpectation,
    },
  ]
}

// Pending manual edits do not hold source application. Their index callback's
// commit must apply after the ordinary index write and before that edit returns.
// This adjacent history distinguishes releasing the index guard from forgetting
// to resume the accepted source work. The two authored edits remain pending.
function modelPendingIndexPublication(
  history: SourceComparatorHistory,
): ReadonlyArray<Observation> {
  const { key, next } = history
  const prior = new Map(inputRows(history).map((row) => [row.id, row]))
  const first = new Map(prior)
  first.set(key, { ...prior.get(key)!, value: optimisticValue })
  const edited = new Map(first)
  edited.set(key + 2, { ...prior.get(key + 2)!, value: earlierOptimisticValue })
  const source = new Map(prior)
  source.set(key + 1, { ...prior.get(key + 1)!, value: next + 1 })
  const final = new Map(edited)
  final.set(key + 1, source.get(key + 1)!)
  const probes = [...queriedValues(history), earlierOptimisticValue, next + 1]
  const view = (
    base: ReadonlyMap<number, Row>,
    rows: ReadonlyMap<number, Row>,
  ): RollbackSourceView => modelPublicationView(base, rows, probes)
  const messages = (rows: ReadonlyMap<number, Row>) =>
    [...rows.values()]
      .sort((a, b) => a.id - b.id)
      .map((row) => {
        const local =
          (row.id === key && row.value === optimisticValue) ||
          (row.id === key + 2 && row.value === earlierOptimisticValue)
        return publishedRow(row, local, local ? `local` : `remote`)
      })
  return [
    { checkpoint: pendingIndexStart, value: view(prior, prior) },
    {
      checkpoint: pendingIndexEnd,
      value: {
        before: messages(prior),
        cuts: [
          [prior, first],
          [prior, edited],
          [source, final],
        ].map(([base, rows]) => ({
          ...view(base!, rows!),
          messageRows: messages(rows!),
        })),
        final: view(source, final),
        outcomes: { state: `pending`, settled: `pending`, receipts: 1 },
      } satisfies RollbackSourceExpectation,
    },
  ]
}

// Production-only observation mechanics. The independent row model never
// calls these readers or folds. Each take preserves the captured phase and
// starts an empty recording array without resetting either delta consumer.
function createRetainedSourceIndexes(
  collection: Collection<Row, number>,
  constructorSpelling = `fixture_renamed_constructor`,
) {
  return (
    [
      [`BasicIndex`, BasicIndex],
      [`BTreeIndex`, BTreeIndex],
    ] as const
  ).map(([name, indexType]) => {
    const descriptor = Object.getOwnPropertyDescriptor(indexType, `name`)
    if (!descriptor) throw new Error(`The fixture requires a constructor name`)
    try {
      Object.defineProperty(indexType, `name`, {
        ...descriptor,
        value: constructorSpelling,
      })
      if (indexType.name !== constructorSpelling)
        throw new Error(`The fixture did not change the constructor spelling`)
      return {
        indexType,
        index: collection.createIndex((row) => row.value, { name, indexType }),
      }
    } finally {
      Object.defineProperty(indexType, `name`, descriptor)
    }
  })
}

function recordSourcePublications(
  collection: Collection<Row, number>,
  indexes: ReadonlyArray<{
    indexType: IndexConstructor<number>
    index: BaseIndex<number>
  }>,
  probes: ReadonlyArray<number>,
  width: number,
) {
  const replica = new Map<number, Row>()
  const rawReplica = new Map<number, Row>(
    [...collection.values()].map((row) => [row.id, { ...row }]),
  )
  const view = (): RollbackSourceView => ({
    base: sortedRows(collection.base.values()),
    rows: sortedRows(collection.values()),
    replica: sortedRows(replica.values()),
    indexes: indexes.map(({ indexType, index }) => ({
      name: index.name,
      sameConstructor: index.constructor === indexType,
      retainedHandle: collection.indexes.get(index.id) === index,
      byValue: index.takeFromStart(width + 5),
      exact: probes.map((value) => [...index.lookup(`eq`, value)]),
    })),
  })
  const captureRow = (row: Row & Partial<VirtualRowProps<number>>) => ({
    row: rowValues(row),
    pending: row.$hasPendingWrites === true,
    origin: row.$origin!,
    key: row.$key!,
    collection: row.$collectionId === collection.id,
  })
  const capture = (
    changes: ReadonlyArray<{
      type: string
      key: number
      value: Row
      previousValue?: Row
    }>,
  ): Array<PublishedMessage> =>
    changes.map((change) => ({
      type: change.type,
      key: change.key,
      value: captureRow(change.value),
      previousValue: change.previousValue
        ? captureRow(change.previousValue)
        : null,
    }))
  const fold = (
    rows: Map<number, Row>,
    changes: ReadonlyArray<{ type: string; key: number; value: Row }>,
  ) => {
    for (const change of changes)
      if (change.type === `delete`) rows.delete(change.key)
      else rows.set(change.key, { ...change.value })
  }
  let publications: Array<RollbackSourcePublication> = []
  let rawMessages: Array<PublishedMessage> = []
  let recording = false
  const listening = collection.subscribeChanges(
    (changes) => {
      fold(replica, changes)
      if (recording)
        publications.push({ ...view(), messages: capture(changes) })
    },
    { includeInitialState: true },
  )
  const raw = collection.subscribeChanges(
    (changes) => {
      fold(rawReplica, changes)
      if (recording) rawMessages.push(...capture(changes))
    },
    { includeInitialState: false },
  )
  return {
    view,
    start: () => {
      recording = true
    },
    take: () => {
      const phase = {
        publications,
        rawMessages,
        rawReplica: sortedRows(rawReplica.values()),
      }
      publications = []
      rawMessages = []
      return phase
    },
    stop: () => {
      listening.unsubscribe()
      raw.unsubscribe()
    },
  }
}

// The index callback supplies only a legal source commit. Both hosts use this
// driver and the row-table judgment above. A second BasicIndex and BTreeIndex
// are retained before authoring; callbacks read them before any await. The
// direct and downstream delta consumers remain live through settlement.
async function driveRollbackSourcePublication(
  history: SourceComparatorHistory,
  scenario: RollbackSourceScenario,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { key, width, next } = history
  const prior = rollbackSourceRows(history, scenario)
  const gate = createDeferred<void>()
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    gcTime: Infinity,
    sync: {
      rowUpdateMode: `full`,
      sync(methods) {
        sync = methods
        sync.begin()
        for (const value of prior) sync.write({ type: `insert`, value })
        sync.commit()
        sync.markReady()
      },
    },
  })
  await withCollectionCleanup(collection, async () => {
    await collection.preload()
    let armed = false
    let optimisticActionActive = false
    let indexCalls = 0
    let committedDuringOptimisticAction = false
    const receipts: Array<ReturnType<typeof sync.commit>> = []
    const write = (id: number, value: number, type: `update` | `insert`) => {
      sync.begin()
      sync.write({ type, value: { id, value, marker: 0 } })
      const receipt = sync.commit()
      receipts.push(receipt)
      return receipt
    }
    const writePeer = () => {
      committedDuringOptimisticAction = optimisticActionActive
      return write(
        key + 1,
        next + 1,
        scenario.peer === `existing` ? `update` : `insert`,
      )
    }
    const update = (id: number, value: Row, store: () => void) => {
      const trigger =
        armed &&
        id === key + 2 &&
        value.value ===
          (scenario.duringEdit
            ? earlierOptimisticValue
            : prior.find((row) => row.id === key + 2)!.value)
      if (trigger) {
        armed = false
        indexCalls++
        if (scenario.commitAt === `before storage`) writePeer()
      }
      store()
      if (trigger && scenario.commitAt === `after storage`) writePeer()
    }
    class SourceCommitBasicIndex extends BasicIndex<number> {
      override update(id: number, previous: Row, value: Row): void {
        update(id, value, () => super.update(id, previous, value))
      }
    }
    class SourceCommitBTreeIndex extends BTreeIndex<number> {
      override update(id: number, previous: Row, value: Row): void {
        update(id, value, () => super.update(id, previous, value))
      }
    }
    const CallbackIndex =
      scenario.index === `BasicIndex`
        ? SourceCommitBasicIndex
        : SourceCommitBTreeIndex
    const indexes = [
      {
        indexType: CallbackIndex,
        index: collection.createIndex((row) => row.value, {
          name: `callback`,
          indexType: CallbackIndex,
        }),
      },
      ...createRetainedSourceIndexes(collection, history.constructorSpelling),
    ]
    const probes = [...queriedValues(history), earlierOptimisticValue, next + 1]
    const recorder = recordSourcePublications(
      collection,
      indexes,
      probes,
      width,
    )
    const downstream = createLiveQueryCollection({
      gcTime: Infinity,
      query: (query) => query.from({ row: collection }),
    })
    const transaction = createTransaction({
      autoCommit: false,
      mutationFn: () => gate.promise,
    })
    const edit = () =>
      transaction.mutate(() => {
        const keys =
          scenario.mutationOrder === `source key first`
            ? [key, key + 2]
            : [key + 2, key]
        for (const id of keys)
          collection.update(id, (row) => {
            row.value = id === key ? optimisticValue : earlierOptimisticValue
          })
      })
    try {
      await downstream.preload()
      if (scenario.duringEdit) {
        observe(pendingIndexStart, recorder.view())
        recorder.start()
        armed = true
        optimisticActionActive = true
        edit()
        optimisticActionActive = false
        if (scenario.commitAt === `after edit`) writePeer()
        const applied = receipts.map(() => `pending`)
        for (const [index, receipt] of receipts.entries())
          void Promise.resolve(receipt).then(
            () => {
              applied[index] = `fulfilled`
            },
            (cause: unknown) => {
              applied[index] = String(cause)
            },
          )
        await Promise.resolve()
        await Promise.resolve()
        observe(pendingIndexEnd, {
          ...recorder.take(),
          final: recorder.view(),
          downstream: sortedRows(downstream.values()),
          indexCalls,
          committedDuringOptimisticAction,
          accepted: receipts.map(
            (receipt) => whenSyncAccepted(receipt) === true,
          ),
          applied: [...applied],
          settled: `pending`,
          state: transaction.state,
          error: null,
        } satisfies RollbackSourceObservation)
        return
      }
      edit()
      const committed = transaction.commit().catch(() => undefined)
      write(key, next, `update`)
      observe(rollbackSourceStart, recorder.view())
      recorder.start()
      armed = true
      optimisticActionActive = true
      let error: string | null = null
      try {
        transaction.rollback({ isSecondaryRollback: true })
      } catch (cause) {
        error = String(cause)
      } finally {
        optimisticActionActive = false
      }
      if (scenario.commitAt === `after rollback`) writePeer()
      gate.resolve()
      const applied = await Promise.all(
        receipts.map((receipt) =>
          Promise.resolve(receipt).then(
            () => `fulfilled`,
            (cause: unknown) => String(cause),
          ),
        ),
      )
      const settled = await transaction.when(`settled`).then(
        () => `fulfilled`,
        () => `rejected`,
      )
      await committed
      observe(rollbackSourceEnd, {
        ...recorder.take(),
        final: recorder.view(),
        downstream: sortedRows(downstream.values()),
        indexCalls,
        committedDuringOptimisticAction,
        accepted: receipts.map((receipt) => whenSyncAccepted(receipt) === true),
        applied,
        settled,
        state: transaction.state,
        error,
      } satisfies RollbackSourceObservation)
    } finally {
      gate.resolve()
      recorder.stop()
      await downstream.cleanup()
      if (transaction.state === `pending` || transaction.state === `persisting`)
        transaction.rollback({ isSecondaryRollback: true })
    }
  })
}

function checkRollbackSourcePublication(
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  const terminal = expected[1]!.checkpoint
  const fail = (
    checkpoint: string,
    difference: string,
    values: { actual: unknown; expected: unknown },
  ): Verdict => ({
    kind: `violation`,
    law: sourceComparatorPublicationLaw,
    checkpoint,
    difference,
    values,
  })
  if (JSON.stringify(trace[0]) !== JSON.stringify(expected[0]))
    return fail(
      expected[0]!.checkpoint,
      `the held optimistic rows or retained indexes differ`,
      { actual: trace[0], expected: expected[0] },
    )
  if (trace.length !== 2 || trace[1]?.checkpoint !== terminal)
    return fail(terminal, `the rollback omitted its terminal observation`, {
      actual: trace,
      expected,
    })
  const seen = trace[1].value as RollbackSourceObservation
  const want = expected[1]!.value as RollbackSourceExpectation
  const terminalOutcomes = want.outcomes ?? {
    state: `failed`,
    settled: `rejected`,
    receipts: 2,
  }
  let priorRows = want.before
  let firstCut = 0
  if (!seen.publications.length)
    return fail(terminal, `the rollback published no complete result`, {
      actual: seen,
      expected: want,
    })
  for (const publication of seen.publications) {
    const { messages, ...view } = publication
    const cut = want.cuts.findIndex((candidate, index) => {
      const { messageRows: _messages, ...expectedView } = candidate
      return (
        index >= firstCut &&
        JSON.stringify(view) === JSON.stringify(expectedView)
      )
    })
    if (cut < 0)
      return fail(
        terminal,
        `a publication exposed partial rows, a stale retained index, or a divergent delta replica`,
        { actual: publication, expected: want.cuts },
      )
    const next = want.cuts[cut]!
    const difference = sourceMessageDifference(messages, {
      before: priorRows,
      after: next.messageRows,
    })
    if (difference)
      return fail(terminal, difference, {
        actual: messages,
        expected: { before: priorRows, after: next.messageRows },
      })
    firstCut = cut
    priorRows = next.messageRows
  }
  const rawDifference = sourceMessageDifference(seen.rawMessages, {
    before: want.before,
    after: want.cuts.at(-1)!.messageRows,
  })
  if (rawDifference)
    return fail(terminal, rawDifference, {
      actual: seen.rawMessages,
      expected: want.cuts.at(-1)!.messageRows,
    })
  if (
    JSON.stringify(seen.final) !== JSON.stringify(want.final) ||
    JSON.stringify(seen.rawReplica) !== JSON.stringify(want.final.rows) ||
    JSON.stringify(seen.downstream) !== JSON.stringify(want.final.rows) ||
    JSON.stringify(seen.accepted) !==
      JSON.stringify(
        Array.from({ length: terminalOutcomes.receipts }, () => true),
      ) ||
    JSON.stringify(seen.applied) !==
      JSON.stringify(
        Array.from({ length: terminalOutcomes.receipts }, () => `fulfilled`),
      ) ||
    seen.state !== terminalOutcomes.state ||
    seen.settled !== terminalOutcomes.settled ||
    seen.error !== null
  )
    return fail(
      terminal,
      `rows, downstream query, retained indexes, or receipt outcomes disagree after rollback`,
      { actual: seen, expected: want.final },
    )
  return { kind: `pass` }
}

const captureLifetimeStart = `the native source proposal waits behind the original hold`
const captureLifetimeFirst = `the original hold settles after native comparison`
const captureLifetimeFinal = `the replacement hold and source application settle`
type CaptureLifetimeObservation = {
  publications: Array<RollbackSourcePublication>
  rawMessages: Array<PublishedMessage>
  rawReplica: Array<Array<number>>
  view: RollbackSourceView
  downstream: Array<Array<number>>
  accepted: boolean
  applied: string
  applicationError: string | null
  freshHold: string
  optimistic: string
  indexCalls: number
}
type CaptureLifetimeExpectation = {
  before: Array<PublishedRow>
  after: Array<PublishedRow>
  view: RollbackSourceView
  applied: string
  freshHold: string
  quietKey: number | null
}

// A fresh persisting transaction can stop private preparation. The rollback
// then has its own publication, which supplies the next source before-image.
// Without a fresh hold, the rollback and source writes can coalesce. A source
// row equal to the independently published rollback owes no redundant message
// when its origin and pending flag also stay equal.
function modelCaptureLifetime(
  history: SourceComparatorHistory,
  scenario: CaptureLifetimeScenario,
): ReadonlyArray<Observation> {
  const { key, next } = history
  const prior = new Map(inputRows(history).map((row) => [row.id, row]))
  const optimistic = new Map(prior)
  optimistic.set(key, { ...prior.get(key)!, value: optimisticValue })
  const final = new Map(prior)
  final.set(key, {
    ...prior.get(key)!,
    value:
      scenario.sourceValue === `new value` ? next + 1 : prior.get(key)!.value,
  })
  final.set(key + 1, { ...prior.get(key + 1)!, value: next })
  const probes = [...queriedValues(history), earlierOptimisticValue, next + 1]
  const view = (
    base: ReadonlyMap<number, Row>,
    rows: ReadonlyMap<number, Row>,
  ): RollbackSourceView => modelPublicationView(base, rows, probes)
  const messages = (rows: ReadonlyMap<number, Row>, pending = false) =>
    [...rows.values()]
      .sort((a, b) => a.id - b.id)
      .map((row) =>
        publishedRow(
          row,
          pending && row.id === key,
          pending && row.id === key ? `local` : `remote`,
        ),
      )
  const first = scenario.reblock ? prior : final
  return [
    { checkpoint: captureLifetimeStart, value: view(prior, optimistic) },
    {
      checkpoint: captureLifetimeFirst,
      value: {
        before: messages(optimistic, true),
        after: messages(first),
        view: view(first, first),
        applied: scenario.reblock ? `pending` : `fulfilled`,
        freshHold: scenario.reblock ? `persisting` : `absent`,
        quietKey: null,
      } satisfies CaptureLifetimeExpectation,
    },
    {
      checkpoint: captureLifetimeFinal,
      value: {
        before: messages(first),
        after: messages(final),
        view: view(final, final),
        applied: `fulfilled`,
        freshHold: scenario.reblock ? `completed` : `absent`,
        quietKey:
          scenario.reblock && scenario.sourceValue === `rolled-back value`
            ? key
            : null,
      } satisfies CaptureLifetimeExpectation,
    },
  ]
}

async function driveCaptureLifetime(
  history: SourceComparatorHistory,
  scenario: CaptureLifetimeScenario,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { key, width, next } = history
  const prior = inputRows(history)
  const originalGate = createDeferred<void>()
  const freshGate = createDeferred<void>()
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const collection = createCollection<Row, number>({
    gcTime: Infinity,
    getKey: (row) => row.id,
    sync: {
      rowUpdateMode: `full`,
      sync(methods) {
        sync = methods
        sync.begin()
        for (const value of prior) sync.write({ type: `insert`, value })
        sync.commit()
        sync.markReady()
      },
    },
  })
  await withCollectionCleanup(collection, async () => {
    await collection.preload()
    const optimistic = createTransaction({
      autoCommit: false,
      mutationFn: async () => {},
    })
    optimistic.mutate(() =>
      collection.update(key, (row) => {
        row.value = optimisticValue
      }),
    )
    const original = createTransaction({
      autoCommit: false,
      mutationFn: () => originalGate.promise,
    })
    original.mutate(() =>
      collection.update(key + 2, { optimistic: false }, (row) => {
        row.marker = 1
      }),
    )
    const originalCommit = original.commit()
    let fresh: ReturnType<typeof createTransaction> | undefined
    let freshCommit: Promise<unknown> | undefined
    let armed = false
    let indexCalls = 0
    const IndexType = scenario.index === `BasicIndex` ? BasicIndex : BTreeIndex
    const indexes = [
      {
        indexType: IndexType,
        index: collection.createIndex((row) => row.value, {
          name: `callback`,
          indexType: IndexType,
          options: {
            compareFn(left: number, right: number) {
              if (armed && (left === next || right === next)) {
                armed = false
                indexCalls++
                if (scenario.reblock) {
                  fresh = createTransaction({
                    autoCommit: false,
                    mutationFn: () => freshGate.promise,
                  })
                  fresh.mutate(() =>
                    collection.update(key + 3, { optimistic: false }, (row) => {
                      row.marker = 2
                    }),
                  )
                  freshCommit = fresh.commit()
                }
                optimistic.rollback({ isSecondaryRollback: true })
              }
              return left - right
            },
          },
        }),
      },
      ...createRetainedSourceIndexes(collection, history.constructorSpelling),
    ]
    const recorder = recordSourcePublications(
      collection,
      indexes,
      [...queriedValues(history), earlierOptimisticValue, next + 1],
      width,
    )
    const downstream = createLiveQueryCollection({
      gcTime: Infinity,
      query: (query) => query.from({ row: collection }),
    })
    try {
      await downstream.preload()
      sync.begin()
      sync.write({
        type: `update`,
        value: {
          ...prior.find((row) => row.id === key)!,
          value:
            scenario.sourceValue === `new value`
              ? next + 1
              : prior.find((row) => row.id === key)!.value,
        },
      })
      sync.write({
        type: `update`,
        value: { ...prior.find((row) => row.id === key + 1)!, value: next },
      })
      const receipt = sync.commit()
      let applied = `pending`
      let applicationError: string | null = null
      void Promise.resolve(receipt).then(
        () => {
          applied = `fulfilled`
        },
        (cause: unknown) => {
          applied = `rejected`
          applicationError = String(cause)
        },
      )
      const phase = (): CaptureLifetimeObservation => ({
        ...recorder.take(),
        view: recorder.view(),
        downstream: sortedRows(downstream.values()),
        accepted: whenSyncAccepted(receipt) === true,
        applied,
        applicationError,
        freshHold: fresh?.state ?? `absent`,
        optimistic: optimistic.state,
        indexCalls,
      })
      observe(captureLifetimeStart, recorder.view())
      recorder.start()
      armed = true
      originalGate.resolve()
      await originalCommit
      // A read in the recorder must never supply the preparation premise.
      armed = false
      await Promise.resolve()
      observe(captureLifetimeFirst, phase())
      freshGate.resolve()
      await Promise.allSettled([Promise.resolve(receipt), freshCommit])
      await Promise.resolve()
      observe(captureLifetimeFinal, phase())
    } finally {
      originalGate.resolve()
      freshGate.resolve()
      recorder.stop()
      await downstream.cleanup()
      if (optimistic.state === `pending`)
        optimistic.rollback({ isSecondaryRollback: true })
      if (fresh?.state === `pending` || fresh?.state === `persisting`)
        fresh.rollback({ isSecondaryRollback: true })
    }
  })
}

function checkCaptureLifetime(
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  const fail = (
    checkpoint: string,
    difference: string,
    actual: unknown,
    want: unknown,
  ): Verdict => ({
    kind: `violation`,
    law: sourceComparatorPublicationLaw,
    checkpoint,
    difference,
    values: { actual, expected: want },
  })
  if (JSON.stringify(trace[0]) !== JSON.stringify(expected[0]))
    return fail(
      captureLifetimeStart,
      `the original hold did not retain its optimistic public rows and indexes`,
      trace[0],
      expected[0],
    )
  if (trace.length !== expected.length)
    return fail(
      captureLifetimeFinal,
      `the native capture history omitted a required observation`,
      trace,
      expected,
    )
  for (let index = 1; index < expected.length; index++) {
    const actual = trace[index]!,
      target = expected[index]!
    const seen = actual.value as CaptureLifetimeObservation
    const want = target.value as CaptureLifetimeExpectation
    let before = want.before
    for (const publication of seen.publications) {
      const { messages, ...view } = publication
      if (JSON.stringify(view) !== JSON.stringify(want.view))
        return fail(
          target.checkpoint,
          `a native reblock publication exposes partial rows, indexes or delta state`,
          publication,
          want,
        )
      const difference = sourceMessageDifference(messages, {
        before,
        after: want.after,
      })
      if (difference)
        return fail(target.checkpoint, difference, messages, {
          before,
          after: want.after,
        })
      before = want.after
    }
    const difference = sourceMessageDifference(seen.rawMessages, {
      before: want.before,
      after: want.after,
    })
    if (difference)
      return fail(target.checkpoint, difference, seen.rawMessages, want)
    if (
      want.quietKey !== null &&
      seen.rawMessages.some((message) => message.key === want.quietKey)
    )
      return fail(
        target.checkpoint,
        `an unchanged source row published a redundant update after rollback`,
        seen.rawMessages,
        want.after,
      )
    if (
      actual.checkpoint !== target.checkpoint ||
      JSON.stringify(seen.view) !== JSON.stringify(want.view) ||
      JSON.stringify(seen.rawReplica) !== JSON.stringify(want.view.rows) ||
      JSON.stringify(seen.downstream) !== JSON.stringify(want.view.rows) ||
      seen.accepted !== true ||
      seen.applied !== want.applied ||
      seen.applicationError !== null ||
      seen.freshHold !== want.freshHold ||
      seen.optimistic !== `failed` ||
      seen.indexCalls !== 1
    )
      return fail(
        target.checkpoint,
        `the native comparison, applied receipt, hold, or coherent rows differ`,
        seen,
        want,
      )
  }
  return { kind: `pass` }
}

// The independent model has two row tables: the applied source rows and the
// optimistic overlay. Index expectations are projections and fresh sorts of
// those tables. Metadata is another keyed table: last-write-wins and truncate
// clearing come from the row metadata composition contract. Its source-side
// accepted view is distinct from Collection.base while a write is held. The
// model does not simulate a queue or an index operation.
export function modelSourceComparatorPublication(
  history: SourceComparatorHistory,
): ReadonlyArray<Observation> {
  const { key, width, next, scenario } = history
  if (`captureLifetime` in scenario)
    return modelCaptureLifetime(history, scenario)
  if (`retirement` in scenario)
    return modelRetiredRawRegistration(history, scenario)
  if (`rollback` in scenario)
    return modelRollbackSourcePublication(history, scenario)
  const sameKey = scenario.mutation === `update the same key`
  const deleting = scenario.mutation === `delete a peer`
  const originalId = sameKey ? key : key + 1
  const prior = new Map(inputRows(history).map((row) => [row.id, row]))
  const original = prior.get(originalId)!
  const modified = deleting ? null : optimisticRow(original, scenario.mutation)
  const earlierChanges = earlierOptimisticChanges(history)
  const beforeComparator = (base: ReadonlyMap<number, Row>) => {
    const rows = new Map(base)
    if (earlierChanges) {
      rows.set(earlierChanges.edit.id, earlierChanges.edit)
      rows.delete(earlierChanges.remove)
      rows.set(earlierChanges.insert.id, earlierChanges.insert)
    }
    return rows
  }
  const overlay = (base: ReadonlyMap<number, Row>) => {
    const rows = beforeComparator(base)
    if (modified) rows.set(originalId, modified)
    else rows.delete(originalId)
    return rows
  }
  const modelIndexes = (rows: ReadonlyMap<number, Row>) => ({
    byValue: [...rows.values()]
      .sort((left, right) => left.value - right.value)
      .map(({ id }) => id),
    exact: queriedValues(history).map((value) =>
      [...rows.values()]
        .filter((row) => row.value === value)
        .map(({ id }) => id),
    ),
    byId: [...rows.keys()].sort((left, right) => left - right),
  })
  const snapshot = (
    base: ReadonlyMap<number, Row>,
    rows: ReadonlyMap<number, Row>,
  ) => ({
    base: sortedRows(base.values()),
    rows: sortedRows(rows.values()),
    ...modelIndexes(rows),
  })
  const proposal = new Map(prior)
  if (scenario.replacement) proposal.delete(key + width - 1)
  const sourceId = sameKey ? key : key + width
  proposal.set(sourceId, { id: sourceId, value: next, marker: 0 })
  const failed = scenario.outcome === `throws`
  const truncating = scenario.schedule.startsWith(`truncate`)
  const publishedDuringPersistence = !failed && truncating
  const accepted = failed && scenario.schedule !== `held` ? null : true
  const pendingBase = publishedDuringPersistence ? proposal : prior
  const finalBase = failed ? prior : proposal
  const metadata = metadataTables(history)
  const priorMetadata = metadataSnapshot(
    history,
    metadata.row,
    metadata.collection,
  )
  const proposedMetadata = metadataSnapshot(
    history,
    metadata.proposedRow,
    metadata.proposedCollection,
  )
  const finalMetadata = failed ? priorMetadata : proposedMetadata
  // VirtualOrigin and the optimistic-history contract give these flags from
  // authored ownership. Source callback messages must transform the previous
  // public rows into this publication, with exact before-images. We retain
  // event sequencing freedom rather than copying the runtime's diff branches.
  const activeKeys = new Set([
    ...(earlierChanges
      ? [earlierChanges.edit.id, earlierChanges.insert.id]
      : []),
    ...(modified ? [originalId] : []),
  ])
  const messageRows = (rows: ReadonlyMap<number, Row>, before: boolean) =>
    [...rows.values()]
      .sort((left, right) => left.id - right.id)
      .map((row) => {
        const pending =
          (before || publishedDuringPersistence) && activeKeys.has(row.id)
        const attributed = !before && row.id === sourceId && sameKey
        return publishedRow(
          row,
          pending,
          pending || attributed ? `local` : `remote`,
        )
      })
  const callbackObservation = {
    checkpoint: failed ? sourceCrash : sourcePublication,
    value: {
      ...snapshot(
        finalBase,
        publishedDuringPersistence || failed ? overlay(finalBase) : finalBase,
      ),
      metadata: finalMetadata,
      ...(!failed
        ? {
            messageRows: {
              before: messageRows(overlay(prior), true),
              after: messageRows(
                publishedDuringPersistence ? overlay(finalBase) : finalBase,
                false,
              ),
            },
          }
        : {}),
    },
  }
  return [
    ...(earlierChanges
      ? [
          {
            checkpoint: earlierOptimismPersists,
            value: {
              state: `persisting`,
              rows: sortedRows(beforeComparator(prior).values()),
            },
          },
        ]
      : []),
    ...(scenario.schedule === `held`
      ? [
          {
            checkpoint: `already-held sync transaction`,
            value: {
              ...snapshot(prior, prior),
              entered: false,
              accepted: true,
            },
          },
        ]
      : []),
    ...(truncating
      ? [
          {
            checkpoint: beforeRawClear,
            value: { row: rowMetadata, collection: collectionMetadata },
          },
          {
            checkpoint: `raw truncate callback`,
            value: {
              base: [],
              priorRowMetadata: null,
              proposedRowMetadata: null,
              collectionMetadata,
              metadata: metadataSnapshot(
                history,
                new Map(),
                metadata.collection,
              ),
            },
          },
        ]
      : []),
    ...(registersFromRawTruncate(scenario.schedule)
      ? [
          {
            checkpoint: `indexes return from raw truncate registration`,
            value: modelIndexes(beforeComparator(prior)),
          },
        ]
      : []),
    { checkpoint: `index compares the proposed source value`, value: true },
    {
      checkpoint: `optimistic mutation publishes from comparator`,
      value: {
        ...snapshot(prior, overlay(prior)),
        messages: [
          {
            type: deleting ? `delete` : `update`,
            key: originalId,
            value: publishedRow(
              modified ?? original,
              !deleting,
              deleting ? `remote` : `local`,
            ),
            previousValue: deleting
              ? null
              : publishedRow(original, false, `remote`),
          },
        ],
      },
    },
    {
      checkpoint: `optimistic mutation captures its original`,
      value: rowValues(original),
    },
    ...(failed || publishedDuringPersistence ? [callbackObservation] : []),
    {
      checkpoint: `comparator mutation is persisting`,
      value: {
        ...snapshot(pendingBase, overlay(pendingBase)),
        metadata: finalMetadata,
        status: failed ? `crashed` : `ready`,
        accepted,
        applied: failed
          ? `original cause`
          : publishedDuringPersistence
            ? `fulfilled`
            : `pending`,
      },
    },
    ...(!failed && !publishedDuringPersistence ? [callbackObservation] : []),
    {
      checkpoint: `comparator mutation settled`,
      value: {
        ...snapshot(finalBase, finalBase),
        metadata: finalMetadata,
        status: failed ? `crashed` : `ready`,
        accepted,
        applied: failed ? `original cause` : `fulfilled`,
        localSettled:
          scenario.settlement === `rejects`
            ? `original local cause`
            : `fulfilled`,
        localState: scenario.settlement === `rejects` ? `failed` : `completed`,
      },
    },
  ]
}

// Start the real lifecycle transition from inside the raw callback. Read the
// retained handle immediately, while the callback from the retired run remains
// on the stack. The reload's new sync run keeps the accepted replacement.
async function driveRetiredRawRegistration(
  history: SourceComparatorHistory,
  { index, retirement }: RetirementScenario,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { key, width, next } = history
  const finishCleanup = createDeferred<void>()
  let initialRun = true
  let readDuringAdapterCleanup: (() => void) | undefined
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    sync: {
      sync(methods) {
        sync = methods
        if (initialRun) {
          initialRun = false
          sync.begin()
          for (const value of inputRows(history))
            sync.write({ type: `insert`, value })
          methods.metadata?.collection.set(`run-marker`, key)
          sync.commit()
          sync.markReady()
          return () => {
            readDuringAdapterCleanup?.()
            if (retirement === `cleanup`) return finishCleanup.promise
            return undefined
          }
        }
        sync.markReady()
        return undefined
      },
    },
  })
  await withCollectionCleanup(collection, async () => {
    await collection.preload()
    let ended: Promise<void> | undefined
    let retained: BaseIndex<number> | undefined
    const base = collection.base
    const indexType = index === `BasicIndex` ? BasicIndex : BTreeIndex
    const priorRun = sync
    const readBase = () => ({
      base: [...base.keys()],
      oldRunMarker: priorRun.metadata?.collection.get(`run-marker`) ?? null,
    })
    const register = (checkpoint: string) => {
      const created = collection.createIndex((row) => row.value, { indexType })
      const { base: keys, oldRunMarker } = readBase()
      observe(checkpoint, {
        base: keys,
        index: created.takeFromStart(width + 1),
        oldRunMarker,
      })
      return created
    }
    readDuringAdapterCleanup = () => register(adapterCleanup)
    const stopHealth = collection.on(`health:change`, () => {
      if (collection.health.reloading) register(reloadAnnouncement)
    })
    const stop = collection.on(`truncate`, () => {
      observe(rawClear, readBase())
      ended =
        retirement === `cleanup` ? collection.cleanup() : collection.reload()
      retained = register(afterRetirement)
    })
    try {
      sync.begin()
      sync.truncate({ markReady: false })
      sync.write({
        type: `insert`,
        value: { id: key + width, value: next, marker: 0 },
      })
      const receipt = sync.commit()
      const applied = await Promise.resolve(receipt).then(
        () => `fulfilled`,
        (error: unknown) =>
          error instanceof Error ? error.name : String(error),
      )
      finishCleanup.resolve()
      await ended
      observe(replacementDecision, {
        base: [...base.keys()],
        index: retained?.takeFromStart(width + 1),
        status: collection.status,
        accepted: whenSyncAccepted(receipt) === true,
        applied,
      })
    } finally {
      finishCleanup.resolve()
      readDuringAdapterCleanup = undefined
      stopHealth()
      stop()
    }
  })
}

export async function driveSourceComparatorPublication(
  history: SourceComparatorHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { key, width, next, scenario } = history
  if (`captureLifetime` in scenario)
    return driveCaptureLifetime(history, scenario, observe)
  if (`retirement` in scenario)
    return driveRetiredRawRegistration(history, scenario, observe)
  if (`rollback` in scenario)
    return driveRollbackSourcePublication(history, scenario, observe)
  const sameKey = scenario.mutation === `update the same key`
  const earlierGate = createDeferred<void>()
  const localGate = createDeferred<void>()
  const prior = inputRows(history)
  const earlierChanges = earlierOptimisticChanges(history)
  const registerAtTruncate = registersFromRawTruncate(scenario.schedule)
  const truncating = scenario.schedule.startsWith(`truncate`)
  const sourceId = sameKey ? key : key + width
  const fault = new Error(`Source index comparison failed`)
  const localFault = new Error(`Comparator mutation failed`)
  const metadata = metadataTables(history)
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const collection = createCollection<Row, number>({
    getKey: (row) => row.id,
    onDelete: () => localGate.promise,
    onUpdate: () => localGate.promise,
    sync: {
      rowUpdateMode: `full`,
      sync(methods) {
        sync = methods
        sync.begin()
        for (const value of prior) sync.write({ type: `insert`, value })
        for (const [id, value] of metadata.row)
          sync.metadata?.row.set(id, value)
        for (const [name, value] of metadata.collection)
          sync.metadata?.collection.set(name, value)
        sync.commit()
        sync.markReady()
      },
    },
  })
  await withCollectionCleanup(collection, async () => {
    await collection.preload()
    const retainedBase = collection.base
    let entered = false
    let authoring = false
    let local: ReturnType<typeof collection.delete> | undefined
    const IndexType = scenario.index === `BasicIndex` ? BasicIndex : BTreeIndex
    const CompanionType = IndexType === BasicIndex ? BTreeIndex : BasicIndex
    let byValue: BaseIndex<number>
    let byId: BaseIndex<number>
    const registerIndexes = () => {
      byValue = collection.createIndex((row) => row.value, {
        indexType: IndexType,
        options: {
          compareFn(left: number, right: number) {
            if (!entered && (left === next || right === next)) {
              entered = true
              observe(`index compares the proposed source value`, true)
              authoring = true
              try {
                if (scenario.mutation === `delete a peer`)
                  local = collection.delete(key + 1)
                else
                  local = collection.update(sameKey ? key : key + 1, (row) => {
                    Object.assign(row, optimisticRow(row, scenario.mutation))
                  })
              } finally {
                authoring = false
              }
              const original = local.mutations[0]?.original
              observe(
                `optimistic mutation captures its original`,
                original && rowValues(original as Row),
              )
              if (scenario.outcome === `throws`) throw fault
            }
            return left - right
          },
        },
      })
      byId = collection.createIndex((row) => row.id, {
        indexType: CompanionType,
      })
    }
    if (!registerAtTruncate) registerIndexes()
    const base = () => sortedRows(retainedBase.values())
    const readIndexes = () => ({
      byValue: byValue.takeFromStart(width + 2),
      exact: queriedValues(history).map((value) =>
        [...byValue.equalityLookup(value)].sort((left, right) => left - right),
      ),
      byId: byId.takeFromStart(width + 2),
    })
    const snapshot = () => ({
      base: base(),
      rows: sortedRows(collection.values()),
      ...readIndexes(),
    })
    const recordRow = (
      row: Row & Partial<VirtualRowProps<number>>,
    ): PublishedRow => ({
      row: rowValues(row),
      pending: row.$hasPendingWrites!,
      origin: row.$origin!,
      key: row.$key!,
      collection: row.$collectionId === collection.id,
    })
    const recordMessages = (
      changes: ReadonlyArray<{
        type: string
        key: number
        value: Row
        previousValue?: Row
      }>,
    ): Array<PublishedMessage> =>
      changes.map(({ type, key: changedKey, value, previousValue }) => ({
        type,
        key: changedKey,
        value: recordRow(value),
        previousValue: previousValue ? recordRow(previousValue) : null,
      }))
    const readMetadata = () =>
      metadataSnapshot(
        history,
        new Map(
          Array.from({ length: width + 1 }, (_, offset) => {
            const id = key + offset
            return [id, sync.metadata?.row.get(id)]
          }),
        ),
        new Map(
          [collectionMetadataKey, nullableMetadataKey, deletedMetadataKey].map(
            (name) => [name, sync.metadata?.collection.get(name)],
          ),
        ),
      )
    let applicationArmed = false
    let publicationObserved = false
    // The callback cut matters independently of later settled reads: a
    // restoration after crash delivery cannot repair a value already read.
    const stopStatus = collection.on(`status:change`, () => {
      if (applicationArmed && collection.status === `crashed`)
        observe(sourceCrash, { ...snapshot(), metadata: readMetadata() })
    })
    const subscription = collection.subscribeChanges(
      (changes) => {
        if (authoring)
          observe(`optimistic mutation publishes from comparator`, {
            ...snapshot(),
            messages: recordMessages(changes),
          })
        if (
          applicationArmed &&
          !authoring &&
          !publicationObserved &&
          retainedBase.get(sourceId)?.value === next
        ) {
          publicationObserved = true
          observe(sourcePublication, {
            ...snapshot(),
            metadata: readMetadata(),
            messages: recordMessages(changes),
          })
        }
      },
      { includeInitialState: false },
    )
    const stopTruncate = collection.on(`truncate`, () => {
      observe(`raw truncate callback`, {
        base: base(),
        priorRowMetadata: sync.metadata?.row.get(key) ?? null,
        proposedRowMetadata: sync.metadata?.row.get(sourceId) ?? null,
        collectionMetadata:
          sync.metadata?.collection.get(collectionMetadataKey) ?? null,
        metadata: readMetadata(),
      })
      if (registerAtTruncate) {
        registerIndexes()
        observe(`indexes return from raw truncate registration`, readIndexes())
      }
    })
    let earlierResult: Promise<unknown> | undefined
    let accepted: boolean | null = false
    let applied = `pending`
    try {
      if (earlierChanges || scenario.schedule === `held`) {
        const earlier = createTransaction({
          autoCommit: false,
          mutationFn: () => earlierGate.promise,
        })
        earlier.mutate(() => {
          if (earlierChanges) {
            collection.update(earlierChanges.edit.id, (row) => {
              Object.assign(row, earlierChanges.edit)
            })
            collection.delete(earlierChanges.remove)
            collection.insert(earlierChanges.insert)
          } else {
            collection.update(key, { optimistic: false }, (row) => {
              row.marker = -1
            })
          }
        })
        earlierResult = earlier.commit().catch((error: unknown) => error)
        if (earlierChanges)
          observe(earlierOptimismPersists, {
            state: earlier.state,
            rows: sortedRows(collection.values()),
          })
      }
      if (truncating)
        observe(beforeRawClear, {
          row: sync.metadata?.row.get(key) ?? null,
          collection:
            sync.metadata?.collection.get(collectionMetadataKey) ?? null,
        })
      sync.begin()
      applicationArmed = true
      const value = { id: sourceId, value: next, marker: 0 }
      if (truncating) {
        sync.truncate({ markReady: false })
        for (const row of prior)
          if (
            row.id !== sourceId &&
            !(scenario.replacement && row.id === key + width - 1)
          )
            sync.write({ type: `insert`, value: row })
        sync.write({ type: `insert`, value })
      } else sync.write({ type: sameKey ? `update` : `insert`, value })
      sync.metadata?.row.set(sourceId, `proposed`)
      if (history.metadataMode === `row and Collection`) {
        sync.metadata?.row.set(key + 1, null)
        sync.metadata?.row.delete(key + 2)
        sync.metadata?.collection.set(
          collectionMetadataKey,
          `proposed collection metadata`,
        )
        sync.metadata?.collection.set(nullableMetadataKey, null)
        sync.metadata?.collection.delete(deletedMetadataKey)
      }
      try {
        const receipt = sync.commit()
        accepted = whenSyncAccepted(receipt) === true
        if (receipt === true) applied = `fulfilled`
        else
          void receipt.then(
            () => {
              applied = `fulfilled`
            },
            (error: unknown) => {
              applied = error === fault ? `original cause` : String(error)
            },
          )
      } catch (error) {
        accepted = null
        applied = error === fault ? `original cause` : String(error)
      }
      if (scenario.schedule === `held`)
        observe(`already-held sync transaction`, {
          ...snapshot(),
          entered,
          accepted,
        })
      if (!earlierChanges) {
        earlierGate.resolve()
        await earlierResult
      }
      await Promise.resolve()
      observe(`comparator mutation is persisting`, {
        ...snapshot(),
        metadata: readMetadata(),
        status: collection.status,
        accepted,
        applied,
      })
      if (scenario.settlement === `rejects`) localGate.reject(localFault)
      else localGate.resolve()
      const localSettled = local
        ? await local.when(`settled`).then(
            () => `fulfilled`,
            (error: unknown) =>
              error === localFault ? `original local cause` : String(error),
          )
        : `missing`
      if (earlierChanges) {
        earlierGate.resolve()
        await earlierResult
      }
      await Promise.resolve()
      observe(`comparator mutation settled`, {
        ...snapshot(),
        metadata: readMetadata(),
        status: collection.status,
        accepted,
        applied,
        localSettled,
        localState: local?.state,
      })
    } finally {
      earlierGate.resolve()
      localGate.resolve()
      subscription.unsubscribe()
      stopStatus()
      stopTruncate()
    }
  })
}

export function reachedSourceComparatorPublication(
  history: SourceComparatorHistory,
  trace: ReadonlyArray<Observation>,
) {
  const { scenario } = history
  const checkpoints = new Set(trace.map(({ checkpoint }) => checkpoint))
  if (`captureLifetime` in scenario) {
    const first = trace.find(
      ({ checkpoint }) => checkpoint === captureLifetimeFirst,
    )?.value as CaptureLifetimeObservation | undefined
    return first?.indexCalls === 1 &&
      first.optimistic === `failed` &&
      first.freshHold === (scenario.reblock ? `persisting` : `absent`) &&
      first.applied === (scenario.reblock ? `pending` : `fulfilled`)
      ? [scenario.name]
      : []
  }
  if (`retirement` in scenario)
    return checkpoints.has(adapterCleanup) &&
      (scenario.retirement === `cleanup` ||
        checkpoints.has(reloadAnnouncement)) &&
      checkpoints.has(afterRetirement)
      ? [scenario.name]
      : []
  if (`rollback` in scenario) {
    const end = trace.find(
      ({ checkpoint }) =>
        checkpoint ===
        (scenario.duringEdit ? pendingIndexEnd : rollbackSourceEnd),
    )?.value as RollbackSourceObservation | undefined
    return end?.indexCalls === 1 &&
      end.committedDuringOptimisticAction ===
        (scenario.commitAt === `before storage` ||
          scenario.commitAt === `after storage`)
      ? [scenario.name]
      : []
  }
  if (
    registersFromRawTruncate(scenario.schedule) &&
    !checkpoints.has(`indexes return from raw truncate registration`)
  )
    return []
  if (
    earlierOptimisticChanges(history) &&
    !trace.some(
      ({ checkpoint, value }) =>
        checkpoint === earlierOptimismPersists &&
        (value as { state?: string } | undefined)?.state === `persisting`,
    )
  )
    return []
  if (
    !checkpoints.has(`index compares the proposed source value`) ||
    !checkpoints.has(
      scenario.outcome === `throws` ? sourceCrash : sourcePublication,
    )
  )
    return []
  const states = [scenario.name]
  if (
    history.metadataMode === `row and Collection` &&
    (scenario.schedule === `held` ||
      scenario.schedule === `truncate with first registration`)
  )
    states.push(`${scenario.name} with row and Collection metadata`)
  const read = (checkpoint: string) =>
    (
      trace.find((entry) => entry.checkpoint === checkpoint)?.value as
        { metadata?: MetadataSnapshot } | undefined
    )?.metadata
  const published = read(sourcePublication)
  if (
    published?.row.some(([, entry]) => entry.present && entry.value === null) &&
    published.collection.some(
      ([, entry]) => entry.present && entry.value === null,
    ) &&
    published.row.some(
      ([id, entry]) => id === history.key + 2 && !entry.present,
    ) &&
    published.collection.some(
      ([key, entry]) => key === deletedMetadataKey && !entry.present,
    )
  )
    states.push(metadataStates.published)
  const crashed = read(sourceCrash)
  if (
    crashed?.row.some(
      ([id, entry]) =>
        id === history.key && entry.present && entry.value === rowMetadata,
    ) &&
    crashed.collection.some(
      ([key, entry]) =>
        key === collectionMetadataKey &&
        entry.present &&
        entry.value === collectionMetadata,
    )
  )
    states.push(metadataStates.crashed)
  if (read(rawClear)?.row.every(([, entry]) => !entry.present))
    states.push(metadataStates.cleared)
  return states
}

export function checkSourceComparatorPublication(
  history: SourceComparatorHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  if (`captureLifetime` in history.scenario)
    return checkCaptureLifetime(trace, expected)
  if (`rollback` in history.scenario)
    return checkRollbackSourcePublication(trace, expected)
  for (
    let index = 0;
    index < Math.max(trace.length, expected.length);
    index++
  ) {
    let actual = trace[index]
    let want = expected[index]
    if (
      actual?.checkpoint === sourcePublication &&
      want?.checkpoint === sourcePublication
    ) {
      const { messages, ...seen } = actual.value as Record<string, unknown> & {
        messages: Array<PublishedMessage>
      }
      const { messageRows, ...owed } = want.value as Record<string, unknown> & {
        messageRows: { before: Array<PublishedRow>; after: Array<PublishedRow> }
      }
      const difference = sourceMessageDifference(messages, messageRows)
      if (difference)
        return {
          kind: `violation`,
          law: sourceComparatorPublicationLaw,
          checkpoint: sourcePublication,
          difference,
          values: { actual: messages, expected: messageRows },
        }
      actual = { ...actual, value: seen }
      want = { ...want, value: owed }
    }
    if (JSON.stringify(actual) === JSON.stringify(want)) continue
    return {
      kind: `violation`,
      law: sourceComparatorPublicationLaw,
      checkpoint: want?.checkpoint ?? actual!.checkpoint,
      difference: `the exposed authoritative base, metadata, optimistic mutation, indexes, or applied receipt departed from the publication`,
      values: { actual, expected: want },
    }
  }
  return { kind: `pass` }
}

function sourceMessageDifference(
  messages: ReadonlyArray<PublishedMessage>,
  expected: { before: Array<PublishedRow>; after: Array<PublishedRow> },
): string | undefined {
  if (!Array.isArray(messages))
    return `the source callback omitted its change payload`
  const rows = new Map(expected.before.map((row) => [row.key, row]))
  const after = new Map(expected.after.map((row) => [row.key, row]))
  const same = (left: unknown, right: unknown) =>
    JSON.stringify(left) === JSON.stringify(right)
  for (const message of messages) {
    const previous = rows.get(message.key)
    if (message.type === `delete`) {
      if (!previous || !same(message.value, previous))
        return `a source delete does not carry its previously published row and virtual properties`
      rows.delete(message.key)
    } else if (message.type === `update`) {
      if (!previous || !same(message.previousValue, previous))
        return `a source update has a stale previousValue or virtual before-image`
      if (!same(message.value, after.get(message.key)))
        return `a source update value or virtual properties differ from the publication`
      rows.set(message.key, message.value)
    } else if (message.type === `insert`) {
      if (previous || !same(message.value, after.get(message.key)))
        return `a source insert does not carry the newly published row and virtual properties`
      rows.set(message.key, message.value)
    } else return `the source callback reported an unknown change kind`
  }
  if (
    !same(
      [...rows.values()].sort((left, right) => left.key - right.key),
      expected.after,
    )
  )
    return `source callback messages do not reproduce its complete published rows and virtual properties`
  return undefined
}

// These corruptions are bound to raw first-registration histories, so ordinary
// held writes alone cannot stand in for the RAW-I03 receiving-path proof.
export const sourceComparatorPayloadCalibrations = (
  ['row', 'pending'] as const
).map((field) => ({
  name: `rejects a source callback with corrupted ${field} after raw registration`,
  law: sourceComparatorPublicationLaw,
  history: {
    constructed:
      'BasicIndex can update a peer during truncate with first registration application when comparison returns',
  },
  corrupt: (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) => {
      if (entry.checkpoint !== sourcePublication) return entry
      const value = entry.value as { messages: Array<PublishedMessage> }
      return {
        ...entry,
        value: {
          ...value,
          messages: value.messages.map((message, index) =>
            index
              ? message
              : {
                  ...message,
                  value: {
                    ...message.value,
                    ...(field === 'pending'
                      ? { pending: !message.value.pending }
                      : {
                          row: message.value.row.map((part, position) =>
                            position === 1 ? part + 999 : part,
                          ),
                        }),
                  },
                },
          ),
        },
      }
    }),
}))

// Each new comparison branch rejects a wrong observation on a nearby control
// that is valid even before the repair. Their final row reads stay intact.
export const sourceIndexIdentityCalibrations = (
  [`name`, `sameConstructor`, `retainedHandle`] as const
).map((field) => ({
  name: `rejects a retained index with a wrong ${field}`,
  law: sourceComparatorPublicationLaw,
  history: {
    constructed: `BTreeIndex commits to an existing peer after rollback with the source key first`,
  },
  corrupt: (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) => {
      if (entry.checkpoint !== rollbackSourceStart) return entry
      const value = entry.value as RollbackSourceView
      return {
        ...entry,
        value: {
          ...value,
          indexes: value.indexes.map((reader, position) =>
            position === 2
              ? {
                  ...reader,
                  ...(field === `name`
                    ? { name: `wrong authored index` }
                    : { [field]: false }),
                }
              : reader,
          ),
        },
      }
    }),
}))

export const sourceBoundaryCalibrations = [
  ...sourceIndexIdentityCalibrations,
  {
    name: `rejects a retained index torn during an ordinary rollback publication`,
    law: sourceComparatorPublicationLaw,
    history: {
      constructed: `BTreeIndex commits to an existing peer after rollback with the source key first`,
    },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) => {
        if (entry.checkpoint !== rollbackSourceEnd) return entry
        const value = entry.value as RollbackSourceObservation
        return {
          ...entry,
          value: {
            ...value,
            publications: value.publications.map((publication, index) =>
              index
                ? publication
                : {
                    ...publication,
                    indexes: publication.indexes.map((reader, position) =>
                      position
                        ? reader
                        : {
                            ...reader,
                            byValue: [...reader.byValue, reader.byValue[0]!],
                          },
                    ),
                  },
            ),
          },
        }
      }),
  },
  {
    name: `rejects a native comparison with a corrupted virtual before-image`,
    law: sourceComparatorPublicationLaw,
    history: {
      constructed: `BasicIndex rolls back an optimistic sibling with no fresh hold and new value`,
    },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) => {
        if (entry.checkpoint !== captureLifetimeFirst) return entry
        const value = entry.value as CaptureLifetimeObservation
        return {
          ...entry,
          value: {
            ...value,
            publications: value.publications.map((publication, index) =>
              index
                ? publication
                : {
                    ...publication,
                    messages: publication.messages.map((message, position) =>
                      position
                        ? message
                        : {
                            ...message,
                            previousValue: message.previousValue
                              ? {
                                  ...message.previousValue,
                                  pending: !message.previousValue.pending,
                                }
                              : null,
                          },
                    ),
                  },
            ),
          },
        }
      }),
  },
  {
    name: `rejects a pending manual edit whose accepted source write never resumes`,
    law: sourceComparatorPublicationLaw,
    history: {
      constructed: `BasicIndex commits source from a pending optimistic edit after edit`,
    },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) =>
        entry.checkpoint === pendingIndexEnd
          ? {
              ...entry,
              value: {
                ...(entry.value as RollbackSourceObservation),
                applied: [`pending`],
              },
            }
          : entry,
      ),
  },
]
