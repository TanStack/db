/**
 * This oracle owns an on-demand Supabase Collection's promise for filtered
 * ordered windows and cursor acquisitions, checked on the settled window rows
 * and on the PostgREST requests the installed client sent. It owns the
 * production entry that each receiver passes as `owns`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).where(predicate).orderBy(({ row }) => row.score).limit(n))
 *                                                   // → once settled, the first n matching parsed rows, in the query's order
 * createLiveQueryWindowController(live, { pageSize }).fetchNextPage()
 *                                                   // → the window continues past the boundary tie group
 * supabaseQueryFn(supabase, table, { meta: { loadSubsetOptions: { orderBy, cursor, limit } } }, { keys })
 *                                                   // → the boundary ties and enough rows to continue the ordered window
 *                                                   // → no rows, when the limit is 0 and the order is local
 * collection.cleanup()                              // → aborts the in-flight loads; a later response publishes nothing
 * ```
 *
 * Filtered ordered-window oracle for on-demand Supabase Collections.
 *
 * Law: a settled on-demand ordered window contains the first matching parsed
 * rows up to the requested limit, in the query's order. A cursor acquisition
 * supplies the boundary ties and enough rows to continue the ordered window.
 * A zero-limit request for local ordering yields no rows. Authority: the
 * Supabase Collection guide's supported query operations, TanStack DB's
 * where/orderBy/limit semantics, and the LoadSubsetOptions cursor contract.
 *
 * The independent model starts with all backend rows: filtering precedes
 * ordering and limit, even when the provider cannot compare the parsed value
 * or run the function. The production driver reads through the installed
 * Supabase client, so the PostgREST requests it records are the adapter's
 * own. Each receiver supplies the PostgREST: the local stack with its
 * `max_rows = 2` cap, or a controlled PostgREST with the same cap.
 * The cursor's disjoint tie and following-row reads may interleave. Their
 * recording retains each branch's page order and exact request occurrences,
 * with other requests as ordered barriers; public window rows remain ordered.
 */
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
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { supabaseQueryFn } from '../src/functions'
import { conversions, makeRowsCollection } from './query-once-aggregate-oracle'
import { recordCursorRequests } from './ordered-window-request-recording'
import type { CursorRequestPhase } from './ordered-window-request-recording'
import type { Observation } from '../../db/tests/oracle-property'
import type {
  QueryOnceReceiver,
  RowsCollection,
  SeedRow,
} from './query-once-aggregate-oracle'

const convertedCursorStates = [
  `converted cursor`,
  `descending converted cursor`,
  `zero-limit converted cursor`,
] as const
const windowStates = [
  `converted`,
  // A parsed predicate with an offset: the server cannot apply either, so
  // the whole match loads and the offset skips rows locally.
  `converted offset`,
  // A direct adapter load with an offset and no cursor: a native predicate
  // applies it on the server; a parsed predicate loads the whole table and
  // leaves the offset, like the predicate, to the caller.
  `direct offset`,
  `direct local offset`,
  // A direct adapter load whose signal is already aborted rejects without
  // loading: the caller's cancellation precedes the first request.
  `direct aborted load`,
  // Every row ties on the order column and the window spans several
  // provider pages: the pages must agree, so the window holds `limit`
  // distinct tied rows, whichever the provider ranks first.
  `tied page window`,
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
// Cleanup of the Collection aborts the sync run's in-flight loads: the
// request signals abort, and a response that arrives afterwards publishes
// nothing and issues no further request. Only a receiver that can hold its
// responses reaches this state (`QueryOnceReceiver.hold`).
// A chunk whose request fails aborts its sibling requests, and the load
// rejects with no partial rows.
const CANCELLED = `cancelled oversized load`
const FAILED_CHUNK = `failed oversized chunk`
// A keyset continuation reads the boundary ties and the rows past them; a
// cleanup while those reads are held aborts both.
const CANCELLED_CONTINUATION = `cancelled keyset continuation`
const heldStates = [CANCELLED, FAILED_CHUNK, CANCELLED_CONTINUATION] as const
const isHeld = (predicate: Predicate): boolean =>
  heldStates.some((state) => state === predicate)
type Predicate = (typeof windowStates)[number] | (typeof heldStates)[number]
interface WindowHistory {
  beforeMatch: number
  hits: number
  limit: number
  extraMembers: number
  predicate: Predicate
  /** Reads the receiver answers before it starts holding (held states). */
  holdAfter: number
}
const windowHistoryOver = (predicates: ReadonlyArray<Predicate>) =>
  fc.record({
    beforeMatch: fc.integer({ min: 2, max: 7 }),
    hits: fc.integer({ min: 1, max: 4 }),
    limit: fc.integer({ min: 1, max: 4 }),
    extraMembers: fc.integer({ min: 720, max: 770 }),
    predicate: fc.constantFrom(...predicates),
    holdAfter: fc.integer({ min: 0, max: 2 }),
  }) as fc.Arbitrary<WindowHistory>
type TiedWindow = { size: number; from: Array<number> }
type Cancellation = {
  held: boolean
  allAborted: boolean
  status: string | null
  loadSettled: `fulfilled` | `rejected` | null
  /** Requests after the release; `null` where requests may still be made. */
  requestsAfterRelease: number | null
  /**
   * Rows the Collection holds after the release: none after cleanup, and the
   * rows it held before a chunk failed; `null` for a direct call.
   */
  rows: number | null
  detached: Array<string>
}

function usesConvertedCursor(
  predicate: Predicate,
): predicate is (typeof convertedCursorStates)[number] {
  return convertedCursorStates.some((state) => state === predicate)
}

/**
 * Starts an oversized membership load, which the adapter splits into several
 * chunk requests, with the receiver holding every response. Once a request is
 * held, the Collection is cleaned up. Every held request's signal must be
 * aborted by then; releasing the responses afterwards must publish nothing,
 * issue no further request, and leave no detached rejection.
 */
async function cancelHeldLoad(
  receiver: QueryOnceReceiver,
  collection: RowsCollection,
  requests: Array<URL>,
  matchingIds: Array<number>,
  extraMembers: number,
  limit: number,
  holdAfter: number,
  failChunk: boolean,
): Promise<Cancellation> {
  const hold = receiver.hold!
  const detached: Array<string> = []
  const record = (error: unknown) => detached.push(String(error))
  process.on(`unhandledRejection`, record)
  // A failing chunk needs a sibling in flight: hold from the first read, so
  // every chunk's first request is held at once. Fillers match no row, so a
  // chunk rarely needs a second page.
  hold.arm(failChunk ? 0 : holdAfter)
  const fillers = Array.from(
    { length: extraMembers },
    (_, index) => 100_000_000 + index,
  )
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: collection })
      .where(({ row }) => inArray(row.id, [...matchingIds, ...fillers]))
      .orderBy(({ row }) => row.id)
      .limit(limit),
  )
  let loadSettled: Cancellation[`loadSettled`] = null
  const load = live.preload().then(
    () => {
      loadSettled = `fulfilled`
    },
    () => {
      loadSettled = `rejected`
    },
  )
  try {
    // The chunks load concurrently; wait for more than one request to be held
    // when one of them is to fail, so a sibling is in flight to abort.
    const needed = failChunk ? 2 : 1
    for (let turn = 0; hold.pending() < needed && turn < 50; turn++)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const held = hold.pending() >= needed
    if (failChunk) {
      hold.fail()
      await load
    } else {
      await live.cleanup()
      await collection.cleanup()
    }
    const signals = hold.signals()
    const allAborted =
      signals.length > 0 && signals.every((signal) => signal?.aborted === true)
    const before = requests.length
    hold.release()
    await load
    for (let turn = 0; turn < 5; turn++)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    return {
      held,
      allAborted,
      status: failChunk ? null : collection.status,
      loadSettled: failChunk ? loadSettled : null,
      requestsAfterRelease: requests.length - before,
      rows: collection.size,
      detached,
    }
  } finally {
    if (failChunk) await live.cleanup()
    process.off(`unhandledRejection`, record)
  }
}

/**
 * Loads the first page of a window ordered by a tied score, then holds the
 * continuation's reads (the boundary ties and the rows past them) and cleans
 * the Collection up while they are held. Every held request's signal must be
 * aborted; the release must publish nothing and issue no further request.
 */
async function cancelHeldContinuation(
  receiver: QueryOnceReceiver,
  collection: RowsCollection,
  requests: Array<URL>,
  limit: number,
  holdAfter: number,
): Promise<Cancellation> {
  const hold = receiver.hold!
  const detached: Array<string> = []
  const record = (error: unknown) => detached.push(String(error))
  process.on(`unhandledRejection`, record)
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: collection })
      .orderBy(({ row }) => row.score)
      .limit(limit),
  )
  const window = createLiveQueryWindowController(live, { pageSize: limit })
  const unsubscribe = window.subscribe(() => {})
  try {
    await window.preload()
    // The continuation issues the tie read and the keyset read together, so
    // at most one of them can be answered before the hold starts.
    hold.arm(Math.min(holdAfter, 1))
    const next = window.fetchNextPage().then(
      () => undefined,
      () => undefined,
    )
    for (let turn = 0; hold.pending() === 0 && turn < 50; turn++)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    const held = hold.pending() > 0
    unsubscribe()
    window.dispose()
    await live.cleanup()
    await collection.cleanup()
    const signals = hold.signals()
    const allAborted =
      signals.length > 0 && signals.every((signal) => signal?.aborted === true)
    const before = requests.length
    hold.release()
    await next
    for (let turn = 0; turn < 5; turn++)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    return {
      held,
      allAborted,
      status: collection.status,
      loadSettled: null,
      requestsAfterRelease: requests.length - before,
      rows: collection.size,
      detached,
    }
  } finally {
    process.off(`unhandledRejection`, record)
  }
}

/**
 * Registers the oracle for one receiver. The caller names the owned code in
 * `owns` as an inline literal, which is forwarded to `oracleProperty`.
 */
export function registerOrderedWindowOracle({
  id: propertyId,
  owns,
  limits,
  receiver,
}: {
  id: string
  owns: ReadonlyArray<string>
  limits: string
  receiver: QueryOnceReceiver
}): void {
  const predicates: ReadonlyArray<Predicate> = receiver.hold
    ? [...windowStates, ...heldStates]
    : windowStates
  const windowHistory = windowHistoryOver(predicates)
  oracleProperty({
    id: propertyId,
    owns,
    law: {
      statement: `A settled on-demand ordered window contains the first matching parsed rows up to the requested limit. A cursor acquisition supplies the boundary ties and enough rows to continue the ordered window. A zero-limit request for local ordering yields no rows.`,
      authority: `Supabase Collection Supported Query Operations and TanStack DB where/orderBy/limit semantics and LoadSubsetOptions cursor coverage.`,
      limits,
    },
    histories: {
      arbitrary: windowHistory,
      runs: 16,
      fixedSeeds: [2413],
      states: [
        ...predicates,
        `page past provider cap`,
        `expanded converted window`,
        `native cursor past a tie group`,
      ],
      constructed: [
        ...predicates.map((predicate) => ({
          name: predicate,
          enters: [predicate],
          build: (input: WindowHistory) => ({ ...input, predicate }),
        })),
        {
          name: `native cursor past a tie group`,
          enters: [
            `tied native continuation`,
            `native cursor past a tie group`,
          ],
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
          name: `tied pages`,
          enters: [`tied page window`, `page past provider cap`],
          build: (input: WindowHistory): WindowHistory => ({
            ...input,
            limit: Math.max(3, input.limit),
            predicate: `tied page window`,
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
      if (predicate === `tied page window`) {
        const tiedWindow: TiedWindow = {
          size: limit,
          from: Array.from({ length: limit + 2 }, (_, i) => i + 1),
        }
        return {
          initial: null,
          settled: null,
          isolatedCursor: null,
          convertedCursorRows: null,
          cancellation: null,
          tiedWindow,
        }
      }
      if (isHeld(predicate)) {
        const failed = predicate === FAILED_CHUNK
        const cancellation: Cancellation = {
          held: true,
          allAborted: true,
          status: failed ? null : `cleaned-up`,
          loadSettled: failed ? `rejected` : null,
          requestsAfterRelease: 0,
          // A failed load publishes nothing, and the Collection held nothing
          // before its first load; cleanup leaves nothing.
          rows: 0,
          detached: [],
        }
        return {
          initial: null,
          settled: null,
          isolatedCursor: null,
          convertedCursorRows: null,
          cancellation,
          tiedWindow: null,
        }
      }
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
          cancellation: null,
          tiedWindow: null,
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
          cancellation: null,
          tiedWindow: null,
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
            predicate === `tied native continuation`
              ? ids.slice(0, limit)
              : null,
          settled:
            predicate === `tied native continuation`
              ? ids.slice(0, 2 * limit)
              : null,
          isolatedCursor: ids,
          convertedCursorRows: null,
          cancellation: null,
          tiedWindow: null,
        }
      }
      // In the lexical text range, uppercase Z precedes lowercase a under
      // TanStack DB's string predicate semantics. Lowercase b follows a.
      const matchingIds = Array.from(
        { length: hits },
        (_, i) => beforeMatch + i + 1,
      )
      const ids =
        predicate === `converted order` ||
        predicate === `converted continuation`
          ? [
              ...matchingIds,
              ...Array.from({ length: beforeMatch }, (_, i) => i + 1),
            ]
          : matchingIds
      const offset = predicate === `converted offset` ? 1 : 0
      if (predicate === `direct aborted load`)
        return {
          initial: null,
          settled: null,
          isolatedCursor: null,
          convertedCursorRows: null,
          // Requests made with an aborted signal are allowed: fetch rejects
          // them at once. What the law owes is a load that rejects.
          cancellation: {
            held: false,
            allAborted: true,
            status: null,
            loadSettled: `rejected`,
            requestsAfterRelease: null,
            rows: null,
            detached: [],
          },
          tiedWindow: null,
        }
      if (predicate === `direct offset` || predicate === `direct local offset`)
        return {
          initial: null,
          settled: null,
          isolatedCursor:
            predicate === `direct offset`
              ? matchingIds.slice(1, 1 + limit)
              : Array.from({ length: beforeMatch + hits }, (_, i) => i + 1),
          convertedCursorRows: null,
          cancellation: null,
          tiedWindow: null,
        }
      return {
        initial:
          predicate === `converted continuation` ? ids.slice(0, limit) : null,
        settled: ids.slice(
          offset,
          offset + (predicate === `converted continuation` ? 2 * limit : limit),
        ),
        isolatedCursor: null,
        convertedCursorRows: null,
        cancellation: null,
        tiedWindow: null,
      }
    },
    driver: async (
      { beforeMatch, hits, limit, predicate, extraMembers, holdAfter },
      observe,
    ) => {
      const tied = predicate === `tied native continuation`
      const direct =
        predicate === `direct offset` || predicate === `direct local offset`
      const directAborted = predicate === `direct aborted load`
      // The held continuation reads the same tied rows.
      const tiedRows = tied || predicate === CANCELLED_CONTINUATION
      const allTied = predicate === `tied page window`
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
              : allTied
                ? limit + 2
                : tiedRows || nativeDescending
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
            : allTied
              ? 20
              : tiedRows || nativeDescending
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
      await receiver.seed(rows)
      const { collection, requests, supabase } = makeRowsCollection(
        receiver,
        `on-demand`,
      )
      try {
        const matchingIds = rows.slice(beforeMatch).map(({ id }) => id)
        if (isHeld(predicate)) {
          observe(
            `cancelled load`,
            predicate === CANCELLED_CONTINUATION
              ? await cancelHeldContinuation(
                  receiver,
                  collection,
                  requests,
                  limit,
                  holdAfter,
                )
              : await cancelHeldLoad(
                  receiver,
                  collection,
                  requests,
                  matchingIds,
                  extraMembers,
                  limit,
                  holdAfter,
                  predicate === FAILED_CHUNK,
                ),
          )
          observe(`reach`, predicate)
          return
        }
        const orderColumn = new IR.PropRef<number>([
          convertedCursor ? `amount` : `score`,
        ])
        const boundary = new IR.Value(
          convertedCursor ? (convertedDescending ? 10 : 9) : 20,
        )
        const cursor = {
          whereFrom: new IR.Func<boolean>(descending ? `lt` : `gt`, [
            orderColumn,
            boundary,
          ]),
          whereCurrent: new IR.Func<boolean>(`eq`, [orderColumn, boundary]),
        }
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
          // The fixture is disposed in `finally`, also when preload rejects.
          try {
            await window.preload()
            const initial = window.getSnapshot().data.map(({ id }) => id)
            observe(`first ordered window`, initial)
            const continuationStart = requests.length
            await window.fetchNextPage()
            const expanded = window.getSnapshot().data
            if (tied)
              // The sibling tie and following-row reads may interleave.
              // Keep each page chain and every later probe barrier ordered.
              observe(
                `live keyset continuation`,
                recordCursorRequests(requests.slice(continuationStart), cursor),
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
          convertedCursor || nativeDescending || direct || directAborted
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
                    case `converted offset`:
                      return source
                        .where(({ row }) => eq(row.amount, 1.5))
                        .orderBy(({ row }) => row.id)
                        .offset(1)
                        .limit(limit)
                    case `tied page window`:
                      return source.orderBy(({ row }) => row.score).limit(limit)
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
                    default:
                      // The held and cursor predicates returned above.
                      throw new Error(`no window query for ${predicate}`)
                  }
                })
        if (directAborted) {
          const controller = new AbortController()
          controller.abort(new Error(`caller aborted before the load`))
          const loadSettled = await supabaseQueryFn(
            supabase,
            `query_once_rows`,
            {
              client: new QueryClient(),
              queryKey: [`query_once_rows`],
              signal: controller.signal,
              meta: {
                loadSubsetOptions: {
                  where: new IR.Func(`gt`, [
                    new IR.PropRef<number>([`id`]),
                    new IR.Value(beforeMatch),
                  ]),
                  limit,
                },
              },
            },
            { keys: [`id`] },
          ).then(
            () => `fulfilled` as const,
            () => `rejected` as const,
          )
          observe(`cancelled load`, {
            held: false,
            // Every request the load made, if any, carried an aborted signal.
            allAborted: true,
            status: null,
            loadSettled,
            requestsAfterRelease: null,
            rows: null,
            detached: [],
          } satisfies Cancellation)
          observe(`reach`, predicate)
          return
        }
        if (direct) {
          const local = predicate === `direct local offset`
          const directRows = await supabaseQueryFn<{ id: number }>(
            supabase,
            `query_once_rows`,
            {
              client: new QueryClient(),
              queryKey: [`query_once_rows`],
              signal: new AbortController().signal,
              meta: {
                loadSubsetOptions: {
                  where: local
                    ? new IR.Func(`eq`, [
                        new IR.PropRef<number>([`amount`]),
                        new IR.Value(1.5),
                      ])
                    : new IR.Func(`gt`, [
                        new IR.PropRef<number>([`id`]),
                        new IR.Value(beforeMatch),
                      ]),
                  orderBy: [
                    {
                      expression: new IR.PropRef<number>([`id`]),
                      compareOptions: { direction: `asc`, nulls: `first` },
                    },
                  ],
                  limit,
                  offset: 1,
                },
              },
            },
            { keys: [`id`], conversions: local ? conversions : undefined },
          )
          if (
            requests.some(
              (request) =>
                request.pathname.endsWith(`/query_once_rows`) &&
                (local || request.searchParams.get(`offset`) === `1`),
            )
          )
            observe(`reach`, predicate)
          observe(
            `isolated cursor rows`,
            directRows.map(({ id }) => id).sort((a, b) => a - b),
          )
          return
        }
        if (tied || nativeDescending || convertedCursor || mixed) {
          // An adapter cursor can be acquired without core's earlier boundary
          // probe. This call uses the real provider with a fresh request trace.
          const firstCursorRequest = requests.length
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
                  cursor,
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
      } catch (error) {
        // A load that throws is a violation to judge, not a crash to discard.
        observe(`load failure`, String(error))
      } finally {
        await collection.cleanup()
      }
    },
    check: ({ predicate, limit }, trace, expected) => {
      if (expected.tiedWindow) {
        const actual = trace.find(
          ({ checkpoint }) => checkpoint === `settled ordered window`,
        )?.value as Array<number> | undefined
        const { size, from } = expected.tiedWindow
        const distinct = new Set(actual ?? [])
        return actual !== undefined &&
          actual.length === size &&
          distinct.size === size &&
          actual.every((id) => from.includes(id))
          ? pass
          : violation(
              `settled ordered window`,
              `the pages of a tied order disagree`,
              `filtered window: ${predicate}`,
              {
                actual,
                expected: `${size} distinct rows of ${from.join(`,`)}`,
              },
            )
      }
      if (expected.cancellation) {
        const actual = trace.find(
          ({ checkpoint }) => checkpoint === `cancelled load`,
        )?.value
        return JSON.stringify(actual) === JSON.stringify(expected.cancellation)
          ? pass
          : violation(
              `cancelled load`,
              `cleanup did not cancel the in-flight load`,
              `cleanup cancels in-flight loads`,
              { actual, expected: expected.cancellation },
            )
      }
      const loadFailure = trace.find(
        ({ checkpoint }) => checkpoint === `load failure`,
      )
      if (loadFailure)
        return violation(
          `load failure`,
          String(loadFailure.value),
          `filtered window: ${predicate}`,
        )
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
          (continuation as Array<CursorRequestPhase>)
            .flatMap((phase) =>
              typeof phase === `string`
                ? [phase]
                : [...phase.current, ...phase.from],
            )
            .some((search: unknown) => {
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
    calibrations: [
      {
        name: `the live cursor must request rows beyond its tie group`,
        history: { constructed: `native cursor past a tie group` },
        law: `ordered window advances beyond the boundary tie group`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `live keyset continuation`
              ? {
                  ...entry,
                  value: (entry.value as Array<CursorRequestPhase>).map(
                    (phase) =>
                      typeof phase === `string`
                        ? phase
                        : {
                            ...phase,
                            from: phase.from.filter((search) =>
                              new URLSearchParams(search).has(`offset`),
                            ),
                          },
                  ),
                }
              : entry,
          ),
      },
      {
        name: `the first window must retain every promised row`,
        history: { constructed: `native cursor past a tie group` },
        law: `first page of the ordered window`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `first ordered window`
              ? { ...entry, value: (entry.value as Array<number>).slice(1) }
              : entry,
          ),
      },
      ...[
        {
          name: `a settled window cannot omit a row`,
          rows: (ids: Array<number>) => ids.slice(1),
        },
        {
          name: `a settled window cannot duplicate a row`,
          rows: (ids: Array<number>) => [...ids, ids[0]!],
        },
        {
          name: `a settled window must preserve its public order`,
          rows: (ids: Array<number>) => [...ids].reverse(),
        },
      ].map(({ name, rows }) => ({
        name,
        history: { constructed: `native cursor past a tie group` },
        law: `filtered window: tied native continuation`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `settled ordered window`
              ? { ...entry, value: rows(entry.value as Array<number>) }
              : entry,
          ),
      })),
      {
        name: `an isolated cursor must retain its boundary ties and continuation`,
        history: { constructed: `native cursor past a tie group` },
        law: `cursor includes boundary ties and the requested continuation`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `isolated cursor rows`
              ? { ...entry, value: (entry.value as Array<number>).slice(1) }
              : entry,
          ),
      },
    ],
  })
}
