import fc from 'fast-check'
import { DbClient, collectionOptions } from '../../src/client.js'
import { createCollection } from '../../src/collection/index.js'
import { createEffect } from '../../src/query/effect.js'
import {
  createLiveQueryCollection,
  eq,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import {
  prepareLiveQueryValue,
  resumeDeferredLiveQueryCollections,
} from '../../src/live-query-options.js'
import { createTransaction } from '../../src/transactions.js'
import { differs, pass } from '../oracle-property.js'
import type { Collection } from '../../src/collection/index.js'
import type { DeferredLiveQueryCollections } from '../../src/live-query-options.js'
import type { Observation, Verdict } from '../oracle-property.js'

export type Construction = (typeof constructions)[number]
export type DeferredStart = (typeof deferredStarts)[number]
export type Write = {
  source: `A` | `B`
  key: 1 | 2
  value: 0 | 1 | null
  payload?: 0 | 1
}
export type History = {
  shape: `chain` | `diamond`
  inner: Construction
  joined: Construction | DeferredStart
  seed: Array<Write>
  transactions: Array<Array<Write>>
}

export const constructions = [
  `standalone`,
  `options`,
  `replaced-utils`,
  `client`,
] as const
// Only descriptors bound by DbClient can defer a dependency's sync start.
export const deferredStarts = [
  `preload-in-transaction`,
  `preload-in-publication`,
] as const
const seedFields = {
  source: fc.constantFrom(`A` as const, `B` as const),
  key: fc.constantFrom(1 as const, 2 as const),
  value: fc.constantFrom(0 as const, 1 as const),
}
const writeFields = {
  ...seedFields,
  value: fc.constantFrom(0 as const, 1 as const, null),
}
const maxTransactions = 6
function transactionArb(write: fc.Arbitrary<Write>) {
  return fc.array(fc.array(write, { minLength: 1, maxLength: 4 }), {
    minLength: 1,
    maxLength: maxTransactions,
  })
}

function historyRecord(
  joined: fc.Arbitrary<History[`joined`]>,
  seedLength: number,
): fc.Arbitrary<History> {
  return fc.record({
    shape: fc.constantFrom(`chain` as const, `diamond` as const),
    inner: fc.constantFrom(...constructions),
    joined,
    seed: fc.array(fc.record(seedFields), { maxLength: seedLength }),
    transactions: transactionArb(fc.record(writeFields)),
  })
}
export const historyArb: fc.Arbitrary<History> = fc.oneof(
  {
    weight: 5,
    arbitrary: historyRecord(
      fc.constantFrom(...constructions, `preload-in-publication` as const),
      3,
    ),
  },
  {
    weight: 1,
    arbitrary: historyRecord(fc.constant(`preload-in-transaction` as const), 0),
  },
)

// A write to B can schedule the reader ahead of its dependency on A.
export const readerFirstStates = {
  standalone: `B written before A, inner built by createLiveQueryCollection`,
  options: `B written before A, inner built from its options`,
  'replaced-utils': `B written before A, inner built from its options with replaced utils`,
  client: `B written before A, inner built by DbClient.collection()`,
} as const
export const diamondReaderFirstState = `B written before A in a diamond`

export const deferredStartStates = {
  'preload-in-transaction': `a reader starts in a transaction while a live-query Collection it reads has a deferred sync start`,
  'preload-in-publication': `a reader starts in a change publication while a live-query Collection it reads has a deferred sync start`,
} as const

type Row = { id: number; value: number; payload?: number }
type JoinedRow = {
  aId: number | null
  aValue: number | null
  bId: number | null
  bValue: number | null
  aPayload: number | null
  bPayload: number | null
}
export type Expected = {
  start: Array<JoinedRow>
  transactions: Array<{ rows: Array<JoinedRow>; changed: boolean }>
}

function applyWrite(rows: Map<number, Row>, { key, value, payload }: Write) {
  const before = rows.get(key)
  if (value === null) return rows.delete(key)
  rows.set(key, { id: key, value, payload })
  return before?.value !== value || before.payload !== payload
}

function modelPair(a?: Row, b?: Row): JoinedRow {
  return {
    aId: a?.id ?? null,
    aValue: a?.value ?? null,
    bId: b?.id ?? null,
    bValue: b?.value ?? null,
    aPayload: a?.payload ?? null,
    bPayload: b?.payload ?? null,
  }
}

function sortRows(rows: Array<JoinedRow>): Array<JoinedRow> {
  return rows
    .map((row) => [JSON.stringify(row), row] as const)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([, row]) => row)
}

export const joinKinds = [`inner`, `left`, `right`, `full`] as const
export type ValueJoin = Pick<History, `seed` | `transactions`> & {
  kind: (typeof joinKinds)[number]
}
type Publication = History | ValueJoin
const payload = fc.constantFrom(0 as const, 1 as const)
export const valueJoinArb: fc.Arbitrary<ValueJoin> = fc.record({
  kind: fc.constantFrom(...joinKinds),
  seed: fc.array(fc.record({ ...seedFields, payload }), { maxLength: 4 }),
  transactions: transactionArb(fc.record({ ...writeFields, payload })),
})

// Nested readers join by ID. Direct joins can keep the same pair of IDs
// across a value change. Recompute both from the current source rows.
function joinRows(
  { A, B }: ReturnType<typeof seededRows>,
  history: Publication,
) {
  const direct = `kind` in history
  const kind = direct ? history.kind : `full`
  const field = direct ? `value` : `id`
  const rows: Array<JoinedRow> = []
  const matched = new Set<number>()
  for (const a of A.values()) {
    const count = rows.length
    for (const b of B.values()) {
      if (a[field] !== b[field]) continue
      rows.push(modelPair(a, b))
      matched.add(b.id)
    }
    if (rows.length === count && (kind === `left` || kind === `full`))
      rows.push(modelPair(a))
  }
  if (kind === `right` || kind === `full`)
    for (const b of B.values())
      if (!matched.has(b.id)) rows.push(modelPair(undefined, b))
  return sortRows(rows)
}

function seededRows(history: Publication) {
  const rows = { A: new Map<number, Row>(), B: new Map<number, Row>() }
  for (const write of history.seed) applyWrite(rows[write.source], write)
  return rows
}

// Replay the source writes and recompute only at transaction boundaries.
export function model(history: Publication): Expected {
  const rows = seededRows(history)
  const recompute = () => joinRows(rows, history)
  const start = recompute()
  let previous = JSON.stringify(start)
  const transactions = history.transactions.map((writes) => {
    for (const write of writes) applyWrite(rows[write.source], write)
    const joined = recompute()
    const changed = JSON.stringify(joined) !== previous
    previous = JSON.stringify(joined)
    return { rows: joined, changed }
  })
  return { start, transactions }
}

export const lostMatchStates = {
  A: `A changes value and loses its match in B`,
  B: `B changes value and loses its match in A`,
} as const

// A write reverted within the same transaction is not a lost-match update.
function transactionStates(history: History) {
  const rows = seededRows(history)
  const states = new Set<string>()
  for (const writes of history.transactions) {
    const before = joinRows(rows, history)
    let changedB = false
    for (const write of writes) {
      const changed = applyWrite(rows[write.source], write)
      if (changed && write.source === `B`) changedB = true
      if (changed && write.source === `A` && changedB)
        states.add(
          history.shape === `chain`
            ? readerFirstStates[history.inner]
            : diamondReaderFirstState,
        )
    }
    for (const { aId, aValue, bId, bValue } of before) {
      if (aId === null || bId === null) continue
      const a = rows.A.get(aId)
      const b = rows.B.get(bId)
      if (a && !b && a.value !== aValue) states.add(lostMatchStates.A)
      if (b && !a && b.value !== bValue) states.add(lostMatchStates.B)
    }
  }
  return states
}

let sequence = 0

function sourceCollection(
  name: string,
  rows: ReadonlyMap<number, Row>,
): Collection<Row, number> {
  return createCollection<Row, number>({
    id: `dependency-publication-${name}-${sequence++}`,
    getKey: (row) => row.id,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const value of rows.values()) write({ type: `insert`, value })
        commit()
        markReady()
      },
    },
  })
}

// The descriptor lets the client bind the same query with a deferred start.
function liveQueryCollection(
  construction: Construction,
  client: DbClient,
  name: string,
  query: Parameters<typeof liveQueryCollectionOptions>[0][`query`],
): { collection: Collection<any, string | number>; source: unknown } {
  const id = `dependency-publication-${name}-${sequence++}`
  if (construction === `standalone`)
    return built(createLiveQueryCollection({ id, query } as never))
  if (construction === `options`)
    return built(
      createCollection(liveQueryCollectionOptions({ id, query }) as never),
    )
  if (construction === `replaced-utils`)
    return built(
      createCollection({
        ...liveQueryCollectionOptions({ id, query }),
        utils: { replaced: () => true },
      } as never),
    )
  const descriptor = collectionOptions(
    id,
    () => liveQueryCollectionOptions({ id, query }) as never,
  )
  return {
    collection: client.collection(descriptor) as never,
    source: descriptor,
  }
}

function built(collection: Collection<any, any>): {
  collection: Collection<any, string | number>
  source: unknown
} {
  return { collection, source: collection }
}

function publicationTrigger() {
  let publish: (() => void) | undefined
  const trigger = createCollection<Row, number>({
    id: `dependency-publication-trigger-${sequence++}`,
    getKey: (row) => row.id,
    startSync: true,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        publish = () => {
          begin()
          write({ type: `insert`, value: { id: 1, value: 0 } })
          commit()
        }
        begin()
        commit()
        markReady()
      },
    },
  })
  return { trigger, publish: () => publish!() }
}

// The projection omits unmatched fields. Normalize them to SQL nulls.
type PublishedRow = Partial<Record<keyof JoinedRow, number>>
function joinedRow(value: PublishedRow): JoinedRow {
  return {
    aId: value.aId ?? null,
    aValue: value.aValue ?? null,
    bId: value.bId ?? null,
    bValue: value.bValue ?? null,
    aPayload: value.aPayload ?? null,
    bPayload: value.bPayload ?? null,
  }
}

function batchRecorder() {
  const rows = new Map<unknown, JoinedRow>()
  let batches = 0
  return {
    record(
      changes: ReadonlyArray<{
        type: `insert` | `enter` | `update` | `delete` | `exit`
        key: unknown
        value: unknown
      }>,
    ) {
      if (changes.length === 0) return
      batches++
      for (const { type, key, value } of changes) {
        if (type === `delete` || type === `exit`) rows.delete(key)
        else rows.set(key, joinedRow(value as PublishedRow))
      }
    },
    take() {
      const taken = { batches, rows: sortRows([...rows.values()]) }
      batches = 0
      return taken
    },
  }
}

// `splitOpening` is a mutant: it applies the first transaction's writes in
// one `mutate()` call each, as a reader that publishes per write would.
export async function driver(
  history: Publication,
  observe: (checkpoint: string, value: unknown) => void,
  splitOpening = false,
): Promise<void> {
  const direct = `kind` in history
  if (!direct)
    for (const state of transactionStates(history)) observe(`reach`, state)
  const joinedPath = direct ? `standalone` : history.joined
  const deferredStart = deferredStarts.find((path) => path === joinedPath)
  const seeded = seededRows(history)
  const client = new DbClient()
  const A = sourceCollection(`A`, seeded.A)
  const B = sourceCollection(`B`, seeded.B)
  const inner = direct
    ? built(A)
    : liveQueryCollection(history.inner, client, `inner-a`, (q) =>
        q.from({ a: A }).select(({ a }) => ({ id: a.id, value: a.value })),
      )
  const right =
    !direct && history.shape === `diamond`
      ? liveQueryCollection(history.inner, client, `inner-b`, (q) =>
          q.from({ b: B }).select(({ b }) => ({ id: b.id, value: b.value })),
        )
      : built(B)
  const joinOf = (a: unknown, b: unknown) => (q: any) =>
    q
      .from({ a })
      .join(
        { b },
        ({ a: left, b: other }: any) =>
          direct ? eq(left.value, other.value) : eq(left.id, other.id),
        direct ? history.kind : `full`,
      )
      .select(({ a: left, b: other }: any) => ({
        aId: left.id,
        aValue: left.value,
        bId: other.id,
        bValue: other.value,
        ...(direct && { aPayload: left.payload, bPayload: other.payload }),
      }))
  const query = joinOf(inner.collection, right.collection)
  const fromCollection = batchRecorder()
  const fromEffect = batchRecorder()
  const updates: Array<EffectUpdate> = []
  const tx = createTransaction({
    mutationFn: async () => {},
    autoCommit: false,
  })
  let joined: Collection<any, string | number> | undefined
  let subscription: { unsubscribe: () => void } | undefined
  let effect: ReturnType<typeof createEffect> | undefined
  const subscribe = (reader: Collection<any, string | number>) => {
    joined = reader
    subscription = reader.subscribeChanges(fromCollection.record, {
      includeInitialState: true,
    })
    effect = createEffect({
      query,
      onBatch: (events) => {
        for (const event of events) {
          if (event.type !== `update`) continue
          const previous = event.previousValue as PublishedRow | undefined
          updates.push({
            value: joinedRow(event.value as PublishedRow),
            previousValue: previous ? joinedRow(previous) : null,
          })
        }
        fromEffect.record(events)
      },
    })
  }
  const snapshot = () => ({
    collection: fromCollection.take(),
    effect: { ...fromEffect.take(), updates: updates.splice(0) },
    rows: sortRows([...joined!.values()].map(joinedRow)),
  })
  const startDeferred = () => {
    const deferred: DeferredLiveQueryCollections = new Set()
    const prepared = prepareLiveQueryValue(
      {
        id: `dependency-publication-joined-${sequence++}`,
        query: joinOf(inner.source, right.source),
      },
      client,
      deferred,
    ) as object
    if (deferred.has(inner.collection as never))
      observe(`reach`, deferredStartStates[deferredStart!])
    subscribe(
      createLiveQueryCollection({ ...prepared, startSync: true } as never),
    )
    resumeDeferredLiveQueryCollections(deferred)
  }
  const trigger =
    deferredStart === `preload-in-publication`
      ? publicationTrigger()
      : undefined
  try {
    if (deferredStart === undefined) {
      const reader = liveQueryCollection(
        joinedPath as Construction,
        client,
        `joined`,
        query,
      ).collection
      await reader.preload()
      subscribe(reader)
    }
    if (trigger) {
      const failures: Array<unknown> = []
      const listener = trigger.trigger.subscribeChanges(() => {
        try {
          if (!joined) startDeferred()
        } catch (error) {
          failures.push(error)
        }
      })
      trigger.publish()
      listener.unsubscribe()
      if (failures.length > 0) {
        observe(`start`, { thrown: String(failures[0]) })
        return
      }
      if (!joined) throw new Error(`the change publication did not run`)
    }
    if (deferredStart !== `preload-in-transaction`) observe(`start`, snapshot())
    const present = {
      A: new Set(seeded.A.keys()),
      B: new Set(seeded.B.keys()),
    }
    const apply = (write: Write) => {
      const source = write.source === `A` ? A : B
      const had = present[write.source].has(write.key)
      if (write.value === null) {
        if (had) source.delete(write.key)
        present[write.source].delete(write.key)
      } else if (had) {
        const value = write.value
        source.update(write.key, (draft) => {
          draft.value = value
          if (direct) draft.payload = write.payload
        })
      } else {
        source.insert({
          id: write.key,
          value: write.value,
          payload: write.payload,
        })
        present[write.source].add(write.key)
      }
    }
    for (const [index, writes] of history.transactions.entries()) {
      const opening =
        index === 0 && deferredStart === `preload-in-transaction`
          ? startDeferred
          : () => {}
      try {
        if (splitOpening && index === 0) {
          tx.mutate(opening)
          for (const write of writes) tx.mutate(() => apply(write))
        } else
          tx.mutate(() => {
            opening()
            writes.forEach(apply)
          })
      } catch (error) {
        observe(`transaction ${index}`, { thrown: String(error) })
        return
      }
      observe(`transaction ${index}`, snapshot())
    }
  } finally {
    subscription?.unsubscribe()
    await effect?.dispose()
    tx.rollback()
    await joined?.cleanup()
    await trigger?.trigger.cleanup()
    if (right.collection !== B) await right.collection.cleanup()
    if (!direct) await inner.collection.cleanup()
    await A.cleanup()
    await B.cleanup()
  }
}

type Published = { batches: number; rows: Array<JoinedRow> }

export const atomicPublicationLaw = `atomic dependent publication`

function owed(changed: boolean | undefined, batches: number): number | string {
  if (changed === undefined || (!changed && batches <= 1)) return batches
  return changed ? 1 : `at most 1`
}

type EffectUpdate = { value: JoinedRow; previousValue: JoinedRow | null }
export type Reading =
  | {
      collection: Published
      effect: Published & { updates: Array<EffectUpdate> }
      rows: Array<JoinedRow>
    }
  | { thrown: string }

const thrownDifference = `a throw from the reader's start or the transaction`

// Startup checks the rows only. Each mutate() also owes one batch per
// reader if the rows changed, and at most one otherwise.
export function check(
  history: Publication,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
): Verdict {
  const law = atomicPublicationLaw
  const start = { rows: expected.start, changed: undefined }
  const snapshots = [start, ...expected.transactions]
  const deferred =
    `joined` in history && history.joined === `preload-in-transaction`
  let before = expected.start
  for (const [index, transaction] of snapshots.entries()) {
    if (deferred && index === 0) continue
    const checkpoint = index === 0 ? `start` : `transaction ${index - 1}`
    const actual = trace.find((entry) => entry.checkpoint === checkpoint)
      ?.value as Reading | undefined
    if (actual !== undefined && `thrown` in actual)
      return (
        differs(checkpoint, law, actual.thrown, `no throw`, thrownDifference) ??
        pass
      )
    const verdict =
      actual === undefined
        ? differs(
            checkpoint,
            law,
            undefined,
            transaction.rows,
            `the checkpoint is missing`,
          )
        : (differs(
            checkpoint,
            law,
            actual.rows,
            transaction.rows,
            `the joined rows`,
          ) ??
          differs(
            checkpoint,
            law,
            actual.collection.rows,
            transaction.rows,
            `the rows rebuilt from the subscriber's batches`,
          ) ??
          differs(
            checkpoint,
            law,
            actual.collection.batches,
            owed(transaction.changed, actual.collection.batches),
            `the subscriber's batches in this transaction`,
          ) ??
          differs(
            checkpoint,
            law,
            actual.effect.rows,
            transaction.rows,
            `the rows rebuilt from the Effect's batches`,
          ) ??
          differs(
            checkpoint,
            law,
            actual.effect.batches,
            owed(transaction.changed, actual.effect.batches),
            `the Effect's batches in this transaction`,
          ))
    if (verdict) return verdict
    // A pair keeps its identity when both join values move.
    if (`kind` in history && actual && transaction.changed !== undefined) {
      for (const { value, previousValue } of actual.effect.updates) {
        const old = before.find(
          (row) => row.aId === value.aId && row.bId === value.bId,
        )
        const mismatch = differs(
          checkpoint,
          law,
          previousValue,
          old,
          `the Effect's previousValue`,
        )
        if (mismatch) return mismatch
      }
    }
    before = transaction.rows
  }
  return pass
}

function prepend(history: Publication, ...opening: Array<Array<Write>>) {
  return [...opening, ...history.transactions].slice(0, maxTransactions)
}

const readerFirstOpening: Array<Write> = [
  { source: `B`, key: 1, value: 0 },
  { source: `A`, key: 1, value: 0 },
]
export function withReaderFirstOpening(generated: History): History {
  return {
    ...generated,
    seed: generated.seed.filter((write) => write.key !== 1),
    transactions: prepend(generated, readerFirstOpening),
  }
}

// Keep both write orders and the generated suffix.
function loseMatch(history: Publication, update: Write, peer: Write) {
  const remove: Write = { ...peer, value: null }
  return history.transactions[0]?.[0]?.source === update.source
    ? [update, remove]
    : [remove, update]
}

export function withLostMatch(
  history: History,
  side: Write[`source`],
): History {
  const a: Write = { source: `A`, key: 2, value: 0 }
  const b: Write = { ...a, source: `B` }
  const update: Write = { ...a, source: side, value: 1 }
  const change = loseMatch(history, update, side === `A` ? b : a)
  return {
    ...history,
    seed: history.seed.filter((write) => write.key !== 2),
    transactions: prepend(history, [a, b], change),
  }
}

function member(history: ValueJoin, source: Write[`source`]): Write {
  const value = history.seed[0]?.value ?? 0
  return { source, key: 1, value, payload: 0 }
}

export function withMovingPair(
  history: ValueJoin,
  kind: ValueJoin[`kind`],
  insertFirst: boolean,
): ValueJoin {
  const a = member(history, `A`)
  const seed = [a, member(history, `B`)]
  const value = a.value === 0 ? 1 : 0
  const move = seed.map((row): Write => ({ ...row, value }))
  const insert: Write = { source: `A`, key: 2, value, payload: 1 }
  const change = insertFirst ? [insert, ...move] : [...move, insert]
  return { kind, seed, transactions: prepend(history, change) }
}

export function withLostSiblingMatch(
  history: ValueJoin,
  kind: ValueJoin[`kind`],
  side: Write[`source`],
): ValueJoin {
  const first = member(history, side)
  const peer = member(history, side === `A` ? `B` : `A`)
  const change = loseMatch(history, { ...first, payload: 1 }, peer)
  return {
    kind,
    seed: [first, { ...first, key: 2 }, peer],
    transactions: prepend(history, change),
  }
}
