import fc from 'fast-check'
import { DbClient, collectionOptions } from '../../src/client.js'
import { createCollection } from '../../src/collection/index.js'
import { createEffect } from '../../src/query/effect.js'
import {
  createLiveQueryCollection,
  eq,
  liveQueryCollectionOptions,
} from '../../src/query/index.js'
import { createTransaction } from '../../src/transactions.js'
import { differs, pass } from '../oracle-property.js'
import type { Collection } from '../../src/collection/index.js'
import type { Observation, Verdict } from '../oracle-property.js'

// The model, history grammar, production driver and check of
// live-query-dependency-publication-oracle.test.ts, which states the law.
// They live here, apart from the registration, so that the known-defects
// witness can run them without registering the oracle's tests.

export type Construction = (typeof constructions)[number]
export type Write = { source: `A` | `B`; key: 1 | 2; value: 0 | 1 | null }
export type History = {
  shape: `chain` | `diamond`
  inner: Construction
  joined: Construction
  transactions: Array<Array<Write>>
}

export const constructions = [
  `standalone`,
  `options`,
  `replaced-utils`,
  `client`,
] as const
const writeArb = fc.record({
  source: fc.constantFrom(`A` as const, `B` as const),
  key: fc.constantFrom(1 as const, 2 as const),
  value: fc.constantFrom(0 as const, 1 as const, null),
})
export const maxTransactions = 6
// The grammar leaves out a known defect of left and full joins: when one
// transaction deletes one source's row and sets the other source's row with
// the same key, the joined row keeps the old value (see the coverage map). A
// transaction drops a write that sets a key that the other source deletes in
// it. A delete beside an insert of the same key, which publishes correctly,
// goes too, because the grammar does not know which writes find their key.
function withoutStaleJoinPair(writes: Array<Write>): Array<Write> {
  return writes.filter(
    (write) =>
      write.value === null ||
      writes.every(
        (other) =>
          other.value !== null ||
          other.key !== write.key ||
          other.source === write.source,
      ),
  )
}
const transactionArb = fc
  .array(writeArb, { minLength: 1, maxLength: 4 })
  .map(withoutStaleJoinPair, (value) => {
    const writes = value as Array<Write>
    if (withoutStaleJoinPair(writes).length !== writes.length)
      throw new Error(
        `a transaction outside the grammar: ${JSON.stringify(value)}`,
      )
    return writes
  })
export const historyArb: fc.Arbitrary<History> = fc.record({
  shape: fc.constantFrom(`chain` as const, `diamond` as const),
  inner: fc.constantFrom(...constructions),
  joined: fc.constantFrom(...constructions),
  transactions: fc.array(transactionArb, {
    minLength: 1,
    maxLength: maxTransactions,
  }),
})

// The state in which a reader that does not wait for its dependency publishes
// twice: in a chain, a write that changes B comes before a write that changes
// A in the same transaction.
export const readerFirstStates = {
  standalone: `B written before A, inner built by createLiveQueryCollection`,
  options: `B written before A, inner built from its options`,
  'replaced-utils': `B written before A, inner built from its options with replaced utils`,
  client: `B written before A, inner built by DbClient.collection()`,
} as const

type JoinedRow = {
  aId: number | null
  aValue: number | null
  bId: number | null
  bValue: number | null
}
export type Expected = Array<{ rows: Array<JoinedRow>; changed: boolean }>

// The source rows each write leaves: a value sets the key, null deletes it.
// It reports whether the write changed the key.
function applyWrite(rows: Map<number, number>, write: Write): boolean {
  const before = rows.get(write.key)
  if (write.value === null) rows.delete(write.key)
  else rows.set(write.key, write.value)
  return before !== rows.get(write.key)
}

function fullJoin(
  a: ReadonlyMap<number, number>,
  b: ReadonlyMap<number, number>,
): Array<JoinedRow> {
  const ids = new Set([...a.keys(), ...b.keys()])
  return sortRows(
    [...ids].map((id) => ({
      aId: a.has(id) ? id : null,
      aValue: a.get(id) ?? null,
      bId: b.has(id) ? id : null,
      bValue: b.get(id) ?? null,
    })),
  )
}

function sortRows(rows: Array<JoinedRow>): Array<JoinedRow> {
  return rows
    .map((row) => [JSON.stringify(row), row] as const)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([, row]) => row)
}

// The model: replay each transaction's writes, then full join A and B.
export function model(history: History): Expected {
  const rows = { A: new Map<number, number>(), B: new Map<number, number>() }
  let previous = JSON.stringify(fullJoin(rows.A, rows.B))
  return history.transactions.map((writes) => {
    for (const write of writes) applyWrite(rows[write.source], write)
    const joined = fullJoin(rows.A, rows.B)
    const changed = JSON.stringify(joined) !== previous
    previous = JSON.stringify(joined)
    return { rows: joined, changed }
  })
}

// Reach is a predicate over the history: in a chain, some transaction holds
// a write that changes B before a write that changes A.
function readerFirst(history: History): boolean {
  if (history.shape !== `chain`) return false
  const rows = { A: new Map<number, number>(), B: new Map<number, number>() }
  return history.transactions.some((writes) => {
    let changedB = false
    let entered = false
    for (const write of writes) {
      const changed = applyWrite(rows[write.source], write)
      if (changed && write.source === `B`) changedB = true
      if (changed && write.source === `A` && changedB) entered = true
    }
    return entered
  })
}

type Row = { id: number; value: number }
let sequence = 0

function sourceCollection(name: string): Collection<Row, number> {
  return createCollection<Row, number>({
    id: `dependency-publication-${name}-${sequence++}`,
    getKey: (row) => row.id,
    sync: {
      sync: ({ begin, commit, markReady }) => {
        begin()
        commit()
        markReady()
      },
    },
  })
}

// Builds one live-query Collection on the path `construction` names. For a
// query type still generic here, TypeScript cannot choose an overload of
// `createCollection` or `collectionOptions`, so the other two paths cast to
// the standalone path's Collection type.
function liveQueryCollection(
  construction: Construction,
  client: DbClient,
  name: string,
  query: Parameters<typeof liveQueryCollectionOptions>[0][`query`],
): Collection<any, string | number> {
  const id = `dependency-publication-${name}-${sequence++}`
  if (construction === `standalone`)
    return createLiveQueryCollection({ id, query } as never)
  if (construction === `options`)
    return createCollection(liveQueryCollectionOptions({ id, query }) as never)
  if (construction === `replaced-utils`)
    return createCollection({
      ...liveQueryCollectionOptions({ id, query }),
      utils: { replaced: () => true },
    } as never)
  return client.collection(
    collectionOptions(
      id,
      () => liveQueryCollectionOptions({ id, query }) as never,
    ),
  ) as never
}

// A published row leaves out the side that a full join did not match.
type PublishedRow = Partial<Record<keyof JoinedRow, number>>
function joinedRow(value: PublishedRow): JoinedRow {
  return {
    aId: value.aId ?? null,
    aValue: value.aValue ?? null,
    bId: value.bId ?? null,
    bValue: value.bValue ?? null,
  }
}

// Rebuilds a reader's rows from its batches, and counts the batches that
// carried a change since the last checkpoint.
function batchRecorder() {
  const rows = new Map<unknown, JoinedRow>()
  let batches = 0
  return {
    record(
      changes: ReadonlyArray<{
        kind: `set` | `delete`
        key: unknown
        value: unknown
      }>,
    ) {
      if (changes.length === 0) return
      batches++
      for (const change of changes) {
        if (change.kind === `delete`) rows.delete(change.key)
        else rows.set(change.key, joinedRow(change.value as PublishedRow))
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
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  splitOpening = false,
): Promise<void> {
  if (readerFirst(history)) observe(`reach`, readerFirstStates[history.inner])
  const client = new DbClient()
  const A = sourceCollection(`A`)
  const B = sourceCollection(`B`)
  const inner = liveQueryCollection(history.inner, client, `inner-a`, (q) =>
    q.from({ a: A }).select(({ a }) => ({ id: a.id, value: a.value })),
  )
  const right =
    history.shape === `diamond`
      ? liveQueryCollection(history.inner, client, `inner-b`, (q) =>
          q.from({ b: B }).select(({ b }) => ({ id: b.id, value: b.value })),
        )
      : B
  const query = (q: any) =>
    q
      .from({ a: inner })
      .join({ b: right }, ({ a, b }: any) => eq(a.id, b.id), `full`)
      .select(({ a, b }: any) => ({
        aId: a.id,
        aValue: a.value,
        bId: b.id,
        bValue: b.value,
      }))
  const joined = liveQueryCollection(history.joined, client, `joined`, query)
  const fromCollection = batchRecorder()
  const fromEffect = batchRecorder()
  const tx = createTransaction({
    mutationFn: async () => {},
    autoCommit: false,
  })
  let subscription: ReturnType<typeof joined.subscribeChanges> | undefined
  let effect: ReturnType<typeof createEffect> | undefined
  try {
    await joined.preload()
    subscription = joined.subscribeChanges((changes) =>
      fromCollection.record(
        changes.map((change) => ({
          kind: change.type === `delete` ? `delete` : `set`,
          key: change.key,
          value: change.value,
        })),
      ),
    )
    effect = createEffect({
      query,
      onBatch: (events) =>
        fromEffect.record(
          events.map((event) => ({
            kind: event.type === `exit` ? `delete` : `set`,
            key: event.key,
            value: event.value,
          })),
        ),
    })
    // Writes turn into an insert, update, or delete from the history alone.
    const present = { A: new Set<number>(), B: new Set<number>() }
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
        })
      } else {
        source.insert({ id: write.key, value: write.value })
        present[write.source].add(write.key)
      }
    }
    for (const [index, writes] of history.transactions.entries()) {
      if (splitOpening && index === 0)
        for (const write of writes) tx.mutate(() => apply(write))
      else tx.mutate(() => writes.forEach(apply))
      observe(`transaction ${index}`, {
        collection: fromCollection.take(),
        effect: fromEffect.take(),
        rows: sortRows([...joined.values()].map(joinedRow)),
      })
    }
  } finally {
    subscription?.unsubscribe()
    await effect?.dispose()
    tx.rollback()
    await joined.cleanup()
    if (right !== B) await right.cleanup()
    await inner.cleanup()
    await A.cleanup()
    await B.cleanup()
  }
}

type Published = { batches: number; rows: Array<JoinedRow> }

export const atomicPublicationLaw = `atomic dependent publication`

// A transaction that changed the joined rows owes exactly one batch; one that
// left them unchanged owes at most one.
function owedBatches(changed: boolean, batches: number): number {
  return changed ? 1 : Math.min(batches, 1)
}

export function check(
  _history: History,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
): Verdict {
  const law = atomicPublicationLaw
  for (const [index, transaction] of expected.entries()) {
    const checkpoint = `transaction ${index}`
    const actual = trace.find((entry) => entry.checkpoint === checkpoint)
      ?.value as
      | { collection: Published; effect: Published; rows: Array<JoinedRow> }
      | undefined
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
            owedBatches(transaction.changed, actual.collection.batches),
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
            owedBatches(transaction.changed, actual.effect.batches),
            `the Effect's batches in this transaction`,
          ))
    if (verdict) return verdict
  }
  return pass
}

// Each constructed history opens with B's write before A's in a chain, on
// one path that built `inner`, then runs the generated transactions.
export const readerFirstOpening: Array<Write> = [
  { source: `B`, key: 1, value: 0 },
  { source: `A`, key: 1, value: 0 },
]
