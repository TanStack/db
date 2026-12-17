/**
 * Server-aggregate oracle for `experimental_queryOnce`.
 *
 * Law: for every query it accepts, `experimental_queryOnce(query, supabase)`
 * resolves to the same result as TanStack DB's `queryOnce(query)` over the
 * same table state. Routing a query to PostgREST is an optimization; it must
 * not change the answer. Authority: IFCS-154 and the function's contract.
 * Queries that are not aggregate-only "fall back to TanStack DB's own
 * `queryOnce`", and the server path returns a result "shaped like TanStack's
 * result", so a caller cannot choose a route and must not see one.
 *
 * Second law: the route itself is promised. The Supabase collection docs
 * (`docs/collections/supabase-collection.md#server-aggregates`) list the
 * conditions under which "the server computes it in a single PostgREST
 * request", and send "everything else" through TanStack DB's `queryOnce`.
 * The model predicts the route from the query alone; the production driver
 * counts the aggregate requests the installed client actually sent.
 *
 * Why generated histories: an aggregate-only select over one Supabase table is
 * the only query the server path computes. Its answer depends on details that
 * fixed examples rarely combine:
 *
 * - empty and all-null inputs, where SQL aggregates return `null` or `0`;
 * - columns the collection reads through `parse`, which PostgREST never sees;
 * - `min`/`max`, which TanStack DB computes with JavaScript comparisons;
 * - `limit`, `offset`, and `findOne` on the single aggregate row, including
 *   PostgreSQL null counts: unlimited LIMIT and zero OFFSET;
 * - a filter PostgREST cannot express, such as `eq(upper(label), 'A')`;
 * - a filter-only subquery source, whose `where` is pushed down too.
 * Null count inputs retain the 2026-12-01 PostgreSQL numeric-window decision
 * by Kyle Mathews (GitHub KyleAMathews). The builder removes a null LIMIT and
 * converts a null OFFSET to zero; ordinary OFFSET still requires orderBy.
 *
 * This module holds the shared grammar, model, production driver, and
 * comparison. Each receiver supplies a PostgREST: the e2e receiver a local
 * Supabase stack with `db_aggregates_enabled`, the Node receiver a controlled
 * PostgREST that evaluates filters and aggregates with SQL semantics.
 *
 * Limits:
 *
 * - one table;
 * - the aggregates `count`, `sum`, `avg`, `min`, and `max`, with `min` and
 *   `max` only over columns that hold no text (see ORDERABLE_COLUMNS);
 * - small integers and decimals that doubles represent exactly, so the
 *   comparison is exact and does not round averages;
 * - no grouped, joined, or computed queries. Those take TanStack DB's path on
 *   both sides, so this oracle says nothing about them.
 */
import {
  and,
  avg,
  count,
  createCollection,
  eq,
  gt,
  inArray,
  isNull,
  max,
  min,
  not,
  or,
  queryOnce,
  sum,
  upper,
} from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import fc from 'fast-check'
import { expect } from 'vitest'
import { z } from 'zod'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { experimental_queryOnce, supabaseCollectionOptions } from '../src/index'
import type { InitialQueryBuilder } from '@tanstack/db'
import type { SupabaseClient } from '@supabase/supabase-js'

// ── History grammar ─────────────────────────────────────────────────
//
// A history is one table state, written through the service-role client, and
// one to three aggregate queries run against it. Values come from small
// domains so that ties, nulls, and empty matches are common:
//
// - `score` is a small integer, so sums and averages stay exact in a double;
// - `label` mixes case and the empty string, which text collations order
//   differently;
// - `recorded_at` is a timestamptz, read into a `Date` with `parse`;
// - `big_count` is a bigint stored as text and read with `parse`, so `10`
//   orders after `9` in the collection but before it in Postgres;
// - `amount` is a decimal stored as text and read with `parse`, so the
//   collection can sum it while Postgres cannot sum text.
//
// Only aggregate-only selects over the `query_once_rows` table are generated,
// so every query is one the server path accepts. Illegal histories (a
// duplicate id, `sum` over text) are not generated.

const COLUMNS = [
  `id`,
  `score`,
  `label`,
  `recorded_at`,
  `big_count`,
  `amount`,
] as const
export type Column = (typeof COLUMNS)[number]
// TanStack DB orders a null as 0 in `min` and `max`, and JavaScript compares
// text with 0 inconsistently (`'a' < 0` and `0 < 'a'` are both false), so its
// result over a text column with nulls depends on row order. That is a
// @tanstack/db defect recorded in docs/contributing/oracle-coverage.md, so
// `min` and `max` are generated only over columns that hold no text.
const ORDERABLE_COLUMNS = COLUMNS.filter((column) => column !== `label`)
const CONVERTED_COLUMNS: ReadonlyArray<Column> = [
  `recorded_at`,
  `big_count`,
  `amount`,
]

export interface SeedRow {
  id: number
  score: number | null
  label: string | null
  recorded_at: string | null
  big_count: string | null
  amount: string | null
}

type Aggregate =
  | { fn: `count` | `min` | `max`; column: Column }
  | { fn: `sum` | `avg`; column: `id` | `score` | `amount` }
  /** `count(row)`: the whole row, not a column, which only TanStack DB counts */
  | { fn: `count`; column: `*` }

type Filter =
  | { kind: `amount-eq`; value: number }
  | { kind: `gt`; value: number }
  | { kind: `eq`; value: string }
  /** A text range: JavaScript and a database collation can order text differently */
  | { kind: `label-gt`; value: string }
  | { kind: `upper`; value: string }
  | { kind: `isNull`; column: Column }
  /** A null item makes a non-match UNKNOWN, as SQL's `= ANY` does */
  | { kind: `in`; ids: Array<number | null> }
  | { kind: `not`; inner: Filter }
  | { kind: `and` | `or`; left: Filter; right: Filter }

export interface AggregateQuery {
  /** Empty for a select with no aggregate, which is not aggregate-only */
  aggregates: Array<Aggregate>
  /** A plain column beside the aggregates, which is not aggregate-only */
  plainField?: Column
  /** Name the first aggregate `rows`, or `r ows`, which PostgREST would read as `rows` */
  rowsAlias?: boolean | `spaced`
  where?: Filter
  /** A filter applied inside a subquery source instead of the outer query */
  sourceWhere?: Filter
  /** An ordered window on the subquery source: more than a filter */
  sourceLimit?: number
  limit?: number | null
  offset?: number | null
  findOne: boolean
}

export const seedRows = fc.uniqueArray(
  fc.record({
    id: fc.integer({ min: 1, max: 12 }),
    score: fc.option(fc.integer({ min: -3, max: 3 }), { freq: 2 }),
    label: fc.option(fc.constantFrom(`a`, `A`, `b`, `B`, ``, `a b`), {
      freq: 2,
    }),
    recorded_at: fc.option(
      fc.constantFrom(
        `2026-01-01T00:00:00+00:00`,
        `2026-01-02T12:00:00+00:00`,
        `2025-12-31T23:59:59+00:00`,
      ),
    ),
    big_count: fc.option(fc.constantFrom(`9`, `10`, `-1`, `9007199254740993`)),
    amount: fc.option(fc.constantFrom(`1.5`, `2`, `-0.25`)),
  }),
  { maxLength: 8, selector: (row) => row.id },
)

// Weights keep most queries on the server path (count, sum, and avg with
// pushable filters and no paging), while every other branch still appears in
// each campaign. Reach below counts both.
const aggregate: fc.Arbitrary<Aggregate> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      fn: fc.constant(`count` as const),
      column: fc.constantFrom(...COLUMNS),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      fn: fc.constantFrom(`sum` as const, `avg` as const),
      // `score` is the nullable plain column, so it carries the null rules.
      column: fc.oneof(
        { weight: 2, arbitrary: fc.constant(`score` as const) },
        {
          weight: 1,
          arbitrary: fc.constantFrom(`id` as const, `amount` as const),
        },
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      fn: fc.constantFrom(`min` as const, `max` as const),
      column: fc.constantFrom(...ORDERABLE_COLUMNS),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.constant({ fn: `count`, column: `*` } as const),
  },
)

const filter: fc.Arbitrary<Filter> = fc.letrec<{ filter: Filter }>((tie) => ({
  filter: fc.oneof(
    { depthSize: `small`, withCrossShrink: true },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant(`gt` as const),
        value: fc.integer({ min: -3, max: 3 }),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant(`eq` as const),
        value: fc.constantFrom(`a`, `B`, ``),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant(`isNull` as const),
        column: fc.constantFrom(...COLUMNS),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant(`label-gt` as const),
        value: fc.constantFrom(`B`, `a`),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant(`in` as const),
        ids: fc.uniqueArray(
          fc.oneof(
            { weight: 4, arbitrary: fc.integer({ min: 1, max: 12 }) },
            { weight: 1, arbitrary: fc.constant(null) },
          ),
          { maxLength: 3 },
        ),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant(`not` as const),
        inner: tie(`filter`),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constantFrom(`and` as const, `or` as const),
        left: tie(`filter`),
        right: tie(`filter`),
      }),
    },
    {
      // Rarer than the pushable leaves: one unpushable leaf anywhere in a
      // query sends it to TanStack DB.
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant(`upper` as const),
        value: fc.constantFrom(`A`, `B`),
      }),
    },
  ),
})).filter

/** `undefined` in three of four cases */
const rarely = <T>(arbitrary: fc.Arbitrary<T>) =>
  fc.oneof(
    { weight: 3, arbitrary: fc.constant(undefined) },
    { weight: 1, arbitrary },
  )

export const aggregateQuery: fc.Arbitrary<AggregateQuery> = fc
  .record({
    // Rarely empty: a select with no aggregate is not aggregate-only.
    aggregates: fc.oneof(
      {
        weight: 9,
        arbitrary: fc.array(aggregate, { minLength: 1, maxLength: 3 }),
      },
      { weight: 1, arbitrary: fc.constant([] as Array<Aggregate>) },
    ),
    plainField: rarely(fc.constantFrom(...COLUMNS)),
    rowsAlias: fc.oneof(
      { weight: 3, arbitrary: fc.constant(undefined) },
      { weight: 1, arbitrary: fc.constant(true) },
      { weight: 1, arbitrary: fc.constant(`spaced` as const) },
    ),
    // fast-check builds the nil case with probability 1 / freq.
    where: fc.option(filter, { nil: undefined, freq: 3 }),
    sourceWhere: fc.option(filter, { nil: undefined, freq: 3 }),
    sourceLimit: rarely(fc.constantFrom(1, 2)),
    paging: rarely(
      fc.record(
        {
          limit: fc.constantFrom(null, 0, 1, 5),
          offset: fc.constantFrom(null, 0, 1),
        },
        { requiredKeys: [] },
      ),
    ),
    findOne: fc.boolean(),
  })
  .map(
    ({ paging, ...query }) => ({ ...query, ...paging }),
    (query) => {
      const {
        limit,
        offset,
        aggregates,
        plainField,
        rowsAlias,
        where: outer,
        sourceWhere,
        sourceLimit,
        findOne,
      } = query as Omit<AggregateQuery, `limit` | `offset`> & {
        limit?: null | 0 | 1 | 5
        offset?: null | 0 | 1
        rowsAlias?: true | `spaced`
        sourceLimit?: 1 | 2
      }
      const paging = {
        ...(limit === undefined ? {} : { limit }),
        ...(offset === undefined ? {} : { offset }),
      }
      return {
        aggregates,
        plainField,
        rowsAlias,
        where: outer,
        sourceWhere,
        sourceLimit,
        findOne,
        paging: Object.keys(paging).length === 0 ? undefined : paging,
      }
    },
  )

const REACH_STATES = [
  `server-route`,
  `server-empty-match`,
  `server-null-value`,
  `server-find-one`,
  `server-subquery-source`,
  `client-route`,
  `converted-column`,
  `converted-predicate`,
  `limit-or-offset`,
  `null-limit`,
  `null-offset`,
  `null-bounds`,
  `zero-limit-null-offset`,
  `unpushable-filter`,
  `negated-null-membership`,
  `empty-select`,
  `plain-select-field`,
  `windowed-source`,
  `rows-alias`,
  `whole-row-count`,
] as const
type ReachState = (typeof REACH_STATES)[number]

const history = fc.record({
  rows: seedRows,
  queries: fc.array(aggregateQuery, { minLength: 1, maxLength: 3 }),
  recipe: fc.option(fc.constantFrom(...REACH_STATES), {
    nil: undefined,
    freq: 1000000,
  }),
})

type History = typeof history extends fc.Arbitrary<infer T> ? T : never

// ── Production driver ───────────────────────────────────────────────
//
// Both sides read the same table through a Supabase collection created by
// this package, with the same `parse` conversions:
//
// - The production side runs `experimental_queryOnce` over an on-demand
//   collection (the default). Its Supabase client records every request, so
//   the driver can tell whether PostgREST computed the aggregate.
// - The reference side runs TanStack DB's `queryOnce` over an eager collection,
//   which loads every row and computes the aggregate in TanStack DB. It never
//   asks PostgREST to filter or aggregate, so it shares no translation with
//   the server path.

export const rowSchema = z.object({
  id: z.number(),
  score: z.number().nullable(),
  label: z.string().nullable(),
  recorded_at: z.date().nullable(),
  big_count: z.bigint().nullable(),
  amount: z.number().nullable(),
})

export const conversions = {
  parse: {
    recorded_at: (value: unknown) => new Date(value as string),
    big_count: (value: unknown) => BigInt(value as string),
    amount: (value: unknown) => Number(value),
  },
  serialize: {
    recorded_at: (value: Date) => value.toISOString(),
    big_count: (value: bigint) => value.toString(),
    amount: (value: number) => value.toString(),
  },
}

/**
 * A receiver supplies the PostgREST both sides read. `seed` replaces the table
 * with one history's rows. `client` returns a fresh Supabase client whose
 * requests are recorded, so the production driver can tell whether PostgREST
 * computed the aggregate.
 */
export interface QueryOnceReceiver {
  seed: (rows: ReadonlyArray<SeedRow>) => Promise<void>
  client: () => { supabase: SupabaseClient; requests: Array<URL> }
  /**
   * A controlled PostgREST can hold its responses: while armed, every read
   * stays pending until `release`, and a read whose signal aborts rejects as
   * fetch does. The local stack cannot, so the cancellation state is declared
   * only for receivers that supply this.
   */
  hold?: {
    /** Hold every read after the next `after` served reads. */
    arm: (after: number) => void
    pending: () => number
    signals: () => Array<AbortSignal | undefined>
    /** Answer the oldest held read with a server error. */
    fail: () => void
    release: () => void
  }
}

export function makeRowsCollection(
  receiver: QueryOnceReceiver,
  syncMode: `eager` | `on-demand`,
) {
  const { supabase, requests } = receiver.client()
  const collection = createCollection(
    supabaseCollectionOptions({
      tableName: `query_once_rows`,
      keys: [`id`],
      schema: rowSchema,
      supabase,
      queryClient: new QueryClient(),
      syncMode,
      ...conversions,
    }),
  )
  return { collection, supabase, requests }
}

export type RowsCollection = ReturnType<typeof makeRowsCollection>[`collection`]

// The builders are typed for the collection's row refs; the generated query
// picks columns at run time, so refs are passed as `never`.
type RowRef = Record<Column, never>

/** Renders a generated filter with TanStack DB's expression builders. */
export function where(row: RowRef, spec: Filter): ReturnType<typeof eq> {
  switch (spec.kind) {
    case `amount-eq`:
      return eq(row.amount, spec.value)
    case `gt`:
      return gt(row.score, spec.value)
    case `eq`:
      return eq(row.label, spec.value)
    case `label-gt`:
      return gt(row.label, spec.value)
    case `upper`:
      return eq(upper(row.label), spec.value)
    case `isNull`:
      return isNull(row[spec.column])
    case `in`:
      return inArray(row.id, spec.ids)
    case `not`:
      return not(where(row, spec.inner))
    case `and`:
      return and(where(row, spec.left), where(row, spec.right))
    case `or`:
      return or(where(row, spec.left), where(row, spec.right))
  }
}

const AGGREGATES: Record<Aggregate[`fn`], (arg: never) => unknown> = {
  count,
  sum,
  avg,
  min,
  max,
}

/**
 * The rows a generated query aggregates: the table, or a subquery that only
 * filters it, then the outer filter.
 */
function filteredRows(
  q: InitialQueryBuilder,
  collection: RowsCollection,
  spec: AggregateQuery,
) {
  const { sourceWhere, sourceLimit, where: outerWhere } = spec
  let source: unknown = collection
  if (sourceWhere !== undefined || sourceLimit !== undefined) {
    let inner = q.from({ inner: collection })
    if (sourceWhere !== undefined)
      inner = inner.where(({ inner: row }) =>
        where(row as unknown as RowRef, sourceWhere),
      )
    if (sourceLimit !== undefined)
      inner = inner
        .orderBy(({ inner: row }) => (row as unknown as RowRef).id)
        .limit(sourceLimit) as unknown as typeof inner
    source = inner
  }
  const query = q.from({ row: source as RowsCollection })
  return outerWhere === undefined
    ? query
    : query.where(({ row }) => where(row as unknown as RowRef, outerWhere))
}

export const aliasOf = (spec: AggregateQuery, index: number) => {
  const agg = spec.aggregates[index]!
  return spec.rowsAlias && index === 0
    ? spec.rowsAlias === `spaced`
      ? `r ows`
      : `rows`
    : `${agg.fn}_${agg.column}_${index}`
}
/** Every select alias of a generated query, aggregates then the plain field */
export const aliasesOf = (spec: AggregateQuery) => [
  ...spec.aggregates.map((_, index) => aliasOf(spec, index)),
  ...(spec.plainField === undefined ? [] : [`plain_${spec.plainField}`]),
]

/**
 * Builds the generated query. Its select holds only aggregates, so both sides
 * receive a query the server path accepts.
 */
export function buildQuery(collection: RowsCollection, spec: AggregateQuery) {
  return (q: InitialQueryBuilder) => {
    let selected = filteredRows(q, collection, spec).select(
      ({ row }) =>
        Object.fromEntries([
          ...spec.aggregates.map((agg, index) => [
            aliasOf(spec, index),
            AGGREGATES[agg.fn](
              agg.column === `*`
                ? (row as never)
                : (row as unknown as RowRef)[agg.column],
            ),
          ]),
          ...(spec.plainField === undefined
            ? []
            : [
                [
                  `plain_${spec.plainField}`,
                  (row as unknown as RowRef)[spec.plainField],
                ],
              ]),
        ]) as Record<string, ReturnType<typeof count>>,
    )
    if (spec.limit !== undefined) selected = selected.limit(spec.limit)
    if (spec.offset !== undefined) selected = selected.offset(spec.offset)
    return spec.findOne ? selected.findOne() : selected
  }
}

// ── Refinement check ────────────────────────────────────────────────
//
// Checkpoint: the settled promise of each query. Both results must be equal
// as values: the same number of rows, or `undefined` for `findOne` with no
// row, and in each row the same value of every selected alias. A `Date`
// equals only a `Date` at the same instant, a `bigint` only a `bigint`, and
// `null` only `null`. An error must match too: if the reference rejects,
// production must reject.
//
// The comparison projects each row to the select's aliases. TanStack DB's rows
// also carry the virtual fields `$key`, `$origin`, `$hasPendingWrites`, and
// `$collectionId`, which describe the temporary live-query Collection that
// `queryOnce` creates; `$collectionId` differs on every call. Rows that
// PostgREST computes have no such Collection. Authority: maintainer decision
// (Ivan Vasilov, 2026-11-11), recorded in docs/contributing/oracle-coverage.md.

export type Outcome =
  { ok: true; value: unknown } | { ok: false; error: string }
/** An outcome projected to the select's aliases, without the error text. */
export type Projected = { ok: true; value: unknown } | { ok: false }

export async function settle(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}

export function projectToAliases(
  value: unknown,
  aliases: Array<string>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((row) => projectToAliases(row, aliases))
  }
  if (value === undefined) return value
  const row = value as Record<string, unknown>
  return Object.fromEntries(
    aliases.map((alias) => {
      const field = row[alias]
      if (field instanceof Date) return [alias, { date: field.getTime() }]
      if (typeof field === `bigint`) return [alias, { bigint: String(field) }]
      return [alias, field]
    }),
  )
}

export function expectSameOutcome(
  production: Projected,
  reference: Projected,
  label: string,
): void {
  if (!reference.ok) {
    expect(production.ok, `${label}: reference rejected`).toBe(false)
    return
  }
  expect(production.ok, `${label}: production rejected`).toBe(true)
  if (!production.ok) return
  expect(production.value, label).toStrictEqual(reference.value)
}

// ── Route model ─────────────────────────────────────────────────────
//
// The docs promise the server route when all of these hold: the source is a
// Supabase collection or a subquery that only filters one; the select holds
// only `count`, `sum`, or `avg` of a single plain column; a `sum` or `avg` is
// not over a column read through `parse`; every `WHERE` can be pushed to
// PostgREST; and the query has no paging or other clause. Every generated
// query reads the one table, so the model decides from the aggregates, the
// filters, and paging. A predicate on a parsed column compares the parsed
// value, which PostgREST cannot apply, so `amount-eq` is not pushable; nor is
// `upper`. `mixed` is never allowed: the server path sends one request.

type Route = `server` | `client` | `mixed`

interface QueryObservation {
  actual: Projected
  expected: Projected
  route: Route
}

const isPushableFilter = (
  spec: Filter | undefined,
  negated = false,
): boolean => {
  // A text range compares by the database collation on the server and by
  // JavaScript order in TanStack DB, so the Collection's reads keep it local
  // and the aggregate route must too.
  switch (spec?.kind) {
    case `upper`:
    case `amount-eq`:
    case `label-gt`:
      return false
    // Any read of a parsed column stays in TanStack DB, even a null test
    // that PostgREST would answer the same way (docs: "none reads a column
    // through parse").
    case `isNull`:
      return !CONVERTED_COLUMNS.includes(spec.column)
    // PostgREST's list cannot hold null. Without negation, dropping the null
    // item excludes the same rows (UNKNOWN and FALSE both exclude); under
    // negation the non-matches are UNKNOWN, which PostgREST's NOT IN would
    // select, so that membership stays in TanStack DB.
    case `in`:
      return !(negated && spec.ids.includes(null))
    case `not`:
      return isPushableFilter(spec.inner, !negated)
    case `and`:
    case `or`:
      return (
        isPushableFilter(spec.left, negated) &&
        isPushableFilter(spec.right, negated)
      )
    default:
      return true
  }
}

const SERVER_FUNCTIONS: ReadonlyArray<Aggregate[`fn`]> = [`count`, `sum`, `avg`]

export function expectedRoute(spec: AggregateQuery): Route {
  const serverAggregates = spec.aggregates.every(
    ({ fn, column }) =>
      SERVER_FUNCTIONS.includes(fn) &&
      column !== `*` &&
      (fn === `count` || !CONVERTED_COLUMNS.includes(column)),
  )
  return serverAggregates &&
    spec.aggregates.length > 0 &&
    spec.plainField === undefined &&
    spec.sourceLimit === undefined &&
    // The public builder removes a null LIMIT; a null OFFSET remains an
    // explicit zero offset and still takes the client path.
    spec.limit == null &&
    spec.offset === undefined &&
    isPushableFilter(spec.where) &&
    isPushableFilter(spec.sourceWhere)
    ? `server`
    : `client`
}

// ── Reach ───────────────────────────────────────────────────────────
//
// Each state is credited from an observation
// rather than from the generated intent. The server-route states are the
// ones where SQL and TanStack DB aggregates differ, so the server path must
// translate:
//
// - `server-route`: production sent an aggregate select to PostgREST;
// - `server-empty-match`: that query matched no rows, where SQL still
//   returns one aggregate row;
// - `server-null-value`: an aggregated column held a null in a matched row,
//   which SQL skips and TanStack DB counts as 0;
// - `server-find-one`: that query used `findOne`;
// - `server-subquery-source`: that query read a filter-only subquery, whose
//   filter PostgREST applies too.
//
// The other states witness queries the server path must leave to TanStack DB:
//
// - `client-route`: production sent no aggregate select;
// - `converted-column`: an aggregate reads a parsed column with values;
// - `limit-or-offset`: the query set `limit` or `offset`;
// - `unpushable-filter`: a filter used `upper`, which PostgREST cannot apply;
// - `negated-null-membership`: a negated membership whose list holds null,
//   which PostgREST's NOT IN cannot express.

const usesUpper = (spec: Filter | undefined): boolean => {
  switch (spec?.kind) {
    case `upper`:
      return true
    case `not`:
      return usesUpper(spec.inner)
    case `and`:
    case `or`:
      return usesUpper(spec.left) || usesUpper(spec.right)
    default:
      return false
  }
}

const negatesNullMembership = (
  spec: Filter | undefined,
  negated = false,
): boolean => {
  switch (spec?.kind) {
    case `in`:
      return negated && spec.ids.includes(null)
    case `not`:
      return negatesNullMembership(spec.inner, !negated)
    case `and`:
    case `or`:
      return (
        negatesNullMembership(spec.left, negated) ||
        negatesNullMembership(spec.right, negated)
      )
    default:
      return false
  }
}

export const isAggregateSelect = (url: URL) =>
  /(^|[,:.])(count|sum|avg|min|max)\(\)/.test(
    url.searchParams.get(`select`) ?? ``,
  )

async function withCleanup(
  body: () => Promise<void>,
  ...cleanups: Array<() => Promise<unknown>>
): Promise<void> {
  let primary: { error: unknown } | undefined
  try {
    await body()
  } catch (error) {
    primary = { error }
  }
  const errors: Array<unknown> = []
  for (const cleanup of cleanups) {
    try {
      await cleanup()
    } catch (error) {
      errors.push(error)
    }
  }
  if (primary && errors.length > 0) {
    throw new AggregateError(
      [primary.error, ...errors],
      `Comparison and cleanup failed`,
      { cause: primary.error },
    )
  }
  if (primary) throw primary.error
  if (errors.length > 0) {
    throw new AggregateError(errors, `Cleanup failed`, { cause: errors[0] })
  }
}

async function runHistory(
  receiver: QueryOnceReceiver,
  { rows, queries }: ReturnType<typeof buildQueries>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  await receiver.seed(rows)

  const production = makeRowsCollection(receiver, `on-demand`)
  const reference = makeRowsCollection(receiver, `eager`)
  await withCleanup(
    async () => {
      for (const [index, spec] of queries.entries()) {
        const label = `query ${index}: ${JSON.stringify(spec)}`
        // A previous query's on-demand load can still be paging past the
        // provider cap. Wait until the client has been quiet for a few turns,
        // so this query's route is read from its own requests only.
        for (let quiet = 0, seen = -1; quiet < 3;) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
          if (production.requests.length === seen) quiet++
          else ((quiet = 0), (seen = production.requests.length))
        }
        production.requests.length = 0
        const actual = await settle(() =>
          experimental_queryOnce(
            buildQuery(production.collection, spec),
            production.supabase,
          ),
        )
        const expected = await settle(() =>
          queryOnce(buildQuery(reference.collection, spec)),
        )
        const aliases = aliasesOf(spec)
        // The route is read from the requests the installed client sent: the
        // server path sends exactly one aggregate select and nothing else.
        const aggregateRequests = production.requests.filter(isAggregateSelect)
        const route: Route =
          aggregateRequests.length === 1 && production.requests.length === 1
            ? `server`
            : aggregateRequests.length === 0
              ? `client`
              : `mixed`
        observe(label, {
          actual: actual.ok
            ? { ok: true, value: projectToAliases(actual.value, aliases) }
            : { ok: false },
          expected: expected.ok
            ? { ok: true, value: projectToAliases(expected.value, aliases) }
            : { ok: false },
          route,
        } satisfies QueryObservation)

        const matched: Array<Record<Column, unknown>> = await queryOnce((q) =>
          filteredRows(q, reference.collection, spec),
        )
        const aggregated = spec.aggregates.map(({ column }) =>
          matched.map((row) => (column === `*` ? row : row[column])),
        )
        if (production.requests.some(isAggregateSelect)) {
          observe(`reach`, `server-route` satisfies ReachState)
          if (matched.length === 0)
            observe(`reach`, `server-empty-match` satisfies ReachState)
          if (aggregated.some((values) => values.includes(null)))
            observe(`reach`, `server-null-value` satisfies ReachState)
          if (spec.findOne)
            observe(`reach`, `server-find-one` satisfies ReachState)
          if (spec.sourceWhere !== undefined)
            observe(`reach`, `server-subquery-source` satisfies ReachState)
        } else {
          observe(`reach`, `client-route` satisfies ReachState)
        }
        if (
          spec.aggregates.some(
            ({ column }, position) =>
              column !== `*` &&
              CONVERTED_COLUMNS.includes(column) &&
              aggregated[position]!.some((value) => value !== null),
          )
        )
          observe(`reach`, `converted-column` satisfies ReachState)
        if (spec.where?.kind === `amount-eq` && matched.length > 0)
          observe(`reach`, `converted-predicate` satisfies ReachState)
        if (spec.limit !== undefined || spec.offset !== undefined)
          observe(`reach`, `limit-or-offset` satisfies ReachState)
        // These are settled public outcomes, not serializer-layout checks.
        // Singleton constructions make null OFFSET a legal zero-offset query.
        if (actual.ok && expected.ok) {
          if (spec.limit === null)
            observe(`reach`, `null-limit` satisfies ReachState)
          if (spec.offset === null)
            observe(`reach`, `null-offset` satisfies ReachState)
          if (spec.limit === null && spec.offset === null)
            observe(`reach`, `null-bounds` satisfies ReachState)
          if (spec.limit === 0 && spec.offset === null)
            observe(`reach`, `zero-limit-null-offset` satisfies ReachState)
        }
        if ([spec.where, spec.sourceWhere].some(usesUpper))
          observe(`reach`, `unpushable-filter` satisfies ReachState)
        if (
          [spec.where, spec.sourceWhere].some((f) => negatesNullMembership(f))
        )
          observe(`reach`, `negated-null-membership` satisfies ReachState)
        if (spec.aggregates.length === 0)
          observe(`reach`, `empty-select` satisfies ReachState)
        if (spec.plainField !== undefined)
          observe(`reach`, `plain-select-field` satisfies ReachState)
        if (spec.sourceLimit !== undefined)
          observe(`reach`, `windowed-source` satisfies ReachState)
        if (spec.rowsAlias && spec.aggregates.length > 0)
          observe(`reach`, `rows-alias` satisfies ReachState)
        if (spec.aggregates.some(({ column }) => column === `*`))
          observe(`reach`, `whole-row-count` satisfies ReachState)
      }
    },
    () => production.collection.cleanup(),
    () => reference.collection.cleanup(),
  )
}

// Each construction splices a query into the generated history. The driver
// records the route from actual requests and compares the settled outcome.
const plainSum = { fn: `sum`, column: `score` } as const
const constructed = REACH_STATES.map((state) => ({
  name: state,
  enters: [state],
  build: (generated: History) => ({ ...generated, recipe: state }),
}))

function buildQueries(generated: History): {
  rows: Array<SeedRow>
  queries: Array<AggregateQuery>
} {
  const state = generated.recipe
  if (state === undefined) return generated
  const query: AggregateQuery = {
    aggregates: [plainSum],
    findOne: false,
  }
  const rows: Array<SeedRow> = [...generated.rows]
  switch (state) {
    case `server-empty-match`:
      rows.length = 0
      break
    case `server-null-value`:
    case `converted-column`:
    case `converted-predicate`:
      rows.push({
        id: 13,
        score: null,
        label: null,
        recorded_at: null,
        big_count: null,
        amount: state === `converted-predicate` ? `1.50` : `1.5`,
      })
      if (state === `converted-predicate`) {
        query.where = { kind: `amount-eq`, value: 1.5 }
        query.aggregates = [{ fn: `count`, column: `id` }]
        // Remove exact wire matches to distinguish comparison after parsing.
        for (const [index, row] of rows.entries()) {
          if (row.amount === `1.5`) rows[index] = { ...row, amount: `1.50` }
        }
      }
      if (state === `converted-column`)
        query.aggregates = [{ fn: `sum`, column: `amount` }]
      break
    case `server-find-one`:
      query.findOne = true
      break
    case `server-subquery-source`:
      query.sourceWhere = { kind: `gt`, value: -3 }
      break
    case `client-route`:
    case `unpushable-filter`:
      query.where = { kind: `upper`, value: `A` }
      break
    case `negated-null-membership`:
      // SQL: 1 = ANY('{2,NULL}') is NULL, so NOT selects no row.
      query.where = { kind: `not`, inner: { kind: `in`, ids: [2, null] } }
      query.aggregates = [{ fn: `count`, column: `id` }]
      break
    case `limit-or-offset`:
      query.limit = 1
      break
    case `null-limit`:
      query.limit = null
      break
    case `null-offset`:
      query.limit = 1
      query.offset = null
      query.findOne = true
      break
    case `null-bounds`:
      query.limit = null
      query.offset = null
      query.findOne = true
      break
    case `zero-limit-null-offset`:
      query.limit = 0
      query.offset = null
      query.findOne = true
      break
    case `empty-select`:
      query.aggregates = []
      break
    case `plain-select-field`:
      query.plainField = `label`
      break
    case `windowed-source`:
      query.sourceLimit = 1
      break
    case `rows-alias`:
      query.rowsAlias = true
      break
    case `whole-row-count`:
      query.aggregates = [{ fn: `count`, column: `*` }]
      break
    case `server-route`:
      break
  }
  // Keep a matching row so a null/zero count cannot pass only because both
  // executions saw an empty source. Generated ids are at most twelve.
  if (query.limit === null || query.offset === null)
    rows.push({
      id: 13,
      score: 0,
      label: null,
      recorded_at: null,
      big_count: null,
      amount: null,
    })
  return { rows, queries: [query, ...generated.queries] }
}

/**
 * Registers the oracle for one receiver. The caller names the owned code in
 * `owns` as an inline literal, which is forwarded to `oracleProperty`.
 */
export function registerQueryOnceAggregateOracle({
  id,
  owns,
  limits,
  receiver,
  timeout,
}: {
  id: string
  owns: ReadonlyArray<string>
  limits: string
  receiver: QueryOnceReceiver
  timeout?: number
}): void {
  oracleProperty({
    id,
    law: {
      statement: `At settlement, experimental_queryOnce agrees with core queryOnce over the same table, and computes an aggregate-only query with pushable filters in one PostgREST request.`,
      authority: `IFCS-154 and docs/collections/supabase-collection.md#server-aggregates; PostgreSQL numeric-window decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-01, for null count inputs.`,
      limits,
    },
    owns,
    histories: {
      arbitrary: history,
      runs: 40,
      fixedSeeds: [20261022],
      states: REACH_STATES,
      constructed,
    },
    // Each reference result comes from core queryOnce over the full table. The
    // route comes from the query alone.
    model: (generated, trace) => {
      const outcomes = trace
        .filter(({ checkpoint }) => checkpoint !== `reach`)
        .map(({ value }) => (value as QueryObservation).expected)
      return buildQueries(generated).queries.map((spec, index) => ({
        outcome: outcomes[index],
        route: expectedRoute(spec),
      }))
    },
    driver: (generated, observe) =>
      runHistory(receiver, buildQueries(generated), observe),
    check: (generated, observations, reference) => {
      const results = observations.filter(
        ({ checkpoint }) => checkpoint !== `reach`,
      )
      if (results.length !== buildQueries(generated).queries.length)
        return violation(
          `settlement`,
          `missing query outcome`,
          `aggregate parity`,
        )
      for (const [index, { checkpoint, value }] of results.entries()) {
        const { actual, route } = value as QueryObservation
        const expected = reference[index]!
        try {
          expectSameOutcome(actual, expected.outcome!, checkpoint)
        } catch (error) {
          return violation(checkpoint, String(error), `aggregate parity`, {
            actual,
            expected: expected.outcome,
          })
        }
        if (route !== expected.route)
          return violation(
            checkpoint,
            `the query took the ${route} route`,
            `server route`,
            { actual: route, expected: expected.route },
          )
      }
      // Generated constructions also retain their recipe. Enforce its reach
      // here, where fresh generated objects share the public-result check.
      if (
        generated.recipe !== undefined &&
        !observations.some(
          (entry) =>
            entry.checkpoint === `reach` && entry.value === generated.recipe,
        )
      )
        return violation(
          `reach`,
          `constructed query missed ${generated.recipe}`,
          `constructed reach`,
        )
      return pass
    },
    calibrations: [
      {
        name: `a null-limit construction must reach its public outcome`,
        history: { constructed: `null-limit` },
        law: `constructed reach`,
        corrupt: (trace) =>
          trace.filter(
            (entry) =>
              entry.checkpoint !== `reach` || entry.value !== `null-limit`,
          ),
      },
      {
        name: `an empty match cannot publish a SQL aggregate row`,
        history: { constructed: `server-empty-match` },
        law: `aggregate parity`,
        corrupt: (trace) =>
          trace.map((entry, index) =>
            index === 0
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as QueryObservation),
                    actual: { ok: true, value: [{ sum_score_0: null }] },
                  },
                }
              : entry,
          ),
      },
      {
        name: `a server-eligible query cannot run through the client`,
        history: { constructed: `server-route` },
        law: `server route`,
        corrupt: (trace) =>
          trace.map((entry, index) =>
            index === 0
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as QueryObservation),
                    route: `client`,
                  },
                }
              : entry,
          ),
      },
    ],
    timeout,
  })
}
