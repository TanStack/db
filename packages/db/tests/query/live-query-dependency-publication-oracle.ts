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
import { CollectionConfigBuilder } from '../../src/query/live/collection-config-builder.js'
import { transactionScopedScheduler } from '../../src/scheduler.js'
import { createTransaction } from '../../src/transactions.js'
import { differs, pass } from '../oracle-property.js'
import type { Collection } from '../../src/collection/index.js'
import type { DeferredLiveQueryCollections } from '../../src/live-query-options.js'
import type { Observation, Verdict } from '../oracle-property.js'

// The model, history grammar, production driver and check of
// live-query-dependency-publication-oracle.test.ts, which states the law.
// They live here, apart from the registration, so that the known-defects
// witness can run them without registering the oracle's tests.

export type Construction = (typeof constructions)[number]
export type DeferredStart = (typeof deferredStarts)[number]
export type Write = { source: `A` | `B`; key: 1 | 2; value: 0 | 1 | null }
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
const writeArb = fc.record({
  source: fc.constantFrom(`A` as const, `B` as const),
  key: fc.constantFrom(1 as const, 2 as const),
  value: fc.constantFrom(0 as const, 1 as const, null),
})
const seedWriteArb = fc.record({
  source: fc.constantFrom(`A` as const, `B` as const),
  key: fc.constantFrom(1 as const, 2 as const),
  value: fc.constantFrom(0 as const, 1 as const),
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

type JoinedRow = {
  aId: number | null
  aValue: number | null
  bId: number | null
  bValue: number | null
}
export type Expected = {
  start: Array<JoinedRow>
  transactions: Array<{ rows: Array<JoinedRow>; changed: boolean }>
}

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

function seededRows(history: History) {
  const rows = { A: new Map<number, number>(), B: new Map<number, number>() }
  for (const write of history.seed) applyWrite(rows[write.source], write)
  return rows
}

// The model: start from the seed, replay each transaction's writes, then full
// join A and B.
export function model(history: History): Expected {
  const rows = seededRows(history)
  const start = fullJoin(rows.A, rows.B)
  let previous = JSON.stringify(start)
  const transactions = history.transactions.map((writes) => {
    for (const write of writes) applyWrite(rows[write.source], write)
    const joined = fullJoin(rows.A, rows.B)
    const changed = JSON.stringify(joined) !== previous
    previous = JSON.stringify(joined)
    return { rows: joined, changed }
  })
  return { start, transactions }
}

// Reach is a predicate over the history: some transaction holds a write that
// changes B before a write that changes A.
function readerFirst(history: History): boolean {
  const rows = seededRows(history)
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

function sourceCollection(
  name: string,
  rows: ReadonlyMap<number, number>,
): Collection<Row, number> {
  return createCollection<Row, number>({
    id: `dependency-publication-${name}-${sequence++}`,
    getKey: (row) => row.id,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const [id, value] of rows)
          write({ type: `insert`, value: { id, value } })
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

// The work bound's observation. A scheduled turn is one call of a job's run
// function by the transaction-scoped scheduler, at once outside a scheduling
// context or at its flush. A graph run is a call of a live-query builder's
// `maybeRunGraph` that is not nested in another call of the same builder's:
// a nested call, from a loader that writes synchronously, returns without
// running the graph. The recorder counts the graph runs of each builder in
// each of its turns and keeps the largest count. It wraps both methods for
// one history and restores them at the end. These are internal seams: no
// public observation counts graph runs, and the bound is about work, not
// about what a reader publishes.
function graphRunRecorder() {
  const schedule = transactionScopedScheduler.schedule
  const runGraph = Object.getOwnPropertyDescriptor(
    CollectionConfigBuilder.prototype,
    `maybeRunGraph`,
  )!.value as (this: object) => void
  const openTurns = new Map<unknown, { runs: number }>()
  const depth = new Map<object, number>()
  let most = 0
  transactionScopedScheduler.schedule = function (options) {
    const turnOf = options.run
    return schedule.call(this, {
      ...options,
      run: () => {
        const outer = openTurns.get(options.jobId)
        const turn = { runs: 0 }
        openTurns.set(options.jobId, turn)
        try {
          turnOf()
        } finally {
          most = Math.max(most, turn.runs)
          if (outer) openTurns.set(options.jobId, outer)
          else openTurns.delete(options.jobId)
        }
      },
    })
  }
  CollectionConfigBuilder.prototype.maybeRunGraph = function (this: object) {
    const nested = depth.get(this) ?? 0
    const turn = openTurns.get(this)
    if (nested === 0 && turn) turn.runs++
    depth.set(this, nested + 1)
    try {
      runGraph.call(this)
    } finally {
      depth.set(this, nested)
    }
  }
  return {
    take() {
      transactionScopedScheduler.schedule = schedule
      CollectionConfigBuilder.prototype.maybeRunGraph = runGraph
      return { mostGraphRunsInOneTurn: most }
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
  if (readerFirst(history))
    observe(
      `reach`,
      history.shape === `chain`
        ? readerFirstStates[history.inner]
        : diamondReaderFirstState,
    )
  const deferredStart = deferredStarts.find((path) => path === history.joined)
  const graphRuns = graphRunRecorder()
  try {
    await runDriver(history, observe, splitOpening, deferredStart)
  } finally {
    // Cleanup work counts too; the observation follows every other one.
    observe(`graph runs`, graphRuns.take())
  }
}

async function runDriver(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  splitOpening: boolean,
  deferredStart: DeferredStart | undefined,
): Promise<void> {
  const seeded = seededRows(history)
  const client = new DbClient()
  const A = sourceCollection(`A`, seeded.A)
  const B = sourceCollection(`B`, seeded.B)
  const inner = liveQueryCollection(history.inner, client, `inner-a`, (q) =>
    q.from({ a: A }).select(({ a }) => ({ id: a.id, value: a.value })),
  )
  const right =
    history.shape === `diamond`
      ? liveQueryCollection(history.inner, client, `inner-b`, (q) =>
          q.from({ b: B }).select(({ b }) => ({ id: b.id, value: b.value })),
        )
      : built(B)
  const joinOf = (a: unknown, b: unknown) => (q: any) =>
    q
      .from({ a })
      .join(
        { b },
        ({ a: left, b: other }: any) => eq(left.id, other.id),
        `full`,
      )
      .select(({ a: left, b: other }: any) => ({
        aId: left.id,
        aValue: left.value,
        bId: other.id,
        bValue: other.value,
      }))
  const query = joinOf(inner.collection, right.collection)
  const fromCollection = batchRecorder()
  const fromEffect = batchRecorder()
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
      onBatch: (events) =>
        fromEffect.record(
          events.map((event) => ({
            kind: event.type === `exit` ? `delete` : `set`,
            key: event.key,
            value: event.value,
          })),
        ),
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
        history.joined as Construction,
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
        effect: fromEffect.take(),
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
        })
      } else {
        source.insert({ id: write.key, value: write.value })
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
        effect: fromEffect.take(),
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
    await inner.collection.cleanup()
    await A.cleanup()
    await B.cleanup()
  }
}

type Published = { batches: number; rows: Array<JoinedRow> }

export const atomicPublicationLaw = `atomic dependent publication`
// Maintainer decision 2026-12-18: scheduling order and counts stay unjudged
// except this bound.
export const graphRunWorkLaw = `a scheduled turn runs the graph at most once`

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

type Reading =
  | { collection: Published; effect: Published; rows: Array<JoinedRow> }
  | { thrown: string }

const thrownDifference = `a throw from the reader's start or the transaction`

// When the readers have started, before the transactions, their rows equal
// the join of the seed. How many batches carry those rows is not part of the
// law. A reader that starts in the first transaction has no such checkpoint.
function checkStart(
  history: History,
  trace: ReadonlyArray<Observation>,
  start: Array<JoinedRow>,
): Verdict | undefined {
  if (history.joined === `preload-in-transaction`) return undefined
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
  history: History,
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
  }
  return checkGraphRuns(trace) ?? pass
}

// Over the whole history, from the readers' start to their cleanup, no
// scheduled turn ran one builder's graph more than once. A turn that ran it
// no time is allowed: a job whose sync run ended, or whose run function a
// later schedule replaced, does nothing.
function checkGraphRuns(
  trace: ReadonlyArray<Observation>,
): Verdict | undefined {
  const actual = trace.find((entry) => entry.checkpoint === `graph runs`)
    ?.value as { mostGraphRunsInOneTurn: number } | undefined
  if (actual === undefined)
    return differs(
      `graph runs`,
      graphRunWorkLaw,
      undefined,
      `a count`,
      `the checkpoint is missing`,
    )
  const most = actual.mostGraphRunsInOneTurn
  return differs(
    `graph runs`,
    graphRunWorkLaw,
    most,
    most <= 1 ? most : `at most 1`,
    `the graph runs in one scheduled turn`,
  )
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
