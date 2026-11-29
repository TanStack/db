/**
 * # Does an Index hold exactly the summed multiplicity of each value?
 *
 * Law and source: an `Index` maps each key to a consolidated multiset of
 * values. Adding `[value, m]` changes that value's multiplicity by `m` (a
 * zero multiplicity is a no-op), and `get(key)` returns one entry per distinct
 * value whose summed multiplicity is not zero, with no duplicate identities
 * and no zero-multiplicity entries. Presence (`hasPresence`,
 * `getConsolidatedMultiplicity`, `getPresenceKeys`) tracks the non-zero sum of
 * multiplicities per key. Two values are the same when they have the same D2
 * value identity (`equalHashValues`): `NaN` equals `NaN`, `-0` equals `0`,
 * values of different types differ, and distinct values that share a 32-bit
 * hash digest remain distinct. Join, reduce, orderBy, and top-K store their
 * state in an `Index`, so this law carries every operator that keys rows by
 * source key.
 *
 * Why an example can miss the failure: the Index stores an array value whose
 * first element is a string, number, or bigint under that element, the
 * prefix, and compares prefixes before falling back to a `ValueMap`. Integer
 * and string prefixes behave, so a prefix comparison that disagrees with `Map`
 * shows only for `NaN`. A promoted hash store that keys by 32-bit digest alone
 * passes uncollided tests and silently merges distinct values on a hash
 * collision. A large linear bucket passes when rows differ in their first field
 * and degrades to O(N^2) structural walks when a large shared-structure field
 * precedes the differing field. A live array iterator skips entries when a
 * removal splices the backing array mid-iteration.
 *
 * With `prefixIdentity`, the producer promises that a value's prefix
 * determines it, so values under one key with the same prefix are one value
 * whatever their payloads. Unprefixed values keep their structural identity;
 * merging them would join values that differ. Each history runs in both
 * modes.
 *
 * Model: `expectedIndex` sums multiplicities in plain `Map`s under a string
 * identity built from each value's type and printed value, or from its
 * prefix alone under `prefixIdentity`, and derives presence from the summed
 * key multiplicity. It does not call the Index, `hash`, or the prefix helper.
 *
 * History grammar: `ivm.index-refinement` keeps the original twelve-addition
 * two-key grammar. `ivm.index-bucket-promotion` adds up to twenty-four signed
 * additions (including zero multiplicity) across mixed and single-bucket
 * concentrated histories so generated runs and constructed histories both
 * exercise small linear buckets (`small-bucket`, <= 2 entries), hash-promoted
 * buckets (`hash-promoted-bucket`, > 2 entries), full drains without
 * promotion, and non-skipping mid-iteration deletion via `getIterator`.
 *
 * Collision-safety law (`ivm.index-hash-collision`): under forced 32-bit hash
 * collisions (and the documented `item-51277` / `item-90754` structural pair),
 * `Index`, `D2` `reduce`, and `D2` `join` must keep distinct structural values
 * separate on both sides of promotion, cancel matching copies, preserve
 * distinct `RegExp` instances with `lastIndex: NaN`, and never skip entries on
 * mid-iteration deletion.
 *
 * Update, threshold, reversed-field, and demotion work law
 * (`ivm.index-update-work`): a two-entry prefixed join update delta, its
 * initial insert, and `Index.append` must read `0` untouched trailing fields.
 * Small buckets (<= 2 distinct values) read `0` untouched trailing fields;
 * buckets past 2 promote to collision-safe hashed lookup with `0` peer reads
 * on retraction and bounded linear `O(N)` reads even when a heavy field
 * precedes the differing field; buckets that shrink back to 1 entry demote
 * back to the linear store so subsequent 2-entry updates again read `0`
 * untouched trailing fields.
 *
 * Atomic promotion error-retention law (`ivm.index-atomic-promotion`): when
 * `hash()` throws a boundary error (such as `TypeError` on a cyclic object)
 * during `ValueMap` promotion, `Index.addValue` must rethrow without wiping
 * previously installed entries or drifting key/presence state. (This law
 * enforces atomic retention on throw; it does not promise that cyclic values
 * are valid Index payloads.)
 *
 * Production driver: a fresh `Index` receives each addition through
 * `addValue`, `ivm.index-update-work` also exercises `append`, and
 * `ivm.index-hash-collision` also exercises `D2` `reduce` and `join`.
 *
 * Refinement check: after each addition, `get` holds consolidated entries (no
 * duplicate identities, no zero weights), `get`, `has`, and presence tracking
 * equal the model, and `get` agrees with `getIterator` in order.
 *
 * Calibrations: executable bound `calibrations` verify rejection of duplicate
 * unmerged entries, wrong multiplicities, stale presence keys, iterator
 * divergence, mid-iteration skipped entries, merged colliding entries across
 * `Index`/`reduce`/`join`, untouched-field reads, eager hashing below 2,
 * unpromoted peer scans past 2, O(N^2) reversed-field reads, missing demotion,
 * and non-atomic state loss or multiplicity drift on throw.
 *
 * Known omissions: compaction and structural payloads beyond scalars, prefixed
 * tuples, `RegExp` `lastIndex`, the update-work row shapes, colliding objects,
 * and cyclic promotion objects remain outside this owner.
 */
import { describe, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import { D2 } from '../src/d2.js'
import { MultiSet } from '../src/multiset.js'
import * as hashing from '../src/hashing/index.js'
import { join, output, reduce } from '../src/operators/index.js'
import { Index } from '../src/indexes.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../db/tests/oracle-property.js'
import { historyArbitrary } from './index-refinement-grammar-oracle.js'
import type {
  ConstructedHistory,
  Observation,
  Verdict,
} from '../../db/tests/oracle-property.js'
import type {
  Addition,
  Prefix,
  Value,
} from './index-refinement-grammar-oracle.js'

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

// `NaN` equals `NaN` and `-0` equals `0`; the type keeps 1, '1', and 1n apart.
function scalarIdentity(value: Prefix): string {
  if (typeof value === `number`) {
    return `number:${Number.isNaN(value) ? `NaN` : String(value === 0 ? 0 : value)}`
  }
  return `${typeof value}:${String(value)}`
}

type Mode = `structural` | `prefixIdentity`

function identity(value: Value, mode: Mode = `structural`): string {
  if (!Array.isArray(value)) return scalarIdentity(value)
  return mode === `prefixIdentity`
    ? `[${scalarIdentity(value[0])}]`
    : `[${scalarIdentity(value[0])},${scalarIdentity(value[1])}]`
}

function expectedIndex(
  additions: ReadonlyArray<Addition>,
  mode: Mode,
): Map<string, Map<string, number>> {
  const keys = new Map<string, Map<string, number>>()
  for (const { key, value, multiplicity } of additions) {
    if (multiplicity === 0) continue
    const values = keys.get(key) ?? new Map<string, number>()
    const id = identity(value, mode)
    const sum = (values.get(id) ?? 0) + multiplicity
    if (sum === 0) values.delete(id)
    else values.set(id, sum)
    if (values.size === 0) keys.delete(key)
    else keys.set(key, values)
  }
  return keys
}

// ---------------------------------------------------------------------------
// History grammar: `historyArbitrary`, in index-refinement-grammar-oracle.ts.
// Its fixed-seed census is in index-refinement-grammar.test.ts.
// ---------------------------------------------------------------------------

const add = (value: Value, multiplicity: number): Addition => ({
  key: `k1`,
  value,
  multiplicity,
})

// Each history cancels or merges `NaN`-prefixed values in a different layout.
const fixedHistories: ReadonlyArray<{
  name: string
  additions: Array<Addition>
}> = [
  {
    name: `a single NaN-prefixed value cancels`,
    additions: [add([Number.NaN, 0], 1), add([Number.NaN, 0], -1)],
  },
  {
    name: `two NaN-prefixed values share one prefix`,
    additions: [
      add([Number.NaN, 0], 1),
      add([Number.NaN, 1], 1),
      add([Number.NaN, 0], -1),
    ],
  },
  {
    name: `a NaN-prefixed value beside an unprefixed value`,
    additions: [add(5, 1), add([Number.NaN, 0], 1), add([Number.NaN, 0], -1)],
  },
  {
    name: `negative zero and zero share a prefix`,
    additions: [add([-0, 0], 1), add([0, 0], -1)],
  },
]

// ---------------------------------------------------------------------------
// Production driver and refinement check
// ---------------------------------------------------------------------------

type IndexPresence = {
  hasPresence: boolean
  consolidatedMultiplicity: number
  inPresenceKeys: boolean
}

type IndexSnapshot = {
  values: Map<string, number>
  duplicates: Array<string>
  zeroEntries: number
  has: boolean
  presence: IndexPresence
  get: Array<[Value, number]>
  iterator: Array<[Value, number]>
}

type MidIterDeleteSnapshot = {
  skipped: number
}

type ExpectedIndexCut = {
  values: Map<string, number>
  has: boolean
  presence: IndexPresence
}

function indexExpectations(
  additions: ReadonlyArray<Addition>,
  modes: ReadonlyArray<Mode>,
): Map<string, ExpectedIndexCut> {
  const expected = new Map<string, ExpectedIndexCut>()
  for (const mode of modes)
    for (const step of additions.keys()) {
      const model = expectedIndex(additions.slice(0, step + 1), mode)
      for (const key of [`k1`, `k2`]) {
        const values = model.get(key) ?? new Map<string, number>()
        let consolidatedMultiplicity = 0
        for (const mult of values.values()) consolidatedMultiplicity += mult
        const hasPresence = consolidatedMultiplicity !== 0
        expected.set(`${mode}: after addition ${step} for ${key}`, {
          values,
          has: model.has(key),
          presence: {
            hasPresence,
            consolidatedMultiplicity,
            inPresenceKeys: hasPresence,
          },
        })
      }
    }
  return expected
}

// Copy every public observation at its original per-addition cut, so later
// index changes cannot rewrite a prior get/iterator result. Record duplicate
// identities and zero-weight entries separately so consolidation bugs fail
// instead of being summed away.
function driveIndex(
  additions: ReadonlyArray<Addition>,
  modes: ReadonlyArray<Mode>,
  observe: (checkpoint: string, value: unknown) => void,
  trackReach = false,
) {
  let sawSmallBucket = false
  let sawPromotedBucket = false
  let skippedDuringMidIterDelete = 0
  for (const mode of modes) {
    const index = new Index<string, Value>({
      prefixIdentity: mode === `prefixIdentity`,
    })
    for (const [step, addition] of additions.entries()) {
      index.addValue(addition.key, [addition.value, addition.multiplicity])
      const presenceKeys = new Set(index.getPresenceKeys())
      for (const key of [`k1`, `k2`]) {
        const rawEntries = index.get(key)
        const values = new Map<string, number>()
        const duplicates: Array<string> = []
        let zeroEntries = 0
        for (const [value, multiplicity] of rawEntries) {
          if (multiplicity === 0) zeroEntries++
          const id = identity(value, mode)
          if (values.has(id)) duplicates.push(id)
          values.set(id, (values.get(id) ?? 0) + multiplicity)
        }
        if (trackReach && mode === `structural`) {
          const perPrefix = new Map<string, number>()
          for (const [entryValue] of rawEntries) {
            const bucket = Array.isArray(entryValue)
              ? scalarIdentity(entryValue[0])
              : `unprefixed`
            const count = (perPrefix.get(bucket) ?? 0) + 1
            perPrefix.set(bucket, count)
            if (count === 2) sawSmallBucket = true
            if (count > 2) sawPromotedBucket = true
          }
        }
        observe(`${mode}: after addition ${step} for ${key}`, {
          values,
          duplicates,
          zeroEntries,
          has: index.has(key),
          presence: {
            hasPresence: index.hasPresence(key),
            consolidatedMultiplicity: index.getConsolidatedMultiplicity(key),
            inPresenceKeys: presenceKeys.has(key),
          },
          get: structuredClone(rawEntries),
          iterator: structuredClone([...index.getIterator(key)]),
        } satisfies IndexSnapshot)
      }
    }
    if (trackReach && mode === `structural`) {
      // Deleting the yielded entry mid-iteration must not skip remaining
      // entries in either a 2-entry linear bucket or a promoted hash bucket.
      for (const size of [2, 4]) {
        const probe = new Index<string, Value>()
        for (let i = 0; i < size; i++) probe.addValue(`k1`, [i, 1])
        const seen = new Set<Value>()
        for (const [val, mult] of probe.getIterator(`k1`)) {
          seen.add(val)
          if (val === 0) probe.addValue(`k1`, [val, -mult])
        }
        if (seen.size !== size) skippedDuringMidIterDelete += size - seen.size
      }
    }
  }
  if (trackReach) {
    observe(`mid-iteration delete`, {
      skipped: skippedDuringMidIterDelete,
    } satisfies MidIterDeleteSnapshot)
    if (sawSmallBucket) observe(`reach`, `small-bucket`)
    if (sawPromotedBucket) observe(`reach`, `hash-promoted-bucket`)
  }
}

function checkIndex(
  trace: ReadonlyArray<Observation>,
  expected: Map<string, ExpectedIndexCut>,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    if (checkpoint === `mid-iteration delete`) {
      const actual = value as MidIterDeleteSnapshot
      const mismatch = differs(
        checkpoint,
        `non-skipping iterator`,
        actual.skipped,
        0,
      )
      if (mismatch) return mismatch
      continue
    }
    const actual = value as IndexSnapshot
    const model = expected.get(checkpoint)!
    const mismatch =
      differs(
        checkpoint,
        `consolidated entries`,
        { duplicates: actual.duplicates, zeroEntries: actual.zeroEntries },
        { duplicates: [], zeroEntries: 0 },
      ) ??
      differs(
        checkpoint,
        `summed multiplicities`,
        actual.values,
        model.values,
      ) ??
      differs(checkpoint, `key presence`, actual.has, model.has) ??
      differs(
        checkpoint,
        `consolidated presence`,
        actual.presence,
        model.presence,
      ) ??
      differs(checkpoint, `iterator agreement`, actual.get, actual.iterator)
    if (mismatch) return mismatch
  }
  return pass
}

// Keep generated base noise isolated on `k2` so `k1` deterministically builds
// a direct unprefixed or prefixed ValueMap, crosses the hash threshold, and
// drains all the way back to empty (`has('k1') === false`).
function buildPromotedAdditions(
  base: ReadonlyArray<Addition>,
  prefixed: boolean,
): Array<Addition> {
  const values: Array<Value> = Array.from({ length: 5 }, (_, idx) =>
    prefixed ? [`a`, idx] : idx,
  )
  return [
    ...base.slice(0, 2).map((item): Addition => ({ ...item, key: `k2` })),
    ...values.map((value) => add(value, 1)),
    // Update an entry inside the promoted hash bucket, then drain all five.
    add(values[0]!, 1),
    add(values[0]!, -1),
    ...values.map((value) => add(value, -1)),
  ]
}

function buildSmallDrainedAdditions(
  base: ReadonlyArray<Addition>,
): Array<Addition> {
  const unprefixed: Array<Value> = [0, 1]
  const prefixed: Array<Value> = [
    [`a`, 0],
    [`a`, 1],
  ]
  return [
    ...base.slice(0, 2).map((item): Addition => ({ ...item, key: `k2` })),
    // Zero-multiplicity no-op on an absent key before building small buckets.
    add(0, 0),
    ...unprefixed.map((value) => add(value, 1)),
    add(unprefixed[0]!, 0),
    ...unprefixed.map((value) => add(value, -1)),
    ...prefixed.map((value) => add(value, 1)),
    ...prefixed.map((value) => add(value, -1)),
  ]
}

const promotedBucketValueArb: fc.Arbitrary<Value> = fc.oneof(
  fc.tuple(
    fc.constantFrom<Prefix>(Number.NaN, 0, -0, 1, `1`, BigInt(1), `a`),
    fc.oneof(fc.integer({ min: 0, max: 15 }), fc.constantFrom(`x`)),
  ),
  fc.integer({ min: 0, max: 15 }),
  fc.constantFrom<Value>(`u`),
)

const concentratedBucketArb = (
  value: fc.Arbitrary<Value>,
): fc.Arbitrary<Array<Addition>> =>
  fc.array(
    fc.record({
      key: fc.constant(`k1` as const),
      value,
      multiplicity: fc.constantFrom(-1, 0, 1, 2),
    }),
    { minLength: 6, maxLength: 16 },
  )

// Pure combinators without `.map`/`.chain` keep every branch shrinkable while
// letting generated histories enter both mixed multi-key buckets and
// single-bucket promotions past the hash threshold.
const promotedBucketArbitrary: fc.Arbitrary<Array<Addition>> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.array(
      fc.record({
        key: fc.constantFrom(`k1` as const, `k2` as const),
        value: promotedBucketValueArb,
        multiplicity: fc.constantFrom(-2, -1, 0, 1, 2),
      }),
      { maxLength: 24 },
    ),
  },
  {
    weight: 1,
    arbitrary: concentratedBucketArb(
      fc.tuple(fc.constant(`a` as Prefix), fc.integer({ min: 0, max: 15 })),
    ),
  },
  {
    weight: 1,
    arbitrary: concentratedBucketArb(fc.integer({ min: 0, max: 15 })),
  },
  {
    weight: 1,
    arbitrary: concentratedBucketArb(
      fc.tuple(
        fc.constant(Number.NaN as Prefix),
        fc.integer({ min: 0, max: 15 }),
      ),
    ),
  },
)

const promotionConstructed: ReadonlyArray<ConstructedHistory<Array<Addition>>> =
  [
    {
      name: `prefixed bucket promoted past hash threshold and drained`,
      enters: [`small-bucket`, `hash-promoted-bucket`],
      build: (base) => buildPromotedAdditions(base, true),
    },
    {
      name: `unprefixed bucket promoted past hash threshold and drained`,
      enters: [`small-bucket`, `hash-promoted-bucket`],
      build: (base) => buildPromotedAdditions(base, false),
    },
    {
      name: `small linear buckets drained to empty without promotion`,
      enters: [`small-bucket`],
      build: (base) => buildSmallDrainedAdditions(base),
    },
  ]

function corruptFirstIndexCut(
  trace: ReadonlyArray<Observation>,
  mutate: (snapshot: IndexSnapshot) => IndexSnapshot,
): Array<Observation> {
  let corrupted = false
  return trace.map((entry) => {
    if (
      corrupted ||
      entry.checkpoint === `reach` ||
      entry.checkpoint === `mid-iteration delete`
    )
      return entry
    corrupted = true
    return { ...entry, value: mutate(entry.value as IndexSnapshot) }
  })
}

// ---------------------------------------------------------------------------
// Update, threshold, reversed-field, and demotion work oracle:
// 1. A 2-entry update delta and reference-identical retraction must not read
//    untouched trailing fields of row objects (including initial insert).
// 2. Small buckets (<= 2 distinct values) must not read untouched trailing
//    fields; buckets past 2 promote to hashed lookup (0 peer reads on
//    retraction) and bound worst-case reversed-field reads to O(N).
// 3. A promoted bucket that shrinks back to 1 entry demotes back to linear
//    storage so subsequent 2-entry updates again read 0 untouched fields.
// ---------------------------------------------------------------------------

type UpdateWorkHistory = {
  prefix: Prefix
  before: number
  after: number
  retractFirst: boolean
  bucketSize: number
}

const updateWorkArbitrary: fc.Arbitrary<UpdateWorkHistory> = fc.record({
  prefix: fc.constantFrom<Prefix>(Number.NaN, 1, `row-1`, BigInt(1), 0, -0),
  before: fc.integer({ min: 0, max: 50 }),
  after: fc.integer({ min: 51, max: 100 }),
  retractFirst: fc.boolean(),
  bucketSize: fc.integer({ min: 2, max: 10 }),
})

type UpdateWorkCut = {
  entries: Array<[number, number]>
  has: boolean
  iteratorAgrees: boolean
  untouchedReads: number
}

type BucketWorkCut = {
  size: number
  smallBucketHeavyReads: number
  postPromotionPeerReads: number
  iteratorAgrees: boolean
}

type ReversedAndDemotionCut = {
  reversedBounded: boolean
  demotedHeavyReads: number
}

type UpdateWorkExpected = {
  delta: UpdateWorkCut
  appended: UpdateWorkCut
  bucket: BucketWorkCut
  reversedAndDemotion: ReversedAndDemotionCut
}

function driveUpdateWork(
  history: UpdateWorkHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  let untouchedReads = 0
  const makeRow = (version: number) => ({
    id: history.prefix,
    version,
    get heavy() {
      untouchedReads++
      return `untouched-payload`
    },
  })
  const oldRow = makeRow(history.before)
  const newRow = makeRow(history.after)
  type Tuple = [Prefix, { doc: ReturnType<typeof makeRow> }, string]

  const entriesOf = (index: Index<string, Tuple>) => {
    const raw = index.get(`join-key`)
    const iterEntries = [...index.getIterator(`join-key`)]
    const entries: Array<[number, number]> = raw
      .map(([tuple, mult]): [number, number] => [tuple[1].doc.version, mult])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    const iteratorAgrees =
      raw.length === iterEntries.length &&
      raw.every(
        (entry, idx) =>
          entry[0] === iterEntries[idx]![0] &&
          entry[1] === iterEntries[idx]![1],
      )
    return { entries, iteratorAgrees }
  }

  const stateIndex = new Index<string, Tuple>()
  stateIndex.addValue(`join-key`, [
    [history.prefix, { doc: oldRow }, `join-key`],
    1,
  ])

  const deltaIndex = new Index<string, Tuple>()
  const retract: [Tuple, number] = [
    [history.prefix, { doc: oldRow }, `join-key`],
    -1,
  ]
  const insert: [Tuple, number] = [
    [history.prefix, { doc: newRow }, `join-key`],
    1,
  ]
  for (const entry of history.retractFirst
    ? [retract, insert]
    : [insert, retract]) {
    deltaIndex.addValue(`join-key`, entry)
  }

  const deltaObs = entriesOf(deltaIndex)
  observe(`after delta`, {
    entries: deltaObs.entries,
    has: deltaIndex.has(`join-key`),
    iteratorAgrees: deltaObs.iteratorAgrees,
    untouchedReads,
  } satisfies UpdateWorkCut)

  stateIndex.append(deltaIndex)

  const stateObs = entriesOf(stateIndex)
  observe(`after append`, {
    entries: stateObs.entries,
    has: stateIndex.has(`join-key`),
    iteratorAgrees: stateObs.iteratorAgrees,
    untouchedReads,
  } satisfies UpdateWorkCut)

  // Threshold work check: up to 2 distinct rows stay linear (0 heavy reads);
  // past 2 distinct rows, promotion hashes so retracting the last row reads 0
  // peer entries' version fields.
  let smallBucketHeavyReads = 0
  let postPromotionPeerReads = 0
  let measuringSmall = true
  let measuringPeers = false
  type BucketRow = {
    id: Prefix
    readonly version: number
    readonly heavy: string
  }
  type BucketTuple = [Prefix, BucketRow]
  const bucketIndex = new Index<string, BucketTuple>()

  for (let i = 0; i < history.bucketSize; i++) {
    if (i === 2) measuringSmall = false
    const isPeer = i < history.bucketSize - 1
    const row: BucketRow = {
      id: history.prefix,
      get version() {
        if (measuringPeers && isPeer) postPromotionPeerReads++
        return i
      },
      get heavy() {
        if (measuringSmall) smallBucketHeavyReads++
        return `heavy-${i}`
      },
    }
    bucketIndex.addValue(`bucket-key`, [[history.prefix, row], 1])
  }

  if (history.bucketSize >= 3) {
    const targetVersion = history.bucketSize - 1
    const probeRow: BucketRow = {
      id: history.prefix,
      version: targetVersion,
      heavy: `heavy-${targetVersion}`,
    }
    measuringPeers = true
    bucketIndex.addValue(`bucket-key`, [[history.prefix, probeRow], -1])
    measuringPeers = false
  }

  const bucketGet = bucketIndex.get(`bucket-key`)
  const bucketIter = [...bucketIndex.getIterator(`bucket-key`)]
  const bucketIterAgrees =
    bucketGet.length === bucketIter.length &&
    bucketGet.every(
      (entry, idx) =>
        entry[0] === bucketIter[idx]![0] && entry[1] === bucketIter[idx]![1],
    )

  observe(`after bucket`, {
    size: bucketGet.length,
    smallBucketHeavyReads,
    postPromotionPeerReads,
    iteratorAgrees: bucketIterAgrees,
  } satisfies BucketWorkCut)

  // Reversed field order `{ heavy, version }` (fresh copies without shared ref)
  // must stay linear O(N) instead of O(N^2) structural scans across 8 rows.
  let reversedHeavyReads = 0
  const reversedIndex = new Index<
    string,
    [Prefix, { heavy: string; version: number }]
  >()
  const reversedCount = 8
  for (let i = 0; i < reversedCount; i++) {
    reversedIndex.addValue(`rev-key`, [
      [
        history.prefix,
        {
          get heavy() {
            reversedHeavyReads++
            return `shared-payload`
          },
          version: i,
        },
      ],
      1,
    ])
  }

  // Demotion work check: promote past 2 entries, shrink back to 1 entry, then
  // verify a subsequent 2-entry update avoids hashing untouched trailing fields.
  let demotedHeavyReads = 0
  const demoteIndex = new Index<string, BucketTuple>()
  const promotedRows = Array.from({ length: 4 }, (_, i) => ({
    id: history.prefix,
    version: i,
    get heavy() {
      return `heavy-${i}`
    },
  }))
  for (const row of promotedRows) {
    demoteIndex.addValue(`demote-key`, [[history.prefix, row], 1])
  }
  for (let i = 1; i < promotedRows.length; i++) {
    demoteIndex.addValue(`demote-key`, [[history.prefix, promotedRows[i]!], -1])
  }
  demoteIndex.addValue(`demote-key`, [
    [
      history.prefix,
      {
        id: history.prefix,
        version: 999,
        get heavy() {
          demotedHeavyReads++
          return `heavy-999`
        },
      },
    ],
    1,
  ])

  observe(`after reversed and demotion`, {
    reversedBounded: reversedHeavyReads <= reversedCount * 2,
    demotedHeavyReads,
  } satisfies ReversedAndDemotionCut)

  observe(
    `reach`,
    history.retractFirst ? `retract-first-update` : `insert-first-update`,
  )
  observe(
    `reach`,
    history.bucketSize <= 2 ? `small-bucket-work` : `promoted-bucket-work`,
  )
}

function checkUpdateWork(
  _history: UpdateWorkHistory,
  trace: ReadonlyArray<Observation>,
  expected: UpdateWorkExpected,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    if (checkpoint === `after delta` || checkpoint === `after append`) {
      const actual = value as UpdateWorkCut
      const model =
        checkpoint === `after delta` ? expected.delta : expected.appended
      const versionLaw =
        checkpoint === `after delta` ? `delta versions` : `state versions`
      const mismatch =
        differs(checkpoint, versionLaw, actual.entries, model.entries) ??
        differs(checkpoint, `key presence`, actual.has, model.has) ??
        differs(
          checkpoint,
          `iterator agreement`,
          actual.iteratorAgrees,
          model.iteratorAgrees,
        ) ??
        differs(
          checkpoint,
          `bounded update work`,
          actual.untouchedReads,
          model.untouchedReads,
        )
      if (mismatch) return mismatch
    } else if (checkpoint === `after bucket`) {
      const actual = value as BucketWorkCut
      const mismatch =
        differs(checkpoint, `bucket size`, actual.size, expected.bucket.size) ??
        differs(
          checkpoint,
          `iterator agreement`,
          actual.iteratorAgrees,
          expected.bucket.iteratorAgrees,
        ) ??
        differs(
          checkpoint,
          `bounded small-bucket work`,
          actual.smallBucketHeavyReads,
          expected.bucket.smallBucketHeavyReads,
        ) ??
        differs(
          checkpoint,
          `bounded promoted lookup`,
          actual.postPromotionPeerReads,
          expected.bucket.postPromotionPeerReads,
        )
      if (mismatch) return mismatch
    } else if (checkpoint === `after reversed and demotion`) {
      const actual = value as ReversedAndDemotionCut
      const mismatch =
        differs(
          checkpoint,
          `bounded reversed-field work`,
          actual.reversedBounded,
          expected.reversedAndDemotion.reversedBounded,
        ) ??
        differs(
          checkpoint,
          `demoted bucket work`,
          actual.demotedHeavyReads,
          expected.reversedAndDemotion.demotedHeavyReads,
        )
      if (mismatch) return mismatch
    }
  }
  return pass
}

// ---------------------------------------------------------------------------
// Atomic promotion error-retention oracle: when `hash()` throws during
// ValueMap promotion (e.g. on a cyclic object), previously installed entries
// and presence stay intact.
// ---------------------------------------------------------------------------

type AtomicPromotionHistory = {
  prefixed: boolean
  cyclicAt: number
  multiplicity: number
}

const atomicPromotionArbitrary: fc.Arbitrary<AtomicPromotionHistory> =
  fc.record({
    prefixed: fc.boolean(),
    cyclicAt: fc.integer({ min: 0, max: 2 }),
    multiplicity: fc.constantFrom(-2, -1, 1, 2),
  })

type AtomicPromotionSnapshot = {
  threw: boolean
  getEntries: Array<[number, number]>
  iteratorEntries: Array<[number, number]>
  iteratorOrderAgrees: boolean
  has: boolean
  presence: IndexPresence
}

type CyclicRow = { id: number; self?: CyclicRow }
type AtomicValue = CyclicRow | [`p`, CyclicRow]

function projectAtomicEntries(
  entries: Iterable<[AtomicValue, number]>,
): Array<[number, number]> {
  const projected: Array<[number, number]> = []
  for (const [value, mult] of entries) {
    projected.push([Array.isArray(value) ? value[1].id : value.id, mult])
  }
  return projected.sort((a, b) => a[0] - b[0] || a[1] - b[1])
}

function driveAtomicPromotion(
  history: AtomicPromotionHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const index = new Index<string, AtomicValue>()
  const makeValue = (id: number): AtomicValue => {
    const row: CyclicRow = { id }
    if (id === history.cyclicAt) row.self = row
    return history.prefixed ? [`p`, row] : row
  }

  for (let i = 0; i < 2; i++) {
    index.addValue(`k1`, [makeValue(i), 1])
  }

  let threw = false
  try {
    index.addValue(`k1`, [makeValue(2), history.multiplicity])
  } catch (error) {
    threw = error instanceof TypeError
  }

  const rawGet = index.get(`k1`)
  const rawIter = [...index.getIterator(`k1`)]
  const iteratorOrderAgrees =
    rawGet.length === rawIter.length &&
    rawGet.every((e, i) => e[0] === rawIter[i]![0] && e[1] === rawIter[i]![1])

  observe(`after failed promotion`, {
    threw,
    getEntries: projectAtomicEntries(rawGet),
    iteratorEntries: projectAtomicEntries(rawIter),
    iteratorOrderAgrees,
    has: index.has(`k1`),
    presence: {
      hasPresence: index.hasPresence(`k1`),
      consolidatedMultiplicity: index.getConsolidatedMultiplicity(`k1`),
      inPresenceKeys: new Set(index.getPresenceKeys()).has(`k1`),
    },
  } satisfies AtomicPromotionSnapshot)

  observe(
    `reach`,
    history.cyclicAt < 2
      ? history.prefixed
        ? `existing-cyclic-prefixed`
        : `existing-cyclic-unprefixed`
      : `incoming-cyclic`,
  )
}

function checkAtomicPromotion(
  _history: AtomicPromotionHistory,
  trace: ReadonlyArray<Observation>,
  expected: AtomicPromotionSnapshot,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as AtomicPromotionSnapshot
    const mismatch =
      differs(checkpoint, `promotion error`, actual.threw, expected.threw) ??
      differs(
        checkpoint,
        `atomic entry retention`,
        actual.getEntries,
        expected.getEntries,
      ) ??
      differs(
        checkpoint,
        `iterator retention`,
        actual.iteratorEntries,
        expected.iteratorEntries,
      ) ??
      differs(
        checkpoint,
        `iterator order agreement`,
        actual.iteratorOrderAgrees,
        expected.iteratorOrderAgrees,
      ) ??
      differs(checkpoint, `key presence`, actual.has, expected.has) ??
      differs(
        checkpoint,
        `atomic presence retention`,
        actual.presence,
        expected.presence,
      )
    if (mismatch) return mismatch
  }
  return pass
}

// ---------------------------------------------------------------------------
// Deep cached-hash value oracle: deep structural values whose hashes were
// cached bottom-up (exceeding JS call-stack recursion depth, in both
// single-key and multi-key chains) must retract cleanly against equal copies
// and remain distinct from leaf-differing copies across single-value
// transitions, PrefixMap entries, linear ValueMaps, and promoted ValueMaps.
// ---------------------------------------------------------------------------

type DeepCachedHistory = {
  depth: number
  shape: `chain` | `multi-key`
  prefixed: boolean
  mode: `retract-equal` | `keep-distinct` | `promote-and-retract`
}

const deepCachedArbitrary: fc.Arbitrary<DeepCachedHistory> = fc.record({
  depth: fc.constantFrom(3000, 4000),
  shape: fc.constantFrom(`chain`, `multi-key`),
  prefixed: fc.boolean(),
  mode: fc.constantFrom(
    `retract-equal`,
    `keep-distinct`,
    `promote-and-retract`,
  ),
})

type DeepCachedNode = {
  leaf?: number
  next?: DeepCachedNode
  tag?: number
}

type DeepCachedValue = DeepCachedNode | [`p`, DeepCachedNode]

type DeepCachedExpected = {
  threw: boolean
  leaves: Array<[number, number]>
  has: boolean
  presence: IndexPresence
  iteratorAgrees: boolean
}

function buildDeepCached(
  depth: number,
  shape: `chain` | `multi-key`,
  leaf: number,
): DeepCachedNode {
  let node: DeepCachedNode = { leaf }
  hashing.hash(node)
  for (let i = 0; i < depth; i++) {
    node = shape === `multi-key` ? { next: node, tag: i } : { next: node }
    if (i % 500 === 0) hashing.hash(node)
  }
  hashing.hash(node)
  return node
}

function readDeepLeaf(value: DeepCachedValue): number {
  let node: DeepCachedNode = Array.isArray(value) ? value[1] : value
  while (node.next !== undefined) node = node.next
  return node.leaf!
}

function expectedDeepCached(history: DeepCachedHistory): DeepCachedExpected {
  if (history.mode === `retract-equal`) {
    return {
      threw: false,
      leaves: [],
      has: false,
      presence: {
        hasPresence: false,
        consolidatedMultiplicity: 0,
        inPresenceKeys: false,
      },
      iteratorAgrees: true,
    }
  }
  if (history.mode === `keep-distinct`) {
    return {
      threw: false,
      leaves: [[2, 1]],
      has: true,
      presence: {
        hasPresence: true,
        consolidatedMultiplicity: 1,
        inPresenceKeys: true,
      },
      iteratorAgrees: true,
    }
  }
  return {
    threw: false,
    leaves: [
      [1, 1],
      [3, 1],
    ],
    has: true,
    presence: {
      hasPresence: true,
      consolidatedMultiplicity: 2,
      inPresenceKeys: true,
    },
    iteratorAgrees: true,
  }
}

function driveDeepCached(
  history: DeepCachedHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const wrap = (leaf: number): DeepCachedValue => {
    const deep = buildDeepCached(history.depth, history.shape, leaf)
    return history.prefixed ? [`p`, deep] : deep
  }

  const index = new Index<string, DeepCachedValue>()
  let threw = false
  try {
    if (history.mode === `retract-equal`) {
      index.addValue(`k1`, [wrap(1), 1])
      index.addValue(`k1`, [wrap(1), -1])
    } else if (history.mode === `keep-distinct`) {
      index.addValue(`k1`, [wrap(1), 1])
      index.addValue(`k1`, [wrap(2), 1])
      index.addValue(`k1`, [wrap(1), -1])
    } else {
      index.addValue(`k1`, [wrap(1), 1])
      index.addValue(`k1`, [wrap(2), 1])
      index.addValue(`k1`, [wrap(3), 1])
      index.addValue(`k1`, [wrap(2), -1])
    }
  } catch {
    threw = true
  }

  const raw = index.get(`k1`)
  const iter = [...index.getIterator(`k1`)]
  const iteratorAgrees =
    raw.length === iter.length &&
    raw.every((e, i) => e[0] === iter[i]![0] && e[1] === iter[i]![1])
  const leaves: Array<[number, number]> = raw
    .map(([v, m]): [number, number] => [readDeepLeaf(v), m])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])

  observe(`after deep cached history`, {
    threw,
    leaves,
    has: index.has(`k1`),
    presence: {
      hasPresence: index.hasPresence(`k1`),
      consolidatedMultiplicity: index.getConsolidatedMultiplicity(`k1`),
      inPresenceKeys: new Set(index.getPresenceKeys()).has(`k1`),
    },
    iteratorAgrees,
  } satisfies DeepCachedExpected)

  observe(`reach`, history.mode)
  if (history.shape === `multi-key`) observe(`reach`, `multi-key-stack`)
}

function checkDeepCached(
  _history: DeepCachedHistory,
  trace: ReadonlyArray<Observation>,
  expected: DeepCachedExpected,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as DeepCachedExpected
    const mismatch =
      differs(checkpoint, `no stack overflow`, actual.threw, expected.threw) ??
      differs(
        checkpoint,
        `deep multiset entries`,
        actual.leaves,
        expected.leaves,
      ) ??
      differs(checkpoint, `key presence`, actual.has, expected.has) ??
      differs(
        checkpoint,
        `consolidated presence`,
        actual.presence,
        expected.presence,
      ) ??
      differs(
        checkpoint,
        `iterator agreement`,
        actual.iteratorAgrees,
        expected.iteratorAgrees,
      )
    if (mismatch) return mismatch
  }
  return pass
}

// ---------------------------------------------------------------------------
// Hash-collision safety oracle: under forced 32-bit hash collisions, Index,
// D2 reduce, and D2 join must keep distinct structural values separate on both
// sides of promotion, preserve RegExp lastIndex: NaN distinctness, and never
// skip entries during mid-iteration deletion.
// ---------------------------------------------------------------------------

type CollisionStep = {
  id: number
  multiplicity: number
}

type CollisionHistory = {
  prefixed: boolean
  steps: Array<CollisionStep>
}

const collisionArbitrary: fc.Arbitrary<CollisionHistory> = fc.record({
  prefixed: fc.boolean(),
  steps: fc.array(
    fc.record({
      id: fc.integer({ min: 0, max: 9 }),
      multiplicity: fc.constantFrom(-2, -1, 1, 2),
    }),
    { minLength: 1, maxLength: 16 },
  ),
})

type CollisionRow = { id: string; value: number }
type CollisionValue = CollisionRow | [`p`, CollisionRow]

type CollisionExpected = {
  indexEntries: Array<[string, number]>
  has: boolean
  presence: IndexPresence
  reduceIds: Array<string>
  joinIds: Array<string>
  regexpNaNDistinct: boolean
  midIterSkipped: number
  postDeleteRehashCalls: number
}

type CollisionObserved = CollisionExpected & {
  iteratorAgrees: boolean
}

function expectedCollision(history: CollisionHistory): CollisionExpected {
  const counts = new Map<string, number>()
  for (const { id, multiplicity } of history.steps) {
    const label = `item-${id}`
    const next = (counts.get(label) ?? 0) + multiplicity
    if (next === 0) counts.delete(label)
    else counts.set(label, next)
  }
  const indexEntries = [...counts.entries()].sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  )
  let consolidatedMultiplicity = 0
  for (const [, mult] of indexEntries) consolidatedMultiplicity += mult
  const hasPresence = consolidatedMultiplicity !== 0
  const positiveIds = indexEntries
    .filter(([, mult]) => mult > 0)
    .flatMap(([label, mult]) => Array.from({ length: mult }, () => label))
  const reduceIds =
    indexEntries.length > 0
      ? [indexEntries.map(([label, mult]) => `${label}:${mult}`).join(`,`)]
      : []
  return {
    indexEntries,
    has: indexEntries.length > 0,
    presence: {
      hasPresence,
      consolidatedMultiplicity,
      inPresenceKeys: hasPresence,
    },
    reduceIds,
    joinIds: positiveIds,
    regexpNaNDistinct: true,
    midIterSkipped: 0,
    postDeleteRehashCalls: 1,
  }
}

function driveCollision(
  history: CollisionHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const spy = vi.spyOn(hashing, `hash`).mockReturnValue(7)
  try {
    const index = new Index<string, CollisionValue>()
    let maxBucket = 0
    let drained = false

    // Also drive D2 reduce and D2 join as receiving witnesses under the same
    // forced hash collisions.
    const reduceGraph = new D2()
    const reduceInput = reduceGraph.newInput<[string, CollisionRow]>()
    const reduceOut = new Map<string, number>()
    reduceInput.pipe(
      reduce((values) => {
        if (values.length === 0) return []
        const key = values
          .map(([row, mult]) => `${row.id}:${mult}`)
          .sort()
          .join(`,`)
        return [[key, 1]]
      }),
      output((msg) => {
        for (const [[, summary], mult] of msg.getInner()) {
          const next = (reduceOut.get(summary) ?? 0) + mult
          if (next === 0) reduceOut.delete(summary)
          else reduceOut.set(summary, next)
        }
      }),
    )
    reduceGraph.finalize()

    const joinGraph = new D2()
    const leftInput = joinGraph.newInput<[string, CollisionRow]>()
    const rightInput = joinGraph.newInput<[string, string]>()
    const joinOut = new Map<string, number>()
    leftInput.pipe(
      join(rightInput, `inner`),
      output((msg) => {
        for (const [[, [row]], mult] of msg.getInner()) {
          if (row === null) continue
          const next = (joinOut.get(row.id) ?? 0) + mult
          if (next === 0) joinOut.delete(row.id)
          else joinOut.set(row.id, next)
        }
      }),
    )
    joinGraph.finalize()
    rightInput.sendData(
      new MultiSet([[`k1`, `R`]].map((x) => [x as [string, string], 1])),
    )
    joinGraph.run()

    for (const { id, multiplicity } of history.steps) {
      const row: CollisionRow = { id: `item-${id}`, value: id }
      const entry: CollisionValue = history.prefixed ? [`p`, row] : row
      index.addValue(`k1`, [entry, multiplicity])
      const count = index.get(`k1`).length
      if (count > maxBucket) maxBucket = count
      if (maxBucket > 0 && count === 0) drained = true

      reduceInput.sendData(
        new MultiSet([[[`k1`, { id: `item-${id}`, value: id }], multiplicity]]),
      )
      reduceGraph.run()

      leftInput.sendData(
        new MultiSet([[[`k1`, { id: `item-${id}`, value: id }], multiplicity]]),
      )
      joinGraph.run()
    }

    const raw = index.get(`k1`)
    const iter = [...index.getIterator(`k1`)]
    const iteratorAgrees =
      raw.length === iter.length &&
      raw.every((e, i) => e[0] === iter[i]![0] && e[1] === iter[i]![1])
    const indexEntries: Array<[string, number]> = raw
      .map(([v, m]): [string, number] => [Array.isArray(v) ? v[1].id : v.id, m])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))

    // Separate RegExp instances with lastIndex = NaN remain distinct on both
    // sides of promotion (matching D2 value identity / equalHashValues).
    const reIndex = new Index<string, RegExp>()
    const makeNaNRe = () => {
      const re = /same/g
      re.lastIndex = Number.NaN
      return re
    }
    for (let i = 0; i < 4; i++) reIndex.addValue(`re`, [makeNaNRe(), 1])
    const regexpNaNDistinct = reIndex.get(`re`).length === 4

    // Mid-iteration deletion inside a promoted colliding bucket must not skip.
    const iterIndex = new Index<string, CollisionRow>()
    for (let i = 0; i < 4; i++) {
      iterIndex.addValue(`k1`, [{ id: `c-${i}`, value: i }, 1])
    }
    const seenIds = new Set<string>()
    for (const [val, mult] of iterIndex.getIterator(`k1`)) {
      seenIds.add(val.id)
      if (val.id === `c-0`) iterIndex.addValue(`k1`, [val, -mult])
    }
    const midIterSkipped = 4 - seenIds.size
    // Three colliding entries still remain in the promoted hash map; adding a
    // fourth must hash only the incoming entry, not prematurely demote & rehash.
    spy.mockClear()
    iterIndex.addValue(`k1`, [{ id: `c-4`, value: 4 }, 1])
    const postDeleteRehashCalls = spy.mock.calls.length

    const reduceIds = [...reduceOut.entries()]
      .filter(([, m]) => m > 0)
      .map(([k]) => k)
      .sort()
    const joinIds = [...joinOut.entries()]
      .filter(([, m]) => m > 0)
      .flatMap(([k, m]) => Array.from({ length: m }, () => k))
      .sort()

    observe(`after colliding history`, {
      indexEntries,
      iteratorAgrees,
      has: index.has(`k1`),
      presence: {
        hasPresence: index.hasPresence(`k1`),
        consolidatedMultiplicity: index.getConsolidatedMultiplicity(`k1`),
        inPresenceKeys: new Set(index.getPresenceKeys()).has(`k1`),
      },
      reduceIds,
      joinIds,
      regexpNaNDistinct,
      midIterSkipped,
      postDeleteRehashCalls,
    } satisfies CollisionObserved)

    if (maxBucket === 2) observe(`reach`, `colliding-small-bucket`)
    if (maxBucket >= 3) {
      observe(`reach`, `colliding-small-bucket`)
      observe(`reach`, `colliding-promoted-bucket`)
    }
    if (drained) observe(`reach`, `colliding-drain`)
  } finally {
    spy.mockRestore()
  }
}

function checkCollision(
  _history: CollisionHistory,
  trace: ReadonlyArray<Observation>,
  expected: CollisionExpected,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as CollisionObserved
    const mismatch =
      differs(
        checkpoint,
        `collision-safe index entries`,
        actual.indexEntries,
        expected.indexEntries,
      ) ??
      differs(checkpoint, `iterator agreement`, actual.iteratorAgrees, true) ??
      differs(checkpoint, `key presence`, actual.has, expected.has) ??
      differs(
        checkpoint,
        `consolidated presence`,
        actual.presence,
        expected.presence,
      ) ??
      differs(
        checkpoint,
        `collision-safe reduce`,
        actual.reduceIds,
        expected.reduceIds,
      ) ??
      differs(
        checkpoint,
        `collision-safe join`,
        actual.joinIds,
        expected.joinIds,
      ) ??
      differs(
        checkpoint,
        `regexp NaN consistency`,
        actual.regexpNaNDistinct,
        expected.regexpNaNDistinct,
      ) ??
      differs(
        checkpoint,
        `non-skipping colliding iterator`,
        actual.midIterSkipped,
        expected.midIterSkipped,
      ) ??
      differs(
        checkpoint,
        `no colliding-bucket thrashing`,
        actual.postDeleteRehashCalls,
        expected.postDeleteRehashCalls,
      )
    if (mismatch) return mismatch
  }
  return pass
}

// ---------------------------------------------------------------------------
// Campaigns. The fixed and random campaigns run the same property, grammar,
// check, and budget. A seed alone reseeds the random campaign. A path replay
// of INDEX_REFINEMENT_PROPERTY runs its recorded history, and every other
// test in this file stands aside.

describe(`Index refinement oracle`, () => {
  // Preserve both storage modes and every get/has/presence/iterator cut.
  oracleProperty({
    id: `ivm.index-refinement`,
    law: {
      statement: `After each addition the Index get/has/presence observations hold consolidated entries matching independently summed multiplicities, and get agrees with getIterator in order, in both structural and prefixIdentity modes.`,
      authority: `Existing Index multiset and prefixIdentity contract documented above.`,
      limits: `At most twelve signed additions to two keys over the original primitive/prefixed domain; bucket promotion across the hash threshold is covered by ivm.index-bucket-promotion.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.getIterator`,
    ],
    histories: {
      arbitrary: historyArbitrary,
      runs: 300,
      fixedSeeds: [20260930],
    },
    model: (additions) =>
      indexExpectations(additions, [`structural`, `prefixIdentity`]),
    driver: (additions, observe) =>
      driveIndex(additions, [`structural`, `prefixIdentity`], observe, false),
    check: (_additions, trace, expected) => checkIndex(trace, expected),
  })

  oracleProperty({
    id: `ivm.index-bucket-promotion`,
    law: {
      statement: `After each addition the Index get/has/presence observations hold consolidated entries matching independently summed multiplicities, get agrees with getIterator in order, and mid-iteration deletion skips no remaining entry across small linear buckets, hash-promoted buckets, and drains to empty.`,
      authority: `Existing Index multiset, prefixIdentity, and Map-iterator non-skipping contract documented above.`,
      limits: `Up to twenty-four signed additions (including zero multiplicity) with sixteen distinct payloads per prefix or unprefixed key; hash collisions are covered by ivm.index-hash-collision.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.getIterator`,
    ],
    histories: {
      arbitrary: promotedBucketArbitrary,
      runs: 100,
      fixedSeeds: [20261127],
      states: [`small-bucket`, `hash-promoted-bucket`],
      constructed: promotionConstructed,
    },
    model: (additions) =>
      indexExpectations(additions, [`structural`, `prefixIdentity`]),
    driver: (additions, observe) =>
      driveIndex(additions, [`structural`, `prefixIdentity`], observe, true),
    check: (_additions, trace, expected) => checkIndex(trace, expected),
    calibrations: [
      {
        name: `rejects duplicate unmerged entries in get`,
        law: `consolidated entries`,
        history: {
          constructed: `prefixed bucket promoted past hash threshold and drained`,
        },
        corrupt: (trace) =>
          corruptFirstIndexCut(trace, (snap) => ({
            ...snap,
            duplicates: [`[string:a]`],
          })),
      },
      {
        name: `rejects wrong summed multiplicity`,
        law: `summed multiplicities`,
        history: {
          constructed: `prefixed bucket promoted past hash threshold and drained`,
        },
        corrupt: (trace) =>
          corruptFirstIndexCut(trace, (snap) => ({
            ...snap,
            values: new Map([[`wrong`, 99]]),
          })),
      },
      {
        name: `rejects stale presence key`,
        law: `consolidated presence`,
        history: {
          constructed: `small linear buckets drained to empty without promotion`,
        },
        corrupt: (trace) =>
          corruptFirstIndexCut(trace, (snap) => ({
            ...snap,
            presence: {
              ...snap.presence,
              inPresenceKeys: !snap.presence.inPresenceKeys,
            },
          })),
      },
      {
        name: `rejects get and getIterator divergence`,
        law: `iterator agreement`,
        history: {
          constructed: `unprefixed bucket promoted past hash threshold and drained`,
        },
        corrupt: (trace) =>
          corruptFirstIndexCut(trace, (snap) => ({
            ...snap,
            iterator: [],
            get: [[0, 1]],
          })),
      },
      {
        name: `rejects skipped entry on mid-iteration delete`,
        law: `non-skipping iterator`,
        history: {
          constructed: `small linear buckets drained to empty without promotion`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `mid-iteration delete`
              ? { ...entry, value: { skipped: 1 } }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-update-work`,
    law: {
      statement: `Initial insert, a two-entry prefixed row update delta, and its append preserve multiset entries without reading untouched trailing fields; small buckets (<= 2) avoid trailing reads, buckets past 2 promote with 0 peer reads and O(N) reversed-field work, and buckets shrinking to 1 demote so later 2-entry updates again read 0 trailing fields.`,
      authority: `Index structural identity, incremental join delta update, and ValueMap promotion/demotion work contract documented above.`,
      limits: `Single-key prefixed update deltas whose rows differ in an early scalar field and share a reference on retraction, single-prefix buckets of 2..10 distinct rows, and 8-row reversed-field buckets.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.append`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.getIterator`,
    ],
    histories: {
      arbitrary: updateWorkArbitrary,
      runs: 100,
      fixedSeeds: [20261128],
      states: [
        `retract-first-update`,
        `insert-first-update`,
        `small-bucket-work`,
        `promoted-bucket-work`,
      ],
      constructed: [
        {
          name: `retract-first row update`,
          enters: [`retract-first-update`],
          build: (history) => ({ ...history, retractFirst: true }),
        },
        {
          name: `insert-first row update`,
          enters: [`insert-first-update`],
          build: (history) => ({ ...history, retractFirst: false }),
        },
        {
          name: `small-bucket boundary at 2 distinct rows`,
          enters: [`small-bucket-work`],
          build: (history) => ({ ...history, bucketSize: 2 }),
        },
        {
          name: `promoted-bucket boundary at 3 distinct rows`,
          enters: [`promoted-bucket-work`],
          build: (history) => ({ ...history, bucketSize: 3 }),
        },
      ],
    },
    model: (history): UpdateWorkExpected => ({
      delta: {
        entries: [
          [history.before, -1],
          [history.after, 1],
        ],
        has: true,
        iteratorAgrees: true,
        untouchedReads: 0,
      },
      appended: {
        entries: [[history.after, 1]],
        has: true,
        iteratorAgrees: true,
        untouchedReads: 0,
      },
      bucket: {
        size:
          history.bucketSize >= 3 ? history.bucketSize - 1 : history.bucketSize,
        smallBucketHeavyReads: 0,
        postPromotionPeerReads: 0,
        iteratorAgrees: true,
      },
      reversedAndDemotion: {
        reversedBounded: true,
        demotedHeavyReads: 0,
      },
    }),
    driver: driveUpdateWork,
    check: checkUpdateWork,
    calibrations: [
      {
        name: `rejects an update that reads untouched trailing fields`,
        law: `bounded update work`,
        history: { constructed: `retract-first row update` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after delta`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as UpdateWorkCut),
                    untouchedReads: 1,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects unconsolidated duplicate delta entries`,
        law: `delta versions`,
        history: { constructed: `retract-first row update` },
        corrupt: (trace, history) =>
          trace.map((entry) =>
            entry.checkpoint === `after delta`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as UpdateWorkCut),
                    entries: [
                      [history.before, -2],
                      [history.before, 1],
                      [history.after, 1],
                    ],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects wrong appended state versions`,
        law: `state versions`,
        history: { constructed: `insert-first row update` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after append`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as UpdateWorkCut),
                    entries: [],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects eager hashing below threshold 2`,
        law: `bounded small-bucket work`,
        history: { constructed: `small-bucket boundary at 2 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after bucket`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as BucketWorkCut),
                    smallBucketHeavyReads: 1,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects unpromoted linear scan past threshold 2`,
        law: `bounded promoted lookup`,
        history: { constructed: `promoted-bucket boundary at 3 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after bucket`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as BucketWorkCut),
                    postPromotionPeerReads: 2,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects unbounded reversed-field reads`,
        law: `bounded reversed-field work`,
        history: { constructed: `promoted-bucket boundary at 3 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after reversed and demotion`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReversedAndDemotionCut),
                    reversedBounded: false,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects one-way promotion that fails to demote at size 1`,
        law: `demoted bucket work`,
        history: { constructed: `promoted-bucket boundary at 3 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after reversed and demotion`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReversedAndDemotionCut),
                    demotedHeavyReads: 1,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-atomic-promotion`,
    law: {
      statement: `When promoting a ValueMap throws a hash error, Index.addValue rethrows without losing previously installed entries or corrupting key or presence state.`,
      authority: `Index multiset and presence consistency on boundary errors (hash.ts cyclic rejection).`,
      limits: `Tests atomic retention on throw during promotion (2 existing entries, 3rd entry triggers promotion with one cyclic object); does not promise cyclic payloads are legal below promotion.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.getIterator`,
    ],
    histories: {
      arbitrary: atomicPromotionArbitrary,
      runs: 50,
      fixedSeeds: [20261129],
      states: [
        `existing-cyclic-prefixed`,
        `existing-cyclic-unprefixed`,
        `incoming-cyclic`,
      ],
      constructed: [
        {
          name: `existing cyclic entry throws on unprefixed promotion`,
          enters: [`existing-cyclic-unprefixed`],
          build: (history) => ({ ...history, prefixed: false, cyclicAt: 0 }),
        },
        {
          name: `existing cyclic entry throws on prefixed promotion`,
          enters: [`existing-cyclic-prefixed`],
          build: (history) => ({ ...history, prefixed: true, cyclicAt: 0 }),
        },
        {
          name: `incoming 3rd cyclic entry throws on promotion`,
          enters: [`incoming-cyclic`],
          build: (history) => ({ ...history, cyclicAt: 2 }),
        },
      ],
    },
    model: (): AtomicPromotionSnapshot => {
      const expectedEntries: Array<[number, number]> = [
        [0, 1],
        [1, 1],
      ]
      return {
        threw: true,
        getEntries: expectedEntries,
        iteratorEntries: expectedEntries,
        iteratorOrderAgrees: true,
        has: true,
        presence: {
          hasPresence: true,
          consolidatedMultiplicity: 2,
          inPresenceKeys: true,
        },
      }
    },
    driver: driveAtomicPromotion,
    check: checkAtomicPromotion,
    calibrations: [
      {
        name: `rejects shifted entry weights after failed promotion`,
        law: `atomic entry retention`,
        history: {
          constructed: `existing cyclic entry throws on unprefixed promotion`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after failed promotion`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as AtomicPromotionSnapshot),
                    getEntries: [
                      [0, 2],
                      [1, 0],
                    ],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects repeated iterator IDs after failed promotion`,
        law: `iterator retention`,
        history: {
          constructed: `existing cyclic entry throws on prefixed promotion`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after failed promotion`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as AtomicPromotionSnapshot),
                    iteratorEntries: [
                      [0, 1],
                      [0, 1],
                    ],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects drifted consolidated multiplicity after failed promotion`,
        law: `atomic presence retention`,
        history: {
          constructed: `incoming 3rd cyclic entry throws on promotion`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after failed promotion`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as AtomicPromotionSnapshot),
                    presence: {
                      ...(entry.value as AtomicPromotionSnapshot).presence,
                      consolidatedMultiplicity: 3,
                    },
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-hash-collision`,
    law: {
      statement: `Under 32-bit hash collisions, Index, D2 reduce, and D2 join keep distinct structural values separate on both sides of promotion, cancel equal values, keep distinct NaN-lastIndex RegExps separate, and skip no entry on mid-iteration deletion.`,
      authority: `D2 value identity (glossary.md, hash-identity-oracle.property.test.ts) and D2 Index storage collision defect (oracle-coverage.md).`,
      limits: `Forced constant hash digest over up to 16 signed additions of 10 distinct object payloads, plus 4-entry NaN-lastIndex RegExp and mid-iteration delete probes.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.getIterator`,
    ],
    histories: {
      arbitrary: collisionArbitrary,
      runs: 60,
      fixedSeeds: [20261130],
      states: [
        `colliding-small-bucket`,
        `colliding-promoted-bucket`,
        `colliding-drain`,
      ],
      constructed: [
        {
          name: `unprefixed colliding rows promoted past threshold and drained`,
          enters: [
            `colliding-small-bucket`,
            `colliding-promoted-bucket`,
            `colliding-drain`,
          ],
          build: (history) => ({
            prefixed: false,
            steps: [
              { id: 0, multiplicity: 1 },
              { id: 1, multiplicity: 1 },
              { id: 2, multiplicity: 1 },
              { id: 3, multiplicity: 1 },
              { id: 0, multiplicity: 1 },
              { id: 0, multiplicity: -2 },
              { id: 1, multiplicity: -1 },
              { id: 2, multiplicity: -1 },
              { id: 3, multiplicity: -1 },
              ...history.steps.slice(0, 2),
            ],
          }),
        },
        {
          name: `prefixed colliding rows promoted past threshold`,
          enters: [`colliding-small-bucket`, `colliding-promoted-bucket`],
          build: (history) => ({
            prefixed: true,
            steps: [
              ...Array.from({ length: 9 }, (_, id) => ({
                id,
                multiplicity: 1,
              })),
              ...history.steps.slice(0, 2),
            ],
          }),
        },
      ],
    },
    model: expectedCollision,
    driver: driveCollision,
    check: checkCollision,
    calibrations: [
      {
        name: `rejects merged colliding index entries`,
        law: `collision-safe index entries`,
        history: {
          constructed: `prefixed colliding rows promoted past threshold`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    indexEntries: [[`item-1`, 2]],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects merged colliding reduce output`,
        law: `collision-safe reduce`,
        history: {
          constructed: `prefixed colliding rows promoted past threshold`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    reduceIds: [`item-1:2`],
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects merged colliding join output`,
        law: `collision-safe join`,
        history: {
          constructed: `prefixed colliding rows promoted past threshold`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after colliding history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as CollisionObserved),
                    joinIds: [`item-1`, `item-1`],
                  },
                }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.index-deep-cached-values`,
    law: {
      statement: `Deep structural values whose hashes were cached bottom-up retract cleanly against structurally equal copies and remain distinct from leaf-differing copies across single-value transitions, PrefixMap entries, linear ValueMaps, and promoted ValueMaps without overflowing the call stack.`,
      authority: `D2 value identity (glossary.md, hash-identity-oracle.property.test.ts) and Index multiset refinement (index-refinement-oracle.property.test.ts).`,
      limits: `Single-key and multi-key deep chains of depth 3,000–4,000 with bottom-up cached hashes, in prefixed and unprefixed forms across retract-equal, keep-distinct, and promote-and-retract histories.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/hashing/hash.ts#equalHashValues`,
      `src/hashing/hash.ts#compareHashValues`,
    ],
    histories: {
      arbitrary: deepCachedArbitrary,
      runs: 16,
      fixedSeeds: [20261201],
      states: [
        `retract-equal`,
        `keep-distinct`,
        `promote-and-retract`,
        `multi-key-stack`,
      ],
      constructed: [
        {
          name: `unprefixed deep chain retracts equal copy without stack overflow`,
          enters: [`retract-equal`],
          build: (history) => ({
            ...history,
            depth: 3000,
            shape: `chain`,
            prefixed: false,
            mode: `retract-equal`,
          }),
        },
        {
          name: `prefixed multi-key deep chain keeps leaf-differing copy distinct`,
          enters: [`keep-distinct`, `multi-key-stack`],
          build: (history) => ({
            ...history,
            depth: 3000,
            shape: `multi-key`,
            prefixed: true,
            mode: `keep-distinct`,
          }),
        },
        {
          name: `multi-key deep chain promotes past threshold and retracts equal copy`,
          enters: [`promote-and-retract`, `multi-key-stack`],
          build: (history) => ({
            ...history,
            depth: 3000,
            shape: `multi-key`,
            prefixed: false,
            mode: `promote-and-retract`,
          }),
        },
      ],
    },
    model: expectedDeepCached,
    driver: driveDeepCached,
    check: checkDeepCached,
    calibrations: [
      {
        name: `rejects stack overflow on deep retraction`,
        law: `no stack overflow`,
        history: {
          constructed: `unprefixed deep chain retracts equal copy without stack overflow`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after deep cached history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as DeepCachedExpected),
                    threw: true,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects merged leaf-differing deep entries`,
        law: `deep multiset entries`,
        history: {
          constructed: `prefixed multi-key deep chain keeps leaf-differing copy distinct`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after deep cached history`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as DeepCachedExpected),
                    leaves: [],
                  },
                }
              : entry,
          ),
      },
    ],
  })

  // The fixed regressions run through the same production driver, model, and
  // comparison as the generated campaign, with no hand-written expected
  // answer. The mapped grammar cannot take them back, so they form one
  // enumerated property.
  oracleProperty({
    id: `ivm.index-refinement-fixed`,
    law: {
      statement: `After each addition the Index get/has/presence observations hold consolidated entries matching independently summed multiplicities, and get agrees with getIterator in order, in both structural and prefixIdentity modes.`,
      authority: `Existing Index multiset and prefixIdentity contract documented above.`,
      limits: `The named NaN-prefix cancellation and merge regressions only.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.has`,
      `src/indexes.ts#Index.getIterator`,
    ],
    histories: fixedHistories,
    label: ({ name }) => `matches the multiset model when ${name}`,
    model: ({ additions }) =>
      indexExpectations(additions, [`structural`, `prefixIdentity`]),
    driver: ({ additions }, observe) =>
      driveIndex(additions, [`structural`, `prefixIdentity`], observe, false),
    check: (_history, trace, expected) => checkIndex(trace, expected),
  })
})
