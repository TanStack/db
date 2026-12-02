/**
 * Prepared index writes keep retained reads on the published row table until
 * installation, then expose the private row table. This companion extends the
 * primary index owner with repeated writes and clear after exact-bucket reuse.
 *
 * ```ts
 * index.preparePublication(draft => draft.add(5, { value: 1 })) // -> retained rows stay unchanged
 * plan.install() // -> the prepared rows become installed
 * ```
 *
 * Why can several correct private adds still lose a shortcut? Repeated edits
 * can copy the same bucket or ordering again. The 2026-11-12 oracle work
 * decision compares each synchronous history's instrumented production work
 * with its unmodified execution. The property's work ratio preserves that
 * saving without prescribing a representation, comparator count, elapsed
 * duration, or absolute complexity bound. The independent row table below
 * checks values and isolation; the gap framework supplies that separate work
 * comparison. The existing prepared-versus-native membership bound is unchanged.
 *
 * Numeric keys and finite numeric values cover both built-in indexes. The
 * grammar crosses private same-bucket adds, distinct ordered slots, moves to
 * an existing exact bucket, comparator-equal exact-bucket swaps, and
 * exact-bucket retirement/reuse before clear. Swaps keep an anchor in each
 * exact bucket, so changing a moving row never retires its comparator group.
 * It does not state callback argument-domain or editable-handle identity laws.
 */
import fc from 'fast-check'
import { BasicIndex } from '../src/indexes/basic-index.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { PropRef } from '../src/query/ir.js'
import type { BaseIndex } from '../src/indexes/base-index.js'
import type { Observation, Verdict } from './oracle-config.js'

const indexTypes = ['BasicIndex', 'BTreeIndex'] as const
const flows = [
  'same-bucket adds',
  'distinct ordered slots',
  'existing exact destination',
  'comparator-equal exact-bucket swaps',
  'clear after bucket reuse',
] as const
export type PreparedWorkHistory = {
  index: (typeof indexTypes)[number]
  flow: (typeof flows)[number]
  width: number
  repeats: number
  offset: number
}
export const preparedWorkArbitrary = fc.record({
  index: fc.constantFrom(...indexTypes),
  flow: fc.constantFrom(...flows),
  width: fc.integer({ min: 16, max: 48 }),
  repeats: fc.integer({ min: 1, max: 6 }),
  offset: fc.integer({ min: -12, max: 12 }),
})
export const preparedWorkConstructions = indexTypes.flatMap((index) =>
  flows.map((flow) => ({
    name: `${index}: repeated ${flow}`,
    build: (base: PreparedWorkHistory): PreparedWorkHistory => ({
      ...base,
      index,
      flow,
      repeats: Math.max(3, base.repeats),
    }),
  })),
)
export const preparedWorkLaw =
  'Repeated private index writes preserve the installed row table until installation and install their complete authored result.'

type Row = { key: number; value: number }
type Action =
  | { type: 'add' | 'remove'; row: Row }
  | { type: 'update'; old: Row; row: Row }
  | { type: 'clear' }

// Actions are selected from authored rows, so removes and updates always name
// a live key with its actual old value. No production bucket state is modeled.
function plan(history: PreparedWorkHistory) {
  const { flow, width, repeats } = history
  const start = history.offset * 100
  const rows = Array.from({ length: width }, (_, key): Row => ({
    key,
    value:
      start +
      (flow === 'same-bucket adds'
        ? key % 2
        : flow === 'existing exact destination'
          ? 10 * Math.floor(key / 2)
          : flow === 'comparator-equal exact-bucket swaps' && key < 3
            ? key === 1
              ? 2
              : 1
            : 10 * key),
  }))
  const actions: Array<Action> = []
  let moving = rows[2]!
  for (let turn = 0; turn < repeats; turn++) {
    switch (flow) {
      case 'same-bucket adds':
        actions.push({ type: 'add', row: { key: width + turn, value: start } })
        break
      case 'distinct ordered slots':
        actions.push({
          type: 'add',
          row: { key: width + turn, value: start + 10 * (width + turn) },
        })
        break
      case 'existing exact destination': {
        const old = rows[turn * 2]!
        actions.push({
          type: 'update',
          old,
          row: { ...old, value: rows[width - 1]!.value },
        })
        break
      }
      case 'comparator-equal exact-bucket swaps': {
        const row = { ...moving, value: rows[turn % 2 === 0 ? 1 : 0]!.value }
        actions.push({ type: 'update', old: moving, row })
        moving = row
        break
      }
      case 'clear after bucket reuse': {
        const row = rows[turn]!
        actions.push({ type: 'remove', row }, { type: 'add', row })
        break
      }
    }
  }
  if (flow === 'clear after bucket reuse')
    actions.push(
      { type: 'clear' },
      { type: 'add', row: { key: width, value: start + width * 10 } },
    )
  const operands = [
    ...new Set([
      ...rows.map((row) => row.value),
      ...actions.flatMap((action) =>
        action.type === 'clear' ? [] : [action.row.value],
      ),
    ]),
  ].sort((left, right) => left - right)
  return { rows, actions, operands }
}

function compareRows(left: Row, right: Row) {
  return (
    Math.floor(left.value / 10) - Math.floor(right.value / 10) ||
    left.key - right.key
  )
}
function snapshotRows(rows: ReadonlyMap<number, Row>, operands: Array<number>) {
  const ordered = [...rows.values()].sort(compareRows).map((row) => row.key)
  return {
    count: rows.size,
    forward: ordered,
    reverse: [...ordered].reverse(),
    exact: operands.map((value) => [
      value,
      [...rows.values()]
        .filter((row) => row.value === value)
        .map((row) => row.key)
        .sort((a, b) => a - b),
    ]),
  }
}

// Full recomputation from a keyed row table predicts every private action.
// Authority is the IndexInterface multimap law and preparation isolation;
// representation and the number of comparisons are absent from the model.
export function modelPreparedWork(
  history: PreparedWorkHistory,
): Array<Observation> {
  const { rows, actions, operands } = plan(history)
  const table = new Map(rows.map((row) => [row.key, row]))
  const before = snapshotRows(table, operands)
  const observations: Array<Observation> = []
  actions.forEach((action, step) => {
    if (action.type === 'clear') table.clear()
    else if (action.type === 'remove') table.delete(action.row.key)
    else table.set(action.row.key, action.row)
    observations.push({
      checkpoint: `private write ${step}`,
      value: {
        retained: before,
        private: snapshotRows(table, operands),
      },
    })
  })
  observations.push({
    checkpoint: 'installed repeated writes',
    value: snapshotRows(table, operands),
  })
  return observations
}

// Both retained and private reads are captured at each synchronous method
// return. Installation follows all authored writes; no timer affects work.
export function drivePreparedWork(
  history: PreparedWorkHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const { rows, actions, operands } = plan(history)
  const Index = history.index === 'BasicIndex' ? BasicIndex : BTreeIndex
  const retained = new Index<number>(1, new PropRef(['value']), undefined, {
    compareFn: (left: number, right: number) =>
      Math.floor(left / 10) - Math.floor(right / 10),
  })
  const snapshot = (index: BaseIndex<number>) => ({
    count: index.keyCount,
    forward: index.takeFromStart(history.width + history.repeats + 1),
    reverse: index.takeReversedFromEnd(history.width + history.repeats + 1),
    exact: operands.map((value) => [
      value,
      [...index.equalityLookup(value)].sort((a, b) => a - b),
    ]),
  })
  try {
    retained.build(rows.map((row) => [row.key, row]))
    const prepared = retained.preparePublication((draft) => {
      actions.forEach((action, step) => {
        switch (action.type) {
          case 'clear':
            draft.clear()
            break
          case 'add':
            draft.add(action.row.key, action.row)
            break
          case 'remove':
            draft.remove(action.row.key, action.row)
            break
          case 'update':
            draft.update(action.row.key, action.old, action.row)
            break
        }
        observe(`private write ${step}`, {
          retained: snapshot(retained),
          private: snapshot(draft),
        })
      })
    })
    prepared.install()
    observe('installed repeated writes', snapshot(retained))
  } catch (error) {
    observe(
      'valid repeated writes threw',
      error instanceof Error
        ? { name: error.name, message: error.message }
        : { name: typeof error, message: String(error) },
    )
  }
}
export function reachedPreparedWork(
  history: PreparedWorkHistory,
  trace: ReadonlyArray<Observation>,
) {
  const { actions } = plan(history)
  const completed = trace.some(
    ({ checkpoint }) => checkpoint === 'installed repeated writes',
  )
  const writes = trace.filter(({ checkpoint }) =>
    checkpoint.startsWith('private write '),
  ).length
  return completed &&
    writes === actions.length &&
    history.repeats >= 3 &&
    (history.flow !== 'comparator-equal exact-bucket swaps' ||
      hasAnchoredComparatorSwaps(history))
    ? [`${history.index}: repeated ${history.flow}`]
    : []
}

// Public row ownership supplies this premise: every update moves between
// different exact values at one comparator position, and another row keeps
// each destination inhabited. This does not read BTree groups or draft state.
export function hasAnchoredComparatorSwaps(
  history: PreparedWorkHistory,
): boolean {
  const { rows, actions } = plan(history)
  const table = new Map(rows.map((row) => [row.key, row.value]))
  return (
    actions.length >= 3 &&
    actions.every((action) => {
      if (action.type !== 'update') return false
      const { old, row } = action
      const peers = [...table].filter(([key]) => key !== row.key)
      const anchored =
        table.get(row.key) === old.value &&
        old.value !== row.value &&
        Math.floor(old.value / 10) === Math.floor(row.value / 10) &&
        peers.some(([, value]) => value === old.value) &&
        peers.some(([, value]) => value === row.value)
      table.set(row.key, row.value)
      return anchored
    })
  )
}

export function checkPreparedWork(
  _history: PreparedWorkHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<Observation>,
): Verdict {
  return JSON.stringify(trace) === JSON.stringify(expected)
    ? { kind: 'pass' }
    : {
        kind: 'violation',
        law: preparedWorkLaw,
        checkpoint: 'repeated private writes and installation',
        difference:
          'retained, private or installed rows differ from the authored table',
        values: { actual: trace, expected },
      }
}
