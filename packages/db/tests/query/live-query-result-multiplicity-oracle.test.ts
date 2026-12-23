/**
 * This oracle owns the live-query output boundary's multiplicity check: one
 * flush of a live query's pending result changes publishes nothing when it would
 * change one result key by more than one row. It owns the check in the flush
 * that `CollectionConfigBuilder` builds for each sync run, in
 * `src/query/live/collection-config-builder.ts`.
 *
 * ```ts
 * // a flush whose pending output holds `b` twice and `c` once
 * flushPendingChanges() // → throws 'a key has at most one result row'
 * live.keys() // → ['a']: `c` is not written either
 * live._state.pendingSyncedTransactions // → []
 * // a flush that changes each key by at most one row
 * flushPendingChanges() // → returns; the rows follow the one-row changes
 * ```
 *
 * Why does `c`, a valid key, stay out of the result? A key has at most one
 * result row, so one flush can add or remove at most one row for a key. A key
 * that the flush would change by two rows means that an upstream operator broke
 * multiplicity, and the flush has no correct row for it. Publishing `c` first and
 * then throwing at `b` would leave a sync transaction open and the result
 * partly advanced. The check therefore runs over the whole flush before any row
 * is written.
 *
 * The pending changes count, for each key, the rows the graph inserted and the
 * rows it retracted. No public query reaches the violation: ordering
 * consolidates each key's batch, and materialized relations reduce by public
 * key. The coverage map records that removing the keyed reduction left only
 * this boundary to reject a flush that changes one key by more than one row. So
 * the driver injects the output: it sends a multiset straight into the live
 * query's graph input, runs the graph, and calls the flush, the same steps a
 * graph turn takes.
 *
 * The law: for every flush, if some key's inserted rows minus its retracted rows
 * is more than one in magnitude, the flush throws before writing any row; the
 * result keeps its rows, publishes no change, and leaves no sync transaction
 * open. Otherwise the flush applies, and each key's row follows its one-row
 * change. The authority is the multiplicity invariant that the flush states, a
 * key has at most one result row, and the coverage map's record of this
 * boundary under "Row canonicalization before the result boundary".
 *
 * The model counts each key's entries and reads the rows from the history alone:
 * `a` starts present with value 0, and `b` and `c` start absent. The history
 * gives each key one entry shape: for `a`, none, a retraction, a retraction and
 * a new row, or two retractions; for `b` and `c`, none, one new row, two new
 * rows, or two retractions. It also gives the order of the keys and whether
 * their entries interleave. The legal shapes keep at most one new row per key,
 * so the row a valid key keeps is never ambiguous, and never insert a present
 * key without retracting it, which a separate duplicate-key check rejects. The
 * driver records whether the flush threw and its message, the rows, the changes
 * a subscriber with the initial state received after the injection, and the
 * open sync transactions. The check compares all of them with the model after
 * the flush.
 *
 * Limits: one source Collection, one live query over it with no operators, three
 * keys, and output injected at the graph input; it does not judge which
 * upstream operator could break multiplicity, a flush with child (include)
 * changes, or a reload's snapshot flush.
 */
import { MultiSet } from '@tanstack/db-ivm'
import fc from 'fast-check'
import { describe } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryCollection } from '../../src/query/index.js'
import { getBuilderFromConfig } from '../../src/query/live/collection-registry.js'
import { oracleProperty } from '../oracle-property.js'
import { mockSyncCollectionOptions } from '../utils.js'
import type { Observation, Verdict } from '../oracle-property.js'

type Key = `a` | `b` | `c`
type PresentShape = `none` | `retract` | `replace` | `retract-twice`
type AbsentShape = `none` | `insert` | `insert-twice` | `retract-twice`
type History = {
  a: PresentShape
  b: AbsentShape
  c: AbsentShape
  // The value of each new row, by key.
  values: { a: number; b: number; c: number }
  // The order of the keys in the injected multiset.
  order: ReadonlyArray<Key>
  // Whether the keys' entries alternate, or each key's entries are adjacent.
  interleave: boolean
}
type Entry = { key: Key; value: number; multiplicity: 1 | -1 }
type Row = { id: Key; v: number }
type Expected = {
  rejected: boolean
  rows: Array<string>
  changes: Array<string>
}

const keys: ReadonlyArray<Key> = [`a`, `b`, `c`]
const orders: ReadonlyArray<ReadonlyArray<Key>> = [
  [`a`, `b`, `c`],
  [`a`, `c`, `b`],
  [`b`, `a`, `c`],
  [`b`, `c`, `a`],
  [`c`, `a`, `b`],
  [`c`, `b`, `a`],
]
const value = fc.integer({ min: 1, max: 9 })
const historyArb: fc.Arbitrary<History> = fc.record(
  {
    a: fc.constantFrom<PresentShape>(
      `none`,
      `retract`,
      `replace`,
      `retract-twice`,
    ),
    b: fc.constantFrom<AbsentShape>(
      `none`,
      `insert`,
      `insert-twice`,
      `retract-twice`,
    ),
    c: fc.constantFrom<AbsentShape>(
      `none`,
      `insert`,
      `insert-twice`,
      `retract-twice`,
    ),
    values: fc.record({ a: value, b: value, c: value }),
    order: fc.constantFrom(...orders),
    interleave: fc.boolean(),
  },
  { noNullPrototype: true },
)

// The entries of one key's shape. The present row `a` has value 0; a second
// new row has the key's value plus one, so the two rows differ.
function entriesOf(history: History, key: Key): Array<Entry> {
  const shape = history[key]
  const v = history.values[key]
  switch (shape) {
    case `none`:
      return []
    case `retract`:
      return [{ key, value: 0, multiplicity: -1 }]
    case `replace`:
      return [
        { key, value: 0, multiplicity: -1 },
        { key, value: v, multiplicity: 1 },
      ]
    case `retract-twice`:
      return [
        { key, value: 0, multiplicity: -1 },
        { key, value: 0, multiplicity: -1 },
      ]
    case `insert`:
      return [{ key, value: v, multiplicity: 1 }]
    case `insert-twice`:
      return [
        { key, value: v, multiplicity: 1 },
        { key, value: v + 1, multiplicity: 1 },
      ]
  }
}

// The injected multiset, in the history's key order, adjacent or alternating.
function injected(history: History): Array<Entry> {
  const perKey = history.order.map((key) => entriesOf(history, key))
  if (!history.interleave) return perKey.flat()
  const longest = Math.max(...perKey.map((entries) => entries.length))
  return Array.from({ length: longest }, (_, index) =>
    perKey.flatMap((entries) =>
      index < entries.length ? [entries[index]!] : [],
    ),
  ).flat()
}

const describeRow = (key: Key, v: number) => `${key}=${v}`

// The model reads only the history. A key's change is its new rows minus its
// retractions; a change of more than one row rejects the whole flush.
function model(history: History): Expected {
  const change = (key: Key) =>
    entriesOf(history, key).reduce((sum, entry) => sum + entry.multiplicity, 0)
  const rejected = keys.some((key) => Math.abs(change(key)) > 1)
  if (rejected) return { rejected, rows: [describeRow(`a`, 0)], changes: [] }
  const rows: Array<string> = []
  const changes: Array<string> = []
  for (const key of keys) {
    const shape = history[key]
    const v = history.values[key]
    if (key === `a`) {
      if (shape === `none`) rows.push(describeRow(key, 0))
      else if (shape === `retract`) changes.push(`delete:${key}`)
      else {
        rows.push(describeRow(key, v))
        changes.push(`update:${describeRow(key, v)}`)
      }
    } else if (shape === `insert`) {
      rows.push(describeRow(key, v))
      changes.push(`insert:${describeRow(key, v)}`)
    }
  }
  return { rejected, rows: rows.sort(), changes: changes.sort() }
}

// The states this oracle needs: a rejected flush that also holds a valid
// change for another key (the partial write the check must not make), a
// rejected flush that retracts the present row twice, and an accepted flush
// that changes every key it touches by one row.
const states = {
  rejectedWithValidSibling: `rejected flush with a valid change for another key`,
  rejectedPresentTwice: `rejected flush that retracts the present row twice`,
  acceptedOneRowChanges: `accepted flush that changes each touched key by one row`,
} as const

function reachedStates(history: History): Array<string> {
  const change = (key: Key) =>
    entriesOf(history, key).reduce((sum, entry) => sum + entry.multiplicity, 0)
  const violating = keys.filter((key) => Math.abs(change(key)) > 1)
  const validChanged = keys.filter(
    (key) => Math.abs(change(key)) <= 1 && history[key] !== `none`,
  )
  const reached: Array<string> = []
  if (violating.length > 0 && validChanged.length > 0)
    reached.push(states.rejectedWithValidSibling)
  if (history.a === `retract-twice`) reached.push(states.rejectedPresentTwice)
  if (violating.length === 0 && validChanged.length >= 2)
    reached.push(states.acceptedOneRowChanges)
  return reached
}

let sequence = 0
// The production driver builds a real live query, subscribes with its initial
// state, injects the history's output at the graph input, runs the graph, and
// calls the flush, the steps a graph turn takes. It records the outcome, the
// rows, the changes after the injection, and the open sync transactions.
async function driver(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const source = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `result-multiplicity-source-${sequence++}`,
      getKey: (row) => row.id,
      initialData: [{ id: `a`, v: 0 }],
    }),
  )
  const live = createLiveQueryCollection((q) => q.from({ row: source }))
  try {
    await live.preload()
    let injecting = false
    const changes: Array<string> = []
    const subscription = live.subscribeChanges(
      (batch) => {
        if (!injecting) return
        for (const change of batch) {
          const row = change.value as Row
          changes.push(
            change.type === `delete`
              ? `delete:${String(change.key)}`
              : `${change.type}:${describeRow(row.id, row.v)}`,
          )
        }
      },
      { includeInitialState: true },
    )
    const syncState = getBuilderFromConfig(live.config)?.currentSyncState
    const input = syncState && Object.values(syncState.inputs)[0]
    if (!syncState?.graph || !syncState.flushPendingChanges || !input)
      throw new Error(`Missing live query sync state`)
    for (const state of reachedStates(history)) observe(`reach`, state)
    injecting = true
    input.sendData(
      new MultiSet(
        injected(history).map(({ key, value: v, multiplicity }) => [
          [key, { id: key, v }],
          multiplicity,
        ]),
      ),
    )
    syncState.graph.run()
    let error: string | undefined
    try {
      syncState.flushPendingChanges()
    } catch (thrown) {
      error = thrown instanceof Error ? thrown.message : String(thrown)
    }
    injecting = false
    subscription.unsubscribe()
    observe(`flush`, {
      error,
      rows: Array.from(live.values(), (row) =>
        describeRow((row as Row).id, (row as Row).v),
      ).sort(),
      changes: changes.sort(),
      openSyncTransactions: live._state.pendingSyncedTransactions.length,
    })
  } finally {
    await live.cleanup()
    await source.cleanup()
  }
}

type Flush = {
  error: string | undefined
  rows: Array<string>
  changes: Array<string>
  openSyncTransactions: number
}

const violation = (
  law: string,
  difference: string,
  actual: unknown,
  expected: unknown,
): Verdict => ({
  kind: `violation`,
  law,
  checkpoint: `after the flush`,
  difference,
  values: { actual, expected },
})
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// The check compares the recorded flush with the model at one checkpoint,
// after the flush returns or throws.
function check(
  _history: History,
  observations: ReadonlyArray<Observation>,
  expected: Expected,
): Verdict {
  const flush = observations.find(({ checkpoint }) => checkpoint === `flush`)
    ?.value as Flush | undefined
  if (!flush)
    return violation(
      `flush recorded`,
      `The driver recorded no flush`,
      flush,
      expected,
    )
  if (flush.openSyncTransactions !== 0)
    return violation(
      expected.rejected ? `multiplicity rejection` : `flush application`,
      `The flush left a sync transaction open`,
      flush.openSyncTransactions,
      0,
    )
  if (expected.rejected) {
    if (!flush.error?.includes(`a key has at most one result row`))
      return violation(
        `multiplicity rejection`,
        `A flush that changes one key by more than one row did not throw the multiplicity error`,
        flush.error,
        `a key has at most one result row`,
      )
    if (!same(flush.rows, expected.rows) || flush.changes.length > 0)
      return violation(
        `multiplicity rejection`,
        `A rejected flush wrote or published a row`,
        { rows: flush.rows, changes: flush.changes },
        { rows: expected.rows, changes: expected.changes },
      )
    return { kind: `pass` }
  }
  if (flush.error !== undefined)
    return violation(
      `flush application`,
      `A flush that changes each key by at most one row threw`,
      flush.error,
      undefined,
    )
  if (
    !same(flush.rows, expected.rows) ||
    !same(flush.changes, expected.changes)
  )
    return violation(
      `flush application`,
      `The accepted flush's rows or changes differ from its one-row changes`,
      { rows: flush.rows, changes: flush.changes },
      { rows: expected.rows, changes: expected.changes },
    )
  return { kind: `pass` }
}

// A wrong trace for one constructed history: the flush recorded as given.
function corruptFlush(
  observations: ReadonlyArray<Observation>,
  edit: (flush: Flush) => Flush,
): ReadonlyArray<Observation> {
  return observations.map((observation) =>
    observation.checkpoint === `flush`
      ? { ...observation, value: edit(observation.value as Flush) }
      : observation,
  )
}

describe(`live-query result multiplicity`, () => {
  oracleProperty<History, Expected>({
    id: `live-query-result.multiplicity`,
    law: {
      statement: `A flush that would change one live-query result key by more than one row throws before writing any row, so the result keeps its rows, publishes no change, and leaves no sync transaction open; a flush that changes each key by at most one row applies.`,
      authority: `The flush's multiplicity invariant in src/query/live/collection-config-builder.ts (a key has at most one result row) and docs/contributing/oracle-coverage.md, "Row canonicalization before the result boundary": the output boundary rejects a flush that changes one key by more than one row.`,
      limits: `One source Collection and one live query with no operators, three keys, output injected at the graph input; no upstream operator that breaks multiplicity, include changes, or reload snapshot flush.`,
    },
    owns: [
      `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.extendPipelineWithChangeProcessing`,
    ],
    histories: {
      arbitrary: historyArb,
      runs: 60,
      fixedSeeds: [2026121701],
      states: Object.values(states),
      constructed: [
        {
          name: `one key changes by two rows beside a valid new row`,
          enters: [states.rejectedWithValidSibling],
          build: (generated: History): History => ({
            ...generated,
            a: `none`,
            b: `insert-twice`,
            c: `insert`,
          }),
        },
        {
          name: `the present row is retracted twice`,
          enters: [
            states.rejectedPresentTwice,
            states.rejectedWithValidSibling,
          ],
          build: (generated: History): History => ({
            ...generated,
            a: `retract-twice`,
            b: `insert`,
          }),
        },
        {
          name: `every key changes by one row`,
          enters: [states.acceptedOneRowChanges],
          build: (generated: History): History => ({
            ...generated,
            a: `replace`,
            b: `insert`,
            c: generated.c === `insert` ? `insert` : `none`,
          }),
        },
      ],
    },
    model,
    driver,
    check,
    calibrations: [
      {
        name: `rejects a rejected flush that wrote its valid sibling row`,
        law: `multiplicity rejection`,
        history: {
          constructed: `one key changes by two rows beside a valid new row`,
        },
        corrupt: (observations, history) =>
          corruptFlush(observations, (flush) => ({
            ...flush,
            rows: [...flush.rows, describeRow(`c`, history.values.c)].sort(),
            changes: [`insert:${describeRow(`c`, history.values.c)}`],
          })),
      },
      {
        name: `rejects a rejected flush that left its sync transaction open`,
        law: `multiplicity rejection`,
        history: { constructed: `the present row is retracted twice` },
        corrupt: (observations) =>
          corruptFlush(observations, (flush) => ({
            ...flush,
            openSyncTransactions: 1,
          })),
      },
      {
        name: `rejects an accepted flush that threw the multiplicity error`,
        law: `flush application`,
        history: { constructed: `every key changes by one row` },
        corrupt: (observations) =>
          corruptFlush(observations, (flush) => ({
            ...flush,
            error: `a key has at most one result row`,
            rows: [describeRow(`a`, 0)],
            changes: [],
          })),
      },
    ],
    timeout: 120_000,
  })
})
