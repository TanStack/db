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
 * loadSubset(target, { orderBy, cursor, limit: 1 }) // → every whereCurrent row and the first whereFrom row, in that order, for a cursor without a boundary
 * loadSubset(target, { orderBy: [v, w] })  // → rows that v ties (2 and 2n, { a: 1 } and { a: 2 }) in the order of w
 * loadSubset(target, { orderBy: v, offset: 1 }) // → rows tied on every clause by storage key: 10 before 2 before 'a'
 * subscription.requestLimitedSnapshot({ orderBy, limit: 1, minValues: [2] }) // → loadSubset: the rows tied with 2 (2n among them), then '1', of the rows the WHERE keeps
 * loadSubset(target, toTransportedLoadSubsetOptions(request)) // → the rows that loadSubset(target, request) returns
 * loadSubset(target, { orderBy, cursor: { whereCurrent, whereFrom, boundary: [{ a: 1 }] }, limit: 1 }) // → the page of a cursor without a boundary
 * loadSubset(target, { orderBy, limit: 1.25 }) // → rejects as the wire does, as for -1, NaN or Infinity
 * loadSubset(target, { orderBy, limit: 2 ** 60 }) // → admitted: every row in that order, as the wire admits it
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
 * The window is the offset and limit of the request; a cursor request without
 * a boundary returns its complete whereCurrent tie and the first `limit` rows
 * of whereFrom, as `CursorExpressions` describes. The cursor that core sends
 * carries its boundary, the value of the last row a live query holds, and
 * owes the boundary's tie and the rows after it in the core order, whatever
 * the predicates select: the continuation law at the end of the file owns
 * that page. Both laws owe the same rows when the request crosses the
 * coordinator wire, projected for another tab or validated and frozen: a
 * projection that gave a boundary-less cursor an own `boundary`, even an
 * undefined one, would turn it into a continuation from a missing value.
 * Core never sends a boundary that is an object other than a Date, and a
 * caller that sends one owes the page of its predicates: the object-boundary
 * law. A direct call admits the limits that the wire admits, and rejects the
 * others: the limit-admission law.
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
 * driver writes the rows through `applyCommittedTx` into `node:sqlite`, hands
 * the request over as built, projected or validated, and records the keys
 * that `loadSubset` returns, or the error that the wire or the read rejects
 * with. The check compares that sequence with the owed one.
 *
 * Limits: one value shape for each kind, from an integer from -3 to 3, with
 * the strings 1, 3, B, D, a, c, e for lexical order and the letters a, B, c,
 * D, e, F, g for locale order. In each mode the integer's order is the
 * order owed, and the other collation orders some pair the other way (`B`
 * before `a` by code units, `a` before `B` in English); at most one Temporal type in a history, because two
 * Temporal types have no scan order. Binary values, invalid Dates, symbols
 * and other Temporal types are not stored with their kind, so they are not
 * generated. Keys are integers from -12 to 12, `-0`, -2.5, 0.5, 1e21, and
 * strings of at most two characters from a, B, 0, -, é, U+FFFD and an emoji;
 * lone surrogates are not generated. The WHERE prefilter and the cursor
 * predicates are judged by the boolean-arity and cursor owners; here the
 * cursor predicates of the order law select rows by a boolean field, in a
 * cursor without a boundary, and the continuation's WHERE keeps rows by that
 * field. The wire's projection and validation run in this process, with no
 * coordinator and no other tab; the wire's admission of the cursor's own
 * properties is the remote-subset-wire cursor oracle's. One in-memory
 * `node:sqlite` database, no reopen, no host.
 */
import { fc } from '@fast-check/vitest'
import { Temporal } from 'temporal-polyfill'
import { afterEach, beforeEach, vi } from 'vitest'
import { BTreeIndex, IR, createCollection } from '@tanstack/db'
import { differs, oracleProperty, pass } from '../../db/tests/oracle-config'
import {
  SQLiteCorePersistenceAdapter,
  toTransportedLoadSubsetOptions,
  validateRemoteSubsetOptions,
} from '../src'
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
  route: `window` | `cursor` | `continuation`
  // A missing limit reads every row of the window.
  limit: number | undefined
  // The size of a continuation's first page; the other routes ignore it. A
  // continuation's limit is its next page's, at least 1, as
  // `requestLimitedSnapshot` requires.
  first: number
  // How the request reaches the adapter: as built, as
  // `toTransportedLoadSubsetOptions` projects it for another tab, or as a
  // frozen copy after `validateRemoteSubsetOptions` admits it, as the
  // persisted wrapper validates a request it then reads in this tab.
  transport: `direct` | `wire` | `validated`
  // Whether a continuation's live query has a WHERE, which keeps the rows
  // whose `held` is false; the other routes have none.
  filtered: boolean
  // Only a window request carries an offset; a cursor request uses its
  // cursor instead ("The sync layer can use this instead of `cursor`").
  offset: number
  // The boundary that a direct caller sets on a cursor request, of a kind
  // that core sends no cursor for; without one the cursor has no boundary.
  boundary?: ObjectBoundary
}
// An object other than a Date: core builds no `whereCurrent` for one, so it
// never sends a cursor with such a boundary.
type ObjectBoundary = `object` | `nested` | `array` | `nullProto` | `Temporal`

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
function compareFirstClause(history: History, left: Row, right: Row): number {
  if (isNull(left.kind) || isNull(right.kind)) {
    if (isNull(left.kind) && isNull(right.kind)) return 0
    return isNull(left.kind) === (history.nulls === `first`) ? -1 : 1
  }
  const sign = history.direction === `asc` ? 1 : -1
  const [leftClass, leftValue] = sortKey(left)
  const [rightClass, rightValue] = sortKey(right)
  return sign * (leftClass - rightClass || leftValue - rightValue)
}
function compareClauses(history: History, left: Row, right: Row): number {
  return (
    compareFirstClause(history, left, right) ||
    (history.second ? left.w - right.w : 0)
  )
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

// `keys` is the page a request returns; a continuation also owes `next`, the
// page after its first page.
type Owed = { keys: Array<string>; next?: Array<string> }

// Core builds a cursor for a nullish, numeric or string boundary. For an
// array, a plain object or a Temporal value it builds no `whereCurrent`, so
// the request pages by offset alone.
const cursorless = (kind: Kind) =>
  kind === `Array` || kind === `Object` || kind === `Temporal`

// Whether the live query's WHERE keeps a row: every row, or the rows whose
// `held` is false. Both pages hold only kept rows: `where` filters the rows
// that the cursor and the offset then page ("does NOT include cursor
// expressions").
const whereKeeps = (history: History, row: Row) =>
  !history.filtered || !row.held

// The rows a continuation owes, as positions in the owed order: the first
// page, then the next page, both of the rows the WHERE keeps. With a cursor
// the next page is the boundary's tie on the first clause (rows of the first
// page among them, which core skips as sent) and the first `limit` rows after
// it, as `CursorExpressions` describes; without one it is the offset window
// after the first page.
function continuationPages(
  history: History,
): [first: Array<number>, next: Array<number>] {
  const positions = ordered(history, byStorageKey).filter((position) =>
    whereKeeps(history, history.rows[position]!),
  )
  const first = Math.min(history.first, positions.length)
  const limit = history.limit!
  const boundary = history.rows[positions[first - 1]!]!
  const sign = (position: number) =>
    compareFirstClause(history, history.rows[position]!, boundary)
  return [
    positions.slice(0, first),
    cursorless(boundary.kind)
      ? positions.slice(first, first + limit)
      : [
          ...positions.filter((position) => sign(position) === 0),
          ...positions.filter((position) => sign(position) > 0).slice(0, limit),
        ],
  ]
}

function model(history: History): Owed {
  if (history.route !== `continuation`)
    return { keys: owedKeys(history, byStorageKey) }
  const label = (position: number) => keyLabel(history.rows[position]!.key)
  const [first, next] = continuationPages(history)
  return { keys: first.map(label), next: next.map(label) }
}

// A string's value. Lexical strings put digits, then capitals, then small
// letters, so their code-unit order is the integer's while English
// collation puts `a` before `B`: an adapter that collates every string by
// locale returns another order. Locale strings alternate case, so English
// collation keeps the integer's order (a, B, c, …) where code units do not
// (B before a): an adapter that ignores `stringSort: 'locale'` returns
// another order. Two lexical strings are digits, so a numeric string still
// meets the numbers.
const lexicalStrings = [`1`, `3`, `B`, `D`, `a`, `c`, `e`]
const localeLetters = [`a`, `B`, `c`, `D`, `e`, `F`, `g`]
const stringValue = (mode: History[`mode`], at: number) =>
  (mode === `locale` ? localeLetters : lexicalStrings)[at + 3]!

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
function orderByOf(history: History, mode = history.mode): IR.OrderBy {
  return [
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
}

function request(history: History, mode = history.mode): LoadSubsetOptions {
  const orderBy = orderByOf(history, mode)
  return history.route === `window`
    ? { orderBy, limit: history.limit, offset: history.offset }
    : {
        orderBy,
        limit: history.limit,
        cursor: {
          whereCurrent: heldIs(true),
          whereFrom: heldIs(false),
          ...(history.boundary && {
            boundary: boundaryValue(history.boundary, history.rows[0]!.at),
          }),
        },
      }
}

// A boundary value of its shape, built from a generated integer so that it
// can equal a stored row's value: `{ a: at }` and `[at]` are the shapes of an
// Object row and an Array row.
function boundaryValue(shape: ObjectBoundary, at: number): unknown {
  switch (shape) {
    case `object`:
      return { a: at }
    case `nested`:
      return [{ a: at }]
    case `array`:
      return [at]
    case `nullProto`:
      return Object.assign(Object.create(null) as object, { a: at })
    case `Temporal`:
      return Temporal.Instant.fromEpochMilliseconds(at)
  }
}

const target = { kind: `eager`, collectionId: `mixed-kind-order` } as const

// The request that the adapter reads, by the history's transport. The wire
// promises that a projected request keeps its whole meaning, and that
// validation only reads the caller's request: a caller may freeze request
// data, which `LoadSubsetOptions` makes immutable from submission onward, and
// a validated request still reads in this tab. The copy freezes every plain
// container of the request; the expressions stay core's own.
function handOver(
  history: History,
  sent: LoadSubsetOptions,
): LoadSubsetOptions {
  if (history.transport === `wire`)
    return toTransportedLoadSubsetOptions(sent) as LoadSubsetOptions
  if (history.transport === `direct`) return sent
  const copy: LoadSubsetOptions = { ...sent }
  if (sent.cursor) copy.cursor = Object.freeze({ ...sent.cursor })
  if (sent.orderBy) {
    copy.orderBy = sent.orderBy.map((clause) =>
      Object.freeze({
        ...clause,
        compareOptions: Object.freeze({ ...clause.compareOptions }),
      }),
    )
    Object.freeze(copy.orderBy)
  }
  Object.freeze(copy)
  validateRemoteSubsetOptions(copy)
  return copy
}

// A rejection as data: the error's name, and the request field that the wire
// names when it refuses a value (`RemoteSubsetWireValueError.path`).
function rejectionOf(error: unknown): { rejected: string; path?: string } {
  if (!(error instanceof Error)) return { rejected: typeof error }
  const path: unknown = (error as { path?: unknown }).path
  return typeof path === `string`
    ? { rejected: error.name, path }
    : { rejected: error.name }
}

// The real adapter over an in-memory `node:sqlite` database. The checkpoint
// is the settlement of `loadSubset`: its keys, or its rejection, the wire's
// own among them. `strip` is a calibration's change to the request that the
// adapter reads.
async function driver(
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  mode = history.mode,
  strip: (sent: LoadSubsetOptions) => LoadSubsetOptions = (sent) => sent,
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
      if (history.route === `continuation`) {
        await continueFirstPage(adapter, history, observe, strip)
        return
      }
      const rows = await adapter.loadSubset(
        target,
        strip(handOver(history, request(history, mode))),
      )
      observe(`loaded`, { keys: rows.map(({ key }) => keyLabel(key)) })
    } catch (error) {
      observe(`loaded`, rejectionOf(error))
    }
  } finally {
    database.close()
  }
}

/**
 * A continuation pages as a live query does. It reads a first page of
 * `first` rows and takes the ordered value of the page's last row, as the
 * adapter returned it, as the boundary. Then core's own
 * `CollectionSubscription.requestLimitedSnapshot` asks for the next page
 * from that boundary (`minValues`), with the limit and an offset of the rows
 * already acquired, as the ordered loader asks. The subscription's
 * Collection is on demand and holds no row, so the request is the whole
 * page; its `loadSubset` hands the request over by the history's transport
 * (`handOver`), so a projected or validated request owes the same page. A
 * filtered history's live query has its WHERE on both pages: the first
 * page's request and the subscription's `whereExpression`, which core sends
 * as the next request's `where`.
 */
async function continueFirstPage(
  adapter: SQLiteCorePersistenceAdapter,
  history: History,
  observe: (checkpoint: string, value: unknown) => void,
  strip: (sent: LoadSubsetOptions) => LoadSubsetOptions,
): Promise<void> {
  const orderBy = orderByOf(history)
  const where = history.filtered ? heldIs(false) : undefined
  const firstPage = await adapter.loadSubset(target, {
    where,
    orderBy,
    limit: history.first,
  })
  observe(`loaded`, { keys: firstPage.map(({ key }) => keyLabel(key)) })
  const requests: Array<LoadSubsetOptions> = []
  const source = createCollection<Record<string, unknown>, Key>({
    id: `mixed-kind-continuation`,
    getKey: (row) => row.key as Key,
    syncMode: `on-demand`,
    sync: {
      sync: ({ markReady }) => {
        markReady()
        return {
          loadSubset: (sent) => {
            requests.push(sent)
            return true
          },
        }
      },
    },
  })
  const subscription = source.subscribeChanges(() => {}, {
    includeInitialState: false,
    whereExpression: where,
  })
  try {
    await source.preload()
    subscription.setOrderByIndex(
      source.createIndex((row) => row.v, { indexType: BTreeIndex }),
    )
    subscription.requestLimitedSnapshot({
      orderBy,
      limit: history.limit!,
      minValues: [(firstPage.at(-1)!.value as { v?: unknown }).v],
      offset: firstPage.length,
    })
    const next = await adapter.loadSubset(
      target,
      strip(handOver(history, requests[0]!)),
    )
    observe(`continued`, { keys: next.map(({ key }) => keyLabel(key)) })
  } catch (error) {
    observe(`continued`, rejectionOf(error))
  } finally {
    subscription.unsubscribe()
    await source.cleanup()
  }
}

const law = `mixed-kind order`
const continuationLaw = `cursor continuation`
const objectBoundaryLaw = `object boundary`

// The returned keys must be the owed keys in the owed order. A key twice, a
// key left out, or two tied rows swapped each break the law.
const checkKeys =
  (name: string) =>
  (
    _history: History,
    trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
    owed: Owed,
  ) => {
    const seen = trace.find(({ checkpoint }) => checkpoint === `loaded`)?.value
    return differs(`loaded`, name, seen, { keys: owed.keys }) ?? pass
  }
const check = checkKeys(law)

// Both pages must be the owed pages, key for key in the owed order: a skipped
// row, a row out of order, a row twice, a page that stops early or runs past
// its limit, or a rejection breaks the law.
function checkContinuation(
  _history: History,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: Owed,
) {
  const seen = (checkpoint: string) =>
    trace.find((entry) => entry.checkpoint === checkpoint)?.value
  return (
    differs(`loaded`, continuationLaw, seen(`loaded`), { keys: owed.keys }) ??
    differs(`continued`, continuationLaw, seen(`continued`), {
      keys: owed.next,
    }) ??
    pass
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
  tieCutWindow: `a window cuts through a run of tied rows`,
  tieCutCursor: `a cursor page's limit cuts through a run of tied whereFrom rows`,
  tiedObjects: `two plain objects that the first clause ties`,
  tiedKeyKinds: `a number key and a string key on two tied rows`,
  tiedNumberText: `two tied number keys whose decimal text and value disagree`,
  tiedCodeUnits: `two tied string keys whose UTF-16 and UTF-8 order disagree`,
  localeOrder: `two locale strings whose code-unit order is not their locale order`,
  lexicalOrder: `two lexical strings whose English order is not their code-unit order`,
  wireCursor: `a cursor without a boundary across the wire beside a held row`,
} as const

// Whether two string rows of a locale history order one way by English
// collation (their integers) and the other way by code units.
const localeDisagrees = (history: History, left: Row, right: Row) =>
  history.mode === `locale` &&
  left.kind === `string` &&
  right.kind === `string` &&
  left.at < right.at &&
  stringValue(`locale`, left.at) > stringValue(`locale`, right.at)

// Whether two string rows of a lexical history order one way by code units
// (their integers) and the other way by English collation.
const lexicalDisagrees = (history: History, left: Row, right: Row) =>
  history.mode === `lexical` &&
  left.kind === `string` &&
  right.kind === `string` &&
  left.at < right.at &&
  stringValue(`lexical`, left.at).localeCompare(
    stringValue(`lexical`, right.at),
    `en`,
  ) > 0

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
  add(
    rows.some((left) =>
      rows.some((right) => lexicalDisagrees(history, left, right)),
    ),
    states.lexicalOrder,
  )
  add(
    history.route === `cursor` &&
      history.transport === `wire` &&
      rows.some(({ held }) => held),
    states.wireCursor,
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
  first: fc.constant(1),
  transport: fc.constantFrom(
    `direct` as const,
    `wire` as const,
    `validated` as const,
  ),
  filtered: fc.constant(false),
})
// A continuation history: a first page of one row up to every row, and a
// next page of any limit from 1, with or without a WHERE.
const arbitraryContinuation: fc.Arbitrary<History> = fc.record({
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
  route: fc.constant(`continuation` as const),
  limit: fc.integer({ min: 1, max: maxRows }),
  offset: fc.constant(0),
  first: fc.integer({ min: 1, max: maxRows }),
  transport: fc.constantFrom(
    `direct` as const,
    `wire` as const,
    `validated` as const,
  ),
  filtered: fc.boolean(),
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

// A wrong page, as positions, in place of the returned keys.
const answerFrom =
  (positions: (history: History) => Array<number>) =>
  (
    trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
    history: History,
  ) =>
    trace.map((entry) =>
      entry.checkpoint === `loaded`
        ? {
            ...entry,
            value: {
              keys: positions(history).map((position) =>
                keyLabel(history.rows[position]!.key),
              ),
            },
          }
        : entry,
    )
// A wrong tie rule's answer in place of the returned keys.
const answerWith = (tie: TieRule) =>
  answerFrom((history) => returned(history, tie))
const keyOf = (history: History, position: number) =>
  history.rows[position]!.key

oracleProperty({
  id: `sqlite-persistence.mixed-kind-order`,
  law: {
    statement: `For every set of rows stored through SQLite persistence under string or number keys, whose ordered values are numbers, bigints, booleans, Dates, NaN, the infinities, arrays, plain objects, one Temporal type, strings, nulls or missing fields, loadSubset returns the rows of its offset window, or the cursor page of a cursor without a boundary (every whereCurrent row and the first limit whereFrom rows), in the core mixed-kind order: numeric, array, plain object, Temporal, string, with the numeric class by value, a Date as its timestamp and NaN after Infinity, and two plain objects tied; nulls first or last as requested in either direction; descending reverses the other places; a second clause orders the rows that the first ties; and rows tied on every clause come in storage-key order, in either direction: every number key before every string key, a number key by its decimal text with -0 as -0, and text by UTF-16 code units. It returns the same rows for the request as built, as toTransportedLoadSubsetOptions projects it for the coordinator wire, and as a frozen copy after validateRemoteSubsetOptions admits it.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: the SQLite persistence path follows the core mixed-kind order, which comparison.mixed-kind-order in packages/db/tests/comparison-oracle.property.test.ts states. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-10: "Stable ordering is good": rows that a subset read ties come back in storage-key order, so offset pages neither repeat nor skip a tied row. CompareOptions.nulls places nulls; an OrderBy compares its clauses in turn; LoadSubsetOptions documents offset and cursor as alternatives, and CursorExpressions the whereCurrent tie and the whereFrom rows. remote-subset-wire: the projection carries values "whose complete semantics survive a coordinator transport boundary", and validation, which the persisted wrapper runs before it reads a request in this tab, keeps "read-only input behavior" (docs/contributing/oracle-reviews/issue-2034-wire-validation-work.md); LoadSubsetOptions makes request data immutable, so a caller may freeze it.`,
    limits: `One value shape for each kind, built from an integer from -3 to 3; the strings 1, 3, B, D, a, c, e for lexical order, whose English order differs from their code-unit order, and for locale order the letters a, B, c, D, e, F, g, whose code-unit order differs from their English order; at most one Temporal type in a history; one in-memory node:sqlite database without reopen. Keys are integers from -12 to 12, -0, -2.5, 0.5, 1e21, and strings of at most two characters from a, B, 0, -, é, U+FFFD and an emoji; no lone surrogates. Binary values, invalid Dates, symbols and Temporal types other than Instant and PlainDate are not stored with their kind and are not generated. The WHERE prefilter and the cursor predicates belong to the boolean-arity and cursor owners; a cursor with a boundary belongs to sqlite-persistence.cursor-continuation. A read without an orderBy owes no order and is not generated.`,
  },
  owns: [
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset`,
    `src/remote-subset-wire.ts#projectCursor`,
  ],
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
        // The projected cursor must stay without a boundary: with one, even
        // an undefined one, the adapter pages from the boundary instead.
        name: `a one-row cursor page across the wire beside a held row`,
        enters: [states.wireCursor, states.cursorPage],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `Object`, at: 0, held: true },
            { kind: `Date`, at: low(base) },
            { kind: `number`, at: low(base) + 1 },
          ]),
          route: `cursor`,
          limit: 1,
          transport: `wire`,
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
      {
        // `B` and `a`: code units put `B` first, English collation `a`.
        name: `lexical strings B and a`,
        enters: [states.lexicalOrder],
        build: (base): History => ({
          ...withRows(base, [
            { kind: `string`, at: -1 },
            { kind: `string`, at: 1 },
          ]),
          ...wholeRead,
          mode: `lexical`,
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
      name: `collates lexical strings by locale`,
      law,
      history: { constructed: `lexical strings B and a` },
      // An adapter that collates every string in English.
      driver: (history, observe) => driver(history, observe, `locale`),
    },
    {
      // The wire's projection with an own `boundary: undefined`, which turns
      // a caller's cursor into a continuation from a missing value.
      name: `adds an undefined boundary across the wire`,
      law,
      history: {
        constructed: `a one-row cursor page across the wire beside a held row`,
      },
      driver: (history, observe) =>
        driver(history, observe, history.mode, (sent) => ({
          ...sent,
          cursor: sent.cursor && { ...sent.cursor, boundary: undefined },
        })),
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

/**
 * The continuation law. A live query pages a persisted column from the
 * boundary of the last page it holds: `requestLimitedSnapshot` sends the
 * cursor that core builds from that value, so the next page owes the rows
 * that tie the boundary on the first clause and the first `limit` rows
 * after them, in the core order. In a column that mixes kinds, the rows
 * after a number can be strings or arrays, and a row of another numeric kind
 * can tie it (`2n` beside `2`); a page that leaves one out loses it for every
 * later page too, since each later boundary is past it. The `whereFrom` and
 * `whereCurrent` predicates cannot say this: WHERE compares across kinds by
 * JavaScript coercion (`'1' > 2` is false, `2n == 2` is not WHERE equality),
 * and it throws for a Temporal value beside a number.
 *
 * A live query's WHERE filters both pages. The boundary path reads `where`
 * once and cuts it by the comparator, so a read that dropped `where` would
 * page the rows the WHERE excludes: one that ties the boundary, and ones
 * after it. The grammar's WHERE keeps the rows whose `held` is false, so its
 * excluded rows fall on either side of the boundary and in its tie.
 *
 * The model and grammar are the ones above, with the continuation route and
 * the exact pages of `continuationPages` over the rows the WHERE keeps. The
 * driver runs core's own request, so the cursor is the one a live query
 * sends, and hands it over as sent, projected, or frozen and validated. The
 * states say what the next page holds: a row of another class after the
 * boundary, a row of another numeric kind that ties it, a row of its own kind
 * (the nearby case that must keep passing), a row of the first page that
 * ties it, a nullish boundary, a boundary that core sends no cursor for, a
 * limit that leaves rows after the boundary out, and the rows the WHERE
 * excludes before, at and after the boundary. A validated request with a
 * boundary must validate frozen: a validation that wrote its result back
 * would throw there.
 */
const continuationStates = {
  crossClass: `an owed row of another class after the boundary`,
  numericTie: `an owed row of another numeric kind that ties the boundary`,
  sameKind: `an owed row of the boundary's kind after it`,
  temporalBeside: `a Temporal value in a column whose boundary has a cursor`,
  tieOnFirstPage: `a row of the first page other than the boundary that ties it`,
  nullishBoundary: `a nullish boundary with rows after it`,
  noCursor: `a boundary that core sends no cursor for, with rows after it`,
  cutAfter: `a limit that leaves out rows after the boundary`,
  wireTie: `a request across the wire whose next page holds a row of another numeric kind that ties the boundary`,
  validatedBoundary: `a frozen request whose cursor carries its boundary, validated for the wire`,
  excludedBefore: `a row the WHERE excludes before the boundary`,
  excludedTie: `a row the WHERE excludes that ties the boundary`,
  excludedAfter: `a row the WHERE excludes among the first limit rows after the boundary`,
} as const

const kindClass = (kind: Kind) =>
  classes.findIndex((members) => members.includes(kind))

function reachedContinuation(history: History): Array<string> {
  const [first, next] = continuationPages(history)
  const boundary = history.rows[first.at(-1)!]!
  const sign = (row: Row) => compareFirstClause(history, row, boundary)
  const rowsOf = (positions: Array<number>) =>
    positions.map((position) => history.rows[position]!)
  const after = rowsOf(next).filter((row) => sign(row) > 0)
  const reachedStates: Array<string> = []
  const add = (condition: boolean, state: string) => {
    if (condition) reachedStates.push(state)
  }
  if (cursorless(boundary.kind)) {
    add(next.length > 0, continuationStates.noCursor)
    return reachedStates
  }
  add(
    isNull(boundary.kind) && after.length > 0,
    continuationStates.nullishBoundary,
  )
  add(
    history.rows.some(({ kind }) => kind === `Temporal`),
    continuationStates.temporalBeside,
  )
  add(
    after.some(
      (row) =>
        !isNull(row.kind) && kindClass(row.kind) !== kindClass(boundary.kind),
    ),
    continuationStates.crossClass,
  )
  add(
    !isNull(boundary.kind) &&
      rowsOf(next).some(
        (row) =>
          row.kind !== boundary.kind && !isNull(row.kind) && sign(row) === 0,
      ),
    continuationStates.numericTie,
  )
  add(
    after.some((row) => row.kind === boundary.kind),
    continuationStates.sameKind,
  )
  add(
    rowsOf(first.slice(0, -1)).some((row) => sign(row) === 0),
    continuationStates.tieOnFirstPage,
  )
  add(
    history.rows.filter((row) => whereKeeps(history, row) && sign(row) > 0)
      .length > after.length,
    continuationStates.cutAfter,
  )
  add(
    history.transport === `wire` &&
      reachedStates.includes(continuationStates.numericTie),
    continuationStates.wireTie,
  )
  add(history.transport === `validated`, continuationStates.validatedBoundary)
  // The rows the WHERE excludes, by their side of the boundary. An excluded
  // row after it counts when a read that dropped the WHERE would page it.
  const excluded = ordered(history, byStorageKey)
    .map((position) => history.rows[position]!)
    .filter((row) => !whereKeeps(history, row))
  add(
    excluded.some((row) => sign(row) < 0),
    continuationStates.excludedBefore,
  )
  add(
    excluded.some((row) => sign(row) === 0),
    continuationStates.excludedTie,
  )
  add(
    ordered(history, byStorageKey)
      .map((position) => history.rows[position]!)
      .filter((row) => sign(row) > 0)
      .slice(0, history.limit)
      .some((row) => !whereKeeps(history, row)),
    continuationStates.excludedAfter,
  )
  return reachedStates
}

// The first page ends at the `at`-th of the `added` rows that the WHERE
// keeps, in the owed order; the next page's limit reaches every later row
// unless the history sets it.
function continueAtAdded(
  history: History,
  added: number,
  at = 0,
  limit = maxRows,
): History {
  const firstAdded = history.rows.length - added
  const position = ordered(history, byStorageKey)
    .filter((index) => whereKeeps(history, history.rows[index]!))
    .map((index, place) => [index, place] as const)
    .filter(([index]) => index >= firstAdded)[at]![1]
  return {
    ...history,
    route: `continuation`,
    offset: 0,
    first: position + 1,
    limit,
  }
}

// A continuation calibration's wrong next page in place of the returned one.
const nextPage =
  (pages: (history: History) => Array<number>) =>
  (
    trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
    history: History,
  ) =>
    trace.map((entry) =>
      entry.checkpoint === `continued`
        ? {
            ...entry,
            value: {
              keys: pages(history).map((position) =>
                keyLabel(history.rows[position]!.key),
              ),
            },
          }
        : entry,
    )

oracleProperty({
  id: `sqlite-persistence.cursor-continuation`,
  law: {
    statement: `For every set of rows stored through SQLite persistence as in sqlite-persistence.mixed-kind-order, every live query with or without a WHERE, every first page that loadSubset returns for its WHERE, an orderBy and a limit, and the next request that CollectionSubscription.requestLimitedSnapshot sends from the ordered value of that page's last row (the boundary), with the WHERE, a limit from 1 and the offset of the first page, handed to the adapter as sent, as toTransportedLoadSubsetOptions projects it for the coordinator wire, or as a frozen copy after validateRemoteSubsetOptions admits it, loadSubset returns, in the core mixed-kind order and of the rows that the WHERE keeps, every row that ties the boundary on the first clause and then the first limit rows that the order puts after it. When the boundary is an array, a plain object or a Temporal value, for which core sends no cursor, it returns the limit rows after the first page.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: a SQLite cursor continuation returns the rows that follow the boundary in core's order ("we definitely should support that for true cursor pagination"). Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-09: the order across kinds is the core mixed-kind order, as in sqlite-persistence.mixed-kind-order. CursorExpressions: whereCurrent holds the rows equal to the boundary and whereFrom the rows strictly after it; the cursor page of sqlite-persistence.mixed-kind-order is every whereCurrent row and the first limit whereFrom rows. LoadSubsetOptions: a request without a cursor pages by offset. LoadSubsetOptions.where: the filter, which does not include the cursor expressions. remote-subset-wire: the projection carries values "whose complete semantics survive a coordinator transport boundary", so the projected request owes the same page, and validation keeps "read-only input behavior" (docs/contributing/oracle-reviews/issue-2034-wire-validation-work.md), so a frozen request validates and owes the same page.`,
    limits: `The value shapes, keys and database of sqlite-persistence.mixed-kind-order. One first page and one continuation, without optimistic rows, and the stored rows do not change between the pages. The WHERE is one equality on a boolean field of the stored row (held = false); a WHERE over the ordered column, or one that keeps no row, is not generated (an empty first page establishes no boundary, so such a history continues without its WHERE). The subscription's Collection holds no row, so core's local page and the rows it has sent do not change the request. A cursor that carries no boundary, as a caller can build one by hand, is the cursor page of sqlite-persistence.mixed-kind-order. A continuation reads and decodes every row that passes the WHERE, so a page costs the whole filtered result; no work law bounds it (maintainer decision 2026-12-16: a stated limit, a SQL prefilter is the follow-up #2609).`,
  },
  owns: [
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset`,
    `src/remote-subset-wire.ts#projectCursor`,
  ],
  histories: {
    arbitrary: arbitraryContinuation,
    runs: 50,
    fixedSeeds: [25500001],
    states: Object.values(continuationStates),
    fixed: [
      {
        // The reported page: 2 sorts before '1', and the continuation from 2
        // must return '1'.
        name: `a continuation from 2 to the string 1`,
        history: {
          direction: `asc`,
          nulls: `first`,
          mode: `lexical`,
          temporal: `Temporal.Instant`,
          rows: [
            { kind: `number`, at: 2, w: 0, held: false, key: 1 },
            { kind: `string`, at: -3, w: 0, held: false, key: 2 },
          ],
          second: false,
          route: `continuation`,
          limit: 1,
          offset: 0,
          first: 1,
          transport: `direct`,
          filtered: false,
        },
      },
    ],
    constructed: [
      {
        // The string is '1' (lexical) or 'a' (locale). Each sorts after 2,
        // but '1' coerces below 2 and 'a' compares false with it, so the
        // cursor predicates (`gt` ascending, `lt` descending) leave the row
        // after the boundary out in either direction; '3' would pass `gt`.
        name: `a continuation from a number to a string`,
        enters: [continuationStates.crossClass],
        build: (base): History =>
          continueAtAdded(
            withRows(base, [
              { kind: `number`, at: 2 },
              { kind: `string`, at: -3 },
            ]),
            2,
          ),
      },
      {
        // Ascending, so the number is the boundary: an array boundary has
        // no cursor.
        name: `a continuation from a number to an array`,
        enters: [continuationStates.crossClass],
        build: (base): History =>
          continueAtAdded(
            withRows({ ...base, direction: `asc` }, [
              { kind: `number`, at: 2 },
              { kind: `Array`, at: -2 },
            ]),
            2,
          ),
      },
      {
        name: `a continuation from a number to a bigint that ties it`,
        enters: [continuationStates.numericTie],
        build: (base): History =>
          continueAtAdded(
            withRows(base, [
              { kind: `number`, at: base.rows[0]!.at },
              { kind: `bigint`, at: base.rows[0]!.at },
            ]),
            2,
          ),
      },
      {
        // Ascending, so the number is the boundary and the Temporal value
        // follows it.
        name: `a continuation from a number beside a Temporal value`,
        enters: [continuationStates.temporalBeside],
        build: (base): History =>
          continueAtAdded(
            withRows({ ...base, direction: `asc` }, [
              { kind: `number`, at: low(base) },
              { kind: `Temporal`, at: low(base) },
            ]),
            2,
          ),
      },
      {
        // Only these three rows, so no row of another kind follows.
        name: `a continuation through three numbers`,
        enters: [continuationStates.sameKind],
        build: (base): History =>
          continueAtAdded(
            withRows({ ...base, rows: [] }, [
              { kind: `number`, at: -1 },
              { kind: `number`, at: 0 },
              { kind: `number`, at: 1 },
            ]),
            3,
          ),
      },
      {
        name: `a continuation of one row through three numbers`,
        enters: [continuationStates.cutAfter, continuationStates.sameKind],
        build: (base): History =>
          continueAtAdded(
            withRows({ ...base, rows: [] }, [
              { kind: `number`, at: -1 },
              { kind: `number`, at: 0 },
              { kind: `number`, at: 1 },
            ]),
            3,
            0,
            1,
          ),
      },
      {
        name: `a continuation across the wire from a number to a bigint that ties it`,
        enters: [continuationStates.wireTie, continuationStates.numericTie],
        build: (base): History => ({
          ...continueAtAdded(
            withRows(base, [
              { kind: `number`, at: base.rows[0]!.at },
              { kind: `bigint`, at: base.rows[0]!.at },
            ]),
            2,
          ),
          transport: `wire`,
        }),
      },
      {
        // The frozen request must validate without a write, and still owe
        // the page across the tie.
        name: `a validated continuation from a number to a bigint that ties it`,
        enters: [
          continuationStates.validatedBoundary,
          continuationStates.numericTie,
        ],
        build: (base): History => ({
          ...continueAtAdded(
            withRows(base, [
              { kind: `number`, at: base.rows[0]!.at },
              { kind: `bigint`, at: base.rows[0]!.at },
            ]),
            2,
          ),
          transport: `validated`,
        }),
      },
      {
        // The boundary is the kept number at `at`. In either direction the
        // WHERE excludes a number on each side of it and a bigint that ties
        // it; a kept Date ties the excluded row past `at`.
        name: `a filtered continuation between excluded rows`,
        enters: [
          continuationStates.excludedBefore,
          continuationStates.excludedTie,
          continuationStates.excludedAfter,
        ],
        build: (base): History => {
          const at = Math.max(-2, low(base))
          return continueAtAdded(
            withRows({ ...base, filtered: true }, [
              { kind: `number`, at: at - 1, held: true },
              { kind: `number`, at },
              { kind: `bigint`, at, held: true },
              { kind: `number`, at: at + 1, held: true },
              { kind: `Date`, at: at + 1 },
            ]),
            5,
            base.direction === `asc` ? 0 : 1,
          )
        },
      },
      {
        // The second clause orders the tied pair, and the first page ends at
        // the second of them, so the first comes again.
        name: `a continuation from the second of two tied rows`,
        enters: [continuationStates.tieOnFirstPage],
        build: (base): History =>
          continueAtAdded(
            withRows({ ...base, second: true }, [
              { kind: `number`, at: base.rows[0]!.at, w: 0 },
              { kind: `bigint`, at: base.rows[0]!.at, w: 1 },
            ]),
            2,
            1,
          ),
      },
      {
        name: `a continuation from a null`,
        enters: [continuationStates.nullishBoundary],
        build: (base): History =>
          continueAtAdded(
            withRows({ ...base, nulls: `first` }, [
              { kind: `null`, at: 0 },
              { kind: `number`, at: base.rows[0]!.at },
            ]),
            2,
          ),
      },
      {
        name: `a continuation from an array`,
        enters: [continuationStates.noCursor],
        build: (base): History =>
          continueAtAdded(
            withRows({ ...base, direction: `asc` }, [
              { kind: `Array`, at: base.rows[0]!.at },
              { kind: `string`, at: base.rows[0]!.at },
            ]),
            2,
          ),
      },
    ],
  },
  // A WHERE that keeps no row leaves an empty first page, which establishes
  // no boundary, so a live query has nothing to continue from: such a
  // history continues without its WHERE.
  resolve: (history) =>
    history.rows.some((row) => whereKeeps(history, row))
      ? history
      : { ...history, filtered: false },
  model,
  reached: reachedContinuation,
  driver: (history, observe) => driver(history, observe),
  check: checkContinuation,
  calibrations: [
    {
      name: `stops after the first page`,
      law: continuationLaw,
      history: { constructed: `a continuation through three numbers` },
      corrupt: nextPage(() => []),
    },
    {
      name: `returns the next rows out of order`,
      law: continuationLaw,
      history: { constructed: `a continuation through three numbers` },
      corrupt: nextPage((history) => continuationPages(history)[1].reverse()),
    },
    {
      name: `returns every row after the boundary`,
      law: continuationLaw,
      history: {
        constructed: `a continuation of one row through three numbers`,
      },
      corrupt: nextPage(
        (history) => continuationPages({ ...history, limit: maxRows })[1],
      ),
    },
    {
      name: `leaves out the rows of the first page that tie the boundary`,
      law: continuationLaw,
      history: {
        constructed: `a continuation from the second of two tied rows`,
      },
      corrupt: nextPage((history) => {
        const [first, next] = continuationPages(history)
        return next.filter((position) => !first.includes(position))
      }),
    },
    {
      // The cursor without its boundary: the adapter evaluates whereFrom and
      // whereCurrent as WHERE predicates, and `eq` leaves `2n` behind 2.
      name: `pages with the cursor predicates`,
      law: continuationLaw,
      history: {
        constructed: `a continuation from a number to a bigint that ties it`,
      },
      driver: (history, observe) =>
        driver(history, observe, history.mode, (sent) => ({
          ...sent,
          cursor: sent.cursor && {
            whereFrom: sent.cursor.whereFrom,
            whereCurrent: sent.cursor.whereCurrent,
          },
        })),
    },
    {
      // A boundary read of every stored row, as if `where` were not sent.
      name: `pages from the boundary without the WHERE`,
      law: continuationLaw,
      history: { constructed: `a filtered continuation between excluded rows` },
      driver: (history, observe) =>
        driver(history, observe, history.mode, (sent) => ({
          ...sent,
          where: undefined,
        })),
    },
    {
      // A validation that writes its result back to the caller's cursor.
      name: `writes the boundary back to a validated cursor`,
      law: continuationLaw,
      history: {
        constructed: `a validated continuation from a number to a bigint that ties it`,
      },
      driver: (history, observe) =>
        driver(history, observe, history.mode, (sent) => {
          Object.assign(sent.cursor!, { boundary: sent.cursor!.boundary })
          return sent
        }),
    },
  ],
})

/**
 * The object-boundary law. A direct caller may set a cursor's `boundary` to
 * a value that core never sends: an object other than a Date, for which
 * core builds no `whereCurrent`, so a live query pages past such a value by
 * offset alone. `CursorExpressions` says that a caller that sets `boundary`
 * builds both expressions from it, so the page is the one those expressions
 * select: every whereCurrent row and the first `limit` whereFrom rows, in
 * the core order, as for a cursor without a boundary. The comparator cannot
 * stand in for them here. It orders two plain objects by runtime identity,
 * which each read assigns anew, so a boundary `[{ a: 1 }]` ties no stored
 * `[{ a: 1 }]`: a page from it skips that row, or repeats it.
 *
 * The model is the cursor page of `returned` above, and the grammar is its
 * cursor route with a boundary of each shape, built from the first row's
 * integer, so that it can equal an Object or Array row's value. The wire
 * projects a plain object and an array, and refuses a null-prototype object
 * and a Temporal value (an admission that the remote-subset-wire cursor
 * oracle owns), so those boundaries reach the adapter only directly.
 */
const objectBoundaryStates = {
  object: `a plain-object boundary beside a stored plain object`,
  nested: `an array boundary that holds a plain object, beside a stored array`,
  array: `an array boundary beside a stored array`,
  nullProto: `a null-prototype boundary`,
  temporal: `a Temporal boundary`,
  wire: `an object boundary across the wire`,
  validated: `a frozen object boundary validated for the wire`,
  cut: `an object-boundary page cut by its limit beside a whereCurrent row`,
} as const

function reachedObjectBoundary(history: History): Array<string> {
  const has = (kind: Kind) => history.rows.some((row) => row.kind === kind)
  const fromRows = history.rows.filter(({ held }) => !held).length
  return [
    [
      history.boundary === `object` && has(`Object`),
      objectBoundaryStates.object,
    ],
    [
      history.boundary === `nested` && has(`Array`),
      objectBoundaryStates.nested,
    ],
    [history.boundary === `array` && has(`Array`), objectBoundaryStates.array],
    [history.boundary === `nullProto`, objectBoundaryStates.nullProto],
    [history.boundary === `Temporal`, objectBoundaryStates.temporal],
    [history.transport === `wire`, objectBoundaryStates.wire],
    [history.transport === `validated`, objectBoundaryStates.validated],
    [
      history.rows.some(({ held }) => held) &&
        history.limit !== undefined &&
        history.limit < fromRows,
      objectBoundaryStates.cut,
    ],
  ].flatMap(([condition, state]) => (condition ? [state as string] : []))
}

const arbitraryObjectBoundary: fc.Arbitrary<History> = fc.record({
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
  route: fc.constant(`cursor` as const),
  limit: fc.option(fc.integer({ min: 0, max: maxRows }), { nil: undefined }),
  offset: fc.integer({ min: 0, max: maxRows }),
  first: fc.constant(1),
  transport: fc.constantFrom(
    `direct` as const,
    `wire` as const,
    `validated` as const,
  ),
  filtered: fc.constant(false),
  boundary: fc.constantFrom(
    `object` as const,
    `nested` as const,
    `array` as const,
    `nullProto` as const,
    `Temporal` as const,
  ),
})

// A whereFrom number below every stored plain object and array, a held
// plain object and a whereFrom array whose values equal the boundary's
// integer, and a whereFrom string after them, with a page of one whereFrom
// row: the comparator's page from the boundary holds neither the number
// (ascending) nor the string (descending), and the predicates' page holds
// the first of them in the order.
const besideObjectRows = (
  base: History,
  boundary: ObjectBoundary,
  transport: History[`transport`] = `direct`,
): History => ({
  ...withRows(base, [
    { kind: `number`, at: low(base) },
    { kind: `Object`, at: base.rows[0]!.at, held: true },
    { kind: `Array`, at: base.rows[0]!.at },
    { kind: `string`, at: 0 },
  ]),
  route: `cursor`,
  limit: 1,
  transport,
  boundary,
})

oracleProperty({
  id: `sqlite-persistence.cursor-object-boundary`,
  law: {
    statement: `For every set of rows stored through SQLite persistence and every loadSubset cursor request whose boundary is an object other than a Date (a plain object, an array, an array that holds a plain object, a null-prototype object or a Temporal value), loadSubset returns the page of the cursor's predicates, as for a cursor without a boundary: every whereCurrent row and the first limit whereFrom rows, in the core mixed-kind order with rows tied on every clause in storage-key order. It returns the same rows for the request as built and, for a plain object or an array, as projected for the coordinator wire or frozen and validated.`,
    authority: `CursorExpressions.boundary: "A caller that sets it builds both expressions from it." Core builds no whereCurrent for an object other than a Date (buildCursorCurrent), so it never sends such a boundary. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: a direct caller's boundary outside core's cursor kinds pages by the caller's whereFrom and whereCurrent. The order of the page is sqlite-persistence.mixed-kind-order's.`,
    limits: `The predicates select by a boolean field, standing for predicates that the caller builds from the boundary. One value of each shape, built from the first row's integer, so it equals at most the stored Object or Array rows of that integer. The wire refuses a null-prototype or Temporal boundary, which the remote-subset-wire cursor oracle owns, so those are sent only directly. A boundary of a kind that core sends belongs to sqlite-persistence.cursor-continuation. The rows, keys and collations are the mixed-kind order law's.`,
  },
  owns: [`src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset`],
  histories: {
    arbitrary: arbitraryObjectBoundary,
    runs: 30,
    fixedSeeds: [25500001],
    states: Object.values(objectBoundaryStates),
    constructed: [
      {
        name: `a plain-object boundary beside a held plain object`,
        enters: [objectBoundaryStates.object, objectBoundaryStates.cut],
        build: (base): History => besideObjectRows(base, `object`),
      },
      {
        name: `an array boundary that holds a plain object`,
        enters: [objectBoundaryStates.nested, objectBoundaryStates.cut],
        build: (base): History => besideObjectRows(base, `nested`),
      },
      {
        name: `an array boundary beside a stored array`,
        enters: [objectBoundaryStates.array, objectBoundaryStates.cut],
        build: (base): History => besideObjectRows(base, `array`),
      },
      {
        name: `a null-prototype boundary`,
        enters: [objectBoundaryStates.nullProto, objectBoundaryStates.cut],
        build: (base): History => besideObjectRows(base, `nullProto`),
      },
      {
        name: `a Temporal boundary`,
        enters: [objectBoundaryStates.temporal, objectBoundaryStates.cut],
        build: (base): History => besideObjectRows(base, `Temporal`),
      },
      {
        name: `a plain-object boundary across the wire`,
        enters: [objectBoundaryStates.wire, objectBoundaryStates.object],
        build: (base): History => besideObjectRows(base, `object`, `wire`),
      },
      {
        name: `a frozen nested boundary validated for the wire`,
        enters: [objectBoundaryStates.validated, objectBoundaryStates.nested],
        build: (base): History => besideObjectRows(base, `nested`, `validated`),
      },
    ],
  },
  // The wire refuses a null-prototype or Temporal boundary, so a request
  // that carries one is sent directly.
  resolve: (history): History =>
    history.boundary === `nullProto` || history.boundary === `Temporal`
      ? { ...history, transport: `direct` }
      : history,
  model,
  reached: reachedObjectBoundary,
  driver: (history, observe) => driver(history, observe),
  check: checkKeys(objectBoundaryLaw),
  calibrations: [
    {
      name: `leaves out the whereCurrent rows`,
      law: objectBoundaryLaw,
      history: {
        constructed: `a plain-object boundary beside a held plain object`,
      },
      corrupt: answerFrom((history) =>
        returned(history, byStorageKey).filter(
          (position) => !history.rows[position]!.held,
        ),
      ),
    },
    {
      name: `returns every whereFrom row`,
      law: objectBoundaryLaw,
      history: { constructed: `an array boundary that holds a plain object` },
      corrupt: answerFrom((history) =>
        returned({ ...history, limit: undefined }, byStorageKey),
      ),
    },
  ],
})

/**
 * The limit-admission law. A request's limit, and a window's offset, are
 * window counts, and the adapter admits them by one rule on a direct call
 * and across the coordinator wire. Core sends a live query's limit as the
 * integer that `normalizeWindowCount` admits, below 2^63 and often past
 * 2^53, and adds the Collection's pending optimistic rows to it, so the sum
 * can reach 2^63: `.limit(2 ** 63 - 1024)` with 600 pending inserts sends
 * `limit: 2 ** 63`. Every such count is an exact double, and one past the
 * rows is the whole read, as core's own ordered snapshot reads every row for
 * a prefix of 2^63 or more (`readOrderedSnapshot`). A direct caller can also
 * send `limit: 1.25`, and the adapter's two cursor paths would count it
 * differently: `slice` keeps two whereFrom rows of `[1, 2, 3]`, and a
 * countdown past the boundary keeps three. So a finite non-negative integer,
 * -0 among them, owes that count's page, and any other count (a fraction, a
 * negative number, NaN or an infinity) rejects the call with the wire's
 * `RemoteSubsetWireValueError` at the refused field before any row is
 * returned.
 *
 * The model is the page law above for an admitted count, and the rejection
 * at `options.limit` or `options.offset` for any other. The grammar draws a
 * request of every route, offset window, cursor without a boundary, and the
 * continuation that core sends with its boundary, handed over directly,
 * across the wire or validated, and a count from fractions, negative
 * numbers, the non-finite numbers, small integers, and integers past 2^53,
 * at 2^63 and past it, up to `Number.MAX_VALUE`. The count is the limit, or
 * the offset of a window that crosses the wire or is validated; a direct
 * call reads its offset unjudged. The driver puts the count in place of the
 * one the request was built with and then hands the request over, so a
 * continuation's first page and core's own cursor stay as a live query
 * sends them. A request that crosses the wire or is validated owes the
 * handover's own outcome as well (`handed`): the projection or the
 * validation refuses the count before the adapter reads it, so an adapter
 * that refuses the same count cannot stand in for a wire that let it
 * through.
 */
type LimitHistory = {
  history: History
  field: `limit` | `offset`
  sent: number
}
const limitLaw = `limit admission`
const admitted = (count: number) => Number.isInteger(count) && count >= 0
const refusal = (field: LimitHistory[`field`]) => ({
  rejected: `RemoteSubsetWireValueError`,
  path: `options.${field}`,
})
type LimitOwed = { handed?: unknown; loaded: unknown; continued?: unknown }

function limitModel({ history, field, sent }: LimitHistory): LimitOwed {
  const owed = admitted(sent) ? model({ ...history, [field]: sent }) : undefined
  // A refused handover throws where the adapter would have read, so the
  // read that follows it owes the same refusal.
  const handed =
    history.transport === `direct`
      ? {}
      : { handed: owed ? { handed: true } : refusal(field) }
  if (history.route !== `continuation`)
    return { ...handed, loaded: owed ? { keys: owed.keys } : refusal(field) }
  return {
    ...handed,
    loaded: { keys: model(history).keys },
    continued: owed ? { keys: owed.next } : refusal(field),
  }
}

// Every owed checkpoint must hold its owed value: the handover's outcome,
// the page of an admitted count, key for key, or the wire's rejection at
// the refused field.
function checkLimit(
  _history: LimitHistory,
  trace: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  owed: LimitOwed,
) {
  const seen = (checkpoint: string) =>
    trace.find((entry) => entry.checkpoint === checkpoint)?.value
  return (
    (owed.handed === undefined
      ? undefined
      : differs(`handed`, limitLaw, seen(`handed`), owed.handed)) ??
    differs(`loaded`, limitLaw, seen(`loaded`), owed.loaded) ??
    (owed.continued === undefined
      ? undefined
      : differs(`continued`, limitLaw, seen(`continued`), owed.continued)) ??
    pass
  )
}

const limitStates = {
  fractionalWindow: `a fractional limit on an offset window`,
  fractionalCursor: `a fractional limit on a cursor without a boundary`,
  fractionalContinuation: `a fractional limit on a cursor that core sent with its boundary`,
  negative: `a negative limit`,
  nonFinite: `NaN or an infinity as the limit`,
  pastSafe: `an integer limit past 2^53 and below 2^63`,
  pastInt8: `an integer limit of 2^63 or more`,
  negativeZero: `-0 as the limit`,
  largeOnWire: `an integer limit past 2^53 across the wire or validated`,
  refusedOnWire: `a refused limit across the wire or validated`,
  refusedOffset: `a refused offset`,
  largeOffset: `an integer offset past 2^53`,
} as const

function reachedLimit({ history, field, sent }: LimitHistory): Array<string> {
  const limit = field === `limit`
  const fraction = Number.isFinite(sent) && !Number.isInteger(sent) && sent > 0
  const large = Number.isInteger(sent) && sent > Number.MAX_SAFE_INTEGER
  const crosses = history.transport !== `direct`
  return [
    [
      limit && fraction && history.route === `window`,
      limitStates.fractionalWindow,
    ],
    [
      limit && fraction && history.route === `cursor`,
      limitStates.fractionalCursor,
    ],
    [
      limit && fraction && history.route === `continuation`,
      limitStates.fractionalContinuation,
    ],
    [limit && sent < 0, limitStates.negative],
    [limit && !Number.isFinite(sent), limitStates.nonFinite],
    [limit && large && sent < 2 ** 63, limitStates.pastSafe],
    [limit && large && sent >= 2 ** 63, limitStates.pastInt8],
    [limit && Object.is(sent, -0), limitStates.negativeZero],
    [limit && large && crosses, limitStates.largeOnWire],
    [limit && !admitted(sent) && crosses, limitStates.refusedOnWire],
    [!limit && !admitted(sent), limitStates.refusedOffset],
    [!limit && large, limitStates.largeOffset],
  ].flatMap(([condition, state]) => (condition ? [state as string] : []))
}

const arbitraryLimit: fc.Arbitrary<LimitHistory> = fc.record({
  history: fc.oneof(arbitraryHistory, arbitraryContinuation),
  field: fc.constantFrom(`limit` as const, `offset` as const),
  sent: fc.oneof(
    fc.constantFrom(0.5, 1.25, 2.5, -0.25, -1, -3, Number.NaN),
    fc.constantFrom(Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
    fc.double({ min: -9, max: 9, noNaN: true }),
    fc.integer({ min: 0, max: maxRows }),
    fc.constantFrom(
      -0,
      Number.MAX_SAFE_INTEGER,
      2 ** 53 + 2,
      2 ** 60,
      2 ** 63,
      2 ** 64,
      Number.MAX_VALUE,
    ),
  ),
})

// A window or cursor request of the generated rows, handed over as `transport`.
const asRoute = (
  base: History,
  route: `window` | `cursor`,
  transport: History[`transport`] = `direct`,
): History => ({
  ...base,
  route,
  offset: 0,
  first: 1,
  filtered: false,
  limit: 1,
  transport,
})
// Three numbers after the generated rows' first page of one: the boundary
// path counts a fractional limit past the boundary, and `slice` cuts the
// whereFrom rows by it.
const throughThree = (base: History): History =>
  continueAtAdded(
    withRows({ ...base, rows: base.rows.slice(0, 1), transport: `direct` }, [
      { kind: `number`, at: -1 },
      { kind: `number`, at: 0 },
      { kind: `number`, at: 1 },
    ]),
    3,
    0,
    1,
  )

oracleProperty({
  id: `sqlite-persistence.limit-admission`,
  law: {
    statement: `For every loadSubset request to the SQLite adapter (an offset window, a cursor without a boundary, or the cursor that core sends with its boundary), sent directly, across the coordinator wire or validated, a limit, and the offset of a window that crosses the wire or is validated, is admitted when it is a finite non-negative integer, -0 and integers past 2^53 and past 2^63 among them, and the call returns the page that the mixed-kind order and cursor continuation laws owe for that count; any other count (a fraction, a negative number, NaN or an infinity) rejects the call with RemoteSubsetWireValueError at options.limit or options.offset, and no row is returned; a request that crosses the wire or is validated is refused by the projection or the validation itself, before the adapter reads it.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: a direct adapter call and the remote-subset wire admit a limit or an offset by one rule, any finite non-negative integer, and a count past the rows reads every row. Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: a direct adapter call rejects a non-integer limit as the wire does, reusing the wire's check (remote-subset-wire.ts, projectNumber). Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-01 (packages/db/src/query/live/ARCHITECTURE.md, "Physical planning and work"): "Representable nonnegative JavaScript counts below 2 ** 63 remain valid, including counts above Number.MAX_SAFE_INTEGER"; CollectionSubscription.requestSnapshot adds the pending optimistic rows to that limit, and readOrderedSnapshot reads every row for a prefix of 2^63 or more.`,
    limits: `A direct call's offset is not judged. The driver sends the windows and cursors that a live query builds, and core's own continuation, with the count in place; it does not run a live query. The wire's other refusals are the remote-subset-wire oracles'. The rows, keys and pages are those of the mixed-kind order and cursor continuation laws.`,
  },
  owns: [
    `src/sqlite-core-adapter.ts#SQLiteCorePersistenceAdapter.loadSubset`,
    `src/remote-subset-wire.ts#toTransportedLoadSubsetOptions`,
    `src/remote-subset-wire.ts#validateRemoteSubsetOptions`,
  ],
  histories: {
    arbitrary: arbitraryLimit,
    runs: 40,
    fixedSeeds: [25500001],
    states: Object.values(limitStates),
    constructed: [
      {
        name: `a fractional limit on a window`,
        enters: [limitStates.fractionalWindow],
        build: (base): LimitHistory => ({
          history: asRoute(base.history, `window`),
          field: `limit`,
          sent: 1.25,
        }),
      },
      {
        name: `a fractional limit on a cursor without a boundary`,
        enters: [limitStates.fractionalCursor],
        build: (base): LimitHistory => ({
          history: asRoute(
            withRows(base.history, [
              { kind: `number`, at: -1, held: true },
              { kind: `number`, at: 0 },
              { kind: `number`, at: 1 },
            ]),
            `cursor`,
          ),
          field: `limit`,
          sent: 1.25,
        }),
      },
      {
        name: `a fractional limit on core's cursor`,
        enters: [limitStates.fractionalContinuation],
        build: (base): LimitHistory => ({
          history: throughThree(base.history),
          field: `limit`,
          sent: 1.25,
        }),
      },
      {
        name: `a negative limit on a window`,
        enters: [limitStates.negative],
        build: (base): LimitHistory => ({
          history: asRoute(base.history, `window`),
          field: `limit`,
          sent: -1,
        }),
      },
      {
        name: `NaN as the limit of core's cursor`,
        enters: [limitStates.nonFinite],
        build: (base): LimitHistory => ({
          history: throughThree(base.history),
          field: `limit`,
          sent: Number.NaN,
        }),
      },
      {
        name: `an infinite limit on a window`,
        enters: [limitStates.nonFinite],
        build: (base): LimitHistory => ({
          history: asRoute(base.history, `window`),
          field: `limit`,
          sent: Number.POSITIVE_INFINITY,
        }),
      },
      {
        name: `a limit of 2^60 on core's cursor`,
        enters: [limitStates.pastSafe],
        build: (base): LimitHistory => ({
          history: throughThree(base.history),
          field: `limit`,
          sent: 2 ** 60,
        }),
      },
      {
        name: `a limit of 2^63 on core's cursor`,
        enters: [limitStates.pastInt8],
        build: (base): LimitHistory => ({
          history: throughThree(base.history),
          field: `limit`,
          sent: 2 ** 63,
        }),
      },
      {
        name: `-0 as the limit of a cursor`,
        enters: [limitStates.negativeZero],
        build: (base): LimitHistory => ({
          history: asRoute(
            withRows(base.history, [{ kind: `number`, at: 0, held: true }]),
            `cursor`,
          ),
          field: `limit`,
          sent: -0,
        }),
      },
      {
        name: `a limit past 2^53 on a window across the wire`,
        enters: [limitStates.pastSafe, limitStates.largeOnWire],
        build: (base): LimitHistory => ({
          history: asRoute(base.history, `window`, `wire`),
          field: `limit`,
          sent: 2 ** 53 + 2,
        }),
      },
      {
        name: `a negative limit on a validated cursor`,
        enters: [limitStates.negative, limitStates.refusedOnWire],
        build: (base): LimitHistory => ({
          history: asRoute(base.history, `cursor`, `validated`),
          field: `limit`,
          sent: -1,
        }),
      },
      {
        name: `a fractional offset across the wire`,
        enters: [limitStates.refusedOffset],
        build: (base): LimitHistory => ({
          history: asRoute(base.history, `window`, `wire`),
          field: `offset`,
          sent: 0.5,
        }),
      },
      {
        name: `an offset of 2^60, validated`,
        enters: [limitStates.largeOffset],
        build: (base): LimitHistory => ({
          history: asRoute(base.history, `window`, `validated`),
          field: `offset`,
          sent: 2 ** 60,
        }),
      },
    ],
  },
  // A window's offset is judged only when the request crosses the wire or is
  // validated; any other count is the limit. A WHERE that keeps no row
  // leaves a continuation nothing to continue from, as above.
  resolve: ({ history, field, sent }): LimitHistory => ({
    sent,
    field:
      field === `offset` &&
      history.route === `window` &&
      history.transport !== `direct`
        ? `offset`
        : `limit`,
    history: {
      ...history,
      filtered:
        history.filtered &&
        history.rows.some((row) => whereKeeps(history, row)),
    },
  }),
  model: limitModel,
  reached: reachedLimit,
  // The driver reads the request as built; the count goes in place, and the
  // request is then handed over by the history's transport, whose outcome
  // is observed before the adapter reads the request.
  driver: ({ history, field, sent }, observe) =>
    driver(
      { ...history, transport: `direct` },
      observe,
      history.mode,
      (built) => {
        const counted = { ...built, [field]: sent }
        if (history.transport === `direct`) return counted
        try {
          const handed = handOver(history, counted)
          observe(`handed`, { handed: true })
          return handed
        } catch (error) {
          observe(`handed`, rejectionOf(error))
          throw error
        }
      },
    ),
  check: checkLimit,
  calibrations: [
    {
      // The boundary path's countdown, which keeps a row for each started
      // unit of the limit.
      name: `counts a fractional limit past the boundary`,
      law: limitLaw,
      history: { constructed: `a fractional limit on core's cursor` },
      corrupt: (trace, { history, sent }) =>
        trace.map((entry) =>
          entry.checkpoint === `continued`
            ? {
                ...entry,
                value: {
                  keys: model({ ...history, limit: Math.ceil(sent) }).next,
                },
              }
            : entry,
        ),
    },
    {
      // The wire's former rule, the non-negative safe integers.
      name: `refuses a limit past 2^53`,
      law: limitLaw,
      history: { constructed: `a limit of 2^60 on core's cursor` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `continued`
            ? { ...entry, value: refusal(`limit`) }
            : entry,
        ),
    },
    {
      // Core's authored rule, counts below 2^63, which refuses the sum of a
      // valid limit and the pending optimistic rows.
      name: `refuses a limit of 2^63`,
      law: limitLaw,
      history: { constructed: `a limit of 2^63 on core's cursor` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `continued`
            ? { ...entry, value: refusal(`limit`) }
            : entry,
        ),
    },
    {
      // A wire that lets a refused limit through to the adapter, which
      // refuses it with the same error and path.
      name: `hands a refused limit to the adapter`,
      law: limitLaw,
      history: { constructed: `a negative limit on a validated cursor` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `handed`
            ? { ...entry, value: { handed: true } }
            : entry,
        ),
    },
    {
      name: `rejects with a RangeError`,
      law: limitLaw,
      history: { constructed: `a fractional limit on a window` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `loaded`
            ? { ...entry, value: { rejected: `RangeError` } }
            : entry,
        ),
    },
    {
      name: `names the limit for a refused offset`,
      law: limitLaw,
      history: { constructed: `a fractional offset across the wire` },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `loaded`
            ? { ...entry, value: refusal(`limit`) }
            : entry,
        ),
    },
  ],
})
