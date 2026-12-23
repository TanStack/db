// @vitest-environment node
/**
 * # Boolean arity at the SQLite persistence boundary
 *
 * This oracle owns which rows a SQLite subset read returns for AND/OR
 * predicates of every arity, and the raw rows it reads to get them, checked
 * when `loadSubset` returns. It owns
 * `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset`.
 *
 * ```ts
 * adapter.loadSubset(target, { where: and() })      // → every row: empty AND is true
 * adapter.loadSubset(target, { where: or() })       // → no row: empty OR is false
 * adapter.loadSubset(target, { where: and(a, b) })  // → the rows the three-valued law selects; only strict true/false operands decide
 * adapter.loadSubset(target, { where: selective })  // → SQL WHERE returns exactly the selected raw rows, when SQL supports it
 * adapter.loadSubset(target, { where: received })   // → the same rows before any authoring builder runs on the receiver
 * ```
 *
 * Contract: at `loadSubset` return, public rows refine the current core
 * evaluator's three-valued AND/OR law: empty AND is true, empty OR is false,
 * and only strict `true`/`false` operands determine a branch. Issue #1994
 * also requires sound SQL prefilters to reduce selective reads before SQLite
 * returns stored rows for deserialization. Empty AND must emit
 * a true SQL predicate; unsupported children may admit a sound candidate
 * prefilter, while the row evaluator decides the public result.
 * Open #506 proposes a conflicting future empty-OR API; this oracle follows
 * the current evaluator until the product contract changes across both layers.
 *
 * Reference: `valueOf` computes atom values from private fixture records and
 * folds an independent truth table. It does not call the core evaluator or
 * SQLite compiler. `canPush` describes this oracle's deliberately small
 * known-boolean domain, not production's support classifier.
 *
 * Grammar: AND/OR roots have 0..3 children; a child is one of twenty-one atoms or
 * a nested AND/OR of 0..3 atoms. The bounded matrix exhausts all atom pairs
 * for root arity 0..2 and samples triples and nested forms. Removing operator
 * choice loses empty true/false; removing arity 0 loses both identities;
 * removing arity 1 loses selective unary work; removing nonboolean atoms
 * loses SQL under-selection; removing unsupported atoms loses fallback; and
 * removing nesting loses inner empty-OR work. Unicode LIKE/ILIKE, tagged
 * NaN ordering, lone-surrogate equality, and null-vs-missing under NOT
 * challenge SQL equivalence. Fixed mixed AND cases cover child order,
 * nesting, an unsafe OR sibling, and final rejection of an indexed candidate.
 * A fixed 50,582-string-ID OR scope checks that both indexed branches retain
 * SQL candidate filtering with two bindings. Lone-surrogate, NUL, and paired
 * surrogate IDs challenge the JSON boundary used by that large scope.
 * Arity 3 is the upper marginal.
 * Malformed `caseWhen()` with no result arm is excluded because core rejects it.
 * Fixed-seed and unseeded generated campaigns use the same grammar, driver,
 * refinement check, and budget. The seed/path environment variables below
 * replay a reduced failure directly.
 *
 * Driver/checkpoint: the real adapter runs against `node:sqlite`; a counting
 * driver records the SQL and raw row count of each Collection SELECT. At
 * `loadSubset` return, public keys must match the reference. SQL-supported
 * selective predicates in this safe fixture must have `WHERE` and return
 * exactly the selected raw rows. Other predicates may read extra candidates,
 * but every public match must cross the SQL boundary.
 * A cursor witness checks both receiving SELECTs, and a removed-WHERE mutant
 * proves the work check fails even when final public keys remain correct.
 * The large string scope checks both named indexes in its SQLite query plan.
 * A bounded string-IN work witness counts literal quoting at the compiler
 * boundary. Bound list values require no SQL literal construction, including
 * construction discarded before the receiving SELECT. Sizes 0, 1, 32 and 1,025
 * separate the empty branch, ordinary lists and lists beyond the binding cap.
 * This work observation does not assert a latency or total-allocation bound.
 *
 * Limits: simple rows, one SQLite process, ordinary loads and one cursor
 * composition. No native host, OPFS worker, multi-process WAL, ordering
 * comparator, typed bigint/date expression, index-expression, arbitrary
 * depth beyond the fixed 80-level work witness, or unbounded arity claim.
 * Raw-row work and the one named-index plan are not elapsed-time assertions.
 */
import { fc } from '@fast-check/vitest'
import { expect, vi } from 'vitest'
import { IR } from '@tanstack/db'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-config'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import { SQLiteCorePersistenceAdapter } from '../src'
import { CountingDriver } from './sqlite-boolean-arity-support'
import type { Read } from './sqlite-boolean-arity-support'
import type { TransportedLoadSubsetOptions } from '../src'

type Atom =
  | 'first'
  | 'last'
  | 'true'
  | 'false'
  | 'unknown'
  | 'word'
  | 'one'
  | 'text-ref'
  | 'unsupported-function'
  | 'unsupported-path'
  | 'in-empty'
  | 'like-prefix'
  | 'ilike-unicode-exact'
  | 'ilike-unicode-prefix'
  | 'ilike-ascii-prefix'
  | 'gt-positive'
  | 'eq-paired-surrogate'
  | 'eq-lone-surrogate'
  | 'not-is-undefined'
  | 'not-is-null'
  | 'like-emoji-two'
type Model =
  | { kind: 'atom'; atom: Atom }
  | {
      kind: 'and' | 'or'
      children: Array<Model>
    }
type Row = {
  id: string
  'meta-field': string
  name: string
  n: number
  x?: null
}
type Failure = {
  law: 'public' | 'work' | 'compile' | 'candidate'
  checkpoint: 'loadSubset-return'
  model: Model
  expected: Array<string>
  actual: Array<string>
  read: Read
}

const fixture: Array<Row> = Array.from({ length: 20 }, (_, index) => ({
  id: `row-${index + 1}`,
  'meta-field': index === 0 ? 'yes' : 'no',
  name: ['Ä', 'Äland', 'Alpha', '😀', '\uD800'][index] ?? 'other',
  n: index === 0 ? Number.NaN : index - 1,
  ...(index === 0 ? { x: null } : {}),
}))
const atoms: Array<Atom> = [
  'first',
  'last',
  'true',
  'false',
  'unknown',
  'word',
  'one',
  'text-ref',
  'unsupported-function',
  'unsupported-path',
  'in-empty',
  'like-prefix',
  'ilike-unicode-exact',
  'ilike-unicode-prefix',
  'ilike-ascii-prefix',
  'gt-positive',
  'eq-paired-surrogate',
  'eq-lone-surrogate',
  'not-is-undefined',
  'not-is-null',
  'like-emoji-two',
]
const atom = (name: Atom): Model => ({ kind: 'atom', atom: name })
const op = (kind: 'and' | 'or', ...children: Array<Model>): Model => ({
  kind,
  children,
})

function valueOf(model: Model, row: Row): unknown {
  if (model.kind === 'atom') {
    switch (model.atom) {
      case 'first':
      case 'unsupported-function':
      case 'unsupported-path':
        return row.id === 'row-1'
      case 'last':
        return row.id === 'row-20'
      case 'true':
        return true
      case 'false':
      case 'in-empty':
        return false
      case 'unknown':
        return null
      case 'word':
        return 'x'
      case 'one':
        return 1
      case 'text-ref':
        return row['meta-field']
      case 'like-prefix':
        return row.id.startsWith('row-1')
      case 'ilike-unicode-exact':
        return row.id === 'row-1'
      case 'ilike-unicode-prefix':
        return row.id === 'row-1' || row.id === 'row-2'
      case 'ilike-ascii-prefix':
        return row.id === 'row-3'
      case 'gt-positive':
        return Number.isNaN(row.n) || row.n > 0
      case 'eq-paired-surrogate':
        return row.name === '😀'
      case 'eq-lone-surrogate':
        return row.name === '\uD800'
      case 'not-is-undefined':
        return row.x !== undefined
      case 'not-is-null':
        return row.x !== null
      case 'like-emoji-two':
        return row.id === 'row-4'
    }
  }
  const values = model.children.map((child) => valueOf(child, row))
  if (model.kind === 'and') {
    if (values.some((value) => value === false)) return false
    if (values.some((value) => value == null)) return null
    return true
  }
  if (values.some((value) => value === true)) return true
  if (values.some((value) => value == null)) return null
  return false
}

function expectedKeys(model: Model): Array<string> {
  return fixture
    .filter((row) => valueOf(model, row) === true)
    .map((row) => row.id)
    .sort()
}

function canPush(model: Model): boolean {
  if (model.kind === 'atom') {
    return ![
      'word',
      'one',
      'text-ref',
      'unsupported-function',
      'unsupported-path',
      'ilike-unicode-exact',
      'ilike-unicode-prefix',
      'ilike-ascii-prefix',
      'gt-positive',
      'not-is-undefined',
      'not-is-null',
      'like-emoji-two',
    ].includes(model.atom)
  }
  return model.children.every(canPush)
}

function toIR(model: Model, received = false): IR.BasicExpression {
  const func = (name: string, args: Array<IR.BasicExpression>): IR.Func =>
    received
      ? ({ type: 'func', name, args } as IR.Func)
      : new IR.Func(name, args)
  if (model.kind === 'atom') {
    const first = () =>
      func('eq', [new IR.PropRef(['id']), new IR.Value('row-1')])
    switch (model.atom) {
      case 'first':
        return first()
      case 'last':
        return func('eq', [new IR.PropRef(['id']), new IR.Value('row-20')])
      case 'true':
        return new IR.Value(true)
      case 'false':
        return new IR.Value(false)
      case 'unknown':
        return new IR.Value(null)
      case 'word':
        return new IR.Value('x')
      case 'one':
        return new IR.Value(1)
      case 'text-ref':
        return new IR.PropRef(['meta-field'])
      case 'unsupported-function':
        return func('caseWhen', [
          first(),
          new IR.Value(true),
          new IR.Value(false),
        ])
      case 'unsupported-path':
        return func('eq', [new IR.PropRef(['meta-field']), new IR.Value('yes')])
      case 'in-empty':
        return func('in', [new IR.PropRef(['id']), new IR.Value([])])
      case 'like-prefix':
        return func('like', [new IR.PropRef(['id']), new IR.Value('row-1%')])
      case 'ilike-unicode-exact':
        return func('ilike', [new IR.PropRef(['name']), new IR.Value('ä')])
      case 'ilike-unicode-prefix':
        return func('ilike', [new IR.PropRef(['name']), new IR.Value('ä%')])
      case 'ilike-ascii-prefix':
        return func('ilike', [new IR.PropRef(['name']), new IR.Value('al%')])
      case 'gt-positive':
        return func('gt', [new IR.PropRef(['n']), new IR.Value(0)])
      case 'eq-paired-surrogate':
        return func('eq', [new IR.PropRef(['name']), new IR.Value('😀')])
      case 'eq-lone-surrogate':
        return func('eq', [new IR.PropRef(['name']), new IR.Value('\uD800')])
      case 'not-is-undefined':
        return func('not', [func('isUndefined', [new IR.PropRef(['x'])])])
      case 'not-is-null':
        return func('not', [func('isNull', [new IR.PropRef(['x'])])])
      case 'like-emoji-two':
        return func('like', [new IR.PropRef(['name']), new IR.Value('__')])
    }
  }
  return func(
    model.kind,
    model.children.map((child) => toIR(child, received)),
  )
}

function matrix(): Array<Model> {
  const cases: Array<Model> = [
    op('and', atom('first')),
    op('or', atom('first')),
    op('and'),
    op('or'),
    op('and', atom('unsupported-function')),
    op('or', atom('unsupported-path')),
    op('and', atom('in-empty')),
    op('and', op('or', atom('first'))),
  ]
  for (const kind of ['and', 'or'] as const) {
    cases.push(op(kind))
    for (const name of atoms) cases.push(op(kind, atom(name)))
    for (const left of atoms)
      for (const right of atoms) {
        cases.push(op(kind, atom(left), atom(right)))
      }
    for (const name of [
      'first',
      'false',
      'word',
      'unsupported-function',
      'in-empty',
    ] as const) {
      cases.push(op(kind, atom(name), atom('true'), atom('last')))
    }
    for (const childKind of ['and', 'or'] as const) {
      for (const name of [
        'first',
        'word',
        'unsupported-function',
        'unsupported-path',
      ] as const) {
        cases.push(op(kind, op(childKind, atom(name))))
      }
    }
  }
  return cases
}

const atomArb = fc.constantFrom(...atoms).map(atom)
const nestedArb = fc.record({
  kind: fc.constantFrom('and' as const, 'or' as const),
  children: fc.array(atomArb, { minLength: 0, maxLength: 3 }),
})
const modelArb = fc.record({
  kind: fc.constantFrom('and' as const, 'or' as const),
  children: fc.array(fc.oneof(atomArb, nestedArb), {
    minLength: 0,
    maxLength: 3,
  }),
})

function brief(failure: Failure | undefined) {
  if (!failure) return undefined
  return {
    law: failure.law,
    checkpoint: failure.checkpoint,
    model: failure.model,
    expectedCount: failure.expected.length,
    actualCount: failure.actual.length,
    rawRows: failure.read.rawRows,
    hasWhere: failure.read.sql.includes(' WHERE '),
  }
}

// A path replay of this property runs its random campaign only. A seed without
// a path reseeds that campaign.

async function judgeBooleanHistory(history: Model | undefined) {
  const driver = new CountingDriver()
  const adapter = new SQLiteCorePersistenceAdapter({ driver })

  async function check(model: Model): Promise<Array<Failure>> {
    driver.reads = []
    const result = await adapter.loadSubset(
      { kind: `eager`, collectionId: 'boolean-arity' },
      {
        where: toIR(model),
      },
    )
    const actual = result.map((row) => String(row.key)).sort()
    const expected = expectedKeys(model)
    const read = driver.reads[0]
    if (driver.reads.length !== 1 || !read) {
      throw new Error(
        `ordinary load must make one Collection SELECT; got ${driver.reads.length}`,
      )
    }
    const fail = (law: Failure['law']): Failure => ({
      law,
      checkpoint: 'loadSubset-return',
      model,
      expected,
      actual,
      read,
    })
    const failures: Array<Failure> = []
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      failures.push(fail('public'))
    if (
      canPush(model) &&
      expected.length < fixture.length &&
      (!read.sql.includes(' WHERE ') || read.rawRows !== expected.length)
    ) {
      failures.push(fail('work'))
    }
    if (
      model.kind === 'and' &&
      model.children.length === 0 &&
      (!read.sql.includes(' WHERE ') || read.parameters !== 0)
    ) {
      failures.push(fail('compile'))
    }
    if (read.rawRows < expected.length || read.rawRows > fixture.length)
      failures.push(fail('candidate'))
    return failures
  }

  async function runOracle(): Promise<void> {
    await adapter.applyCommittedTx(
      { kind: `eager`, collectionId: 'boolean-arity' },
      {
        txId: 'seed',
        term: 1,
        seq: 1,
        rowVersion: 1,
        mutations: fixture.map((row) => ({
          type: 'insert' as const,
          key: row.id,
          value: structuredClone(row),
        })),
      },
    )
    if (history !== undefined) {
      await oracleAssertion('existing comparison at 452', async () =>
        expect(await check(history)).toEqual([]),
      )
      return
    }
    driver.reads = []
    const baseline = await adapter.loadSubset(
      { kind: `eager`, collectionId: 'boolean-arity' },
      {},
    )
    oracleAssertion('existing comparison at 460', () =>
      expect(baseline).toHaveLength(fixture.length),
    )
    oracleAssertion('existing comparison at 461', () =>
      expect(driver.reads).toHaveLength(1),
    )
    oracleAssertion('existing comparison at 462', () =>
      expect(driver.reads[0]?.rawRows).toBe(fixture.length),
    )
    oracleAssertion('existing comparison at 463', () =>
      expect(driver.reads[0]?.sql).not.toContain(' WHERE '),
    )

    const failures: Array<Failure> = []
    for (const model of matrix()) failures.push(...(await check(model)))
    driver.reads = []
    const emptyIn = await adapter.loadSubset(
      { kind: `eager`, collectionId: 'boolean-arity' },
      {
        where: toIR(atom('in-empty')),
      },
    )
    oracleAssertion('existing comparison at 474', () =>
      expect(emptyIn).toHaveLength(0),
    )
    oracleAssertion('existing comparison at 475', () =>
      expect(driver.reads).toHaveLength(1),
    )
    oracleAssertion('existing comparison at 476', () =>
      expect(driver.reads[0]?.rawRows).toBe(0),
    )
    oracleAssertion('existing comparison at 477', () =>
      expect(driver.reads[0]?.sql).toContain(' WHERE '),
    )

    // The cursor receiver forms two new AND nodes around the base predicate.
    // A root-only arity repair would leave this nested empty-OR work unbounded.
    driver.reads = []
    const cursorRows = await adapter.loadSubset(
      { kind: `eager`, collectionId: 'boolean-arity' },
      {
        where: toIR(op('or')),
        orderBy: [
          {
            expression: new IR.PropRef(['id']),
            compareOptions: { direction: 'asc', nulls: 'last' },
          },
        ],
        limit: 2,
        cursor: {
          whereCurrent: toIR(atom('first')),
          whereFrom: new IR.Func('gt', [
            new IR.PropRef(['id']),
            new IR.Value('row-1'),
          ]),
        },
      },
    )
    const cursorReads = driver.reads.slice()
    const cursorWorkFailed =
      cursorRows.length !== 0 ||
      cursorReads.length !== 2 ||
      cursorReads.some(
        (read) => !read.sql.includes(' WHERE ') || read.rawRows !== 0,
      )

    const directFailures: Array<Failure> = []
    for (const name of [
      'ilike-unicode-exact',
      'ilike-unicode-prefix',
      'ilike-ascii-prefix',
      'gt-positive',
      'eq-lone-surrogate',
      'not-is-undefined',
      'not-is-null',
      'like-emoji-two',
    ] as const) {
      directFailures.push(...(await check(atom(name))))
    }

    await oracleAssertion('existing comparison at 524', async () =>
      expect(await check(op('and', atom('unsupported-function')))).toEqual([]),
    )
    await oracleAssertion('existing comparison at 525', async () =>
      expect(await check(op('or', atom('unsupported-path')))).toEqual([]),
    )

    const mixedAnd = op('and', atom('first'), atom('gt-positive'))
    async function observeMixedAnd(model: Model = mixedAnd) {
      driver.reads = []
      const rows = await adapter.loadSubset(
        { kind: `eager`, collectionId: 'boolean-arity' },
        {
          where: toIR(model),
        },
      )
      return {
        keys: rows.map((row) => String(row.key)).sort(),
        read: driver.reads[0],
      }
    }
    const mixed = await observeMixedAnd()
    oracleAssertion('existing comparison at 542', () =>
      expect(mixed.keys).toEqual(['row-1']),
    ) // NaN compares above zero in core.
    oracleAssertion('existing comparison at 543', () =>
      expect(mixed.read?.sql).toContain(' WHERE '),
    )
    oracleAssertion('existing comparison at 544', () =>
      expect(mixed.read?.rawRows).toBe(1),
    ) // Certified id equality is selective.

    for (const model of [
      op('and', atom('gt-positive'), atom('first')),
      op('and', op('and', atom('first'), atom('gt-positive'))),
      op(
        'and',
        atom('first'),
        op('or', atom('ilike-unicode-exact'), atom('false')),
      ),
      op('and', atom('first'), atom('not-is-null')),
    ]) {
      const observation = await observeMixedAnd(model)
      oracleAssertion('existing comparison at 557', () =>
        expect(observation.keys).toEqual(expectedKeys(model)),
      )
      oracleAssertion('existing comparison at 558', () =>
        expect(observation.read?.sql).toContain(' WHERE '),
      )
      oracleAssertion('existing comparison at 559', () =>
        expect(observation.read?.rawRows).toBe(1),
      )
    }

    driver.mutantDropWhere = true
    const droppedConjunct = await observeMixedAnd()
    driver.mutantDropWhere = false
    oracleAssertion('existing comparison at 565', () =>
      expect(droppedConjunct.keys).toEqual(mixed.keys),
    )
    oracleAssertion('existing comparison at 566', () =>
      expect(droppedConjunct.read?.rawRows).toBe(fixture.length),
    )
    oracleAssertion('existing comparison at 567', () =>
      expect(droppedConjunct.read?.rawRows).not.toBe(mixed.read?.rawRows),
    )

    // A legal nested predicate should require work proportional to its depth.
    // Reading each node's `args` is a deterministic proxy for compiler visits.
    let argumentReads = 0
    let nested: IR.BasicExpression = new IR.Value(true)
    const depth = 80
    for (let index = 0; index < depth; index++) {
      const child: IR.BasicExpression = nested
      const node: IR.Func = new IR.Func('and', [child])
      Object.defineProperty(node, 'args', {
        get() {
          argumentReads++
          return [child]
        },
      })
      nested = node
    }
    const nestedRows = await adapter.loadSubset(
      { kind: `eager`, collectionId: 'boolean-arity' },
      {
        where: nested,
      },
    )
    oracleAssertion('existing comparison at 591', () =>
      expect(nestedRows).toHaveLength(fixture.length),
    )
    oracleAssertion('existing comparison at 592', () =>
      expect(argumentReads).toBeLessThanOrEqual(depth * 10),
    )

    driver.mutantPushUnsafeOr = true
    const unsafeOr = await check(
      op('or', atom('ilike-unicode-exact'), atom('false')),
    )
    driver.mutantPushUnsafeOr = false
    oracleAssertion('existing comparison at 599', () =>
      expect(unsafeOr.map((failure) => failure.law)).toContain('public'),
    )
    oracleAssertion('existing comparison at 600', () =>
      expect(
        unsafeOr.find((failure) => failure.law === 'public')?.read.sql,
      ).toContain(' WHERE '),
    )

    driver.mutantUnaryValue = 'x'
    await oracleAssertion('existing comparison at 605', async () =>
      expect(
        (await check(op('and', atom('word')))).map((failure) => failure.law),
      ).toContain('public'),
    )
    driver.mutantUnaryValue = 1
    const blindOr = await check(op('or', atom('one')))
    driver.mutantUnaryValue = undefined
    driver.mutantDropWhere = true
    await oracleAssertion('existing comparison at 612', async () =>
      expect(
        (await check(op('and', atom('first'), atom('true')))).map(
          (failure) => failure.law,
        ),
      ).toContain('work'),
    )
    driver.mutantDropWhere = false

    if (failures.length || directFailures.length || cursorWorkFailed) {
      const count = (law: Failure['law']) =>
        failures.filter((failure) => failure.law === law).length
      throw new Error(
        `Boolean-arity oracle RED on current SQLite adapter: ` +
          JSON.stringify({
            cases: matrix().length,
            failures: {
              public: count('public'),
              work: count('work'),
              compile: count('compile'),
              candidate: count('candidate'),
            },
            examples: failures
              .filter((failure) =>
                ['public', 'work', 'compile'].includes(failure.law),
              )
              .slice(0, 5)
              .map(brief),
            direct: directFailures.map(brief),
            cursorWorkFailed,
            cursorReads,
            blindOrOutcome:
              blindOr.length === 0
                ? 'survived: JS post-filter removed SQL over-selection'
                : 'assertion failure',
          }),
      )
    }
  }

  let primary: unknown
  let failed = false
  try {
    await runOracle()
  } catch (error) {
    failed = true
    primary = error
  }

  let cleanupError: unknown
  let cleanupFailed = false
  try {
    driver.db.close()
  } catch (error) {
    cleanupFailed = true
    cleanupError = error
  }

  if (failed && cleanupFailed) {
    throw new AggregateError(
      [primary, cleanupError],
      'SQLite oracle and cleanup failed',
      { cause: primary },
    )
  }
  if (failed) throw primary
  if (cleanupFailed) throw cleanupError
}
// A follower sends structural function nodes. Use a fresh module context
// and the real SQLite receiver, with forced fallback and native candidates.
const coldPredicateKinds = [
  'gt-positive',
  'unsupported-function',
  'ilike-unicode-prefix',
] as const
const coldReceivers = ['sqlite', 'custom subset owner'] as const
const coldReceiverHistories = coldReceivers.flatMap((receiver) =>
  coldPredicateKinds.flatMap((kind) =>
    [
      atom(kind),
      op('and', atom('true'), atom(kind)),
      op('or', atom('first'), atom(kind)),
    ].map((predicate, shape) => ({
      receiver,
      state: `${receiver} ${kind}`,
      predicate,
      shape,
    })),
  ),
)

oracleProperty({
  id: 'sqlite-persistence.cold-received-predicate',
  law: {
    statement:
      'SQLite subset reads apply the same predicate before any authoring constructor or builder runs on the receiver.',
    authority: 'The SQLite subset loading and remote subset wire contracts.',
    limits:
      'Numeric comparison, conditional fallback and Unicode prefix fallback, alone and below AND or OR. Covers Node SQLite and a custom subset owner through the single-process coordinator transport projection.',
  },
  owns: ['src/sqlite-core-adapter.ts#loadSubset'],
  histories: {
    enumerated: coldReceiverHistories,
    states: [...new Set(coldReceiverHistories.map(({ state }) => state))],
  },
  model: ({ predicate }) => expectedKeys(predicate),
  async driver({ receiver, state, predicate }, observe) {
    vi.resetModules()
    const { SQLiteCorePersistenceAdapter: Adapter, SingleProcessCoordinator } =
      await import('../src')
    const where = JSON.parse(
      JSON.stringify(toIR(predicate, true)),
    ) as IR.BasicExpression
    observe('reach', state)
    if (receiver === 'custom subset owner') {
      const { compileSingleRowExpression } = await import('@tanstack/db')
      const coordinator = new SingleProcessCoordinator('cold-receiver')
      let keys: Array<string> = []
      const unregister = coordinator.registerRemoteSubsetOwner(
        'cold-boolean-arity',
        Object.assign(
          (options: TransportedLoadSubsetOptions) => {
            const matches = compileSingleRowExpression(
              options.where as IR.BasicExpression,
            )
            keys = fixture
              .filter((row) => matches(row) === true)
              .map(({ id }) => id)
              .sort()
          },
          { unloadSubset: () => {}, onError: () => {} },
        ),
      )
      try {
        await coordinator.requestEnsureRemoteSubset('cold-boolean-arity', {
          where,
        })
        observe('loadSubset-return', keys)
      } catch (error) {
        observe('loadSubset-return', String(error))
      } finally {
        unregister()
      }
      return
    }
    const driver = new CountingDriver()
    const adapter = new Adapter({ driver })
    const target = {
      kind: 'eager',
      collectionId: 'cold-boolean-arity',
    } as const
    try {
      await adapter.applyCommittedTx(target, {
        txId: 'seed',
        term: 1,
        seq: 1,
        rowVersion: 1,
        mutations: fixture.map((row) => ({
          type: 'insert',
          key: row.id,
          value: row,
        })),
      })
      try {
        const rows = await adapter.loadSubset(target, { where })
        observe('loadSubset-return', rows.map((row) => String(row.key)).sort())
      } catch (error) {
        observe('loadSubset-return', String(error))
      }
    } finally {
      driver.db.close()
    }
  },
  check(_history, trace, expected) {
    return (
      differs(
        'loadSubset-return',
        'received SQLite predicate',
        trace.find(({ checkpoint }) => checkpoint === 'loadSubset-return')
          ?.value,
        expected,
      ) ?? pass
    )
  },
})

oracleProperty({
  id: `sqlite-persistence.boolean-arity`,
  owns: ['src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset'],
  law: {
    statement: `The retained independent SQLite model judges the existing legal histories at every original observation checkpoint.`,
    authority: `The existing contract and authority stated beside this oracle's model.`,
    limits: `The existing bounded SQLite histories, production paths, and observations; no expanded coverage claim.`,
  },
  histories: { arbitrary: modelArb, runs: 150, fixedSeeds: [1994] },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`existing SQLite judgment`, plan, observe, () =>
      judgeBooleanHistory(plan.history),
    ),
  check: forwardAssertionJudgment,
})
oracleProperty({
  id: `sqlite-persistence.boolean-arity-fixed`,
  owns: ['src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset'],
  law: {
    statement: `The retained independent SQLite model judges the existing legal histories at every original observation checkpoint.`,
    authority: `The existing contract and authority stated beside this oracle's model.`,
    limits: `The existing bounded SQLite histories, production paths, and observations; no expanded coverage claim.`,
  },
  histories: [{}],
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(`existing SQLite judgment`, plan, observe, () =>
      judgeBooleanHistory(undefined),
    ),
  check: forwardAssertionJudgment,
  timeout: 120_000,
})
