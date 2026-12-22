/**
 * The independent model of `paginationOracle` (pagination-oracle.ts), its
 * window judgment, and the histories it judges. It imports only the
 * predicates model, which imports nothing, so the persisted hosts' WebView
 * witness runs the same model and judgment.
 *
 * A history names a fixture table, the filters of its `where` calls (the
 * predicates grammar), one to three sort terms, and one or two live queries
 * with their own initial window, then a list of `setWindow` moves. A sort
 * term orders by one field or by a tuple of two, in a direction, with an
 * explicit null placement and string collation. The model ranks the fixture
 * rows that the filters select:
 *
 * - Call order sets precedence; a later term only breaks ties of the
 *   earlier ones (live-query guide, "Multiple Column Ordering").
 * - Strings compare by UTF-16 code units for `lexical`, and by
 *   `localeCompare(other, 'en-US')` for `locale` (the configured collation).
 * - Numbers, bigints, dates (by milliseconds) and booleans (`false` first)
 *   compare by value; `desc` reverses the comparison.
 * - `nulls: 'first'` or `'last'` places null values at that end whatever
 *   the direction, as SQL's `NULLS FIRST` and `NULLS LAST` do (maintainer
 *   decision, 2026-12-16). The history always states it.
 * - A tuple compares element by element; its fields are never null.
 *
 * A window `{ offset, limit }` owes the rows at ranks `offset` to
 * `offset + limit - 1`. Rows that rank equal are a tie, and a tie may resolve
 * in any order, so the judgment asks each position for a row of the rank
 * that the model puts there, not for one particular row.
 */
import {
  compare,
  expectedPredicateRows,
  fieldOf,
  likeMatches,
} from './predicates-model-oracle.js'
import type {
  CompareOp,
  EncodedRow,
  FixtureTable,
  Predicate,
  Truth,
} from './predicates-model-oracle.js'

export interface SortTerm {
  /** One field, or two for a tuple sort expression. */
  fields: Array<string>
  direction: `asc` | `desc`
  nulls: `first` | `last`
  stringSort: `lexical` | `locale`
}

/** A live query's window; a `null` limit is a query without `.limit`. */
export interface QueryWindow {
  offset: number
  limit: number | null
}

export interface WindowMove {
  /** The moved query, as an index modulo the number of queries. */
  query: number
  offset: number
  limit: number
}

export interface PaginationHistory {
  table: FixtureTable
  wheres: Array<Predicate>
  terms: Array<SortTerm>
  queries: Array<QueryWindow>
  moves: Array<WindowMove>
}

/** Fields that a term may order by, and those that a tuple may hold. */
export const sortFields: Record<
  FixtureTable,
  { single: ReadonlyArray<string>; tuple: ReadonlyArray<string> }
> = {
  users: {
    single: [
      `id`,
      `name`,
      `email`,
      `age`,
      `isActive`,
      `createdAt`,
      `deletedAt`,
    ],
    tuple: [`name`, `age`, `isActive`, `id`],
  },
  posts: {
    single: [
      `id`,
      `userId`,
      `title`,
      `content`,
      `viewCount`,
      `largeViewCount`,
      `publishedAt`,
      `deletedAt`,
    ],
    tuple: [`userId`, `viewCount`, `title`, `largeViewCount`],
  },
}

function compareScalars(
  left: unknown,
  right: unknown,
  stringSort: SortTerm[`stringSort`],
): number {
  if (typeof left === `string` && typeof right === `string`) {
    if (stringSort === `locale`) return left.localeCompare(right, `en-US`)
    return left < right ? -1 : left > right ? 1 : 0
  }
  const l = left as number | bigint | boolean
  const r = right as number | bigint | boolean
  return l < r ? -1 : l > r ? 1 : 0
}

const isNullish = (value: unknown) => value === null || value === undefined

/** The model's comparison of two fixture rows under one sort term. */
export function compareByTerm(
  left: EncodedRow,
  right: EncodedRow,
  term: SortTerm,
): number {
  const a = term.fields.map((field) => fieldOf(left, field))
  const b = term.fields.map((field) => fieldOf(right, field))
  if (term.fields.length === 1) {
    const [l, r] = [a[0], b[0]]
    if (isNullish(l) || isNullish(r)) {
      if (isNullish(l) && isNullish(r)) return 0
      return isNullish(l) === (term.nulls === `first`) ? -1 : 1
    }
  }
  for (let i = 0; i < a.length; i++) {
    const rank = compareScalars(a[i], b[i], term.stringSort)
    if (rank !== 0) return term.direction === `asc` ? rank : -rank
  }
  return 0
}

export function compareRows(
  left: EncodedRow,
  right: EncodedRow,
  terms: ReadonlyArray<SortTerm>,
): number {
  for (const term of terms) {
    const rank = compareByTerm(left, right, term)
    if (rank !== 0) return rank
  }
  return 0
}

/** The selected fixture rows in the model's rank order. */
export function rankedRows(
  history: PaginationHistory,
  fixture: ReadonlyArray<EncodedRow>,
): Array<EncodedRow> {
  const selected = expectedPredicateRows(
    { table: history.table, wheres: history.wheres, order: null },
    fixture,
  ).map(([, row]) => row)
  return selected.sort((a, b) => compareRows(a, b, history.terms))
}

/** The index of the query that `move` moves. */
export const moveTarget = (history: PaginationHistory, move: WindowMove) =>
  move.query % history.queries.length

/** Each query's window after the first `step` moves. */
export function windowsAt(
  history: PaginationHistory,
  step: number,
): Array<QueryWindow> {
  const windows = history.queries.map((window) => ({ ...window }))
  for (const move of history.moves.slice(0, step))
    windows[moveTarget(history, move)] = {
      offset: move.offset,
      limit: move.limit,
    }
  return windows
}

/** The checkpoint after the first `step` moves; 0 is after `preload()`. */
export const windowCheckpoint = (step: number) =>
  step === 0 ? `public rows after preload` : `public rows after move ${step}`

/** The ranks that a window owes: `[from, to)` in the ranked rows. */
export function owedRanks(
  window: QueryWindow,
  total: number,
): { from: number; to: number } {
  const from = Math.min(window.offset, total)
  const to =
    window.limit === null
      ? total
      : Math.min(total, window.offset + window.limit)
  return { from, to }
}

const describe = (row: EncodedRow) => String(row.id)

/**
 * Judge one query's rows against the window it owes. Returns a failure
 * message, or undefined when the rows are a legal answer.
 */
export function judgeWindow(
  history: PaginationHistory,
  ranked: ReadonlyArray<EncodedRow>,
  window: QueryWindow,
  rows: ReadonlyArray<[string, EncodedRow]>,
): string | undefined {
  const { from, to } = owedRanks(window, ranked.length)
  const selected = new Map(ranked.map((row) => [row.id as string, row]))
  if (rows.length !== to - from)
    return `the window holds ${rows.length} rows; it owes ${to - from}`
  const seen = new Set<string>()
  for (const [position, [key, row]] of rows.entries()) {
    if (seen.has(key)) return `row ${key} appears twice`
    seen.add(key)
    const original = selected.get(key)
    if (original === undefined)
      return `row ${key} is not a fixture row that the filters select`
    if (!sameValue(row, original))
      return `row ${key} differs from its fixture row`
    const owed = ranked[from + position]!
    if (compareRows(original, owed, history.terms) !== 0)
      return `position ${position} holds ${key}; it owes a row of the rank of ${describe(owed)}`
  }
  return undefined
}

/**
 * Deep equality of encoded values: a bigint equals only a bigint, and an
 * object's keys may come in any order (a JSON column may reorder them).
 */
export function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (
    typeof left !== `object` ||
    typeof right !== `object` ||
    left === null ||
    right === null ||
    Array.isArray(left) !== Array.isArray(right)
  )
    return false
  const l = left as Record<string, unknown>
  const r = right as Record<string, unknown>
  const keys = Object.keys(l)
  return (
    keys.length === Object.keys(r).length &&
    keys.every((key) => key in r && sameValue(l[key], r[key]))
  )
}

/**
 * The shared judgment of a whole history: every query's rows at every
 * checkpoint. `observed(step)` returns the rows that the driver recorded at
 * `windowCheckpoint(step)`, one entry list per query.
 */
export function judgeWindows(
  history: PaginationHistory,
  fixture: ReadonlyArray<EncodedRow>,
  observed: (
    step: number,
  ) => ReadonlyArray<ReadonlyArray<[string, EncodedRow]>> | undefined,
): { checkpoint: string; message: string } | undefined {
  const ranked = rankedRows(history, fixture)
  for (let step = 0; step <= history.moves.length; step++) {
    const checkpoint = windowCheckpoint(step)
    const rows = observed(step)
    if (rows === undefined)
      return { checkpoint, message: `the driver recorded no public rows` }
    const windows = windowsAt(history, step)
    for (const [query, window] of windows.entries()) {
      const message = judgeWindow(history, ranked, window, rows[query] ?? [])
      if (message !== undefined)
        return { checkpoint, message: `query ${query}: ${message}` }
    }
  }
  return undefined
}

/**
 * A subset request as the backend received it, recorded as data: an
 * expression is a field reference, a value (a Date as `{ date: <ms> }`), or
 * a function of expressions, as in `LoadSubsetOptions`. The cursor is not
 * recorded: the request law reads only `where`, `orderBy` and `limit`.
 */
export type EncodedExpression =
  | { ref: Array<string> }
  | { val: unknown }
  | { fn: string; args: Array<EncodedExpression> }
export interface EncodedOrderTerm {
  expr: EncodedExpression
  direction: string
  nulls: string
  /** Absent when the backend's request names no collation (PostgREST). */
  stringSort?: string
  locale?: string
  /** The `Intl.Collator` options of a locale term, when the request names any. */
  localeOptions?: unknown
}
export interface EncodedRequest {
  where: EncodedExpression | null
  orderBy: Array<EncodedOrderTerm> | null
  limit: number | null
}

/** The checkpoint of the requests the backend received up to a step. */
export const requestsCheckpoint = (step: number) =>
  step === 0 ? `requests by preload` : `requests by move ${step}`

/**
 * The order that a limited request owes: every sort term of the history, in
 * call order, with its direction, null placement and collation. A tuple
 * term compares element by element, so it owes one term per field, each
 * with the tuple's options.
 */
export function owedRequestOrder(
  history: PaginationHistory,
): Array<EncodedOrderTerm> {
  return history.terms.flatMap((term) =>
    term.fields.map((field) => ({
      expr: { ref: [field] },
      direction: term.direction,
      nulls: term.nulls,
      stringSort: term.stringSort,
      ...(term.stringSort === `locale` ? { locale: `en-US` } : {}),
    })),
  )
}

// SQL's three-valued logic over a request expression, as the predicates
// model evaluates a history's filters: a comparison with null is UNKNOWN,
// `not` keeps UNKNOWN, `and` and `or` follow Kleene's tables.
function valueOf(expression: EncodedExpression, row: EncodedRow): unknown {
  // A request's reference is collection-relative: `metadata.score` reads
  // the member of the JSON field, as the backend does.
  if (`ref` in expression) return fieldOf(row, expression.ref.join(`.`))
  if (`val` in expression) {
    const value = expression.val
    if (typeof value === `object` && value !== null && `date` in value)
      return (value as { date: number }).date
    return value
  }
  const values = expression.args.map((a) => valueOf(a, row))
  // SQL's COALESCE: the first argument that is not null.
  if (expression.fn === `coalesce`)
    return values.find((value) => value !== null && value !== undefined) ?? null
  const [arg] = values
  if (expression.fn === `lower` || expression.fn === `upper`) {
    if (typeof arg !== `string`) return null
    return expression.fn === `lower` ? arg.toLowerCase() : arg.toUpperCase()
  }
  return truthOf(expression, row)
}
const comparisons: ReadonlyArray<string> = [`eq`, `gt`, `gte`, `lt`, `lte`]
export function truthOf(expression: EncodedExpression, row: EncodedRow): Truth {
  if (!(`fn` in expression)) {
    const value = valueOf(expression, row)
    return typeof value === `boolean` ? value : null
  }
  const { fn, args } = expression
  if (comparisons.includes(fn)) {
    const [left, right] = args.map((arg) => valueOf(arg, row))
    if (right === null || right === undefined) return null
    return compare(fn as CompareOp, left, right)
  }
  switch (fn) {
    case `and`:
    case `or`: {
      const values = args.map((arg) => truthOf(arg, row))
      const decisive = fn === `and` ? false : true
      if (values.includes(decisive)) return decisive
      return values.every((value) => value === !decisive) ? !decisive : null
    }
    case `not`: {
      const inner = truthOf(args[0]!, row)
      return inner === null ? null : !inner
    }
    case `isNull`:
      return valueOf(args[0]!, row) === null
    case `isUndefined`:
      return valueOf(args[0]!, row) === undefined
    case `like`:
    case `ilike`: {
      const [value, pattern] = args.map((arg) => valueOf(arg, row))
      if (typeof value !== `string` || typeof pattern !== `string`) return null
      return fn === `like`
        ? likeMatches(value, pattern)
        : likeMatches(value.toLowerCase(), pattern.toLowerCase())
    }
    // SQL's `value = ANY(list)`: an empty list is FALSE, a null value is
    // UNKNOWN, and a null item turns a non-match into UNKNOWN (Decision by
    // Kyle Mathews (GitHub KyleAMathews), 2026-12-17).
    case `in`: {
      const [value, list] = args.map((arg) => valueOf(arg, row))
      const items = (list as Array<unknown>).map((candidate) =>
        typeof candidate === `object` &&
        candidate !== null &&
        `date` in candidate
          ? (candidate as { date: number }).date
          : candidate,
      )
      if (items.length === 0) return false
      if (value === null || value === undefined) return null
      if (items.includes(value)) return true
      return items.some((item) => item === null || item === undefined)
        ? null
        : false
    }
    default:
      throw new Error(`the model has no rule for the request operator ${fn}`)
  }
}

const describeOrder = (order: ReadonlyArray<EncodedOrderTerm> | null) =>
  order === null
    ? `nothing`
    : order
        .map(
          (term) =>
            `${JSON.stringify(term.expr)} ${term.direction} nulls ${term.nulls} ${term.stringSort}${term.locale ? ` ${term.locale}` : ``}`,
        )
        .join(`, `)

/**
 * Whether a request's order begins with the owed order. Terms after it only
 * break the ties that remain, as a key column appended for stable paging
 * does. A term that names no collation is read as the backend's, which
 * collates as the query asks (Decision by Kyle Mathews (GitHub KyleAMathews),
 * 2026-12-17: an adapter assumes the backend uses the query's collation); a
 * term that names one must name the owed one. Null placement matters only
 * for a field that holds null in some fixture row.
 */
function ordersAsOwed(
  order: ReadonlyArray<EncodedOrderTerm> | null,
  owed: ReadonlyArray<EncodedOrderTerm>,
  nullable: ReadonlySet<string>,
): boolean {
  return (
    order !== null &&
    order.length >= owed.length &&
    owed.every((wanted, i) => {
      const term = order[i]!
      const field = `ref` in wanted.expr ? wanted.expr.ref.at(-1)! : ``
      return (
        sameValue(term.expr, wanted.expr) &&
        term.direction === wanted.direction &&
        (term.nulls === wanted.nulls || !nullable.has(field)) &&
        (term.stringSort === undefined ||
          (term.stringSort === wanted.stringSort &&
            term.locale === wanted.locale &&
            sameValue(term.localeOptions, wanted.localeOptions)))
      )
    })
  )
}

/**
 * Judge the requests the backend received for a history: each request with
 * a limit orders by the owed order, and no request selects a fixture row
 * that the history's filters reject. Returns a failure message, or
 * undefined when every request is legal.
 */
export function judgeRequests(
  history: PaginationHistory,
  fixture: ReadonlyArray<EncodedRow>,
  requests: ReadonlyArray<EncodedRequest>,
): string | undefined {
  const owed = owedRequestOrder(history)
  const nullable = new Set(
    fixture.flatMap((row) =>
      Object.keys(row).filter((field) => fieldOf(row, field) === null),
    ),
  )
  const selected = new Set(
    expectedPredicateRows(
      { table: history.table, wheres: history.wheres, order: null },
      fixture,
    ).map(([, row]) => row.id),
  )
  for (const [i, request] of requests.entries()) {
    if (
      request.limit !== null &&
      !ordersAsOwed(request.orderBy, owed, nullable)
    )
      return `request ${i} has limit ${request.limit} and orders by ${describeOrder(request.orderBy)}; it owes ${describeOrder(owed)}`
    for (const row of fixture) {
      if (selected.has(row.id)) continue
      let truth: Truth
      try {
        truth = request.where === null ? true : truthOf(request.where, row)
      } catch (error) {
        return `request ${i}: ${(error as Error).message}`
      }
      if (truth === true)
        return `request ${i} selects row ${String(row.id)}, which the history's filters reject`
    }
  }
  return undefined
}

// Builders for the fixed histories below.
const term = (
  fields: string | Array<string>,
  direction: SortTerm[`direction`] = `asc`,
  stringSort: SortTerm[`stringSort`] = `locale`,
): SortTerm => ({
  fields: typeof fields === `string` ? [fields] : fields,
  direction,
  nulls: `first`,
  stringSort,
})
const history = (
  table: FixtureTable,
  terms: Array<SortTerm>,
  queries: Array<QueryWindow>,
  moves: Array<WindowMove> = [],
  wheres: Array<Predicate> = [],
): PaginationHistory => ({ table, wheres, terms, queries, moves })
const window = (offset: number, limit: number | null): QueryWindow => ({
  offset,
  limit,
})
const move = (offset: number, limit: number, query = 0): WindowMove => ({
  query,
  offset,
  limit,
})
const activeThenAge = [term(`isActive`, `desc`), term(`age`)]
const ageThenName = [term(`age`), term(`name`)]
const userThenViewsDesc = [term(`userId`), term(`viewCount`, `desc`)]
const byId = [term(`id`)]

/**
 * The persisted hosts' 29 named pagination regressions, as histories of the
 * same grammar. Each `group` and `name` is a test name in
 * persisted-conformance-manifest.ts.
 */
export const paginationRegressions: ReadonlyArray<{
  group: string
  name: string
  history: PaginationHistory
}> = [
  ...(
    [
      [
        `should sort ascending by single field`,
        history(`users`, [term(`age`)], [window(0, null)]),
      ],
      [
        `should sort descending by single field`,
        history(`users`, [term(`age`, `desc`)], [window(0, null)]),
      ],
      [
        `should sort by string field`,
        history(`users`, [term(`name`)], [window(0, null)]),
      ],
      [
        `should sort by date field`,
        history(`users`, [term(`createdAt`, `desc`)], [window(0, null)]),
      ],
      [
        `should sort by multiple fields`,
        history(`posts`, [term([`userId`, `viewCount`])], [window(0, null)]),
      ],
      [
        `should sort by multiple fields with chained orderBy`,
        history(`users`, activeThenAge, [window(0, null)]),
      ],
    ] as const
  ).map(([name, h]) => ({ group: `OrderBy`, name, history: h })),
  ...(
    [
      [
        `should correctly paginate with multi-column orderBy and limit`,
        history(`users`, activeThenAge, [window(0, 10)]),
      ],
      [
        `should load subsequent pages correctly with multi-column orderBy`,
        history(`users`, activeThenAge, [window(0, 15), window(0, 30)]),
      ],
      [
        `should load distinct windows across multiple live queries with multi-column orderBy`,
        history(`users`, activeThenAge, [window(0, 10), window(10, 10)]),
      ],
      [
        `should allow paging a second live query without affecting the first`,
        history(
          `users`,
          activeThenAge,
          [window(0, 10), window(0, 10)],
          [move(10, 10, 1)],
        ),
      ],
      [
        `should handle multi-column orderBy with duplicate values in first column`,
        history(`users`, activeThenAge, [window(0, 50)]),
      ],
      [
        `should handle multi-column orderBy with mixed directions`,
        history(`posts`, userThenViewsDesc, [window(0, 20)]),
      ],
      [
        `should handle three-column orderBy`,
        history(`users`, [...activeThenAge, term(`name`)], [window(0, 25)]),
      ],
      [
        `should use setWindow to page through multi-column orderBy results`,
        history(`users`, ageThenName, [window(0, 10)], [move(10, 10)]),
      ],
      [
        `should use setWindow to move backwards with multi-column orderBy`,
        history(`users`, ageThenName, [window(20, 10)], [move(10, 10)]),
      ],
      [
        `should use setWindow with mixed direction multi-column orderBy`,
        history(`posts`, userThenViewsDesc, [window(0, 10)], [move(10, 10)]),
      ],
      [
        `should handle setWindow across duplicate first-column values`,
        history(
          `users`,
          ageThenName,
          [window(0, 20)],
          [move(20, 20), move(40, 20)],
        ),
      ],
      [
        `should expose successive windows when paging with multi-column orderBy`,
        history(`users`, ageThenName, [window(0, 5)], [move(5, 5)]),
      ],
    ] as const
  ).map(([name, h]) => ({
    group: `Multi-Column OrderBy with Incremental Loading`,
    name,
    history: h,
  })),
  ...(
    [
      [
        `should limit to specific number of records`,
        history(`users`, byId, [window(0, 10)]),
      ],
      [`should handle limit=0`, history(`users`, byId, [window(0, 0)])],
      [
        `should handle limit larger than dataset`,
        history(`users`, byId, [window(0, 1000)]),
      ],
      [
        `should combine limit with orderBy`,
        history(`users`, [term(`age`)], [window(0, 5)]),
      ],
    ] as const
  ).map(([name, h]) => ({ group: `Limit`, name, history: h })),
  ...(
    [
      [
        `should skip records with offset`,
        history(`users`, byId, [window(20, 100)]),
      ],
      [
        `should combine offset with limit (pagination)`,
        history(`users`, byId, [window(20, 10)]),
      ],
      [
        `should handle offset beyond dataset`,
        history(`users`, byId, [window(200, 100)]),
      ],
    ] as const
  ).map(([name, h]) => ({ group: `Offset`, name, history: h })),
  ...(
    [
      [
        `should paginate with predicates`,
        history(
          `users`,
          [term(`age`)],
          [window(5, 10)],
          [],
          [{ kind: `compare`, op: `eq`, field: `isActive`, value: true }],
        ),
      ],
      [
        `should handle pagination edge cases - last page with fewer records`,
        history(`users`, byId, [window(95, 10)]),
      ],
      [
        `should handle single record pages`,
        history(`users`, byId, [window(0, 1)]),
      ],
    ] as const
  ).map(([name, h]) => ({
    group: `Complex Pagination Scenarios`,
    name,
    history: h,
  })),
  {
    group: `Requested Window Verification`,
    name: `should return only the requested page`,
    history: history(`users`, byId, [window(20, 10)]),
  },
].map(({ group, name, history: h }) => ({
  group,
  name: name,
  history: structuredClone(h),
}))
