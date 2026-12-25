/**
 * # Which values share D2 value identity?
 *
 * This oracle owns D2 value identity for acyclic values, checked on what
 * `equalHashValues` and `hash` return or throw. It owns `hash`,
 * `equalHashValues`, and `registerOpaqueHash` in `src/hashing/hash.ts`.
 *
 * ```ts
 * equalHashValues(a, b) // → true exactly when a and b have the same D2 value identity, either way round
 * hash(a)               // → the same digest as hash(b), when a and b have the same identity
 * hash(a)               // → a different digest from hash(b), when the identities differ (native module)
 * hash(value)           // → throws a RangeError that names the cap, one step past the depth or work cap
 * ```
 *
 * `hash` fingerprints a value, and `equalHashValues` compares two values
 * without a digest (`topKBatch` uses it to cancel a retraction against its
 * replacement). Both use D2 value identity:
 *
 * 1. **Primitives** compare by value. `-0` equals `0`, `NaN` equals `NaN`
 *    (every NaN, including one whose payload bits are not the canonical
 *    pattern: engines keep such bits through a Float64 view, and the hash
 *    normalizes them), and a bigint differs from the number with the same
 *    text. Symbols compare by identity.
 * 2. **Reference leaves** compare by identity: functions, handles registered
 *    with `registerOpaqueHash`, `File` values, and binary values of more than
 *    128 bytes.
 * 3. **Dates** compare by timestamp. All invalid dates are equal.
 * 4. **Binary values** of at most 128 bytes compare by their bytes. A `Buffer`
 *    equals a `Uint8Array` with the same bytes.
 * 5. **Temporal values** compare by type tag and string form.
 * 6. **Regular expressions** compare by source, flags, `lastIndex`, and their
 *    enumerable own properties. A `lastIndex` compares with `===`, so a plain
 *    object held there equals only itself; `hash` refuses such a RegExp with
 *    a TypeError (`header rejection`), because no structural digest can
 *    mirror an identity comparison, and every consumer fails closed on it.
 *    A function or other reference leaf held there hashes by identity.
 * 7. **Arrays** compare by length and enumerable own properties. A hole
 *    differs from `undefined`.
 * 8. **Maps and Sets** compare by their entries or values in insertion order.
 *    Other properties on a Map or Set do not count.
 * 9. **Other objects** compare by their enumerable own string and symbol
 *    properties, in any order. The prototype and non-enumerable properties do
 *    not count.
 *
 * Laws checked for each generated pair:
 *
 * - `equalHashValues(a, b)` is true exactly when the model identities of the
 *   two value specs are equal.
 * - Equal identities have equal hashes. Distinct identities may have the same
 *   32-bit digest; `equalHashValues` must still distinguish them.
 * - For cyclic values, `equalHashValues` follows the same rules and `hash`
 *   throws a `TypeError` (`ivm.hash-identity-cycles`, in its own file:
 *   hash-identity-cycles-oracle.property.test.ts, see below).
 * - Type identity does not depend on random hash values. Every law above also
 *   runs in a second copy of the module whose initialization draws are all
 *   equal, so every type marker has the same hash number.
 * - Every call completes (`completion`): `equalHashValues` and `hash` return
 *   for every generated acyclic pair. A throw is observed as the error's text
 *   under `completion`, so a design that throws fails a law and not only the
 *   test harness. The cyclic grammar keeps its own promised rejection.
 * - Digests apart (`digests apart`, native module): two values of different
 *   identities have different 32-bit digests. Collision freedom is not
 *   promised in general, and a chance collision has odds of one in 2^32 per
 *   unequal pair; the law is the work law behind it: distinct rows must not
 *   share a hashed bucket because the hash ignored one of their parts (work
 *   counting is a law, maintainer decision 2026-11-30). The native module's
 *   markers are drawn at import, so a digest is not repeatable across
 *   processes and a chance collision is noise in both campaigns; the fixed
 *   witnesses below hold the deterministic collisions that a dropped marker
 *   or separator makes, which no seed can hide: keys and string values are
 *   framed alike, so the `KEY` separator and the `NULL` marker are what keep
 *   `{a: 0, b: 0}` apart from one key that swallows the next, and
 *   `{a: null, b: null}` apart from `{a: 'b'}`.
 * - Hash caps (`hash caps`, `ivm.hash-caps`): a value at the structural depth
 *   cap or the structural work cap hashes; one step past either is rejected
 *   with a RangeError that names the cap (hash.ts constants, 768 and
 *   1,000,000; implementation parameters of the hashing module).
 * - Dense arrays sort no keys (`dense arrays sort no keys`,
 *   `ivm.hash-dense-array-sorts`): hashing an array whose keys are its indices
 *   lists them in index order without a sort. Sorting is native, so the site
 *   count of `work bound` does not see it; this instrument counts
 *   `Array.prototype.sort` calls on two or more keys while `hash` runs.
 * - Work bound (`work: { ratio: 1.01 }`, law `work bound`): the shipped code
 *   ends a comparison at a reference leaf, a type mismatch, or an array length
 *   mismatch before it reads elements, and hashes a plain array or object
 *   without kind tests. A design that drops one of those shortcuts evaluates
 *   more sites than the shipped code on some test and fails. Work counting
 *   is a law of the hashing module (maintainer decision, 2026-11-30).
 *
 * Grammar notes: an object carries up to two enumerable symbol keys, which the
 * realization seed inserts in either order, so the hash's symbol-key order
 * must come from symbol identity and not from insertion. `ivm.hash-identity-shared`
 * (`shared-subtree-history`) compares a shared subtree, referenced
 * twice from a shared parent, with two distinct parents that reference two
 * other shared copies of it, so equality meets the same pair of objects again
 * under a new parent and the memo of compared pairs decides how much work the
 * comparison does; a memo that forgets a pair fails the work bound. The state
 * names that history shape, which the driver reads from the spec; the memo
 * hit itself is internal to `compareHashValues`, and the work bound is what
 * measures its saving.
 *
 * Authority: the method comments in `src/hashing/hash.ts`, and the behavior at
 * `8283f2e8`, which this file fixes before the hash dispatch refactor.
 *
 * Limits:
 * - Arrays from another realm (`node:vm`) are outside the grammar. An ordinary
 *   test in hash-identity.test.ts keeps equality's length check for them.
 * - `ivm.hash-caps` holds the two caps at their boundary; `hash-work.test.ts`
 *   keeps the ordinary examples. The work bound compares site counts with
 *   the shipped code's, not with a cap.
 * - A design that drops the pair memo of `compareHashValues` loops forever on
 *   a cyclic pair, so the cyclic property lives in its own file
 *   (hash-identity-cycles-oracle.property.test.ts): a test file that hangs
 *   records no verdict, and the acyclic properties here still record the
 *   work bound that a lost memo fails. A design that never pops a frame reads
 *   the own property named `undefined` after a body's last key;
 *   hash-identity-hidden-oracle.property.test.ts gives both sides a hidden
 *   property of that name with different values, so that design returns a
 *   wrong answer and fails `equality` instead of hanging.
 * - Map and Set order sensitivity and ignored Map/Set properties are current
 *   behavior. No contract promises them.
 * - Getters and proxies are outside the grammar.
 * - A RegExp with a `NaN` `lastIndex` is outside the grammar: equality
 *   compares RegExp fields with `===`, but hashing normalizes `NaN`. An
 *   ordinary test in hash-identity.test.ts holds the equality side.
 * - Cycles run through arrays, Map values, Sets, and plain objects. Cycles
 *   through other carriers, and pairs that differ only in a back-edge target,
 *   would need a bisimulation model.
 */
import { describe, expect, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import { hash, registerOpaqueHash } from '../src/hashing/hash.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../db/tests/oracle-property.js'
// The values module imports `hash.js` before the colliding copy is built: the
// support module resets the module registry under a replayed random tape, so
// a later first import of `hash.js` would get colliding markers too.
import { MODULES, realize } from './hash-identity-values.js'
import { colliding } from './hash-collision-support.js'
import {
  canon,
  identity,
  nodes,
  num,
  pairArb,
} from './hash-identity-grammar-oracle.js'
import type { Pair, Spec } from './hash-identity-grammar-oracle.js'
import type { Module } from './hash-identity-values.js'
import type {
  ConstructedHistory,
  Observation,
  Verdict,
} from '../../db/tests/oracle-property.js'

// ---------------------------------------------------------------------------
// Value specs, the identity model (`identity`, `canon`), and the grammar
// (`pairArb`, with its near-miss mutations) live in
// hash-identity-grammar-oracle.ts. Their fixed-seed census is in
// hash-identity-grammar.test.ts. Realization of a spec as a value, and the two
// hash modules under test, live in hash-identity-values.ts, shared with the
// cyclic oracle (hash-identity-cycles-oracle.property.test.ts). The driver and
// checks below stay here.

// ---------------------------------------------------------------------------
// Production driver and refinement checks.

type PairPlan = { pair: Pair; seeds: [number, number] }
type Observe = (checkpoint: string, value: unknown) => void

// The `shared-subtree-history` history of `ivm.hash-identity-shared`. S is
// one row of generated fields; Y holds S twice and is held twice on the left,
// so the left visits S under one parent. The right holds two distinct arrays
// that both reference S1 and S2. Equality meets (S, S1) and (S, S2) under the
// first right array and again under the second, where only the memo of
// compared pairs saves expanding S again.
const KEYS = [`a`, `b`, `c`, `d`]
function sharedPair(fields: ReadonlyArray<Spec>): Pair {
  const row: Spec = {
    k: `obj`,
    entries: fields.map((field, index) => [KEYS[index]!, field]),
    syms: [],
  }
  const copy = (id: number): Spec => ({ k: `shared`, id, child: row })
  const twiceShared: Spec = {
    k: `shared`,
    id: 0,
    child: { k: `array`, items: [copy(1), copy(1)] },
  }
  return {
    left: { k: `array`, items: [twiceShared, twiceShared] },
    right: {
      k: `array`,
      items: [
        { k: `array`, items: [copy(2), copy(3)] },
        { k: `array`, items: [copy(2), copy(3)] },
      ],
    },
    mutation: `none`,
  }
}
type SharedHistory = [
  fields: Array<{ k: `str`; v: string }>,
  left: number,
  right: number,
]
const sharedConstructed: ReadonlyArray<ConstructedHistory<SharedHistory>> = [
  {
    name: `a three-string row shared under two parents`,
    enters: [`shared-subtree-history`],
    build: ([, left, right]) => [
      [`alpha`, `beta`, `gamma`].map((v) => ({ k: `str` as const, v })),
      left,
      right,
    ],
  },
]
const hasShared = (spec: Spec): boolean =>
  nodes(spec).some(([node]) => node.k === `shared`)
// A RegExp whose `lastIndex` is a plain object: `hash` must refuse it (rule 6).
// Read from the canonical form, not the spec: a Map entry under a repeated key
// is dropped by the realized Map, and the model drops it the same way.
const hasObjectHeader = (spec: Spec): boolean =>
  JSON.stringify(canon(spec)).includes(`["object-header",`)
const HEADER_REJECTION = `Cannot hash a RegExp whose lastIndex is an object`
function rejectsHeader(hashValue: () => number): boolean {
  try {
    hashValue()
    return false
  } catch (error) {
    return error instanceof TypeError && error.message === HEADER_REJECTION
  }
}

function expectedPair({ pair }: PairPlan): boolean {
  return identity(pair.left) === identity(pair.right)
}

function drivePair(
  { pair, seeds }: PairPlan,
  observe: Observe,
  modules: ReadonlyArray<Module> = MODULES,
): void {
  const expected = identity(pair.left) === identity(pair.right)
  const left = realize(pair.left, seeds[0])
  const right = realize(pair.right, seeds[1])
  if (hasShared(pair.left) || hasShared(pair.right))
    observe(`reach`, `shared-subtree-history`)
  for (const module of modules) {
    const context = `${module.name}, ${pair.mutation}: ${identity(pair.left)} vs ${identity(pair.right)}`
    // A throw from any call is the `completion` observation of this module;
    // its remaining cuts are not read.
    try {
      observe(`equality, ${context}`, {
        kind: `equality`,
        actual: module.equalHashValues(left, right),
      })
      observe(`symmetry, ${context}`, {
        kind: `equality`,
        actual: module.equalHashValues(right, left),
      })
      const rejecting = [
        hasObjectHeader(pair.left),
        hasObjectHeader(pair.right),
      ]
      if (rejecting[0] || rejecting[1]) {
        // Rule 6: a side that holds an object header is refused by `hash`;
        // the digest laws below have no digest to compare.
        for (const [side, value] of [left, right].entries())
          if (rejecting[side])
            observe(`header rejection ${side}, ${context}`, {
              kind: `header rejection`,
              actual: rejectsHeader(() => module.hash(value)),
            })
      } else if (expected)
        observe(`hash, ${context}`, {
          kind: `hash consequence`,
          actual: Object.is(module.hash(left), module.hash(right)),
        })
      else if (module.name === `native`)
        observe(`digests apart, ${context}`, {
          kind: `digests apart`,
          actual: !Object.is(module.hash(left), module.hash(right)),
        })
    } catch (error) {
      observe(`completion, ${context}`, {
        kind: `completion`,
        actual:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
      })
    }
  }
}

function checkPair(
  _plan: PairPlan,
  trace: ReadonlyArray<Observation>,
  expected: boolean,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    const actual = value as { kind: string; actual: unknown }
    const mismatch = differs(
      checkpoint,
      actual.kind,
      actual.actual,
      actual.kind === `equality` ? expected : true,
    )
    if (mismatch) return mismatch
  }
  return pass
}

// The model is `identity` (and its encoding `canon`): equal identities must
// share a verdict and hash. The grammar `pairArb` is calibrated below.
// What this oracle owns: the gap report judges these entries, and their
// reference trees within the package, by this file's tests.

// ---------------------------------------------------------------------------
// Campaigns. Each generated property has a fixed campaign and a random
// campaign over the same grammar and check. A path replay of one property
// runs its recorded history once and every other test stands aside. A seed
// alone reseeds the random campaigns.

describe(`hash identity oracle`, () => {
  oracleProperty({
    id: `ivm.hash-identity`,
    law: {
      statement: `D2 equality is symmetric and agrees with independent value identity; equal identities have equal hashes under native and colliding-marker modules, and different identities have different native digests. Every call completes, and no test evaluates more sites than the shipped code's work bound (a ratchet against its site counts, judged under the gap report) allows.`,
      authority: `The existing nine value-identity rules documented above; work counting as a law (maintainer decision, 2026-11-30).`,
      limits: `The original bounded recursive value-spec grammar, mutations and realization seeds; collision freedom is not promised. The work bound judges only under the gap report.`,
    },
    owns: [
      `src/hashing/hash.ts#hash`,
      `src/hashing/hash.ts#equalHashValues`,
      `src/hashing/hash.ts#registerOpaqueHash`,
    ],
    histories: {
      arbitrary: fc.tuple(pairArb, fc.nat(), fc.nat()),
      runs: 300,
      fixedSeeds: [2026930],
    },
    // The work bound explained above.
    work: { ratio: 1.01 },
    resolve: ([pair, left, right]) => ({
      pair,
      seeds: [left, right] as [number, number],
    }),
    model: expectedPair,
    driver: drivePair,
    check: checkPair,
    calibrations: [
      {
        name: `rejects a call that throws`,
        law: `completion`,
        corrupt: (trace) => [
          ...trace,
          {
            checkpoint: `completion, native, none: calibration`,
            value: {
              kind: `completion`,
              actual: `TypeError: undefined is not iterable`,
            },
          },
        ],
      },
    ],
  })
  oracleProperty({
    id: `ivm.hash-identity-shared`,
    law: {
      statement: `A pair of equal DAG values whose shared row is met again under a second parent compares equal, hashes equal, completes, and does no more work than the shipped memo of compared pairs allows.`,
      authority: `The value-identity rules documented above; work counting as a law (maintainer decision, 2026-11-30).`,
      limits: `One DAG shape (sharedPair) over a row of one to four generated string fields; sharing across other container kinds is not generated.`,
    },
    owns: [
      `src/hashing/hash.ts#hash`,
      `src/hashing/hash.ts#equalHashValues`,
      `src/hashing/hash.ts#registerOpaqueHash`,
    ],
    histories: {
      // String fields built with fc.record, so a constructed history can be
      // taken back and shrunk.
      arbitrary: fc.tuple(
        fc.array(
          fc.record({
            k: fc.constant(`str` as const),
            v: fc.string({ maxLength: 6 }),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        fc.nat(),
        fc.nat(),
      ),
      runs: 300,
      fixedSeeds: [2026930],
      states: [`shared-subtree-history`],
      constructed: sharedConstructed,
    },
    // The work bound explained above; the memo mutants are its target.
    work: { ratio: 1.01 },
    resolve: ([fields, left, right]) => ({
      pair: sharedPair(fields),
      seeds: [left, right] as [number, number],
    }),
    model: expectedPair,
    driver: drivePair,
    check: checkPair,
  })

  // The caps of structural hashing, at their boundary. Each nested array is
  // one structural level, the root the first, so 768 levels hash and 769
  // throw. The root array's length header and each element count one unit
  // of work, so 999,999 elements hash and 1,000,000 throw. The depth cap
  // counts the objects on the path from the root, not the objects hashed, so
  // a wide value of 2,000 sibling objects hashes (`width`).
  type CapHistory = { cap: `depth` | `work` | `width`; past: boolean }
  const capHistories: Array<CapHistory> = [
    { cap: `width`, past: false },
    { cap: `depth`, past: false },
    { cap: `depth`, past: true },
    { cap: `work`, past: false },
    { cap: `work`, past: true },
  ]
  function capValue({ cap, past }: CapHistory): unknown {
    if (cap === `width`) return Array.from({ length: 2000 }, () => ({}))
    if (cap === `depth`) {
      let value: unknown = 0
      for (let level = 0; level < 768 + (past ? 1 : 0); level++) value = [value]
      return value
    }
    return Array.from({ length: 999_999 + (past ? 1 : 0) }, (_, i) => i)
  }
  const expectedCap = ({ cap, past }: CapHistory): string | null =>
    past
      ? `RangeError: Value is too complex to hash safely: structural ${cap}`
      : null
  function driveCap(history: CapHistory, observe: Observe): void {
    let rejection: string | null = null
    try {
      hash(capValue(history))
    } catch (error) {
      rejection =
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
    }
    observe(`hash at the ${history.cap} cap`, rejection)
  }
  function checkCap(
    _history: CapHistory,
    trace: ReadonlyArray<Observation>,
    expected: string | null,
  ): Verdict {
    for (const { checkpoint, value } of trace) {
      const mismatch = differs(checkpoint, `hash caps`, value, expected)
      if (mismatch) return mismatch
    }
    return pass
  }
  oracleProperty({
    id: `ivm.hash-caps`,
    law: {
      statement: `A value at the structural depth cap or the structural work cap hashes; one step past either is rejected with a RangeError that names the cap.`,
      authority: `hash.ts MAX_STRUCTURAL_HASH_DEPTH (768) and MAX_STRUCTURAL_HASH_WORK (1,000,000), implementation parameters of the hashing module; hash-work.test.ts keeps the ordinary examples.`,
      limits: `Nested arrays for depth, a flat array of numbers for work, and a flat array of empty objects for width; other shapes reach the caps through the same counters.`,
    },
    owns: [`src/hashing/hash.ts#hash`],
    histories: capHistories,
    label: ({ cap, past }) =>
      cap === `width` ? `wide value` : `${cap} cap${past ? `, one past` : ``}`,
    model: expectedCap,
    driver: driveCap,
    check: checkCap,
    calibrations: [
      {
        name: `rejects a cap that does not reject`,
        law: `hash caps`,
        corrupt: (trace, plan) =>
          plan.past
            ? trace.map((entry) => ({ ...entry, value: null }))
            : undefined,
      },
    ],
  })

  // A reference leaf hashes by an id drawn from a module counter, mixed with a
  // random constant so that the id's bytes never equal a small integer's. The
  // law behind it is work: a function and the number of its id must not share
  // a hashed bucket. Each kind gets a fresh leaf, hashed twice (stable) and
  // compared with every integer from 0 to 4,095 (the counter stays below that
  // within one test file).
  type ReferenceKind = `fn` | `handle` | `file` | `bigbin`
  function freshReferenceLeaf(kind: ReferenceKind): object {
    if (kind === `fn`) return () => 1
    if (kind === `file`) return new File([`y`], `g.txt`)
    if (kind === `bigbin`) return new Uint8Array(200)
    const handle = { state: 2 }
    registerOpaqueHash(handle)
    return handle
  }
  const INTEGERS_CHECKED = 4096
  function driveReferenceLeaf(kind: ReferenceKind, observe: Observe): void {
    const leaf = freshReferenceLeaf(kind)
    const digest = hash(leaf)
    observe(`${kind}: stable`, {
      kind: `reference hash stable`,
      actual: hash(leaf) === digest,
    })
    let collision: number | null = null
    for (let k = 0; k < INTEGERS_CHECKED && collision === null; k++)
      if (hash(k) === digest) collision = k
    observe(`${kind}: apart from integers`, {
      kind: `reference leaves hash apart from integers`,
      actual: collision,
    })
  }
  oracleProperty({
    id: `ivm.hash-reference-leaves`,
    law: {
      statement: `A fresh reference leaf hashes the same twice, and its digest equals no integer's from 0 to 4,095.`,
      authority: `Rule 2 above (reference leaves compare by identity) and work counting as a law (maintainer decision, 2026-11-30): a leaf must not share a bucket with the number of its id.`,
      limits: `Four leaf kinds and the first 4,096 integers; a module counter past that is outside this history.`,
    },
    owns: [
      `src/hashing/hash.ts#hash`,
      `src/hashing/hash.ts#registerOpaqueHash`,
    ],
    histories: [`fn`, `handle`, `file`, `bigbin`] as Array<ReferenceKind>,
    label: (kind) => kind,
    model: () => ({
      [`reference hash stable`]: true,
      [`reference leaves hash apart from integers`]: null,
    }),
    driver: driveReferenceLeaf,
    check: (_kind, trace, expected) => {
      for (const { checkpoint, value } of trace) {
        const actual = value as { kind: keyof typeof expected; actual: unknown }
        const mismatch = differs(
          checkpoint,
          actual.kind,
          actual.actual,
          expected[actual.kind],
        )
        if (mismatch) return mismatch
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects a leaf that hashes like an integer`,
        law: `reference leaves hash apart from integers`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint.endsWith(`apart from integers`)
              ? {
                  ...entry,
                  value: {
                    kind: `reference leaves hash apart from integers`,
                    actual: 1,
                  },
                }
              : entry,
          ),
      },
    ],
  })

  // Hashing a dense array lists its indices in one order without a sort. The
  // instrument counts `Array.prototype.sort` calls on two or more elements
  // while `hash` runs; the empty symbol-key list sorts with no elements.
  type DenseField = { k: `num`; v: number } | { k: `str`; v: string }
  const denseArb = fc.array(
    fc.oneof(
      fc.record({
        k: fc.constant(`num` as const),
        v: fc.integer({ min: -3, max: 3 }),
      }),
      fc.record({
        k: fc.constant(`str` as const),
        v: fc.string({ maxLength: 3 }),
      }),
    ),
    { minLength: 2, maxLength: 8 },
  )
  function driveDense(fields: Array<DenseField>, observe: Observe): void {
    const value = fields.map((field) => field.v)
    const realSort = Array.prototype.sort
    let sorts = 0
    const spy = vi.spyOn(Array.prototype, `sort`).mockImplementation(function (
      this: Array<unknown>,
      compare,
    ) {
      if (this.length >= 2) sorts++
      return realSort.call(this, compare)
    })
    try {
      hash(value)
    } finally {
      spy.mockRestore()
    }
    observe(`sorts while hashing a dense array`, sorts)
  }
  oracleProperty({
    id: `ivm.hash-dense-array-sorts`,
    law: {
      statement: `Hashing an array whose keys are its indices sorts no key list.`,
      authority: `The dense-array shortcut of hashObject in hash.ts; work counting is a law (maintainer decision, 2026-11-30).`,
      limits: `Flat arrays of two to eight numbers and short strings; nested dense arrays and arrays with extra properties are outside this history.`,
    },
    owns: [`src/hashing/hash.ts#hash`],
    histories: { arbitrary: denseArb, runs: 100, fixedSeeds: [2026931] },
    model: () => 0,
    driver: driveDense,
    check: (_fields, trace, expected) => {
      for (const { checkpoint, value } of trace) {
        const mismatch = differs(
          checkpoint,
          `dense arrays sort no keys`,
          value,
          expected,
        )
        if (mismatch) return mismatch
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects a sort of a dense array's keys`,
        law: `dense arrays sort no keys`,
        corrupt: (trace) => trace.map((entry) => ({ ...entry, value: 1 })),
      },
    ],
  })

  // Fixed witnesses for rules that a wrong design would plausibly break.
  const fixedWitnesses: Array<[string, Spec, Spec]> = [
    // 128 bytes is the longest binary value hashed by content (rule 4); the
    // model compares every `bin` by its bytes.
    [
      `a 128-byte binary value compares by its bytes`,
      { k: `bin`, bytes: Array.from({ length: 128 }, (_, i) => i) },
      { k: `bin`, bytes: Array.from({ length: 128 }, (_, i) => i) },
    ],
    // `null` leaves the stream untouched and `undefined` writes its marker;
    // the two must hash apart (`digests apart`).
    [`null differs from undefined`, { k: `null` }, { k: `undef` }],
    // Each boolean writes its own marker: without them both booleans would
    // leave the stream as empty as `null` does.
    [
      `true differs from false`,
      { k: `bool`, v: true },
      { k: `bool`, v: false },
    ],
    [`true differs from null`, { k: `bool`, v: true }, { k: `null` }],
    // Keys and string values are framed alike, so the `KEY` separator and the
    // `NULL` marker are what keep two null-valued keys apart from one key whose
    // value is the other key's name (`digests apart`).
    [
      `two null-valued keys differ from a key whose value is the other key`,
      {
        k: `obj`,
        entries: [
          [`a`, { k: `null` }],
          [`b`, { k: `null` }],
        ],
        syms: [],
      },
      { k: `obj`, entries: [[`a`, { k: `str`, v: `b` }]], syms: [] },
    ],
    // Without the separator one key's content can take the next key's place
    // in the stream: two keys with equal values against one key whose name and
    // value run the two together.
    [
      `two keys differ from one key that swallows the next`,
      {
        k: `obj`,
        entries: [
          [`a`, { k: `num`, v: 0 }],
          [`b`, { k: `num`, v: 0 }],
        ],
        syms: [],
      },
      {
        k: `obj`,
        entries: [[`a\0\0\0\0`, { k: `str`, v: `b\0\0\0\0` }]],
        syms: [],
      },
    ],
    [
      `a hole differs from undefined`,
      { k: `array`, items: [null, num(1)] },
      { k: `array`, items: [{ k: `undef` }, num(1)] },
    ],
    // The two objects have one key each, and a read of the missing key gives
    // `undefined` on both sides, so only the key test tells them apart.
    [
      `a key with an undefined value differs from another key with one`,
      { k: `obj`, entries: [[`a`, { k: `undef` }]], syms: [] },
      { k: `obj`, entries: [[`b`, { k: `undef` }]], syms: [] },
    ],
    [
      `a symbol key with an undefined value differs from another symbol key`,
      { k: `obj`, entries: [], syms: [[0, { k: `undef` }]] },
      { k: `obj`, entries: [], syms: [[1, { k: `undef` }]] },
    ],
    [
      `a trailing hole changes the length`,
      { k: `array`, items: [num(1)] },
      { k: `array`, items: [num(1), null] },
    ],
    [
      `lastIndex distinguishes regular expressions`,
      { k: `regex`, source: `a`, flags: `g`, lastIndex: 0 },
      { k: `regex`, source: `a`, flags: `g`, lastIndex: 1 },
    ],
    [
      `Map entry order counts`,
      {
        k: `map`,
        entries: [
          [{ k: `str`, v: `a` }, num(1)],
          [{ k: `str`, v: `b` }, num(2)],
        ],
      },
      {
        k: `map`,
        entries: [
          [{ k: `str`, v: `b` }, num(2)],
          [{ k: `str`, v: `a` }, num(1)],
        ],
      },
    ],
    [
      `a Map differs from an array of its entries`,
      { k: `map`, entries: [[{ k: `str`, v: `a` }, num(1)]] },
      {
        k: `array`,
        items: [{ k: `array`, items: [{ k: `str`, v: `a` }, num(1)] }],
      },
    ],
    [
      `a Set differs from an array of its values`,
      { k: `set`, items: [num(1), num(2)] },
      { k: `array`, items: [num(1), num(2)] },
    ],
    [
      `an empty Map differs from an empty Set`,
      { k: `map`, entries: [] },
      { k: `set`, items: [] },
    ],
    [
      `an empty Map differs from an empty array and an empty object`,
      { k: `map`, entries: [] },
      { k: `array`, items: [] },
    ],
    [
      `an empty Set differs from an empty object`,
      { k: `set`, items: [] },
      { k: `obj`, entries: [], syms: [] },
    ],
    [
      `a Set differs from a Map with the same entry pairs`,
      {
        k: `set`,
        items: [{ k: `array`, items: [{ k: `str`, v: `a` }, num(1)] }],
      },
      { k: `map`, entries: [[{ k: `str`, v: `a` }, num(1)]] },
    ],
    [
      `an object Map key compares by structure`,
      {
        k: `map`,
        entries: [[{ k: `obj`, entries: [[`a`, num(1)]], syms: [] }, num(1)]],
      },
      {
        k: `map`,
        entries: [[{ k: `obj`, entries: [[`a`, num(2)]], syms: [] }, num(1)]],
      },
    ],
    [
      `a number Map key differs from its text`,
      { k: `map`, entries: [[num(1), num(1)]] },
      { k: `map`, entries: [[{ k: `str`, v: `1` }, num(1)]] },
    ],
    [
      `a Map key counts`,
      { k: `map`, entries: [[{ k: `str`, v: `a` }, num(1)]] },
      { k: `map`, entries: [[{ k: `str`, v: `b` }, num(1)]] },
    ],
    [
      `binary values differ from arrays of their bytes`,
      { k: `bin`, bytes: [1, 2] },
      { k: `array`, items: [num(1), num(2)] },
    ],
    [
      `registered handles with equal contents differ`,
      { k: `ref`, kind: `handle`, id: 0 },
      { k: `ref`, kind: `handle`, id: 1 },
    ],
    // The handle is `{ state: 1 }`. Only the reference-leaf test on the
    // handle's side keeps it apart from a plain object with that property.
    [
      `a registered handle differs from an object with the same contents`,
      { k: `ref`, kind: `handle`, id: 0 },
      { k: `obj`, entries: [[`state`, num(1)]], syms: [] },
    ],
    [
      `large binary values compare by reference`,
      { k: `ref`, kind: `bigbin`, id: 0 },
      { k: `ref`, kind: `bigbin`, id: 1 },
    ],
    [
      `binary values with one changed byte differ`,
      { k: `bin`, bytes: [1, 2] },
      { k: `bin`, bytes: [1, 3] },
    ],
    [`invalid dates are equal`, { k: `date`, t: NaN }, { k: `date`, t: NaN }],
    [`a date differs from its timestamp`, { k: `date`, t: 1 }, num(1)],
    [`a bigint differs from the equal number`, { k: `big`, v: 1n }, num(1)],
    [
      `Temporal values compare by type and text`,
      { k: `temporal`, i: 0 },
      { k: `temporal`, i: 1 },
    ],
    [
      `symbol keys compare by identity`,
      { k: `obj`, entries: [], syms: [[0, num(1)]] },
      { k: `obj`, entries: [], syms: [[1, num(1)]] },
    ],
  ]
  // The fixed witnesses run through the same driver, model, and check as the
  // generated campaign. pairArb is a chained arbitrary, so it cannot take
  // these pairs back; they form one enumerated property. Each former test ran
  // its pair under several realization seeds; each seed pair is a history.
  const fixedPairHistories: Array<PairPlan & { name: string }> = [
    ...fixedWitnesses.flatMap(([name, left, right]) =>
      (
        [
          [1, 2],
          [3, 4],
        ] as Array<[number, number]>
      ).map((seeds) => ({
        name,
        pair: { left, right, mutation: `replace` as const },
        seeds,
      })),
    ),
    // Some seeds share the child on the left side.
    ...Array.from({ length: 19 }, (_, index) => index + 1).map((seed) => ({
      name: `does not accept a second copy because the first copy matched`,
      pair: {
        left: {
          k: `twice`,
          child: { k: `obj`, entries: [[`a`, num(1)]], syms: [] },
        } satisfies Spec,
        right: {
          k: `array`,
          items: [
            { k: `obj`, entries: [[`a`, num(1)]], syms: [] },
            { k: `obj`, entries: [[`a`, num(2)]], syms: [] },
          ],
        } satisfies Spec,
        mutation: `split` as const,
      },
      seeds: [seed, seed] as [number, number],
    })),
    // Different seeds choose sharing, prototypes, carriers, and -0.
    ...Array.from({ length: 39 }, (_, index) => index + 1).map((seed) => {
      const spec: Spec = {
        k: `twice`,
        child: {
          k: `obj`,
          entries: [
            [`a`, num(0)],
            [`b`, { k: `bin`, bytes: [1] }],
          ],
          syms: [],
        },
      }
      return {
        name: `treats shared and copied subtrees, prototypes, and hidden properties as equal`,
        pair: { left: spec, right: spec, mutation: `none` as const },
        seeds: [seed, seed + 101] as [number, number],
      }
    }),
  ]
  oracleProperty({
    id: `ivm.hash-identity-fixed`,
    law: {
      statement: `D2 equality is symmetric and agrees with independent value identity; equal identities have equal hashes under native and colliding-marker modules, and different identities have different native digests. Every call completes, and no test evaluates more sites than the shipped code's work bound (a ratchet against its site counts, judged under the gap report) allows.`,
      authority: `The existing nine value-identity rules documented above; work counting as a law (maintainer decision, 2026-11-30).`,
      limits: `Named witnesses for rules that a wrong design would plausibly break, which the chained pair grammar cannot take back; each is replayed under its former realization seeds through the same driver, model, and check. The work bound judges only under the gap report.`,
    },
    owns: [
      `src/hashing/hash.ts#hash`,
      `src/hashing/hash.ts#equalHashValues`,
      `src/hashing/hash.ts#registerOpaqueHash`,
    ],
    histories: fixedPairHistories,
    // The work bound explained above; the length-mismatch witness measures it.
    work: { ratio: 1.01 },
    label: ({ name, seeds }) => `${name} (seeds ${seeds[0]}, ${seeds[1]})`,
    model: expectedPair,
    driver: drivePair,
    check: checkPair,
  })

  // A map and a set whose colliding-marker digests are equal. The driver
  // first confirms the collision, so the witness tests identity and not the
  // digest. A digest-only equality must be rejected on it.
  const digestOnly: Module = {
    name: `digest-only mutant`,
    hash: colliding.hash,
    equalHashValues: (a, b) => colliding.hash(a) === colliding.hash(b),
  }
  function driveDigestCollision(
    plan: PairPlan,
    observe: Observe,
    modules: ReadonlyArray<Module> = MODULES,
  ): void {
    const left = realize(plan.pair.left, plan.seeds[0])
    const right = realize(plan.pair.right, plan.seeds[1])
    expect(colliding.hash(left)).toBe(colliding.hash(right))
    drivePair(plan, observe, modules)
  }
  oracleProperty({
    id: `ivm.hash-identity-digest-collision`,
    law: {
      statement: `D2 equality is symmetric and agrees with independent value identity; equal identities have equal hashes under native and colliding-marker modules.`,
      authority: `The existing nine value-identity rules documented above.`,
      limits: `One map and set pair whose colliding-marker digests are equal; a digest-only equality calibrates the comparison.`,
    },
    owns: [
      `src/hashing/hash.ts#hash`,
      `src/hashing/hash.ts#equalHashValues`,
      `src/hashing/hash.ts#registerOpaqueHash`,
    ],
    histories: [
      {
        pair: {
          left: { k: `map`, entries: [] },
          right: { k: `set`, items: [] },
          mutation: `retype`,
        },
        seeds: [1, 2],
      },
    ] satisfies Array<PairPlan>,
    label: () =>
      `keeps distinct identities separate when their digests collide`,
    model: expectedPair,
    driver: driveDigestCollision,
    check: checkPair,
    calibrations: [
      {
        name: `rejects a digest-only equality on colliding digests`,
        law: `equality`,
        driver: (plan, observe) =>
          driveDigestCollision(plan, observe, [digestOnly]),
      },
    ],
  })
})
