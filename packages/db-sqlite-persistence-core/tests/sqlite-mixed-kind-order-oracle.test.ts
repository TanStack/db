// @vitest-environment node
/**
 * This oracle owns the order in which `SQLiteCorePersistenceAdapter.loadSubset`
 * returns persisted rows for an `orderBy` over a column whose values have
 * different kinds, checked on the returned rows of an offset window and of a
 * cursor page. It owns the adapter's subset read and its in-memory order.
 *
 * ```ts
 * loadSubset(target, { orderBy: v asc })   // → 2 and new Date(1) among the numbers, then [1], then { a: 1 }, then Temporal, then '5'
 * loadSubset(target, { orderBy: v desc, nulls: 'first' }) // → null first, then the reverse of every other class and value
 * loadSubset(target, { orderBy, offset: 1, limit: 2 }) // → the second and third rows of that order
 * loadSubset(target, { orderBy, cursor, limit: 1 }) // → every whereCurrent row and the first whereFrom row, in that order
 * loadSubset(target, { orderBy: [v, w] })  // → rows that v ties (2 and 2n) in the order of w
 * ```
 *
 * Why is `new Date(5)` after `2` and before `10n`? SQLite persistence stores a
 * Date as ISO text and NaN as a tagged string, so the stored column is not in
 * the core order: SQLite sorts TEXT after every number. The order that a
 * subset read owes is the core comparator's, not the storage's.
 *
 * Three parts decide a returned row's place. The class is the value's place
 * in the list numeric, array, plain object, Temporal, string. The numeric
 * class holds numbers, bigints, booleans and Dates by value: a Date as its
 * timestamp, a boolean as 0 or 1, -Infinity and Infinity at the ends and NaN
 * after Infinity. The null place is first or last, as `nulls` says, in either
 * direction; a missing field is a null. A second clause orders the rows
 * that the first ties, and only those. The window is the offset and limit
 * of the request; a cursor request returns its complete whereCurrent tie and
 * the first `limit` rows of whereFrom, as `CursorExpressions` describes.
 *
 * The law: for every set of persisted rows of these kinds, `loadSubset`
 * returns the rows of its window or cursor page in the core mixed-kind order
 * (`comparison.mixed-kind-order` in `packages/db`), ascending or descending,
 * with lexical or locale strings. Rows that the order ties (`2` and `2n`, `1`
 * and `true`, `new Date(2)` and `2`, a missing field and null) may come in
 * either order unless a second clause orders them, and two plain objects
 * may come in either order, since a scan orders them by identity. A caller that pages a mixed column sees a row twice or never when
 * the order breaks.
 *
 * The model never sees a value. It gives each row a sort key from its kind
 * and generated integer and returns, for each returned position, the tie
 * group owed there. The core model lives in a test file that registers its
 * campaigns when imported, so this model restates the class list for the
 * kinds that SQLite persistence stores. The driver writes the rows through
 * `applyCommittedTx` into `node:sqlite` and records the keys that
 * `loadSubset` returns, or the error it rejects with. The check maps each
 * returned key to its tie group and compares the sequence with the owed one,
 * and requires each whereCurrent row once.
 *
 * Limits: one value shape for each kind, from an integer from -3 to 3, with
 * single-digit strings; at most one Temporal type in a history, because two
 * Temporal types have no scan order. Binary values, invalid Dates, symbols
 * and other Temporal types are not stored with their kind, so they are not
 * generated. The WHERE prefilter and the cursor predicates are judged by the
 * boolean-arity and cursor owners; here the cursor predicates select rows by
 * a boolean field. One in-memory `node:sqlite` database, no reopen, no host.
 */
import { fc } from '@fast-check/vitest'
import { Temporal } from 'temporal-polyfill'
import { afterEach, beforeEach, vi } from 'vitest'
import { IR } from '@tanstack/db'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-config'
import { SQLiteCorePersistenceAdapter } from '../src'
import { createSerializedNodeSqliteDriver } from './helpers/node-sqlite-driver'
import type { LoadSubsetOptions } from '@tanstack/db'

const { DatabaseSync } = process.getBuiltinModule(`node:sqlite`)

beforeEach(() => vi.stubGlobal(`Temporal`, Temporal))
afterEach(() => vi.unstubAllGlobals())

// The kinds that SQLite persistence stores with their kind. `Temporal` is
// the history's one Temporal type.
const numericKinds = [
  `number`,
  `bigint`,
  `boolean`,
  `Date`,
  `NaN`,
  `Infinity`,
  `-Infinity`,
] as const
const kinds = [
  ...numericKinds,
  `Array`,
  `Object`,
  `Temporal`,
  `string`,
  `null`,
  `missing`,
] as const
type Kind = (typeof kinds)[number]
// `w` is the value of the second clause, when the history has one.
type Row = { kind: Kind; at: number; w: number; held: boolean }
type History = {
  direction: `asc` | `desc`
  nulls: `first` | `last`
  mode: `lexical` | `locale`
  temporal: `Temporal.Instant` | `Temporal.PlainDate`
  rows: Array<Row>
  // Whether `orderBy` has a second clause, `w` ascending.
  second: boolean
  route: `window` | `cursor`
  // A missing limit reads every row of the window.
  limit: number | undefined
  // Only a window request carries an offset; a cursor request uses its
  // cursor instead ("The sync layer can use this instead of `cursor`").
  offset: number
}

// The class list of the core mixed-kind law, for the kinds above. Each
// class's place is its index; the numeric class orders its members by value.
const classes: ReadonlyArray<ReadonlyArray<Kind>> = [
  numericKinds,
  [`Array`],
  [`Object`],
  [`Temporal`],
  [`string`],
]
const isNull = (kind: Kind) => kind === `null` || kind === `missing`

// A row's place, ascending, as [class, value]. A boolean is 0 or 1;
// -Infinity and Infinity bound the generated integers, and NaN follows
// Infinity. Every plain object takes one value: a scan orders two of them by
// identity, so either order is allowed.
function sortKey({ kind, at }: Row): [number, number] {
  const place = classes.findIndex((members) => members.includes(kind))
  const value =
    kind === `boolean`
      ? Number(at > 0)
      : kind === `-Infinity`
        ? -10
        : kind === `Infinity`
          ? 10
          : kind === `NaN`
            ? 11
            : kind === `Object`
              ? 0
              : at
  return [place, value]
}

type Owed = {
  // The tie group of each row by key, numbered in the owed order.
  groupOf: Record<string, number>
  // The tie group owed at each returned position.
  sequence: Array<number>
  // The rows that a cursor request must return: its whereCurrent tie.
  required: Array<string>
}

const rowKey = (position: number) => `r${position}`

function model(history: History): Owed {
  const sign = history.direction === `asc` ? 1 : -1
  const compareFirst = (left: Row, right: Row): number => {
    if (isNull(left.kind) || isNull(right.kind)) {
      if (isNull(left.kind) && isNull(right.kind)) return 0
      return isNull(left.kind) === (history.nulls === `first`) ? -1 : 1
    }
    const [leftClass, leftValue] = sortKey(left)
    const [rightClass, rightValue] = sortKey(right)
    return sign * (leftClass - rightClass || leftValue - rightValue)
  }
  // Two plain objects never tie, so the second clause never sees them.
  const compare = (left: Row, right: Row): number =>
    compareFirst(left, right) ||
    (history.second && !(left.kind === `Object` && right.kind === `Object`)
      ? left.w - right.w
      : 0)
  const positions = history.rows.map((_, position) => position)
  positions.sort((a, b) => compare(history.rows[a]!, history.rows[b]!))
  const groupOf: Record<string, number> = {}
  let group = -1
  positions.forEach((position, index) => {
    const previous = positions[index - 1]
    if (
      previous === undefined ||
      compare(history.rows[previous]!, history.rows[position]!) !== 0
    )
      group++
    groupOf[rowKey(position)] = group
  })
  const groupsOf = (selected: ReadonlyArray<number>) =>
    selected.map((position) => groupOf[rowKey(position)]!)
  const end = (start: number) =>
    history.limit === undefined ? undefined : start + history.limit
  if (history.route === `window`)
    return {
      groupOf,
      sequence: groupsOf(positions).slice(history.offset, end(history.offset)),
      required: [],
    }
  const held = positions.filter((position) => history.rows[position]!.held)
  const from = positions.filter((position) => !history.rows[position]!.held)
  return {
    groupOf,
    sequence: [...groupsOf(held), ...groupsOf(from).slice(0, end(0))].sort(
      (a, b) => a - b,
    ),
    required: held.map(rowKey),
  }
}

// The value that the driver stores for a row. The model reads only the kind
// and the integer.
function rowValue(history: History, { kind, at }: Row): unknown {
  switch (kind) {
    case `number`:
      return at
    case `bigint`:
      return BigInt(at)
    case `boolean`:
      return at > 0
    case `Date`:
      return new Date(at)
    case `NaN`:
      return Number.NaN
    case `Infinity`:
      return Number.POSITIVE_INFINITY
    case `-Infinity`:
      return Number.NEGATIVE_INFINITY
    case `Array`:
      return [at]
    case `Object`:
      return { a: at }
    case `Temporal`:
      return history.temporal === `Temporal.Instant`
        ? Temporal.Instant.fromEpochMilliseconds(at)
        : Temporal.PlainDate.from({ year: 2020, month: 1, day: at + 4 })
    case `string`:
      return String(at + 3)
    case `null`:
      return null
    case `missing`:
      return undefined
  }
}

const orderedValue = new IR.PropRef([`v`])
const heldIs = (held: boolean) =>
  new IR.Func(`eq`, [new IR.PropRef([`held`]), new IR.Value(held)])

const secondClause: IR.OrderByClause = {
  expression: new IR.PropRef([`w`]),
  compareOptions: { direction: `asc`, nulls: `first`, stringSort: `lexical` },
}

function request(history: History): LoadSubsetOptions {
  const orderBy: IR.OrderBy = [
    {
      expression: orderedValue,
      compareOptions: {
        direction: history.direction,
        nulls: history.nulls,
        ...(history.mode === `locale`
          ? { stringSort: `locale`, locale: `en` }
          : { stringSort: `lexical` }),
      },
    },
    ...(history.second ? [secondClause] : []),
  ]
  return history.route === `window`
    ? { orderBy, limit: history.limit, offset: history.offset }
    : {
        orderBy,
        limit: history.limit,
        cursor: { whereCurrent: heldIs(true), whereFrom: heldIs(false) },
      }
}

const target = { kind: `eager`, collectionId: `mixed-kind-order` } as const

// The real adapter over an in-memory `node:sqlite` database. The checkpoint
// is the settlement of `loadSubset`: its keys, or its rejection.
async function driver(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const database = new DatabaseSync(`:memory:`)
  try {
    const adapter = new SQLiteCorePersistenceAdapter({
      driver: createSerializedNodeSqliteDriver(database),
    })
    await adapter.applyCommittedTx(target, {
      txId: `rows`,
      term: 1,
      seq: 1,
      rowVersion: 1,
      mutations: history.rows.map((row, position) => {
        const v = rowValue(history, row)
        return {
          type: `insert` as const,
          key: rowKey(position),
          value:
            v === undefined
              ? { held: row.held, w: row.w }
              : { held: row.held, w: row.w, v },
        }
      }),
    })
    try {
      const rows = await adapter.loadSubset(target, request(history))
      observe(`loaded`, { keys: rows.map(({ key }) => String(key)) })
    } catch (error) {
      observe(`loaded`, {
        rejected: error instanceof Error ? error.name : typeof error,
      })
    }
  } finally {
    database.close()
  }
}

const law = `mixed-kind order`

// Each returned key becomes its owed tie group, so rows of one group may
// come in any order. A key twice, or a whereCurrent row left out, breaks the
// law even when the groups match.
function check(
  _history: History,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: Owed,
) {
  const seen = trace.find(({ checkpoint }) => checkpoint === `loaded`)
    ?.value as { keys?: Array<string>; rejected?: string } | undefined
  const keys = seen?.keys
  return (
    differs(
      `loaded`,
      law,
      keys
        ? {
            groups: keys.map((key) => owed.groupOf[key] ?? `unknown ${key}`),
            repeated: keys.length - new Set(keys).size,
            missing: owed.required.filter((key) => !keys.includes(key)),
          }
        : seen,
      { groups: owed.sequence, repeated: 0, missing: [] },
    ) ?? pass
  )
}

const states = {
  dateAmongNumbers: `a Date before a greater number`,
  nonFiniteBesideFinite: `NaN or an infinity beside a finite numeric value`,
  numericTie: `two numeric kinds that tie`,
  stringAfterObject: `a string beside an array or a plain object`,
  temporalAfterObject: `a Temporal value beside an array or a plain object`,
  nullDescending: `a null or missing value in descending order`,
  cutWindow: `a window that leaves out ordered rows`,
  cursorPage: `a cursor page cut by its limit beside a whereCurrent row`,
  secondClause: `two rows that the first clause ties and the second orders`,
} as const
const measured = {
  twoObjects: `two plain objects`,
  locale: `locale strings beside another string`,
} as const

function reached(history: History): Array<string> {
  const { rows } = history
  const has = (...members: Array<Kind>) =>
    rows.some(({ kind }) => members.includes(kind))
  const finite = rows.filter(({ kind }) =>
    [`number`, `bigint`, `boolean`, `Date`].includes(kind),
  )
  const numericKeys = rows
    .filter(({ kind }) => (numericKinds as ReadonlyArray<Kind>).includes(kind))
    .map((row) => ({ kind: row.kind, value: sortKey(row)[1] }))
  const nonHeld = rows.filter(({ held }) => !held).length
  const reachedStates: Array<string> = []
  const add = (condition: boolean, state: string) => {
    if (condition) reachedStates.push(state)
  }
  add(
    rows.some(
      (date) =>
        date.kind === `Date` &&
        rows.some(({ kind, at }) => kind === `number` && at > date.at),
    ),
    states.dateAmongNumbers,
  )
  add(
    has(`NaN`, `Infinity`, `-Infinity`) && finite.length > 0,
    states.nonFiniteBesideFinite,
  )
  add(
    numericKeys.some((left) =>
      numericKeys.some(
        (right) => left.kind !== right.kind && left.value === right.value,
      ),
    ),
    states.numericTie,
  )
  add(has(`string`) && has(`Array`, `Object`), states.stringAfterObject)
  add(has(`Temporal`) && has(`Array`, `Object`), states.temporalAfterObject)
  add(
    history.direction === `desc` && has(`null`, `missing`),
    states.nullDescending,
  )
  add(
    history.route === `window` &&
      (history.offset > 0 ||
        (history.limit !== undefined &&
          history.limit < rows.length - history.offset)),
    states.cutWindow,
  )
  add(
    history.route === `cursor` &&
      rows.some(({ held }) => held) &&
      history.limit !== undefined &&
      history.limit < nonHeld,
    states.cursorPage,
  )
  add(
    history.second &&
      rows.some((left) =>
        rows.some(
          (right) =>
            left.w !== right.w &&
            left.kind !== `Object` &&
            (isNull(left.kind)
              ? isNull(right.kind)
              : !isNull(right.kind) &&
                sortKey(left).join() === sortKey(right).join()),
        ),
      ),
    states.secondClause,
  )
  add(
    rows.filter(({ kind }) => kind === `Object`).length > 1,
    measured.twoObjects,
  )
  add(
    history.mode === `locale` &&
      rows.filter(({ kind }) => kind === `string`).length > 1,
    measured.locale,
  )
  return reachedStates
}

const arbitraryRow: fc.Arbitrary<Row> = fc.record({
  kind: fc.constantFrom(...kinds),
  at: fc.integer({ min: -3, max: 3 }),
  w: fc.integer({ min: 0, max: 1 }),
  held: fc.boolean(),
})
const maxRows = 8
const arbitraryHistory: fc.Arbitrary<History> = fc.record({
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  nulls: fc.constantFrom(`first` as const, `last` as const),
  mode: fc.constantFrom(`lexical` as const, `locale` as const),
  temporal: fc.constantFrom(
    `Temporal.Instant` as const,
    `Temporal.PlainDate` as const,
  ),
  rows: fc.array(arbitraryRow, { minLength: 1, maxLength: maxRows }),
  second: fc.boolean(),
  route: fc.constantFrom(`window` as const, `cursor` as const),
  limit: fc.option(fc.integer({ min: 0, max: maxRows }), { nil: undefined }),
  offset: fc.integer({ min: 0, max: maxRows }),
})

// A constructed history keeps the generated options and at most six
// generated rows, and adds the rows that enter its state.
function withRows(
  base: History,
  added: ReadonlyArray<Omit<Row, `held` | `w`>>,
): History {
  return {
    ...base,
    rows: [
      ...base.rows.slice(0, maxRows - added.length),
      ...added.map((row) => ({ ...row, w: 0, held: false })),
    ],
  }
}
const low = (base: History) => Math.min(base.rows[0]!.at, 2)

oracleProperty({
  id: `sqlite-persistence.mixed-kind-order`,
  law: {
    statement: `For every set of rows stored through SQLite persistence whose ordered values are numbers, bigints, booleans, Dates, NaN, the infinities, arrays, plain objects, one Temporal type, strings, nulls or missing fields, loadSubset returns the rows of its offset window, or its cursor page (every whereCurrent row and the first limit whereFrom rows), in the core mixed-kind order: numeric, array, plain object, Temporal, string, with the numeric class by value, a Date as its timestamp and NaN after Infinity; nulls first or last as requested in either direction; descending reverses the other places; a second clause orders the rows that the first ties; rows tied on every clause and two plain objects come in either order.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: the SQLite persistence path follows the core mixed-kind order, which comparison.mixed-kind-order in packages/db/tests/comparison-oracle.property.test.ts states. CompareOptions.nulls places nulls; an OrderBy compares its clauses in turn; LoadSubsetOptions documents offset and cursor as alternatives, and CursorExpressions the whereCurrent tie and the whereFrom rows.`,
    limits: `One value shape for each kind, built from an integer from -3 to 3; single-digit strings; at most one Temporal type in a history; one in-memory node:sqlite database without reopen. Binary values, invalid Dates, symbols and Temporal types other than Instant and PlainDate are not stored with their kind and are not generated. The WHERE prefilter and the cursor predicates belong to the boolean-arity and cursor owners.`,
  },
  owns: [`src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset`],
  histories: {
    arbitrary: arbitraryHistory,
    runs: 50,
    fixedSeeds: [25500001],
    states: Object.values(states),
    measured: Object.values(measured),
    constructed: [
      {
        name: `a Date below a number`,
        enters: [states.dateAmongNumbers],
        // A whole read, so the calibration below always has rows to reverse.
        build: (base): History => ({
          ...withRows(base, [
            { kind: `Date`, at: low(base) },
            { kind: `number`, at: low(base) + 1 },
          ]),
          route: `window`,
          limit: undefined,
          offset: 0,
        }),
      },
      {
        name: `NaN and an infinity beside a bigint`,
        enters: [states.nonFiniteBesideFinite],
        build: (base): History =>
          withRows(base, [
            { kind: base.direction === `asc` ? `NaN` : `-Infinity`, at: 0 },
            { kind: `Infinity`, at: 0 },
            { kind: `bigint`, at: base.rows[0]!.at },
          ]),
      },
      {
        name: `a number tied with a bigint`,
        enters: [states.numericTie],
        build: (base): History =>
          withRows(base, [
            { kind: `number`, at: base.rows[0]!.at },
            { kind: `bigint`, at: base.rows[0]!.at },
          ]),
      },
      {
        name: `a numeric string beside an array`,
        enters: [states.stringAfterObject],
        build: (base): History =>
          withRows(base, [
            { kind: `string`, at: low(base) },
            { kind: `Array`, at: low(base) + 1 },
          ]),
      },
      {
        name: `a Temporal value beside a plain object`,
        enters: [states.temporalAfterObject],
        build: (base): History =>
          withRows(base, [
            { kind: `Temporal`, at: base.rows[0]!.at },
            { kind: `Object`, at: base.rows[0]!.at },
          ]),
      },
      {
        name: `a null beside a number in descending order`,
        enters: [states.nullDescending],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `null`, at: 0 },
            { kind: `number`, at: base.rows[0]!.at },
          ]),
          direction: `desc`,
        }),
      },
      {
        name: `a window past the first ordered row`,
        enters: [states.cutWindow],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `Date`, at: low(base) },
            { kind: `string`, at: low(base) },
          ]),
          route: `window`,
          offset: 1,
          limit: 1,
        }),
      },
      {
        name: `a number and a bigint that the second clause orders`,
        enters: [states.secondClause],
        build: (base): History => ({
          ...base,
          rows: [
            ...base.rows.slice(0, maxRows - 2),
            { kind: `number`, at: base.rows[0]!.at, w: 1, held: false },
            { kind: `bigint`, at: base.rows[0]!.at, w: 0, held: false },
          ],
          second: true,
        }),
      },
      {
        name: `a one-row cursor page beside a held row`,
        enters: [states.cursorPage],
        build: (base): History => ({
          ...base,
          rows: [
            ...base.rows.slice(0, maxRows - 3),
            { kind: `Object`, at: 0, w: 0, held: true },
            { kind: `Date`, at: low(base), w: 0, held: false },
            { kind: `number`, at: low(base) + 1, w: 0, held: false },
          ],
          route: `cursor`,
          limit: 1,
        }),
      },
    ],
  },
  model,
  reached,
  driver,
  check,
  calibrations: [
    {
      name: `returns the rows in reverse`,
      law,
      history: { constructed: `a Date below a number` },
      corrupt: (trace) =>
        trace.map((entry) => {
          const value = entry.value as { keys?: Array<string> }
          return entry.checkpoint === `loaded` && value.keys
            ? { ...entry, value: { keys: [...value.keys].reverse() } }
            : entry
        }),
    },
    {
      name: `returns a row twice`,
      law,
      history: { constructed: `a one-row cursor page beside a held row` },
      corrupt: (trace) =>
        trace.map((entry) => {
          const value = entry.value as { keys?: Array<string> }
          return entry.checkpoint === `loaded` && value.keys
            ? { ...entry, value: { keys: [value.keys[0]!, ...value.keys] } }
            : entry
        }),
    },
  ],
})
