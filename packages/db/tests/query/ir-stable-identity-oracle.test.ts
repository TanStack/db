/**
 * This oracle owns stable query identity: when two query IRs, expression
 * values, or demand keys share an identity, checked on the identities that
 * `getQueryIdentity`, `getLoadSubsetDemandKey` and
 * `getPreparedLiveQueryIdentity` return and on what `compileExpression`
 * evaluates. It owns those functions, `createLiveQueryCollection`, the
 * Collection, the includes runtime, and pooled live queries.
 *
 * ```ts
 * compileExpression(lt(18, age))(row)                        // → the result of gt(age, 18), with the same projected identity
 * getLoadSubsetDemandKey({ where: inArray(age, [2, 1, 2]) }) // → the key of inArray(age, [1, 2]): candidates are a set
 * getLoadSubsetDemandKey({})                                 // → undefined: only the unconstrained demand has no key
 * getLoadSubsetDemandKey({ ...request, cursor })             // → equal to another request's key exactly when both ask for the same data, the cursor boundary included, for boundaries of one kind
 * getQueryIdentity(join(u, p))                               // → unchanged when the source aliases are renamed
 * getQueryIdentity(eq(profile, capture))                     // → distinct from a separately allocated equal capture
 * getQueryIdentity(q1) === getQueryIdentity(q2)              // → only when their projected results are Object.is-equal
 * ```
 *
 * Stable query identity law: two query IRs, expression values, or demand keys
 * share an identity only when they are equivalent under the relation that the
 * checks below state. The output model, interpretOutputProgram, is a direct
 * denotation of a finite literal and wrapper grammar. The generated checker
 * and retained fixed/calibration judgments compare compiled outputs and their
 * projected identities with that same denotation.
 * The generated properties check canonical boolean forms, IN candidates as a
 * set, alias renaming, and reference-valued captures against inputs they read.
 * The demand properties keep two loadSubset demands apart exactly when they
 * ask for different data, a cursor boundary included by the sorting law's
 * ties, and give the unconstrained demand no key.
 * The production driver compiles through the public entry point, including
 * cold IR that no builder registered. Fixed scenarios and literal identities
 * live in ir-stable-identity.test.ts.
 */
import { describe, expect } from 'vitest'
import fc from 'fast-check'
import { Temporal } from 'temporal-polyfill'
import {
  BaseQueryBuilder,
  compileExpression,
  createLiveQueryCollection,
  groupKeys,
  include,
  pooledLiveQueries,
} from '../../src/query/index.js'
import {
  GroupingOperatorRequiredError,
  IncludeOperatorRequiredError,
  UnhashableQueryIRError,
} from '../../src/errors.js'
import { getPreparedLiveQueryIdentity } from '../../src/live-query-options.js'
import { Query, getQueryIR } from '../../src/query/builder/index.js'
import { caseWhen, count, eq } from '../../src/query/builder/functions.js'
import {
  getLoadSubsetDemandKey,
  getQueryIdentity,
} from '../../src/query/ir-stable-identity.js'
import { Func, IncludesSubquery, PropRef, Value } from '../../src/query/ir.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter.js'
import {
  createAlphaRenamedIncludesQuery,
  createAlphaRenamedJoinQuery,
  createAlphaRenamedNestedQuery,
  createCorrelatedUnionIncludesQuery,
  createProfileValueQuery,
  createProjectedExpressionQuery,
  createUnionDerivedIncludesQuery,
  createUnionDerivedNestedOutputQuery,
  createUnionDerivedNestedQuery,
  getProjectedExpressionIdentity,
  postsCollection,
  usersCollection,
} from './ir-stable-identity-support.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { BasicExpression, QueryIR } from '../../src/query/ir.js'
import type { CursorExpressions, LoadSubsetOptions } from '../../src/types.js'

// These metamorphic laws specify relations, rather than one literal identity.
// Production identity strings can contain process-local reference handles, so
// the production driver records equality of those strings. The reference
// states which relations each authored transformation promises; the checker
// consumes every relation at its original key-construction/evaluation cut.
function checkIdentityRelations<TPlan>(
  _plan: TPlan,
  trace: ReadonlyArray<Observation>,
  expected: Readonly<Record<string, boolean | string | null>>,
): Verdict {
  for (const [checkpoint, relation] of Object.entries(expected)) {
    const observation = trace.find((entry) => entry.checkpoint === checkpoint)
    if (observation === undefined)
      return violation(
        `relations`,
        `the ${checkpoint} comparison is missing`,
        `identity relations`,
      )
    try {
      expect(observation.value, checkpoint).toBe(relation)
    } catch (error) {
      return {
        kind: `violation`,
        checkpoint,
        law: `identity relations`,
        difference: String(error),
        cause: error,
      }
    }
  }
  return pass
}

const referenceSemanticPairArbitrary = fc.oneof(
  fc
    .array(fc.integer())
    .map((values): [unknown, unknown] => [[...values], [...values]]),
  fc
    .dictionary(fc.string(), fc.integer())
    .map((value): [unknown, unknown] => [{ ...value }, { ...value }]),
  fc
    .array(fc.tuple(fc.string(), fc.integer()))
    .map((entries): [unknown, unknown] => [new Map(entries), new Map(entries)]),
  fc
    .array(fc.integer())
    .map((values): [unknown, unknown] => [new Set(values), new Set(values)]),
  fc
    .int16Array()
    .map((value): [unknown, unknown] => [
      new Int16Array(value),
      new Int16Array(value),
    ]),
)

const outputExpressionPairArbitrary: fc.Arbitrary<{
  first: BasicExpression
  second: BasicExpression
}> = fc.oneof(
  fc.integer().map((value) => ({
    first: new Value(value),
    second: new Value(value),
  })),
  fc.string().map((value) => ({
    first: new Func(`concat`, [new Value(value)]),
    second: new Func(`concat`, [new Value(value)]),
  })),
  fc.uint8Array({ minLength: 1, maxLength: 8 }).map((value) => ({
    first: new Func(`concat`, [new Value(Buffer.from(value))]),
    second: new Func(`concat`, [new Value(new Uint8Array(value))]),
  })),
  fc.constant({
    first: new Value(-0),
    second: new Value(0),
  }),
)

type OutputLiteralPair =
  | { kind: `integer`; value: number; same: boolean }
  | { kind: `string`; value: string; same: boolean }
  | { kind: `signed-zero` }
  | { kind: `binary`; bytes: Array<number>; same: boolean }
type OutputWrapper =
  | { kind: `concat`; suffix: string }
  | { kind: `coalesce` }
  | { kind: `caseWhen`; condition: boolean }
type OutputProgram = {
  literals: OutputLiteralPair
  wrappers: Array<OutputWrapper>
}

function outputLiterals(pair: OutputLiteralPair): [unknown, unknown] {
  switch (pair.kind) {
    case `integer`:
      return [pair.value, pair.value + (pair.same ? 0 : 1)]
    case `string`:
      return [pair.value, pair.same ? pair.value : `${pair.value}!`]
    case `signed-zero`:
      return [-0, 0]
    case `binary`: {
      const value = Buffer.from(pair.bytes)
      // Shared reference is intentional: literal projection preserves it.
      return [value, pair.same ? value : new Uint8Array(pair.bytes)]
    }
  }
}

function buildOutputProgram(
  value: unknown,
  wrappers: Array<OutputWrapper>,
): BasicExpression {
  let expression: BasicExpression = new Value(value)
  for (const wrapper of wrappers) {
    if (wrapper.kind === `concat`)
      expression = new Func(`concat`, [expression, new Value(wrapper.suffix)])
    else if (wrapper.kind === `coalesce`)
      expression = new Func(`coalesce`, [
        new Value(null),
        expression,
        new Value(`fallback`),
      ])
    else
      expression = new Func(`caseWhen`, [
        new Value(wrapper.condition),
        expression,
        new Value(`fallback`),
      ])
  }
  return expression
}

// Direct denotation of this finite grammar, independent of IR/evaluator/hash
// code. These literals never need concat's exceptional-object fallback.
function interpretOutputProgram(
  value: unknown,
  wrappers: Array<OutputWrapper>,
): unknown {
  return wrappers.reduce((current, wrapper) => {
    switch (wrapper.kind) {
      case `concat`:
        return String(current ?? ``) + wrapper.suffix
      case `coalesce`:
        return current ?? `fallback`
      case `caseWhen`:
        return wrapper.condition ? current : `fallback`
    }
  }, value)
}

function observeOutputProgram(program: OutputProgram) {
  return outputLiterals(program.literals).map((literal) => {
    const expression = buildOutputProgram(literal, program.wrappers)
    return {
      expected: interpretOutputProgram(literal, program.wrappers),
      actual: compileExpression(expression)({}),
      identity: getProjectedExpressionIdentity(expression),
    }
  })
}

function assertOutputProgram(
  observations: ReturnType<typeof observeOutputProgram>,
) {
  for (const { actual, expected } of observations) {
    expect(
      Object.is(actual, expected),
      `compiled output must match its own denotation`,
    ).toBe(true)
  }
  const [first, second] = observations
  expect(observations).toHaveLength(2)
  if (first!.identity === second!.identity) {
    expect(
      Object.is(first!.expected, second!.expected),
      `equal identities must preserve output`,
    ).toBe(true)
  }
  if (!Object.is(first!.expected, second!.expected)) {
    expect(first!.identity).not.toBe(second!.identity)
  }
}

type OutputPlan = { program: OutputProgram; literals: [unknown, unknown] }
// Object.is determines the literal reference slot. This grammar can return
// only a retained literal or a primitive; an unknown reference must mismatch.
// Encoding those relations keeps exact Buffer identity and signed zero visible
// without publishing opaque values as framework observation data.
function encodeOutputValue(value: unknown, literals: [unknown, unknown]) {
  const reference = literals.findIndex((literal) => Object.is(literal, value))
  if (reference >= 0) return { kind: `literal`, reference }
  if (
    value !== null &&
    (typeof value === `object` ||
      typeof value === `function` ||
      typeof value === `symbol`)
  )
    return { kind: `other reference` }
  return { kind: `value`, value }
}
function modelOutputProgram(plan: OutputPlan) {
  const values = plan.literals.map((literal) =>
    interpretOutputProgram(literal, plan.program.wrappers),
  )
  return {
    values: values.map((value) => encodeOutputValue(value, plan.literals)),
    sameOutput: Object.is(values[0], values[1]),
  }
}
function checkOutputProgram(
  _plan: OutputPlan,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelOutputProgram>,
): Verdict {
  const observation = trace.find(
    ({ checkpoint }) => checkpoint === `output denotation`,
  )
  if (observation === undefined)
    return violation(
      `output denotation`,
      `the composed-output comparison is missing`,
      `output denotation`,
    )
  const actual = observation.value as {
    values: Array<unknown>
    sameIdentity: boolean
  }
  try {
    expect(actual.values).toHaveLength(2)
    for (const [index, value] of actual.values.entries())
      expect(value, `compiled output must match its own denotation`).toEqual(
        expected.values[index],
      )
    if (actual.sameIdentity)
      expect(expected.sameOutput, `equal identities must preserve output`).toBe(
        true,
      )
    if (!expected.sameOutput) expect(actual.sameIdentity).toBe(false)
  } catch (error) {
    return {
      kind: `violation`,
      checkpoint: `output denotation`,
      law: `output denotation`,
      difference: String(error),
      cause: error,
    }
  }
  return pass
}

const outputProgramArbitrary: fc.Arbitrary<OutputProgram> = fc.record({
  literals: fc.oneof(
    fc.record({
      kind: fc.constant(`integer` as const),
      value: fc.integer({ min: -100, max: 100 }),
      same: fc.boolean(),
    }),
    fc.record({
      kind: fc.constant(`string` as const),
      value: fc.string({ maxLength: 8 }),
      same: fc.boolean(),
    }),
    fc.constant({ kind: `signed-zero` as const }),
    fc.record({
      kind: fc.constant(`binary` as const),
      bytes: fc.array(fc.integer({ min: 0, max: 255 }), {
        minLength: 1,
        maxLength: 6,
      }),
      same: fc.boolean(),
    }),
  ),
  wrappers: fc.array(
    fc.oneof(
      fc.record({
        kind: fc.constant(`concat` as const),
        suffix: fc.string({ maxLength: 4 }),
      }),
      fc.constant({ kind: `coalesce` as const }),
      fc.record({
        kind: fc.constant(`caseWhen` as const),
        condition: fc.boolean(),
      }),
    ),
    { minLength: 1, maxLength: 3 },
  ),
})

describe(`semantic expression identity`, () => {
  const age = new PropRef<number>([`user`, `age`])
  const active = new PropRef<boolean>([`user`, `active`])
  type EquivalentExpressionPair = {
    original: BasicExpression<boolean>
    equivalent: BasicExpression<boolean>
  }

  const comparisonPairArbitrary: fc.Arbitrary<EquivalentExpressionPair> = fc
    .record({
      operator: fc.constantFrom<`gt` | `gte` | `lt` | `lte`>(
        `gt`,
        `gte`,
        `lt`,
        `lte`,
      ),
      threshold: fc.integer(),
    })
    .map(({ operator, threshold }) => {
      const inverse: Record<`gt` | `gte` | `lt` | `lte`, string> = {
        gt: `lt`,
        gte: `lte`,
        lt: `gt`,
        lte: `gte`,
      }
      return {
        original: new Func<boolean>(operator, [age, new Value(threshold)]),
        equivalent: new Func<boolean>(inverse[operator], [
          new Value(threshold),
          age,
        ]),
      }
    })
  const equalityPairArbitrary: fc.Arbitrary<EquivalentExpressionPair> = fc
    .boolean()
    .map((value) => ({
      original: new Func<boolean>(`eq`, [active, new Value(value)]),
      equivalent: new Func<boolean>(`eq`, [new Value(value), active]),
    }))
  const membershipPairArbitrary: fc.Arbitrary<EquivalentExpressionPair> = fc
    .uniqueArray(fc.integer(), { minLength: 1, maxLength: 8 })
    .map((values) => ({
      original: new Func<boolean>(`in`, [age, new Value(values)]),
      equivalent: new Func<boolean>(`in`, [
        age,
        new Value([...values].reverse().concat(values[0]!)),
      ]),
    }))
  const atomicExpressionPairArbitrary = fc.oneof(
    comparisonPairArbitrary,
    equalityPairArbitrary,
    membershipPairArbitrary,
  )
  const equivalentExpressionPairArbitrary = fc.oneof(
    { weight: 3, arbitrary: atomicExpressionPairArbitrary },
    {
      weight: 2,
      arbitrary: fc
        .tuple(
          fc.constantFrom(`and`, `or`),
          atomicExpressionPairArbitrary,
          atomicExpressionPairArbitrary,
        )
        .map(([operator, left, right]) => ({
          original: new Func<boolean>(operator, [
            left.original,
            new Func<boolean>(operator, [right.original, left.original]),
          ]),
          equivalent: new Func<boolean>(operator, [
            right.equivalent,
            left.equivalent,
          ]),
        })),
    },
  )

  oracleProperty({
    id: `ir-identity.canonical-expressions`,
    law: {
      statement: `The canonical expression transformations preserve both evaluation and projected identity.`,
      authority: `The semantic expression identity law stated at the start of this owner: inverse comparisons, commutative equality/membership and associative/idempotent boolean forms.`,
      limits: `The unchanged finite expression constructors and integer/boolean sample rows; no arbitrary expression language or SQL-null grammar.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: fc.tuple(
        equivalentExpressionPairArbitrary,
        fc.record({ age: fc.integer(), active: fc.boolean() }),
      ),
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({ semantics: true, identity: true }),
    driver: ([pair, sample], observe) => {
      const row = { user: sample }
      observe(
        `semantics`,
        Object.is(
          compileExpression(pair.original)(row),
          compileExpression(pair.equivalent)(row),
        ),
      )
      observe(
        `identity`,
        getProjectedExpressionIdentity(pair.original) ===
          getProjectedExpressionIdentity(pair.equivalent),
      )
    },
    check: checkIdentityRelations,
  })

  oracleProperty({
    id: `ir-identity.reference-expressions`,
    law: {
      statement: `Distinct reference-semantic captures stay distinct in expression evaluation, projected identity and demand identity.`,
      authority: `The reference-value identity contract stated above; separately allocated arrays, records, Maps, Sets and binary values are distinct captures.`,
      limits: `The unchanged five reference-pair constructors; no arbitrary object graph or cross-runtime identity claim.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: referenceSemanticPairArbitrary,
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({
      firstMatches: true,
      secondMatches: false,
      sameExpressionIdentity: false,
      sameDemandIdentity: false,
    }),
    driver: ([first, second], observe) => {
      const value = new PropRef<unknown>([`row`, `value`])
      const firstPredicate = new Func<boolean>(`eq`, [value, new Value(first)])
      const secondPredicate = new Func<boolean>(`eq`, [
        value,
        new Value(second),
      ])
      const row = { row: { value: first } }
      observe(`firstMatches`, compileExpression(firstPredicate)(row))
      observe(`secondMatches`, compileExpression(secondPredicate)(row))
      observe(
        `sameExpressionIdentity`,
        getProjectedExpressionIdentity(firstPredicate) ===
          getProjectedExpressionIdentity(secondPredicate),
      )
      observe(
        `sameDemandIdentity`,
        getLoadSubsetDemandKey({ where: firstPredicate, limit: 1 }) ===
          getLoadSubsetDemandKey({ where: secondPredicate, limit: 1 }),
      )
    },
    check: checkIdentityRelations,
  })

  const membershipHistories = fc.uniqueArray(
    fc.oneof(fc.integer(), fc.string(), fc.boolean()),
    { minLength: 1, maxLength: 8 },
  )
  oracleProperty({
    id: `ir-identity.membership-set`,
    law: {
      statement: `Reversing and repeating IN candidates preserves membership results, projected identity and demand identity.`,
      authority: `The existing IN-set identity law; each candidate matches, an independently fresh string does not, and nullish operands stay UNKNOWN.`,
      limits: `The unchanged one-to-eight unique finite primitive candidate grammar; no object or non-array membership claim.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: membershipHistories,
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    resolve: (candidates) => {
      let nonmember = `not a candidate`
      while (candidates.includes(nonmember)) nonmember += `!`
      return {
        candidates,
        operands: [...candidates, nonmember, null, undefined],
      }
    },
    model: ({ candidates }) => {
      const expected: Record<string, boolean | null> = {}
      for (let index = 0; index < candidates.length + 3; index++) {
        const result =
          index < candidates.length
            ? true
            : index === candidates.length
              ? false
              : null
        expected[`ordered ${index}`] = result
        expected[`reordered ${index}`] = result
      }
      expected.sameExpressionIdentity = true
      expected.sameDemandIdentity = true
      return expected
    },
    driver: ({ candidates, operands }, observe) => {
      const value = new PropRef<unknown>([`row`, `value`])
      const ordered = new Func<boolean>(`in`, [value, new Value(candidates)])
      const reordered = new Func<boolean>(`in`, [
        value,
        new Value([...candidates].reverse().concat(candidates[0]!)),
      ])
      for (const [index, candidate] of operands.entries()) {
        const row = { row: { value: candidate } }
        observe(`ordered ${index}`, compileExpression(ordered)(row))
        observe(`reordered ${index}`, compileExpression(reordered)(row))
      }
      observe(
        `sameExpressionIdentity`,
        getProjectedExpressionIdentity(ordered) ===
          getProjectedExpressionIdentity(reordered),
      )
      observe(
        `sameDemandIdentity`,
        getLoadSubsetDemandKey({ where: ordered }) ===
          getLoadSubsetDemandKey({ where: reordered }),
      )
    },
    check: checkIdentityRelations,
  })
})

// A loadSubset demand key is the exact identity of the data that a request
// asks for. The query-collection guide promises that filters, ordering,
// limits, offsets and cursor hints distinguish cache entries when they change
// the requested data, `limit: 0` included, and that the unconstrained demand
// has no key (`getLoadSubsetDemandKey({})` is `undefined`, so a custom query
// key falls back to its base). Equivalent demands share one key, so an offset
// of 0 is the same demand as no offset.
//
// A cursor boundary is request data too. With `CursorExpressions.boundary`, an
// adapter that orders with core's comparator selects the boundary's tie group
// and the rows after it from the boundary alone, so two cursors that carry the
// same `whereFrom` and `whereCurrent` can still ask for different rows: a
// SQLite cursor with boundary `2` returns a `2n` tie that the same predicates
// without a boundary miss. A key that ignored the boundary would let a settled
// boundary-less request answer the boundary request from its hydrated rows.
//
// The model reads the sorting law, not the key encoder. Numbers, bigints,
// booleans (0 and 1) and Dates (their timestamp) compare by numeric value,
// invalid Dates tie NaN at the end of that class, null and undefined tie, and
// lexical strings compare by code units. Symbols follow every other kind and
// order by their runtime identity, so a symbol ties only itself: a live query
// ordered by a symbol column sends its last row's symbol as the boundary, and
// a local symbol and a registered one (`Symbol.for`) with one description
// are two boundaries. Core sends a function boundary as well, for which it
// builds an equality predicate; two functions of different source text do not
// tie. Arrays compare element by element. Temporal values compare by their
// position, and an instance of a class with `toJSON()` by its serialized
// value. A plain object has no content order, and a scan orders a binary
// value by reference too (an index orders bytes; the boundary follows the
// scan): core's comparator orders each by its runtime identity, so a plain
// object or a Uint8Array ties only itself, and two
// requests that each build `{ rank: 1 }` ask for different pages. A direct
// caller can send a boundary that core never sends, such as a plain object or
// an array, and an element read can throw (a getter). The key reads what the
// comparator reads: it throws an array element's error, the same error
// object, so a request that no key can name fails at once. It never reads a
// plain-object boundary's fields, so a plain object whose getter throws still
// has a key. A caller that builds `whereFrom` from that object, as
// CursorExpressions asks, hands the key a comparison operand that it does
// read, and that read throws the same error. Two boundaries that do not tie order some row differently, so their
// keys must differ; a cursor without a boundary differs from every cursor
// with one, an undefined boundary included. Two boundaries of one kind that
// tie ask for the same rows and must share a key. That holds when each
// request allocates its own Date, Temporal date, value class or array, and for `-0` beside
// `0`, and for an array with a hole beside `[undefined]`: the comparator
// reads the hole as `undefined`. It reads an array by its indexes, so an
// array whose own iterator yields other values ties the array its indexes
// hold. An array that holds itself has no order, so
// the key refuses it with UnhashableQueryIRError instead of recursing
// without end. Boundaries of two kinds that tie may share a key or not: the
// model leaves that relation out.
//
// The grammar builds each request afresh from small integers: a WHERE on
// `group`, an order on `rank`, a limit, an offset, and a cursor of two
// predicates, a last key and a boundary. A pair changes one field of the
// first request, or copies it, so a key that drops one field is seen. A
// symbol, a function and a shared plain object are made once per slot value,
// so both requests name one reference; an array of one element, a plain
// object, a Date, a Temporal date and a value class are built for each request.
type BoundaryKind =
  | `none`
  | `undefined`
  | `null`
  | `number`
  | `bigint`
  | `boolean`
  | `Date`
  | `invalid Date`
  | `string`
  | `local symbol`
  | `registered symbol`
  | `function`
  | `negative zero`
  | `object`
  | `shared object`
  | `binary`
  | `shared binary`
  | `Temporal date`
  | `value class`
  | `array`
  | `cyclic array`
  | `throwing read`
  | `hole`
  | `lying iterator`
// An `array` slot holds one element of kind `element` (a number when unset)
// and the slot's value.
type BoundarySlot = {
  kind: BoundaryKind
  value: number
  element?: BoundaryKind
}
type CursorPlan = {
  from: number
  current: number
  lastKey: number | null
  boundary: BoundarySlot
  // A caller that builds `whereFrom` and `whereCurrent` from the boundary, as
  // CursorExpressions asks, puts that one value in all three places.
  fromBoundary?: boolean
}
type DemandPlan = {
  where: number | null
  order: `none` | `asc` | `desc`
  limit: number | null
  offset: number | null
  cursor: CursorPlan | null
}
type DemandField =
  | `where`
  | `order`
  | `limit`
  | `offset`
  | `cursor`
  | `from`
  | `current`
  | `lastKey`
  | `boundary`
type DemandPairHistory = {
  first: DemandPlan
  // `copy` repeats the first request; a field takes that field from `other`.
  change: DemandField | `copy`
  other: DemandPlan
}
type DemandPair = { first: DemandPlan; second: DemandPlan }

const boundaryKinds: ReadonlyArray<BoundaryKind> = [
  `none`,
  `undefined`,
  `null`,
  `number`,
  `bigint`,
  `boolean`,
  `Date`,
  `invalid Date`,
  `string`,
  `local symbol`,
  `registered symbol`,
  `function`,
  `negative zero`,
  `object`,
  `shared object`,
  `binary`,
  `shared binary`,
  `Temporal date`,
  `value class`,
  `array`,
  `cyclic array`,
  `throwing read`,
]
// The kinds an array's one element takes. A `hole` is an empty slot,
// `Array(1)`, which the comparator reads as `undefined`. A `lying iterator`
// is the number at index 0 of an array whose own `Symbol.iterator` yields
// the next number: the comparator reads indexes, not the iterator.
const elementKinds: ReadonlyArray<BoundaryKind> = [
  ...boundaryKinds.filter(
    (kind) =>
      kind !== `none` &&
      kind !== `array` &&
      kind !== `cyclic array` &&
      kind !== `throwing read`,
  ),
  `hole`,
  `lying iterator`,
]
// A `throwing read` boundary has a getter that throws this one error object:
// a plain object for an even slot value, whose field the key never reads,
// and an array for an odd one, whose element the key reads.
const boundaryReadError = new Error(`boundary read failed`)
const throwingRead = (value: number): unknown => {
  const target: object = value % 2 === 0 ? {} : []
  return Object.defineProperty(target, value % 2 === 0 ? `at` : `0`, {
    enumerable: true,
    get() {
      throw boundaryReadError
    },
  })
}
const readsThrowingElement = ({ kind, value }: BoundarySlot) =>
  kind === `throwing read` && value % 2 !== 0
const hasUnreadThrowingField = ({ kind, value }: BoundarySlot) =>
  kind === `throwing read` && value % 2 === 0
// A request owes the read's error when the key reads a throwing value: an
// array boundary's element, or a predicate operand built from a throwing
// boundary. It owes the key's refusal for a cyclic array, which the
// comparator cannot order. The driver keys the first request, then the
// second, so the first request's error is the pair's.
const keyError = ({ cursor }: DemandPlan): string | null =>
  cursor === null
    ? null
    : readsThrowingElement(cursor.boundary) || cursor.fromBoundary === true
      ? readFailure.error
      : cursor.boundary.kind === `cyclic array`
        ? refusal
        : null
const pairError = ({ first, second }: DemandPair) =>
  keyError(first) ?? keyError(second)
const throwsOnRead = (pair: DemandPair) => pairError(pair) === readFailure.error
const readFailure = { error: `the boundary read error` }
const refusal = `the key's refusal of an unhashable value`
// One local symbol, one function and one plain object per slot value, made
// once, so a slot names the same reference in both requests: none of them has
// a separately built copy. The functions' source texts differ, so no two of
// them tie.
const localSymbols = [-2, -1, 0, 1, 2].map((value) => Symbol(`b${value}`))
const boundaryFunctions = [() => -2, () => -1, () => 0, () => 1, () => 2]
const sharedObjects = [-2, -1, 0, 1, 2].map((rank) => ({ rank }))
const sharedBinaries = [0, 1, 2, 3, 4].map((byte) => new Uint8Array([byte]))
const smallOption = (max: number) =>
  fc.option(fc.integer({ min: 0, max }), { nil: null })
const boundarySlotArbitrary: fc.Arbitrary<BoundarySlot> = fc.record(
  {
    kind: fc.constantFrom(...boundaryKinds),
    value: fc.integer({ min: -2, max: 2 }),
    element: fc.constantFrom(...elementKinds),
  },
  { requiredKeys: [`kind`, `value`] },
)
// The demand-field properties compare keys, so their boundaries are the ones
// a key can name, and they build a request again as its copy, so a boundary
// rebuilds as the same data: ir-identity.cursor-boundary owns a read that
// throws and a plain object built for each request, which ties no copy.
const keyedBoundarySlotArbitrary: fc.Arbitrary<BoundarySlot> = fc.record(
  {
    kind: fc.constantFrom(
      ...boundaryKinds.filter(
        (kind) =>
          kind !== `throwing read` &&
          kind !== `cyclic array` &&
          kind !== `object` &&
          kind !== `binary`,
      ),
    ),
    value: fc.integer({ min: -2, max: 2 }),
    element: fc.constantFrom(
      ...elementKinds.filter((kind) => kind !== `object` && kind !== `binary`),
    ),
  },
  { requiredKeys: [`kind`, `value`] },
)
const demandPlanArbitrary: fc.Arbitrary<DemandPlan> = fc.record({
  where: smallOption(1),
  order: fc.constantFrom(`none` as const, `asc` as const, `desc` as const),
  limit: smallOption(2),
  offset: smallOption(2),
  cursor: fc.option(
    fc.record({
      from: fc.integer({ min: 0, max: 1 }),
      current: fc.integer({ min: 0, max: 1 }),
      lastKey: smallOption(1),
      boundary: keyedBoundarySlotArbitrary,
    }),
    { nil: null },
  ),
})
const demandPairArbitrary: fc.Arbitrary<DemandPairHistory> = fc.record({
  first: demandPlanArbitrary,
  change: fc.constantFrom<DemandField | `copy`>(
    `copy`,
    `where`,
    `order`,
    `limit`,
    `offset`,
    `cursor`,
    `from`,
    `current`,
    `lastKey`,
    `boundary`,
  ),
  other: demandPlanArbitrary,
})

function resolveDemandPair({
  first,
  change,
  other,
}: DemandPairHistory): DemandPair {
  if (change === `copy`) return { first, second: first }
  if (
    change === `from` ||
    change === `current` ||
    change === `lastKey` ||
    change === `boundary`
  ) {
    const cursor =
      first.cursor && other.cursor
        ? { ...first.cursor, [change]: other.cursor[change] }
        : other.cursor
    return { first, second: { ...first, cursor } }
  }
  return { first, second: { ...first, [change]: other[change] } }
}

// Its serialized value names it; `made` differs in every instance.
class BoundaryRef {
  static count = 0
  readonly made = BoundaryRef.count++
  constructor(private readonly rank: number) {}
  toJSON(): string {
    return `ref:${this.rank}`
  }
}

function boundaryValue({ kind, value, element }: BoundarySlot): unknown {
  switch (kind) {
    case `none`:
    case `undefined`:
      return undefined
    case `null`:
      return null
    case `number`:
      return value
    case `bigint`:
      return BigInt(value)
    case `boolean`:
      return value % 2 !== 0
    case `Date`:
      return new Date(value)
    case `invalid Date`:
      return new Date(Number.NaN)
    case `string`:
      return String(value)
    case `local symbol`:
      return localSymbols[value + 2]
    case `registered symbol`:
      return Symbol.for(`b${value}`)
    case `function`:
      return boundaryFunctions[value + 2]
    case `negative zero`:
      return -0
    case `object`:
      return { rank: value }
    case `shared object`:
      return sharedObjects[value + 2]
    case `binary`:
      return new Uint8Array([value + 2])
    case `shared binary`:
      return sharedBinaries[value + 2]
    case `Temporal date`:
      return Temporal.PlainDate.from({ year: 2026, month: 1, day: value + 3 })
    case `value class`:
      return new BoundaryRef(value)
    case `array`:
      return element === `hole`
        ? new Array<unknown>(1)
        : element === `lying iterator`
          ? withIterator([value], [value + 1])
          : [boundaryValue(elementOf({ kind, value, element }))]
    case `cyclic array`: {
      // For an odd value the array's iterator yields nothing, which hides
      // the self-reference from a key that iterates.
      const cyclic: Array<unknown> = [value]
      cyclic.push(cyclic)
      return value % 2 === 0 ? cyclic : withIterator(cyclic, [])
    }
    case `throwing read`:
      return throwingRead(value)
    case `hole`:
    case `lying iterator`:
      return undefined
  }
}

// An array whose own iterator yields `yields`, while its indexes keep their
// values.
function withIterator(
  array: Array<unknown>,
  yields: ReadonlyArray<unknown>,
): Array<unknown> {
  return Object.defineProperty(array, Symbol.iterator, {
    value: () => yields[Symbol.iterator](),
  })
}

// An array's element as a slot of its own; a hole reads as `undefined`.
const elementOf = ({ value, element }: BoundarySlot): BoundarySlot => ({
  kind:
    element === `hole`
      ? `undefined`
      : element === `lying iterator`
        ? `number`
        : (element ?? `number`),
  value,
})

// A plain object or a binary value that each request builds for itself ties
// no other boundary: the scan comparator orders both by their identity.
const builtPerRequest = (slot: BoundarySlot) =>
  slot.kind === `object` ||
  slot.kind === `binary` ||
  hasUnreadThrowingField(slot)

// The sorting law's tie class and position of one boundary.
function boundaryOrder(slot: BoundarySlot): string {
  switch (slot.kind) {
    case `none`:
      return `none`
    case `undefined`:
    case `null`:
      return `nullish`
    case `string`:
      return `string ${slot.value}`
    case `invalid Date`:
      return `numeric NaN`
    case `boolean`:
      return `numeric ${slot.value % 2 !== 0 ? 1 : 0}`
    case `negative zero`:
      return `numeric 0`
    case `array`:
      return `array`
    case `local symbol`:
    case `registered symbol`:
    case `function`:
    case `shared object`:
    case `shared binary`:
    case `Temporal date`:
    case `value class`:
      return `${slot.kind} ${slot.value}`
    default:
      return `numeric ${slot.value}`
  }
}

// `-0` is a number: the two tie as one value of one kind.
const kindOf = ({ kind }: BoundarySlot) =>
  kind === `negative zero` ? `number` : kind

type Relation = `same` | `different` | `open`

// `same`: the two boundaries ask for one page. `different`: some row orders
// differently against them. `open`: the law leaves the key relation free.
// Two arrays of one element relate as their elements do.
function boundaryRelation(first: BoundarySlot, second: BoundarySlot): Relation {
  if (first.kind === `none` || second.kind === `none`)
    return first.kind === second.kind ? `same` : `different`
  if (first.kind === `array` && second.kind === `array`)
    return boundaryRelation(elementOf(first), elementOf(second))
  if (builtPerRequest(first) || builtPerRequest(second)) return `different`
  if (boundaryOrder(first) !== boundaryOrder(second)) return `different`
  return kindOf(first) === kindOf(second) ? `same` : `open`
}

// Two requests ask for the same data when every field agrees, an offset of 0
// standing for none, and their cursors agree as the boundary law reads them.
function demandRelation({ first, second }: DemandPair): Relation {
  if (
    first.where !== second.where ||
    first.order !== second.order ||
    first.limit !== second.limit ||
    (first.offset ?? 0) !== (second.offset ?? 0)
  )
    return `different`
  if (!first.cursor || !second.cursor)
    return first.cursor === second.cursor ? `same` : `different`
  if (
    first.cursor.from !== second.cursor.from ||
    first.cursor.current !== second.cursor.current ||
    first.cursor.lastKey !== second.cursor.lastKey
  )
    return `different`
  return boundaryRelation(first.cursor.boundary, second.cursor.boundary)
}

const isUnconstrained = (plan: DemandPlan) =>
  plan.where === null &&
  plan.order === `none` &&
  plan.limit === null &&
  !plan.offset &&
  plan.cursor === null

// The fields in which the two requests differ, an offset of 0 against none
// counted apart, since it must not split the key.
function differingFields({ first, second }: DemandPair): Array<string> {
  const fields: Array<string> = []
  if (first.where !== second.where) fields.push(`where`)
  if (first.order !== second.order) fields.push(`order`)
  if (first.limit !== second.limit) fields.push(`limit`)
  if ((first.offset ?? 0) !== (second.offset ?? 0)) fields.push(`offset`)
  else if (first.offset !== second.offset) fields.push(`offset 0 and none`)
  if (!first.cursor || !second.cursor) {
    if (first.cursor !== second.cursor) fields.push(`cursor`)
    return fields
  }
  for (const field of [`from`, `current`, `lastKey`] as const)
    if (first.cursor[field] !== second.cursor[field]) fields.push(field)
  if (
    boundaryRelation(first.cursor.boundary, second.cursor.boundary) !== `same`
  )
    fields.push(`boundary`)
  return fields
}

function demandRequest(plan: DemandPlan): LoadSubsetOptions {
  const rank = new PropRef<unknown>([`row`, `rank`])
  const request: LoadSubsetOptions = {}
  if (plan.where !== null)
    request.where = new Func<boolean>(`eq`, [
      new PropRef<unknown>([`row`, `group`]),
      new Value(plan.where),
    ])
  if (plan.order !== `none`)
    request.orderBy = [
      {
        expression: rank,
        compareOptions: {
          direction: plan.order,
          nulls: `first`,
          stringSort: `lexical`,
        },
      },
    ]
  if (plan.limit !== null) request.limit = plan.limit
  if (plan.offset !== null) request.offset = plan.offset
  if (plan.cursor) {
    const boundary = boundaryValue(plan.cursor.boundary)
    const { fromBoundary } = plan.cursor
    const cursor: CursorExpressions = {
      whereFrom: new Func<boolean>(`gt`, [
        rank,
        new Value(fromBoundary ? boundary : plan.cursor.from),
      ]),
      whereCurrent: new Func<boolean>(`eq`, [
        rank,
        new Value(fromBoundary ? boundary : plan.cursor.current),
      ]),
    }
    if (plan.cursor.lastKey !== null) cursor.lastKey = plan.cursor.lastKey
    if (plan.cursor.boundary.kind !== `none`) cursor.boundary = boundary
    request.cursor = cursor
  }
  return request
}

// The driver builds both requests afresh and records whether their keys are
// equal, whether each has a key, and any error the key function throws.
// `undefinedAsNone` is the calibration's wrong key: it reads an undefined
// boundary as no boundary.
const demandDriver =
  (undefinedAsNone: boolean) =>
  (pair: DemandPair, observe: (checkpoint: string, value: unknown) => void) => {
    try {
      const [first, second] = [pair.first, pair.second].map((plan) => {
        const request = demandRequest(plan)
        if (undefinedAsNone && request.cursor?.boundary === undefined)
          delete request.cursor?.boundary
        return getLoadSubsetDemandKey(request)
      })
      observe(`sameDemandIdentity`, first === second)
      observe(`first unconstrained`, first === undefined)
      observe(`second unconstrained`, second === undefined)
      observe(`error`, null)
    } catch (error) {
      // The boundary read's own error object, not a copy of its message.
      observe(
        `error`,
        error === boundaryReadError
          ? readFailure.error
          : error instanceof UnhashableQueryIRError
            ? refusal
            : String(error),
      )
    }
  }

// A request whose only cursor field is its boundary, beside the fixed WHERE,
// order, limit and predicate pair that the boundary property holds still.
// With `fromBoundary`, a throwing boundary's predicates are built from it, so
// the key reads it through `whereFrom` too; the boundary property judges no
// other predicates built from a boundary, which differ in more than it.
const boundaryDemand = (
  boundary: BoundarySlot,
  fromBoundary = false,
): DemandPlan => ({
  where: 0,
  order: `asc`,
  limit: 2,
  offset: null,
  cursor: {
    from: 0,
    current: 0,
    lastKey: null,
    boundary,
    fromBoundary: fromBoundary && boundary.kind === `throwing read`,
  },
})
type BoundaryHistory = {
  first: BoundarySlot
  second: BoundarySlot
  // The second request builds the first's boundary slot again: a new Date,
  // Temporal date, array or plain object, and the same symbol, function or
  // shared object.
  copy: boolean
  // A throwing boundary's predicates are built from it.
  fromBoundary?: boolean
}

function boundaryStates({ first, second }: BoundaryHistory): Array<string> {
  const relation = boundaryRelation(first, second)
  const absent = [first, second].filter(({ kind }) => kind === `none`).length
  if (absent === 1)
    return [
      [first, second].some(({ kind }) => kind === `undefined`)
        ? `an undefined boundary beside a cursor without one`
        : `a boundary beside a cursor without one`,
    ]
  if (absent === 2) return []
  if (relation === `different`)
    return [`two boundaries that order rows differently`]
  if (relation === `open`) return [`two boundaries of two kinds that tie`]
  if (referenceKinds.has(first.kind)) return [`one reference in both requests`]
  return [
    builtValueKinds.has(first.kind)
      ? `a boundary and a separately built copy`
      : `one primitive value in both requests`,
  ]
}

// The slots that name one reference in both requests, and those that build a
// new value for each request.
const referenceKinds = new Set<BoundaryKind>([
  `local symbol`,
  `registered symbol`,
  `function`,
  `shared object`,
  `shared binary`,
])
const builtValueKinds = new Set<BoundaryKind>([
  `Date`,
  `invalid Date`,
  `Temporal date`,
  `value class`,
  `array`,
])

// The kinds of boundary values that a pair holds, an array's element included.
function boundaryContents({ first, second }: DemandPair): Array<BoundarySlot> {
  return [first, second].flatMap(({ cursor }) =>
    cursor === null
      ? []
      : cursor.boundary.kind === `array`
        ? [cursor.boundary, elementOf(cursor.boundary)]
        : [cursor.boundary],
  )
}

function boundaryKindStates(pair: DemandPair): Array<string> {
  const slots = boundaryContents(pair)
  const has = (test: (slot: BoundarySlot) => boolean) => slots.some(test)
  return [
    ...(has(({ kind }) => kind.endsWith(`symbol`))
      ? [`a symbol boundary`]
      : []),
    ...(has(({ kind }) => kind === `function`) ? [`a function boundary`] : []),
    ...(has(({ kind }) => kind === `object` || kind === `shared object`)
      ? [`an object boundary`]
      : []),
    ...(has(({ kind }) => kind === `array`) ? [`an array boundary`] : []),
    ...(has(({ kind }) => kind === `binary` || kind === `shared binary`)
      ? [`a binary boundary`]
      : []),
    ...(has(({ kind }) => kind === `Temporal date`)
      ? [`a Temporal boundary`]
      : []),
    ...(has(({ kind }) => kind === `value class`)
      ? [`a value class boundary`]
      : []),
    ...(has(({ kind }) => kind === `negative zero`) &&
    has(({ kind, value }) => kind === `number` && value === 0)
      ? [`a negative zero beside a zero`]
      : []),
    ...(has(hasUnreadThrowingField)
      ? [`a plain object whose getter is not read`]
      : []),
    ...([pair.first, pair.second].some(
      ({ cursor }) =>
        cursor?.boundary.kind === `array` && cursor.boundary.element === `hole`,
    )
      ? [`an array with a hole`]
      : []),
    ...([pair.first, pair.second].some(
      ({ cursor }) =>
        cursor?.boundary.kind === `array` &&
        cursor.boundary.element === `lying iterator`,
    )
      ? [`an array whose iterator disagrees with its indexes`]
      : []),
  ]
}

const corruptSameDemandIdentity =
  (value: boolean) => (trace: ReadonlyArray<Observation>) =>
    trace.map((entry) =>
      entry.checkpoint === `sameDemandIdentity` ? { ...entry, value } : entry,
    )

describe(`loadSubset demand identity`, () => {
  oracleProperty({
    id: `ir-identity.demand-fields`,
    law: {
      statement: `For every two loadSubset requests, the demand keys are equal exactly when the requests ask for the same data: the same WHERE, order, limit and offset (an offset of 0 as none), and no cursor or cursors with the same predicates, last key and boundary.`,
      authority: `The query-collection guide (Using Query Key Builders): filters, ordering, limits, offsets and cursor hints distinguish cache entries when they change the requested data, limit 0 included. getLoadSubsetDemandKey: "the exact semantic identity of a loadSubset request", and equivalent data demands reuse one cache entry. ir-identity.cursor-boundary decides boundaries.`,
      limits: `A WHERE of one equality on 0 or 1, an order on one field in either direction, limits and offsets of 0 to 2, cursor predicates on 0 or 1, numeric last keys, and the boundary grammar of ir-identity.cursor-boundary without a boundary whose read throws or a plain object built for each request (alone or in an array), which that law owns. Owner fields (signal, subscription, refetch, generation) are not generated. Pairs whose boundaries tie across kinds leave the key relation open.`,
    },
    owns: ['src/query/ir-stable-identity.ts#getLoadSubsetDemandKey'],
    histories: {
      arbitrary: demandPairArbitrary,
      runs: 100,
      fixedSeeds: [20261216],
      states: [
        `two requests that differ only in where`,
        `two requests that differ only in order`,
        `two requests that differ only in limit`,
        `two requests that differ only in offset`,
        `two requests that differ only in offset 0 and none`,
        `two requests that differ only in cursor`,
        `two requests that differ only in from`,
        `two requests that differ only in current`,
        `two requests that differ only in lastKey`,
        `a request and its copy`,
      ],
      measured: [
        `two requests that differ only in boundary`,
        `two requests that differ in several fields`,
      ],
      constructed: (
        [
          [`where`, { where: 0 }, { where: 1 }],
          [`order`, { order: `asc` }, { order: `desc` }],
          [`limit`, { limit: 0 }, { limit: null }],
          [`offset`, { offset: 1 }, { offset: null }],
          [`offset 0 and none`, { offset: 0 }, { offset: null }],
          [
            `cursor`,
            {
              cursor: {
                from: 0,
                current: 0,
                lastKey: null,
                boundary: { kind: `number`, value: 0 },
              },
            },
            { cursor: null },
          ],
        ] as const
      )
        .map(([field, first, second]) => ({
          name: `two requests that differ only in ${field}`,
          enters: [`two requests that differ only in ${field}`],
          build: (base: DemandPairHistory): DemandPairHistory => ({
            first: { ...base.first, ...first },
            change: field === `offset 0 and none` ? `offset` : field,
            other: { ...base.other, ...second },
          }),
        }))
        .concat(
          ([`from`, `current`, `lastKey`] as const).map((field) => ({
            name: `two requests that differ only in ${field}`,
            enters: [`two requests that differ only in ${field}`],
            build: (base: DemandPairHistory): DemandPairHistory => ({
              first: {
                ...base.first,
                cursor: {
                  from: 0,
                  current: 0,
                  lastKey: 0,
                  boundary: { kind: `none`, value: 0 },
                },
              },
              change: field,
              other: {
                ...base.other,
                cursor: {
                  from: 1,
                  current: 1,
                  lastKey: 1,
                  boundary: { kind: `none`, value: 0 },
                },
              },
            }),
          })),
          [
            {
              name: `a request and its copy`,
              enters: [`a request and its copy`],
              build: (base: DemandPairHistory): DemandPairHistory => ({
                ...base,
                first: {
                  ...base.first,
                  cursor: {
                    from: 0,
                    current: 0,
                    lastKey: 0,
                    boundary: { kind: `Date`, value: 0 },
                  },
                },
                change: `copy`,
              }),
            },
          ],
        ),
    },
    resolve: resolveDemandPair,
    model: (pair) => {
      const relation = demandRelation(pair)
      const expected: Record<string, boolean | null> = { error: null }
      if (relation !== `open`) expected.sameDemandIdentity = relation === `same`
      return expected
    },
    reached: (pair) => {
      const fields = differingFields(pair)
      if (fields.length === 0) return [`a request and its copy`]
      return fields.length === 1
        ? [`two requests that differ only in ${fields[0]}`]
        : [`two requests that differ in several fields`]
    },
    driver: demandDriver(false),
    check: checkIdentityRelations,
    // Each skipped field costs work: an absent limit, offset or last key is
    // not encoded.
    work: { ratio: 1 },
    calibrations: [
      {
        name: `rejects a key that ignores the limit`,
        law: `identity relations`,
        history: { constructed: `two requests that differ only in limit` },
        corrupt: corruptSameDemandIdentity(true),
      },
      {
        name: `rejects a key that splits an offset of 0 from none`,
        law: `identity relations`,
        history: {
          constructed: `two requests that differ only in offset 0 and none`,
        },
        corrupt: corruptSameDemandIdentity(false),
      },
    ],
  })

  oracleProperty({
    id: `ir-identity.unconstrained-demand`,
    law: {
      statement: `For every loadSubset request, getLoadSubsetDemandKey returns undefined exactly when the request has no WHERE, no order, no limit, no cursor, and an offset of 0 or none.`,
      authority: `The query-collection guide (Using Query Key Builders and Query Key Prefix Convention): the base key is what queryKey({}) returns, and getLoadSubsetDemandKey is undefined for that demand, so every other demand extends the base key.`,
      limits: `The request grammar of ir-identity.demand-fields; owner fields are not generated.`,
    },
    owns: ['src/query/ir-stable-identity.ts#getLoadSubsetDemandKey'],
    histories: {
      arbitrary: demandPairArbitrary,
      runs: 100,
      fixedSeeds: [20261216],
      states: [
        `an unconstrained request`,
        `an unconstrained request with offset 0`,
        `a request with one field set`,
      ],
      constructed: [
        {
          name: `an unconstrained request`,
          enters: [`an unconstrained request`],
          build: (base): DemandPairHistory => ({
            ...base,
            first: {
              where: null,
              order: `none`,
              limit: null,
              offset: null,
              cursor: null,
            },
            change: `copy`,
          }),
        },
        {
          name: `an unconstrained request with offset 0`,
          enters: [`an unconstrained request with offset 0`],
          build: (base): DemandPairHistory => ({
            ...base,
            first: {
              where: null,
              order: `none`,
              limit: null,
              offset: 0,
              cursor: null,
            },
            change: `copy`,
          }),
        },
        ...(
          [
            { where: 0 },
            { order: `asc` },
            { limit: 0 },
            { offset: 1 },
            {
              cursor: {
                from: 0,
                current: 0,
                lastKey: null,
                boundary: { kind: `none`, value: 0 },
              },
            },
          ] as const
        ).map((field) => ({
          name: `a request with only ${Object.keys(field)[0]} set`,
          enters: [`a request with one field set`],
          build: (base: DemandPairHistory): DemandPairHistory => ({
            ...base,
            first: {
              where: null,
              order: `none`,
              limit: null,
              offset: null,
              cursor: null,
              ...field,
            },
            change: `copy`,
          }),
        })),
      ],
    },
    resolve: resolveDemandPair,
    model: ({ first, second }) => ({
      error: null,
      'first unconstrained': isUnconstrained(first),
      'second unconstrained': isUnconstrained(second),
    }),
    reached: ({ first }) => {
      if (isUnconstrained(first))
        return [
          first.offset === 0
            ? `an unconstrained request with offset 0`
            : `an unconstrained request`,
        ]
      const set =
        Number(first.where !== null) +
        Number(first.order !== `none`) +
        Number(first.limit !== null) +
        Number(!!first.offset) +
        Number(first.cursor !== null)
      return set === 1 ? [`a request with one field set`] : []
    },
    driver: demandDriver(false),
    check: checkIdentityRelations,
    calibrations: [
      {
        name: `rejects a key for the unconstrained request`,
        law: `identity relations`,
        history: { constructed: `an unconstrained request` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `first unconstrained`
              ? { ...entry, value: false }
              : entry,
          ),
      },
    ],
  })
})

describe(`cursor boundary demand identity`, () => {
  oracleProperty({
    id: `ir-identity.cursor-boundary`,
    law: {
      statement: `For every two loadSubset requests that differ only in their cursor boundary, the demand keys are equal when neither cursor has a boundary or both boundaries are of one kind and tie under the sorting law (an array element by element, a plain object or a binary value only with itself), and differ when only one cursor has a boundary (an undefined boundary included) or the two boundaries do not tie; when the key's read of an array element, or of a predicate operand built from the boundary, throws, getLoadSubsetDemandKey throws that same error object, and it never reads a plain-object boundary's fields; a cyclic array, which the comparator cannot order, makes it throw UnhashableQueryIRError.`,
      authority: `CursorExpressions.boundary in types.ts: an adapter that orders with core's comparator selects the boundary's tie group and the rows after it, so the boundary is request data, and DemandKey is the "exact identity for one loadSubset demand". getLoadSubsetDemandKey: equivalent data demands reuse one cache entry. The sorting law (docs/guides/sorting.md) decides which boundaries tie. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: the demand key includes the boundary, and a cursor without one differs from a cursor whose boundary is undefined. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-18: a boundary whose read throws makes getLoadSubsetDemandKey throw that same error (AGENTS.md, "Code Weight and Fail-Fast Design"). Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-18, after review 6414488993: the key names a plain-object boundary by its reference without reading it, as core's comparator orders it, so the throw covers the values that the key reads, such as an array element. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-18, after review 6418654385: a cyclic array boundary throws a clear error at once (AGENTS.md, "Code Weight and Fail-Fast Design"). Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-18, after the same review: a binary boundary follows the scan comparator, which orders binary values by reference (docs/guides/sorting.md: "A scan can order binary values by runtime identity"), so the key names it by reference.`,
      limits: `Boundaries of the numeric class (-0 included), nullish values, invalid Dates, lexical strings, local and registered symbols, functions, plain objects and Uint8Arrays (built for each request or shared), Temporal.PlainDate values, arrays of one such element or of one hole, an array whose iterator yields another number than its index holds, and an array that holds itself (its iterator yielding nothing for an odd value), built from -2..2, beside one fixed WHERE, order, limit and predicate pair. Two boundaries of different kinds that tie (2 and 2n, a Date and its timestamp, 1 and true, null and undefined) may share a key or not. A throwing getter sits on a plain object's field or an array's element. ArrayBuffers and other typed arrays, Maps, Sets, class instances, other Temporal types, nested or longer arrays, and two functions of one source text are not generated. The adapter's answers are not observed here; the relation between boundary and answer comes from the CursorExpressions contract.`,
    },
    owns: ['src/query/ir-stable-identity.ts#getLoadSubsetDemandKey'],
    histories: {
      arbitrary: fc.record(
        {
          first: boundarySlotArbitrary,
          second: boundarySlotArbitrary,
          copy: fc.boolean(),
          fromBoundary: fc.boolean(),
        },
        { requiredKeys: [`first`, `second`, `copy`] },
      ),
      runs: 100,
      fixedSeeds: [20261216],
      states: [
        `a boundary beside a cursor without one`,
        `an undefined boundary beside a cursor without one`,
        `two boundaries that order rows differently`,
        `a boundary and a separately built copy`,
        `one reference in both requests`,
        `one primitive value in both requests`,
        `a symbol boundary`,
        `a function boundary`,
        `an object boundary`,
        `an array boundary`,
        `a Temporal boundary`,
        `a value class boundary`,
        `a negative zero beside a zero`,
        `a boundary whose read throws`,
        `predicates built from a boundary whose read throws`,
        `a plain object whose getter is not read`,
        `an array with a hole`,
        `an array whose iterator disagrees with its indexes`,
        `a cyclic array boundary`,
        `a cyclic array whose iterator yields nothing`,
        `a binary boundary`,
      ],
      measured: [`two boundaries of two kinds that tie`],
      constructed: [
        {
          name: `a number boundary beside a cursor without one`,
          enters: [`a boundary beside a cursor without one`],
          build: (base): BoundaryHistory => ({
            first: { kind: `number`, value: base.first.value },
            second: { kind: `none`, value: base.second.value },
            copy: false,
          }),
        },
        {
          name: `an undefined boundary beside a cursor without one`,
          enters: [`an undefined boundary beside a cursor without one`],
          build: (base): BoundaryHistory => ({
            first: { kind: `none`, value: base.first.value },
            second: { kind: `undefined`, value: base.second.value },
            copy: false,
          }),
        },
        {
          name: `two numbers one apart`,
          enters: [`two boundaries that order rows differently`],
          build: (base): BoundaryHistory => ({
            first: { kind: `number`, value: base.first.value },
            second: {
              kind: `number`,
              value: base.first.value === 2 ? 1 : base.first.value + 1,
            },
            copy: false,
          }),
        },
        {
          name: `a number in both requests`,
          enters: [`one primitive value in both requests`],
          build: (base): BoundaryHistory => ({
            first: { kind: `number`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `a Date boundary and its copy`,
          enters: [`a boundary and a separately built copy`],
          build: (base): BoundaryHistory => ({
            first: { kind: `Date`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `a local symbol boundary in both requests`,
          enters: [`one reference in both requests`, `a symbol boundary`],
          build: (base): BoundaryHistory => ({
            first: { kind: `local symbol`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `a function boundary in both requests`,
          enters: [`one reference in both requests`, `a function boundary`],
          build: (base): BoundaryHistory => ({
            first: { kind: `function`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          // Each request builds `{ rank }`: the comparator orders the two by
          // identity, so they ask for different pages.
          name: `a plain object built for each request`,
          enters: [
            `two boundaries that order rows differently`,
            `an object boundary`,
          ],
          build: (base): BoundaryHistory => ({
            first: { kind: `object`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `one shared plain object in both requests`,
          enters: [`one reference in both requests`, `an object boundary`],
          build: (base): BoundaryHistory => ({
            first: { kind: `shared object`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `an array of one symbol built for each request`,
          enters: [
            `a boundary and a separately built copy`,
            `an array boundary`,
            `a symbol boundary`,
          ],
          build: (base): BoundaryHistory => ({
            first: {
              kind: `array`,
              value: base.first.value,
              element: `local symbol`,
            },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `an array of -0 beside an array of 0`,
          enters: [
            `a boundary and a separately built copy`,
            `an array boundary`,
            `a negative zero beside a zero`,
          ],
          build: (base): BoundaryHistory => ({
            first: {
              kind: `array`,
              value: base.first.value,
              element: `negative zero`,
            },
            second: { kind: `array`, value: 0, element: `number` },
            copy: false,
          }),
        },
        {
          name: `an array of one plain object built for each request`,
          enters: [
            `two boundaries that order rows differently`,
            `an array boundary`,
            `an object boundary`,
          ],
          build: (base): BoundaryHistory => ({
            first: {
              kind: `array`,
              value: base.first.value,
              element: `object`,
            },
            second: base.second,
            copy: true,
          }),
        },
        {
          // The comparator reads the hole at index 0 as `undefined`.
          name: `an array with a hole beside an array of undefined`,
          enters: [
            `a boundary and a separately built copy`,
            `an array boundary`,
            `an array with a hole`,
          ],
          build: (base): BoundaryHistory => ({
            first: { kind: `array`, value: base.first.value, element: `hole` },
            second: {
              kind: `array`,
              value: base.second.value,
              element: `undefined`,
            },
            copy: false,
          }),
        },
        {
          // Each request builds `Uint8Array([n])`: the scan comparator orders
          // the two by identity, so they ask for different pages.
          name: `a binary value built for each request`,
          enters: [
            `two boundaries that order rows differently`,
            `a binary boundary`,
          ],
          build: (base): BoundaryHistory => ({
            first: { kind: `binary`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `one shared binary value in an array in both requests`,
          enters: [
            `a boundary and a separately built copy`,
            `an array boundary`,
            `a binary boundary`,
          ],
          build: (base): BoundaryHistory => ({
            first: {
              kind: `array`,
              value: base.first.value,
              element: `shared binary`,
            },
            second: base.second,
            copy: true,
          }),
        },
        {
          // The comparator reads index 0, not the iterator's next number.
          name: `an array whose iterator yields another number beside the same array`,
          enters: [
            `a boundary and a separately built copy`,
            `an array boundary`,
            `an array whose iterator disagrees with its indexes`,
          ],
          build: (base): BoundaryHistory => ({
            first: {
              kind: `array`,
              value: base.first.value,
              element: `lying iterator`,
            },
            second: {
              kind: `array`,
              value: base.first.value,
              element: `number`,
            },
            copy: false,
          }),
        },
        {
          name: `a cyclic array whose iterator yields nothing`,
          enters: [
            `a cyclic array boundary`,
            `a cyclic array whose iterator yields nothing`,
          ],
          build: (base): BoundaryHistory => ({
            first: { kind: `cyclic array`, value: 1 },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `a cyclic array boundary`,
          enters: [`a cyclic array boundary`],
          build: (base): BoundaryHistory => ({
            first: { kind: `cyclic array`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `a Temporal date and its copy`,
          enters: [
            `a boundary and a separately built copy`,
            `a Temporal boundary`,
          ],
          build: (base): BoundaryHistory => ({
            first: { kind: `Temporal date`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          // Each request builds its instance; the scan comparator orders the
          // two by their one serialized value.
          name: `a value class and its copy`,
          enters: [
            `a boundary and a separately built copy`,
            `a value class boundary`,
          ],
          build: (base): BoundaryHistory => ({
            first: { kind: `value class`, value: base.first.value },
            second: base.second,
            copy: true,
          }),
        },
        {
          // The key reads the object through `whereFrom`'s operand.
          name: `predicates built from a plain object whose getter throws`,
          enters: [
            `a boundary whose read throws`,
            `predicates built from a boundary whose read throws`,
          ],
          build: (base): BoundaryHistory => ({
            first: { kind: `throwing read`, value: 0 },
            second: base.second,
            copy: true,
            fromBoundary: true,
          }),
        },
        {
          name: `a plain object whose getter throws, built for each request`,
          enters: [
            `two boundaries that order rows differently`,
            `a plain object whose getter is not read`,
          ],
          build: (base): BoundaryHistory => ({
            first: { kind: `throwing read`, value: 0 },
            second: base.second,
            copy: true,
          }),
        },
        {
          name: `an array boundary whose read throws beside a number`,
          enters: [`a boundary whose read throws`],
          build: (base): BoundaryHistory => ({
            first: { kind: `number`, value: base.first.value },
            second: { kind: `throwing read`, value: 1 },
            copy: false,
          }),
        },
        {
          name: `a local and a registered symbol of one description`,
          enters: [
            `two boundaries that order rows differently`,
            `a symbol boundary`,
          ],
          build: (base): BoundaryHistory => ({
            first: { kind: `local symbol`, value: base.first.value },
            second: { kind: `registered symbol`, value: base.first.value },
            copy: false,
          }),
        },
      ],
    },
    resolve: ({ first, second, copy, fromBoundary }): DemandPair => ({
      first: boundaryDemand(first, fromBoundary),
      second: boundaryDemand(copy ? first : second, fromBoundary),
    }),
    model: (pair) => {
      const error = pairError(pair)
      if (error !== null) return { error }
      const relation = demandRelation(pair)
      const expected: Record<string, boolean | null> = { error: null }
      if (relation !== `open`) expected.sameDemandIdentity = relation === `same`
      return expected
    },
    reached: (pair) =>
      pairError(pair) === refusal
        ? [
            `a cyclic array boundary`,
            ...([pair.first, pair.second].some(
              ({ cursor }) =>
                cursor?.boundary.kind === `cyclic array` &&
                cursor.boundary.value % 2 !== 0,
            )
              ? [`a cyclic array whose iterator yields nothing`]
              : []),
          ]
        : throwsOnRead(pair)
          ? [
              `a boundary whose read throws`,
              ...([pair.first, pair.second].some(
                ({ cursor }) => cursor?.fromBoundary,
              )
                ? [`predicates built from a boundary whose read throws`]
                : []),
            ]
          : [
              ...boundaryStates({
                first: pair.first.cursor!.boundary,
                second: pair.second.cursor!.boundary,
                copy: false,
              }),
              ...boundaryKindStates(pair),
            ],
    driver: demandDriver(false),
    check: checkIdentityRelations,
    calibrations: [
      {
        name: `rejects a key that ignores the boundary`,
        law: `identity relations`,
        history: {
          constructed: `a number boundary beside a cursor without one`,
        },
        corrupt: corruptSameDemandIdentity(true),
      },
      {
        name: `rejects a key that reads an undefined boundary as none`,
        law: `identity relations`,
        history: {
          constructed: `an undefined boundary beside a cursor without one`,
        },
        driver: demandDriver(true),
      },
      {
        name: `rejects a key that splits a boundary from its copy`,
        law: `identity relations`,
        history: { constructed: `a Date boundary and its copy` },
        corrupt: corruptSameDemandIdentity(false),
      },
      {
        // The identity fallback applied to every refused read: the key
        // returns, naming the array by its runtime identity.
        name: `rejects a key that names an array whose element read throws by identity`,
        law: `identity relations`,
        history: {
          constructed: `an array boundary whose read throws beside a number`,
        },
        corrupt: (trace) => [
          ...trace.filter(({ checkpoint }) => checkpoint !== `error`),
          { checkpoint: `sameDemandIdentity`, value: false },
          { checkpoint: `first unconstrained`, value: false },
          { checkpoint: `second unconstrained`, value: false },
          { checkpoint: `error`, value: null },
        ],
      },
      {
        name: `rejects a key that reads a symbol by its description`,
        law: `identity relations`,
        history: {
          constructed: `a local and a registered symbol of one description`,
        },
        corrupt: corruptSameDemandIdentity(true),
      },
      {
        // The key names a cyclic array by its identity instead of refusing it.
        name: `rejects a key that names a cyclic array by identity`,
        law: `identity relations`,
        history: { constructed: `a cyclic array boundary` },
        corrupt: (trace) => [
          ...trace.filter(({ checkpoint }) => checkpoint !== `error`),
          { checkpoint: `sameDemandIdentity`, value: false },
          { checkpoint: `error`, value: null },
        ],
      },
      {
        name: `rejects a key that reads a binary value by its bytes`,
        law: `identity relations`,
        history: { constructed: `a binary value built for each request` },
        corrupt: corruptSameDemandIdentity(true),
      },
      {
        name: `rejects a key that reads a plain object by its fields`,
        law: `identity relations`,
        history: { constructed: `a plain object built for each request` },
        corrupt: corruptSameDemandIdentity(true),
      },
      {
        name: `rejects a key that names an array by its identity`,
        law: `identity relations`,
        history: {
          constructed: `an array of one symbol built for each request`,
        },
        corrupt: corruptSameDemandIdentity(false),
      },
      {
        // The key reads a plain object's throwing field.
        name: `rejects a key that reads a plain object's getter`,
        law: `identity relations`,
        history: {
          constructed: `a plain object whose getter throws, built for each request`,
        },
        corrupt: (trace) => [
          ...trace.filter(({ checkpoint }) => checkpoint !== `error`),
          { checkpoint: `error`, value: String(boundaryReadError) },
        ],
      },
      {
        // A key that throws a new Error with the read's message.
        name: `rejects a key that replaces the read's error with a copy`,
        law: `identity relations`,
        history: {
          constructed: `an array boundary whose read throws beside a number`,
        },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `error`
              ? {
                  ...entry,
                  value: String(new Error(boundaryReadError.message)),
                }
              : entry,
          ),
      },
    ],
  })
})

describe(`stable QueryIR identity smoke test`, () => {
  oracleProperty({
    id: `ir-identity.lexical-aliases`,
    law: {
      statement: `Alpha-renaming source aliases preserves explicit join, nested-query and include identity.`,
      authority: `ARCHITECTURE.md's alpha-renaming law and the existing lexical-alias identity contract.`,
      limits: `The unchanged four-unique-alias grammar and three query constructors; no implicit output-shape or captured-shadowing claim.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), {
        minLength: 4,
        maxLength: 4,
      }),
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({ join: true, nested: true, includes: true }),
    driver: ([firstUser, firstPost, secondUser, secondPost], observe) => {
      observe(
        `join`,
        getQueryIdentity(
          createAlphaRenamedJoinQuery(firstUser!, firstPost!),
        ) ===
          getQueryIdentity(
            createAlphaRenamedJoinQuery(secondUser!, secondPost!),
          ),
      )
      observe(
        `nested`,
        getQueryIdentity(
          createAlphaRenamedNestedQuery(firstUser!, firstPost!),
        ) ===
          getQueryIdentity(
            createAlphaRenamedNestedQuery(secondUser!, secondPost!),
          ),
      )
      observe(
        `includes`,
        getQueryIdentity(
          createAlphaRenamedIncludesQuery(firstUser!, firstPost!),
        ) ===
          getQueryIdentity(
            createAlphaRenamedIncludesQuery(secondUser!, secondPost!),
          ),
      )
    },
    check: checkIdentityRelations,
  })

  oracleProperty({
    id: `ir-identity.projected-results`,
    law: {
      statement: `Equal query identities imply Object.is-equal projected expression results.`,
      authority: `The output-preservation identity law stated above.`,
      limits: `The unchanged integer, string-concat, binary-concat and signed-zero expression-pair grammar; no converse identity promise.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: outputExpressionPairArbitrary,
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({ equalIdentityPreservesOutput: true }),
    driver: ({ first, second }, observe) => {
      const firstIdentity = getQueryIdentity(
        createProjectedExpressionQuery(first),
      )
      const secondIdentity = getQueryIdentity(
        createProjectedExpressionQuery(second),
      )
      observe(
        `equalIdentityPreservesOutput`,
        firstIdentity !== secondIdentity ||
          Object.is(
            compileExpression(first)({}),
            compileExpression(second)({}),
          ),
      )
    },
    check: checkIdentityRelations,
  })

  oracleProperty({
    id: `ir-identity.output-denotation`,
    law: {
      statement: `Each compiled literal/wrapper program matches its independent denotation, and equal projected identities preserve its exact output.`,
      authority: `The existing interpretOutputProgram denotation and output-sensitive identity law stated above.`,
      limits: `The unchanged literal-pair and one-to-three wrapper grammar; reference leaves are compared by Object.is and no arbitrary JavaScript evaluator claim follows.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: outputProgramArbitrary,
      runs: 200,
      fixedSeeds: [715031],
      states: [],
      constructed: [],
    },
    resolve: (program) => ({
      program,
      literals: outputLiterals(program.literals),
    }),
    model: modelOutputProgram,
    driver: (plan, observe) => {
      const observations = plan.literals.map((literal) => {
        const expression = buildOutputProgram(literal, plan.program.wrappers)
        return {
          actual: encodeOutputValue(
            compileExpression(expression)({}),
            plan.literals,
          ),
          identity: getProjectedExpressionIdentity(expression),
        }
      })
      observe(`output denotation`, {
        values: observations.map(({ actual }) => actual),
        sameIdentity: observations[0]!.identity === observations[1]!.identity,
      })
    },
    check: checkOutputProgram,
  })

  // Named programs: signed zero through coalesce, and binary conversion
  // through a conditional output on both branches. Each is judged by
  // `assertOutputProgram`, the program's own denotation comparison.
  const namedOutputPrograms: Array<OutputProgram> = [
    { literals: { kind: `signed-zero` }, wrappers: [{ kind: `coalesce` }] },
    ...[false, true].map((condition): OutputProgram => ({
      literals: { kind: `binary`, bytes: [65], same: false },
      wrappers: [
        { kind: `concat`, suffix: `` },
        { kind: `caseWhen`, condition },
      ],
    })),
  ]
  const outputProgramLaw = `output denotation`
  oracleProperty({
    id: `ir-identity.output-denotation-fixed`,
    law: {
      statement: `Each compiled literal/wrapper program matches its independent denotation, and equal projected identities preserve its exact output.`,
      authority: `The existing interpretOutputProgram denotation and output-sensitive identity law stated above.`,
      limits: `Three named programs: signed zero through coalesce, and binary conversion through a conditional output with each condition.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: [
      {
        name: `preserves signed zero through coalesce and binary conversion through conditional output`,
        programs: namedOutputPrograms,
      },
    ],
    label: ({ name }) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(outputProgramLaw, plan, observe, () => {
        for (const program of plan.history.programs)
          assertOutputProgram(observeOutputProgram(program))
      }),
    check: forwardAssertionJudgment,
    // The comparison must reject a wrong output that both literals share, and
    // a constant identity, despite their mutual agreement, on the signed-zero
    // coalesce program.
    calibrations: ([`shared-wrong-output`, `constant-identity`] as const).map(
      (fault) => ({
        name: `rejects ${fault} despite mutual agreement`,
        law: outputProgramLaw,
        driver: (
          plan: { history: { programs: Array<OutputProgram> } },
          observe: Parameters<typeof recordAssertionJudgment>[2],
        ) =>
          recordAssertionJudgment(outputProgramLaw, plan, observe, () => {
            const observations = observeOutputProgram(plan.history.programs[0]!)
            assertOutputProgram(observations)
            if (fault === `shared-wrong-output`) {
              for (const observation of observations) observation.actual = 99
            } else {
              for (const observation of observations)
                observation.identity = `constant`
            }
            try {
              assertOutputProgram(observations)
            } catch (error) {
              // Exactly the old matcher: an error whose message matches
              // /expected/ is the comparison rejecting the wrong answer.
              if (error instanceof Error && /expected/.test(error.message))
                rejectAt(`calibration ${fault}`, error)
              throw error
            }
          }),
      }),
    ),
  })

  oracleProperty({
    id: `ir-identity.union-output-aliases`,
    law: {
      statement: `Renaming an outer alias does not bind union-derived output fields as source references.`,
      authority: `The existing union-output identity law stated above and ARCHITECTURE.md's union result scope.`,
      limits: `The unchanged filtered alias grammar and four union-derived query constructors.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: fc
        .stringMatching(/^[a-z][a-z0-9]{0,8}$/)
        .filter(
          (alias) =>
            alias !== `kind` && alias !== `profile` && alias !== `userId`,
        ),
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({
      nested: true,
      nestedOutput: true,
      includes: true,
      correlated: true,
    }),
    driver: (alias, observe) => {
      observe(
        `nested`,
        getQueryIdentity(createUnionDerivedNestedQuery(`kind`)) ===
          getQueryIdentity(createUnionDerivedNestedQuery(alias)),
      )
      observe(
        `nestedOutput`,
        getQueryIdentity(createUnionDerivedNestedOutputQuery(`profile`)) ===
          getQueryIdentity(createUnionDerivedNestedOutputQuery(alias)),
      )
      observe(
        `includes`,
        getQueryIdentity(createUnionDerivedIncludesQuery(`userId`)) ===
          getQueryIdentity(createUnionDerivedIncludesQuery(alias)),
      )
      observe(
        `correlated`,
        getQueryIdentity(createCorrelatedUnionIncludesQuery(`profile`)) ===
          getQueryIdentity(createCorrelatedUnionIncludesQuery(alias)),
      )
    },
    check: checkIdentityRelations,
  })

  oracleProperty({
    id: `ir-identity.reference-queries`,
    law: {
      statement: `Queries with distinct reference-semantic captured values have distinct identity and match only their own capture.`,
      authority: `The existing captured-reference query identity law stated above.`,
      limits: `The unchanged reference-pair grammar and profile-equality query constructor.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: {
      arbitrary: referenceSemanticPairArbitrary,
      runs: 100,
      fixedSeeds: [],
      states: [],
      constructed: [],
    },
    model: () => ({
      firstMatches: true,
      secondMatches: false,
      sameIdentity: false,
    }),
    driver: ([first, second], observe) => {
      const firstQuery = createProfileValueQuery(first)
      const secondQuery = createProfileValueQuery(second)
      const firstPredicate = firstQuery.where![0] as BasicExpression<boolean>
      const secondPredicate = secondQuery.where![0] as BasicExpression<boolean>
      const row = { user: { profile: first } }
      observe(`firstMatches`, compileExpression(firstPredicate)(row))
      observe(`secondMatches`, compileExpression(secondPredicate)(row))
      observe(
        `sameIdentity`,
        getQueryIdentity(firstQuery) === getQueryIdentity(secondQuery),
      )
    },
    check: checkIdentityRelations,
  })
})

type GroupBy = `none` | `bare` | `groupKeys`
type Agg = `none` | `built` | `stripped`
type Inc = `none` | `built` | `stripped`
type Outcome = `compiles` | `groupingRequired` | `includeRequired`

function modelOutcome(groupBy: GroupBy, agg: Agg, inc: Inc): Outcome {
  const grouping = groupBy === `groupKeys` || agg === `built`
  if ((groupBy !== `none` || agg !== `none`) && !grouping)
    return `groupingRequired`
  if (inc === `stripped`) return `includeRequired`
  return `compiles`
}

// The wide-product law: two identity functions may give one identity to two
// queries only when production compiles them to the same outcome. A shared
// identity lets a hook reuse the compiled query and hide the other's error.
// Each `identityOf` is a production identity function, and the outcomes are
// production's compile results, so this compares two production observations
// over every generated combination.
function expectIdentitySharingMatchesOutcome(
  built: ReadonlyArray<{ label: string; ir: QueryIR; outcome: string }>,
  identities: Record<string, (ir: QueryIR) => string>,
): void {
  for (const [name, identityOf] of Object.entries(identities)) {
    const byIdentity = new Map<string, { label: string; outcome: string }>()
    for (const { label, ir, outcome } of built) {
      const identity = identityOf(ir)
      const seen = byIdentity.get(identity)
      if (seen)
        expect(
          outcome,
          `${name} identity shared by ${seen.label} and ${label}`,
        ).toBe(seen.outcome)
      else byIdentity.set(identity, { label, outcome })
    }
  }
}

/**
 * Operator code is part of what a query means. Two queries with one identity
 * may share one compiled live query, so a query that compiles must never share
 * an identity with one that throws for missing operator code: a hook that
 * reuses the compiled query would hide the error. Authority: the opt-in
 * operator contract (a missing operator throws its coded error) and the
 * identity contract above, that equal identities imply equal results.
 *
 * The model predicts the compile outcome from the operator code alone. A
 * groupBy, or an aggregate, needs the grouping compiler, which `groupKeys()`
 * or any aggregate the query builds with `count()` brings. An include needs
 * its runtime. Hand-built IR may lack either. The check runs every
 * combination, compares each outcome with production, and then requires
 * distinct identities for each pair of combinations with different outcomes.
 * Combinations with equal outcomes may share an identity or not.
 */
describe(`operator-code identity`, () => {
  // A copy of an IR node without one field of operator code.
  const without = <T extends object>(node: T, field: string): T =>
    Object.assign(Object.create(Object.getPrototypeOf(node)), node, {
      [field]: undefined,
    })

  function buildIR(groupBy: GroupBy, agg: Agg, inc: Inc): QueryIR {
    const keys = ({ user }: any) => user.teamId
    let query: any = new Query().from({ user: usersCollection })
    if (groupBy === `bare`) query = query.groupBy(keys)
    if (groupBy === `groupKeys`) query = query.groupBy(groupKeys(keys))
    query = query.select(({ user }: any) => ({
      // A grouped select reads its key; one implicit group reads none.
      ...(groupBy === `none` ? {} : { teamId: user.teamId }),
      ...(agg === `none` ? {} : { n: count(user.id) }),
      ...(groupBy === `none` && agg === `none` ? { id: user.id } : {}),
      ...(inc === `none`
        ? {}
        : {
            posts: include(
              new Query()
                .from({ post: postsCollection })
                .where(({ post }) => eq(post.userId, user.id)),
            ),
          }),
    }))
    const ir = getQueryIR(query)
    const select = { ...ir.select! } as Record<string, any>
    if (agg === `stripped`) select.n = without(select.n, `grouping`)
    if (inc === `stripped`) select.posts = without(select.posts, `runtime`)
    return { ...ir, select }
  }

  function productionOutcome(ir: QueryIR): Outcome | `other` {
    try {
      createLiveQueryCollection({ query: new BaseQueryBuilder(ir) as any })
      return `compiles`
    } catch (error) {
      if (error instanceof GroupingOperatorRequiredError)
        return `groupingRequired`
      if (error instanceof IncludeOperatorRequiredError)
        return `includeRequired`
      return `other`
    }
  }

  // Includes beside a grouped select are outside this law; an include joins
  // only the ungrouped, aggregate-free shape.
  const cases = ([`none`, `bare`, `groupKeys`] as const).flatMap((groupBy) =>
    ([`none`, `built`, `stripped`] as const).flatMap((agg) =>
      (groupBy === `none` && agg === `none`
        ? ([`none`, `built`, `stripped`] as const)
        : ([`none`] as const)
      ).map((inc) => ({ groupBy, agg, inc })),
    ),
  )

  // The narrow product, judged by `modelOutcome` and the identity law.
  function runOperatorCodeOutcomes(): void {
    const results = cases.map(({ groupBy, agg, inc }) => {
      const ir = buildIR(groupBy, agg, inc)
      const label = `${groupBy} groupBy, ${agg} aggregate, ${inc} include`
      const outcome = modelOutcome(groupBy, agg, inc)
      expect(productionOutcome(ir), `${label}: compile outcome`).toBe(outcome)
      return { label, outcome, identity: getQueryIdentity(ir) }
    })
    for (const a of results)
      for (const b of results)
        if (a.outcome !== b.outcome)
          expect(a.identity, `${a.label} vs ${b.label}`).not.toBe(b.identity)
  }

  /**
   * The wide product: every way the query can hold operator code, each
   * present or missing. The compile outcome here is production's own: the
   * law relates two separate functions, identity and compilation, and the
   * aggregate-select oracle owns which error each shape throws. Several
   * errors may apply to one shape, so a hand model would have to pick one.
   * Each identity function a hook uses must satisfy the law: the IR
   * identity, and the prepared identity with a pool, which takes a shortcut
   * for a query that a pool can serve.
   */
  type Slot = `none` | `built` | `stripped`
  type Include =
    | `none`
    | `field`
    | `field-stripped`
    | `case`
    | `case-stripped`
    | `child-aggregate`
    | `child-aggregate-stripped`
  type Wide = {
    groupBy: GroupBy
    select: Slot
    having: Slot
    orderBy: Slot
    include: Include
    // An `eq` filter and no select make a query that a pool can serve.
    poolable: boolean
  }

  // A deep copy that leaves out operator code: aggregates lose their
  // grouping compiler, includes their runtime. Neither enters an include's
  // child query.
  function strip(node: any, field: `grouping` | `runtime`): any {
    if (Array.isArray(node)) return node.map((item) => strip(item, field))
    if (node === null || typeof node !== `object`) return node
    if (node instanceof IncludesSubquery)
      return field === `runtime` ? without(node, `runtime`) : node
    // A ref's binding is not an own enumerable field, so refs and values
    // stay as they are.
    if (node instanceof PropRef || node instanceof Value) return node
    const copy = Object.create(Object.getPrototypeOf(node))
    for (const [key, value] of Object.entries(node))
      copy[key] =
        key === `collection` || key === `query` ? value : strip(value, field)
    if (field === `grouping` && `grouping` in node && `args` in node)
      copy.grouping = undefined
    return copy
  }

  function buildWide(w: Wide): QueryIR {
    const keys = ({ user }: any) => user.teamId
    const child = (user: any, aggregate: boolean) =>
      include(
        new Query()
          .from({ post: postsCollection })
          .where(({ post }) => eq(post.userId, user.id))
          .select(({ post }) =>
            aggregate ? { n: count(post.id) } : { id: post.id },
          ),
      )
    let query: any = new Query().from({ user: usersCollection })
    if (w.poolable) query = query.where(({ user }: any) => eq(user.teamId, `a`))
    if (w.groupBy === `bare`) query = query.groupBy(keys)
    if (w.groupBy === `groupKeys`) query = query.groupBy(groupKeys(keys))
    if (!w.poolable)
      query = query.select(({ user }: any) => ({
        // One implicit group selects only its aggregate.
        ...(w.groupBy !== `none`
          ? { teamId: user.teamId }
          : w.select === `none`
            ? { id: user.id }
            : {}),
        ...(w.select === `none` ? {} : { n: count(user.id) }),
        ...(w.include === `none`
          ? {}
          : {
              posts: w.include.startsWith(`case`)
                ? caseWhen(
                    eq(user.id, 1),
                    child(user, false),
                    child(user, false),
                  )
                : child(user, w.include.startsWith(`child-aggregate`)),
            }),
      }))
    if (w.having !== `none`)
      query = query.having(({ user }: any) => eq(count(user.id), 2))
    if (w.orderBy !== `none`)
      query = query.orderBy(({ user }: any) => count(user.id))
    const ir = getQueryIR(query)
    const select = ir.select && ({ ...ir.select } as Record<string, any>)
    if (select && w.select === `stripped`)
      select.n = strip(select.n, `grouping`)
    if (
      select &&
      (w.include === `field-stripped` || w.include === `case-stripped`)
    )
      select.posts = strip(select.posts, `runtime`)
    if (select && w.include === `child-aggregate-stripped`)
      select.posts = Object.assign(without(select.posts, `query`), {
        query: {
          ...select.posts.query,
          select: strip(select.posts.query.select, `grouping`),
        },
      })
    return {
      ...ir,
      ...(select ? { select } : {}),
      ...(w.having === `stripped`
        ? { having: strip(ir.having, `grouping`) }
        : {}),
      ...(w.orderBy === `stripped`
        ? { orderBy: strip(ir.orderBy, `grouping`) }
        : {}),
    }
  }

  function wideOutcome(ir: QueryIR): string {
    try {
      createLiveQueryCollection({ query: new BaseQueryBuilder(ir) as any })
      return `compiles`
    } catch (error) {
      return error instanceof Error ? error.constructor.name : `unknown`
    }
  }

  const slots = [`none`, `built`, `stripped`] as const
  const wideCases: Array<Wide> = []
  for (const groupBy of [`none`, `bare`, `groupKeys`] as const)
    for (const select of slots)
      for (const having of slots)
        for (const orderBy of slots)
          for (const inc of [
            `none`,
            `field`,
            `field-stripped`,
            `case`,
            `case-stripped`,
            `child-aggregate`,
            `child-aggregate-stripped`,
          ] as const)
            for (const poolable of [false, true])
              // A query without a select holds no select aggregate or include;
              // an include sits beside no aggregate or grouping, where it
              // could not compile anyway.
              if (
                (!poolable || (select === `none` && inc === `none`)) &&
                (inc === `none` || (groupBy === `none` && select === `none`))
              )
                wideCases.push({
                  groupBy,
                  select,
                  having,
                  orderBy,
                  include: inc,
                  poolable,
                })

  // The wide product, judged by `expectIdentitySharingMatchesOutcome`.
  function runWideOperatorCodeProduct(): void {
    const identities = {
      ir: (ir: QueryIR) => getQueryIdentity(ir),
      pooled: (ir: QueryIR) =>
        JSON.stringify(
          getPreparedLiveQueryIdentity(
            new BaseQueryBuilder(ir),
            pooledLiveQueries,
          ),
        ),
    }
    const built = wideCases.map((w) => {
      const ir = buildWide(w)
      return { label: JSON.stringify(w), ir, outcome: wideOutcome(ir) }
    })
    // The product must reach each outcome the law separates.
    const outcomes = new Set(built.map(({ outcome }) => outcome))
    for (const expected of [
      `compiles`,
      `GroupingOperatorRequiredError`,
      `IncludeOperatorRequiredError`,
    ])
      expect(outcomes, `reaches ${expected}`).toContain(expected)
    expectIdentitySharingMatchesOutcome(built, identities)
  }

  const operatorCodeLaw = {
    statement: `Queries whose operator code changes the compile outcome have distinct identities, for the IR identity and for the prepared identity with a pool.`,
    authority: `The output-sensitive identity law stated above.`,
  }
  oracleProperty({
    id: `ir-identity.operator-code-outcome`,
    law: {
      ...operatorCodeLaw,
      limits: `The groupBy, aggregate, and include product with the independent compile-outcome model.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: [
      `keeps queries whose operator code changes the compile outcome distinct`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`operator-code identity`, plan, observe, () =>
        runOperatorCodeOutcomes(),
      ),
    check: forwardAssertionJudgment,
  })
  oracleProperty({
    id: `ir-identity.operator-code-wide`,
    law: {
      ...operatorCodeLaw,
      limits: `The wide product of operator-code slots, each present or missing, with production's own compile outcome.`,
    },
    owns: [
      'src/collection/index.ts',
      'src/live-query-options.ts#getPreparedLiveQueryIdentity',
      'src/query/compiler/evaluators.ts#compileExpression',
      'src/query/ir-stable-identity.ts#getLoadSubsetDemandKey',
      'src/query/ir-stable-identity.ts#getQueryIdentity',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/live/includes-runtime.ts',
      'src/query/pooled-live-query.ts',
    ],
    histories: [
      `keeps every operator-code variant with a different compile outcome distinct`,
    ],
    label: (name) => name,
    resolve: (name) => ({ name }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`operator-code identity`, plan, observe, () =>
        runWideOperatorCodeProduct(),
      ),
    check: forwardAssertionJudgment,
  })
})
