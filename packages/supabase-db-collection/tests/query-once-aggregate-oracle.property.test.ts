/**
 * This oracle owns `experimental_queryOnce`'s server-aggregate promise and the
 * filtered ordered-window promise over a controlled PostgREST with SQL
 * semantics, checked on the settled results and the requests the client
 * sent. It owns `src/query-once.ts#experimental_queryOnce`,
 * `src/db.ts#createSupabaseConfig` and `src/functions.ts#supabaseQueryFn`.
 *
 * ```ts
 * experimental_queryOnce((q) => q.from({ row }).select(({ row }) => ({ total: sum(row.amount) })), supabase)
 *   // → the same result as queryOnce(query) over the same table state
 *   // → computed in one PostgREST request, when the query is aggregate-only and its filters push down
 *   // → core queryOnce's result with no PostgREST request, when the collection is not one this package created
 * createLiveQueryCollection((q) => q.from({ row }).where(predicate).orderBy(({ row }) => row.score).limit(n))
 *   // → once settled, the first n matching parsed rows, in the query's order
 * ```
 *
 * Controlled Node receiver for the `experimental_queryOnce` server-aggregate
 * oracle in ./query-once-aggregate-oracle.ts. That module states the laws,
 * the history grammar, the model, and the comparison.
 *
 * This receiver replaces the local Supabase stack with a controlled PostgREST
 * in the Supabase client's `fetch`. The controlled PostgREST evaluates the
 * request's filters, ordering, paging, and aggregate select over the seeded
 * rows with SQL semantics, which are the independent authority here:
 *
 * - comparisons with `null` are unknown; `not` keeps unknown; `and` and `or`
 *   follow three-valued logic; a row is kept only when its filter is true;
 * - `count()` counts rows and `column.count()` the non-null values; `sum`,
 *   `avg`, `min`, and `max` skip nulls and are `null` over no values; a
 *   text column cannot be summed or averaged;
 * - typed comparison: integers and bigints as numbers, `timestamptz` as an
 *   instant, text as text, so `"1.5"` and `"1.50"` differ as Postgres says.
 *
 * Anything the controlled PostgREST does not understand is a PostgREST error
 * response, so an unexpected request fails the comparison instead of passing
 * through a lenient double. The reference side reads the table with `select=*`
 * only, so it shares no filter or aggregate translation with the server path.
 */
import { createClient } from '@supabase/supabase-js'
import {
  avg,
  createCollection,
  localOnlyCollectionOptions,
  queryOnce,
} from '@tanstack/db'
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { experimental_queryOnce } from '../src/index'
import { registerOrderedWindowOracle } from './ordered-window-oracle'
import {
  aggregateQuery,
  aliasesOf,
  buildQuery,
  conversions,
  expectSameOutcome,
  makeRowsCollection,
  projectToAliases,
  registerQueryOnceAggregateOracle,
  seedRows,
  settle,
} from './query-once-aggregate-oracle'
import type {
  Column,
  Projected,
  RowsCollection,
  SeedRow,
} from './query-once-aggregate-oracle'

type Wire = Record<Column, number | string | null>
type Truth = boolean | null

const TABLE_PATH = `/rest/v1/query_once_rows`
/** PostgREST's `db-max-rows`: the local stack's `max_rows = 2`. */
const MAX_ROWS = 2
/** The longest request URL the gateway accepts; longer ones fail. */
const MAX_URL_LENGTH = 8000
/** Requests served so far: ties take a different order on every other one. */
let served = 0
const NUMERIC: ReadonlyArray<Column> = [`id`, `score`]
const INSTANT: ReadonlyArray<Column> = [`recorded_at`]
const COLUMNS: ReadonlyArray<Column> = [
  `id`,
  `score`,
  `label`,
  `recorded_at`,
  `big_count`,
  `amount`,
]

class PostgrestFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const failure = (code: string, message: string) =>
  new PostgrestFailure(code, message)

// ── Filter syntax ──────────────────────────────────────────────────
//
// Top level: `column=op.value`, where `op` may be `not.op`, `is`, or `in`.
// Logic trees: `or=(a,b,and(c,d),not.and(e,f))` and `and=(...)`, each
// condition `column.op.value`. Values inside lists and trees may be quoted
// with backslash escapes.

type Node =
  | { kind: `cmp`; column: Column; op: string; value: string; negated: boolean }
  | { kind: `group`; op: `and` | `or`; items: Array<Node>; negated: boolean }

/** Splits on top-level commas, honouring parentheses and quotes. */
function splitTopLevel(text: string): Array<string> {
  const parts: Array<string> = []
  let depth = 0
  let quoted = false
  let current = ``
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quoted) {
      current += ch
      if (ch === `\\`) current += text[++i] ?? ``
      else if (ch === `"`) quoted = false
      continue
    }
    if (ch === `"`) quoted = true
    else if (ch === `(`) depth++
    else if (ch === `)`) depth--
    if (ch === `,` && depth === 0) {
      parts.push(current)
      current = ``
      continue
    }
    current += ch
  }
  if (depth !== 0 || quoted) throw failure(`PGRST100`, `unbalanced filter`)
  parts.push(current)
  return parts
}

const unquote = (raw: string): string =>
  raw.startsWith(`"`) && raw.endsWith(`"`) && raw.length >= 2
    ? raw.slice(1, -1).replace(/\\(.)/g, `$1`)
    : raw

function isColumn(name: string): name is Column {
  return COLUMNS.includes(name as Column)
}

/** `op.value` or `not.op.value` after the column. */
function parseOperation(column: string, rest: string): Node {
  if (!isColumn(column))
    throw failure(`42703`, `column query_once_rows.${column} does not exist`)
  let negated = false
  let text = rest
  if (text.startsWith(`not.`)) {
    negated = true
    text = text.slice(4)
  }
  const dot = text.indexOf(`.`)
  if (dot === -1) throw failure(`PGRST100`, `unexpected filter ${rest}`)
  const op = text.slice(0, dot)
  const value = text.slice(dot + 1)
  if (![`eq`, `gt`, `gte`, `lt`, `lte`, `is`, `in`].includes(op))
    throw failure(`PGRST100`, `unknown operator ${op}`)
  return { kind: `cmp`, column, op, value, negated }
}

/** A condition or nested group inside a logic tree. */
function parseTreeItem(item: string): Node {
  const group = /^(not\.)?(and|or)\((.*)\)$/s.exec(item)
  if (group) {
    return {
      kind: `group`,
      op: group[2] as `and` | `or`,
      items: splitTopLevel(group[3]!).map(parseTreeItem),
      negated: group[1] !== undefined,
    }
  }
  const dot = item.indexOf(`.`)
  if (dot === -1) throw failure(`PGRST100`, `unexpected condition ${item}`)
  return parseOperation(item.slice(0, dot), item.slice(dot + 1))
}

function parseFilters(params: URLSearchParams): Array<Node> {
  const nodes: Array<Node> = []
  for (const [key, value] of params) {
    if ([`select`, `order`, `limit`, `offset`].includes(key)) continue
    const tree = /^(not\.)?(and|or)$/.exec(key)
    if (tree) {
      if (!value.startsWith(`(`) || !value.endsWith(`)`))
        throw failure(`PGRST100`, `logic tree needs parentheses: ${value}`)
      nodes.push({
        kind: `group`,
        op: tree[2] as `and` | `or`,
        items: splitTopLevel(value.slice(1, -1)).map(parseTreeItem),
        negated: tree[1] !== undefined,
      })
      continue
    }
    nodes.push(parseOperation(key, value))
  }
  return nodes
}

// ── Three-valued evaluation ─────────────────────────────────────────

/** Parses a wire operand as the column's type, as Postgres would. */
function typed(column: Column, raw: string): number | string {
  const text = unquote(raw)
  if (NUMERIC.includes(column)) {
    if (!/^-?\d+$/.test(text))
      throw failure(`22P02`, `invalid input syntax for type integer: "${text}"`)
    return Number(text)
  }
  if (INSTANT.includes(column)) {
    const instant = Date.parse(text)
    if (Number.isNaN(instant))
      throw failure(
        `22007`,
        `invalid input syntax for type timestamp: "${text}"`,
      )
    return instant
  }
  return text
}

function stored(column: Column, value: number | string | null) {
  if (value === null) return null
  return INSTANT.includes(column) ? Date.parse(value as string) : value
}

function compare(node: Node & { kind: `cmp` }, row: Wire): Truth {
  const left = stored(node.column, row[node.column])
  if (node.op === `is`) {
    if (node.value !== `null`)
      throw failure(`PGRST100`, `unsupported is.${node.value}`)
    return left === null
  }
  if (node.op === `in`) {
    if (!node.value.startsWith(`(`) || !node.value.endsWith(`)`))
      throw failure(`PGRST100`, `in needs a list: ${node.value}`)
    const inner = node.value.slice(1, -1)
    const members =
      inner === `` ? [] : splitTopLevel(inner).map((m) => typed(node.column, m))
    if (left === null) return members.length === 0 ? false : null
    return members.includes(left)
  }
  if (left === null) return null
  const right = typed(node.column, node.value)
  // Text ranges follow the database collation, here en-US, which orders
  // letters case-insensitively first; JavaScript orders by code unit.
  const order =
    typeof left === `string` && typeof right === `string`
      ? left.localeCompare(right, `en-US`)
      : left < right
        ? -1
        : left > right
          ? 1
          : 0
  switch (node.op) {
    case `eq`:
      return left === right
    case `gt`:
      return order > 0
    case `gte`:
      return order >= 0
    case `lt`:
      return order < 0
    case `lte`:
      return order <= 0
  }
  throw failure(`PGRST100`, `unknown operator ${node.op}`)
}

const negate = (truth: Truth): Truth => (truth === null ? null : !truth)

function evaluate(node: Node, row: Wire): Truth {
  let truth: Truth
  if (node.kind === `cmp`) {
    truth = compare(node, row)
  } else {
    const truths = node.items.map((item) => evaluate(item, row))
    truth =
      node.op === `and`
        ? truths.includes(false)
          ? false
          : truths.includes(null)
            ? null
            : true
        : truths.includes(true)
          ? true
          : truths.includes(null)
            ? null
            : false
  }
  return node.negated ? negate(truth) : truth
}

// ── Select, order, and paging ───────────────────────────────────────

function aggregateValue(
  fn: string,
  column: Column | null,
  rows: Array<Wire>,
): number | string | null {
  if (fn === `count`) {
    return column === null
      ? rows.length
      : rows.filter((row) => row[column] !== null).length
  }
  if (column === null) throw failure(`PGRST100`, `${fn}() needs a column`)
  // Postgres resolves the function by the column's type, whatever the rows.
  if ((fn === `sum` || fn === `avg`) && !NUMERIC.includes(column))
    throw failure(`42883`, `function ${fn}(text) does not exist`)
  const values = rows.map((row) => row[column]).filter((v) => v !== null)
  if (values.length === 0) return null
  if (fn === `sum` || fn === `avg`) {
    const total = (values as Array<number>).reduce((a, b) => a + b, 0)
    return fn === `sum` ? total : total / values.length
  }
  if (fn === `min` || fn === `max`) {
    const keyed = values.map((v) => stored(column, v)!)
    const pick = keyed.reduce((a, b) =>
      fn === `min` ? (b < a ? b : a) : b > a ? b : a,
    )
    return values[keyed.indexOf(pick)]!
  }
  throw failure(`PGRST100`, `unknown aggregate ${fn}`)
}

function select(selection: string, rows: Array<Wire>): Array<unknown> {
  if (selection === `*`) return rows
  const parts = splitTopLevel(selection)
  if (
    parts.some(
      (part) => !/\.(count|sum|avg|min|max)\(\)$|^[^:]+:count\(\)$/.test(part),
    )
  )
    throw failure(`PGRST100`, `unsupported select ${selection}`)
  const row: Record<string, unknown> = {}
  for (const part of parts) {
    const match =
      /^(?:([^:]+):)?(?:([a-z_]+)\.)?(count|sum|avg|min|max)\(\)$/.exec(part)
    if (!match) throw failure(`PGRST100`, `unsupported select part ${part}`)
    const [, alias, column, fn] = match
    if (column !== undefined && !isColumn(column))
      throw failure(`42703`, `column query_once_rows.${column} does not exist`)
    row[alias ?? fn!] = aggregateValue(fn!, column ?? null, rows)
  }
  return [row]
}

/**
 * Rows tied under the requested order come back in a different order on
 * every other request, as Postgres is free to do; only a total order is
 * stable across requests. With no order, the whole result is one tie group.
 */
function breakTies(
  rows: Array<Wire>,
  tied: (a: Wire, b: Wire) => boolean,
): Array<Wire> {
  if (served % 2 === 0) return rows
  const result: Array<Wire> = []
  for (let start = 0; start < rows.length;) {
    let end = start + 1
    while (end < rows.length && tied(rows[start]!, rows[end]!)) end++
    result.push(...rows.slice(start, end).reverse())
    start = end
  }
  return result
}

function order(spec: string | null, rows: Array<Wire>): Array<Wire> {
  if (spec === null) return breakTies(rows, () => true)
  const sorts = spec.split(`,`).map((term) => {
    const match =
      /^([a-z_]+)(?:\.(asc|desc))?(?:\.(nullsfirst|nullslast))?$/.exec(term)
    if (!match || !isColumn(match[1]!))
      throw failure(`PGRST100`, `unsupported order ${term}`)
    const descending = match[2] === `desc`
    return {
      column: match[1],
      descending,
      nullsFirst: match[3] ? match[3] === `nullsfirst` : descending,
    }
  })
  const compare = (a: Wire, b: Wire) => {
    for (const { column, descending, nullsFirst } of sorts) {
      const left = stored(column, a[column])
      const right = stored(column, b[column])
      if (left === right) continue
      if (left === null) return nullsFirst ? -1 : 1
      if (right === null) return nullsFirst ? 1 : -1
      const sign = left < right ? -1 : 1
      return descending ? -sign : sign
    }
    return 0
  }
  return breakTies([...rows].sort(compare), (a, b) => compare(a, b) === 0)
}

// ── The controlled PostgREST ────────────────────────────────────────

function respond(rows: ReadonlyArray<Wire>, url: URL): Response {
  served++
  if (url.href.length > MAX_URL_LENGTH)
    throw failure(`414`, `Request-URI Too Long`)
  if (url.pathname !== TABLE_PATH)
    throw failure(`42P01`, `relation ${url.pathname} does not exist`)
  const params = url.searchParams
  const filters = parseFilters(params)
  const matched = rows.filter((row) =>
    filters.every((node) => evaluate(node, row) === true),
  )
  const selection = params.get(`select`) ?? `*`
  const body = select(selection, order(params.get(`order`), matched))
  const offset = Number(params.get(`offset`) ?? 0)
  const limit = params.get(`limit`)
  // The cap bounds every response, whatever limit the request asked for.
  const page = body.slice(
    offset,
    offset + Math.min(limit === null ? MAX_ROWS : Number(limit), MAX_ROWS),
  )
  const end = offset + page.length - 1
  return Response.json(page, {
    headers: {
      'content-range':
        page.length > 0
          ? `${offset}-${end}/${body.length}`
          : `*/${body.length}`,
    },
  })
}

/** Responses the controlled PostgREST is holding, with their request signals. */
const holding = {
  armed: false,
  /** Reads served up to this count still answer at once. */
  armAt: 0,
  pending: [] as Array<{
    signal?: AbortSignal
    settle: (response: Response) => void
    response: Response
  }>,
  /** Signals of held reads that aborted since the hold was armed. */
  aborted: [] as Array<AbortSignal | undefined>,
}
const hold = {
  arm: (after: number) => {
    holding.armed = true
    holding.armAt = served + after
    holding.aborted = []
  },
  pending: () => holding.pending.length,
  /** Every read held since arming: the ones still pending and the aborted. */
  signals: () => [
    ...holding.aborted,
    ...holding.pending.map(({ signal }) => signal),
  ],
  fail: () => {
    holding.pending.shift()?.settle(
      Response.json(
        {
          code: `XX000`,
          message: `internal error`,
          details: null,
          hint: null,
        },
        { status: 500 },
      ),
    )
  },
  release: () => {
    holding.armed = false
    for (const { settle, response } of holding.pending.splice(0))
      settle(response)
  },
}

function controlledPostgrest(rows: ReadonlyArray<Wire>): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    // fetch rejects at once for a signal that is already aborted.
    if (init?.signal?.aborted)
      return Promise.reject(
        (init.signal.reason as unknown) ??
          new DOMException(`The operation was aborted.`, `AbortError`),
      )
    try {
      if ((init?.method ?? `GET`) !== `GET`)
        throw failure(`PGRST100`, `only GET is controlled`)
      const response = respond(rows, url)
      if (!holding.armed || served <= holding.armAt)
        return Promise.resolve(response)
      // A held read settles on release or failure, or rejects when its
      // signal aborts, as fetch does.
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal ?? undefined
        const entry = { signal, settle: resolve, response }
        holding.pending.push(entry)
        signal?.addEventListener(
          `abort`,
          () => {
            // An aborted read leaves the queue, so a later failure or release
            // settles a read that is still pending.
            holding.pending.splice(holding.pending.indexOf(entry), 1)
            holding.aborted.push(signal)
            reject(
              (signal.reason as unknown) ??
                new DOMException(`The operation was aborted.`, `AbortError`),
            )
          },
          { once: true },
        )
      })
    } catch (error) {
      const { code, message } =
        error instanceof PostgrestFailure
          ? error
          : { code: `PGRST000`, message: String(error) }
      return Promise.resolve(
        Response.json(
          { code, message, details: null, hint: null },
          {
            status: 400,
          },
        ),
      )
    }
  }
}

// The seeded rows are the table. `seed` replaces them for each history, and
// every client created afterwards reads the replaced rows.
let table: ReadonlyArray<Wire> = []
let serial = 0

const controlledReceiver = {
  hold,
  seed: (rows: ReadonlyArray<SeedRow>) => {
    table = rows.map((row) => ({ ...row }))
    // Tie order depends on the count of served reads; a history starts at
    // zero so that two runs of it see the same provider.
    served = 0
    return Promise.resolve()
  },
  client: () => {
    const requests: Array<URL> = []
    const postgrest = controlledPostgrest(table)
    const supabase = createClient(`http://localhost:54321`, `test-key`, {
      auth: {
        persistSession: false,
        storageKey: `supabase-query-once-${serial++}`,
      },
      global: {
        fetch: (input, init) => {
          requests.push(
            new URL(input instanceof Request ? input.url : String(input)),
          )
          return postgrest(input, init)
        },
      },
    })
    return { supabase, requests }
  },
}

registerQueryOnceAggregateOracle({
  id: `supabase.query-once-aggregate.controlled`,
  // The route law also judges the marker that identifies a Supabase table.
  owns: [
    `src/query-once.ts#experimental_queryOnce`,
    `src/db.ts#createSupabaseConfig`,
  ],
  limits: `Select aliases only, one controlled PostgREST table with SQL semantics for its filters and aggregates and a two-row response cap, no grouped aggregates, no real collation.`,
  receiver: controlledReceiver,
})

// The same controlled PostgREST receives the on-demand ordered-window oracle.
// Its two-row cap makes every window page past the provider cap, and the
// eager auto-index that the Supabase config sets is what lets an ordered
// on-demand window continue past its boundary.
registerOrderedWindowOracle({
  id: `supabase.filtered-ordered-window.controlled`,
  owns: [`src/functions.ts#supabaseQueryFn`, `src/db.ts#createSupabaseConfig`],
  limits: `One controlled PostgREST table with SQL semantics for its filters, ordering, and two-row response cap, and a bounded window. Text order follows JavaScript comparison, not a database collation. Live windows use native or parsed order and can grow with both terms. Standalone ascending and descending cursors have no preceding boundary probe and use a leading-value cursor when the order has multiple terms.`,
  receiver: controlledReceiver,
})

// ── A collection this package did not create ────────────────────────
//
// Law: `experimental_queryOnce` sends a query over a collection that this
// package did not create through TanStack DB's `queryOnce`, with no PostgREST
// request, and resolves to the same result. The marker that identifies a
// Supabase table is a symbol on the options this package returns, so a
// property of the application's own config cannot stand in for it, not even
// one literally named `undefined`. Authority: the queryOnce contract ("a
// collection this package did not create has no table") and the docs'
// server-aggregate conditions ("the source is a Supabase collection").
//
// The history is one seeded local-only collection, one generated aggregate
// query from the shared grammar, and whether the config carries a literal
// `undefined` property. Both sides read the same collection, so the
// differential comparison is the shared one; the route must be the client.

type ParsedRow = {
  id: number
  score: number | null
  label: string | null
  recorded_at: Date | null
  big_count: bigint | null
  amount: number | null
}

const parseSeedRow = (row: SeedRow): ParsedRow => ({
  ...row,
  recorded_at:
    row.recorded_at === null
      ? null
      : conversions.parse.recorded_at(row.recorded_at),
  big_count:
    row.big_count === null ? null : conversions.parse.big_count(row.big_count),
  amount: row.amount === null ? null : conversions.parse.amount(row.amount),
})

const foreignHistory = fc.record({
  rows: seedRows,
  query: aggregateQuery,
  literalUndefinedKey: fc.boolean(),
})
type ForeignHistory =
  typeof foreignHistory extends fc.Arbitrary<infer T> ? T : never

oracleProperty({
  id: `supabase.query-once-aggregate.foreign-source`,
  owns: [
    `src/query-once.ts#experimental_queryOnce`,
    `src/db.ts#createSupabaseConfig`,
  ],
  law: {
    statement: `experimental_queryOnce over a collection this package did not create resolves to core queryOnce's result and sends no PostgREST request, whatever properties the application's config carries.`,
    authority: `The queryOnce contract: a collection this package did not create has no table; docs/collections/supabase-collection.md#server-aggregates.`,
    limits: `One local-only collection of parsed rows and one aggregate query from the shared grammar in Node. The application property exercised is one literally named undefined.`,
  },
  histories: {
    arbitrary: foreignHistory,
    runs: 20,
    fixedSeeds: [20261022],
    states: [`literal undefined key`],
    constructed: [
      {
        name: `literal undefined key`,
        enters: [`literal undefined key`],
        build: (history: ForeignHistory) => ({
          ...history,
          literalUndefinedKey: true,
        }),
      },
    ],
  },
  model: (_history, trace) => {
    const result = trace.find(({ checkpoint }) => checkpoint === `settled`)
    return {
      outcome: (result?.value as { expected: Projected } | undefined)?.expected,
      requests: 0,
    }
  },
  driver: async ({ rows, query, literalUndefinedKey }, observe) => {
    const options = localOnlyCollectionOptions<ParsedRow, number>({
      id: `foreign-${literalUndefinedKey}`,
      getKey: (row) => row.id,
      initialData: rows.map(parseSeedRow),
    })
    if (literalUndefinedKey) {
      Object.assign(options, { undefined: {} })
      observe(`reach`, `literal undefined key`)
    }
    const collection = createCollection(options) as unknown as RowsCollection
    const requests: Array<URL> = []
    const supabase = createClient(`http://localhost:54321`, `test-key`, {
      auth: {
        persistSession: false,
        storageKey: `supabase-foreign-${serial++}`,
      },
      global: {
        fetch: (input, init) => {
          requests.push(
            new URL(input instanceof Request ? input.url : String(input)),
          )
          return controlledPostgrest([])(input, init)
        },
      },
    })
    try {
      const actual = await settle(() =>
        experimental_queryOnce(buildQuery(collection, query), supabase),
      )
      const expected = await settle(() =>
        queryOnce(buildQuery(collection, query)),
      )
      const aliases = aliasesOf(query)
      const project = (outcome: typeof actual): Projected =>
        outcome.ok
          ? { ok: true, value: projectToAliases(outcome.value, aliases) }
          : { ok: false }
      observe(`settled`, {
        actual: project(actual),
        expected: project(expected),
        requests: requests.length,
      })
    } finally {
      await collection.cleanup()
    }
  },
  check: (_history, trace, expected) => {
    const result = trace.find(({ checkpoint }) => checkpoint === `settled`)
    if (!result || !expected.outcome)
      return violation(`settled`, `missing query outcome`, `aggregate parity`)
    const { actual, requests } = result.value as {
      actual: Projected
      requests: number
    }
    try {
      expectSameOutcome(actual, expected.outcome, `foreign source`)
    } catch (error) {
      return violation(`settled`, String(error), `aggregate parity`, {
        actual,
        expected: expected.outcome,
      })
    }
    if (requests !== expected.requests)
      return violation(
        `settled`,
        `the query sent ${requests} PostgREST requests`,
        `client route`,
        { actual: requests, expected: expected.requests },
      )
    return pass
  },
  calibrations: [
    {
      name: `a request to the provider is not the client route`,
      history: { constructed: `literal undefined key` },
      law: `client route`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled`
            ? { ...entry, value: { ...(entry.value as object), requests: 1 } }
            : entry,
        ),
    },
  ],
})

// ── A contradictory aggregate row ───────────────────────────────────
//
// The server path reads an average as a sum and the count of the values it
// added. A non-null sum means at least one value, so a row whose count is
// missing, zero, or null beside it contradicts itself: the provider broke
// its contract. AGENTS.md ("Separate Valid Edge Cases from Contract
// Contradictions") requires rejecting at the boundary, not publishing the
// NaN or Infinity that dividing by it gives. This PostgREST double answers
// every aggregate select with such a row, so it judges only that rejection.

const FAULTS = [`missing count`, `zero count`, `null count`] as const
type Fault = (typeof FAULTS)[number]
const contradictionHistory = fc.record({
  fault: fc.constantFrom(...FAULTS),
  column: fc.constantFrom(`id` as const, `score` as const),
  rows: fc.integer({ min: 1, max: 4 }),
  sum: fc.integer({ min: -6, max: 6 }),
})
type ContradictionHistory =
  typeof contradictionHistory extends fc.Arbitrary<infer T> ? T : never

const contradictoryRow = ({ fault, rows, sum }: ContradictionHistory) => ({
  a: rows,
  a0: sum,
  ...(fault === `missing count`
    ? {}
    : { b0: fault === `zero count` ? 0 : null }),
})

oracleProperty({
  id: `supabase.query-once-aggregate.contradiction`,
  owns: [`src/query-once.ts#experimental_queryOnce`],
  law: {
    statement: `For every server aggregate response in which an average's sum is not null but the count of its values is missing, zero, or null, experimental_queryOnce rejects.`,
    authority: `AGENTS.md, "Separate Valid Edge Cases from Contract Contradictions": a contradictory collaborator signal is an invariant violation, rejected at the boundary.`,
    limits: `One avg over a plain column of an on-demand collection, answered by a PostgREST double that returns only the contradictory row; a contradiction in count or sum alone is not generated.`,
  },
  histories: {
    arbitrary: contradictionHistory,
    runs: 20,
    fixedSeeds: [20261221],
    states: [...FAULTS],
    constructed: FAULTS.map((fault) => ({
      name: fault,
      enters: [fault],
      build: (history: ContradictionHistory) => ({ ...history, fault }),
    })),
  },
  model: () => ({ rejects: true }),
  driver: async (history, observe) => {
    observe(`reach`, history.fault satisfies Fault)
    const { collection, supabase } = makeRowsCollection(
      {
        seed: () => Promise.resolve(),
        client: () => ({
          supabase: createClient(`http://localhost:54321`, `test-key`, {
            auth: {
              persistSession: false,
              storageKey: `supabase-contradiction-${serial++}`,
            },
            global: {
              fetch: (input) => {
                const url = new URL(
                  input instanceof Request ? input.url : String(input),
                )
                const aggregate = /\.(sum|count)\(\)/.test(
                  url.searchParams.get(`select`) ?? ``,
                )
                return Promise.resolve(
                  Response.json(aggregate ? [contradictoryRow(history)] : []),
                )
              },
            },
          }),
          requests: [],
        }),
      },
      `on-demand`,
    )
    try {
      const outcome = await settle(() =>
        experimental_queryOnce(
          (q) =>
            q
              .from({ row: collection })
              .select(({ row }) => ({ mean: avg(row[history.column]) })),
          supabase,
        ),
      )
      observe(`settled`, { ok: outcome.ok })
    } finally {
      await collection.cleanup()
    }
  },
  check: (_history, trace) => {
    const result = trace.find(({ checkpoint }) => checkpoint === `settled`)
    if (!result)
      return violation(
        `settled`,
        `missing query outcome`,
        `contradiction rejects`,
      )
    return (result.value as { ok: boolean }).ok
      ? violation(
          `settled`,
          `the query fulfilled with a contradictory average`,
          `contradiction rejects`,
        )
      : pass
  },
  calibrations: [
    {
      name: `a fulfilled contradictory average is rejected`,
      history: { constructed: `zero count` },
      law: `contradiction rejects`,
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === `settled`
            ? { ...entry, value: { ok: true } }
            : entry,
        ),
    },
  ],
})
