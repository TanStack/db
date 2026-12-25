/**
 * # Does a structural identity agree with D2 value identity?
 *
 * This oracle owns the agreement of structural identity with D2 value
 * identity, checked on what `equalHashValues(a, b)` and
 * `structuralIdentity(a)` return for generated value pairs. It owns
 * `src/hashing/hash.ts#structuralIdentity` and
 * `src/hashing/hash.ts#equalHashValues`.
 *
 * ```ts
 * equalHashValues(a, b)                                      // → true exactly when the model's normal forms are equal
 * structuralIdentity(a) === structuralIdentity(b)            // → true when a and b are equal values
 *                                                            // → a and b are equal values, when both identities are defined and the same
 * structuralIdentity({ n: [1, 'x'] })                        // → a string: the value is eligible
 * structuralIdentity([[[[[1]]]]])                            // → undefined: a container at depth 4 or a reference leaf has none
 * ```
 *
 * groupBy merges two contributions without hashing them when their
 * structural identities are equal, and compares them by hash when either has
 * none. That is sound only if the identity agrees with D2 value identity:
 *
 * 1. Equal values get the same result: both undefined, or one string.
 *    Otherwise an insert and its retraction fall under different keys and
 *    never cancel.
 * 2. Values that share a defined identity are equal. Otherwise different
 *    contributions merge.
 * 3. An eligible value has a defined identity: a primitive, or a container
 *    nested less than the depth cap whose members are eligible, with no
 *    enumerable symbol key, no reference leaf (a function, a registered
 *    handle, a `File`, a binary value over 128 bytes), and no RegExp with a
 *    NaN `lastIndex`. groupBy's bypass of hashing is owed to such rows; an
 *    identity that returns undefined for them is sound and hashes every
 *    contribution. Work counting is a law (maintainer decision, 2026-11-30).
 * 4. An ineligible value has none. The depth cap (`MAX_IDENTITY_DEPTH`, 4 in
 *    hash.ts) is an implementation parameter named here with its authority,
 *    as the Index oracle names its promotion thresholds: it bounds the work
 *    and the recursion of the identity, including on a cyclic value, so a
 *    container at nesting depth 4 or deeper, and everything that holds one,
 *    gets no identity, and reference leaves and NaN headers get none at any
 *    depth. A design that returns a string there compares by an identity
 *    whose size is not bounded, or by one that two unequal references share.
 *
 * Every call completes (`completion`): a throw from `equalHashValues` or
 * `structuralIdentity` is observed as its text and fails, so a design that
 * throws fails a law and not only the harness.
 *
 * Model: values are built from generated specs, and two values are equal
 * exactly when their specs denote equal values after normalization: -0 as 0,
 * every NaN as one value, object entries in key order, and holes kept.
 * `deep` and explicit one-element `array` nodes denote the same nested arrays.
 * Symbol leaf indices denote stable symbol instances, not their descriptions.
 * Distinct RegExp objects whose lastIndex is NaN compare unequal because D2
 * compares headers with ===. The model shares no code with the hashing module;
 * a sanity check also compares it with `equalHashValues`.
 *
 * Histories: equal pairs use one comparable spec or two spellings of the same
 * nested arrays. Reference leaves (`ref`: a function, a registered handle, or a
 * 200-byte binary value) are shared by id across both sides, so one id is one
 * object and two ids are two objects that D2 tells apart by reference. A
 * `cycle` is an array that holds itself; two of them are equal under D2, as is
 * an unadorned array that only wraps one (the unfolding is the same). An
 * enumerable string or symbol field on that wrapper remains a separate key.
 * The depth cap ends the identity's recursion on them. Their builds vary
 * array subclasses, object prototypes, key order, and non-enumerable symbols;
 * D2 identity ignores those differences.
 * Independent pairs use two specs. Strings and keys include every separator
 * the identity uses and digits, so an encoding that loses where one part
 * ends fails law 2. Values include distinct symbols with the same description,
 * enumerable symbol keys, Dates (also invalid), RegExps with a numeric or a
 * reference-leaf `lastIndex` (a header that D2 compares with `===`, so a
 * reference header equals only itself and gets no identity), Maps and Sets
 * with zero to two entries, arrays with an
 * enumerable non-index field or an enumerable symbol key (ineligible, like an
 * object with one), binary values of up to three bytes and at the 128-byte
 * content threshold (129 bytes and more is a reference leaf, equal only to
 * itself, so the equal-pair grammar leaves it out as it leaves out a NaN
 * `lastIndex`), holes, reference leaves, self-holding arrays, and nesting at
 * and past the identity's depth cap.
 *
 * Reach (ORC-015): the laws depend on histories that the driver reports from
 * the specs of a pair, and each state has a constructed history in every
 * campaign: `cycle` (a self-holding array), `reference-member` (a reference
 * leaf as a member), `reference-header` (a reference leaf as a RegExp
 * `lastIndex`), `container-at-depth-cap` (a depth-gated value at nesting
 * depth 4, ineligible by depth alone), `container-below-depth-cap` (one at
 * depth 3, the last eligible level), and, in the independent-pair grammar
 * only, `nan-last-index`. Both grammars construct a
 * `symbol-bearing-cycle-wrapper`: an array whose sole indexed member unfolds
 * to a cycle and whose enumerable symbol field contributes a separate key.
 * Its payload and nested wrapping vary with each campaign base, so cyclic
 * unfolding cannot erase container-owned fields.
 * Fixed pairs cover distinct symbols with the same description, and different
 * object kinds with the same body. Hand-written collision pairs are ordinary
 * tests in structural-identity.test.ts. Fixed representation witnesses verify that the driver reaches each
 * prototype, key-order, and hidden-symbol variant it claims. The depth cap
 * does not decide equality; law 4 names its value, so changing it changes
 * law 4 and nothing else here.
 * Both generated pair grammars run fixed and fresh-seed campaigns. A replay
 * seed and path select the requested property without running the fixed one.
 */
import vm from 'node:vm'
import { describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import {
  equalHashValues,
  registerOpaqueHash,
  structuralIdentity,
} from '../src/hashing/hash.js'
import {
  differs,
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property.js'
import type {
  ConstructedHistory,
  Observation,
  Verdict,
} from '../../db/tests/oracle-property.js'

type RefSpec = { k: `ref`; kind: `fn` | `handle` | `bigbin`; id: number }

type Spec =
  | { k: `leaf`; i: number }
  | { k: `text`; s: string }
  | { k: `array`; items: Array<Spec | null>; extra?: Spec; symbol?: Spec }
  | { k: `object`; entries: Array<[string, Spec]>; symbol?: Spec }
  | { k: `date`; t: number }
  // A `lastIndex` is a header that D2 compares with `===`: a number, or a
  // reference leaf that equals only itself.
  | { k: `regexp`; flags: string; lastIndex: number | RefSpec }
  | { k: `map`; values: Array<Spec> }
  | { k: `set`; values: Array<Spec> }
  | { k: `binary`; bytes: Array<number> }
  | { k: `deep`; depth: number; v: Spec }
  // A reference leaf: one object per id, shared by both sides of a pair.
  | RefSpec
  // An array that holds itself.
  | { k: `cycle` }

const SYMBOL = Symbol(`s`)
const ENUMERABLE_SYMBOL = Symbol(`enumerable`)
const LEAVES: ReadonlyArray<unknown> = [
  0,
  -0,
  Number.NaN,
  1,
  1n,
  ``,
  true,
  false,
  null,
  undefined,
  SYMBOL,
  Symbol(`s`),
]
// Every separator and tag the identity uses, plus digits.
const textArbitrary = fc.string({
  unit: fc.constantFrom(`a`, `|`, `=`, `:`, `"`, `#`, `[`, `{`, `0`, `1`, `2`),
  maxLength: 4,
})

class Sub extends Array<unknown> {}
class Instance {}

const refArbitrary: fc.Arbitrary<RefSpec> = fc.record({
  k: fc.constant(`ref` as const),
  kind: fc.constantFrom(`fn` as const, `handle` as const, `bigbin` as const),
  id: fc.nat(1),
})

const specArbitrary = fc.letrec<{ spec: Spec }>((tie) => ({
  spec: fc.oneof(
    { depthSize: `small`, withCrossShrink: true },
    {
      weight: 3,
      arbitrary: fc.record({
        k: fc.constant(`leaf` as const),
        i: fc.nat(LEAVES.length - 1),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        k: fc.constant(`text` as const),
        s: textArbitrary,
      }),
    },
    fc.record(
      {
        k: fc.constant(`array` as const),
        // null marks a hole.
        items: fc.array(fc.option(tie(`spec`), { nil: null, freq: 5 }), {
          maxLength: 3,
        }),
        extra: tie(`spec`),
        symbol: tie(`spec`),
      },
      { requiredKeys: [`k`, `items`] },
    ),
    fc.record(
      {
        k: fc.constant(`object` as const),
        entries: fc.uniqueArray(fc.tuple(textArbitrary, tie(`spec`)), {
          maxLength: 3,
          selector: ([key]) => key,
        }),
        symbol: tie(`spec`),
      },
      { requiredKeys: [`k`, `entries`] },
    ),
    fc.record({
      k: fc.constant(`date` as const),
      t: fc.constantFrom(0, 1, Number.NaN),
    }),
    fc.record({
      k: fc.constant(`regexp` as const),
      flags: fc.constantFrom(``, `g`),
      lastIndex: fc.oneof(
        { weight: 3, arbitrary: fc.constantFrom(0, 1, Number.NaN) },
        refArbitrary,
      ),
    }),
    fc.record({
      k: fc.constant(`map` as const),
      values: fc.array(tie(`spec`), { maxLength: 2 }),
    }),
    fc.record({
      k: fc.constant(`set` as const),
      values: fc.array(tie(`spec`), { maxLength: 2 }),
    }),
    fc.record({
      k: fc.constant(`binary` as const),
      // Short values, and values at the 128-byte content threshold and just
      // past it (a reference leaf from 129 bytes on).
      bytes: fc.oneof(
        { weight: 3, arbitrary: fc.array(fc.nat(2), { maxLength: 3 }) },
        fc.array(fc.nat(2), { minLength: 128, maxLength: 129 }),
      ),
    }),
    fc.record({
      k: fc.constant(`deep` as const),
      depth: fc.integer({ min: 3, max: 6 }),
      v: tie(`spec`),
    }),
    refArbitrary,
    fc.record({ k: fc.constant(`cycle` as const) }),
  ),
})).spec

// Reference leaves by id: equal ids are one object, so a pair that names the
// same id is equal by reference, and two ids are two objects whose contents
// D2 never reads. A handle is registered with `registerOpaqueHash`, as a
// mutable row handle is before it enters a structural value.
const REFS = new Map<string, object>()
function refObject(kind: `fn` | `handle` | `bigbin`, id: number): object {
  const name = `${kind}:${id}`
  let value = REFS.get(name)
  if (value === undefined) {
    if (kind === `fn`) value = () => id
    else if (kind === `bigbin`) value = new Uint8Array(200)
    else {
      value = { state: id }
      registerOpaqueHash(value)
    }
    REFS.set(name, value)
  }
  return value
}

// Two values built from one spec are unequal when the spec holds a RegExp
// with a NaN lastIndex or a binary value over 128 bytes (a reference leaf,
// fresh on each build). This grammar check does not consult the normal-form
// model; the independent-pair grammar still generates those specs.
function selfUnequal(spec: Spec): boolean {
  switch (spec.k) {
    case `regexp`:
      return typeof spec.lastIndex === `number` && Number.isNaN(spec.lastIndex)
    case `binary`:
      return spec.bytes.length > BINARY_CONTENT_BYTES
    case `array`:
      return (
        spec.items.some((item) => item !== null && selfUnequal(item)) ||
        (spec.extra !== undefined && selfUnequal(spec.extra)) ||
        (spec.symbol !== undefined && selfUnequal(spec.symbol))
      )
    case `object`:
      return (
        spec.entries.some(([, value]) => selfUnequal(value)) ||
        (spec.symbol !== undefined && selfUnequal(spec.symbol))
      )
    case `map`:
    case `set`:
      return spec.values.some(selfUnequal)
    case `deep`:
      return selfUnequal(spec.v)
    default:
      return false
  }
}
// Rule 2 of D2 value identity: a binary value of more than this many bytes
// compares by reference.
const BINARY_CONTENT_BYTES = 128
const comparableSpecArbitrary = specArbitrary.filter(
  (spec) => !selfUnequal(spec),
)

const sameSpec = (left: Spec, right: Spec) =>
  JSON.stringify(left) === JSON.stringify(right)

// Each spelling has an unmapper, so a constructed history can be taken back
// and shrunk like a generated one.
const equalSpecPairArbitrary = fc.oneof(
  comparableSpecArbitrary.map(
    (spec): [Spec, Spec] => [spec, spec],
    (pair: unknown) => {
      const [left, right] = pair as [Spec, Spec]
      if (!sameSpec(left, right)) throw new Error(`not one spec twice`)
      return left
    },
  ),
  fc.tuple(comparableSpecArbitrary, fc.integer({ min: 3, max: 5 })).map(
    ([spec, depth]): [Spec, Spec] => [
      { k: `array`, items: [{ k: `deep`, depth, v: spec }] },
      { k: `deep`, depth: depth + 1, v: spec },
    ],
    (pair: unknown): [Spec, number] => {
      const [left, right] = pair as [Spec, Spec]
      const inner = left.k === `array` ? left.items[0] : null
      if (
        left.k === `array` &&
        left.items.length === 1 &&
        left.extra === undefined &&
        left.symbol === undefined &&
        inner?.k === `deep` &&
        right.k === `deep` &&
        right.depth === inner.depth + 1 &&
        sameSpec(right.v, inner.v)
      )
        return [inner.v, inner.depth]
      throw new Error(`not two spellings of one nested array`)
    },
  ),
)

/** Build a value; `vary` picks representations that D2 identity ignores. */
function build(spec: Spec, vary: () => boolean): unknown {
  switch (spec.k) {
    case `leaf`:
      return LEAVES[spec.i]
    case `text`:
      return spec.s
    case `array`: {
      const array: Array<unknown> = vary() ? new Sub() : []
      array.length = spec.items.length
      spec.items.forEach((item, index) => {
        if (item !== null) array[index] = build(item, vary)
      })
      if (spec.extra !== undefined) {
        Object.assign(array, { note: build(spec.extra, vary) })
      }
      if (spec.symbol)
        array[ENUMERABLE_SYMBOL as never] = build(spec.symbol, vary)
      if (vary()) Object.defineProperty(array, Symbol(`hidden`), { value: 1 })
      return array
    }
    case `object`: {
      const choice = vary()
        ? vary()
          ? `classObject`
          : `nullPrototype`
        : `plain`
      const object: Record<PropertyKey, unknown> =
        choice === `classObject`
          ? new Instance()
          : choice === `nullPrototype`
            ? Object.create(null)
            : {}
      const entries = vary() ? [...spec.entries].reverse() : spec.entries
      for (const [key, value] of entries) object[key] = build(value, vary)
      if (spec.symbol) object[ENUMERABLE_SYMBOL] = build(spec.symbol, vary)
      if (vary()) Object.defineProperty(object, Symbol(`hidden`), { value: 1 })
      return object
    }
    case `date`:
      return new Date(spec.t)
    case `regexp`: {
      const regexp = new RegExp(`a`, spec.flags)
      regexp.lastIndex =
        typeof spec.lastIndex === `number`
          ? spec.lastIndex
          : (refObject(spec.lastIndex.kind, spec.lastIndex.id) as never)
      return regexp
    }
    case `map`:
      return new Map<string, unknown>(
        spec.values.map((value, index): [string, unknown] => [
          index === 0 ? `k` : `x`,
          build(value, vary),
        ]),
      )
    case `set`:
      // Wrap the second value so JS Set never deduplicates two primitive values
      // before D2 can compare their ordered entries.
      return new Set<unknown>(
        spec.values.map((value, index) =>
          index === 0 ? build(value, vary) : [index, build(value, vary)],
        ),
      )
    case `binary`:
      return new Uint8Array(spec.bytes)
    case `deep`: {
      let value = build(spec.v, vary)
      for (let level = 0; level < spec.depth; level++) value = [value]
      return value
    }
    case `ref`:
      return refObject(spec.kind, spec.id)
    case `cycle`: {
      const array: Array<unknown> = vary() ? new Sub() : []
      array[0] = array
      return array
    }
  }
}

/** The model: a spec's normal form, or undefined when it equals nothing. */
function normal(spec: Spec): string | undefined {
  const parts = (specs: Array<Spec | null>) => {
    const out: Array<string> = []
    for (const item of specs) {
      if (item === null) {
        out.push(`hole`)
        continue
      }
      const part = normal(item)
      if (part === undefined) return undefined
      out.push(part)
    }
    return out
  }
  switch (spec.k) {
    case `leaf`: {
      const value = LEAVES[spec.i]
      if (typeof value === `number`)
        return Number.isNaN(value)
          ? `number:NaN`
          : `number:${value === 0 ? 0 : value}`
      if (typeof value === `symbol`) return `symbol:${spec.i}`
      if (typeof value === `string`) return `string:${JSON.stringify(value)}`
      return `${typeof value}:${String(value)}`
    }
    case `text`:
      return `string:${JSON.stringify(spec.s)}`
    case `array`: {
      const items = parts(spec.items)
      if (items === undefined) return undefined
      // A self-holding array is its own infinite unfolding, so D2 cannot tell
      // it from an unadorned array that only wraps one: both are `[[[...]]]`
      // forever. Extra enumerable keys still distinguish the wrapper.
      if (
        items.length === 1 &&
        items[0] === CYCLE &&
        spec.extra === undefined &&
        spec.symbol === undefined
      )
        return CYCLE
      const base = `array:${JSON.stringify(items)}`
      const extra = spec.extra === undefined ? `` : normal(spec.extra)
      const symbol = spec.symbol === undefined ? `` : normal(spec.symbol)
      if (extra === undefined || symbol === undefined) return undefined
      return extra === `` && symbol === ``
        ? base
        : `${base}:note:${JSON.stringify([extra, symbol])}`
    }
    case `object`: {
      const entries: Array<[string, string]> = []
      for (const [key, value] of [...spec.entries].sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      )) {
        const part = normal(value)
        if (part === undefined) return undefined
        entries.push([key, part])
      }
      const symbol = spec.symbol === undefined ? `` : normal(spec.symbol)
      if (symbol === undefined) return undefined
      return `object:${JSON.stringify([entries, symbol])}`
    }
    case `date`:
      return `date:${Number.isNaN(spec.t) ? `invalid` : spec.t}`
    case `regexp`:
      // A reference header equals only the same object, which both sides of
      // a pair share by id.
      if (typeof spec.lastIndex !== `number`)
        return `regexp:${spec.flags}:${normal(spec.lastIndex)}`
      return Number.isNaN(spec.lastIndex)
        ? undefined
        : `regexp:${spec.flags}:${spec.lastIndex}`
    case `map`: {
      const values = parts(spec.values)
      return values && `map:${JSON.stringify(values)}`
    }
    case `set`: {
      const values = parts(spec.values)
      if (values === undefined) return undefined
      // The second Set member is a fresh [index, value] array in build().
      if (values.length === 2) {
        values[1] = `array:${JSON.stringify([`number:1`, values[1]])}`
      }
      return `set:${JSON.stringify(values)}`
    }
    case `binary`:
      // Over the content threshold a binary value is a reference leaf, fresh
      // on each build, so it equals nothing the model can name.
      return spec.bytes.length > BINARY_CONTENT_BYTES
        ? undefined
        : `binary:${spec.bytes.join(`,`)}`
    case `deep`: {
      // `deep` is model shorthand for repeated single-element arrays.
      let value = normal(spec.v)
      if (value === undefined || value === CYCLE) return value
      for (let level = 0; level < spec.depth; level++) {
        value = `array:${JSON.stringify([value])}`
      }
      return value
    }
    case `ref`:
      // Equal only to the same object.
      return `ref:${spec.kind}:${spec.id}`
    case `cycle`:
      // Every self-holding array equals every other: D2 closes the cycle at
      // the pair it has already compared.
      return CYCLE
  }
}
const CYCLE = `cycle:array`

type AgreementPlan = {
  leftSpec: Spec
  rightSpec: Spec
  left: unknown
  right: unknown
}

// Laws 3 and 4: whether a value built from `spec`, placed at nesting depth
// `depth` (0 at the root), has a defined identity. The depth cap is 4
// (hash.ts MAX_IDENTITY_DEPTH): a container at depth 4 or deeper has none,
// and the depth of a member follows how D2 reads the container. A Map is read
// as its list of [key, value] pairs, so a pair sits one level below the Map
// and a value two below; a Set is read as its list of values, and this
// grammar builds its second member as a [1, value] array. A primitive has an
// identity at any depth; `null` is one. A reference leaf, a self-holding
// array (the cap ends its recursion), an enumerable symbol key, and a NaN
// `lastIndex` have none.
const IDENTITY_DEPTH_CAP = 4
function identityDefined(spec: Spec, depth = 0): boolean {
  const within = depth < IDENTITY_DEPTH_CAP
  const member = (child: Spec | null, at: number) =>
    child === null || identityDefined(child, at)
  switch (spec.k) {
    case `leaf`:
    case `text`:
      return true
    case `ref`:
    case `cycle`:
      return false
    case `date`:
      return within
    case `binary`:
      return within && spec.bytes.length <= BINARY_CONTENT_BYTES
    case `regexp`:
      return (
        within &&
        typeof spec.lastIndex === `number` &&
        !Number.isNaN(spec.lastIndex)
      )
    case `array`:
      return (
        within &&
        spec.symbol === undefined &&
        spec.items.every((item) => member(item, depth + 1)) &&
        member(spec.extra ?? null, depth + 1)
      )
    case `object`:
      return (
        within &&
        spec.symbol === undefined &&
        spec.entries.every(([, value]) => member(value, depth + 1))
      )
    case `map`:
      return (
        within &&
        (spec.values.length === 0 || depth + 1 < IDENTITY_DEPTH_CAP) &&
        spec.values.every((value) => member(value, depth + 2))
      )
    case `set`:
      return (
        within &&
        spec.values.every((value, index) =>
          index === 0
            ? member(value, depth + 1)
            : depth + 1 < IDENTITY_DEPTH_CAP && member(value, depth + 2),
        )
      )
    case `deep`:
      return (
        depth + spec.depth - 1 < IDENTITY_DEPTH_CAP &&
        member(spec.v, depth + spec.depth)
      )
  }
}

type Agreement = { equal: boolean; defined: [left: boolean, right: boolean] }

// The declared states, read from a pair's specs. `gatedDepths` lists the
// nesting depth of every depth-gated node with the same accounting as
// `identityDefined`, so the two depth states name the boundary of law 4.
type ReachState =
  | `cycle`
  | `reference-member`
  | `reference-header`
  | `container-at-depth-cap`
  | `container-below-depth-cap`
  | `nan-last-index`
  | `symbol-bearing-cycle-wrapper`
function gatedDepths(spec: Spec, depth: number, out: Array<number>): void {
  const child = (item: Spec | null | undefined, at: number) => {
    if (item) gatedDepths(item, at, out)
  }
  switch (spec.k) {
    case `leaf`:
    case `text`:
    case `ref`:
      return
    case `date`:
    case `binary`:
    case `regexp`:
    case `cycle`:
      out.push(depth)
      return
    case `array`:
      out.push(depth)
      spec.items.forEach((item) => child(item, depth + 1))
      child(spec.extra, depth + 1)
      child(spec.symbol, depth + 1)
      return
    case `object`:
      out.push(depth)
      spec.entries.forEach(([, value]) => child(value, depth + 1))
      child(spec.symbol, depth + 1)
      return
    case `map`:
      out.push(depth)
      spec.values.forEach((value) => {
        out.push(depth + 1)
        child(value, depth + 2)
      })
      return
    case `set`:
      out.push(depth)
      spec.values.forEach((value, index) => {
        if (index === 0) child(value, depth + 1)
        else {
          out.push(depth + 1)
          child(value, depth + 2)
        }
      })
      return
    case `deep`:
      for (let level = 0; level < spec.depth; level++) out.push(depth + level)
      child(spec.v, depth + spec.depth)
  }
}
function nodesOf(spec: Spec, out: Array<Spec> = []): Array<Spec> {
  out.push(spec)
  switch (spec.k) {
    case `array`:
      spec.items.forEach((item) => item && nodesOf(item, out))
      if (spec.extra) nodesOf(spec.extra, out)
      if (spec.symbol) nodesOf(spec.symbol, out)
      break
    case `object`:
      spec.entries.forEach(([, value]) => nodesOf(value, out))
      if (spec.symbol) nodesOf(spec.symbol, out)
      break
    case `map`:
    case `set`:
      spec.values.forEach((value) => nodesOf(value, out))
      break
    case `deep`:
      nodesOf(spec.v, out)
      break
    default:
      break
  }
  return out
}
// This is a grammar predicate, not the normal-form model: only the cycle and
// indexed wrappers with no extra enumerable keys have an infinite unary path.
function unadornedCycle(spec: Spec | null): boolean {
  if (spec === null) return false
  if (spec.k === `cycle`) return true
  if (spec.k === `deep`) return unadornedCycle(spec.v)
  return (
    spec.k === `array` &&
    spec.items.length === 1 &&
    spec.extra === undefined &&
    spec.symbol === undefined &&
    unadornedCycle(spec.items[0]!)
  )
}
function reachOf(specs: ReadonlyArray<Spec>): Set<ReachState> {
  const states = new Set<ReachState>()
  for (const spec of specs) {
    const depths: Array<number> = []
    gatedDepths(spec, 0, depths)
    if (depths.includes(IDENTITY_DEPTH_CAP))
      states.add(`container-at-depth-cap`)
    if (depths.includes(IDENTITY_DEPTH_CAP - 1))
      states.add(`container-below-depth-cap`)
    for (const node of nodesOf(spec)) {
      if (node.k === `cycle`) states.add(`cycle`)
      if (
        node.k === `array` &&
        node.items.length === 1 &&
        node.symbol !== undefined &&
        unadornedCycle(node.items[0]!)
      )
        states.add(`symbol-bearing-cycle-wrapper`)
      if (node.k === `ref`) states.add(`reference-member`)
      if (node.k === `regexp` && typeof node.lastIndex !== `number`)
        states.add(`reference-header`)
      if (
        node.k === `regexp` &&
        typeof node.lastIndex === `number` &&
        Number.isNaN(node.lastIndex)
      )
        states.add(`nan-last-index`)
    }
  }
  return states
}

// Normal forms decide value identity independently of production. The original
// reference-equality exception also permits a value to agree with itself.
// `defined` names the sides that law 3 promises an identity; law 4 denies the
// others one.
function expectedAgreement({
  leftSpec,
  rightSpec,
  left,
  right,
}: AgreementPlan): Agreement {
  const leftNormal = normal(leftSpec)
  return {
    equal:
      left === right ||
      (leftNormal !== undefined && leftNormal === normal(rightSpec)),
    defined: [identityDefined(leftSpec), identityDefined(rightSpec)],
  }
}

// Read equality and both structural identities at the original comparison cut.
function driveAgreement(
  { leftSpec, rightSpec, left, right }: AgreementPlan,
  observe: (checkpoint: string, value: unknown) => void,
  trackReach = false,
): void {
  if (trackReach)
    for (const state of reachOf([leftSpec, rightSpec])) observe(`reach`, state)
  try {
    observe(`value identity`, {
      equal: equalHashValues(left, right),
      leftIdentity: structuralIdentity(left),
      rightIdentity: structuralIdentity(right),
    })
  } catch (error) {
    observe(`value identity`, {
      rejection:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
    })
  }
}

function checkAgreement(
  _plan: AgreementPlan,
  trace: ReadonlyArray<Observation>,
  expected: Agreement,
): Verdict {
  for (const { checkpoint, value } of trace) {
    if (checkpoint === `reach`) continue
    if (typeof value === `object` && value !== null && `rejection` in value) {
      const mismatch = differs(checkpoint, `completion`, value.rejection, null)
      if (mismatch) return mismatch
      continue
    }
    const { equal, leftIdentity, rightIdentity } = value as {
      equal: boolean
      leftIdentity: string | undefined
      rightIdentity: string | undefined
    }
    const mismatch =
      differs(checkpoint, `model vs equalHashValues`, equal, expected.equal) ??
      (expected.equal
        ? differs(checkpoint, `equal values`, leftIdentity, rightIdentity)
        : undefined) ??
      (leftIdentity !== undefined && leftIdentity === rightIdentity
        ? differs(
            checkpoint,
            `a shared identity: ${leftIdentity}`,
            expected.equal,
            true,
          )
        : undefined) ??
      differs(
        checkpoint,
        expected.defined[0]
          ? `eligible values get an identity`
          : `ineligible values get none`,
        leftIdentity !== undefined,
        expected.defined[0],
      ) ??
      differs(
        checkpoint,
        expected.defined[1]
          ? `eligible values get an identity`
          : `ineligible values get none`,
        rightIdentity !== undefined,
        expected.defined[1],
      )
    if (mismatch) return mismatch
  }
  return pass
}

function decisions(...values: Array<boolean>): () => boolean {
  let index = 0
  return () => values[index++] ?? false
}

// Named fixed histories of counterexamples the random campaign found. Nested `deep`
// nodes compose, so these specs build equal values; an empty text leaf and the
// leaf it shares a value with must also normalize alike.
// The independent-values arbitrary takes some of them back, and they replay
// as its fixed histories. The rest replay through the same resolve, driver,
// model, and check as one enumerated property.
const independentPairArbitrary = fc.tuple(specArbitrary, specArbitrary)
const independentFixedHistories = (
  [
    [
      `nested deep nodes`,
      { k: `deep`, depth: 6, v: { k: `leaf`, i: 3 } },
      {
        k: `deep`,
        depth: 3,
        v: { k: `deep`, depth: 3, v: { k: `leaf`, i: 3 } },
      },
    ],
    [
      `an empty string in a set`,
      { k: `set`, values: [{ k: `text`, s: `` }] },
      { k: `set`, values: [{ k: `leaf`, i: 5 }] },
    ],
    [
      `a deep node and an explicit array`,
      {
        k: `array`,
        items: [{ k: `deep`, depth: 5, v: { k: `leaf`, i: 3 } }],
      },
      { k: `deep`, depth: 6, v: { k: `leaf`, i: 3 } },
    ],
    [
      `adjacent nesting depths`,
      {
        k: `array`,
        items: [{ k: `deep`, depth: 5, v: { k: `leaf`, i: 3 } }],
      },
      { k: `deep`, depth: 5, v: { k: `leaf`, i: 3 } },
    ],
    [
      `distinct symbols with the same description`,
      { k: `leaf`, i: 10 },
      { k: `leaf`, i: 11 },
    ],
    [
      `two functions`,
      { k: `ref`, kind: `fn`, id: 0 },
      { k: `ref`, kind: `fn`, id: 1 },
    ],
    [
      `one function twice`,
      { k: `ref`, kind: `fn`, id: 0 },
      { k: `ref`, kind: `fn`, id: 0 },
    ],
    [
      `two 200-byte binary values`,
      { k: `ref`, kind: `bigbin`, id: 0 },
      { k: `ref`, kind: `bigbin`, id: 1 },
    ],
    [
      `two registered handles in rows`,
      { k: `object`, entries: [[`h`, { k: `ref`, kind: `handle`, id: 0 }]] },
      { k: `object`, entries: [[`h`, { k: `ref`, kind: `handle`, id: 1 }]] },
    ],
    [`two self-holding arrays`, { k: `cycle` }, { k: `cycle` }],
    [
      `an object at the depth cap and one above it`,
      { k: `deep`, depth: 4, v: { k: `object`, entries: [] } },
      { k: `deep`, depth: 3, v: { k: `object`, entries: [] } },
    ],
    [
      `a Map whose values sit at the depth cap`,
      { k: `deep`, depth: 2, v: { k: `map`, values: [{ k: `date`, t: 0 }] } },
      { k: `deep`, depth: 1, v: { k: `map`, values: [{ k: `date`, t: 0 }] } },
    ],
    [
      `a Map and Set with the same entry body`,
      { k: `map`, values: [{ k: `leaf`, i: 0 }] },
      {
        k: `set`,
        values: [
          {
            k: `array`,
            items: [
              { k: `text`, s: `k` },
              { k: `leaf`, i: 0 },
            ],
          },
        ],
      },
    ],
    [
      `a Map and object with the same entry body`,
      { k: `map`, values: [{ k: `leaf`, i: 0 }] },
      {
        k: `object`,
        entries: [
          [
            `0`,
            {
              k: `array`,
              items: [
                { k: `text`, s: `k` },
                { k: `leaf`, i: 0 },
              ],
            },
          ],
        ],
      },
    ],
    [
      `a Set and object with the same entry body`,
      { k: `set`, values: [{ k: `leaf`, i: 0 }] },
      { k: `object`, entries: [[`0`, { k: `leaf`, i: 0 }]] },
    ],
    [
      `Maps that differ at the second entry`,
      {
        k: `map`,
        values: [
          { k: `leaf`, i: 0 },
          { k: `leaf`, i: 0 },
        ],
      },
      {
        k: `map`,
        values: [
          { k: `leaf`, i: 0 },
          { k: `leaf`, i: 3 },
        ],
      },
    ],
    [
      `Sets that differ at the second entry`,
      {
        k: `set`,
        values: [
          { k: `leaf`, i: 0 },
          { k: `leaf`, i: 0 },
        ],
      },
      {
        k: `set`,
        values: [
          { k: `leaf`, i: 0 },
          { k: `leaf`, i: 3 },
        ],
      },
    ],
    [
      `arrays that differ at an enumerable non-index field`,
      {
        k: `array`,
        items: [{ k: `leaf`, i: 0 }],
        extra: { k: `leaf`, i: 0 },
      },
      {
        k: `array`,
        items: [{ k: `leaf`, i: 0 }],
        extra: { k: `leaf`, i: 3 },
      },
    ],
    [
      `a bare cycle and a wrapper with an enumerable symbol`,
      { k: `cycle` },
      {
        k: `array`,
        items: [{ k: `cycle` }],
        symbol: { k: `leaf`, i: 0 },
      },
    ],
  ] as Array<[string, Spec, Spec]>
).map(([name, left, right]) => ({
  name: `agrees with D2 value identity for ${name}`,
  history: [left, right] as [Spec, Spec],
}))

// Two named representation witnesses. Each builds a plain value and a
// variant from the same spec; the variant takes representations that D2
// identity ignores. The driver first confirms that the variant has the named
// representation, so the witness tests identity, then reads the same
// agreement as the generated campaigns.
type RepresentationHistory = {
  name: string
  representation: `array subclass` | `class instance` | `null prototype`
  spec: Spec
  decisions: Array<boolean>
}
const representationHistories: Array<RepresentationHistory> = [
  {
    name: `ignores array subclass and hidden symbol representations`,
    representation: `array subclass`,
    spec: { k: `array`, items: [{ k: `leaf`, i: 3 }] },
    decisions: [true, true],
  },
  ...(
    [
      [`class instance`, [true, true, true, true]],
      [`null prototype`, [true, false, false, false]],
    ] as const
  ).map(([representation, choices]) => ({
    name: `ignores object prototype, key order, and hidden symbol representations`,
    representation,
    spec: {
      k: `object`,
      entries: [
        [`a`, { k: `leaf`, i: 0 }],
        [`b`, { k: `leaf`, i: 3 }],
      ],
    } satisfies Spec,
    decisions: [...choices],
  })),
]

function expectRepresentation(
  representation: RepresentationHistory[`representation`],
  variant: unknown,
): void {
  switch (representation) {
    case `array subclass`: {
      expect(variant).toBeInstanceOf(Sub)
      const [hidden] = Object.getOwnPropertySymbols(variant)
      expect(hidden).toBeDefined()
      expect(
        Object.getOwnPropertyDescriptor(variant, hidden!)?.enumerable,
      ).toBe(false)
      return
    }
    case `class instance`: {
      expect(variant).toBeInstanceOf(Instance)
      expect(Object.keys(variant as object)).toEqual([`b`, `a`])
      const [hidden] = Object.getOwnPropertySymbols(variant as object)
      expect(hidden).toBeDefined()
      expect(
        Object.getOwnPropertyDescriptor(variant, hidden!)?.enumerable,
      ).toBe(false)
      return
    }
    case `null prototype`:
      expect(Object.getPrototypeOf(variant)).toBeNull()
  }
}

// Constructed histories name each declared state in every campaign. The
// equal-pair builders keep the campaign's own coins and put one spec on both
// sides; the independent builders put two objects of one kind on the two
// sides. An object nested four deep enters both depth states: its arrays
// sit at depths 0 to 3 and it sits at the cap.
const CYCLE_SPEC: Spec = { k: `cycle` }
const symbolCycle = (symbol: Spec, member: Spec = CYCLE_SPEC): Spec => ({
  k: `array`,
  items: [member],
  symbol,
})
const fnRef = (id: number): Spec => ({ k: `ref`, kind: `fn`, id })
const refHeader = (id: number): Spec => ({
  k: `regexp`,
  flags: ``,
  lastIndex: { k: `ref`, kind: `fn`, id },
})
const AT_CAP: Spec = { k: `deep`, depth: 4, v: { k: `object`, entries: [] } }
const BELOW_CAP: Spec = { k: `deep`, depth: 3, v: { k: `object`, entries: [] } }
const NAN_REGEXP: Spec = { k: `regexp`, flags: ``, lastIndex: Number.NaN }
const equalConstructed: ReadonlyArray<
  ConstructedHistory<[[Spec, Spec], Array<boolean>]>
> = [
  {
    name: `a self-holding array on both sides`,
    enters: [`cycle`],
    build: ([, coins]) => [[CYCLE_SPEC, CYCLE_SPEC], coins],
  },
  {
    name: `one function on both sides`,
    enters: [`reference-member`],
    build: ([, coins]) => [[fnRef(0), fnRef(0)], coins],
  },
  {
    name: `one RegExp with a function header on both sides`,
    enters: [`reference-header`],
    build: ([, coins]) => [[refHeader(0), refHeader(0)], coins],
  },
  {
    name: `an object at the depth cap on both sides`,
    enters: [`container-at-depth-cap`, `container-below-depth-cap`],
    build: ([, coins]) => [[AT_CAP, AT_CAP], coins],
  },
  {
    name: `an object below the depth cap on both sides`,
    enters: [`container-below-depth-cap`],
    build: ([, coins]) => [[BELOW_CAP, BELOW_CAP], coins],
  },
  {
    name: `a symbol-bearing cyclic wrapper on both sides`,
    enters: [`symbol-bearing-cycle-wrapper`],
    build: ([[payload], coins]) => {
      const wrapper = symbolCycle(payload)
      return [[wrapper, wrapper], coins]
    },
  },
]
const independentConstructed: ReadonlyArray<ConstructedHistory<[Spec, Spec]>> =
  [
    {
      name: `two self-holding arrays`,
      enters: [`cycle`],
      build: () => [CYCLE_SPEC, CYCLE_SPEC],
    },
    {
      name: `two functions as members`,
      enters: [`reference-member`],
      build: () => [fnRef(0), fnRef(1)],
    },
    {
      name: `two RegExps with function headers`,
      enters: [`reference-header`],
      build: () => [refHeader(0), refHeader(1)],
    },
    {
      name: `an object at the depth cap beside one below it`,
      enters: [`container-at-depth-cap`, `container-below-depth-cap`],
      build: () => [AT_CAP, BELOW_CAP],
    },
    {
      name: `two RegExps with a NaN lastIndex`,
      enters: [`nan-last-index`],
      build: () => [NAN_REGEXP, NAN_REGEXP],
    },
    {
      name: `a bare cycle beside a symbol-bearing wrapper`,
      enters: [`symbol-bearing-cycle-wrapper`],
      build: ([payload]) => [CYCLE_SPEC, symbolCycle(payload)],
    },
    {
      name: `a symbol-bearing cycle wrapper beside an unadorned wrapper`,
      enters: [`symbol-bearing-cycle-wrapper`],
      build: ([payload, shape]) => {
        const member: Spec = {
          k: `deep`,
          depth: 3 + (nodesOf(shape).length % 4),
          v: CYCLE_SPEC,
        }
        return [symbolCycle(payload, member), { k: `array`, items: [member] }]
      },
    },
  ]

describe(`structuralIdentity`, () => {
  oracleProperty({
    id: `structural-identity.equal-representations`,
    law: {
      statement: `D2 equality agrees with the independent normal-form model, structural identity preserves equality while every shared defined identity denotes equal values, and a value has a defined identity exactly when it is eligible: within the depth cap, with no reference leaf (as a member or as a RegExp lastIndex header), enumerable symbol key, or NaN lastIndex.`,
      authority: `The existing structural-identity law documented above; work counting as a law (maintainer decision, 2026-11-30) for the eligible-value identity; hash.ts MAX_IDENTITY_DEPTH (4) as the named implementation parameter of law 4.`,
      limits: `The equal-spec grammar (with binary values at the 128-byte content threshold and symbol keys on arrays) and sixty-four representation decisions; a RegExp with a NaN lastIndex and a binary value over 128 bytes are left out, since two builds of one spec are unequal. Reads that mutate the value being identified (for example a getter that changes a shared node) are outside the contract; identity reads must be side-effect free (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-22).`,
    },
    // What this oracle owns: the gap report judges these entries, and their
    // reference trees within the package, by this file's tests.
    owns: [
      `src/hashing/hash.ts#structuralIdentity`,
      `src/hashing/hash.ts#equalHashValues`,
    ],
    histories: {
      arbitrary: fc.tuple(
        equalSpecPairArbitrary,
        fc.array(fc.boolean(), { minLength: 64, maxLength: 64 }),
      ),
      runs: 2000,
      fixedSeeds: [20261014],
      states: [
        `cycle`,
        `reference-member`,
        `reference-header`,
        `container-at-depth-cap`,
        `container-below-depth-cap`,
        `symbol-bearing-cycle-wrapper`,
      ],
      constructed: equalConstructed,
    },
    resolve: ([[leftSpec, rightSpec], coins]) => {
      let index = 0
      const vary = () => coins[index++ % coins.length]!
      return {
        leftSpec,
        rightSpec,
        left: build(leftSpec, () => false),
        right: build(rightSpec, vary),
      }
    },
    model: expectedAgreement,
    driver: (plan, observe) => {
      driveAgreement(plan, observe, true)
      return Promise.resolve()
    },
    check: checkAgreement,
  })

  oracleProperty({
    id: `structural-identity.independent-values`,
    law: {
      statement: `D2 equality agrees with the independent normal-form model, structural identity preserves equality while every shared defined identity denotes equal values, and a value has a defined identity exactly when it is eligible: within the depth cap, with no reference leaf (as a member or as a RegExp lastIndex header), enumerable symbol key, or NaN lastIndex.`,
      authority: `The existing structural-identity law documented above; work counting as a law (maintainer decision, 2026-11-30) for the eligible-value identity; hash.ts MAX_IDENTITY_DEPTH (4) as the named implementation parameter of law 4.`,
      limits: `The independent-spec grammar with plain representations, including binary values at and past the 128-byte content threshold and symbol keys on arrays.`,
    },
    owns: [
      `src/hashing/hash.ts#structuralIdentity`,
      `src/hashing/hash.ts#equalHashValues`,
    ],
    histories: {
      arbitrary: independentPairArbitrary,
      runs: 2000,
      fixedSeeds: [1158727847],
      fixed: independentFixedHistories.filter(({ history }) =>
        independentPairArbitrary.canShrinkWithoutContext(history),
      ),
      states: [
        `cycle`,
        `reference-member`,
        `reference-header`,
        `container-at-depth-cap`,
        `container-below-depth-cap`,
        `nan-last-index`,
        `symbol-bearing-cycle-wrapper`,
      ],
      constructed: independentConstructed,
    },
    resolve: ([leftSpec, rightSpec]) => ({
      leftSpec,
      rightSpec,
      left: build(leftSpec, () => false),
      right: build(rightSpec, () => false),
    }),
    model: expectedAgreement,
    driver: (plan, observe) => {
      driveAgreement(plan, observe, true)
      return Promise.resolve()
    },
    check: checkAgreement,
    calibrations: [
      {
        name: `rejects a call that throws`,
        law: `completion`,
        corrupt: (trace) =>
          trace.map((entry) => ({
            ...entry,
            value: {
              rejection: `TypeError: Cannot convert undefined or null to object`,
            },
          })),
      },
      {
        name: `rejects an undefined identity for an eligible value`,
        law: `eligible values get an identity`,
        // Both eligible sides lose their identity, so an equal pair still
        // agrees under law 1 and only law 3 can reject the corruption.
        corrupt: (trace, plan) =>
          identityDefined(plan.leftSpec)
            ? trace.map((entry) => ({
                ...entry,
                value: {
                  ...(entry.value as Record<string, unknown>),
                  leftIdentity: undefined,
                  ...(identityDefined(plan.rightSpec)
                    ? { rightIdentity: undefined }
                    : {}),
                },
              }))
            : undefined,
      },
      {
        name: `rejects a defined identity for an ineligible value`,
        law: `ineligible values get none`,
        // Both ineligible sides get one string, so an equal pair still agrees
        // under laws 1 and 2 and only law 4 can reject the corruption.
        corrupt: (trace, plan) =>
          identityDefined(plan.leftSpec)
            ? undefined
            : trace.map((entry) => ({
                ...entry,
                value: {
                  ...(entry.value as Record<string, unknown>),
                  leftIdentity: `{:0:`,
                  ...(identityDefined(plan.rightSpec)
                    ? {}
                    : { rightIdentity: `{:0:` }),
                },
              })),
      },
      {
        name: `rejects cyclic unfolding that erases an enumerable symbol`,
        law: `model vs equalHashValues`,
        history: {
          constructed: `a bare cycle beside a symbol-bearing wrapper`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `value identity`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as Record<string, unknown>),
                    equal: true,
                  },
                }
              : entry,
          ),
      },
    ],
  })
  oracleProperty({
    id: `structural-identity.representation-fixed`,
    law: {
      statement: `D2 equality agrees with the independent normal-form model, structural identity preserves equality while every shared defined identity denotes equal values, and a value has a defined identity exactly when it is eligible: within the depth cap, with no reference leaf (as a member or as a RegExp lastIndex header), enumerable symbol key, or NaN lastIndex.`,
      authority: `The existing structural-identity law documented above; work counting as a law (maintainer decision, 2026-11-30) for the eligible-value identity; hash.ts MAX_IDENTITY_DEPTH (4) as the named implementation parameter of law 4.`,
      limits: `Named array-subclass, class-instance, and null-prototype representations of two specs; no additional value domain or mutation cut is introduced.`,
    },
    owns: [
      `src/hashing/hash.ts#structuralIdentity`,
      `src/hashing/hash.ts#equalHashValues`,
    ],
    histories: representationHistories,
    label: ({ name, representation }) => `${name}: ${representation}`,
    resolve: ({ representation, spec, decisions: choices }) => ({
      representation,
      leftSpec: spec,
      rightSpec: spec,
      left: build(spec, () => false),
      right: build(spec, decisions(...choices)),
    }),
    model: expectedAgreement,
    driver: (plan, observe) => {
      expectRepresentation(plan.representation, plan.right)
      driveAgreement(plan, observe)
      return Promise.resolve()
    },
    check: checkAgreement,
  })

  oracleProperty({
    id: `structural-identity.independent-values-fixed`,
    law: {
      statement: `D2 equality agrees with the independent normal-form model, structural identity preserves equality while every shared defined identity denotes equal values, and a value has a defined identity exactly when it is eligible: within the depth cap, with no reference leaf (as a member or as a RegExp lastIndex header), enumerable symbol key, or NaN lastIndex.`,
      authority: `The existing structural-identity law documented above; work counting as a law (maintainer decision, 2026-11-30) for the eligible-value identity; hash.ts MAX_IDENTITY_DEPTH (4) as the named implementation parameter of law 4.`,
      limits: `Named counterexamples with plain representations that the independent-spec arbitrary cannot take back; each replays through the same resolve, driver, model, and check.`,
    },
    owns: [
      `src/hashing/hash.ts#structuralIdentity`,
      `src/hashing/hash.ts#equalHashValues`,
    ],
    histories: independentFixedHistories.filter(
      ({ history }) =>
        !independentPairArbitrary.canShrinkWithoutContext(history),
    ),
    label: ({ name }) => name,
    resolve: ({ history: [leftSpec, rightSpec] }) => ({
      leftSpec,
      rightSpec,
      left: build(leftSpec, () => false),
      right: build(rightSpec, () => false),
    }),
    model: expectedAgreement,
    driver: (plan, observe) => {
      driveAgreement(plan, observe)
      return Promise.resolve()
    },
    check: checkAgreement,
  })

  // `multiMatchesCopy` is null where the mode does not build the multi-depth
  // holder; the shared-DAG law judges it only in the `dag` mode.
  type SharedIdentityDagObs = {
    bothDefined: boolean
    identitiesEqual: boolean
    leafReads: number
    multiMatchesCopy: boolean | null
  }

  const sharedIdentityDagStates = [
    `equal-dag`,
    `unequal-dag`,
    `mixed-depth-straddle`,
    `adjacent-depth-2-3-straddle`,
    `foreign-realm-sparse-arrays`,
  ] as const

  function buildWideSharedDag(
    fanout: number,
    leafValue: number,
    onNodeRead: () => void,
  ): object {
    const leaf = new Proxy(
      { v: leafValue },
      {
        get(target, prop, receiver) {
          if (prop === `v`) onNodeRead()
          return Reflect.get(target, prop, receiver)
        },
      },
    )
    const makeLevel = (child: object) => {
      const obj: Record<string, object> = {}
      for (let i = 0; i < fanout; i++) obj[`k${i}`] = child
      return new Proxy(obj, {
        get(target, prop, receiver) {
          if (prop === `k0`) onNodeRead()
          return Reflect.get(target, prop, receiver)
        },
      })
    }
    return makeLevel(makeLevel(makeLevel(leaf)))
  }

  type ExtendedSharedDagHistory = {
    fanout: number
    leafA: number
    leafB: number
    mode:
      | `dag`
      | `mixed-depth-straddle`
      | `adjacent-depth-2-3-straddle`
      | `foreign-realm-sparse-arrays`
  }

  oracleProperty<
    ExtendedSharedDagHistory,
    {
      equal: boolean
      expectDefined: boolean
      maxLeafReads: number
      multiMatchesCopy: boolean | null
    }
  >({
    id: `structural-identity.shared-dag-work`,
    law: {
      statement: `For every eligible shared-reference DAG within MAX_IDENTITY_DEPTH, structuralIdentity returns defined identities agreeing with leaf equality while visiting each shared node once per depth (at both intermediate and leaf depths), returns undefined when a shared subtree crosses MAX_IDENTITY_DEPTH at adjacent depths, and assigns distinct identities to foreign-realm sparse arrays of different lengths.`,
      authority: `AGENTS.md Algorithm Efficiency rule and src/hashing/hash.ts structuralIdentity contract.`,
      limits: `Depth-3 shared-reference object DAGs with fanout 6..12, mixed/adjacent depth straddles, and vm foreign-realm sparse arrays. Reads that mutate the value being identified (for example a getter that changes a shared node) are outside the contract; identity reads must be side-effect free (decision by Kyle Mathews, GitHub KyleAMathews, 2026-12-22).`,
    },
    owns: [`src/hashing/hash.ts#structuralIdentity`],
    histories: {
      arbitrary: fc.record({
        fanout: fc.integer({ min: 6, max: 12 }),
        leafA: fc.integer({ min: 0, max: 3 }),
        leafB: fc.integer({ min: 0, max: 3 }),
        mode: fc.constantFrom<ExtendedSharedDagHistory[`mode`]>(
          `dag`,
          `mixed-depth-straddle`,
          `adjacent-depth-2-3-straddle`,
          `foreign-realm-sparse-arrays`,
        ),
      }),
      runs: 35,
      fixedSeeds: [20261214],
      states: sharedIdentityDagStates,
      constructed: [
        {
          name: `equal wide shared DAG`,
          enters: [`equal-dag`],
          build: (base): ExtendedSharedDagHistory => ({
            ...base,
            leafB: base.leafA,
            fanout: 10,
            mode: `dag`,
          }),
        },
        {
          name: `unequal wide shared DAG`,
          enters: [`unequal-dag`],
          build: (base): ExtendedSharedDagHistory => ({
            ...base,
            leafB: (base.leafA + 1) % 4,
            fanout: 10,
            mode: `dag`,
          }),
        },
        {
          name: `shared object appearing on both sides of MAX_IDENTITY_DEPTH`,
          enters: [`mixed-depth-straddle`],
          build: (base): ExtendedSharedDagHistory => ({
            ...base,
            mode: `mixed-depth-straddle`,
          }),
        },
        {
          name: `shared object straddling adjacent depths 2 and 3`,
          enters: [`adjacent-depth-2-3-straddle`],
          build: (base): ExtendedSharedDagHistory => ({
            ...base,
            mode: `adjacent-depth-2-3-straddle`,
          }),
        },
        {
          name: `foreign-realm sparse arrays of different lengths stay distinct`,
          enters: [`foreign-realm-sparse-arrays`],
          build: (base): ExtendedSharedDagHistory => ({
            ...base,
            mode: `foreign-realm-sparse-arrays`,
          }),
        },
      ],
    },
    model: (history) => {
      if (
        history.mode === `mixed-depth-straddle` ||
        history.mode === `adjacent-depth-2-3-straddle`
      ) {
        return {
          equal: true,
          expectDefined: false,
          maxLeafReads: 6,
          multiMatchesCopy: null,
        }
      }
      if (history.mode === `foreign-realm-sparse-arrays`) {
        return {
          equal: false,
          expectDefined: true,
          maxLeafReads: 4,
          multiMatchesCopy: null,
        }
      }
      return {
        equal: history.leafA === history.leafB,
        expectDefined: true,
        // One read per level (depth 0, 1, 2 + leaf = 4 reads per side = 8 total),
        // catching caching only at leaf depth (which explodes to 144+ reads).
        maxLeafReads: 12,
        // A repeated hit at depth 2 must give the identity of the same shape
        // built from independent copies: the identity does not depend on sharing.
        multiMatchesCopy: true,
      }
    },
    driver: (history, observe) => {
      if (history.mode === `mixed-depth-straddle`) {
        let reads = 0
        const shared = new Proxy(
          { n: { v: history.leafA } },
          {
            get(target, prop, receiver) {
              reads++
              return Reflect.get(target, prop, receiver)
            },
          },
        )
        const value = { a: shared, z: { l: { m: shared } } }
        const id = structuralIdentity(value)
        observe(`reach`, `mixed-depth-straddle`)
        observe(`result`, {
          bothDefined: id !== undefined,
          identitiesEqual: id === undefined,
          leafReads: reads,
          multiMatchesCopy: null,
        } satisfies SharedIdentityDagObs)
        return
      }
      if (history.mode === `adjacent-depth-2-3-straddle`) {
        let reads = 0
        const shared = new Proxy(
          { n: { v: history.leafA } },
          {
            get(target, prop, receiver) {
              reads++
              return Reflect.get(target, prop, receiver)
            },
          },
        )
        // `a.b` puts `shared` at depth 2 (shared.n at depth 3 = eligible);
        // `c.d.e` puts `shared` at depth 3 (shared.n at depth 4 = ineligible).
        const value = { a: { b: shared }, c: { d: { e: shared } } }
        const id = structuralIdentity(value)
        observe(`reach`, `adjacent-depth-2-3-straddle`)
        observe(`result`, {
          bothDefined: id !== undefined,
          identitiesEqual: id === undefined,
          leafReads: reads,
          multiMatchesCopy: null,
        } satisfies SharedIdentityDagObs)
        return
      }
      if (history.mode === `foreign-realm-sparse-arrays`) {
        const lenA = history.leafA + 1
        const lenB = history.leafA + 2
        let reads = 0
        const counted = (array: Array<unknown>) =>
          new Proxy(array, {
            get(target, prop, receiver) {
              reads++
              return Reflect.get(target, prop, receiver)
            },
          })
        const arrA = counted(vm.runInNewContext(`Array(${lenA})`))
        const arrB = counted(vm.runInNewContext(`Array(${lenB})`))
        const idA = structuralIdentity(arrA)
        const idB = structuralIdentity(arrB)
        observe(`reach`, `foreign-realm-sparse-arrays`)
        observe(`result`, {
          bothDefined: idA !== undefined && idB !== undefined,
          identitiesEqual: idA === idB,
          leafReads: reads,
          multiMatchesCopy: null,
        } satisfies SharedIdentityDagObs)
        return
      }
      let nodeReads = 0
      const dagA = buildWideSharedDag(history.fanout, history.leafA, () => {
        nodeReads++
      })
      const dagB = buildWideSharedDag(history.fanout, history.leafB, () => {
        nodeReads++
      })
      const idA = structuralIdentity(dagA)
      const idB = structuralIdentity(dagB)
      // Also exercise multi-depth slot preservation: memoizing `shared` at
      // depth 2 must not overwrite its cached depth-1 slot for later depth-1 hits.
      const multiShared = new Proxy(
        { v: history.leafA },
        {
          get(target, prop, receiver) {
            if (prop === `v`) nodeReads++
            return Reflect.get(target, prop, receiver)
          },
        },
      )
      const multiHolder: Record<string, unknown> = {}
      for (let i = 0; i < history.fanout; i++) {
        const prefix = `k${String(i).padStart(2, `0`)}`
        multiHolder[`${prefix}_a`] = multiShared
        multiHolder[`${prefix}_b`] = { c: multiShared }
      }
      const multiId = structuralIdentity(multiHolder)
      // The same shape with independent copies has no shared node, so its
      // identity is the reference for the repeated-hit holder.
      const independentHolder: Record<string, unknown> = {}
      for (let i = 0; i < history.fanout; i++) {
        const prefix = `k${String(i).padStart(2, `0`)}`
        independentHolder[`${prefix}_a`] = { v: history.leafA }
        independentHolder[`${prefix}_b`] = { c: { v: history.leafA } }
      }
      const independentId = structuralIdentity(independentHolder)
      observe(
        `reach`,
        history.leafA === history.leafB ? `equal-dag` : `unequal-dag`,
      )
      observe(`result`, {
        bothDefined:
          idA !== undefined && idB !== undefined && multiId !== undefined,
        identitiesEqual: idA === idB,
        leafReads: nodeReads,
        multiMatchesCopy: multiId !== undefined && multiId === independentId,
      } satisfies SharedIdentityDagObs)
    },
    check: (_history, trace, expected) => {
      const entry = trace.find((item) => item.checkpoint === `result`)
      if (!entry) {
        return violation(`result`, `missing result`, `shared DAG identity`)
      }
      const actual = entry.value as SharedIdentityDagObs
      if (
        actual.bothDefined !== expected.expectDefined ||
        actual.identitiesEqual !== expected.equal
      ) {
        return violation(
          `result.identity`,
          `expected bothDefined=${String(expected.expectDefined)} and equal=${String(expected.equal)}, got ${JSON.stringify(actual)}`,
          `shared DAG identity`,
        )
      }
      if (actual.leafReads > expected.maxLeafReads) {
        return violation(
          `result.leafReads`,
          `expected at most ${expected.maxLeafReads} leaf reads, observed ${actual.leafReads}`,
          `shared DAG memoized work`,
        )
      }
      if (
        expected.multiMatchesCopy !== null &&
        actual.multiMatchesCopy !== expected.multiMatchesCopy
      ) {
        return violation(
          `result.multiMatchesCopy`,
          `expected the repeated-hit holder to match its independent copies (${String(expected.multiMatchesCopy)}), got ${String(actual.multiMatchesCopy)}`,
          `shared DAG identity`,
        )
      }
      return pass
    },
    calibrations: [
      {
        name: `rejects repeated-hit identity that differs from independent copies`,
        history: { constructed: `equal wide shared DAG` },
        law: `shared DAG identity`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SharedIdentityDagObs),
                    multiMatchesCopy: false,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects straddle reads above the declared bound`,
        history: {
          constructed: `shared object appearing on both sides of MAX_IDENTITY_DEPTH`,
        },
        law: `shared DAG memoized work`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SharedIdentityDagObs),
                    leafReads: 8,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects wrong equality agreement`,
        history: { constructed: `equal wide shared DAG` },
        law: `shared DAG identity`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SharedIdentityDagObs),
                    identitiesEqual: false,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects unmemoized DAG re-traversal`,
        history: { constructed: `equal wide shared DAG` },
        law: `shared DAG memoized work`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `result`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as SharedIdentityDagObs),
                    leafReads: 2000,
                  },
                }
              : entry,
          ),
      },
    ],
  })
})
