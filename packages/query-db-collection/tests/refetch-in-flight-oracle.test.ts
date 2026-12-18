/**
 * This oracle owns the promise that `collection.utils.refetch()` of an eager
 * Query Collection treats a fetch already in flight as Query Core does,
 * checked on the Collection's rows when each refetch resolves. It owns
 * `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * backend.push(row); await collection.utils.refetch() // → collection.has(row.id), when the Query has data
 * backend.push(row); await collection.utils.refetch() // → the first fetch's rows, without row, when the first fetch is in flight
 * ```
 *
 * Why does the second line miss the row? Query Core restarts a fetch in
 * flight only when its Query already has data; a Query still waiting for
 * its first data returns the fetch in flight to every caller. That fetch
 * read the backend before the write, so a refetch made during a
 * Collection's first load resolves with rows from before the call, and the
 * row arrives with the next fetch. An adapter that restarted the first
 * fetch instead would show the row sooner, at the price of a second
 * backend request, and would no longer behave as a Query observer does.
 *
 * The parts: the backend, a list of rows that only grows; the fetch, a
 * `queryFn` call that reads the backend when it starts and returns that
 * snapshot, either at once or only when the history delivers it; the first
 * data, the moment the Query first holds a result; and the call, the point
 * where `refetch()` is invoked.
 *
 * The law: for every history of backend writes, `refetch()` calls and
 * fetch deliveries on an eager Query Collection, each `refetch()` resolves;
 * a call made once the Query has data starts a new fetch, so the Collection
 * then holds every row the backend held at the call; a call made while the
 * first fetch is in flight joins it, so the Collection then holds that
 * fetch's rows; and the Collection never holds a row the backend has not
 * held. Authority: Query Core's `Query.fetch` (an in-flight fetch restarts
 * only when the Query has data and `cancelRefetch`, which
 * `QueryObserver.refetch()` sets by default; otherwise the call returns the
 * fetch in flight); Decision by Kyle Mathews (GitHub KyleAMathews),
 * 2026-12-17: Query Collection's `refetch()` follows Query Core here; and
 * the cold-refetch law in ownership-settlement.oracle.test.ts, where a
 * refetch during a cold start joins the first request.
 *
 * The model reads only the history. With held fetches, a call before the
 * first delivery joins the first fetch, and a later call is fresh. With
 * fetches that answer at once, a call before the event loop first goes idle
 * may land just before or just after the first data, so both outcomes are
 * allowed there. The histories are generated sequences of writes, calls,
 * deliveries (each followed by an idle event loop), one-microtask pauses,
 * and settles. Constructed histories call `refetch()` after a write while
 * the first fetch is held, while a later fetch is held (where Query Core
 * restarts it), and while the first fetch is answering at once, one to four
 * microtasks after it began. The driver records each call's rows when it
 * resolves and the rows at the end, after it delivers every fetch still
 * held.
 *
 * Limits: one eager Collection without select or persistence; rows are
 * only inserted; a Query without data is reached through its first fetch
 * only, not through a removed Query entry that is observed again, which
 * reaches the same Query Core state. When the first fetch answers at once,
 * a call before the event loop goes idle is judged against both outcomes,
 * because the moment Query Core records the data is its own.
 */
import fc from 'fast-check'
import { QueryClient } from '@tanstack/query-core'
import { createCollection } from '@tanstack/db'
import { queryCollectionOptions } from '../src/query'
import { createDeferred } from '../../db/src/deferred'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-config'
import type { Deferred } from '../../db/src/deferred'
import type { Observation } from '../../db/tests/oracle-config'

const refetchLaw = {
  statement: `For every history of backend writes, refetch() calls and fetch deliveries on an eager Query Collection, each refetch() resolves; a call made once the Query has data starts a new fetch, so the Collection then holds every row the backend held at the call; a call made while the first fetch is in flight joins it, so the Collection then holds that fetch's rows; and the Collection never holds a row the backend has not held.`,
  authority: `Query Core's Query.fetch: an in-flight fetch restarts only when the Query has data and cancelRefetch, which QueryObserver.refetch() sets by default; otherwise the call returns the fetch in flight. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: Query Collection's refetch() follows Query Core here. The cold-refetch law in ownership-settlement.oracle.test.ts: a refetch during a cold start joins the first request.`,
  limits: `One eager Collection without select or persistence; rows are only inserted; a Query without data is reached through its first fetch only; when the first fetch answers at once, a call before the event loop goes idle is judged against both outcomes, because the moment Query Core records the data is its own.`,
}

// The history grammar: a write appends a row to the backend, a call invokes
// refetch() without awaiting it, a delivery returns the oldest held fetch
// and waits until the event loop is idle, a pause waits one microtask, and
// a settle waits until the event loop is idle. Every step is legal in every
// state; a delivery with no held fetch only waits.
type Step = `write` | `refetch` | `deliver` | `pause` | `settle`
interface RefetchHistory {
  fetches: `held` | `immediate`
  steps: Array<Step>
}
const maxSteps = 10
const refetchHistories = fc.record({
  fetches: fc.constantFrom(`held` as const, `immediate` as const),
  // Writes, calls and deliveries make the states; waits only place them.
  steps: fc.array(
    fc.oneof(
      { arbitrary: fc.constant<Step>(`write`), weight: 3 },
      { arbitrary: fc.constant<Step>(`refetch`), weight: 3 },
      { arbitrary: fc.constant<Step>(`deliver`), weight: 2 },
      { arbitrary: fc.constant<Step>(`pause`), weight: 1 },
      { arbitrary: fc.constant<Step>(`settle`), weight: 1 },
    ),
    { minLength: 1, maxLength: maxSteps },
  ),
})

// The model. A call joins the first fetch when the history holds it and
// has not delivered it; it is fresh once the first data is certain (held:
// delivered; at once: after the event loop went idle); otherwise either.
const initialIds = [`a`, `b`]
const writtenId = (n: number) => `w${n}`
type Owed =
  | { rule: `joins` }
  | { rule: `fresh`; ids: Array<string> }
  | { rule: `either`; ids: Array<string> }
interface Expected {
  calls: Array<Owed>
  /** Every id the backend ever held. */
  all: Array<string>
}
function model(history: RefetchHistory): Expected {
  const backend = [...initialIds]
  const calls: Array<Owed> = []
  let hasData = false
  for (const step of history.steps) {
    if (step === `write`)
      backend.push(writtenId(backend.length - initialIds.length))
    if (step === `deliver` || step === `settle`)
      hasData ||= step === `deliver` || history.fetches === `immediate`
    if (step === `refetch`)
      calls.push(
        hasData
          ? { rule: `fresh`, ids: [...backend] }
          : history.fetches === `held`
            ? { rule: `joins` }
            : { rule: `either`, ids: [...backend] },
      )
  }
  return { calls, all: backend }
}

// Reach, from the plan alone: a call after a write that the first fetch's
// snapshot lacks, made while the first fetch is held, while it answers at
// once, or while a later fetch is held once the Query has data.
const firstFetchState = `a refetch() after a write, while the first fetch is held`
const laterFetchState = `a refetch() after a write, while a later fetch is held`
const answeringState = `a refetch() after a write, while the first fetch answers`
const states = [firstFetchState, laterFetchState, answeringState]
function reachedStates(history: RefetchHistory): Set<string> {
  const reached = new Set<string>()
  const held = history.fetches === `held`
  let hasData = false
  let laterFetchHeld = false
  let written = false
  let writeSinceLaterFetch = false
  for (const step of history.steps) {
    if (step === `write`) {
      written = true
      writeSinceLaterFetch = true
    }
    if (step === `deliver` || step === `settle`) {
      if (step === `deliver` || !held) hasData = true
      if (step === `deliver`) laterFetchHeld = false
    }
    if (step === `refetch`) {
      if (!hasData && written)
        reached.add(held ? firstFetchState : answeringState)
      if (held && laterFetchHeld && writeSinceLaterFetch)
        reached.add(laterFetchState)
      if (held && hasData) {
        laterFetchHeld = true
        writeSinceLaterFetch = false
      }
    }
  }
  return reached
}

const prefixed = (
  fetches: RefetchHistory[`fetches`],
  prefix: Array<Step>,
  base: RefetchHistory,
): RefetchHistory => ({
  fetches,
  steps: [...prefix, ...base.steps].slice(0, maxSteps),
})
const constructed = [
  {
    name: firstFetchState,
    enters: [firstFetchState],
    build: (base: RefetchHistory): RefetchHistory =>
      prefixed(`held`, [`write`, `refetch`], base),
  },
  {
    name: laterFetchState,
    enters: [laterFetchState],
    build: (base: RefetchHistory): RefetchHistory =>
      prefixed(`held`, [`deliver`, `refetch`, `write`, `refetch`], base),
  },
  // The first data lands a few microtasks after the fetch begins, so the
  // call comes one to four microtasks after it.
  ...[1, 2, 3, 4].map((pauses) => ({
    name: `${answeringState}, after ${pauses} microtasks`,
    enters: [answeringState],
    build: (base: RefetchHistory): RefetchHistory =>
      prefixed(
        `immediate`,
        [`write`, ...Array<Step>(pauses).fill(`pause`), `refetch`],
        base,
      ),
  })),
]

// The driver: a real QueryClient and Query Collection over a backend whose
// fetches answer at once or wait for the history's deliveries. It waits
// only where the history delivers, pauses or settles, so a call can land
// anywhere in a fetch that answers at once.
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}
type Settled = { rows: Array<string> } | { error: string } | `pending`
const ids = (rows: Iterable<{ id: string }>) =>
  [...rows].map((row) => row.id).sort()

async function recordRefetches(
  history: RefetchHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const backend = initialIds.map((id) => ({ id }))
  const heldFetches: Array<Deferred<void>> = []
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  const collection = createCollection(
    queryCollectionOptions<{ id: string }>({
      id: `refetch-in-flight`,
      queryKey: [`refetch-in-flight`],
      queryClient: client,
      queryFn: async () => {
        const snapshot = backend.map((row) => ({ ...row }))
        if (history.fetches === `held`) {
          const held = createDeferred<void>()
          heldFetches.push(held)
          await held.promise
        }
        return snapshot
      },
      getKey: (row) => row.id,
      startSync: true,
    }),
  )
  const calls: Array<Settled> = []
  try {
    for (const step of history.steps) {
      if (step === `write`)
        backend.push({ id: writtenId(backend.length - initialIds.length) })
      else if (step === `deliver`) {
        heldFetches.shift()?.resolve()
        await settle()
      } else if (step === `pause`) await Promise.resolve()
      else if (step === `settle`) await settle()
      else {
        const call = calls.push(`pending`) - 1
        collection.utils.refetch().then(
          () => (calls[call] = { rows: ids(collection.values()) }),
          (error: unknown) => (calls[call] = { error: String(error) }),
        )
      }
    }
    // Deliver every fetch still held, oldest first, within a bound.
    await settle()
    for (
      let round = 0;
      round < 50 &&
      (heldFetches.length > 0 || calls.some((call) => call === `pending`));
      round++
    ) {
      heldFetches.shift()?.resolve()
      await settle()
    }
    calls.forEach((call, i) => observe(`refetch ${i}`, call))
    observe(`final rows`, ids(collection.values()))
  } catch (error) {
    observe(`error`, String(error))
  } finally {
    for (const held of heldFetches) held.resolve()
    await collection.cleanup()
    client.clear()
  }
}

// The check: each call resolved, with the rows its rule owes, and only rows
// the backend has held.
const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((o) => o.checkpoint === checkpoint)?.value
const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length &&
  [...a].sort().every((id, i) => id === [...b].sort()[i])
function judgeRows(
  rows: ReadonlyArray<string>,
  owed: Owed,
  all: ReadonlyArray<string>,
): string | undefined {
  const unknown = rows.filter((id) => !all.includes(id))
  if (unknown.length > 0)
    return `holding rows the backend never held: ${unknown.join(`, `)}`
  const joined = sameIds(rows, initialIds)
  if (owed.rule === `joins`)
    return joined
      ? undefined
      : `holding ${rows.join(`, `)}; a call during the first fetch joins it and owes ${initialIds.join(`, `)}`
  const missing = owed.ids.filter((id) => !rows.includes(id))
  if (missing.length === 0 || (owed.rule === `either` && joined))
    return undefined
  return `missing ${missing.join(`, `)}`
}
function check(
  _history: RefetchHistory,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
) {
  const error = valueAt(trace, `error`)
  if (error !== undefined)
    return violation(`error`, String(error), refetchLaw.statement)
  for (const [i, owed] of expected.calls.entries()) {
    const checkpoint = `refetch ${i}`
    const call = valueAt(trace, checkpoint) as Settled | undefined
    if (call === undefined || call === `pending`)
      return violation(
        checkpoint,
        `refetch() never resolved`,
        refetchLaw.statement,
      )
    if (`error` in call)
      return violation(
        checkpoint,
        `refetch() rejected: ${call.error}`,
        refetchLaw.statement,
      )
    const failure = judgeRows(call.rows, owed, expected.all)
    if (failure !== undefined)
      return violation(
        checkpoint,
        `when refetch() resolved, the Collection was ${failure}`,
        refetchLaw.statement,
      )
  }
  const final = valueAt(trace, `final rows`) as Array<string> | undefined
  const unknown = final?.filter((id) => !expected.all.includes(id))
  if (final === undefined || unknown!.length > 0)
    return violation(
      `final rows`,
      final === undefined
        ? `the driver recorded no final rows`
        : `rows the backend never held: ${unknown!.join(`, `)}`,
      refetchLaw.statement,
    )
  return pass
}

const replaceCall =
  (index: number, rows: Array<string>) => (trace: ReadonlyArray<Observation>) =>
    trace.map((o) =>
      o.checkpoint === `refetch ${index}` ? { ...o, value: { rows } } : o,
    )

oracleProperty({
  id: `query-db.refetch-in-flight`,
  owns: [`src/query.ts#queryCollectionOptions`],
  law: refetchLaw,
  histories: {
    arbitrary: refetchHistories,
    states,
    runs: 50,
    fixedSeeds: [20261216],
    bases: 2,
    constructed,
  },
  model,
  reached: (history) => reachedStates(history),
  driver: recordRefetches,
  check,
  calibrations: [
    {
      // An adapter that restarts the first fetch: the call shows the write.
      name: `a call during the first fetch that does not join it`,
      law: refetchLaw.statement,
      history: { constructed: firstFetchState },
      corrupt: replaceCall(0, [...initialIds, writtenId(0)]),
    },
    {
      // A call with data that joins the later fetch in flight instead of
      // restarting it, as `cancelRefetch: false` would.
      name: `a call with data that resolves with rows from before it`,
      law: refetchLaw.statement,
      history: { constructed: laterFetchState },
      corrupt: replaceCall(1, [...initialIds]),
    },
  ],
})
