/**
 * This oracle owns `experimental_queryOnce`'s server-aggregate promise and the
 * filtered ordered-window promise on a local Supabase stack, checked on the
 * settled results and on the PostgREST requests the client sent. It owns
 * `src/query-once.ts#experimental_queryOnce`, `src/db.ts#createSupabaseConfig`
 * and `src/functions.ts#supabaseQueryFn`.
 *
 * ```ts
 * experimental_queryOnce((q) => q.from({ row }).select(({ row }) => ({ total: sum(row.amount) })), supabase)
 *   // → the same result as queryOnce(query) over the same table state
 *   // → computed in one PostgREST request, when the query is aggregate-only and its filters push down
 * createLiveQueryCollection((q) => q.from({ row }).where(predicate).orderBy(({ row }) => row.score).limit(n))
 *   // → once settled, the first n matching parsed rows, in the query's order
 * ```
 *
 * The shared modules `../tests/query-once-aggregate-oracle.ts` and
 * `../tests/ordered-window-oracle.ts` state the full laws, models, grammars,
 * drivers and checks. This receiver reads a real local PostgREST, with
 * aggregates enabled and `max_rows = 2`.
 *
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
 * Why generated histories: an aggregate-only select over one Supabase table is
 * the only query the server path computes. Its answer depends on details that
 * fixed examples rarely combine:
 *
 * - empty and all-null inputs, where SQL aggregates return `null` or `0`;
 * - columns the collection reads through `parse`, which PostgREST never sees;
 * - `min`/`max`, which TanStack DB computes with JavaScript comparisons;
 * - `limit`, `offset`, and `findOne` on the single aggregate row;
 * - a filter PostgREST cannot express, such as `eq(upper(label), 'A')`;
 * - a filter-only subquery source, whose `where` is pushed down too.
 *
 * Limits:
 *
 * - one local Supabase stack (PostgREST with `db_aggregates_enabled`) and one
 *   table;
 * - the aggregates `count`, `sum`, `avg`, `min`, and `max`, with `min` and
 *   `max` only over columns that hold no text (see ORDERABLE_COLUMNS);
 * - small integers and decimals that doubles represent exactly, so the
 *   comparison is exact and does not round averages;
 * - no grouped, joined, or computed queries. Those take TanStack DB's path on
 *   both sides, so this oracle says nothing about them.
 */
import { createClient } from '@supabase/supabase-js'
import { inject } from 'vitest'
import { registerOrderedWindowOracle } from '../tests/ordered-window-oracle'
import { registerQueryOnceAggregateOracle } from '../tests/query-once-aggregate-oracle'
import { makeAdminClient } from './setup'
import type {
  QueryOnceReceiver,
  SeedRow,
} from '../tests/query-once-aggregate-oracle'

// ── Local-stack receiver ────────────────────────────────────────────
//
// The shared oracle lives in tests/query-once-aggregate-oracle.ts. This
// receiver seeds the real table through the service-role client and reads it
// through the anon client against local PostgREST with aggregates enabled.

const receiver: QueryOnceReceiver = {
  seed: async (rows) => {
    const { error } = await makeAdminClient().rpc(`reset_query_once_rows`, {
      rows: rows as Array<SeedRow>,
    })
    if (error) throw new Error(`seeding failed: ${error.message}`)
  },
  client: () => {
    const requests: Array<URL> = []
    const supabase = createClient(
      inject(`supabaseUrl`),
      inject(`supabaseAnonKey`),
      {
        global: {
          fetch: (input, init) => {
            requests.push(new URL(input instanceof Request ? input.url : input))
            return fetch(input, init)
          },
        },
      },
    )
    return { supabase, requests }
  },
}

registerQueryOnceAggregateOracle({
  id: `supabase.query-once-aggregate`,
  // The route law also judges the marker that identifies a Supabase table.
  owns: [
    `src/query-once.ts#experimental_queryOnce`,
    `src/db.ts#createSupabaseConfig`,
  ],
  limits: `Select aliases only, one local PostgREST table, no text min/max or grouped aggregates.`,
  receiver,
  timeout: 300_000,
})

// The same local PostgREST, with `max_rows = 2`, also receives the ordered
// window oracle in tests/ordered-window-oracle.ts.
registerOrderedWindowOracle({
  id: `supabase.filtered-ordered-window`,
  owns: [`src/functions.ts#supabaseQueryFn`],
  limits: `One local PostgREST table and a bounded window. Live windows use native or parsed order and can grow with both terms. Standalone ascending and descending cursors have no preceding boundary probe and use a leading-value cursor when the order has multiple terms. Predicates cover parsed numbers, a client-side upper expression, overlapping memberships, a native numeric comparison, and a lexical text range.`,
  receiver,
})
