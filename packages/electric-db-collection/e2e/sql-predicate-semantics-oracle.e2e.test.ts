/**
 * This oracle owns `compileSQL`'s promise that the SQL and parameters it
 * emits for a predicate select, in real PostgreSQL, exactly the rows that
 * three-valued predicate semantics permit. It owns
 * `src/sql-compiler.ts#compileSQL`.
 *
 * ```ts
 * compileSQL({ where: gt(count, 1) })                    // → selects the rows with count above 1, never a row whose count is NULL
 * compileSQL({ where: not(eq(enabled, true)) })          // → selects the rows where enabled is false, not those where it is NULL
 * compileSQL({ where: or(gt(count, 1), isNull(count)) }) // → selects the rows with count above 1 and the rows whose count is NULL
 * ```
 *
 * Compiler contract inventory:
 *
 * | Contract                         | Focused owner             | Semantic owner |
 * | -------------------------------- | ------------------------- | -------------- |
 * | comparison operators and values  | sql-compiler.test.ts      | this suite     |
 * | Boolean grouping                 | sql-compiler.test.ts      | this suite     |
 * | IS NULL / SQL three-valued logic | sql-compiler.test.ts      | this suite     |
 * | parameter binding and quoting    | sql-compiler.test.ts      | this suite     |
 * | stable wire text and name mapping| sql-compiler.test.ts      | focused only   |
 * | unsupported expressions/errors   | sql-compiler.test.ts      | focused only   |
 *
 * This suite sends the compiler's emitted SQL and serialized parameters to
 * PostgreSQL, then compares selected IDs with a separately specified finite
 * three-valued evaluator. The focused-only rows are intentionally not inferred
 * from semantic equality.
 */
import { fc } from '@fast-check/vitest'
import electricClientPackage from '@electric-sql/client/package.json'
import { IR } from '@tanstack/db'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
} from 'vitest'
import { makePgClient } from '../../db-collection-e2e/support/global-setup'
import { compileSQL } from '../src/sql-compiler'
import {
  isFixedOracleCampaign,
  isGeneratedOracleCampaign,
  oracleReplayRequested,
  oracleRuns,
} from '../../db/tests/oracle-config'
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  recordAssertionJudgment,
  rejectAt,
} from '../../db/tests/oracle-assertion-adapter'
import {
  checkExistingElectricComparison,
  existingElectricComparison,
} from '../tests/electric-property-oracle'
import type { Client } from 'pg'

type Row = {
  id: number
  count: number | null
  label: string | null
  enabled: boolean | null
}

type Column = `count` | `label` | `enabled`
type Comparable = number | string | boolean
type Comparison = `eq` | `gt` | `gte` | `lt` | `lte`
type Truth = boolean | null
type Predicate =
  | { type: `compare`; op: Comparison; column: Column; value: Comparable }
  | { type: `isNull`; column: Column }
  | { type: `not`; value: Predicate }
  | { type: `and`; left: Predicate; right: Predicate }
  | { type: `or`; left: Predicate; right: Predicate }
  | {
      type: `test`
      op: `eq` | `in` | `isNull`
      value: Predicate
      expected: boolean
      both: boolean
    }

const electricClientVersion = electricClientPackage.version

const integerComparison = fc.record({
  type: fc.constant(`compare` as const),
  op: fc.constantFrom<Comparison>(`eq`, `gt`, `gte`, `lt`, `lte`),
  column: fc.constant(`count` as const),
  value: fc.integer({ min: -2, max: 2 }),
})
const stringComparison = fc.record({
  type: fc.constant(`compare` as const),
  // Text ordering depends on the database collation; equality does not.
  op: fc.constant(`eq` as const),
  column: fc.constant(`label` as const),
  value: fc.constantFrom(``, `a`, `b`, `O'Reilly`, `"quoted"`),
})
const booleanComparison = fc.record({
  type: fc.constant(`compare` as const),
  op: fc.constant(`eq` as const),
  column: fc.constant(`enabled` as const),
  value: fc.boolean(),
})
const nullCheck = fc.record({
  type: fc.constant(`isNull` as const),
  column: fc.constantFrom<Column>(`count`, `label`, `enabled`),
})
const leaf = fc.oneof(
  integerComparison,
  stringComparison,
  booleanComparison,
  nullCheck,
)
const predicate: fc.Memo<Predicate> = fc.memo<Predicate>((depth) =>
  depth <= 1
    ? leaf
    : fc.oneof(
        leaf,
        fc.record({
          type: fc.constant(`not` as const),
          value: predicate(depth - 1),
        }),
        fc.record({
          type: fc.constant(`and` as const),
          left: predicate(depth - 1),
          right: predicate(depth - 1),
        }),
        fc.record({
          type: fc.constant(`or` as const),
          left: predicate(depth - 1),
          right: predicate(depth - 1),
        }),
        fc.record({
          type: fc.constant(`test` as const),
          op: fc.constantFrom(`eq` as const, `in` as const, `isNull` as const),
          value: predicate(depth - 1),
          expected: fc.boolean(),
          both: fc.boolean(),
        }),
      ),
)

const rows = fc.uniqueArray(
  fc.record({
    id: fc.integer({ min: 1, max: 20 }),
    count: fc.option(fc.integer({ min: -3, max: 3 }), { nil: null }),
    label: fc.option(fc.constantFrom(``, `a`, `b`, `O'Reilly`, `"quoted"`), {
      nil: null,
    }),
    enabled: fc.option(fc.boolean(), { nil: null }),
  }),
  { minLength: 1, maxLength: 12, selector: ({ id }) => id },
)

const requiredReach = [
  `predicate:and`,
  `predicate:or`,
  `predicate:not`,
  `predicate:isNull`,
  `context:eq`,
  `context:in`,
  `context:isNull`,
  `comparison:eq`,
  `comparison:gt`,
  `comparison:gte`,
  `comparison:lt`,
  `comparison:lte`,
  `column:label`,
  `column:enabled`,
  `literal:empty-string`,
  `literal:single-quote`,
  `literal:quoted-string`,
  `row:null-count`,
  `row:null-label`,
  `row:null-enabled`,
] as const

function recordPredicateReach(value: Predicate, reached: Set<string>): void {
  reached.add(`predicate:${value.type}`)
  if (value.type === `test`) {
    reached.add(`context:${value.op}`)
    recordPredicateReach(value.value, reached)
    return
  }
  if (value.type === `compare`) {
    reached.add(`comparison:${value.op}`)
    reached.add(`column:${value.column}`)
    if (value.value === ``) reached.add(`literal:empty-string`)
    if (value.value === `O'Reilly`) reached.add(`literal:single-quote`)
    if (value.value === `"quoted"`) reached.add(`literal:quoted-string`)
    return
  }
  if (value.type === `not`) {
    recordPredicateReach(value.value, reached)
    return
  }
  if (value.type === `and` || value.type === `or`) {
    recordPredicateReach(value.left, reached)
    recordPredicateReach(value.right, reached)
  }
}

function recordRowReach(world: Array<Row>, reached: Set<string>): void {
  for (const row of world) {
    if (row.count === null) reached.add(`row:null-count`)
    if (row.label === null) reached.add(`row:null-label`)
    if (row.enabled === null) reached.add(`row:null-enabled`)
  }
}

function toExpression(value: Predicate): IR.BasicExpression<boolean> {
  if (value.type === `test`) {
    const inner = toExpression(value.value)
    return new IR.Func(
      value.op,
      value.op === `isNull`
        ? [inner]
        : [
            inner,
            new IR.Value(
              value.op === `eq`
                ? value.expected
                : value.both
                  ? [true, false]
                  : [value.expected],
            ),
          ],
    )
  }
  if (value.type === `compare`) {
    return new IR.Func(value.op, [
      new IR.PropRef([value.column]),
      new IR.Value(value.value),
    ])
  }
  if (value.type === `isNull`) {
    return new IR.Func(`isNull`, [new IR.PropRef([value.column])])
  }
  if (value.type === `not`) {
    return new IR.Func(`not`, [toExpression(value.value)])
  }
  return new IR.Func(value.type, [
    toExpression(value.left),
    toExpression(value.right),
  ])
}

function negate(value: Truth): Truth {
  return value === null ? null : !value
}

function combine(type: `and` | `or`, left: Truth, right: Truth): Truth {
  if (type === `and`) {
    if (left === false || right === false) return false
    return left === true && right === true ? true : null
  }
  if (left === true || right === true) return true
  return left === false && right === false ? false : null
}

function evaluate(value: Predicate, row: Row): Truth {
  if (value.type === `test`) {
    const actual = evaluate(value.value, row)
    if (value.op === `isNull`) return actual === null
    if (actual === null) return null
    return value.op === `in` && value.both ? true : actual === value.expected
  }
  if (value.type === `isNull`) return row[value.column] === null
  if (value.type === `not`) return negate(evaluate(value.value, row))
  if (value.type === `and` || value.type === `or`) {
    return combine(
      value.type,
      evaluate(value.left, row),
      evaluate(value.right, row),
    )
  }
  const actual = row[value.column]
  if (actual === null) return null
  if (typeof actual !== typeof value.value) {
    throw new Error(`Generated a comparison across PostgreSQL type domains`)
  }
  if (value.op === `eq`) return actual === value.value
  if (value.op === `gt`) return actual > value.value
  if (value.op === `gte`) return actual >= value.value
  if (value.op === `lt`) return actual < value.value
  return actual <= value.value
}

describe(`Electric predicate compiler semantics`, () => {
  let client: Client
  let table: string
  let postgresVersion: string | undefined
  let executedCells = 0
  const reached = new Set<string>()

  beforeAll(async () => {
    client = makePgClient()
    await client.connect()
    await client.query(`SET search_path TO ${inject(`testSchema`)}`)
    table = `predicate_semantics_${Date.now().toString(16)}`
    await client.query(
      `CREATE TABLE "${table}" (
        id INTEGER PRIMARY KEY,
        count INTEGER,
        label TEXT,
        enabled BOOLEAN,
        roles TEXT[],
        integer_roles INTEGER[],
        required_role VARCHAR(16)
      )`,
    )
    const version = await client.query<{ server_version: string }>(
      `SHOW server_version`,
    )
    postgresVersion = version.rows[0]?.server_version
  })

  afterAll(async () => {
    await client.query(`DROP TABLE IF EXISTS "${table}"`)
    await client.end()
  })

  const examples: Array<[Array<Row>, Predicate]> = [
    ...([`eq`, `in`, `isNull`] as const).map((op): [Array<Row>, Predicate] => [
      [
        { id: 1, count: 4, label: null, enabled: true },
        { id: 2, count: 2, label: `a`, enabled: false },
        { id: 3, count: null, label: `O'Reilly`, enabled: null },
      ],
      {
        type: `test`,
        op,
        expected: true,
        both: true,
        value:
          op === `in`
            ? {
                type: `not`,
                value: {
                  type: `compare`,
                  op: `eq`,
                  column: `enabled`,
                  value: true,
                },
              }
            : { type: `compare`, op: `gt`, column: `count`, value: 3 },
      },
    ]),
    [
      [{ id: 1, count: 0, label: `O'Reilly`, enabled: null }],
      { type: `compare`, op: `eq`, column: `label`, value: `O'Reilly` },
    ],
  ]

  async function checkPostgresPredicate([world, generatedPredicate]: [
    Array<Row>,
    Predicate,
  ]): Promise<void> {
    recordRowReach(world, reached)
    recordPredicateReach(generatedPredicate, reached)
    await client.query(`TRUNCATE "${table}"`)
    for (const row of world) {
      await client.query(
        `INSERT INTO "${table}" (id, count, label, enabled) VALUES ($1, $2, $3, $4)`,
        [row.id, row.count, row.label, row.enabled],
      )
    }
    const compiled = compileSQL({
      where: toExpression(generatedPredicate),
    })
    const params = Object.entries(compiled.params ?? {})
      .sort(([left], [right]) => Number(left) - Number(right))
      .map(([, value]) => value)
    const result = await client.query<{ id: number }>(
      `SELECT id FROM "${table}" WHERE ${compiled.where} ORDER BY id`,
      params,
    )
    const expected = world
      .filter((row) => evaluate(generatedPredicate, row) === true)
      .map(({ id }) => id)
      .sort((left, right) => left - right)
    expect(result.rows.map(({ id }) => id)).toEqual(expected)
    executedCells++
  }

  beforeEach(async ({ task }) => {
    if (task.suite?.name !== `electric.sql-predicate-semantics`) return
    reached.clear()
    executedCells = 0
    if (oracleReplayRequested()) return
    if (!isFixedOracleCampaign(task.name)) return
    // The authored SQL fixtures exceed the random grammar's numeric bounds.
    // Keep them on the same PostgreSQL/model path before the fixed campaign,
    // without broadening or reweighting the existing arbitrary.
    for (const history of examples) await checkPostgresPredicate(history)
    executedCells = 0
  })
  afterEach(({ task }) => {
    if (
      task.suite?.name !== `electric.sql-predicate-semantics` ||
      task.result?.errors?.length ||
      oracleReplayRequested()
    )
      return
    if (!isGeneratedOracleCampaign(task.name)) return
    expect(executedCells).toBe(oracleRuns(50))
    // The original fixed seed owned this category census. The native API adds
    // a fresh campaign, whose inputs still receive the full SQL comparison.
    if (isFixedOracleCampaign(task.name))
      expect([...reached].sort()).toEqual(
        expect.arrayContaining([...requiredReach]),
      )
    console.info(
      `Electric predicate semantics: PostgreSQL ${postgresVersion}; Electric client ${electricClientVersion}; ${oracleRuns(50)} generated cells; ${reached.size} reached categories`,
    )
  })

  oracleProperty({
    id: `electric.sql-predicate-semantics`,
    law: {
      statement: `Emitted SQL and serialized parameters select the rows permitted by independent three-valued predicate semantics.`,
      authority: `The compiler contract inventory above, PostgreSQL three-valued semantics, and this owner's separately specified finite evaluator.`,
      limits: `The unchanged finite numeric, Boolean, text-equality and null domain, received through real PostgreSQL; stable wire text, name mapping and unsupported expressions keep their focused owners.`,
    },
    owns: [`src/sql-compiler.ts#compileSQL`],
    histories: {
      arbitrary: fc.tuple(rows, predicate(3)),
      runs: 50,
      fixedSeeds: [1814],
    },
    ...existingElectricComparison(
      `electric.sql-predicate-semantics`,
      checkPostgresPredicate,
    ),
    check: checkExistingElectricComparison,
    timeout: 30000,
  })

  // The fault calibrations replace the compiled SQL of exactly this world and
  // predicate with hand-written wrong SQL, so the pair runs as its own
  // enumerated case through checkPostgresPredicate; each fault must select
  // rows that the independent evaluator does not permit.
  const faultControlWorld: Array<Row> = [
    { id: 1, count: 2, label: null, enabled: true },
    { id: 2, count: 2, label: null, enabled: false },
    { id: 3, count: null, label: null, enabled: true },
    { id: 4, count: 0, label: null, enabled: true },
  ]
  const faultControlPredicate: Predicate = {
    type: `and`,
    left: {
      type: `or`,
      left: { type: `compare`, op: `gt`, column: `count`, value: 1 },
      right: { type: `isNull`, column: `count` },
    },
    right: { type: `compare`, op: `eq`, column: `enabled`, value: true },
  }
  const faults = [
    {
      name: `wrong bound`,
      sql: `("count" > $1 OR "count" IS NULL) AND "enabled" = $2`,
      params: [`2`, `true`],
    },
    {
      name: `lost predicate`,
      sql: `"count" > $1 OR "count" IS NULL`,
      params: [`1`],
    },
    {
      name: `incorrect null handling`,
      sql: `"count" > $1 AND "enabled" = $2`,
      params: [`1`, `true`],
    },
    {
      name: `swapped comparison direction`,
      sql: `("count" < $1 OR "count" IS NULL) AND "enabled" = $2`,
      params: [`1`, `true`],
    },
  ]
  const FAULT_LAW = `electric.sql-predicate-semantics-faults`
  type FaultPlan = { history: [Array<Row>, Predicate] }
  oracleProperty({
    id: `electric.sql-predicate-semantics-faults`,
    law: {
      statement: `Emitted SQL and serialized parameters select the rows permitted by independent three-valued predicate semantics.`,
      authority: `The compiler contract inventory above, PostgreSQL three-valued semantics, and this owner's separately specified finite evaluator.`,
      limits: `The one fault-control world and predicate, received through real PostgreSQL, that the representative compiler-fault calibrations replace.`,
    },
    owns: [`src/sql-compiler.ts#compileSQL`],
    histories: [[faultControlWorld, faultControlPredicate]],
    label: () => `a nullable bound conjunction over four rows`,
    ...existingElectricComparison(FAULT_LAW, checkPostgresPredicate),
    check: checkExistingElectricComparison,
    calibrations: faults.map((fault) => ({
      name: `rejects representative compiler faults against PostgreSQL: ${fault.name}`,
      law: FAULT_LAW,
      driver: (
        plan: FaultPlan,
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(FAULT_LAW, plan, observe, async () => {
          const [world, faultPredicate] = plan.history
          await client.query(`TRUNCATE "${table}"`)
          for (const row of world) {
            await client.query(
              `INSERT INTO "${table}" (id, count, label, enabled) VALUES ($1, $2, $3, $4)`,
              [row.id, row.count, row.label, row.enabled],
            )
          }
          const expected = world
            .filter((row) => evaluate(faultPredicate, row) === true)
            .map(({ id }) => id)
          const result = await client.query<{ id: number }>(
            `SELECT id FROM "${table}" WHERE ${fault.sql} ORDER BY id`,
            fault.params,
          )
          const selected = result.rows.map(({ id }) => id)
          // Exactly the old matcher: the fault's rows differ from the model's.
          try {
            expect(selected, fault.name).not.toEqual(expected)
          } catch {
            return
          }
          rejectAt(
            fault.name,
            new Error(
              `${fault.name}: selected ${JSON.stringify(selected)}, but the evaluator permits ${JSON.stringify(expected)}`,
            ),
          )
        }),
    })),
    timeout: 30000,
  })
})
