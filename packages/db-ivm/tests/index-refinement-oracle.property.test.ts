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
 * value identity: `NaN` equals `NaN`, `-0` equals `0`, and values of different
 * types differ. Join, reduce, orderBy, and top-K store their state in an
 * `Index`, so this law carries every operator that keys rows by source key.
 *
 * Why an example can miss the failure: the Index stores an array value whose
 * first element is a string, number, or bigint under that element, the
 * prefix, and compares prefixes before hashing. Integer and string prefixes
 * behave, so a prefix comparison that disagrees with the `Map` holding the
 * prefixes shows only for `NaN`, which a `Map` treats as one key and `===`
 * does not. Likewise, summing duplicate `get(key)` entries in the test driver
 * hides unmerged duplicates, and testing only small buckets hides promotion
 * bugs across the hash threshold.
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
 * exercise small linear buckets (`small-bucket`), hash-promoted buckets
 * (`hash-promoted-bucket`), and full drains to empty without promotion.
 *
 * Update and threshold work law (`ivm.index-update-work`): a two-entry join
 * update delta (`[prefix, { doc: oldRow }, joinKey]` with `-1` and
 * `[prefix, { doc: newRow }, joinKey]` with `+1`) whose rows differ in an
 * early field, its initial insert, and appending it into an existing Index
 * must preserve exact multiset state without reading untouched trailing fields
 * (0 reads). Small buckets of up to 8 distinct values sharing a `(key, prefix)`
 * must also avoid reading untouched trailing fields (0 reads), whereas buckets
 * past 8 distinct values must promote to hashed lookup so retracting an entry
 * reads 0 peer entries' fields.
 *
 * Atomic promotion law (`ivm.index-atomic-promotion`): when promoting a bucket
 * past the hash threshold throws (for example on a cyclic object rejected by
 * `hash`), `addValue` must throw without wiping the previously installed
 * entries or corrupting `has`, `get`, `getIterator`, or presence tracking.
 *
 * Production driver: a fresh `Index` receives each addition through
 * `addValue`, and `ivm.index-update-work` also exercises `append`.
 *
 * Refinement check: after each addition, `get` holds consolidated entries
 * (no duplicate identities, no zero weights), `get`, `has`, and presence
 * tracking equal the model, and `get` returns what `getIterator` yields, in
 * its order. Under `prefixIdentity` a merged value keeps one of its instances,
 * so `get` is compared through the same prefix identity.
 *
 * Calibrations: executable `calibrations` reject duplicate unmerged entries,
 * wrong summed multiplicities, stale presence keys, `get`/`getIterator`
 * divergence, untouched trailing-field reads, post-promotion linear peer
 * scans, and non-atomic state wipe or multiplicity drift on throw.
 *
 * Known omissions: `Index` joins, compaction, and structural payloads beyond
 * scalars, prefixed tuples, the update-work row shape, and cyclic promotion
 * objects remain outside this owner. Small buckets (<= 8 entries) compare via
 * `equalHashValues` while promoted buckets (> 8 entries) key a 32-bit hash
 * map; 32-bit hash collisions, cyclic acceptance below 9 entries, RegExp
 * `lastIndex: NaN`, and depth/work limits are documented boundaries at the
 * threshold.
 */
import { describe } from 'vitest'
import { fc } from '@fast-check/vitest'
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
            if (count >= 2) sawSmallBucket = true
            if (count > 8) sawPromotedBucket = true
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
  }
  if (trackReach) {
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
  const values: Array<Value> = Array.from({ length: 10 }, (_, idx) =>
    prefixed ? [`a`, idx] : idx,
  )
  return [
    ...base.slice(0, 2).map((item): Addition => ({ ...item, key: `k2` })),
    ...values.map((value) => add(value, 1)),
    // Update an entry inside the promoted hash bucket, then drain all ten.
    add(values[0]!, 1),
    add(values[0]!, -1),
    ...values.map((value) => add(value, -1)),
  ]
}

function buildSmallDrainedAdditions(
  base: ReadonlyArray<Addition>,
): Array<Addition> {
  const unprefixed: Array<Value> = [0, 1, 2]
  const prefixed: Array<Value> = [
    [`a`, 0],
    [`a`, 1],
    [`a`, 2],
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
    { minLength: 12, maxLength: 22 },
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
    if (corrupted || entry.checkpoint === `reach`) return entry
    corrupted = true
    return { ...entry, value: mutate(entry.value as IndexSnapshot) }
  })
}

// ---------------------------------------------------------------------------
// Update and threshold work oracle:
// 1. A 2-entry update delta and reference-identical retraction must not read
//    untouched trailing fields of row objects (including initial insert).
// 2. Small buckets (<= 8 distinct values) must not read untouched trailing
//    fields; buckets past 8 must promote to hashed lookup (0 peer reads).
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
  bucketSize: fc.integer({ min: 2, max: 14 }),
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

type UpdateWorkExpected = {
  delta: UpdateWorkCut
  appended: UpdateWorkCut
  bucket: BucketWorkCut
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

  // Threshold work check: up to 8 distinct rows stay linear (0 heavy reads);
  // past 8 distinct rows, promotion hashes so retracting the last row reads 0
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
    if (i === 8) measuringSmall = false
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

  if (history.bucketSize >= 9) {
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

  observe(
    `reach`,
    history.retractFirst ? `retract-first-update` : `insert-first-update`,
  )
  observe(
    `reach`,
    history.bucketSize <= 8 ? `small-bucket-work` : `promoted-bucket-work`,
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
    }
  }
  return pass
}

// ---------------------------------------------------------------------------
// Atomic promotion oracle: if hashing throws during ValueMap promotion (for
// example on a cyclic object), previously installed entries and presence stay
// intact.
// ---------------------------------------------------------------------------

type AtomicPromotionHistory = {
  prefixed: boolean
  cyclicAt: number
  multiplicity: number
}

const atomicPromotionArbitrary: fc.Arbitrary<AtomicPromotionHistory> =
  fc.record({
    prefixed: fc.boolean(),
    cyclicAt: fc.integer({ min: 0, max: 8 }),
    multiplicity: fc.constantFrom(-2, -1, 1, 2),
  })

type AtomicPromotionSnapshot = {
  threw: boolean
  getEntries: Array<[number, number]>
  iteratorEntries: Array<[number, number]>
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

  for (let i = 0; i < 8; i++) {
    index.addValue(`k1`, [makeValue(i), 1])
  }

  let threw = false
  try {
    index.addValue(`k1`, [makeValue(8), history.multiplicity])
  } catch (error) {
    threw = error instanceof TypeError
  }

  observe(`after failed promotion`, {
    threw,
    getEntries: projectAtomicEntries(index.get(`k1`)),
    iteratorEntries: projectAtomicEntries(index.getIterator(`k1`)),
    has: index.has(`k1`),
    presence: {
      hasPresence: index.hasPresence(`k1`),
      consolidatedMultiplicity: index.getConsolidatedMultiplicity(`k1`),
      inPresenceKeys: new Set(index.getPresenceKeys()).has(`k1`),
    },
  } satisfies AtomicPromotionSnapshot)

  observe(
    `reach`,
    history.cyclicAt < 8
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
      statement: `After each addition the Index get/has/presence observations hold consolidated entries matching independently summed multiplicities, and get agrees with getIterator in order, across small linear buckets, hash-promoted buckets, and drains to empty.`,
      authority: `Existing Index multiset and prefixIdentity contract documented above.`,
      limits: `Up to twenty-four signed additions (including zero multiplicity) with sixteen distinct payloads per prefix or unprefixed key; joins and richer structural payloads remain outside this property.`,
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
    ],
  })

  oracleProperty({
    id: `ivm.index-update-work`,
    law: {
      statement: `Initial insert, a two-entry prefixed row update delta, and its append to an existing Index preserve multiset multiplicities without reading untouched trailing fields; small buckets (<= 8 distinct values) avoid trailing reads, while buckets past 8 promote to hashed lookup with 0 peer reads.`,
      authority: `Index structural identity, incremental join delta update, and ValueMap promotion threshold contract documented above.`,
      limits: `Single-key prefixed update deltas whose rows differ in an early scalar field and share a reference on retraction, plus single-prefix buckets of 2..14 distinct rows.`,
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
          name: `small-bucket boundary at 8 distinct rows`,
          enters: [`small-bucket-work`],
          build: (history) => ({ ...history, bucketSize: 8 }),
        },
        {
          name: `promoted-bucket boundary at 9 distinct rows`,
          enters: [`promoted-bucket-work`],
          build: (history) => ({ ...history, bucketSize: 9 }),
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
          history.bucketSize >= 9 ? history.bucketSize - 1 : history.bucketSize,
        smallBucketHeavyReads: 0,
        postPromotionPeerReads: 0,
        iteratorAgrees: true,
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
        name: `rejects eager hashing below threshold 8`,
        law: `bounded small-bucket work`,
        history: { constructed: `small-bucket boundary at 8 distinct rows` },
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
        name: `rejects unpromoted linear scan past threshold 8`,
        law: `bounded promoted lookup`,
        history: { constructed: `promoted-bucket boundary at 9 distinct rows` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `after bucket`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as BucketWorkCut),
                    postPromotionPeerReads: 8,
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
      statement: `When promoting a ValueMap past the hash threshold throws, Index.addValue throws without losing previously installed entries or corrupting key or presence state.`,
      authority: `Index multiset and presence consistency on boundary errors (hash.ts cyclic rejection).`,
      limits: `Buckets of 8 distinct entries where one existing entry or the incoming 9th entry is a cyclic object triggering TypeError during hash promotion.`,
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
          name: `incoming 9th cyclic entry throws on promotion`,
          enters: [`incoming-cyclic`],
          build: (history) => ({ ...history, cyclicAt: 8 }),
        },
      ],
    },
    model: (): AtomicPromotionSnapshot => {
      const expectedEntries: Array<[number, number]> = [
        [0, 1],
        [1, 1],
        [2, 1],
        [3, 1],
        [4, 1],
        [5, 1],
        [6, 1],
        [7, 1],
      ]
      return {
        threw: true,
        getEntries: expectedEntries,
        iteratorEntries: expectedEntries,
        has: true,
        presence: {
          hasPresence: true,
          consolidatedMultiplicity: 8,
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
                      [2, 1],
                      [3, 1],
                      [4, 1],
                      [5, 1],
                      [6, 1],
                      [7, 1],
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
                      [2, 1],
                      [3, 1],
                      [4, 1],
                      [5, 1],
                      [6, 1],
                      [7, 1],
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
          constructed: `incoming 9th cyclic entry throws on promotion`,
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
                      consolidatedMultiplicity: 9,
                    },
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
