import fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { whenSyncAccepted } from '../src/sync-receipt.js'
import { createTransaction } from '../src/transactions.js'
import { withCollectionCleanup } from './index-update-support'
import type { BaseIndex } from '../src/indexes/base-index.js'
import type { Observation, Verdict } from './oracle-config.js'
import type { SyncConfig } from '../src/types.js'

/**
 * The exposed authoritative base excludes accepted writes that have yet to
 * apply (Collection.base). A comparator can admit a valid optimistic mutation.
 * The mutation takes its original from the prior public snapshot, and its
 * callback reads that snapshot with its own optimistic change. Neither reads
 * the proposed source write. The two retained indexes reflect the row views
 * at each publication. An ordinary truncate still exposes its synchronous
 * clear before comparison and keeps its existing bypass of optimistic holds.
 * During that callback a newly registered built-in index starts with the last
 * published rows, including optimistic state while an earlier transaction
 * persists, by maintainer decision on 2026-11-30. The raw callback loses this
 * registration view when its sync run ends. Cleanup abandons its applied
 * receipt, and a reload preserves the accepted replacement.
 */
export const sourceComparatorPublicationLaw = `An optimistic mutation started by an index comparator takes its original from the public snapshot and publishes against that snapshot. Proposed source rows remain private until their indexes and rows can publish together. A raw truncate callback sees the exposed authoritative base and row metadata cleared, with Collection metadata intact. A built-in index registered there starts with the last published rows while that sync run remains active.`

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
}

interface RetirementScenario {
  name: string
  index: (typeof indexTypes)[number]
  schedule: `truncate retires the sync run`
  retirement: (typeof retirements)[number]
}

type SourceScenario = ComparatorScenario | RetirementScenario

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
  ...indexTypes.flatMap((index) =>
    retirements.map((retirement): RetirementScenario => ({
      name: `${index} registers after ${retirement} starts during the raw truncate callback`,
      index,
      schedule: `truncate retires the sync run`,
      retirement,
    })),
  ),
]

export const sourceComparatorArbitrary = fc.record({
  scenario: fc.constantFrom(...sourceComparatorCases),
  key: fc.integer({ min: 3, max: 20 }),
  width: fc.integer({ min: 4, max: 12 }),
  next: fc.integer({ min: 20, max: 50 }),
})

export interface SourceComparatorHistory {
  scenario: SourceScenario
  key: number
  width: number
  next: number
}

type Row = { id: number; value: number; marker: number }

const optimisticValue = -1
const earlierOptimisticValue = -2
const earlierOptimismPersists = `earlier optimistic transaction persists before raw truncate`
const beforeRawClear = `applied metadata before raw truncate`
const rowMetadata = `prior row metadata`
const collectionMetadataKey = `source marker`
const collectionMetadata = `prior collection metadata`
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
const sortedRows = (rows: Iterable<Row>) =>
  [...rows].sort((left, right) => left.id - right.id).map(rowValues)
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

// The independent model has two row tables: the applied source rows and the
// optimistic overlay. Index expectations are projections and fresh sorts of
// those tables. The model does not simulate a queue or an index operation.
export function modelSourceComparatorPublication(
  history: SourceComparatorHistory,
): ReadonlyArray<Observation> {
  const { key, width, next, scenario } = history
  if (`retirement` in scenario)
    return modelRetiredRawRegistration(history, scenario)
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
  const sourceId = sameKey ? key : key + width
  proposal.set(sourceId, { id: sourceId, value: next, marker: 0 })
  const failed = scenario.outcome === `throws`
  const truncating = scenario.schedule.startsWith(`truncate`)
  const publishedDuringPersistence = !failed && truncating
  const accepted = failed && scenario.schedule !== `held` ? null : true
  const pendingBase = publishedDuringPersistence ? proposal : prior
  const finalBase = failed ? prior : proposal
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
        messages: [[deleting ? `delete` : `update`, originalId]],
      },
    },
    {
      checkpoint: `optimistic mutation captures its original`,
      value: rowValues(original),
    },
    {
      checkpoint: `comparator mutation is persisting`,
      value: {
        ...snapshot(pendingBase, overlay(pendingBase)),
        status: failed ? `crashed` : `ready`,
        accepted,
        applied: failed
          ? `original cause`
          : publishedDuringPersistence
            ? `fulfilled`
            : `pending`,
      },
    },
    {
      checkpoint: `comparator mutation settled`,
      value: {
        ...snapshot(finalBase, finalBase),
        status: failed ? `crashed` : `ready`,
        accepted,
        applied: failed ? `original cause` : `fulfilled`,
        localSettled: `fulfilled`,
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
  if (`retirement` in scenario)
    return driveRetiredRawRegistration(history, scenario, observe)
  const sameKey = scenario.mutation === `update the same key`
  const earlierGate = createDeferred<void>()
  const localGate = createDeferred<void>()
  const prior = inputRows(history)
  const earlierChanges = earlierOptimisticChanges(history)
  const registerAtTruncate = registersFromRawTruncate(scenario.schedule)
  const truncating = scenario.schedule.startsWith(`truncate`)
  const sourceId = sameKey ? key : key + width
  const fault = new Error(`Source index comparison failed`)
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
        if (truncating) {
          sync.metadata?.row.set(key, rowMetadata)
          sync.metadata?.collection.set(
            collectionMetadataKey,
            collectionMetadata,
          )
        }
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
    const subscription = collection.subscribeChanges(
      (changes) => {
        if (authoring)
          observe(`optimistic mutation publishes from comparator`, {
            ...snapshot(),
            messages: changes.map(({ type, key: id }) => [type, id]),
          })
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
      const value = { id: sourceId, value: next, marker: 0 }
      if (truncating) {
        sync.truncate({ markReady: false })
        for (const row of prior)
          if (row.id !== sourceId) sync.write({ type: `insert`, value: row })
        sync.write({ type: `insert`, value })
      } else sync.write({ type: sameKey ? `update` : `insert`, value })
      sync.metadata?.row.set(sourceId, `proposed`)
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
        status: collection.status,
        accepted,
        applied,
      })
      localGate.resolve()
      const localSettled = local
        ? await local.when(`settled`).then(
            () => `fulfilled`,
            (error: unknown) => String(error),
          )
        : `missing`
      if (earlierChanges) {
        earlierGate.resolve()
        await earlierResult
      }
      await Promise.resolve()
      observe(`comparator mutation settled`, {
        ...snapshot(),
        status: collection.status,
        accepted,
        applied,
        localSettled,
      })
    } finally {
      earlierGate.resolve()
      localGate.resolve()
      subscription.unsubscribe()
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
  if (`retirement` in scenario)
    return checkpoints.has(adapterCleanup) &&
      (scenario.retirement === `cleanup` ||
        checkpoints.has(reloadAnnouncement)) &&
      checkpoints.has(afterRetirement)
      ? [scenario.name]
      : []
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
  return checkpoints.has(`index compares the proposed source value`)
    ? [scenario.name]
    : []
}

export function checkSourceComparatorPublication(
  _history: SourceComparatorHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  for (
    let index = 0;
    index < Math.max(trace.length, expected.length);
    index++
  ) {
    const actual = trace[index]
    const want = expected[index]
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
