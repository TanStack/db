/**
 * This oracle owns the window that `topKWithFractionalIndex` emits for a
 * first batch and later edits, checked on the signed rows and indices after
 * each graph drain. It owns `topKWithFractionalIndex` and
 * `src/operators/topKState.ts#indexRows`.
 *
 * ```ts
 * input.pipe(topKWithFractionalIndex(compare, { offset, limit })) // → the window's positive-support rows, their indices in strict row order
 * input.sendData(edit); graph.run()                               // → the same index for every row that stays in the window
 * ```
 *
 * A first batch owes the same signed window and stable fractional indices as
 * later batches. The support-window owner exercises smaller occupied merges.
 * Here the window straddles ranks 36 and 1296 so a change in the number of
 * digits cannot put a later row first. The strings themselves are opaque.
 */
import fc from 'fast-check'
import { D2 } from '../../src/d2.js'
import { MultiSet } from '../../src/multiset.js'
import { topKWithFractionalIndex } from '../../src/operators/topKWithFractionalIndex.js'
import { output } from '../../src/operators/index.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../../db/tests/oracle-property.js'
import { rethrowOracleFailure } from '../../../db/tests/oracle-assertion-adapter.js'
import {
  asProductionError,
  errorViolation,
  isErrorObservation,
} from '../../../db/tests/oracle-error-observation.js'
import { selectedWindowKeys } from './topk-window-model-oracle.js'

const boundaries = [36, 1296] as const
const batches = fc.record({
  boundary: fc.constantFrom(...boundaries),
  extra: fc.integer({ min: 2, max: 16 }),
  start: fc.integer({ min: -100, max: 100 }),
  reverse: fc.boolean(),
})
type Batch = {
  boundary: (typeof boundaries)[number]
  extra: number
  start: number
  reverse: boolean
}

// Leave room for a second batch between the two ranks. A bulk edit must
// fill this entire gap without touching the neighbouring rows. Insertions
// beyond both ends and their retractions also exercise open bounds.
function changes({ boundary, start, extra, reverse }: Batch) {
  const rows = Array.from(
    { length: boundary + extra },
    (_, i) => start + 32 * i,
  )
  const additions = [
    start - 1,
    ...Array.from(
      { length: 16 + extra - 2 },
      (_, i) => start + boundary * 32 - 1 - i,
    ),
    start + 32 * rows.length,
  ]
  return [
    { keys: reverse ? rows.reverse() : rows, weight: 1 },
    { keys: additions, weight: 1 },
    { keys: additions, weight: -1 },
  ]
}
function state(boundary: number) {
  return `initial window across rank ${boundary}`
}
const law = 'initial window order'
oracleProperty({
  id: 'ivm.topk-initial-window',
  law: {
    statement:
      'Initial and edited windows select positive support in strict index order and retain the indices of surviving rows.',
    authority:
      'Ordered relations and BTree in oracle-coverage.md and the TopK support-window contract.',
    limits:
      'One numeric group, a finite window, then a full reveal at each graph drain. No specific index strings.',
  },
  owns: [
    'src/operators/topKState.ts#indexRows',
    'src/operators/topKWithFractionalIndex.ts#topKWithFractionalIndex',
  ],
  work: { ratio: 1 },
  histories: {
    arbitrary: batches,
    runs: 12,
    fixedSeeds: [2491],
    states: [...boundaries.map(state), 'bulk insertion between retained rows'],
    constructed: boundaries.map((boundary) => ({
      name: state(boundary),
      enters: [state(boundary), 'bulk insertion between retained rows'],
      build: (base: Batch) => ({ ...base, boundary }),
    })),
  },
  // The model sorts the entire set of live keys. Every key is its own
  // payload and occurs once. Only the added keys can be retracted.
  model(history) {
    const live = new Set<number>()
    return changes(history).flatMap(({ keys, weight }) => {
      for (const key of keys) {
        if (weight > 0) live.add(key)
        else live.delete(key)
      }
      const ordered = [...live].sort((a, b) => a - b)
      const window = selectedWindowKeys(ordered, {
        offset: history.boundary - 2,
        limit: 4,
      })
      return [window, ordered].map((rows) => ({ rows, valid: true }))
    })
  },
  driver(history, observe) {
    const graph = new D2()
    const input = graph.newInput<[number, number]>()
    const narrow = { offset: history.boundary - 2, limit: 4 }
    let move!: (bounds: { offset: number; limit: number | null }) => void
    const relation = new Map<
      string,
      { key: number; value: number; index: string; weight: number }
    >()
    const live = new Map<number, string>()
    const seen = new Map<number, string>()
    let valid = true
    input.pipe(
      topKWithFractionalIndex<number, number>((a, b) => a - b, {
        ...narrow,
        setWindowFn(fn) {
          move = fn
        },
      }),
      output((message) => {
        // Balanced deltas may arrive in either order. Keep the signed
        // weight of each full tuple until the graph has drained.
        for (const [[key, [value, index]], weight] of message.getInner()) {
          if (
            !Number.isFinite(key) ||
            !Number.isFinite(value) ||
            typeof index !== 'string' ||
            !Number.isInteger(weight)
          )
            valid = false
          const id = JSON.stringify([key, value, index])
          const net = (relation.get(id)?.weight ?? 0) + weight
          if (net === 0) relation.delete(id)
          else relation.set(id, { key, value, index, weight: net })
        }
      }),
    )
    graph.finalize()
    const drain = (cut: string) => {
      try {
        graph.run()
      } catch (error) {
        rethrowOracleFailure(error)
        observe(cut, asProductionError(error))
        return false
      }
      // Every live key owes one copy of its payload and a stable index,
      // including when a window move reveals a previously hidden row.
      live.clear()
      for (const { key, value, index, weight } of relation.values()) {
        if (
          weight !== 1 ||
          key !== value ||
          live.has(key) ||
          (seen.has(key) && seen.get(key) !== index)
        )
          valid = false
        seen.set(key, index)
        live.set(key, index)
      }
      const rows = [...live.keys()].sort((a, b) => a - b)
      for (let i = 1; i < rows.length; i++)
        if (live.get(rows[i - 1]!)! >= live.get(rows[i]!)!) valid = false
      observe(cut, { rows, valid })
      return true
    }
    for (const [turn, { keys, weight }] of changes(history).entries()) {
      if (turn > 0) move(narrow)
      input.sendData(new MultiSet(keys.map((key) => [[key, key], weight])))
      if (!drain(`window ${turn}`)) return
      if (turn === 0 && live.size === 4)
        observe('reach', state(history.boundary))
      move({ offset: 0, limit: null })
      if (!drain(`reveal ${turn}`)) return
      if (turn === 1 && keys.every((key) => live.has(key)))
        observe('reach', 'bulk insertion between retained rows')
    }
  },
  check(_, trace, expected) {
    const cuts = trace.filter((t) => t.checkpoint !== 'reach')
    for (const [i, owed] of expected.entries()) {
      const cut = cuts[i]
      if (cut && isErrorObservation(cut.value))
        return errorViolation(
          cut.checkpoint,
          law,
          cut.value,
          'a completed window',
        )
      const wrong = differs(cut?.checkpoint ?? 'missing', law, cut?.value, owed)
      if (wrong) return wrong
    }
    return differs('drains', law, cuts.length, expected.length) ?? pass
  },
  calibrations: [
    {
      name: 'reject invalid indices with the right keys',
      law,
      history: { constructed: state(36) },
      corrupt: (trace) =>
        trace.map((t) =>
          t.checkpoint === 'window 0'
            ? { ...t, value: { ...(t.value as object), valid: false } }
            : t,
        ),
    },
  ],
})
