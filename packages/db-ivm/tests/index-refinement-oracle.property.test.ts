/**
 * # Does an Index hold exactly the summed multiplicity of each value?
 *
 * Law and source: an `Index` maps each key to a multiset of values. Adding
 * `[value, m]` changes that value's multiplicity by `m`, and `get(key)` returns
 * each value whose summed multiplicity is not zero. Two values are the same
 * when they have the same structural identity, the identity that `hash` and
 * `MultiSet.consolidate` use: `NaN` equals `NaN`, `-0` equals `0`, and values
 * of different types differ. Join, reduce, orderBy, and top-K store their
 * state in an `Index`, so this law carries every operator that keys rows by
 * source key.
 *
 * Why an example can miss the failure: the Index stores an array value whose
 * first element is a string, number, or bigint under that element, the
 * prefix, and compares prefixes before hashing. Integer and string prefixes
 * behave, so a prefix comparison that disagrees with the `Map` holding the
 * prefixes shows only for `NaN`, which a `Map` treats as one key and `===`
 * does not.
 *
 * With `prefixIdentity`, the producer promises that a value's prefix
 * determines it, so values under one key with the same prefix are one value
 * whatever their payloads. Unprefixed values keep their structural identity;
 * merging them would join values that differ. Each history runs in both
 * modes.
 *
 * Model: `expectedIndex` sums multiplicities in plain `Map`s under a string
 * identity built from each value's type and printed value, or from its
 * prefix alone under `prefixIdentity`. It does not call the Index, `hash`, or
 * the prefix helper.
 *
 * History grammar: up to twelve additions to two keys. Values are prefixed
 * arrays `[prefix, payload]` with prefixes `NaN`, `0`, `-0`, `1`, `'1'`,
 * `1n`, and `'a'`, or unprefixed numbers and strings. Multiplicities are
 * -2, -1, 1, or 2, so values appear, grow, cancel, and reappear, and one key
 * can hold several values under one prefix, several prefixes, or prefixed and
 * unprefixed values together. Constructed histories also splice ten distinct
 * values under one prefix or unprefixed key, update and cancel them to empty,
 * so every campaign exercises both small linear buckets (`small-bucket`) and
 * hash-promoted buckets (`hash-promoted-bucket`) through `get` and
 * `getIterator`.
 *
 * Update work law (`ivm.index-update-work`): a two-entry join update delta
 * (`[prefix, { doc: oldRow }, joinKey]` with `-1` and `[prefix, { doc: newRow },
 * joinKey]` with `+1`) whose rows differ in an early field, followed by
 * appending that delta into an Index that already holds `[prefix, { doc: oldRow },
 * joinKey]`, must preserve exact multiset state without reading untouched
 * trailing fields of either row (0 reads).
 *
 * Production driver: a fresh `Index` receives each addition through
 * `addValue`.
 *
 * Refinement check: after each addition, `get` and `has` for both keys equal
 * the model, and `get` returns what `getIterator` yields, in its order. Under
 * `prefixIdentity` a merged value keeps one of its instances, so `get` is
 * compared through the same prefix identity.
 *
 * Calibration: comparing prefixes with `===` kept a cancelled `NaN`-prefixed
 * value, or threw `Mismatching prefixes`, and fails the fixed histories and
 * both campaigns.
 *
 * Known omissions: `Index` joins, compaction, presence tracking, and structural
 * payloads other than numbers, strings, and the update-work row shape are
 * outside this owner; the join operator tests and the incrementalization law
 * own the operators.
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

function observedMultiplicities(
  index: Index<string, Value>,
  key: string,
  mode: Mode,
): Map<string, number> {
  const values = new Map<string, number>()
  for (const [value, multiplicity] of index.get(key)) {
    const id = identity(value, mode)
    values.set(id, (values.get(id) ?? 0) + multiplicity)
  }
  return values
}

type IndexSnapshot = {
  values: Map<string, number>
  has: boolean
  get: Array<[Value, number]>
  iterator: Array<[Value, number]>
}

function indexExpectations(
  additions: ReadonlyArray<Addition>,
  modes: ReadonlyArray<Mode>,
) {
  const expected = new Map<
    string,
    { values: Map<string, number>; has: boolean }
  >()
  for (const mode of modes)
    for (const step of additions.keys()) {
      const model = expectedIndex(additions.slice(0, step + 1), mode)
      for (const key of [`k1`, `k2`])
        expected.set(`${mode}: after addition ${step} for ${key}`, {
          values: model.get(key) ?? new Map(),
          has: model.has(key),
        })
    }
  return expected
}

// Copy every public observation at its original per-addition cut, so later
// index changes cannot rewrite a prior get/iterator result.
function driveIndex(
  additions: ReadonlyArray<Addition>,
  modes: ReadonlyArray<Mode>,
  observe: (checkpoint: string, value: unknown) => void,
) {
  let sawSmallBucket = false
  let sawPromotedBucket = false
  for (const mode of modes) {
    const index = new Index<string, Value>({
      prefixIdentity: mode === `prefixIdentity`,
    })
    for (const [step, addition] of additions.entries()) {
      index.addValue(addition.key, [addition.value, addition.multiplicity])
      for (const key of [`k1`, `k2`]) {
        const values = observedMultiplicities(index, key, mode)
        if (mode === `structural`) {
          const perPrefix = new Map<string, number>()
          for (const [entryValue] of index.get(key)) {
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
          has: index.has(key),
          get: structuredClone(index.get(key)),
          iterator: structuredClone([...index.getIterator(key)]),
        })
      }
    }
  }
  if (sawSmallBucket) observe(`reach`, `small-bucket`)
  if (sawPromotedBucket) observe(`reach`, `hash-promoted-bucket`)
}

function checkIndex(
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof indexExpectations>,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as IndexSnapshot
    const model = expected.get(checkpoint)!
    const mismatch =
      differs(
        checkpoint,
        `summed multiplicities`,
        actual.values,
        model.values,
      ) ??
      differs(checkpoint, `key presence`, actual.has, model.has) ??
      differs(checkpoint, `iterator agreement`, actual.get, actual.iterator)
    if (mismatch) return mismatch
  }
  return pass
}

function buildPromotedAdditions(
  base: ReadonlyArray<Addition>,
  prefixed: boolean,
): Array<Addition> {
  const bucketPrefix: Prefix = prefixed ? `a` : 0
  const values: Array<Value> = Array.from({ length: 10 }, (_, idx) =>
    prefixed ? [bucketPrefix, idx] : idx,
  )
  return [
    ...base.slice(0, 2),
    ...values.map((value): Addition => ({ key: `k1`, value, multiplicity: 1 })),
    // Update an entry inside the promoted hash bucket, then drain all ten.
    { key: `k1`, value: values[0]!, multiplicity: 1 },
    { key: `k1`, value: values[0]!, multiplicity: -1 },
    ...values.map((value): Addition => ({ key: `k1`, value, multiplicity: -1 })),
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

const promotedBucketArbitrary: fc.Arbitrary<Array<Addition>> = fc.array(
  fc.record({
    key: fc.constantFrom(`k1` as const, `k2` as const),
    value: promotedBucketValueArb,
    multiplicity: fc.constantFrom(-2, -1, 1, 2),
  }),
  { maxLength: 24 },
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
  ]

// ---------------------------------------------------------------------------
// Update work oracle: 2-entry update delta and reference-identical retraction
// must not read untouched trailing fields of row objects.
// ---------------------------------------------------------------------------

type UpdateWorkHistory = {
  prefix: Prefix
  before: number
  after: number
  retractFirst: boolean
}

const updateWorkArbitrary: fc.Arbitrary<UpdateWorkHistory> = fc.record({
  prefix: fc.constantFrom<Prefix>(1, `row-1`, BigInt(1), 0, -0),
  before: fc.integer({ min: 0, max: 50 }),
  after: fc.integer({ min: 51, max: 100 }),
  retractFirst: fc.boolean(),
})

type UpdateWorkSnapshot = {
  deltaVersions: Map<number, number>
  stateVersions: Map<number, number>
  untouchedReads: number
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

  const stateIndex = new Index<string, Tuple>()
  stateIndex.addValue(`join-key`, [[history.prefix, { doc: oldRow }, `join-key`], 1])

  // Measure only the update delta and state application.
  untouchedReads = 0
  const deltaIndex = new Index<string, Tuple>()
  const retract: [Tuple, number] = [[history.prefix, { doc: oldRow }, `join-key`], -1]
  const insert: [Tuple, number] = [[history.prefix, { doc: newRow }, `join-key`], 1]
  if (history.retractFirst) {
    deltaIndex.addValue(`join-key`, retract)
    deltaIndex.addValue(`join-key`, insert)
  } else {
    deltaIndex.addValue(`join-key`, insert)
    deltaIndex.addValue(`join-key`, retract)
  }

  const deltaVersions = new Map<number, number>()
  for (const [tuple, mult] of deltaIndex.get(`join-key`)) {
    const version = tuple[1].doc.version
    deltaVersions.set(version, (deltaVersions.get(version) ?? 0) + mult)
  }

  stateIndex.append(deltaIndex)

  const stateVersions = new Map<number, number>()
  for (const [tuple, mult] of stateIndex.get(`join-key`)) {
    const version = tuple[1].doc.version
    stateVersions.set(version, (stateVersions.get(version) ?? 0) + mult)
  }

  observe(`after update`, {
    deltaVersions,
    stateVersions,
    untouchedReads,
  } satisfies UpdateWorkSnapshot)
  observe(`reach`, history.retractFirst ? `retract-first-update` : `insert-first-update`)
}

function checkUpdateWork(
  _history: UpdateWorkHistory,
  trace: ReadonlyArray<Observation>,
  expected: UpdateWorkSnapshot,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as UpdateWorkSnapshot
    const mismatch =
      differs(checkpoint, `delta versions`, actual.deltaVersions, expected.deltaVersions) ??
      differs(checkpoint, `state versions`, actual.stateVersions, expected.stateVersions) ??
      differs(
        checkpoint,
        `bounded update work`,
        actual.untouchedReads,
        expected.untouchedReads,
      )
    if (mismatch) return mismatch
  }
  return pass
}

// The refinement law is declared with its model, the multiset of values per
// key, and its grammar, the generated addition histories.
// What this oracle owns: the gap report judges these entries, and their
// reference trees within the package, by this file's tests.

// ---------------------------------------------------------------------------
// Campaigns. The fixed and random campaigns run the same property, grammar,
// check, and budget. A seed alone reseeds the random campaign. A path replay
// of INDEX_REFINEMENT_PROPERTY runs its recorded history, and every other
// test in this file stands aside.

describe(`Index refinement oracle`, () => {
  // Preserve both storage modes and every get/has/iterator cut. The model
  // recomputes each prefix without reading the production Index.
  oracleProperty({
    id: `ivm.index-refinement`,
    law: {
      statement: `After each addition the Index get/has observations equal independently summed multiplicities, and get agrees with getIterator in order, in both structural and prefixIdentity modes.`,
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
      driveIndex(additions, [`structural`, `prefixIdentity`], observe),
    check: (_additions, trace, expected) => checkIndex(trace, expected),
  })

  oracleProperty({
    id: `ivm.index-bucket-promotion`,
    law: {
      statement: `After each addition the Index get/has observations equal independently summed multiplicities, and get agrees with getIterator in order, across small linear buckets and hash-promoted buckets.`,
      authority: `Existing Index multiset and prefixIdentity contract documented above.`,
      limits: `Up to twenty-four signed additions with sixteen distinct payloads per prefix or unprefixed key; joins and richer structural payloads remain outside this property.`,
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
      driveIndex(additions, [`structural`, `prefixIdentity`], observe),
    check: (_additions, trace, expected) => checkIndex(trace, expected),
  })

  oracleProperty({
    id: `ivm.index-update-work`,
    law: {
      statement: `A two-entry prefixed row update delta and its application to an existing Index preserve multiset multiplicities without reading untouched trailing fields.`,
      authority: `Index structural identity and incremental join delta update contract documented above.`,
      limits: `Single-key prefixed update deltas whose rows differ in an early scalar field and share a reference on retraction; multi-row buckets past the hash threshold remain covered by ivm.index-bucket-promotion.`,
    },
    owns: [
      `src/indexes.ts#Index.addValue`,
      `src/indexes.ts#Index.get`,
      `src/indexes.ts#Index.getIterator`,
    ],
    histories: {
      arbitrary: updateWorkArbitrary,
      runs: 100,
      fixedSeeds: [20261128],
      states: [`retract-first-update`, `insert-first-update`],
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
      ],
    },
    model: (history): UpdateWorkSnapshot => ({
      deltaVersions: new Map([
        [history.before, -1],
        [history.after, 1],
      ]),
      stateVersions: new Map([[history.after, 1]]),
      untouchedReads: 0,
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
            entry.checkpoint === `after update`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as UpdateWorkSnapshot),
                    untouchedReads: 1,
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
      statement: `After each addition the Index get/has observations equal independently summed multiplicities, and get agrees with getIterator in order, in both structural and prefixIdentity modes.`,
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
      driveIndex(additions, [`structural`, `prefixIdentity`], observe),
    check: (_history, trace, expected) => checkIndex(trace, expected),
  })
})
