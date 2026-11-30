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
import {
  IR,
  and,
  createLiveQueryCollection,
  createLiveQueryWindowController,
  eq,
  gt,
  inArray,
  lt,
  queryOnce,
  upper,
} from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import fc from 'fast-check'
import { inject } from 'vitest'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { supabaseQueryFn } from '../src/functions'
import {
  conversions,
  makeRowsCollection as makeSharedRowsCollection,
  registerQueryOnceAggregateOracle,
} from '../tests/query-once-aggregate-oracle'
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

const makeRowsCollection = (syncMode: `eager` | `on-demand`) =>
  makeSharedRowsCollection(receiver, syncMode)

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

// The same PostgREST receiver also checks ordered windows. The independent
// model starts with all backend rows: filtering precedes ordering and limit,
// even when the provider cannot compare the parsed value or run the function.
const convertedCursorStates = [
  `converted cursor`,
  `descending converted cursor`,
  `zero-limit converted cursor`,
] as const
const windowStates = [
  `converted`,
  `residual`,
  `converted order`,
  `converted continuation`,
  `intersecting memberships`,
  `oversized memberships`,
  `native predicate`,
  `lexical text predicate`,
  `tied native continuation`,
  `descending native cursor`,
  `mixed order continuation`,
  ...convertedCursorStates,
] as const
const windowHistory = fc.record({
  beforeMatch: fc.integer({ min: 2, max: 7 }),
  hits: fc.integer({ min: 1, max: 4 }),
  limit: fc.integer({ min: 1, max: 4 }),
  extraMembers: fc.integer({ min: 720, max: 770 }),
  predicate: fc.constantFrom(...windowStates),
})
type WindowHistory =
  typeof windowHistory extends fc.Arbitrary<infer T> ? T : never

function usesConvertedCursor(
  predicate: WindowHistory[`predicate`],
): predicate is (typeof convertedCursorStates)[number] {
  return convertedCursorStates.some((state) => state === predicate)
}

oracleProperty({
  id: `supabase.filtered-ordered-window`,
  owns: [`src/functions.ts#supabaseQueryFn`],
  law: {
    statement: `A settled on-demand ordered window contains the first matching parsed rows up to the requested limit. A cursor acquisition supplies the boundary ties and enough rows to continue the ordered window. A zero-limit request for local ordering yields no rows.`,
    authority: `Supabase Collection Supported Query Operations and TanStack DB where/orderBy/limit semantics and LoadSubsetOptions cursor coverage.`,
    limits: `One local PostgREST table and a bounded window. Live windows use native or parsed order and can grow with both terms. Standalone ascending and descending cursors have no preceding boundary probe and use a leading-value cursor when the order has multiple terms. Predicates cover parsed numbers, a client-side upper expression, overlapping memberships, a native numeric comparison, and a lexical text range.`,
  },
  histories: {
    arbitrary: windowHistory,
    runs: 16,
    fixedSeeds: [2413],
    states: [
      ...windowStates,
      `page past provider cap`,
      `expanded converted window`,
      `native cursor past a tie group`,
    ],
    constructed: [
      ...windowStates.map((predicate) => ({
        name: predicate,
        enters: [predicate],
        build: (input: WindowHistory) => ({ ...input, predicate }),
      })),
      {
        name: `native cursor past a tie group`,
        enters: [`tied native continuation`, `native cursor past a tie group`],
        build: (input: WindowHistory): WindowHistory => ({
          ...input,
          limit: Math.max(2, input.limit),
          predicate: `tied native continuation`,
        }),
      },
      {
        name: `expanded converted window`,
        enters: [`converted continuation`, `expanded converted window`],
        build: (input: WindowHistory): WindowHistory => ({
          ...input,
          limit: Math.min(input.limit, 2),
          predicate: `converted continuation`,
        }),
      },
      {
        name: `page past provider cap`,
        enters: [`native predicate`, `page past provider cap`],
        build: (input: WindowHistory): WindowHistory => ({
          ...input,
          hits: Math.max(input.hits, 3),
          limit: Math.max(input.limit, 3),
          predicate: `native predicate`,
        }),
      },
    ],
  },
  model: ({ beforeMatch, hits, limit, predicate }) => {
    if (usesConvertedCursor(predicate)) {
      // The cursor owes both spellings of the boundary and the first limit
      // later rows. Extras are available for local filtering and ordering.
      const descending = predicate === `descending converted cursor`
      const boundary = descending ? 10 : 9
      const step = descending ? -1 : 1
      const start = beforeMatch + hits + 1
      return {
        initial: null,
        settled: null,
        isolatedCursor: null,
        convertedCursorRows:
          predicate === `zero-limit converted cursor`
            ? []
            : Array.from({ length: limit + 2 }, (_, index) => ({
                id: start + index,
                amount: index < 2 ? boundary : boundary + (index - 1) * step,
              })),
      }
    }
    if (predicate === `mixed order continuation`) {
      // Each score group has limit + 1 rows. Numeric 9 leads within its
      // group despite being last in text order. Score 20 precedes score 10.
      const width = limit + 1
      const first = [width, ...Array.from({ length: limit }, (_, i) => i + 1)]
      const next = first.map((id) => id + width)
      const ordered = [...first, ...next]
      return {
        initial: ordered.slice(0, limit),
        settled: ordered.slice(0, 2 * limit),
        isolatedCursor: null,
        convertedCursorRows: [...first, ...next.slice(0, limit)]
          .map((id) => {
            const position = (id - 1) % width
            return { id, amount: position === limit ? 9 : 10 + position }
          })
          .sort((a, b) => a.id - b.id),
      }
    }
    if (
      predicate === `tied native continuation` ||
      predicate === `descending native cursor`
    ) {
      // The first limit + 1 keys share a score. Once they are all loaded the
      // public order is by those keys, then by the remaining distinct scores.
      // The cursor owes the whole group plus limit rows after its boundary.
      const ids = Array.from({ length: 2 * limit + 1 }, (_, i) => i + 1)
      return {
        initial:
          predicate === `tied native continuation` ? ids.slice(0, limit) : null,
        settled:
          predicate === `tied native continuation`
            ? ids.slice(0, 2 * limit)
            : null,
        isolatedCursor: ids,
        convertedCursorRows: null,
      }
    }
    // In the lexical text range, uppercase Z precedes lowercase a under
    // TanStack DB's string predicate semantics. Lowercase b follows a.
    const matchingIds = Array.from(
      { length: hits },
      (_, i) => beforeMatch + i + 1,
    )
    const ids =
      predicate === `converted order` || predicate === `converted continuation`
        ? [
            ...matchingIds,
            ...Array.from({ length: beforeMatch }, (_, i) => i + 1),
          ]
        : matchingIds
    return {
      initial:
        predicate === `converted continuation` ? ids.slice(0, limit) : null,
      settled: ids.slice(
        0,
        predicate === `converted continuation` ? 2 * limit : limit,
      ),
      isolatedCursor: null,
      convertedCursorRows: null,
    }
  },
  driver: async (
    { beforeMatch, hits, limit, predicate, extraMembers },
    observe,
  ) => {
    const tied = predicate === `tied native continuation`
    const nativeDescending = predicate === `descending native cursor`
    const convertedCursor = usesConvertedCursor(predicate)
    const convertedDescending = predicate === `descending converted cursor`
    const mixed = predicate === `mixed order continuation`
    const descending = nativeDescending || convertedDescending || mixed
    const zeroLimit = predicate === `zero-limit converted cursor`
    const boundaryIndex = beforeMatch + hits
    const cursorAmounts = convertedCursor
      ? [
          ...Array.from({ length: boundaryIndex }, () =>
            convertedDescending ? `11` : `8`,
          ),
          ...(convertedDescending ? [`010`, `10.00`] : [`09`, `9.00`]),
          ...Array.from({ length: limit + 1 }, (_, index) =>
            String(convertedDescending ? 9 - index : 10 + index),
          ),
        ]
      : []
    const rows: Array<SeedRow> = Array.from(
      {
        length: convertedCursor
          ? cursorAmounts.length
          : mixed
            ? 2 * (limit + 1)
            : tied || nativeDescending
              ? 2 * limit + 1
              : beforeMatch + hits,
      },
      (_, i) => ({
        id: i + 1,
        label:
          predicate === `lexical text predicate`
            ? i < beforeMatch
              ? `b${i}`
              : `Z${i}`
            : i < beforeMatch
              ? `bob`
              : `alice`,
        amount: convertedCursor
          ? cursorAmounts[i]!
          : mixed
            ? i % (limit + 1) === limit
              ? `9`
              : String(10 + (i % (limit + 1)))
            : predicate === `converted order` ||
                predicate === `converted continuation`
              ? i < beforeMatch
                ? `10`
                : `9`
              : i < beforeMatch
                ? `9`
                : `1.50`,
        score: mixed
          ? i <= limit
            ? 20
            : 10
          : tied || nativeDescending
            ? i <= limit
              ? 20
              : nativeDescending
                ? 19 - i
                : 21 + i
            : null,
        recorded_at: null,
        big_count: null,
      }),
    )
    const { error } = await makeAdminClient().rpc(`reset_query_once_rows`, {
      rows,
    })
    if (error) throw error
    const { collection, requests, supabase } = makeRowsCollection(`on-demand`)
    try {
      const matchingIds = rows.slice(beforeMatch).map(({ id }) => id)
      const readContinuation = async () => {
        const live = createLiveQueryCollection((q) => {
          const source = q.from({ row: collection })
          if (mixed)
            return source
              .orderBy(({ row }) => row.score, `desc`)
              .orderBy(({ row }) => row.amount)
              .limit(limit)
          return tied
            ? source.orderBy(({ row }) => row.score).limit(limit)
            : source
                .orderBy(({ row }) => row.amount)
                .orderBy(({ row }) => row.id)
                .limit(limit)
        })
        const window = createLiveQueryWindowController(live, {
          pageSize: limit,
        })
        const unsubscribe = window.subscribe(() => {})
        try {
          await window.preload()
          const initial = window.getSnapshot().data.map(({ id }) => id)
          observe(`first ordered window`, initial)
          const continuationStart = requests.length
          await window.fetchNextPage()
          const expanded = window.getSnapshot().data
          if (tied)
            observe(
              `live keyset continuation`,
              requests
                .slice(continuationStart)
                .map((request) => request.search),
            )
          if (!tied && !mixed && expanded.length > initial.length)
            observe(`reach`, `expanded converted window`)
          return expanded
        } finally {
          unsubscribe()
          window.dispose()
          await live.cleanup()
        }
      }
      const result =
        convertedCursor || nativeDescending
          ? null
          : predicate === `converted continuation` || tied || mixed
            ? await readContinuation()
            : await queryOnce((q) => {
                const source = q.from({ row: collection })
                switch (predicate) {
                  case `converted order`:
                    return source
                      .orderBy(({ row }) => row.amount)
                      .orderBy(({ row }) => row.id)
                      .limit(limit)
                  case `converted`:
                    return source
                      .where(({ row }) => eq(row.amount, 1.5))
                      .orderBy(({ row }) => row.id)
                      .limit(limit)
                  case `residual`:
                    return source
                      .where(({ row }) => eq(upper(row.label), `ALICE`))
                      .orderBy(({ row }) => row.id)
                      .limit(limit)
                  case `intersecting memberships`:
                  case `oversized memberships`: {
                    const fillers = Array.from(
                      {
                        length:
                          predicate === `oversized memberships`
                            ? extraMembers
                            : 0,
                      },
                      (_, index) => 100_000_000 + index,
                    )
                    return source
                      .where(({ row }) =>
                        and(
                          inArray(row.id, [1, ...matchingIds, ...fillers]),
                          inArray(row.id, [
                            2,
                            ...matchingIds,
                            ...fillers.map((id) => -id),
                          ]),
                        ),
                      )
                      .orderBy(({ row }) => row.id)
                      .limit(limit)
                  }
                  case `native predicate`:
                    return source
                      .where(({ row }) => gt(row.id, beforeMatch))
                      .orderBy(({ row }) => row.id)
                      .limit(limit)
                  case `lexical text predicate`:
                    return source
                      .where(({ row }) => lt(row.label, `a`))
                      .orderBy(({ row }) => row.id)
                      .limit(limit)
                }
              })
      if (tied || nativeDescending || convertedCursor || mixed) {
        // An adapter cursor can be acquired without core's earlier boundary
        // probe. This call uses the real provider with a fresh request trace.
        const firstCursorRequest = requests.length
        const orderColumn = new IR.PropRef<number>([
          convertedCursor ? `amount` : `score`,
        ])
        const boundary = new IR.Value(
          convertedCursor ? (convertedDescending ? 10 : 9) : 20,
        )
        const localOrder = convertedCursor || mixed
        const cursorRows = await supabaseQueryFn<{
          id: number
          amount: unknown
        }>(
          supabase,
          `query_once_rows`,
          {
            client: new QueryClient(),
            queryKey: [`query_once_rows`],
            signal: new AbortController().signal,
            meta: {
              loadSubsetOptions: {
                where: convertedCursor
                  ? new IR.Func(`gt`, [
                      new IR.PropRef<number>([`id`]),
                      new IR.Value(beforeMatch),
                    ])
                  : undefined,
                orderBy: [
                  {
                    expression: orderColumn,
                    compareOptions: {
                      direction: descending ? `desc` : `asc`,
                      nulls: `first`,
                    },
                  },
                  ...(mixed
                    ? [
                        {
                          expression: new IR.PropRef<number>([`amount`]),
                          compareOptions: {
                            direction: `asc` as const,
                            nulls: `first` as const,
                          },
                        },
                      ]
                    : []),
                ],
                limit: zeroLimit ? 0 : limit,
                cursor: {
                  whereFrom: new IR.Func(descending ? `lt` : `gt`, [
                    orderColumn,
                    boundary,
                  ]),
                  whereCurrent: new IR.Func(`eq`, [orderColumn, boundary]),
                },
              },
            },
          },
          {
            keys: [`id`],
            conversions: localOrder ? conversions : undefined,
          },
        )
        const cursorRequests = requests.slice(firstCursorRequest)
        if (
          tied &&
          cursorRequests.some(
            (request) => request.searchParams.get(`score`) === `gt.20`,
          ) &&
          cursorRequests.some(
            (request) => request.searchParams.get(`score`) === `eq.20`,
          )
        )
          observe(`reach`, `native cursor past a tie group`)
        if (localOrder) {
          observe(`converted cursor acquisition`, {
            rows: cursorRows.map(({ id, amount }) => ({ id, amount })),
            requests: cursorRequests.map((request) => request.search),
          })
          if (
            zeroLimit
              ? cursorRequests.length === 0
              : cursorRequests.some((request) =>
                  request.pathname.endsWith(`/query_once_rows`),
                )
          )
            observe(`reach`, predicate)
        } else {
          if (
            nativeDescending &&
            cursorRequests.some(
              (request) => request.searchParams.get(`score`) === `lt.20`,
            )
          )
            observe(`reach`, predicate)
          observe(
            `isolated cursor rows`,
            cursorRows.map(({ id }) => id).sort((a, b) => a - b),
          )
        }
      }
      if (
        !convertedCursor &&
        !nativeDescending &&
        !mixed &&
        requests.some((request) =>
          request.pathname.endsWith(`/query_once_rows`),
        )
      )
        observe(`reach`, predicate)
      if (
        requests.some(
          (request) => Number(request.searchParams.get(`offset`)) > 0,
        )
      )
        observe(`reach`, `page past provider cap`)
      if (predicate === `native predicate`)
        observe(`first request limit`, requests[0]?.searchParams.get(`limit`))
      if (result)
        observe(
          `settled ordered window`,
          result.map(({ id }) => id),
        )
    } finally {
      await collection.cleanup()
    }
  },
  check: ({ predicate, limit }, trace, expected) => {
    if (expected.convertedCursorRows) {
      const actual = trace.find(
        ({ checkpoint }) => checkpoint === `converted cursor acquisition`,
      )?.value as
        | {
            rows: Array<{ id: number; amount: unknown }>
            requests: Array<string>
          }
        | undefined
      const required = expected.convertedCursorRows
      if (predicate === `zero-limit converted cursor`) {
        if (actual?.rows.length !== 0 || actual.requests.length !== 0)
          return violation(
            `converted cursor acquisition`,
            `zero limit loaded source data`,
            `zero-limit local cursor`,
            { actual, expected: { rows: [], requests: [] } },
          )
      } else {
        const requiredIds = new Set(required.map(({ id }) => id))
        const returned = actual?.rows
          .filter(({ id }) => requiredIds.has(id))
          .sort((a, b) => a.id - b.id)
        if (JSON.stringify(returned) !== JSON.stringify(required))
          return violation(
            `converted cursor acquisition`,
            `boundary ties or following parsed rows were missing, repeated, or incorrect`,
            `parsed cursor supplies the required rows`,
            { actual, expected: required },
          )
      }
      if (expected.settled === null) return pass
    }
    const serverLimit = trace.find(
      ({ checkpoint }) => checkpoint === `first request limit`,
    )?.value
    if (predicate === `native predicate` && serverLimit !== String(limit))
      return violation(
        `first request limit`,
        `expected limit ${limit}, received ${String(serverLimit)}`,
        `native window retains its provider limit`,
      )
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `settled ordered window`,
    )?.value
    if (expected.isolatedCursor) {
      const cursorRows = trace.find(
        ({ checkpoint }) => checkpoint === `isolated cursor rows`,
      )?.value
      if (
        JSON.stringify(cursorRows) !== JSON.stringify(expected.isolatedCursor)
      )
        return violation(
          `isolated cursor rows`,
          `cursor returned the wrong row set`,
          `cursor includes boundary ties and the requested continuation`,
          { actual: cursorRows, expected: expected.isolatedCursor },
        )
      if (expected.settled === null) return pass
      const continuation = trace.find(
        ({ checkpoint }) => checkpoint === `live keyset continuation`,
      )?.value
      const keysetRead =
        Array.isArray(continuation) &&
        continuation.some((search: unknown) => {
          if (typeof search !== `string`) return false
          const params = new URLSearchParams(search)
          return (
            params.get(`score`) === `gt.20` &&
            Number(params.get(`limit`)) > 0 &&
            !params.has(`offset`)
          )
        })
      if (!keysetRead)
        return violation(
          `live keyset continuation`,
          `the expanded window did not request a bounded continuation after the tie group`,
          `ordered window advances beyond the boundary tie group`,
          {
            actual: continuation,
            expected: `a bounded request with score=gt.20 and no offset`,
          },
        )
    }
    if (expected.initial !== null) {
      const initial = trace.find(
        ({ checkpoint }) => checkpoint === `first ordered window`,
      )?.value
      if (JSON.stringify(initial) !== JSON.stringify(expected.initial))
        return violation(
          `first ordered window`,
          `missing matching rows`,
          `first page of the ordered window`,
          { actual: initial, expected: expected.initial },
        )
    }
    return JSON.stringify(actual) === JSON.stringify(expected.settled)
      ? pass
      : violation(
          `settled ordered window`,
          `missing matching rows`,
          `filtered window: ${predicate}`,
          { actual, expected: expected.settled },
        )
  },
})
