// @vitest-environment node
/**
 * This oracle owns the order in which `SQLiteCorePersistenceAdapter.loadSubset`
 * returns persisted rows for an `orderBy` over a column whose values have
 * different kinds, and the order of rows that the order ties, checked on the
 * returned rows of an offset window and of a cursor page. It owns the
 * adapter's subset read and its in-memory order.
 *
 * ```ts
 * loadSubset(target, { orderBy: v asc })   // → 2 and new Date(1) among the numbers, then [1], then { a: 1 }, then Temporal, then '5'
 * loadSubset(target, { orderBy: v desc, nulls: 'first' }) // → null first, then the reverse of every other class and value
 * loadSubset(target, { orderBy, offset: 1, limit: 2 }) // → the second and third rows of that order
 * loadSubset(target, { orderBy, cursor, limit: 1 }) // → every whereCurrent row and the first whereFrom row, in that order
 * loadSubset(target, { orderBy: [v, w] })  // → rows that v ties (2 and 2n, { a: 1 } and { a: 2 }) in the order of w
 * loadSubset(target, { orderBy: v, offset: 1 }) // → rows tied on every clause by storage key: 10 before 2 before 'a'
 * ```
 *
 * Why is `new Date(5)` after `2` and before `10n`? SQLite persistence stores a
 * Date as ISO text and NaN as a tagged string, so the stored column is not in
 * the core order: SQLite sorts TEXT after every number. The order that a
 * subset read owes is the core comparator's, not the storage's. And why is
 * key `10` before key `2` when their rows tie? The tie order is the storage
 * key's text, not the key's value.
 *
 * Four parts decide a returned row's place. The class is the value's place
 * in the list numeric, array, plain object, Temporal, string. The numeric
 * class holds numbers, bigints, booleans and Dates by value: a Date as its
 * timestamp, a boolean as 0 or 1, -Infinity and Infinity at the ends and NaN
 * after Infinity. Two plain objects tie: a scan orders them by runtime
 * identity, which each read assigns anew. The null place is first or last,
 * as `nulls` says, in either direction; a missing field is a null. A second
 * clause orders the rows that the first ties, and only those. The storage
 * key orders the rows that every clause ties, in either direction: every
 * number key before every string key, a number key by its decimal text (`-0`
 * as `-0`), and text by UTF-16 code units, as JavaScript compares strings.
 * The window is the offset and limit of the request; a cursor request returns
 * its complete whereCurrent tie and the first `limit` rows of whereFrom, as
 * `CursorExpressions` describes.
 *
 * The law: for every set of persisted rows of these kinds and keys,
 * `loadSubset` returns the rows of its window or cursor page in the core
 * mixed-kind order (`comparison.mixed-kind-order` in `packages/db`),
 * ascending or descending, with lexical or locale strings, and rows tied on
 * every clause in storage-key order. A caller that pages a mixed column sees
 * a row twice or never when the order breaks; when a window cuts through a
 * run of tied rows, a tie order that changes between reads does the same.
 * The storage-key order is not core's `compareKeys` order, which puts string
 * keys first and orders numbers by value, nor SQLite's `key` order, which
 * compares UTF-8 bytes, so an astral character follows U+FFFD there.
 *
 * The model never sees a value. It gives each row a sort key from its kind
 * and generated integer, breaks a tie by the generated key, and returns the
 * keys owed in order. The core model lives in a test file that registers its
 * campaigns when imported, so this model restates the class list for the
 * kinds that SQLite persistence stores. The generated keys mix integers, a
 * few fractional and extreme numbers, `-0`, and short strings, and are
 * written in an order unrelated to their storage-key order, so neither the
 * write order nor SQLite's own `key` order passes for the tie order. The
 * driver writes the rows through `applyCommittedTx` into `node:sqlite` and
 * records the keys that `loadSubset` returns, or the error it rejects with.
 * The check compares that sequence with the owed one.
 *
 * Limits: one value shape for each kind, from an integer from -3 to 3, with
 * single-digit strings for lexical order and the letters a, B, c, D, e, F, g
 * for locale order, whose code-unit order is not their English order (`B`
 * before `a`); at most one Temporal type in a history, because two
 * Temporal types have no scan order. Binary values, invalid Dates, symbols
 * and other Temporal types are not stored with their kind, so they are not
 * generated. Keys are integers from -12 to 12, `-0`, -2.5, 0.5, 1e21, and
 * strings of at most two characters from a, B, 0, -, é, U+FFFD and an emoji;
 * lone surrogates are not generated. The WHERE prefilter and the cursor
 * predicates are judged by the boolean-arity and cursor owners; here the
 * cursor predicates select rows by a boolean field. One in-memory
 * `node:sqlite` database, no reopen, no host.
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
type Key = string | number
// `w` is the value of the second clause, when the history has one.
type Row = { kind: Kind; at: number; w: number; held: boolean; key: Key }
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
// Infinity. Every plain object takes one value, so two of them tie.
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

// How two rows compare on every clause, without their keys: the first clause
// by class, value and null place, then `w` when the history has a second
// clause.
function compareClauses(history: History, left: Row, right: Row): number {
  const sign = history.direction === `asc` ? 1 : -1
  const first = (): number => {
    if (isNull(left.kind) || isNull(right.kind)) {
      if (isNull(left.kind) && isNull(right.kind)) return 0
      return isNull(left.kind) === (history.nulls === `first`) ? -1 : 1
    }
    const [leftClass, leftValue] = sortKey(left)
    const [rightClass, rightValue] = sortKey(right)
    return sign * (leftClass - rightClass || leftValue - rightValue)
  }
  return first() || (history.second ? left.w - right.w : 0)
}

// The storage-key order (maintainer decision, 2026-12-10): every number key
// before every string key, a number key by its decimal text with `-0` as
// `-0`, and text by UTF-16 code units, as JavaScript's `<` compares strings.
// It does not depend on the direction.
const keyText = (key: Key): [number, string] =>
  typeof key === `number`
    ? [0, Object.is(key, -0) ? `-0` : String(key)]
    : [1, key]
function compareStorageKeys(left: Key, right: Key): number {
  const [leftKind, leftText] = keyText(left)
  const [rightKind, rightText] = keyText(right)
  return (
    leftKind - rightKind ||
    (leftText < rightText ? -1 : leftText > rightText ? 1 : 0)
  )
}

// A tie rule orders rows that every clause ties. The model uses the storage
// key; the calibrations use plausible wrong rules.
type TieRule = (history: History, left: number, right: number) => number
const byStorageKey: TieRule = (history, left, right) =>
  compareStorageKeys(history.rows[left]!.key, history.rows[right]!.key)

// Each key as the driver records it: a string key in quotes, so `2` and
// `'2'` stay apart, and `-0` as `-0`.
const keyLabel = (key: Key) =>
  typeof key === `number` ? keyText(key)[1] : JSON.stringify(key)

// The positions of the rows in the owed order.
function ordered(history: History, tie: TieRule): Array<number> {
  return history.rows
    .map((_, position) => position)
    .sort(
      (a, b) =>
        compareClauses(history, history.rows[a]!, history.rows[b]!) ||
        tie(history, a, b),
    )
}

// The rows a request returns, as positions in their returned order. A cursor
// request returns its whereCurrent rows and the first `limit` whereFrom rows,
// in one order.
function returned(history: History, tie: TieRule): Array<number> {
  const positions = ordered(history, tie)
  const end = (start: number) =>
    history.limit === undefined ? undefined : start + history.limit
  if (history.route === `window`)
    return positions.slice(history.offset, end(history.offset))
  const from = positions.filter((position) => !history.rows[position]!.held)
  const page = new Set(from.slice(0, end(0)))
  return positions.filter(
    (position) => history.rows[position]!.held || page.has(position),
  )
}

const owedKeys = (history: History, tie: TieRule) =>
  returned(history, tie).map((position) =>
    keyLabel(history.rows[position]!.key),
  )

type Owed = { keys: Array<string> }

function model(history: History): Owed {
  return { keys: owedKeys(history, byStorageKey) }
}

// A string's value. Lexical strings are digits, whose code-unit order is the
// integer's. Locale strings alternate case, so English collation keeps the
// integer's order (a, B, c, …) where code units do not (B before a): an
// adapter that ignores `stringSort: 'locale'` returns another order.
const localeLetters = [`a`, `B`, `c`, `D`, `e`, `F`, `g`]
const stringValue = (mode: History[`mode`], at: number) =>
  mode === `locale` ? localeLetters[at + 3]! : String(at + 3)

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
      return stringValue(history.mode, at)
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

// `mode` is the string sort that the request names: the history's own, or
// another one for a calibration.
function request(history: History, mode = history.mode): LoadSubsetOptions {
  const orderBy: IR.OrderBy = [
    {
      expression: orderedValue,
      compareOptions: {
        direction: history.direction,
        nulls: history.nulls,
        ...(mode === `locale`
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
  mode = history.mode,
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
      mutations: history.rows.map((row) => {
        const v = rowValue(history, row)
        return {
          type: `insert` as const,
          key: row.key,
          value:
            v === undefined
              ? { held: row.held, w: row.w }
              : { held: row.held, w: row.w, v },
        }
      }),
    })
    try {
      const rows = await adapter.loadSubset(target, request(history, mode))
      observe(`loaded`, { keys: rows.map(({ key }) => keyLabel(key)) })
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

// The returned keys must be the owed keys in the owed order. A key twice, a
// key left out, or two tied rows swapped each break the law.
function check(
  _history: History,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: Owed,
) {
  const seen = trace.find(({ checkpoint }) => checkpoint === `loaded`)?.value
  return differs(`loaded`, law, seen, { keys: owed.keys }) ?? pass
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
  tieCutWindow: `a window cuts through a run of tied rows`,
  tieCutCursor: `a cursor page's limit cuts through a run of tied whereFrom rows`,
  tiedObjects: `two plain objects that the first clause ties`,
  tiedKeyKinds: `a number key and a string key on two tied rows`,
  tiedNumberText: `two tied number keys whose decimal text and value disagree`,
  tiedCodeUnits: `two tied string keys whose UTF-16 and UTF-8 order disagree`,
  localeOrder: `two locale strings whose code-unit order is not their locale order`,
} as const

// Whether two string rows of a locale history order one way by English
// collation (their integers) and the other way by code units.
const localeDisagrees = (history: History, left: Row, right: Row) =>
  history.mode === `locale` &&
  left.kind === `string` &&
  right.kind === `string` &&
  left.at < right.at &&
  stringValue(`locale`, left.at) > stringValue(`locale`, right.at)

// Whether two strings order differently by UTF-16 code units and by code
// points, which is the UTF-8 byte order that SQLite's `key` column uses.
function codeUnitsDisagree(left: string, right: string): boolean {
  const points = (text: string) => [...text].map((c) => c.codePointAt(0)!)
  const [a, b] = [points(left), points(right)]
  const at = a.findIndex((point, index) => point !== b[index])
  const byPoint = at === -1 ? a.length < b.length : a[at]! < (b[at] ?? -1)
  return left !== right && left < right !== byPoint
}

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
  // Pairs of distinct rows that every clause ties.
  const tiedPairs = rows.flatMap((left, l) =>
    rows.flatMap((right, r) =>
      l < r && compareClauses(history, left, right) === 0
        ? [[left, right] as const]
        : [],
    ),
  )
  // Whether a selection of positions splits a run of tied rows: some row
  // inside it ties a row of `pool` outside it.
  const splits = (pool: Array<number>, inside: Set<number>) =>
    pool.some(
      (a) =>
        inside.has(a) &&
        pool.some(
          (b) =>
            !inside.has(b) && compareClauses(history, rows[a]!, rows[b]!) === 0,
        ),
    )
  const order = ordered(history, byStorageKey)
  const from = order.filter((position) => !rows[position]!.held)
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
            (isNull(left.kind)
              ? isNull(right.kind)
              : !isNull(right.kind) &&
                sortKey(left).join() === sortKey(right).join()),
        ),
      ),
    states.secondClause,
  )
  add(
    history.route === `window` &&
      splits(order, new Set(returned(history, byStorageKey))),
    states.tieCutWindow,
  )
  add(
    history.route === `cursor` &&
      history.limit !== undefined &&
      splits(from, new Set(from.slice(0, history.limit))),
    states.tieCutCursor,
  )
  add(
    rows.filter(({ kind }) => kind === `Object`).length > 1,
    states.tiedObjects,
  )
  add(
    tiedPairs.some(([left, right]) => typeof left.key !== typeof right.key),
    states.tiedKeyKinds,
  )
  add(
    tiedPairs.some(
      ([left, right]) =>
        typeof left.key === `number` &&
        typeof right.key === `number` &&
        Math.sign(left.key - right.key) !==
          Math.sign(compareStorageKeys(left.key, right.key)),
    ),
    states.tiedNumberText,
  )
  add(
    tiedPairs.some(
      ([left, right]) =>
        typeof left.key === `string` &&
        typeof right.key === `string` &&
        codeUnitsDisagree(left.key, right.key),
    ),
    states.tiedCodeUnits,
  )
  add(
    rows.some((left) =>
      rows.some((right) => localeDisagrees(history, left, right)),
    ),
    states.localeOrder,
  )
  return reachedStates
}

// A key identity, as a Collection keys its rows: `0` and `-0` are one key.
const keyIdentity = (key: Key) => `${typeof key} ${String(key)}`
const arbitraryKey: fc.Arbitrary<Key> = fc.oneof(
  fc.integer({ min: -12, max: 12 }),
  fc.constantFrom(-0, -2.5, 0.5, 1e21),
  fc.string({
    unit: fc.constantFrom(`a`, `B`, `0`, `-`, `é`, `�`, `😀`),
    maxLength: 2,
  }),
)
const arbitraryRow: fc.Arbitrary<Row> = fc.record({
  kind: fc.constantFrom(...kinds),
  at: fc.integer({ min: -3, max: 3 }),
  w: fc.integer({ min: 0, max: 1 }),
  held: fc.boolean(),
  key: arbitraryKey,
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
  rows: fc.uniqueArray(arbitraryRow, {
    minLength: 1,
    maxLength: maxRows,
    selector: (row) => keyIdentity(row.key),
  }),
  second: fc.boolean(),
  route: fc.constantFrom(`window` as const, `cursor` as const),
  limit: fc.option(fc.integer({ min: 0, max: maxRows }), { nil: undefined }),
  offset: fc.integer({ min: 0, max: maxRows }),
})

type Added = Omit<Row, `held` | `w` | `key`> & Partial<Row>
// A constructed history keeps the generated options and generated rows up to
// `maxRows`, and adds the rows that enter its state. An added row without a
// key takes a free integer key, counting down from 12, so added rows are not
// written in their storage-key order.
function withRows(base: History, added: ReadonlyArray<Added>): History {
  const named = new Set(
    added.flatMap(({ key }) => (key === undefined ? [] : [keyIdentity(key)])),
  )
  const kept = base.rows
    .filter(({ key }) => !named.has(keyIdentity(key)))
    .slice(0, maxRows - added.length)
  const used = new Set([...named, ...kept.map(({ key }) => keyIdentity(key))])
  let free = 12
  const freeKey = () => {
    while (used.has(keyIdentity(free))) free--
    return free--
  }
  return {
    ...base,
    rows: [
      ...kept,
      ...added.map((row) => ({
        w: 0,
        held: false,
        ...row,
        key: row.key ?? freeKey(),
      })),
    ],
  }
}
const low = (base: History) => Math.min(base.rows[0]!.at, 2)

// A run of three rows that every clause ties: one value as three numeric
// kinds, which SQLite stores as a REAL and as two tagged texts, so its own
// order is not the storage-key order either.
const tieRun = (at: number): Array<Added> => [
  { kind: `Date`, at },
  { kind: `bigint`, at },
  { kind: `number`, at },
]
// The window or cursor page that starts inside the run of the last `run`
// rows: two rows from one past the run's first row, or a cursor limit that
// ends one row past it.
function intoRun(history: History, run: number): History {
  const added = new Set(
    history.rows.slice(-run).map(({ key }) => keyIdentity(key)),
  )
  const inRun = (position: number) =>
    added.has(keyIdentity(history.rows[position]!.key))
  const order = ordered(history, byStorageKey)
  if (history.route === `window`)
    return { ...history, offset: order.findIndex(inRun) + 1, limit: 2 }
  const from = order.filter((position) => !history.rows[position]!.held)
  return { ...history, limit: from.findIndex(inRun) + 1 }
}
const wholeRead = { route: `window`, offset: 0, limit: undefined } as const

// A wrong tie rule's answer in place of the returned keys.
const answerWith =
  (tie: TieRule) =>
  (
    trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
    history: History,
  ) =>
    trace.map((entry) =>
      entry.checkpoint === `loaded`
        ? { ...entry, value: { keys: owedKeys(history, tie) } }
        : entry,
    )
const keyOf = (history: History, position: number) =>
  history.rows[position]!.key

oracleProperty({
  id: `sqlite-persistence.mixed-kind-order`,
  law: {
    statement: `For every set of rows stored through SQLite persistence under string or number keys, whose ordered values are numbers, bigints, booleans, Dates, NaN, the infinities, arrays, plain objects, one Temporal type, strings, nulls or missing fields, loadSubset returns the rows of its offset window, or its cursor page (every whereCurrent row and the first limit whereFrom rows), in the core mixed-kind order: numeric, array, plain object, Temporal, string, with the numeric class by value, a Date as its timestamp and NaN after Infinity, and two plain objects tied; nulls first or last as requested in either direction; descending reverses the other places; a second clause orders the rows that the first ties; and rows tied on every clause come in storage-key order, in either direction: every number key before every string key, a number key by its decimal text with -0 as -0, and text by UTF-16 code units.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: the SQLite persistence path follows the core mixed-kind order, which comparison.mixed-kind-order in packages/db/tests/comparison-oracle.property.test.ts states. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-10: "Stable ordering is good": rows that a subset read ties come back in storage-key order, so offset pages neither repeat nor skip a tied row. CompareOptions.nulls places nulls; an OrderBy compares its clauses in turn; LoadSubsetOptions documents offset and cursor as alternatives, and CursorExpressions the whereCurrent tie and the whereFrom rows.`,
    limits: `One value shape for each kind, built from an integer from -3 to 3; single-digit strings for lexical order, and for locale order the letters a, B, c, D, e, F, g, whose code-unit order differs from their English order; at most one Temporal type in a history; one in-memory node:sqlite database without reopen. Keys are integers from -12 to 12, -0, -2.5, 0.5, 1e21, and strings of at most two characters from a, B, 0, -, é, U+FFFD and an emoji; no lone surrogates. Binary values, invalid Dates, symbols and Temporal types other than Instant and PlainDate are not stored with their kind and are not generated. The WHERE prefilter and the cursor predicates belong to the boolean-arity and cursor owners. A read without an orderBy owes no order and is not generated.`,
  },
  owns: [`src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset`],
  histories: {
    arbitrary: arbitraryHistory,
    runs: 50,
    fixedSeeds: [25500001],
    states: Object.values(states),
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
          ...wholeRead,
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
          ...withRows(base, [
            { kind: `number`, at: base.rows[0]!.at, w: 1 },
            { kind: `bigint`, at: base.rows[0]!.at, w: 0 },
          ]),
          second: true,
        }),
      },
      {
        name: `a one-row cursor page beside a held row`,
        enters: [states.cursorPage],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `Object`, at: 0, held: true },
            { kind: `Date`, at: low(base) },
            { kind: `number`, at: low(base) + 1 },
          ]),
          route: `cursor`,
          limit: 1,
        }),
      },
      {
        name: `a window into a run of tied numeric kinds`,
        enters: [states.tieCutWindow],
        build: (base): History =>
          intoRun(
            {
              ...withRows(base, tieRun(base.rows[0]!.at)),
              route: `window`,
            },
            3,
          ),
      },
      {
        // The held row ties the run, so the page merges it into the run's
        // place by its key.
        name: `a cursor page into a run of tied rows beside a tied held row`,
        enters: [states.tieCutCursor, states.cursorPage],
        build: (base): History =>
          intoRun(
            {
              ...withRows(base, [
                { kind: `Date`, at: base.rows[0]!.at, held: true },
                ...tieRun(base.rows[0]!.at),
              ]),
              route: `cursor`,
            },
            3,
          ),
      },
      {
        name: `three plain objects, two of them tied on w`,
        enters: [states.tiedObjects],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `Object`, at: 1, w: 1 },
            { kind: `Object`, at: -1, w: 0 },
            { kind: `Object`, at: 0, w: 0 },
          ]),
          ...wholeRead,
        }),
      },
      {
        name: `a string key tied with a number key`,
        enters: [states.tiedKeyKinds],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `number`, at: base.rows[0]!.at, key: `a` },
            { kind: `bigint`, at: base.rows[0]!.at, key: 3 },
          ]),
          ...wholeRead,
        }),
      },
      {
        name: `tied number keys 2 and 10`,
        enters: [states.tiedNumberText],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `number`, at: base.rows[0]!.at, key: 2 },
            { kind: `number`, at: base.rows[0]!.at, key: 10 },
          ]),
          ...wholeRead,
        }),
      },
      {
        name: `tied string keys U+FFFD and an emoji`,
        enters: [states.tiedCodeUnits],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `string`, at: base.rows[0]!.at, key: `�` },
            { kind: `string`, at: base.rows[0]!.at, key: `😀` },
          ]),
          ...wholeRead,
        }),
      },
      {
        // `a` and `B`: English collation puts `a` first, code units `B`.
        name: `locale strings a and B`,
        enters: [states.localeOrder],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `string`, at: -3 },
            { kind: `string`, at: -2 },
          ]),
          ...wholeRead,
          mode: `locale`,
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
    {
      name: `breaks ties in write order`,
      law,
      history: { constructed: `a window into a run of tied numeric kinds` },
      corrupt: answerWith((_history, left, right) => left - right),
    },
    {
      name: `breaks ties in reverse storage-key order`,
      law,
      history: {
        constructed: `a cursor page into a run of tied rows beside a tied held row`,
      },
      corrupt: answerWith((history, left, right) =>
        byStorageKey(history, right, left),
      ),
    },
    {
      name: `breaks ties in core compareKeys order`,
      law,
      history: { constructed: `a string key tied with a number key` },
      // String keys first, and number keys by value.
      corrupt: answerWith((history, left, right) => {
        const [a, b] = [keyOf(history, left), keyOf(history, right)]
        if (typeof a !== typeof b) return typeof a === `string` ? -1 : 1
        return a < b ? -1 : a > b ? 1 : 0
      }),
    },
    {
      name: `breaks ties by number key value`,
      law,
      history: { constructed: `tied number keys 2 and 10` },
      corrupt: answerWith((history, left, right) => {
        const [a, b] = [keyOf(history, left), keyOf(history, right)]
        return typeof a === `number` && typeof b === `number`
          ? a - b
          : byStorageKey(history, left, right)
      }),
    },
    {
      name: `breaks ties in SQLite key order`,
      law,
      history: { constructed: `tied string keys U+FFFD and an emoji` },
      // SQLite compares the stored key text as UTF-8 bytes: by code point.
      corrupt: answerWith((history, left, right) => {
        const [a, b] = [keyOf(history, left), keyOf(history, right)]
        return typeof a === `string` && typeof b === `string`
          ? codeUnitsDisagree(a, b)
            ? -byStorageKey(history, left, right)
            : byStorageKey(history, left, right)
          : byStorageKey(history, left, right)
      }),
    },
    {
      name: `ignores stringSort locale`,
      law,
      history: { constructed: `locale strings a and B` },
      // An adapter that compares every string by code units.
      driver: (history, observe) => driver(history, observe, `lexical`),
    },
    {
      name: `orders two plain objects by write order`,
      law,
      history: { constructed: `three plain objects, two of them tied on w` },
      // A scan's runtime identity, assigned as the rows are read.
      corrupt: answerWith((history, left, right) =>
        history.rows[left]!.kind === `Object` &&
        history.rows[right]!.kind === `Object`
          ? left - right
          : byStorageKey(history, left, right),
      ),
    },
  ],
})
