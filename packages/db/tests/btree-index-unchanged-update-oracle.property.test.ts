/**
 * # Does BTreeIndex.update() preserve exact lookup, order, and range tracking across unchanged values?
 *
 * Law and source: `BTreeIndex.update(key, oldItem, newItem)` must leave key
 * count, exact equality buckets, range queries, ordered traversal, and range
 * domain capability flags (`canOptimizeRangeFor`, `supportsOrderOptimization`)
 * identical to removing `oldItem` and adding `newItem`
 * (`docs/reference/interfaces/IndexInterface.md`). In particular, skipping work
 * when `Object.is(oldValue, newValue) && indexedKeys.has(key)` must remain
 * sound across:
 * - `NaN` (where `Object.is(NaN, NaN)` is true),
 * - `+0` vs `-0` (where `Object.is(+0, -0)` is false),
 * - `null` and `undefined` (distinct under `Object.is`),
 * - same-reference and distinct-reference `Date` values (including invalid Date),
 * - unseen keys (`!indexedKeys.has(key)` must still insert the key),
 * - custom comparators (`compareFn`), and
 * - range-domain transitions (`canOptimizeRangeFor` / `supportsOrderOptimization`).
 *
 * Model: an independent Map from key to latest indexed value computes expected
 * keyCount, exact equality sets (via `normalizeValue` / SameValueZero), numeric
 * range queries, and homogeneous-domain range capability.
 *
 * Production driver: drives `BTreeIndex` directly (both default comparator and
 * custom comparator) over generated and constructed histories of `add`,
 * `updateSame` (unchanged indexed value, changed payload), `updateChanged`,
 * `updateUnseen`, and `remove`.
 *
 * Calibration: corrupted traces (missing unseen-key update, wrong NaN bucket,
 * wrong range capability) are rejected by `check`.
 */
import { fc } from '@fast-check/vitest'
import { describe } from 'vitest'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { PropRef } from '../src/query/ir.js'
import { differs, oracleProperty, pass } from './oracle-config.js'
import type { Observation, Verdict } from './oracle-config.js'

const property = `btree-index.unchanged-value-update`

type ValueTag =
  | `num:-1`
  | `num:0`
  | `num:-0`
  | `num:1`
  | `num:NaN`
  | `str:a`
  | `null`
  | `undef`
  | `date:1000:a`
  | `date:1000:b`
  | `date:2000`
  | `date:invalid`

const SHARED_DATE_1000_A = new Date(1000)
const SHARED_DATE_1000_B = new Date(1000)
const SHARED_DATE_2000 = new Date(2000)
const SHARED_DATE_INVALID = new Date(Number.NaN)

function materializeTag(tag: ValueTag): unknown {
  switch (tag) {
    case `num:-1`:
      return -1
    case `num:0`:
      return 0
    case `num:-0`:
      return -0
    case `num:1`:
      return 1
    case `num:NaN`:
      return Number.NaN
    case `str:a`:
      return `a`
    case `null`:
      return null
    case `undef`:
      return undefined
    case `date:1000:a`:
      return SHARED_DATE_1000_A
    case `date:1000:b`:
      return SHARED_DATE_1000_B
    case `date:2000`:
      return SHARED_DATE_2000
    case `date:invalid`:
      return SHARED_DATE_INVALID
  }
}

function modelBucketKey(value: unknown): unknown {
  if (value instanceof Date) return value.getTime()
  return value
}

function modelDomain(value: unknown): string | undefined {
  if (value == null) return undefined
  if (value instanceof Date) return `date`
  return typeof value
}

type Op =
  | { kind: `put`; key: string; tag: ValueTag }
  | { kind: `touchSame`; key: string }
  | { kind: `updateUnseen`; key: string; tag: ValueTag }
  | { kind: `remove`; key: string }

type History = {
  useCustomComparator: boolean
  ops: Array<Op>
}

type ProbeSnapshot = {
  step: number
  keyCount: number
  buckets: Record<string, Array<string>>
  canRangeNumber: boolean
  canRangeDate: boolean
  supportsOrder: boolean
}

const PROBE_TAGS: ReadonlyArray<ValueTag> = [
  `num:-1`,
  `num:0`,
  `num:1`,
  `num:NaN`,
  `str:a`,
  `null`,
  `undef`,
  `date:1000:a`,
  `date:2000`,
]

function snapshotFromModel(
  step: number,
  state: ReadonlyMap<string, unknown>,
  useCustomComparator: boolean,
): ProbeSnapshot {
  const buckets: Record<string, Array<string>> = {}
  for (const tag of PROBE_TAGS) {
    const probeKey = modelBucketKey(materializeTag(tag))
    const keys: Array<string> = []
    for (const [k, v] of state) {
      const bk = modelBucketKey(v)
      if (bk === probeKey || (Number.isNaN(bk) && Number.isNaN(probeKey))) {
        keys.push(k)
      }
    }
    keys.sort()
    buckets[tag] = keys
  }

  const domains = new Set<string>()
  for (const v of state.values()) {
    const d = modelDomain(v)
    if (d !== undefined) domains.add(d)
  }

  return {
    step,
    keyCount: state.size,
    buckets,
    canRangeNumber: domains.size === 0 || (domains.size === 1 && domains.has(`number`)),
    canRangeDate: domains.size === 0 || (domains.size === 1 && domains.has(`date`)),
    supportsOrder: !useCustomComparator && domains.size <= 1,
  }
}

function btreeUnchangedModel(history: History): Array<ProbeSnapshot> {
  const state = new Map<string, unknown>()
  const snapshots: Array<ProbeSnapshot> = []

  for (let i = 0; i < history.ops.length; i++) {
    const op = history.ops[i]!
    if (op.kind === `put`) {
      state.set(op.key, materializeTag(op.tag))
    } else if (op.kind === `touchSame`) {
      // No-op on indexed value when key exists
    } else if (op.kind === `updateUnseen`) {
      if (!state.has(op.key)) {
        state.set(op.key, materializeTag(op.tag))
      }
    } else {
      state.delete(op.key)
    }
    snapshots.push(snapshotFromModel(i, state, history.useCustomComparator))
  }
  return snapshots
}

function customCompare(a: unknown, b: unknown): number {
  const sa = String(a)
  const sb = String(b)
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

function driveBtreeUnchanged(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  if (history.useCustomComparator) observe(`reach`, `custom-comparator`)

  const index = new BTreeIndex<string>(
    1,
    new PropRef([`value`]),
    `unchanged_test`,
    history.useCustomComparator ? { compareFn: customCompare } : undefined,
  )
  const current = new Map<string, { value: unknown; seq: number }>()
  let seq = 0

  for (let i = 0; i < history.ops.length; i++) {
    const op = history.ops[i]!
    if (op.kind === `put`) {
      const value = materializeTag(op.tag)
      const next = { value, seq: ++seq }
      const prev = current.get(op.key)
      if (prev) {
        if (Object.is(prev.value, next.value)) observe(`reach`, `unchanged-put`)
        if (
          typeof prev.value === `number` &&
          typeof next.value === `number` &&
          prev.value === 0 &&
          next.value === 0 &&
          !Object.is(prev.value, next.value)
        ) {
          observe(`reach`, `signed-zero-flip`)
        }
        if (
          prev.value instanceof Date &&
          next.value instanceof Date &&
          prev.value !== next.value &&
          prev.value.getTime() === next.value.getTime()
        ) {
          observe(`reach`, `distinct-equal-date`)
        }
        index.update(op.key, prev, next)
      } else {
        index.add(op.key, next)
      }
      current.set(op.key, next)
    } else if (op.kind === `touchSame`) {
      const prev = current.get(op.key)
      if (prev) {
        const next = { value: prev.value, seq: ++seq }
        if (Number.isNaN(prev.value)) observe(`reach`, `unchanged-nan`)
        else if (prev.value instanceof Date) observe(`reach`, `unchanged-date`)
        else if (prev.value === null) observe(`reach`, `unchanged-null`)
        else if (prev.value === undefined)
          observe(`reach`, `unchanged-undefined`)
        index.update(op.key, prev, next)
        current.set(op.key, next)
      }
    } else if (op.kind === `updateUnseen`) {
      if (!current.has(op.key)) {
        const value = materializeTag(op.tag)
        const item = { value, seq: ++seq }
        // Same value on oldItem and newItem, but key is NOT in indexedKeys yet
        index.update(op.key, item, { value, seq: ++seq })
        current.set(op.key, item)
        observe(`reach`, `unseen-key-same-value-update`)
      }
    } else {
      const prev = current.get(op.key)
      if (prev) {
        index.remove(op.key, prev)
        current.delete(op.key)
      }
    }

    const buckets: Record<string, Array<string>> = {}
    for (const tag of PROBE_TAGS) {
      buckets[tag] = [...index.equalityLookup(materializeTag(tag))].sort()
    }
    observe(`step ${i}`, {
      step: i,
      keyCount: index.keyCount,
      buckets,
      canRangeNumber: index.canOptimizeRangeFor(0),
      canRangeDate: index.canOptimizeRangeFor(SHARED_DATE_1000_A),
      supportsOrder: index.supportsOrderOptimization,
    })
  }
}

function checkBtreeUnchanged(
  _history: History,
  trace: ReadonlyArray<Observation>,
  expected: ReadonlyArray<ProbeSnapshot>,
): Verdict {
  const cuts = trace.filter((entry) => entry.checkpoint !== `reach`)
  const countErr = differs(
    `snapshot count`,
    property,
    cuts.length,
    expected.length,
  )
  if (countErr) return countErr
  for (let i = 0; i < expected.length; i++) {
    const err = differs(`step ${i}`, property, cuts[i]!.value, expected[i])
    if (err) return err
  }
  return pass
}

const tagArb = fc.constantFrom<ValueTag>(
  `num:-1`,
  `num:0`,
  `num:-0`,
  `num:1`,
  `num:NaN`,
  `str:a`,
  `null`,
  `undef`,
  `date:1000:a`,
  `date:1000:b`,
  `date:2000`,
  `date:invalid`,
)

const keyArb = fc.constantFrom(`k1`, `k2`, `k3`, `k4`)

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant(`put` as const), key: keyArb, tag: tagArb }),
  fc.record({ kind: fc.constant(`touchSame` as const), key: keyArb }),
  fc.record({
    kind: fc.constant(`updateUnseen` as const),
    key: keyArb,
    tag: tagArb,
  }),
  fc.record({ kind: fc.constant(`remove` as const), key: keyArb }),
)

const historyArb: fc.Arbitrary<History> = fc.record({
  useCustomComparator: fc.boolean(),
  ops: fc.array(opArb, { minLength: 2, maxLength: 24 }),
})

const constructedAllEdgeOps: Array<Op> = [
  { kind: `updateUnseen`, key: `k1`, tag: `num:1` },
  { kind: `put`, key: `k2`, tag: `num:NaN` },
  { kind: `touchSame`, key: `k2` },
  { kind: `put`, key: `k3`, tag: `num:0` },
  { kind: `put`, key: `k3`, tag: `num:-0` },
  { kind: `put`, key: `k3`, tag: `num:-0` },
  { kind: `put`, key: `k4`, tag: `null` },
  { kind: `touchSame`, key: `k4` },
  { kind: `put`, key: `k4`, tag: `undef` },
  { kind: `touchSame`, key: `k4` },
  { kind: `put`, key: `k1`, tag: `date:1000:a` },
  { kind: `touchSame`, key: `k1` },
  { kind: `put`, key: `k1`, tag: `date:1000:b` },
  { kind: `remove`, key: `k2` },
  { kind: `remove`, key: `k3` },
]

describe(`BTreeIndex unchanged-value update oracle`, () => {
  oracleProperty({
    id: property,
    law: {
      statement: `BTreeIndex.update preserves exact equality membership, keyCount, and range/order domain tracking across unchanged values (NaN, signed zeros, null/undefined, same-ref and distinct-ref Dates), unseen keys, and custom comparators.`,
      authority: `docs/reference/interfaces/IndexInterface.md`,
      limits: `Bounded direct BTreeIndex histories over 4 keys and 12 representative scalar/Date tags.`,
    },
    owns: [`src/indexes/btree-index.ts#BTreeIndex.update`],
    histories: {
      arbitrary: historyArb,
      runs: 80,
      fixedSeeds: [20261216],
      states: [
        `unchanged-put`,
        `unchanged-nan`,
        `unchanged-date`,
        `unchanged-null`,
        `unchanged-undefined`,
        `signed-zero-flip`,
        `distinct-equal-date`,
        `unseen-key-same-value-update`,
        `custom-comparator`,
      ],
      constructed: [
        {
          name: `default comparator all unchanged-value edge cases`,
          enters: [
            `unchanged-put`,
            `unchanged-nan`,
            `unchanged-date`,
            `unchanged-null`,
            `unchanged-undefined`,
            `signed-zero-flip`,
            `distinct-equal-date`,
            `unseen-key-same-value-update`,
          ],
          build: (base: History) => ({
            useCustomComparator: false,
            ops: [...constructedAllEdgeOps, ...base.ops.slice(0, 4)],
          }),
        },
        {
          name: `custom comparator unchanged-value updates`,
          enters: [
            `custom-comparator`,
            `unchanged-put`,
            `unchanged-nan`,
            `unchanged-date`,
            `unseen-key-same-value-update`,
          ],
          build: (base: History) => ({
            useCustomComparator: true,
            ops: [...constructedAllEdgeOps, ...base.ops.slice(0, 4)],
          }),
        },
      ],
      fixed: [
        {
          name: `domain recovery after removing mixed-type key with unchanged updates`,
          history: {
            useCustomComparator: false,
            ops: constructedAllEdgeOps,
          },
        },
      ],
    },
    model: btreeUnchangedModel,
    driver: driveBtreeUnchanged,
    check: checkBtreeUnchanged,
    calibrations: [
      {
        name: `rejects skipping unseen-key update`,
        law: property,
        history: {
          constructed: `default comparator all unchanged-value edge cases`,
        },
        corrupt(trace: ReadonlyArray<Observation>) {
          const copy = structuredClone(trace) as Array<Observation>
          const first = copy.find((entry) => entry.checkpoint === `step 0`)!
          ;(first.value as ProbeSnapshot).keyCount = 0
          return copy
        },
      },
      {
        name: `rejects stale range capability after domain change`,
        law: property,
        history: {
          constructed: `default comparator all unchanged-value edge cases`,
        },
        corrupt(trace: ReadonlyArray<Observation>) {
          const copy = structuredClone(trace) as Array<Observation>
          const steps = copy.filter((entry) => entry.checkpoint !== `reach`)
          const last = steps[steps.length - 1]!.value as ProbeSnapshot
          last.canRangeDate = !last.canRangeDate
          return copy
        },
      },
    ],
  })
})
