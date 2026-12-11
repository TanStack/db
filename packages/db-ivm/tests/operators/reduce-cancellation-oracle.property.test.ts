import { describe } from 'vitest'
import { fc } from '@fast-check/vitest'
import { D2 } from '../../src/d2.js'
import { MultiSet } from '../../src/multiset.js'
import { reduce } from '../../src/operators/reduce.js'
import { count, groupBy, min } from '../../src/operators/groupBy.js'
import { output } from '../../src/operators/output.js'
import {
  differs,
  oracleProperty,
  pass,
} from '../../../db/tests/oracle-property.js'
import type { Observation, Verdict } from '../../../db/tests/oracle-property.js'

/**
 * This oracle owns exact net-zero batch delta cancellation and structural
 * single-output diff suppression in `reduce` and `groupBy`, observed on
 * reducer invocation counts and emitted MultiSet entries after each graph run.
 * It owns `src/operators/reduce.ts#reduce` and `src/operators/groupBy.ts#groupBy`.
 *
 * ```ts
 * reduce(f) // → skips f and emits nothing when a key's batch entries cancel to net zero under exact equality
 * reduce(f, { prefixIdentity: true }) // → still runs f when two entries share a prefix but differ in value, -0/0, prototype, or own symbols
 * reduce(f, { structuralOutput: true }) // → suppresses -1/+1 when a fresh single output is exact-equal to the prior output
 * reduce(f) // → emits -1/+1 for distinct object references with identical content when structuralOutput is omitted
 * groupBy(keyExtractor, aggregates) // → emits nothing when an input batch leaves a group's key and aggregate outputs exact-equal
 * ```
 *
 * Why a prefix match or hash equality alone is wrong: `groupBy` passes
 * `{ prefixIdentity: true }` with a structural identity string that merges `-0`
 * with `0`, ignores object prototypes, and ignores non-enumerable symbols. If
 * batch cancellation folded entries by prefix alone, or if structural output
 * comparison used `equalHashValues`, updating `{ tag: new TagA(1) }` to
 * `{ tag: new TagB(1) }`, flipping `0` to `-0`, or mutating a non-enumerable
 * symbol would silently drop the update.
 *
 * Exact value identity (`Object.is` for primitives including `-0` vs `0`,
 * prototype identity at every reachable object, structural equality via
 * `compareHashValues(..., true)`, and recursive own-symbol equality including
 * non-enumerable symbols) governs both cancellation before index mutation and
 * single-output diff suppression when `structuralOutput` is enabled.
 *
 * For every sequence of signed batches (single or multi-message per run), a key
 * whose entries cancel to net zero under exact value identity skips `f` and
 * emits no delta; any surviving entry invokes `f` once and emits the exact
 * differential output. Under `{ structuralOutput: true }` (and in `groupBy`),
 * a fresh single output exact-equal to the prior single output suppresses the
 * `-1`/`+1` pair while keeping multiplicity deltas exact.
 *
 * The pure model tracks each key's exact multiset of canonical value specs and
 * previous output spec without calling production. Histories cover plain
 * scalars, `-0`/`0`, `NaN`, nested objects and arrays, custom prototypes,
 * top-level and nested non-enumerable symbols, cyclic objects, multi-message
 * batches, and `groupBy` aggregates (`sum`, `count`, `min`, `max`, `avg`).
 *
 * Limits: single-output suppression applies to keys with at most one output
 * before and after; multi-output keys keep the Map-based reference diff.
 * Non-enumerable string properties and accessor getters are outside the exact
 * value domain.
 */

// ---------------------------------------------------------------------------
// Shared value domain: specs realize into fresh JS values whose exact identity
// (including -0 vs 0, prototype, non-enumerable symbols, and cycles) is a pure
// function of the spec.

const SYM_A = Symbol(`hidden_a`)
const SYM_B = Symbol(`hidden_b`)

class TagA {
  v: number
  constructor(v: number) {
    this.v = v
  }
}

class TagB {
  v: number
  constructor(v: number) {
    this.v = v
  }
}

type ScalarTag =
  `pos0` | `neg0` | `one` | `two` | `nan` | `str` | `null` | `date`
type ProtoTag = `plain` | `tagA` | `tagB`
type SymKind =
  | `none`
  | `a-pos0`
  | `a-neg0`
  | `a-1`
  | `a-2`
  | `b-1`
  | `a-nested-pos0`
  | `a-nested-neg0`
  | `a-nested-tagA`
  | `a-nested-tagB`
  | `a-nested-sym1`
  | `a-nested-sym2`
  | `a-enum-1`
type ShapeKind =
  `scalar` | `obj` | `arr` | `cyclic` | `prefixed` | `dag-shared` | `dag-split`
type PrefixKind = `str` | `num` | `bigint` | `none`

type ValueSpec = {
  shape: ShapeKind
  prefixKind: PrefixKind
  prefixId: number
  scalar: ScalarTag
  proto: ProtoTag
  nestedProto: ProtoTag
  sym: SymKind
  nestedSym: SymKind
  extraField: number
}

function realizeScalar(tag: ScalarTag): unknown {
  switch (tag) {
    case `pos0`:
      return 0
    case `neg0`:
      return -0
    case `one`:
      return 1
    case `two`:
      return 2
    case `nan`:
      return Number.NaN
    case `str`:
      return `s`
    case `null`:
      return null
    case `date`:
      return new Date(5)
  }
}

function attachSymbol(target: object, kind: SymKind): void {
  const def = (sym: symbol, value: unknown, enumerable = false) => {
    Object.defineProperty(target, sym, {
      value,
      enumerable,
      configurable: true,
      writable: true,
    })
  }
  switch (kind) {
    case `none`:
      return
    case `a-pos0`:
      def(SYM_A, 0)
      return
    case `a-neg0`:
      def(SYM_A, -0)
      return
    case `a-1`:
      def(SYM_A, 1)
      return
    case `a-2`:
      def(SYM_A, 2)
      return
    case `b-1`:
      def(SYM_B, 1)
      return
    case `a-nested-pos0`:
      def(SYM_A, { v: 0 })
      return
    case `a-nested-neg0`:
      def(SYM_A, { v: -0 })
      return
    case `a-nested-tagA`:
      def(SYM_A, new TagA(1))
      return
    case `a-nested-tagB`:
      def(SYM_A, new TagB(1))
      return
    case `a-nested-sym1`: {
      const inner = { v: 1 }
      Object.defineProperty(inner, SYM_B, { value: 1, enumerable: false })
      def(SYM_A, inner)
      return
    }
    case `a-nested-sym2`: {
      const inner = { v: 1 }
      Object.defineProperty(inner, SYM_B, { value: 2, enumerable: false })
      def(SYM_A, inner)
      return
    }
    case `a-enum-1`:
      def(SYM_A, 1, true)
      return
  }
}

function makeTaggedObject(proto: ProtoTag, v: number): Record<string, unknown> {
  if (proto === `tagA`) return new TagA(v) as unknown as Record<string, unknown>
  if (proto === `tagB`) return new TagB(v) as unknown as Record<string, unknown>
  return { v }
}

function realizePrefix(
  kind: PrefixKind,
  id: number,
): string | number | bigint | null {
  switch (kind) {
    case `str`:
      return `p${id}`
    case `num`:
      return id
    case `bigint`:
      return BigInt(id)
    case `none`:
      return null
  }
}

/** Realize a fresh JS value for a spec so repeated realizations have distinct references. */
function realizeValue(spec: ValueSpec): unknown {
  if (spec.shape === `scalar`) return realizeScalar(spec.scalar)

  const nested = makeTaggedObject(spec.nestedProto, spec.extraField)
  attachSymbol(nested, spec.nestedSym)

  if (spec.shape === `dag-shared`) {
    // Same child object referenced twice so visited.get(left) tracks two right peers.
    const shared = { v: spec.extraField }
    return [shared, shared]
  }

  if (spec.shape === `dag-split`) {
    return [{ v: spec.extraField }, { v: spec.extraField }]
  }

  if (spec.shape === `arr`) {
    const arr: Array<unknown> = [realizeScalar(spec.scalar), nested]
    attachSymbol(arr, spec.sym)
    return arr
  }

  if (spec.shape === `cyclic`) {
    // Isolate cycles under a dedicated prefix bucket of at most two distinct
    // shapes so Index's two-entry linear bucket never promotes to structural
    // hashing (which rejects cycles).
    const cyclicProto: ProtoTag = spec.proto === `tagA` ? `tagA` : `plain`
    const node: Record<string, unknown> = makeTaggedObject(cyclicProto, 1)
    node.self = node
    return [`__cyc__`, node]
  }

  const obj = makeTaggedObject(spec.proto, spec.extraField)
  obj.leaf = realizeScalar(spec.scalar)
  obj.child = nested
  attachSymbol(obj, spec.sym)

  if (spec.shape === `prefixed`) {
    const tuple: [unknown, unknown] = [
      realizePrefix(spec.prefixKind, spec.prefixId),
      obj,
    ]
    return tuple
  }

  return obj
}

/** Canonical exact identity of a ValueSpec, independent of production. */
function canonicalSpecKey(spec: ValueSpec): string {
  const scalarKey = spec.scalar
  if (spec.shape === `scalar`) return `scalar:${scalarKey}`
  if (spec.shape === `dag-shared` || spec.shape === `dag-split`) {
    return `dag:${spec.extraField}`
  }
  if (spec.shape === `arr`) {
    return `arr:${scalarKey}|${spec.nestedProto}|${spec.extraField}|${spec.nestedSym}|${spec.sym}`
  }
  if (spec.shape === `cyclic`) {
    return `cyclic:${spec.proto === `tagA` ? `tagA` : `plain`}`
  }
  const base = `obj:${spec.proto}|${scalarKey}|${spec.nestedProto}|${spec.extraField}|${spec.nestedSym}|${spec.sym}`
  if (spec.shape === `prefixed`) {
    return `prefixed:${spec.prefixKind}:${spec.prefixId}|${base}`
  }
  return base
}

/** Describe a realized JS value in pure observation data (no symbols/class instances). */
function describeObservedValue(value: unknown): string {
  if (Object.is(value, -0)) return `-0`
  if (Number.isNaN(value)) return `NaN`
  if (value === null || typeof value !== `object`)
    return `${typeof value}:${String(value)}`
  const seen = new Map<object, number>()
  const encode = (v: unknown): string => {
    if (Object.is(v, -0)) return `-0`
    if (Number.isNaN(v)) return `NaN`
    if (v === null || typeof v !== `object`) return `${typeof v}:${String(v)}`
    const existing = seen.get(v)
    if (existing !== undefined) return `@${existing}`
    const id = seen.size
    seen.set(v, id)
    const proto =
      v instanceof Date
        ? `Date(${v.getTime()})`
        : Object.getPrototypeOf(v) === TagA.prototype
          ? `TagA`
          : Object.getPrototypeOf(v) === TagB.prototype
            ? `TagB`
            : Array.isArray(v)
              ? `Array`
              : `Object`
    const syms = Object.getOwnPropertySymbols(v)
      .map((s) => {
        const label = s === SYM_A ? `SYM_A` : s === SYM_B ? `SYM_B` : String(s)
        const en = Object.prototype.propertyIsEnumerable.call(v, s) ? `e` : `n`
        return `${label}(${en})=${encode((v as Record<symbol, unknown>)[s])}`
      })
      .sort()
    const entries = Array.isArray(v)
      ? v.map((item, i) => `${i}=${encode(item)}`)
      : Object.keys(v)
          .sort()
          .map((k) => `${k}=${encode((v as Record<string, unknown>)[k])}`)
    return `${proto}{#${id};${entries.join(`,`)};[${syms.join(`,`)}]}`
  }
  return encode(value)
}

const valueSpecArb: fc.Arbitrary<ValueSpec> = fc.record({
  shape: fc.constantFrom<ShapeKind>(
    `scalar`,
    `obj`,
    `arr`,
    `cyclic`,
    `prefixed`,
    `dag-shared`,
    `dag-split`,
  ),
  prefixKind: fc.constantFrom<PrefixKind>(`str`, `num`, `bigint`, `none`),
  prefixId: fc.integer({ min: 0, max: 2 }),
  scalar: fc.constantFrom<ScalarTag>(
    `pos0`,
    `neg0`,
    `one`,
    `two`,
    `nan`,
    `str`,
    `null`,
    `date`,
  ),
  proto: fc.constantFrom<ProtoTag>(`plain`, `tagA`, `tagB`),
  nestedProto: fc.constantFrom<ProtoTag>(`plain`, `tagA`, `tagB`),
  sym: fc.constantFrom<SymKind>(
    `none`,
    `a-pos0`,
    `a-neg0`,
    `a-1`,
    `a-2`,
    `b-1`,
    `a-nested-pos0`,
    `a-nested-neg0`,
    `a-nested-tagA`,
    `a-nested-tagB`,
    `a-nested-sym1`,
    `a-nested-sym2`,
    `a-enum-1`,
  ),
  nestedSym: fc.constantFrom<SymKind>(
    `none`,
    `a-1`,
    `a-2`,
    `a-pos0`,
    `a-neg0`,
    `b-1`,
  ),
  extraField: fc.integer({ min: 0, max: 2 }),
})

// ---------------------------------------------------------------------------
// Property 1: Exact net-zero batch delta cancellation in ReduceOperator.

type CancelEntry = {
  key: `k1` | `k2`
  spec: ValueSpec
  multiplicity: number
}

type CancelHistory = {
  prefixIdentity: boolean
  // Each run contains 1..2 messages (so multi-message cancellation is covered).
  runs: Array<Array<Array<CancelEntry>>>
}

const cancelEntryArb: fc.Arbitrary<CancelEntry> = fc.record({
  key: fc.constantFrom<`k1` | `k2`>(`k1`, `k2`),
  spec: valueSpecArb,
  multiplicity: fc.constantFrom(-2, -1, 0, 1, 2),
})

const cancelHistoryArb: fc.Arbitrary<CancelHistory> = fc.record({
  prefixIdentity: fc.boolean(),
  runs: fc.array(
    fc.array(fc.array(cancelEntryArb, { minLength: 0, maxLength: 4 }), {
      minLength: 1,
      maxLength: 2,
    }),
    { minLength: 1, maxLength: 4 },
  ),
})

/** Pure model for cancellation: computes which keys survive exact cancellation and run f. */
function predictCancelRuns(history: CancelHistory): {
  completion: string
  runCalls: Array<Array<string>>
} {
  const runCalls: Array<Array<string>> = []
  let freshDateSeq = 0
  for (const messages of history.runs) {
    const byKey = new Map<string, Array<{ id: string; mult: number }>>()
    for (const msg of messages) {
      for (const entry of msg) {
        let list = byKey.get(entry.key)
        if (!list) {
          list = []
          byKey.set(entry.key, list)
        }
        // Distinct Date instances never cancel each other.
        const id =
          entry.spec.scalar === `date` &&
          entry.spec.shape !== `cyclic` &&
          entry.spec.shape !== `dag-shared` &&
          entry.spec.shape !== `dag-split`
            ? `${canonicalSpecKey(entry.spec)}#${++freshDateSeq}`
            : canonicalSpecKey(entry.spec)
        list.push({ id, mult: entry.multiplicity })
      }
    }
    const activeKeys: Array<string> = []
    for (const [key, list] of byKey) {
      const hasPos = list.some((e) => e.mult > 0)
      const hasNeg = list.some((e) => e.mult < 0)
      if (!hasPos || !hasNeg) {
        // Without mixed signs on this run, every touched key runs f.
        if (list.length > 0) activeKeys.push(key)
        continue
      }
      // Collapse matching ids sequentially just like exact cancellation.
      const net = new Map<string, number>()
      let hasSurvivingZero = false
      for (const { id, mult } of list) {
        const prev = net.get(id)
        if (prev === undefined) {
          if (mult === 0) hasSurvivingZero = true
          else net.set(id, mult)
        } else {
          const next = prev + mult
          if (next === 0) net.delete(id)
          else net.set(id, next)
        }
      }
      if (net.size > 0 || hasSurvivingZero) activeKeys.push(key)
    }
    runCalls.push(activeKeys.sort())
  }
  return { completion: `ok`, runCalls }
}

const BASE_SPEC: ValueSpec = {
  shape: `obj`,
  prefixKind: `str`,
  prefixId: 0,
  scalar: `pos0`,
  proto: `plain`,
  nestedProto: `plain`,
  sym: `none`,
  nestedSym: `none`,
  extraField: 1,
}

function classifyCancelReach(history: CancelHistory): Array<string> {
  const reached: Array<string> = []
  for (const messages of history.runs) {
    const byKey = new Map<string, Array<CancelEntry>>()
    for (const msg of messages) {
      for (const entry of msg) {
        let list = byKey.get(entry.key)
        if (!list) {
          list = []
          byKey.set(entry.key, list)
        }
        list.push(entry)
      }
    }
    for (const entries of byKey.values()) {
      const hasPos = entries.some((e) => e.multiplicity > 0)
      const hasNeg = entries.some((e) => e.multiplicity < 0)
      if (!hasPos || !hasNeg) continue

      const net = new Map<string, number>()
      let freshDateSeq = 0
      for (const e of entries) {
        const id =
          e.spec.scalar === `date` && e.spec.shape !== `cyclic`
            ? `${canonicalSpecKey(e.spec)}#${++freshDateSeq}`
            : canonicalSpecKey(e.spec)
        const next = (net.get(id) ?? 0) + e.multiplicity
        if (next === 0) net.delete(id)
        else net.set(id, next)
      }
      if (net.size === 0) {
        reached.push(`exact-net-zero-skip`)
        if (entries.some((e) => e.spec.shape === `cyclic`)) {
          reached.push(`cyclic-exact-net-zero`)
        }
        if (entries.length >= 3) {
          reached.push(`multi-write-net-zero`)
        }
      } else {
        if (entries.length >= 3) {
          reached.push(`multi-write-nonzero`)
        }
        for (let i = 0; i < entries.length; i++) {
          for (let j = i + 1; j < entries.length; j++) {
            const a = entries[i]!.spec
            const b = entries[j]!.spec
            if (a.shape !== b.shape) continue
            if (
              (a.scalar === `pos0` && b.scalar === `neg0`) ||
              (a.scalar === `neg0` && b.scalar === `pos0`)
            ) {
              reached.push(`signed-zero-no-skip`)
            }
            if (a.proto !== b.proto || a.nestedProto !== b.nestedProto) {
              reached.push(`prototype-change-no-skip`)
            }
            if (a.sym !== b.sym || a.nestedSym !== b.nestedSym) {
              reached.push(`symbol-change-no-skip`)
            }
            if (
              history.prefixIdentity &&
              a.shape === `prefixed` &&
              a.prefixKind === b.prefixKind &&
              a.prefixId === b.prefixId &&
              canonicalSpecKey(a) !== canonicalSpecKey(b)
            ) {
              reached.push(`prefix-payload-change-no-skip`)
            }
          }
        }
      }
    }
  }
  return [...new Set(reached)]
}

function driveCancelHistory(
  history: CancelHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const runCalls: Array<Array<string>> = []
  try {
    const graph = new D2()
    const input = graph.newInput<[string, unknown]>()
    // Track which keys ran the reducer by tagging each key's value or counting
    // per-key via separate reduce inputs: use one reducer per key so we observe
    // exact per-key reducer invocations without inspecting private state.
    const calledInRun = new Set<string>()
    const inputs = new Map<
      `k1` | `k2`,
      ReturnType<typeof graph.newInput<[string, unknown]>>
    >()
    for (const key of [`k1`, `k2`] as const) {
      const keyInput = graph.newInput<[string, unknown]>()
      inputs.set(key, keyInput)
      keyInput.pipe(
        reduce(
          (vals) => {
            calledInRun.add(key)
            let total = 0
            for (const [, m] of vals) total += m
            return total === 0 ? [] : [[total, 1]]
          },
          { prefixIdentity: history.prefixIdentity },
        ),
        output(() => {}),
      )
    }
    // Unused root input kept finalized cleanly.
    input.pipe(output(() => {}))
    graph.finalize()

    for (const messages of history.runs) {
      calledInRun.clear()
      for (const msg of messages) {
        const k1Rows: Array<[[string, unknown], number]> = []
        const k2Rows: Array<[[string, unknown], number]> = []
        for (const entry of msg) {
          const row: [[string, unknown], number] = [
            [entry.key, realizeValue(entry.spec)],
            entry.multiplicity,
          ]
          if (entry.key === `k1`) k1Rows.push(row)
          else k2Rows.push(row)
        }
        if (k1Rows.length > 0) inputs.get(`k1`)!.sendData(new MultiSet(k1Rows))
        if (k2Rows.length > 0) inputs.get(`k2`)!.sendData(new MultiSet(k2Rows))
      }
      graph.run()
      runCalls.push([...calledInRun].sort())
    }
    observe(`completion`, `ok`)
    observe(`runCalls`, runCalls)
  } catch (error) {
    observe(
      `completion`,
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error),
    )
    observe(`runCalls`, runCalls)
  }
}

// ---------------------------------------------------------------------------
// Property 2: Structural single-output diff suppression in ReduceOperator.

type StructuralStep = {
  valueSpec: ValueSpec
  outMult: number
}

type StructuralHistory = {
  structuralOutput: boolean
  steps: Array<StructuralStep>
}

const structuralHistoryArb: fc.Arbitrary<StructuralHistory> = fc.record({
  structuralOutput: fc.boolean(),
  steps: fc.array(
    fc.record({
      valueSpec: valueSpecArb,
      outMult: fc.constantFrom(0, 1, 2),
    }),
    { minLength: 2, maxLength: 5 },
  ),
})

function predictStructuralRuns(history: StructuralHistory): {
  completion: string
  emissions: Array<Array<string>>
} {
  const emissions: Array<Array<string>> = []
  let prevKey: string | undefined
  let prevDesc: string | undefined
  let prevMult = 0

  for (const step of history.steps) {
    const out: Array<string> = []
    const isPrimitive =
      step.valueSpec.shape === `scalar` && step.valueSpec.scalar !== `date`
    const hasFreshDate =
      step.valueSpec.scalar === `date` && step.valueSpec.shape !== `cyclic`
    // Single-output reduce normalizes top-level -0 to 0 (Map key semantics).
    const nextKey =
      isPrimitive && step.valueSpec.scalar === `neg0`
        ? `scalar:pos0`
        : canonicalSpecKey(step.valueSpec)
    const nextDesc =
      isPrimitive && step.valueSpec.scalar === `neg0`
        ? describeObservedValue(0)
        : describeObservedValue(realizeValue(step.valueSpec))

    // Each step constructs a fresh object reference for non-primitives, so
    // non-structural mode treats two non-primitives as distinct references,
    // and distinct Date instances never suppress even in structural mode.
    const sameAsPrev =
      prevKey !== undefined &&
      !hasFreshDate &&
      (isPrimitive
        ? prevKey === nextKey
        : history.structuralOutput && prevKey === nextKey)

    if (sameAsPrev) {
      const delta = step.outMult - prevMult
      if (delta !== 0) {
        out.push(`k:${prevDesc}:${delta}`)
      }
      prevMult = step.outMult
      if (prevMult === 0) {
        prevKey = undefined
        prevDesc = undefined
      }
    } else {
      if (prevKey !== undefined) {
        out.push(`k:${prevDesc}:${-prevMult}`)
      }
      if (step.outMult !== 0) {
        out.push(`k:${nextDesc}:${step.outMult}`)
        prevKey = nextKey
        prevDesc = nextDesc
        prevMult = step.outMult
      } else {
        prevKey = undefined
        prevDesc = undefined
        prevMult = 0
      }
    }
    emissions.push(out.sort())
  }

  return { completion: `ok`, emissions }
}

function classifyStructuralReach(history: StructuralHistory): Array<string> {
  const reached: Array<string> = []
  for (let i = 1; i < history.steps.length; i++) {
    const prev = history.steps[i - 1]!
    const curr = history.steps[i]!
    if (
      (prev.valueSpec.shape === `scalar` && prev.valueSpec.scalar !== `date`) ||
      (curr.valueSpec.shape === `scalar` && curr.valueSpec.scalar !== `date`)
    )
      continue
    if (prev.outMult === 0 || curr.outMult === 0) continue
    const hasFreshDate =
      (prev.valueSpec.scalar === `date` && prev.valueSpec.shape !== `cyclic`) ||
      (curr.valueSpec.scalar === `date` && curr.valueSpec.shape !== `cyclic`)
    const sameExact =
      !hasFreshDate &&
      canonicalSpecKey(prev.valueSpec) === canonicalSpecKey(curr.valueSpec)
    if (history.structuralOutput) {
      if (sameExact && prev.outMult === curr.outMult) {
        reached.push(`structural-suppress`)
      } else if (sameExact && prev.outMult !== curr.outMult) {
        reached.push(`structural-mult-delta`)
      } else if (!sameExact) {
        reached.push(`structural-distinct-exact`)
        if (
          prev.valueSpec.scalar === `date` &&
          curr.valueSpec.scalar === `date` &&
          prev.valueSpec.shape !== `cyclic` &&
          curr.valueSpec.shape !== `cyclic`
        ) {
          reached.push(`structural-date-instance-distinct`)
        }
      }
    } else if (sameExact) {
      reached.push(`reference-default-emit`)
    }
  }
  return [...new Set(reached)]
}

function driveStructuralHistory(
  history: StructuralHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const emissions: Array<Array<string>> = []
  try {
    const graph = new D2()
    const input = graph.newInput<[string, number]>()
    let stepIndex = 0
    let current: Array<string> = []
    input.pipe(
      reduce(
        () => {
          const step = history.steps[stepIndex]!
          return [[realizeValue(step.valueSpec), step.outMult]]
        },
        history.structuralOutput ? { structuralOutput: true } : undefined,
      ),
      output((message) => {
        for (const [[key, value], mult] of message.getInner()) {
          current.push(`${key}:${describeObservedValue(value)}:${mult}`)
        }
      }),
    )
    graph.finalize()

    for (let i = 0; i < history.steps.length; i++) {
      stepIndex = i
      current = []
      // Always feed a fresh distinct input so reduce invokes f on every step.
      input.sendData(new MultiSet([[[`k`, i], 1]]))
      graph.run()
      emissions.push(current.sort())
    }
    observe(`completion`, `ok`)
    observe(`emissions`, emissions)
  } catch (error) {
    observe(
      `completion`,
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error),
    )
    observe(`emissions`, emissions)
  }
}

// ---------------------------------------------------------------------------
// Property 3: groupBy skips unchanged outputs and preserves exact distinctions.

type GroupRowSpec = {
  groupTag: ProtoTag
  groupId: number
  val: number
  negZeroVal: boolean
  volatile: number
}

type GroupOp = {
  id: number
  kind: `upsert` | `delete`
  row: GroupRowSpec
}

type GroupHistory = {
  batches: Array<Array<GroupOp>>
}

const groupRowArb: fc.Arbitrary<GroupRowSpec> = fc.record({
  groupTag: fc.constantFrom<ProtoTag>(`plain`, `tagA`, `tagB`),
  groupId: fc.integer({ min: 1, max: 2 }),
  val: fc.constantFrom(0, 10, 20),
  negZeroVal: fc.boolean(),
  volatile: fc.integer({ min: 0, max: 3 }),
})

const groupHistoryArb: fc.Arbitrary<GroupHistory> = fc.record({
  batches: fc.array(
    fc.array(
      fc.record({
        id: fc.integer({ min: 1, max: 3 }),
        kind: fc.constantFrom<`upsert` | `delete`>(`upsert`, `delete`),
        row: groupRowArb,
      }),
      { minLength: 1, maxLength: 4 },
    ),
    { minLength: 1, maxLength: 5 },
  ),
})

function rowNumericVal(row: GroupRowSpec): number {
  return row.val === 0 && row.negZeroVal ? -0 : row.val
}

function realizeGroupRow(
  id: number,
  row: GroupRowSpec,
): {
  id: number
  tag: Record<string, unknown>
  val: number
  volatile: number
} {
  return {
    id,
    tag: makeTaggedObject(row.groupTag, row.groupId),
    val: rowNumericVal(row),
    volatile: row.volatile,
  }
}

/**
 * Resolve row operations into legal signed MultiSet deltas and exact post-batch
 * row states. When multiple rows share a groupId, keep the group's prototype
 * uniform (the active group's tag, or the new row's tag when the batch empties
 * and replaces the group) so groupBy's representative key is uniquely defined.
 */
function resolveGroupBatches(history: GroupHistory): Array<{
  deltas: Array<{ id: number; row: GroupRowSpec; multiplicity: -1 | 1 }>
  state: Map<number, GroupRowSpec>
}> {
  const active = new Map<number, GroupRowSpec>()
  const resolved: Array<{
    deltas: Array<{ id: number; row: GroupRowSpec; multiplicity: -1 | 1 }>
    state: Map<number, GroupRowSpec>
  }> = []

  for (const batch of history.batches) {
    const deltas: Array<{
      id: number
      row: GroupRowSpec
      multiplicity: -1 | 1
    }> = []
    for (const op of batch) {
      const prev = active.get(op.id)
      if (op.kind === `delete`) {
        if (prev) {
          deltas.push({ id: op.id, row: prev, multiplicity: -1 })
          active.delete(op.id)
        }
        continue
      }
      if (prev) {
        deltas.push({ id: op.id, row: prev, multiplicity: -1 })
        active.delete(op.id)
      }
      // If another row already occupies this groupId, inherit its groupTag and
      // zero sign so the group's representative stays unambiguous across rows
      // (groupBy merges equal-hash inputs under prefixIdentity).
      let effectiveTag = op.row.groupTag
      let effectiveNegZero = op.row.negZeroVal
      for (const existing of active.values()) {
        if (existing.groupId === op.row.groupId) {
          effectiveTag = existing.groupTag
          if (op.row.val === 0 && existing.val === 0) {
            effectiveNegZero = existing.negZeroVal
          }
        }
      }
      const nextRow: GroupRowSpec = {
        ...op.row,
        groupTag: effectiveTag,
        negZeroVal: effectiveNegZero,
      }
      deltas.push({ id: op.id, row: nextRow, multiplicity: 1 })
      active.set(op.id, nextRow)
    }
    resolved.push({ deltas, state: new Map(active) })
  }
  return resolved
}

/** Pure model of groupBy output deltas with exact structural suppression. */
function predictGroupBy(history: GroupHistory): {
  completion: string
  emissions: Array<Array<string>>
} {
  const prevOut = new Map<number, string>()
  const emissions: Array<Array<string>> = []
  const resolved = resolveGroupBatches(history)

  for (const { state } of resolved) {
    const byGroup = new Map<number, Array<GroupRowSpec>>()
    for (const row of state.values()) {
      let list = byGroup.get(row.groupId)
      if (!list) {
        list = []
        byGroup.set(row.groupId, list)
      }
      list.push(row)
    }

    const batchOut: Array<string> = []
    const allGids = new Set<number>([...prevOut.keys(), ...byGroup.keys()])
    for (const gid of allGids) {
      const rows = byGroup.get(gid) ?? []
      const oldDesc = prevOut.get(gid)
      if (rows.length === 0) {
        if (oldDesc !== undefined) {
          batchOut.push(`${gid}:${oldDesc}:-1`)
          prevOut.delete(gid)
        }
        continue
      }
      let totalMult = 0
      let minVal: number | undefined
      for (const r of rows) {
        const v = rowNumericVal(r)
        totalMult += 1
        if (minVal === undefined || v < minVal) minVal = v
      }
      const repTag = rows[0]!.groupTag
      const fmtNum = (n: number | undefined) =>
        n === undefined ? `u` : Object.is(n, -0) ? `-0` : String(n)
      const nextDesc = `tag=${repTag}(${gid}),cnt=${totalMult},min=${fmtNum(minVal)}`
      if (oldDesc !== nextDesc) {
        if (oldDesc !== undefined) batchOut.push(`${gid}:${oldDesc}:-1`)
        batchOut.push(`${gid}:${nextDesc}:1`)
        prevOut.set(gid, nextDesc)
      }
    }
    emissions.push(batchOut.sort())
  }
  return { completion: `ok`, emissions }
}

function classifyGroupReach(history: GroupHistory): Array<string> {
  const reached: Array<string> = []
  const resolved = resolveGroupBatches(history)
  const expected = predictGroupBy(history).emissions
  for (let i = 0; i < resolved.length; i++) {
    const { deltas } = resolved[i]!
    const em = expected[i]!
    if (deltas.length > 0 && em.length === 0) {
      const hasDistinctVals = deltas.some((a) =>
        deltas.some(
          (b) =>
            a.row.groupId === b.row.groupId &&
            !Object.is(rowNumericVal(a.row), rowNumericVal(b.row)),
        ),
      )
      if (hasDistinctVals) reached.push(`groupBy-invariant-aggregate-update`)
      else reached.push(`groupBy-net-zero-row-update`)
    }
    if (
      em.some((e) => e.includes(`min=-0`)) &&
      i > 0 &&
      expected.slice(0, i).some((prev) => prev.some((e) => e.includes(`min=0`)))
    ) {
      reached.push(`groupBy-signed-zero-aggregate`)
    }
    if (
      em.some((e) => e.includes(`tag=tagB`) && e.endsWith(`:1`)) &&
      em.some((e) => e.includes(`tag=tagA`) && e.endsWith(`:-1`))
    ) {
      reached.push(`groupBy-key-prototype-change`)
    }
    if (
      em.some((e) => e.endsWith(`:-1`)) &&
      !em.some((e) => e.endsWith(`:1`))
    ) {
      reached.push(`groupBy-empty-retract`)
    }
  }
  return [...new Set(reached)]
}

function driveGroupBy(
  history: GroupHistory,
  observe: (checkpoint: string, value: unknown) => void,
): void {
  const emissions: Array<Array<string>> = []
  try {
    const graph = new D2()
    const input = graph.newInput<{
      id: number
      tag: Record<string, unknown>
      val: number
      volatile: number
    }>()
    let current: Array<string> = []
    input.pipe(
      groupBy((row) => ({ tag: row.tag }), {
        cnt: count((r) => r.id),
        minVal: min((r) => r.val),
      }),
      output((message) => {
        for (const [[, value], mult] of message.getInner()) {
          const tagObj = value.tag as { v: number }
          const tagName =
            Object.getPrototypeOf(tagObj) === TagA.prototype
              ? `tagA`
              : Object.getPrototypeOf(tagObj) === TagB.prototype
                ? `tagB`
                : `plain`
          const fmtNum = (n: number | undefined) =>
            n === undefined ? `u` : Object.is(n, -0) ? `-0` : String(n)
          const desc = `tag=${tagName}(${tagObj.v}),cnt=${value.cnt},min=${fmtNum(value.minVal)}`
          current.push(`${tagObj.v}:${desc}:${mult}`)
        }
      }),
    )
    graph.finalize()

    for (const { deltas } of resolveGroupBatches(history)) {
      current = []
      if (deltas.length > 0) {
        input.sendData(
          new MultiSet(
            deltas.map((d) => [realizeGroupRow(d.id, d.row), d.multiplicity]),
          ),
        )
        graph.run()
      }
      emissions.push(current.sort())
    }
    observe(`completion`, `ok`)
    observe(`emissions`, emissions)
  } catch (error) {
    observe(
      `completion`,
      error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error),
    )
    observe(`emissions`, emissions)
  }
}

// ---------------------------------------------------------------------------
// Registered oracle properties.

describe(`Reduce cancellation and structural output oracles`, () => {
  oracleProperty({
    id: `ivm.reduce-net-zero-cancellation`,
    law: {
      statement: `A key whose batch entries cancel to net zero under exact value identity skips the reducer function and emits no delta; any surviving entry invokes the reducer once.`,
      authority: `Exact Z-set cancellation contract for ReduceOperator.`,
      limits: `Two keys, up to four runs of one to two messages, finite value domain covering scalars, signed zero, prototypes, non-enumerable symbols, prefixes, and cycles.`,
    },
    owns: [`src/operators/reduce.ts#reduce`],
    histories: {
      arbitrary: cancelHistoryArb,
      runs: 100,
      fixedSeeds: [42],
      states: [
        `exact-net-zero-skip`,
        `signed-zero-no-skip`,
        `prototype-change-no-skip`,
        `symbol-change-no-skip`,
        `prefix-payload-change-no-skip`,
        `multi-write-net-zero`,
        `multi-write-nonzero`,
        `cyclic-exact-net-zero`,
      ],
      constructed: [
        {
          name: `exact-net-zero-skip`,
          enters: [`exact-net-zero-skip`],
          build: (base): CancelHistory => ({
            prefixIdentity: base.prefixIdentity,
            runs: [
              [[{ key: `k1`, spec: BASE_SPEC, multiplicity: 1 }]],
              [
                [
                  { key: `k1`, spec: BASE_SPEC, multiplicity: -1 },
                  { key: `k1`, spec: BASE_SPEC, multiplicity: 1 },
                ],
              ],
            ],
          }),
        },
        {
          name: `dag-shared-peers-skip`,
          enters: [`exact-net-zero-skip`],
          build: (base): CancelHistory => ({
            prefixIdentity: base.prefixIdentity,
            runs: [
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, shape: `dag-shared` },
                    multiplicity: -1,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, shape: `dag-split` },
                    multiplicity: 1,
                  },
                ],
              ],
            ],
          }),
        },
        {
          name: `signed-zero-no-skip`,
          enters: [`signed-zero-no-skip`],
          build: (base): CancelHistory => ({
            prefixIdentity: base.prefixIdentity,
            runs: [
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, scalar: `pos0` },
                    multiplicity: 1,
                  },
                ],
              ],
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, scalar: `pos0` },
                    multiplicity: -1,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, scalar: `neg0` },
                    multiplicity: 1,
                  },
                ],
              ],
            ],
          }),
        },
        {
          name: `prototype-change-no-skip`,
          enters: [`prototype-change-no-skip`],
          build: (base): CancelHistory => ({
            prefixIdentity: base.prefixIdentity,
            runs: [
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, proto: `tagA`, nestedProto: `tagA` },
                    multiplicity: 1,
                  },
                ],
              ],
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, proto: `tagA`, nestedProto: `tagA` },
                    multiplicity: -1,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, proto: `tagA`, nestedProto: `tagB` },
                    multiplicity: 1,
                  },
                ],
              ],
            ],
          }),
        },
        {
          name: `symbol-change-no-skip`,
          enters: [`symbol-change-no-skip`],
          build: (base): CancelHistory => ({
            prefixIdentity: base.prefixIdentity,
            runs: [
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, sym: `none` },
                    multiplicity: -1,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, sym: `a-1` },
                    multiplicity: 1,
                  },
                ],
              ],
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, sym: `a-1` },
                    multiplicity: -1,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, sym: `b-1` },
                    multiplicity: 1,
                  },
                ],
              ],
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, sym: `a-nested-pos0` },
                    multiplicity: -1,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, sym: `a-nested-neg0` },
                    multiplicity: 1,
                  },
                ],
              ],
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, sym: `a-nested-sym1` },
                    multiplicity: -1,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, sym: `a-nested-sym2` },
                    multiplicity: 1,
                  },
                ],
              ],
            ],
          }),
        },
        {
          name: `prefix-payload-change-no-skip`,
          enters: [`prefix-payload-change-no-skip`],
          build: (): CancelHistory => ({
            prefixIdentity: true,
            runs: [
              [
                [
                  {
                    key: `k1`,
                    spec: {
                      ...BASE_SPEC,
                      shape: `prefixed`,
                      prefixKind: `str`,
                      prefixId: 1,
                      scalar: `pos0`,
                    },
                    multiplicity: 1,
                  },
                ],
              ],
              [
                [
                  {
                    key: `k1`,
                    spec: {
                      ...BASE_SPEC,
                      shape: `prefixed`,
                      prefixKind: `str`,
                      prefixId: 1,
                      scalar: `pos0`,
                    },
                    multiplicity: -1,
                  },
                  {
                    key: `k1`,
                    spec: {
                      ...BASE_SPEC,
                      shape: `prefixed`,
                      prefixKind: `str`,
                      prefixId: 1,
                      scalar: `neg0`,
                    },
                    multiplicity: 1,
                  },
                ],
              ],
            ],
          }),
        },
        {
          name: `multi-write-net-zero`,
          enters: [`multi-write-net-zero`, `exact-net-zero-skip`],
          build: (base): CancelHistory => ({
            prefixIdentity: base.prefixIdentity,
            runs: [
              [
                [
                  {
                    key: `k1`,
                    spec: {
                      ...BASE_SPEC,
                      shape: `prefixed`,
                      prefixKind: `bigint`,
                      prefixId: 1,
                    },
                    multiplicity: 1,
                  },
                  {
                    key: `k1`,
                    spec: {
                      ...BASE_SPEC,
                      shape: `prefixed`,
                      prefixKind: `bigint`,
                      prefixId: 1,
                    },
                    multiplicity: 1,
                  },
                ],
                [
                  {
                    key: `k1`,
                    spec: {
                      ...BASE_SPEC,
                      shape: `prefixed`,
                      prefixKind: `bigint`,
                      prefixId: 1,
                    },
                    multiplicity: -2,
                  },
                ],
              ],
            ],
          }),
        },
        {
          name: `multi-write-nonzero`,
          enters: [`multi-write-nonzero`],
          build: (base): CancelHistory => ({
            prefixIdentity: base.prefixIdentity,
            runs: [
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, shape: `arr` },
                    multiplicity: 2,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, shape: `arr` },
                    multiplicity: -1,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, shape: `arr`, extraField: 2 },
                    multiplicity: 1,
                  },
                ],
              ],
            ],
          }),
        },
        {
          name: `cyclic-exact-net-zero`,
          enters: [`cyclic-exact-net-zero`, `exact-net-zero-skip`],
          build: (base): CancelHistory => ({
            prefixIdentity: base.prefixIdentity,
            runs: [
              [
                [
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, shape: `cyclic`, proto: `tagA` },
                    multiplicity: 1,
                  },
                  {
                    key: `k1`,
                    spec: { ...BASE_SPEC, shape: `cyclic`, proto: `tagA` },
                    multiplicity: -1,
                  },
                ],
              ],
            ],
          }),
        },
      ],
    },
    model: (history) => predictCancelRuns(history),
    reached: (history) => classifyCancelReach(history),
    driver: driveCancelHistory,
    check: (_history, trace, expected): Verdict => {
      const completion = trace.find((e) => e.checkpoint === `completion`)
      if (completion) {
        const mismatch = differs(
          `completion`,
          `no crash`,
          completion.value,
          expected.completion,
        )
        if (mismatch) return mismatch
      }
      const calls = trace.find((e) => e.checkpoint === `runCalls`)
      if (!calls) return pass
      return (
        differs(
          `runCalls`,
          `net-zero cancellation`,
          calls.value,
          expected.runCalls,
        ) ?? pass
      )
    },
    calibrations: [
      {
        name: `spurious reducer invocation on net-zero batch`,
        history: { constructed: `exact-net-zero-skip` },
        law: `net-zero cancellation`,
        corrupt: (trace: ReadonlyArray<Observation>): Array<Observation> =>
          trace.map((entry) =>
            entry.checkpoint === `runCalls`
              ? { ...entry, value: [[`k1`], [`k1`]] }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.reduce-structural-output`,
    law: {
      statement: `With structuralOutput enabled, a fresh single output exact-equal to the prior output suppresses -1/+1 emission while preserving multiplicity deltas and exact distinctions; without it, fresh object references still emit -1/+1.`,
      authority: `Structural single-output diff contract for ReduceOperator.`,
      limits: `One key, single-output reducer, finite value domain over two to five steps.`,
    },
    owns: [`src/operators/reduce.ts#reduce`],
    histories: {
      arbitrary: structuralHistoryArb,
      runs: 100,
      fixedSeeds: [42],
      states: [
        `structural-suppress`,
        `structural-mult-delta`,
        `structural-distinct-exact`,
        `structural-date-instance-distinct`,
        `reference-default-emit`,
      ],
      constructed: [
        {
          name: `structural-suppress`,
          enters: [`structural-suppress`],
          build: (): StructuralHistory => ({
            structuralOutput: true,
            steps: [
              { valueSpec: { ...BASE_SPEC, sym: `a-1` }, outMult: 1 },
              { valueSpec: { ...BASE_SPEC, sym: `a-1` }, outMult: 1 },
            ],
          }),
        },
        {
          name: `structural-mult-delta`,
          enters: [`structural-mult-delta`],
          build: (): StructuralHistory => ({
            structuralOutput: true,
            steps: [
              { valueSpec: BASE_SPEC, outMult: 1 },
              { valueSpec: BASE_SPEC, outMult: 2 },
            ],
          }),
        },
        {
          name: `structural-distinct-exact`,
          enters: [`structural-distinct-exact`],
          build: (): StructuralHistory => ({
            structuralOutput: true,
            steps: [
              {
                valueSpec: { ...BASE_SPEC, scalar: `pos0`, proto: `tagA` },
                outMult: 1,
              },
              {
                valueSpec: { ...BASE_SPEC, scalar: `neg0`, proto: `tagA` },
                outMult: 1,
              },
              {
                valueSpec: { ...BASE_SPEC, scalar: `neg0`, proto: `tagB` },
                outMult: 1,
              },
            ],
          }),
        },
        {
          name: `structural-date-instance-distinct`,
          enters: [
            `structural-date-instance-distinct`,
            `structural-distinct-exact`,
          ],
          build: (): StructuralHistory => ({
            structuralOutput: true,
            steps: [
              { valueSpec: { ...BASE_SPEC, scalar: `date` }, outMult: 1 },
              { valueSpec: { ...BASE_SPEC, scalar: `date` }, outMult: 1 },
            ],
          }),
        },
        {
          name: `reference-default-emit`,
          enters: [`reference-default-emit`],
          build: (): StructuralHistory => ({
            structuralOutput: false,
            steps: [
              { valueSpec: BASE_SPEC, outMult: 1 },
              { valueSpec: BASE_SPEC, outMult: 1 },
            ],
          }),
        },
      ],
    },
    model: (history) => predictStructuralRuns(history),
    reached: (history) => classifyStructuralReach(history),
    driver: driveStructuralHistory,
    check: (_history, trace, expected): Verdict => {
      const completion = trace.find((e) => e.checkpoint === `completion`)
      if (completion) {
        const mismatch = differs(
          `completion`,
          `no crash`,
          completion.value,
          expected.completion,
        )
        if (mismatch) return mismatch
      }
      const emissions = trace.find((e) => e.checkpoint === `emissions`)
      if (!emissions) return pass
      return (
        differs(
          `emissions`,
          `structural output diff`,
          emissions.value,
          expected.emissions,
        ) ?? pass
      )
    },
    calibrations: [
      {
        name: `spurious -1/+1 emission on structurally equal output`,
        history: { constructed: `structural-suppress` },
        law: `structural output diff`,
        corrupt: (trace: ReadonlyArray<Observation>): Array<Observation> =>
          trace.map((entry) =>
            entry.checkpoint === `emissions`
              ? { ...entry, value: [[`first`], [`spurious:-1`, `spurious:1`]] }
              : entry,
          ),
      },
    ],
  })

  oracleProperty({
    id: `ivm.groupBy-structural-skip`,
    law: {
      statement: `groupBy emits nothing when a batch leaves a group's key and aggregate outputs exact-equal, and emits exact -1/+1 deltas when any aggregate, signed zero, or key prototype changes.`,
      authority: `Structural output suppression contract for groupBy.`,
      limits: `Single-key-prototype groups per groupId across sum, count, min, max, and avg aggregates.`,
    },
    owns: [`src/operators/groupBy.ts#groupBy`],
    histories: {
      arbitrary: groupHistoryArb,
      runs: 100,
      fixedSeeds: [42],
      states: [
        `groupBy-net-zero-row-update`,
        `groupBy-invariant-aggregate-update`,
        `groupBy-signed-zero-aggregate`,
        `groupBy-key-prototype-change`,
        `groupBy-empty-retract`,
      ],
      constructed: [
        {
          name: `groupBy-net-zero-row-update`,
          enters: [`groupBy-net-zero-row-update`],
          build: (): GroupHistory => ({
            batches: [
              [
                {
                  id: 1,
                  kind: `upsert`,
                  row: {
                    groupTag: `plain`,
                    groupId: 1,
                    val: 10,
                    negZeroVal: false,
                    volatile: 0,
                  },
                },
              ],
              [
                {
                  id: 1,
                  kind: `upsert`,
                  row: {
                    groupTag: `plain`,
                    groupId: 1,
                    val: 10,
                    negZeroVal: false,
                    volatile: 1,
                  },
                },
              ],
            ],
          }),
        },
        {
          name: `groupBy-invariant-aggregate-update`,
          enters: [`groupBy-invariant-aggregate-update`],
          build: (): GroupHistory => ({
            batches: [
              [
                {
                  id: 1,
                  kind: `upsert`,
                  row: {
                    groupTag: `plain`,
                    groupId: 1,
                    val: 0,
                    negZeroVal: false,
                    volatile: 0,
                  },
                },
                {
                  id: 2,
                  kind: `upsert`,
                  row: {
                    groupTag: `plain`,
                    groupId: 1,
                    val: 10,
                    negZeroVal: false,
                    volatile: 0,
                  },
                },
              ],
              [
                // Row 2 changes 10 -> 20: contribution changes (cannot cancel),
                // reducer runs, min stays 0 so structuralOutput suppresses -1/+1.
                {
                  id: 2,
                  kind: `upsert`,
                  row: {
                    groupTag: `plain`,
                    groupId: 1,
                    val: 20,
                    negZeroVal: false,
                    volatile: 0,
                  },
                },
              ],
            ],
          }),
        },
        {
          name: `groupBy-signed-zero-aggregate`,
          enters: [`groupBy-signed-zero-aggregate`],
          build: (): GroupHistory => ({
            batches: [
              [
                {
                  id: 1,
                  kind: `upsert`,
                  row: {
                    groupTag: `plain`,
                    groupId: 1,
                    val: 0,
                    negZeroVal: false,
                    volatile: 0,
                  },
                },
              ],
              [
                {
                  id: 1,
                  kind: `upsert`,
                  row: {
                    groupTag: `plain`,
                    groupId: 1,
                    val: 0,
                    negZeroVal: true,
                    volatile: 0,
                  },
                },
              ],
            ],
          }),
        },
        {
          name: `groupBy-key-prototype-change`,
          enters: [`groupBy-key-prototype-change`],
          build: (): GroupHistory => ({
            batches: [
              [
                {
                  id: 1,
                  kind: `upsert`,
                  row: {
                    groupTag: `tagA`,
                    groupId: 1,
                    val: 10,
                    negZeroVal: false,
                    volatile: 0,
                  },
                },
              ],
              [
                {
                  id: 1,
                  kind: `upsert`,
                  row: {
                    groupTag: `tagB`,
                    groupId: 1,
                    val: 10,
                    negZeroVal: false,
                    volatile: 0,
                  },
                },
              ],
            ],
          }),
        },
        {
          name: `groupBy-empty-retract`,
          enters: [`groupBy-empty-retract`],
          build: (): GroupHistory => ({
            batches: [
              [
                {
                  id: 1,
                  kind: `upsert`,
                  row: {
                    groupTag: `plain`,
                    groupId: 1,
                    val: 10,
                    negZeroVal: false,
                    volatile: 0,
                  },
                },
              ],
              [
                {
                  id: 1,
                  kind: `delete`,
                  row: {
                    groupTag: `plain`,
                    groupId: 1,
                    val: 10,
                    negZeroVal: false,
                    volatile: 0,
                  },
                },
              ],
            ],
          }),
        },
      ],
    },
    model: (history) => predictGroupBy(history),
    reached: (history) => classifyGroupReach(history),
    driver: driveGroupBy,
    check: (_history, trace, expected): Verdict => {
      const completion = trace.find((e) => e.checkpoint === `completion`)
      if (completion) {
        const mismatch = differs(
          `completion`,
          `no crash`,
          completion.value,
          expected.completion,
        )
        if (mismatch) return mismatch
      }
      const emissions = trace.find((e) => e.checkpoint === `emissions`)
      if (!emissions) return pass
      return (
        differs(
          `emissions`,
          `groupBy structural skip`,
          emissions.value,
          expected.emissions,
        ) ?? pass
      )
    },
    calibrations: [
      {
        name: `spurious groupBy emission on invariant aggregate update`,
        history: { constructed: `groupBy-invariant-aggregate-update` },
        law: `groupBy structural skip`,
        corrupt: (trace: ReadonlyArray<Observation>): Array<Observation> =>
          trace.map((entry) =>
            entry.checkpoint === `emissions`
              ? { ...entry, value: [[`init`], [`spurious:-1`, `spurious:1`]] }
              : entry,
          ),
      },
    ],
  })
})
