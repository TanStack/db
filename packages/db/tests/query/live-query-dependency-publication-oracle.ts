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

// The model, history grammar, production driver and check of
// live-query-dependency-publication-oracle.test.ts, which states the law.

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
  // The rows A and B hold when their sync runs start, as writes that set a
  // key. A later write of the same key wins.
  seed: Array<Write>
  transactions: Array<Array<Write>>
}

export const constructions = [
  `standalone`,
  `options`,
  `replaced-utils`,
  `client`,
] as const
// Two more paths build the joined reader as `DbClient.preloadLiveQuery()` and
// a framework render do, inside a scheduling context: the first
// transaction's `mutate()` callback, or a change publication of another
// Collection before the transactions. The client defers the sync start of
// each Collection that it binds from a descriptor, starts the reader, and
// then resumes those sync starts. On these paths the client's binding
// builds the reader with `createLiveQueryCollection`, so the reader's own
// construction is that one.
export const deferredStarts = [
  `preload-in-transaction`,
  `preload-in-publication`,
] as const
const identityFields = {
  source: fc.constantFrom(`A` as const, `B` as const),
  key: fc.constantFrom(1 as const, 2 as const),
}
const seedFields = {
  ...identityFields,
  value: fc.constantFrom(0 as const, 1 as const),
}
const writeFields = {
  ...identityFields,
  value: fc.constantFrom(0 as const, 1 as const, null),
}
const seedWriteArb = fc.record(seedFields)
const writeArb = fc.record(writeFields)
export const maxTransactions = 6
const transactionArb = fc.array(writeArb, { minLength: 1, maxLength: 4 })
function historyRecord(
  joined: fc.Arbitrary<History[`joined`]>,
  seedLength: number,
): fc.Arbitrary<History> {
  return fc.record({
    shape: fc.constantFrom(`chain` as const, `diamond` as const),
    inner: fc.constantFrom(...constructions),
    joined,
    seed: fc.array(seedWriteArb, { maxLength: seedLength }),
    transactions: fc.array(transactionArb, {
      minLength: 1,
      maxLength: maxTransactions,
    }),
  })
}
// A reader that starts inside the first transaction starts over empty
// source Collections. Over existing rows it owes the rows when it was
// created, then one batch for the transaction, as outside a transaction. A
// subscriber skips the first of those (#2547), and the model counts every
// batch inside the first transaction toward it.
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

// The state in which a reader that does not wait for its dependency publishes
// twice: a write that changes B comes before a write that changes A in the
// same transaction. In a chain, B is the reader's direct source; in a
// diamond, the second live-query Collection reads it.
export const readerFirstStates = {
  standalone: `B written before A, inner built by createLiveQueryCollection`,
  options: `B written before A, inner built from its options`,
  'replaced-utils': `B written before A, inner built from its options with replaced utils`,
  client: `B written before A, inner built by DbClient.collection()`,
} as const
export const diamondReaderFirstState = `B written before A in a diamond`

// The state in which a reader that schedules every dependency's graph run
// calls one that has no sync run: the reader starts in a scheduling context
// while the client holds back the sync start of `inner`, which only a
// descriptor that the client binds allows.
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

// The source rows each write leaves: a value sets the key, null deletes it.
// It reports whether the write changed the key.
function applyWrite(rows: Map<number, Row>, write: Write): boolean {
  const before = rows.get(write.key)
  if (write.value === null) rows.delete(write.key)
  else
    rows.set(write.key, {
      id: write.key,
      value: write.value,
      payload: write.payload,
    })
  const after = rows.get(write.key)
  return before?.value !== after?.value || before?.payload !== after?.payload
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

function fullJoin(
  a: ReadonlyMap<number, Row>,
  b: ReadonlyMap<number, Row>,
): Array<JoinedRow> {
  const ids = new Set([...a.keys(), ...b.keys()])
  return sortRows([...ids].map((id) => modelPair(a.get(id), b.get(id))))
}

function sortRows(rows: Array<JoinedRow>): Array<JoinedRow> {
  return rows
    .map((row) => [JSON.stringify(row), row] as const)
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([, row]) => row)
}

// A direct join can keep its source IDs while the join field changes.
// The existing nested histories still join by ID.
export const joinKinds = [`inner`, `left`, `right`, `full`] as const
export type ValueJoin = Pick<History, `seed` | `transactions`> & {
  kind: (typeof joinKinds)[number]
}
type Publication = History | ValueJoin
const payload = fc.constantFrom(0 as const, 1 as const)
export const valueJoinArb: fc.Arbitrary<ValueJoin> = fc.record({
  kind: fc.constantFrom(...joinKinds),
  seed: fc.array(fc.record({ ...seedFields, payload }), { maxLength: 4 }),
  transactions: fc.array(
    fc.array(fc.record({ ...writeFields, payload }), {
      minLength: 1,
      maxLength: 4,
    }),
    {
      minLength: 1,
      maxLength: maxTransactions,
    },
  ),
})

// Recompute the SQL join from the two current maps. A row can match
// several peers. Preserve each unmatched row once on a retained side.
function joinByValue(
  a: ReadonlyMap<number, Row>,
  b: ReadonlyMap<number, Row>,
  kind: ValueJoin[`kind`],
) {
  const rows: Array<JoinedRow> = []
  const matched = new Set<number>()
  for (const left of a.values()) {
    const count = rows.length
    for (const right of b.values()) {
      if (left.value !== right.value) continue
      rows.push(modelPair(left, right))
      matched.add(right.id)
    }
    if (rows.length === count && (kind === `left` || kind === `full`))
      rows.push(modelPair(left))
  }
  if (kind === `right` || kind === `full`)
    for (const right of b.values())
      if (!matched.has(right.id)) rows.push(modelPair(undefined, right))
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
  const recompute = () =>
    `kind` in history
      ? joinByValue(rows.A, rows.B, history.kind)
      : fullJoin(rows.A, rows.B)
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

// Compare the two sources at transaction boundaries. An insert beside a
// delete, or a write that restores the old value, does not enter this state.
function transactionStates(history: History) {
  const rows = seededRows(history)
  const states = new Set<string>()
  for (const writes of history.transactions) {
    const before = fullJoin(rows.A, rows.B)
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
      if (
        !rows.B.has(bId) &&
        rows.A.has(aId) &&
        rows.A.get(aId)?.value !== aValue
      )
        states.add(lostMatchStates.A)
      if (
        !rows.A.has(aId) &&
        rows.B.has(bId) &&
        rows.B.get(bId)?.value !== bValue
      )
        states.add(lostMatchStates.B)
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

// Builds one live-query Collection on the path `construction` names. For a
// query type still generic here, TypeScript cannot choose an overload of
// `createCollection` or `collectionOptions`, so the other two paths cast to
// the standalone path's Collection type.
// The `DbClient` path also returns its descriptor: a query that the client
// binds reads it, so the client can defer its sync start.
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

// Another Collection whose sync writes one row on demand, so that a change
// publication can run the reader's start.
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

// A published row leaves out the side that a full join did not match.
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
      // A callback with no changes shows the reader's consumer no row, so it
      // is not a change batch of this law (a declared abstraction).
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
  const takeEffect = () => ({
    ...fromEffect.take(),
    updates: updates.splice(0),
  })
  const tx = createTransaction({
    mutationFn: async () => {},
    autoCommit: false,
  })
  let joined: Collection<any, string | number> | undefined
  let subscription: { unsubscribe: () => void } | undefined
  let effect: ReturnType<typeof createEffect> | undefined
  const subscribe = (reader: Collection<any, string | number>) => {
    joined = reader
    subscription = reader.subscribeChanges(
      (changes) =>
        fromCollection.record(
          changes.map((change) => ({
            kind: change.type === `delete` ? `delete` : `set`,
            key: change.key,
            value: change.value,
          })),
        ),
      { includeInitialState: true },
    )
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
        fromEffect.record(
          events.map((event) => ({
            kind: event.type === `exit` ? `delete` : `set`,
            key: event.key,
            value: event.value,
          })),
        )
      },
    })
  }
  // The client's path: bind the query, deferring the sync start of each
  // Collection it binds from a descriptor, start the reader, then resume.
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
    // Reach is measured: the client deferred the sync start of `inner`.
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
      // A start that throws is an observation the check judges.
      if (failures.length > 0) {
        observe(`start`, { thrown: String(failures[0]) })
        return
      }
      if (!joined) throw new Error(`the change publication did not run`)
    }
    if (deferredStart !== `preload-in-transaction`)
      observe(`start`, {
        collection: fromCollection.take(),
        effect: takeEffect(),
        rows: sortRows([...joined!.values()].map(joinedRow)),
      })
    // Writes turn into an insert, update, or delete from the history alone.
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
      observe(`transaction ${index}`, {
        collection: fromCollection.take(),
        effect: takeEffect(),
        rows: sortRows([...joined!.values()].map(joinedRow)),
      })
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

// A transaction that changed the joined rows owes exactly one batch; one that
// left them unchanged owes at most one.
function batchesOwed(changed: boolean, batches: number): boolean {
  return changed ? batches === 1 : batches <= 1
}
// The expected value a failure reports: the count itself when it is owed.
function owed(changed: boolean, batches: number): number | string {
  if (batchesOwed(changed, batches)) return batches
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

// When the readers have started, before the transactions, their rows equal
// the join of the seed. How many batches carry those rows is not part of the
// law. A reader that starts in the first transaction has no such checkpoint.
function checkStart(
  history: Publication,
  trace: ReadonlyArray<Observation>,
  start: Array<JoinedRow>,
): Verdict | undefined {
  if (!(`kind` in history) && history.joined === `preload-in-transaction`)
    return undefined
  const law = atomicPublicationLaw
  const actual = trace.find((entry) => entry.checkpoint === `start`)?.value as
    Reading | undefined
  if (actual === undefined)
    return differs(`start`, law, undefined, start, `the checkpoint is missing`)
  if (`thrown` in actual)
    return differs(`start`, law, actual.thrown, `no throw`, thrownDifference)
  return (
    differs(`start`, law, actual.rows, start, `the joined rows`) ??
    differs(
      `start`,
      law,
      actual.collection.rows,
      start,
      `the rows rebuilt from the subscriber's batches`,
    ) ??
    differs(
      `start`,
      law,
      actual.effect.rows,
      start,
      `the rows rebuilt from the Effect's batches`,
    )
  )
}

export function check(
  history: Publication,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
): Verdict {
  const law = atomicPublicationLaw
  const started = checkStart(history, trace, expected.start)
  if (started) return started
  for (const [index, transaction] of expected.transactions.entries()) {
    const checkpoint = `transaction ${index}`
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
    // Unordered Effects can also update an equal projection. Compare each
    // reported previousValue to the same pair in the preceding snapshot.
    if (`kind` in history && actual) {
      const before =
        index === 0 ? expected.start : expected.transactions[index - 1]!.rows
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
  }
  return pass
}

// Each reader-first constructed history opens with B's write before A's, then
// runs the generated transactions. It keeps the generated seed but key 1, so
// both writes change their source.
export const readerFirstOpening: Array<Write> = [
  { source: `B`, key: 1, value: 0 },
  { source: `A`, key: 1, value: 0 },
]
export function withReaderFirstOpening(generated: History): History {
  return {
    ...generated,
    seed: generated.seed.filter((write) => write.key !== 1),
    transactions: [readerFirstOpening, ...generated.transactions].slice(
      0,
      maxTransactions,
    ),
  }
}

// Start with a matched pair. On the next turn the surviving row changes
// while the other disappears. Keep the generated reader and later writes.
export function withLostMatch(
  generated: History,
  updated: Write[`source`],
): History {
  const key = 2
  const pair: Array<Write> = [
    { source: `A`, key, value: 0 },
    { source: `B`, key, value: 0 },
  ]
  const update: Write = { source: updated, key, value: 1 }
  const remove: Write = {
    source: updated === `A` ? `B` : `A`,
    key,
    value: null,
  }
  const change =
    generated.transactions[0]?.[0]?.source === updated
      ? [update, remove]
      : [remove, update]
  return {
    ...generated,
    seed: generated.seed.filter((write) => write.key !== key),
    transactions: [pair, change, ...generated.transactions].slice(
      0,
      maxTransactions,
    ),
  }
}

// Keep the generated suffix and vary the starting value. A second A row
// enters the destination before or after the original pair moves there.
export function withMovingPair(
  generated: ValueJoin,
  kind: ValueJoin[`kind`],
  insertFirst: boolean,
): ValueJoin {
  const from = generated.seed[0]?.value ?? 0
  const to = from === 0 ? 1 : 0
  const seed: Array<Write> = [
    { source: `A`, key: 1, value: from, payload: 0 },
    { source: `B`, key: 1, value: from, payload: 0 },
  ]
  const move: Array<Write> = seed.map((write) => ({ ...write, value: to }))
  const insert: Write = { source: `A`, key: 2, value: to, payload: 1 }
  return {
    kind,
    seed,
    transactions: [
      insertFirst ? [insert, ...move] : [...move, insert],
      ...generated.transactions,
    ].slice(0, maxTransactions),
  }
}

// Two rows share their last match. Only one changes its non-join field
// when that match disappears. Both must survive, with their final payloads.
export function withLostSiblingMatch(
  generated: ValueJoin,
  kind: ValueJoin[`kind`],
  side: Write[`source`],
): ValueJoin {
  const value = generated.seed[0]?.value ?? 0
  const first: Write = { source: side, key: 1, value, payload: 0 }
  const peer: Write = { ...first, source: side === `A` ? `B` : `A` }
  const update: Write = { ...first, payload: 1 }
  const remove: Write = { ...peer, value: null }
  const change =
    generated.transactions[0]?.[0]?.source === side
      ? [update, remove]
      : [remove, update]
  return {
    kind,
    seed: [first, { ...first, key: 2 }, peer],
    transactions: [change, ...generated.transactions].slice(0, maxTransactions),
  }
}
