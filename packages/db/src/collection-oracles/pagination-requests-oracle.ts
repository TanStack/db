/**
 * This oracle owns a collection adapter's promise that the subset requests
 * its backend receives for a window query keep the query's whole order and
 * its filters, checked on the requests the backend recorded by `preload()`
 * and by each `setWindow` receipt. It owns the adapter entries that its
 * caller names in `owns`.
 *
 * ```ts
 * q.from({ user: onDemandUsers })
 *   .where(({ user }) => eq(user.isActive, true))
 *   .orderBy(({ user }) => user.age, { direction: 'desc', nulls: 'last', stringSort: 'lexical' })
 *   .orderBy(({ user }) => user.name, { direction: 'asc', nulls: 'first', stringSort: 'locale', locale: 'en-US' })
 *   .limit(10)
 * // → each request with a limit orders by age desc nulls last, then name asc nulls first en-US
 * // → no request selects an inactive User
 * ```
 *
 * Why can the public rows be right while a request is wrong? The live query
 * loads ranks 0 to `offset + limit`, and then the whole group of rows tied
 * with the last one, and it sorts and filters again what arrives. A backend
 * asked for the first sort term only returns the right rows of that term's
 * groups; the tie load fills in the rest, so the window still comes out
 * right, after more rows and requests than it needs. A backend that drops
 * the filter returns rows that the live query throws away. The pagination
 * oracle sees neither, because it judges only the public rows.
 *
 * The parts: the request, a `LoadSubsetOptions` after the adapter's
 * translation, as the backend's own log records it; the owed order, the
 * history's sort terms with a tuple term spread into one term per field
 * (a tuple compares element by element); and the filters, the history's
 * `where` calls.
 *
 * The law: for every generated window history, each request that the
 * backend receives with a limit orders first by the owed order: every sort
 * term in call order, with its direction, null placement (for a field that
 * holds null) and collation, and a later term only breaks the ties that
 * remain, as a key column appended for stable paging does; and no
 * request selects a fixture row that the history's filters reject under
 * SQL's three-valued logic. A request without a limit, such as the load of a
 * tie group, may carry no order. Authority: the live-query guide, "Order By,
 * Limit, and Offset", and the `LoadSubsetOptions` contract (`where`,
 * `orderBy`, `limit`); Decision by Kyle Mathews (GitHub KyleAMathews),
 * 2026-12-16: the backend receives the query's whole order and its filters.
 *
 * The histories are the pagination oracle's grammar. Constructed histories
 * reach a limited request with several sort terms and a filtered window.
 * The consumer's `backendRequests` returns the requests its backend
 * received; the driver (pagination-driver.ts) takes them at each checkpoint;
 * the model (pagination-model-oracle.ts, `judgeRequests`) evaluates each
 * request's `where` over the recorded fixture rows and compares its order.
 *
 * Limits: the cursor and the offset of a request are not judged, and a
 * request may select fewer rows than the filters; a request that the
 * adapter answers from a cache never reaches the backend and is not judged;
 * the requests are as the consumer translates them back, so a translation
 * that hides a mistake hides it here too. The filter clause assumes exact
 * pushdown: an adapter that sends a wider filter, and filters the rows it
 * gets back, fails it, though its rows are right. A request that names no collation,
 * as PostgREST's cannot, is read as the backend's: an adapter assumes the
 * backend collates as the query asks, so the e2e backends use the collation
 * of the queries they serve.
 */
import { oracleProperty, pass, violation } from '@tanstack/oracles'
import { observePaginationQueries } from './pagination-driver.js'
import {
  judgeRequests,
  moveTarget,
  requestsCheckpoint,
} from './pagination-model-oracle.js'
import { paginationHistories } from './pagination-oracle.js'
import type { Observation } from '@tanstack/oracles'
import type { CollectionOracleOptions } from './options.js'
import type {
  EncodedRequest,
  PaginationHistory,
  SortTerm,
} from './pagination-model-oracle.js'
import type { EncodedRow } from './predicates-model-oracle.js'
import type {
  CollectionOracleRequestsConfig,
  GetCollectionOracleRequestsConfig,
} from './types.js'

const requestsLaw = {
  statement: `For every generated window history, each request that the backend receives with a limit orders first by every sort term of the history, in call order, with its direction, null placement (for a field that holds null) and collation (a tuple term as one term per field), and any later term only breaks the remaining ties; and no request selects a fixture row that the history's filters reject under SQL three-valued logic.`,
  authority: `TanStack DB live-query guide, "Order By, Limit, and Offset"; the LoadSubsetOptions contract (where, orderBy, limit); Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: the backend receives the query's whole order and its filters.`,
  limits: `A request's cursor and offset are not judged, and it may select fewer rows than the filters; a request answered from the adapter's cache never reaches the backend; requests are judged as the consumer translates them back. The filter clause assumes exact pushdown: an adapter that sends a wider filter and filters the rows itself fails it, and the bounded-reads law will judge that case. A request that names no collation, as PostgREST's cannot, is read as the backend's, which the adapter assumes collates as the query asks (Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17).`,
}

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value
const fixtureOf = (trace: ReadonlyArray<Observation>) =>
  valueAt(trace, `fixture`) as ReadonlyArray<EncodedRow> | undefined
const requestsAt = (trace: ReadonlyArray<Observation>, step: number) =>
  valueAt(trace, requestsCheckpoint(step)) as Array<EncodedRequest> | undefined
const allRequests = (
  history: PaginationHistory,
  trace: ReadonlyArray<Observation>,
) =>
  Array.from(
    { length: history.moves.length + 1 },
    (_, step) => requestsAt(trace, step) ?? [],
  ).flat()

// The states the law turns on. Both read the recorded requests, so a
// history whose requests the backend never received does not count.
const severalTerms = `a limited request with several sort terms`
const filtered = `a filtered window`
const nullableOrder = `a limited request on a nullable field`
const flagFiltered = `a window filtered on a flag`
const states = [severalTerms, filtered, nullableOrder]
function reachedStates(
  history: PaginationHistory,
  trace: ReadonlyArray<Observation>,
): Array<string> {
  const requests = allRequests(history, trace)
  const reached: Array<string> = []
  if (
    requests.some(
      (request) => request.limit !== null && (request.orderBy?.length ?? 0) > 1,
    )
  )
    reached.push(severalTerms)
  if (history.wheres.length > 0 && requests.length > 0) reached.push(filtered)
  // A limited request whose first term orders a field that holds null in
  // some fixture row: there the null placement chooses the window's rows.
  const nullable = new Set(
    (fixtureOf(trace) ?? []).flatMap((row) =>
      Object.keys(row).filter((field) => row[field] === null),
    ),
  )
  if (
    requests.some((request) => {
      const first = request.orderBy?.[0]?.expr
      return (
        request.limit !== null &&
        first !== undefined &&
        `ref` in first &&
        nullable.has(first.ref.at(-1)!)
      )
    })
  )
    reached.push(nullableOrder)
  return reached
}

// Constructed histories: one window that owes rows, under a total order.
const optionsOf = (base: PaginationHistory): Omit<SortTerm, `fields`> => {
  const { direction, nulls, stringSort } = base.terms[0]!
  return { direction, nulls, stringSort }
}
const constructed = [
  {
    // A field that holds null, where the null placement selects the rows.
    name: nullableOrder,
    enters: [nullableOrder],
    build: (base: PaginationHistory): PaginationHistory => ({
      table: `users`,
      wheres: [],
      terms: [
        {
          fields: [`email`],
          direction: base.terms[0]!.direction,
          nulls: base.terms[0]!.nulls,
          stringSort: `lexical`,
        },
      ],
      queries: [{ offset: 0, limit: 10 }],
      moves: [],
    }),
  },
  {
    name: severalTerms,
    enters: [severalTerms],
    // A number field the backend stores as is, with lexical strings, so no
    // adapter has to sort it locally, then the key in the other direction.
    build: (base: PaginationHistory): PaginationHistory => ({
      ...base,
      wheres: [],
      terms: [
        {
          ...optionsOf(base),
          fields: [base.table === `users` ? `age` : `viewCount`],
          stringSort: `lexical`,
        },
        {
          ...optionsOf(base),
          fields: [`id`],
          direction: base.terms[0]!.direction === `asc` ? `desc` : `asc`,
          stringSort: `lexical`,
        },
      ],
      queries: [{ offset: base.queries[0]!.offset % 50, limit: 10 }],
      moves: base.moves.filter((move) => moveTarget(base, move) === 0),
    }),
  },
  {
    name: filtered,
    enters: [filtered, severalTerms],
    build: (base: PaginationHistory): PaginationHistory => ({
      table: `users`,
      // Rejects exactly the Users whose email is null.
      wheres: [
        {
          kind: `like`,
          op: `like`,
          field: `email`,
          lower: false,
          pattern: [`%`],
        },
      ],
      terms: [
        { ...optionsOf(base), fields: [`age`] },
        { ...optionsOf(base), fields: [`id`] },
      ],
      queries: [{ offset: 0, limit: 10 }],
      moves: [],
    }),
  },
  {
    // Rejects the inactive Users, some of whom have metadata, so a request
    // that reads a JSON member can select a rejected row.
    name: flagFiltered,
    enters: [filtered],
    build: (base: PaginationHistory): PaginationHistory => ({
      table: `users`,
      wheres: [{ kind: `compare`, op: `eq`, field: `isActive`, value: true }],
      terms: [
        { ...optionsOf(base), fields: [`age`] },
        { ...optionsOf(base), fields: [`id`] },
      ],
      queries: [{ offset: 0, limit: 10 }],
      moves: [],
    }),
  },
]

interface Expected {
  fixture: ReadonlyArray<EncodedRow> | undefined
}
const model = (
  _history: PaginationHistory,
  trace: ReadonlyArray<Observation>,
): Expected => ({ fixture: fixtureOf(trace) })

function check(
  history: PaginationHistory,
  trace: ReadonlyArray<Observation>,
  { fixture }: Expected,
) {
  for (const failure of [`error`, `cleanup error`]) {
    const message = valueAt(trace, failure)
    if (message !== undefined)
      return violation(
        failure,
        `${failure}: ${String(message)}`,
        requestsLaw.statement,
      )
  }
  if (fixture === undefined)
    return violation(
      `fixture`,
      `the driver recorded no fixture`,
      requestsLaw.statement,
    )
  for (let step = 0; step <= history.moves.length; step++) {
    const checkpoint = requestsCheckpoint(step)
    const requests = requestsAt(trace, step)
    if (requests === undefined)
      return violation(
        checkpoint,
        `the driver recorded no requests`,
        requestsLaw.statement,
      )
    const failure = judgeRequests(history, fixture, requests)
    if (failure !== undefined)
      return violation(checkpoint, failure, requestsLaw.statement)
  }
  return pass
}

// Wrong requests that the check must reject, each on a history it fits.
const corruptFirstRequest =
  (
    change: (request: EncodedRequest) => EncodedRequest | undefined,
    limited: boolean,
  ) =>
  (trace: ReadonlyArray<Observation>) => {
    const at = trace.findIndex((o) => o.checkpoint === requestsCheckpoint(0))
    if (at === -1) return undefined
    const requests = structuredClone(trace[at]!.value as Array<EncodedRequest>)
    const index = requests.findIndex(
      (request) => !limited || request.limit !== null,
    )
    if (index === -1) return undefined
    const changed = change(requests[index]!)
    if (changed === undefined) return undefined
    requests[index] = changed
    return trace.map((o, i) => (i === at ? { ...o, value: requests } : o))
  }
const calibrations = [
  {
    // The surviving mutant of the public-row oracle: the first term only.
    name: `a request with the first sort term only`,
    law: requestsLaw.statement,
    history: { constructed: severalTerms },
    corrupt: corruptFirstRequest(
      (request) =>
        request.orderBy && request.orderBy.length > 1
          ? { ...request, orderBy: request.orderBy.slice(0, 1) }
          : undefined,
      true,
    ),
  },
  {
    name: `a request with nulls at the other end`,
    law: requestsLaw.statement,
    history: { constructed: nullableOrder },
    corrupt: corruptFirstRequest(
      (request) =>
        request.orderBy
          ? {
              ...request,
              orderBy: request.orderBy.map((term, i) =>
                i === 0
                  ? {
                      ...term,
                      nulls: term.nulls === `first` ? `last` : `first`,
                    }
                  : term,
              ),
            }
          : undefined,
      true,
    ),
  },
  {
    // NOT of an empty membership selects every row, null emails included,
    // which the history's filter rejects.
    name: `a request whose empty inArray selects the null rows`,
    law: requestsLaw.statement,
    history: { constructed: filtered },
    corrupt: corruptFirstRequest(
      (request) => ({
        ...request,
        where: {
          fn: `not`,
          args: [{ fn: `in`, args: [{ ref: [`email`] }, { val: [] }] }],
        },
      }),
      false,
    ),
  },
  {
    // Locale options the history never asked for change the collation:
    // `{ numeric: true }` puts 'Alice 2' before 'Alice 10'.
    name: `a request that adds locale options`,
    law: requestsLaw.statement,
    history: { constructed: severalTerms },
    corrupt: corruptFirstRequest(
      (request) =>
        request.orderBy
          ? {
              ...request,
              orderBy: request.orderBy.map((term, i) =>
                i === 0 ? { ...term, localeOptions: { numeric: true } } : term,
              ),
            }
          : undefined,
      true,
    ),
  },
  {
    // A filter on a JSON member, read at its full path: it selects every
    // User with a score, inactive ones among them, which the history rejects.
    name: `a request with a wider filter on a JSON member`,
    law: requestsLaw.statement,
    history: { constructed: flagFiltered },
    corrupt: corruptFirstRequest(
      (request) => ({
        ...request,
        where: {
          fn: `gte`,
          args: [{ ref: [`metadata`, `score`] }, { val: 0 }],
        },
      }),
      false,
    ),
  },
  {
    name: `a request without the filters`,
    law: requestsLaw.statement,
    history: { constructed: filtered },
    corrupt: corruptFirstRequest(
      (request) => ({ ...request, where: null }),
      false,
    ),
  },
]

/**
 * Register the request oracle against the collections that `getConfig`
 * returns; its `backendRequests` reports what the backend received. `owns`
 * names the adapter code that the oracle judges, as the gap report reads
 * it: write it inline as a literal list.
 */
export function paginationRequestsOracle(
  getConfig: GetCollectionOracleRequestsConfig,
  { owns }: CollectionOracleOptions,
): void {
  oracleProperty({
    id: `collection-oracles.pagination-requests`,
    owns,
    law: requestsLaw,
    histories: {
      arbitrary: paginationHistories,
      states,
      runs: 25,
      fixedSeeds: [20261214],
      bases: 2,
      constructed,
    },
    model,
    reached: reachedStates,
    driver: (history, observe) =>
      observePaginationQueries(getConfig, history, observe, (config) =>
        (config as CollectionOracleRequestsConfig).backendRequests(),
      ),
    check,
    calibrations,
  })
}
