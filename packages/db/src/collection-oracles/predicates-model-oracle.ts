/**
 * The independent model of `predicatesOracle` (predicates-oracle.ts), and the
 * histories it judges. It imports nothing, so the persisted hosts' WebView
 * witness runs the same model and comparison.
 *
 * A history names a fixture table, the filters of its `where` calls, and an
 * optional order and limit. Its values are written against the fixture, never
 * read from production: a string is a template and an index
 * (`{ template: 'Alice {i}', index: 21 }`), and a date is a fixture row's
 * `createdAt` plus an offset. The model reads only the rows that the driver
 * recorded from the captured fixture, the input of the history, and
 * evaluates each filter with SQL's three-valued logic, as the live-query
 * guide's "Comparison semantics" states: a comparison with `null` is
 * UNKNOWN, `not` keeps UNKNOWN, and a row is selected only when every filter
 * is TRUE. `inArray` is SQL's `= ANY`: an empty list is FALSE even for a null
 * value, so `not(inArray(email, []))` selects the null rows too, and a null
 * item turns a non-match into UNKNOWN, so `not(inArray(age, [30, null]))`
 * selects no row (Decision by Kyle Mathews (GitHub KyleAMathews),
 * 2026-12-17). `like` and `ilike` follow PostgreSQL: `%` matches any run of
 * characters and `_` any one, newlines included; `ilike` and `lower()` fold
 * case. An ordered history sorts by a field whose fixture values are
 * distinct, with strings in lexical order (`stringSort: 'lexical'`, UTF-16
 * code units), so every ordered result has exactly one correct order.
 */

export type FixtureTable = `users` | `posts`
export type CompareOp = `eq` | `gt` | `gte` | `lt` | `lte`

/** A fixture string: `template` with `{i}` or `{uuid}` filled in from `index`. */
export interface StringValue {
  template: string
  index: number
}

/**
 * A reference date plus `offsetMs`: fixture row `ref`'s `createdAt` (users) or
 * `publishedAt` (posts), or, when that row's is null, the next row's that is
 * not, so the value is always a date of the fixture's own range.
 */
export interface DateValue {
  ref: number
  offsetMs: number
}

export type ScalarValue = number | bigint | boolean | StringValue | DateValue

export type Predicate =
  | { kind: `compare`; op: CompareOp; field: string; value: ScalarValue }
  | {
      kind: `like`
      op: `like` | `ilike`
      field: string
      lower: boolean
      pattern: Array<string>
    }
  | {
      kind: `in`
      field: string
      values: Array<number | bigint | StringValue | null>
    }
  | {
      /**
       * `inArray(field, coalesce(list, fallback))`: a list that the query
       * computes per row. `list` names a JSON member that no fixture row
       * holds, so on every row the list is `fallback`, yet it is no literal.
       */
      kind: `inList`
      field: string
      list: string
      fallback: Array<number | null>
    }
  | { kind: `isNull`; field: string }
  | {
      /** `eq(arg, value)`: a filter compared with a boolean, as a value. */
      kind: `truth`
      arg: Predicate
      value: boolean
    }
  | { kind: `not`; arg: Predicate }
  | { kind: `and` | `or`; args: Array<Predicate> }

export interface PredicateOrder {
  field: string
  direction: `asc` | `desc`
  limit: number | null
}

export interface PredicateHistory {
  table: FixtureTable
  wheres: Array<Predicate>
  order: PredicateOrder | null
}

/**
 * A fixture row as data: a Date becomes `{ date: <ms> }`, so a row whose date
 * arrived as a string differs from the fixture's; a bigint stays a bigint.
 */
export type EncodedRow = Record<string, unknown>

/** The schema fields of each fixture table, which every row must carry. */
export const tableFields: Record<FixtureTable, ReadonlyArray<string>> = {
  users: [
    `id`,
    `name`,
    `email`,
    `age`,
    `isActive`,
    `createdAt`,
    `metadata`,
    `deletedAt`,
  ],
  posts: [
    `id`,
    `userId`,
    `title`,
    `content`,
    `viewCount`,
    `largeViewCount`,
    `publishedAt`,
    `deletedAt`,
  ],
}

/** The fixture's UUID for row `index`, as generateSeedData writes it. */
function fixtureUuid(index: number): string {
  const hex = index.toString(16).padStart(8, `0`)
  return `${hex.slice(0, 8)}-0000-4000-8000-${hex.padStart(12, `0`)}`
}

export function stringOf(value: StringValue): string {
  return value.template
    .replace(`{uuid}`, fixtureUuid(value.index))
    .replace(`{i}`, String(value.index))
}

function isStringValue(value: unknown): value is StringValue {
  return typeof value === `object` && value !== null && `template` in value
}

function isDateValue(value: unknown): value is DateValue {
  return typeof value === `object` && value !== null && `ref` in value
}

/** The milliseconds of a date value, read from the recorded fixture rows. */
export function dateMsOf(value: DateValue, rows: ReadonlyArray<EncodedRow>) {
  for (let step = 0; step < rows.length; step++) {
    const row = rows[(value.ref + step) % rows.length]!
    const reference = (row.createdAt ?? row.publishedAt) as
      { date: number } | null | undefined
    if (reference) return reference.date + value.offsetMs
  }
  throw new Error(`The fixture has no reference date for row ${value.ref}`)
}

/** A history value as the primitive the model compares. */
function comparableOf(
  value: ScalarValue,
  rows: ReadonlyArray<EncodedRow>,
): number | bigint | boolean | string {
  if (isStringValue(value)) return stringOf(value)
  if (isDateValue(value)) return dateMsOf(value, rows)
  return value
}

/**
 * A recorded field value as the primitive the model compares, or null. A
 * dotted field (`metadata.score`) reads a JSON object's member; under a null
 * object it is null, as SQL's `metadata->'score'` is.
 */
export function fieldOf(row: EncodedRow, field: string): unknown {
  const value = field
    .split(`.`)
    .reduce<unknown>(
      (object, key) =>
        typeof object === `object` && object !== null
          ? (object as Record<string, unknown>)[key]
          : null,
      row,
    )
  if (typeof value === `object` && value !== null && `date` in value)
    return (value as { date: number }).date
  return value
}

// Three-valued logic: true, false, or UNKNOWN (null).
export type Truth = boolean | null

export function compare(op: CompareOp, left: unknown, right: unknown): Truth {
  if (left === null || left === undefined) return null
  const l = left as number | bigint | string | boolean
  const r = right as number | bigint | string | boolean
  switch (op) {
    case `eq`:
      return l === r
    case `gt`:
      return l > r
    case `gte`:
      return l >= r
    case `lt`:
      return l < r
    case `lte`:
      return l <= r
  }
}

// The `u` flag, so `_` matches one code point. Taken from a literal, because
// the db build's property mangler reserves every short string in its source.
const unicodeFlags = /(?:)/u.flags

/** PostgreSQL LIKE: `%` is any run of characters, `_` any one character. */
export function likeMatches(value: string, pattern: string): boolean {
  let source = ``
  for (const char of pattern) {
    if (char === `%`) source += `[\\s\\S]*`
    else if (char === `_`) source += `[\\s\\S]`
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, `\\$&`)
  }
  return new RegExp(`^${source}$`, unicodeFlags).test(value)
}

/**
 * SQL's `value = ANY(items)`: an empty list is FALSE, even for a null value
 * (Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17); a null value
 * is otherwise UNKNOWN; and a null item turns a non-match into UNKNOWN, as
 * `1 = ANY('{2,NULL}')`.
 */
function membership(value: unknown, items: ReadonlyArray<unknown>): Truth {
  if (items.length === 0) return false
  if (value === null || value === undefined) return null
  if (items.includes(value)) return true
  return items.includes(null) ? null : false
}

export function evaluate(
  predicate: Predicate,
  row: EncodedRow,
  rows: ReadonlyArray<EncodedRow>,
): Truth {
  switch (predicate.kind) {
    case `compare`:
      return compare(
        predicate.op,
        fieldOf(row, predicate.field),
        comparableOf(predicate.value, rows),
      )
    case `like`: {
      const raw = fieldOf(row, predicate.field)
      if (typeof raw !== `string`) return null
      const value = predicate.lower ? raw.toLowerCase() : raw
      const pattern = predicate.pattern.join(``)
      return predicate.op === `like`
        ? likeMatches(value, pattern)
        : likeMatches(value.toLowerCase(), pattern.toLowerCase())
    }
    case `in`:
      return membership(
        fieldOf(row, predicate.field),
        predicate.values.map((candidate) =>
          candidate === null ? null : comparableOf(candidate, rows),
        ),
      )
    // SQL's COALESCE: the first argument that is not null, and a member that
    // the JSON object does not hold reads as null, as `metadata->'x'` does.
    case `inList`:
      return membership(
        fieldOf(row, predicate.field),
        (fieldOf(row, predicate.list) ?? predicate.fallback) as Array<unknown>,
      )
    case `isNull`:
      return fieldOf(row, predicate.field) === null
    // SQL's `=` on booleans: UNKNOWN compared with anything is UNKNOWN.
    case `truth`: {
      const inner = evaluate(predicate.arg, row, rows)
      return inner === null ? null : inner === predicate.value
    }
    case `not`: {
      const inner = evaluate(predicate.arg, row, rows)
      return inner === null ? null : !inner
    }
    case `and`: {
      const values = predicate.args.map((arg) => evaluate(arg, row, rows))
      if (values.some((value) => value === false)) return false
      return values.every((value) => value === true) ? true : null
    }
    case `or`: {
      const values = predicate.args.map((arg) => evaluate(arg, row, rows))
      if (values.some((value) => value === true)) return true
      return values.every((value) => value === false) ? false : null
    }
  }
}

function lexical(a: unknown, b: unknown): number {
  const l = a as number | string
  const r = b as number | string
  return l < r ? -1 : l > r ? 1 : 0
}

/** The public rows that a history owes, as `[key, row]` pairs. */
export function expectedPredicateRows(
  history: PredicateHistory,
  fixtureRows: ReadonlyArray<EncodedRow>,
): Array<[string, EncodedRow]> {
  const selected = fixtureRows.filter((row) =>
    history.wheres.every(
      (predicate) => evaluate(predicate, row, fixtureRows) === true,
    ),
  )
  const order = history.order
  if (order === null) return selected.map((row) => [row.id as string, row])
  const sign = order.direction === `asc` ? 1 : -1
  const sorted = [...selected].sort(
    (a, b) => sign * lexical(fieldOf(a, order.field), fieldOf(b, order.field)),
  )
  const window = order.limit === null ? sorted : sorted.slice(0, order.limit)
  return window.map((row) => [row.id as string, row])
}

const byKey = (a: [string, unknown], b: [string, unknown]) =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0

/**
 * The rows to compare: in result order when the history orders them, and by
 * key otherwise, since an unordered query promises no order.
 */
export function comparablePredicateRows(
  history: PredicateHistory,
  rows: ReadonlyArray<[string, EncodedRow]>,
): Array<[string, EncodedRow]> {
  return history.order === null ? [...rows].sort(byKey) : [...rows]
}

/**
 * The shared comparison of `predicatesOracle` and its witness: the public
 * rows and the rows the history owes, each in comparable order. They agree
 * exactly when the law holds at the checkpoint.
 */
export function predicateComparison(
  history: PredicateHistory,
  fixtureRows: ReadonlyArray<EncodedRow>,
  publicRows: ReadonlyArray<[string, EncodedRow]>,
): {
  actual: Array<[string, EncodedRow]>
  expected: Array<[string, EncodedRow]>
} {
  return {
    actual: comparablePredicateRows(history, publicRows),
    expected: comparablePredicateRows(
      history,
      expectedPredicateRows(history, fixtureRows),
    ),
  }
}

// The fixture's string templates, by table and field.
const userNames = [
  `Alice {i}`,
  `bob {i}`,
  `Charlie {i}`,
  `DIANA {i}`,
  `Eve {i}`,
  `Frank {i}`,
  `Grace {i}`,
  `henry {i}`,
  `Ivy {i}`,
  `Jack {i}`,
  `Kate {i}`,
  `liam {i}`,
  `Mia {i}`,
  `Noah {i}`,
  `Olivia {i}`,
  `PAUL {i}`,
  `Quinn {i}`,
  `Rose {i}`,
  `sam {i}`,
  `Tina {i}`,
  `Ursula {i}\nNewline`,
]
const postTitles = [
  `Introduction to {i}`,
  `Deep Dive: Topic {i}`,
  `Quick Guide {i}`,
  `ANNOUNCEMENT: {i}`,
  `tutorial {i}`,
  `Best Practices {i}`,
]

export const stringTemplates: Record<
  FixtureTable,
  Record<string, ReadonlyArray<string>>
> = {
  users: {
    id: [`{uuid}`],
    name: userNames,
    email: [`user{i}@example.com`],
  },
  posts: {
    id: [`{uuid}`],
    userId: [`{uuid}`],
    title: postTitles,
    content: [`This is the content for post {i}. Lorem ipsum dolor sit amet.`],
  },
}

/** Fields that hold null in some fixture rows. */
export const nullableFields: Record<FixtureTable, ReadonlyArray<string>> = {
  users: [`email`, `metadata`, `deletedAt`],
  posts: [`content`, `publishedAt`, `deletedAt`],
}

const name = (index: number): StringValue => ({
  template: userNames[index % userNames.length]!,
  index,
})
const uuid = (index: number): StringValue => ({ template: `{uuid}`, index })
const users = (
  wheres: Array<Predicate>,
  order: PredicateOrder | null = null,
): PredicateHistory => ({ table: `users`, wheres, order })
const posts = (wheres: Array<Predicate>): PredicateHistory => ({
  table: `posts`,
  wheres,
  order: null,
})
const cmp = (op: CompareOp, field: string, value: ScalarValue): Predicate => ({
  kind: `compare`,
  op,
  field,
  value,
})
const like = (
  field: string,
  pattern: Array<string>,
  {
    op = `like`,
    lower = false,
  }: { op?: `like` | `ilike`; lower?: boolean } = {},
): Predicate => ({ kind: `like`, op, field, lower, pattern })
const isNull = (field: string): Predicate => ({ kind: `isNull`, field })
const not = (arg: Predicate): Predicate => ({ kind: `not`, arg })
const and = (...args: Array<Predicate>): Predicate => ({ kind: `and`, args })
const or = (...args: Array<Predicate>): Predicate => ({ kind: `or`, args })
const alicesByName = (limit: number | null): PredicateHistory =>
  users([like(`name`, [`%`, `alice`, `%`], { lower: true })], {
    field: `name`,
    direction: `asc`,
    limit,
  })

/**
 * The persisted hosts' 43 named regressions, as histories of the same grammar.
 * Each `group` and `name` is a test name in persisted-conformance-manifest.ts.
 */
export const predicateRegressions: ReadonlyArray<{
  group: string
  name: string
  history: PredicateHistory
}> = [
  ...[
    [
      `should filter with eq() on string field`,
      users([cmp(`eq`, `name`, name(0))]),
    ],
    [`should filter with eq() on number field`, users([cmp(`eq`, `age`, 25)])],
    [
      `should filter with eq() on boolean field`,
      users([cmp(`eq`, `isActive`, true)]),
    ],
    [
      `should filter with eq() on UUID field`,
      users([cmp(`eq`, `id`, uuid(0))]),
    ],
    [`should filter with isNull() for null values`, users([isNull(`email`)])],
  ].map(([n, h]) => ({ group: `Equality Operators`, name: n, history: h })),
  ...[
    [
      `should filter with not(eq()) on string field`,
      users([not(cmp(`eq`, `name`, name(0)))]),
    ],
    [
      `should filter with not(isNull()) for non-null values`,
      users([not(isNull(`email`))]),
    ],
  ].map(([n, h]) => ({ group: `Inequality Operators`, name: n, history: h })),
  ...[
    [`should filter with gt() on number field`, users([cmp(`gt`, `age`, 50)])],
    [
      `should filter with gte() on number field`,
      users([cmp(`gte`, `age`, 50)]),
    ],
    [`should filter with lt() on number field`, users([cmp(`lt`, `age`, 30)])],
    [
      `should filter with lte() on number field`,
      users([cmp(`lte`, `age`, 30)]),
    ],
    [
      `should filter with gt() on viewCount field`,
      posts([cmp(`gt`, `viewCount`, 100)]),
    ],
    [
      `should filter with eq() on BIGINT field using JavaScript BigInt`,
      posts([cmp(`eq`, `largeViewCount`, 9007199254740992n)]),
    ],
    [
      `should filter with gt() on BIGINT field using JavaScript BigInt`,
      posts([cmp(`gt`, `largeViewCount`, 9007199254740995n)]),
    ],
  ].map(([n, h]) => ({ group: `Comparison Operators`, name: n, history: h })),
  ...[
    [
      `should filter with like() operator (case-sensitive)`,
      users([like(`name`, [`Alice`, `%`])]),
    ],
    [
      `should filter with ilike() operator (case-insensitive)`,
      users([like(`name`, [`alice`, `%`], { op: `ilike` })]),
    ],
    [
      `should filter with like() with wildcard pattern (% at end)`,
      users([like(`email`, [`%`, `@example.com`])]),
    ],
    [
      `should filter with like() with wildcard pattern (% in middle)`,
      users([like(`email`, [`user`, `%`, `0`, `@example.com`])]),
    ],
    [
      `should filter with like() with wildcard pattern matching newline`,
      users([like(`name`, [`Ursula`, `%`])]),
    ],
    [
      `should filter with like() with lower() function`,
      users([like(`name`, [`%`, `alice`, `%`], { lower: true })]),
    ],
    [
      `should filter with ilike() with lower() function`,
      users([like(`name`, [`%`, `bob`, `%`], { op: `ilike`, lower: true })]),
    ],
    [
      `should filter with or() combining multiple like() conditions (search pattern)`,
      posts([
        or(
          like(`title`, [`%`, `introduction`, `%`], { lower: true }),
          like(`content`, [`%`, `introduction`, `%`], { lower: true }),
        ),
      ]),
    ],
    [`should filter with like() and orderBy`, alicesByName(null)],
    [`should filter with like() and limit`, alicesByName(5)],
    [
      `should handle like() with pattern matching no records`,
      users([like(`name`, [`NonExistent`, `%`])]),
    ],
  ].map(([n, h]) => ({
    group: `String Pattern Matching Operators`,
    name: n,
    history: h,
  })),
  ...[
    [
      `should filter with inArray() on string array`,
      users([
        {
          kind: `in`,
          field: `name`,
          values: [name(0), name(1), name(2)],
        },
      ]),
    ],
    [
      `should filter with inArray() on number array`,
      users([{ kind: `in`, field: `age`, values: [25, 30, 35] }]),
    ],
    [
      `should filter with inArray() on UUID array`,
      users([{ kind: `in`, field: `id`, values: [uuid(0), uuid(1), uuid(2)] }]),
    ],
    [
      `should handle empty inArray()`,
      users([{ kind: `in`, field: `id`, values: [] }]),
    ],
    [
      `should filter with inArray() on BIGINT array using JavaScript BigInt`,
      posts([
        {
          kind: `in`,
          field: `largeViewCount`,
          values: [9007199254740992n, 9007199254740993n],
        },
      ]),
    ],
  ].map(([n, h]) => ({ group: `In Operator`, name: n, history: h })),
  ...[
    [`should filter with isNull() on nullable field`, users([isNull(`email`)])],
    [
      `should filter with not(isNull()) on nullable field`,
      users([not(isNull(`email`))]),
    ],
    [
      `should filter with isNull() on deletedAt (soft delete pattern)`,
      users([isNull(`deletedAt`)]),
    ],
  ].map(([n, h]) => ({ group: `Null Operators`, name: n, history: h })),
  ...[
    [
      `should combine predicates with and()`,
      users([and(cmp(`gt`, `age`, 25), cmp(`eq`, `isActive`, true))]),
    ],
    [
      `should combine predicates with or()`,
      users([or(cmp(`eq`, `age`, 25), cmp(`eq`, `age`, 30))]),
    ],
    [
      `should handle complex nested logic`,
      users([
        and(
          or(cmp(`eq`, `age`, 25), cmp(`eq`, `age`, 30)),
          cmp(`eq`, `isActive`, true),
        ),
      ]),
    ],
    [`should handle NOT operator`, users([not(cmp(`eq`, `isActive`, true))])],
  ].map(([n, h]) => ({ group: `Boolean Logic`, name: n, history: h })),
  ...[
    [
      `should return only data matching the predicate`,
      users([cmp(`eq`, `age`, 25)]),
    ],
    [
      `should exclude deleted records from filtered results`,
      users([isNull(`deletedAt`)]),
    ],
  ].map(([n, h]) => ({
    group: `Predicate Result Verification`,
    name: n,
    history: h,
  })),
  ...[
    [
      `should AND multiple where() calls together`,
      users([cmp(`gt`, `age`, 25), cmp(`eq`, `isActive`, true)]),
    ],
  ].map(([n, h]) => ({ group: `Multiple where() Calls`, name: n, history: h })),
  ...[
    [
      `should handle query with no where clause on on-demand collection`,
      users([]),
    ],
    [
      `should handle predicate matching no records`,
      users([cmp(`eq`, `age`, 999)]),
    ],
    [
      `should handle complex AND with no matches`,
      users([and(cmp(`eq`, `age`, 25), cmp(`eq`, `age`, 30))]),
    ],
  ].map(([n, h]) => ({ group: `Edge Cases`, name: n, history: h })),
].map(({ group, name: caseName, history }) => ({
  group,
  name: caseName as string,
  history: history as PredicateHistory,
}))
