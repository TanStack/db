// @vitest-environment node
import { fc } from '@fast-check/vitest'
import { IR } from '@tanstack/db'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-config'
import { SQLiteCorePersistenceAdapter } from '../src'
import { CountingDriver } from './sqlite-boolean-arity-support'

/**
 * This oracle owns the SQLite adapter's promise that a `loadSubset` WHERE
 * holding a literal SQLite cannot bind rejects before any Collection row is
 * read, checked where `loadSubset` settles. It owns
 * `SQLiteCorePersistenceAdapter.loadSubset` for that promise.
 *
 * ```ts
 * loadSubset(target, { where: eq(row.n, 2n ** 63n) })            // → rejects; no row read
 * loadSubset(target, { where: and(eq(row.id, 'x'), 2n ** 63n) })  // → rejects; no row read
 * loadSubset(target, { where: eq(row.a[0][1][2][3], new Date(NaN)) }) // → rejects; no row read
 * loadSubset(target, { where: eq(row.n, 2n ** 63n - 1n) })        // → returns
 * ```
 *
 * Why does `and(eq(row.id, 'x'), 2n ** 63n)` reject, when SQL could not use
 * the bare operand anyway and the in-memory evaluator could read every row
 * and answer? The SQL prefilter keeps only the parts it can lower soundly: a
 * bare operand, a reference, and a comparison under more than three numeric
 * path segments lower to nothing, so a prefilter built from those parts
 * alone never meets their literals. The promise is about the literal, not
 * about the part that lowers: wherever it sits, the adapter refuses it
 * before it reads.
 *
 * Two parts decide the answer. The binding range: SQLite stores an integer
 * in signed 64 bits, so a BigInt outside [-2^63, 2^63 - 1] has no binding,
 * and a Date binds as its ISO text, which an invalid Date lacks. The
 * position: a scalar comparison, a comparison under a deep numeric path, an
 * IN list, a bare operand of `and` or `or`, the whole WHERE, or any of these
 * under `not`.
 *
 * The unbindable-literal law: for every WHERE of ordinary loads built from
 * those positions, `loadSubset` rejects and issues no Collection SELECT when
 * any literal lies outside the binding range, and returns when every literal
 * lies inside it, the signed 64-bit edges and the extreme valid Dates among
 * them. A caller that breaks it either gets rows the store could never have
 * matched by its binding, or pays a full read before the rejection.
 *
 * The model reads only the literals of the generated WHERE: the range check
 * is arithmetic on the BigInt and on the Date's time value (ECMAScript keeps
 * a valid time within ±8.64e15 ms). The grammar draws WHERE trees two levels
 * deep from every position, BigInts at and one past both edges, small and far
 * beyond the range, and Dates valid, at the time-value edges, and invalid.
 * The driver runs the real adapter against `node:sqlite` with the counting
 * driver, and observes whether the call rejected and, when it did, how many
 * Collection SELECTs it started first, counted before SQLite prepares each
 * one, so a SELECT that SQLite refuses to bind still counts. Which rows an admitted WHERE returns is the
 * boolean-arity oracle's.
 *
 * Limits: ordinary loads only, without `orderBy`, a limit, or a cursor;
 * literals inside other functions (`coalesce`, `upper`, arithmetic) and
 * Temporal, binary and structured literals are not generated; the rejection
 * is judged by its occurrence, not by its error class or message.
 */

type Literal =
  { kind: `bigint`; value: bigint } | { kind: `date`; time: number }
type Field = `scalar` | `deep`
type Leaf =
  | { kind: `compare`; op: `eq` | `gt` | `in`; field: Field; literal: Literal }
  | { kind: `operand`; literal: Literal }
type Branch =
  | Leaf
  | { kind: `not`; of: Leaf }
  | { kind: `and` | `or`; children: Array<Leaf> }
type Predicate = Branch | { kind: `and` | `or`; children: Array<Branch> }
type History = { where: Predicate }

// The binding range. SQLite's INTEGER is a signed 64-bit integer; a Date
// binds as its ISO text, and only a time value within ±8.64e15 ms is a
// valid Date (ECMAScript TimeClip), so only those have one.
const minimum = -(2n ** 63n)
const maximum = 2n ** 63n - 1n
const maxTime = 8.64e15
function bindable(literal: Literal): boolean {
  return literal.kind === `bigint`
    ? literal.value >= minimum && literal.value <= maximum
    : Math.abs(literal.time) <= maxTime
}

function literalsOf(predicate: Predicate | Branch | Leaf): Array<Literal> {
  if (predicate.kind === `compare` || predicate.kind === `operand`)
    return [predicate.literal]
  if (predicate.kind === `not`) return literalsOf(predicate.of)
  return predicate.children.flatMap(literalsOf)
}

type Owed = { rejected: true; reads: 0 } | { rejected: false }
const lawName = `unbindable literal`

// The model: any literal outside the binding range rejects before a read.
function model({ where }: History): Owed {
  return literalsOf(where).every(bindable)
    ? { rejected: false }
    : { rejected: true, reads: 0 }
}

// The grammar: leaves at every position, under `not`, `and` and `or`, and a
// root `and` or `or` of those. BigInts at and one past both edges, small and
// far outside; Dates valid, at both time-value edges, one past them, and NaN.
const arbitraryLiteral: fc.Arbitrary<Literal> = fc.oneof(
  fc.record({
    kind: fc.constant(`bigint` as const),
    value: fc.oneof(
      fc.constantFrom(minimum - 1n, minimum, maximum, maximum + 1n),
      fc.bigInt({ min: -9n, max: 9n }),
      fc.bigInt({ min: maximum + 1n, max: 2n ** 80n }),
      fc.bigInt({ min: -(2n ** 80n), max: minimum - 1n }),
    ),
  }),
  fc.record({
    kind: fc.constant(`date` as const),
    time: fc.oneof(
      fc.constantFrom(-maxTime, maxTime, maxTime + 1, -maxTime - 1, Number.NaN),
      fc.integer({ min: -1e12, max: 1e12 }),
    ),
  }),
)
const arbitraryLeaf: fc.Arbitrary<Leaf> = fc.oneof(
  fc.record({
    kind: fc.constant(`compare` as const),
    op: fc.constantFrom(`eq` as const, `gt` as const, `in` as const),
    field: fc.constantFrom(`scalar` as const, `deep` as const),
    literal: arbitraryLiteral,
  }),
  fc.record({
    kind: fc.constant(`operand` as const),
    literal: arbitraryLiteral,
  }),
)
const junction = fc.constantFrom(`and` as const, `or` as const)
const arbitraryBranch: fc.Arbitrary<Branch> = fc.oneof(
  arbitraryLeaf,
  fc.record({ kind: fc.constant(`not` as const), of: arbitraryLeaf }),
  fc.record({
    kind: junction,
    children: fc.array(arbitraryLeaf, { maxLength: 3 }),
  }),
)
const arbitraryHistory: fc.Arbitrary<History> = fc.record({
  where: fc.oneof(
    arbitraryBranch,
    fc.record({
      kind: junction,
      children: fc.array(arbitraryBranch, { maxLength: 3 }),
    }),
  ),
})

// The WHERE as a caller builds it. `deep` reads four numeric path segments,
// one more than the SQL prefilter lowers.
const fieldPath = { scalar: [`n`], deep: [`a`, `0`, `1`, `2`, `3`] }
function literalValue(literal: Literal): unknown {
  return literal.kind === `bigint` ? literal.value : new Date(literal.time)
}
function toIR(predicate: Predicate | Branch | Leaf): IR.BasicExpression {
  if (predicate.kind === `operand`)
    return new IR.Value(literalValue(predicate.literal))
  if (predicate.kind === `compare`) {
    const value = literalValue(predicate.literal)
    return new IR.Func(predicate.op, [
      new IR.PropRef(fieldPath[predicate.field]),
      new IR.Value(predicate.op === `in` ? [1, value] : value),
    ])
  }
  if (predicate.kind === `not`) return new IR.Func(`not`, [toIR(predicate.of)])
  return new IR.Func(predicate.kind, predicate.children.map(toIR))
}

const states = {
  deep: `an unbindable literal under a deep numeric path`,
  operand: `an unbindable literal as a bare operand of and or or`,
  whole: `an unbindable literal as the whole WHERE`,
  scalar: `an unbindable literal in a scalar comparison`,
  list: `an unbindable literal in an IN list`,
  negated: `an unbindable literal under not`,
  invalidDate: `an invalid Date`,
  pastEdge: `a BigInt one past the signed 64-bit range`,
  edges: `every literal bindable, at the signed 64-bit edges`,
} as const

function reached({ where }: History): Array<string> {
  const found = new Set<string>()
  const visit = (
    node: Predicate | Branch | Leaf,
    parent: `root` | `not` | `junction`,
  ): void => {
    if (node.kind === `not`) return visit(node.of, `not`)
    if (`children` in node) {
      for (const child of node.children) visit(child, `junction`)
      return
    }
    if (bindable(node.literal)) return
    if (parent === `not`) found.add(states.negated)
    if (node.kind === `operand`)
      found.add(parent === `root` ? states.whole : states.operand)
    else if (node.op === `in`) found.add(states.list)
    else found.add(node.field === `deep` ? states.deep : states.scalar)
  }
  visit(where, `root`)
  const literals = literalsOf(where)
  if (literals.some((literal) => literal.kind === `date` && !bindable(literal)))
    found.add(states.invalidDate)
  if (
    literals.some(
      (literal) =>
        literal.kind === `bigint` &&
        (literal.value === maximum + 1n || literal.value === minimum - 1n),
    )
  )
    found.add(states.pastEdge)
  if (
    literals.length > 0 &&
    literals.every(bindable) &&
    literals.some(
      (literal) =>
        literal.kind === `bigint` &&
        (literal.value === maximum || literal.value === minimum),
    )
  )
    found.add(states.edges)
  return [...found]
}

// A row for every field the grammar reads, so an admitted WHERE has rows to
// judge.
const rows = [
  { id: `x`, n: 1, a: [[0, [0, 0, [0, 0, 0, 7]]]] },
  { id: `y`, n: 2, a: [] },
]

// `selectFirst` is a calibration's wrong adapter: it sends a Collection
// SELECT before the adapter judges the literal. The SELECT prepares, so
// SQLite rejects it at binding (`BigInt value is too large to bind`).
async function driver(
  { where }: History,
  observe: (checkpoint: string, value: unknown) => void,
  selectFirst = false,
) {
  const counting = new CountingDriver()
  // The database closes even when seeding fails; a seeding error fails the
  // history instead of counting as a rejected load.
  try {
    const adapter = new SQLiteCorePersistenceAdapter({ driver: counting })
    const target = { kind: `eager`, collectionId: `unbindable` } as const
    await adapter.applyCommittedTx(target, {
      txId: `seed`,
      term: 1,
      seq: 1,
      rowVersion: 1,
      mutations: rows.map((row) => ({
        type: `insert` as const,
        key: row.id,
        value: structuredClone(row),
      })),
    })
    // Collection SELECTs are counted as they start, so one that SQLite itself
    // rejects (a BigInt it cannot bind) counts as a read the call attempted.
    counting.selects = 0
    try {
      if (selectFirst)
        await counting.query(
          `SELECT key, value, metadata, row_version FROM (SELECT 1 AS key, 1 AS value, 1 AS metadata, 1 AS row_version) WHERE key = ?`,
          [-(2n ** 63n) - 1n],
        )
      await adapter.loadSubset(target, { where: toIR(where) })
      observe(`loaded`, { rejected: false })
    } catch {
      observe(`loaded`, { rejected: true, reads: counting.selects })
    }
  } finally {
    counting.db.close()
  }
}

const leaf = (
  field: Field,
  literal: Literal,
  op: `eq` | `gt` | `in` = `eq`,
): Leaf => ({ kind: `compare`, op, field, literal })
const big = (value: bigint): Literal => ({ kind: `bigint`, value })
const scalarMatch = leaf(`scalar`, big(1n))
const loaded =
  (value: unknown) =>
  (trace: ReadonlyArray<{ checkpoint: string; value: unknown }>) =>
    trace.map((entry) =>
      entry.checkpoint === `loaded` ? { ...entry, value } : entry,
    )

oracleProperty({
  id: `sqlite-persistence.unbindable-literal`,
  law: {
    statement: `For every loadSubset WHERE of an ordinary load built from scalar comparisons, comparisons under more than three numeric path segments, IN lists, bare operands of and or or, a bare literal WHERE, and these under not, loadSubset rejects and issues no Collection SELECT when any literal is a BigInt outside the signed 64-bit range or an invalid Date, and returns when every literal binds, the signed 64-bit edges and the extreme valid Dates among them.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: a literal that SQLite cannot bind rejects the read before any row is read, wherever it sits in the WHERE; an invalid argument is a contract breach, and it throws (AGENTS.md, "Code Weight and Fail-Fast Design"). The rule first shipped in #1997, merged by Kyle Mathews (GitHub KyleAMathews) on 2026-10-05 ("fix: validate SQLite predicate bindings before fallback"): compile the whole predicate even when SQL cannot safely prefilter it, so that invalid bindings reject before the in-memory fallback reads rows. SQLite's INTEGER is signed 64-bit (SQLiteBigIntOutOfRangeError, src/errors.ts); a Date binds as its ISO text, which ECMAScript gives only a valid Date.`,
    limits: `Ordinary loads only: no orderBy, limit, offset or cursor. Literals inside other functions (coalesce, upper, arithmetic) and Temporal, binary and structured literals are not generated. The rejection is judged by its occurrence and the SELECT count before it, not by its error class or message. The rows an admitted WHERE returns are the boolean-arity oracle's.`,
  },
  owns: [`src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset`],
  histories: {
    arbitrary: arbitraryHistory,
    runs: 100,
    fixedSeeds: [25500002],
    states: Object.values(states),
    constructed: [
      {
        name: `2^63 under a deep numeric path beside a scalar match`,
        enters: [states.deep, states.pastEdge],
        build: (): History => ({
          where: {
            kind: `and`,
            children: [scalarMatch, leaf(`deep`, big(maximum + 1n))],
          },
        }),
      },
      {
        name: `2^70 as a bare operand of and`,
        enters: [states.operand],
        build: (): History => ({
          where: {
            kind: `and`,
            children: [
              scalarMatch,
              { kind: `operand`, literal: big(2n ** 70n) },
            ],
          },
        }),
      },
      {
        name: `an invalid Date as the whole WHERE`,
        enters: [states.whole, states.invalidDate],
        build: (): History => ({
          where: {
            kind: `operand`,
            literal: { kind: `date`, time: Number.NaN },
          },
        }),
      },
      {
        name: `-2^63 - 1 in a scalar comparison`,
        enters: [states.scalar, states.pastEdge],
        build: (): History => ({
          where: leaf(`scalar`, big(minimum - 1n), `gt`),
        }),
      },
      {
        name: `2^63 in an IN list`,
        enters: [states.list, states.pastEdge],
        build: (): History => ({
          where: leaf(`scalar`, big(maximum + 1n), `in`),
        }),
      },
      {
        name: `a Date past the time-value edge under not`,
        enters: [states.negated, states.invalidDate],
        build: (): History => ({
          where: {
            kind: `not`,
            of: leaf(`deep`, { kind: `date`, time: maxTime + 1 }),
          },
        }),
      },
      {
        name: `both signed 64-bit edges and the latest valid Date`,
        enters: [states.edges],
        build: (): History => ({
          where: {
            kind: `or`,
            children: [
              leaf(`scalar`, big(maximum)),
              leaf(`deep`, big(minimum), `in`),
              { kind: `operand`, literal: { kind: `date`, time: maxTime } },
            ],
          },
        }),
      },
    ],
  },
  model,
  reached,
  driver,
  // The settled call must match the model: rejected with no SELECT before
  // it, or returned.
  check: (_history, trace, owed) =>
    differs(
      `loaded`,
      lawName,
      trace.find((entry) => entry.checkpoint === `loaded`)?.value,
      owed,
    ) ?? pass,
  calibrations: [
    {
      name: `reads rows before it rejects`,
      law: lawName,
      history: {
        constructed: `2^63 under a deep numeric path beside a scalar match`,
      },
      corrupt: loaded({ rejected: true, reads: 1 }),
    },
    {
      // SQLite refuses the SELECT, so the call rejects after one SELECT.
      name: `sends a SELECT that SQLite rejects`,
      law: lawName,
      history: { constructed: `-2^63 - 1 in a scalar comparison` },
      driver: (history, observe) => driver(history, observe, true),
    },
    {
      name: `returns rows for an unbindable bare operand`,
      law: lawName,
      history: { constructed: `2^70 as a bare operand of and` },
      corrupt: loaded({ rejected: false }),
    },
    {
      name: `rejects a literal at the signed 64-bit edge`,
      law: lawName,
      history: {
        constructed: `both signed 64-bit edges and the latest valid Date`,
      },
      corrupt: loaded({ rejected: true, reads: 0 }),
    },
  ],
})
