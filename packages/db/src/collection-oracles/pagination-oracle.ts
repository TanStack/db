/**
 * This oracle owns a collection adapter's promise that an ordered, windowed
 * live query over its on-demand collection shows the rows of exactly the
 * requested window, checked when `preload()` resolves and after each
 * `setWindow` move. It owns the adapter entries that its caller names in
 * `owns`.
 *
 * ```ts
 * const page = createLiveQueryCollection((q) =>
 *   q.from({ user: onDemandUsers })
 *     .orderBy(({ user }) => user.age, { direction: 'asc', nulls: 'first', stringSort: 'lexical' })
 *     .orderBy(({ user }) => user.name, { direction: 'asc', nulls: 'first', stringSort: 'locale', locale: 'en-US' })
 *     .offset(20).limit(10))
 * await page.preload()            // → fixture ranks 20..29 under (age, name)
 * await page.utils.setWindow({ offset: 30, limit: 10 })
 *                                 // → ranks 30..39, and another query's window is unchanged
 * ```
 *
 * Why can an adapter get this wrong? An on-demand adapter loads the subset
 * that a window needs: it translates the sort terms, the window and often a
 * cursor at the window's edge into a backend request. A request that drops a
 * later sort term, flips a direction, places nulls at the other end, sorts
 * strings by another collation, or cuts the subset at a tie returns a
 * different set of rows. The live query sorts what arrives, but it cannot
 * add the rows that never arrived. So the failures this oracle sees are a
 * window short of rows, a row from another rank, a repeated row, and a row
 * whose key or value changed on the way.
 *
 * The law: for every generated window history, at each checkpoint, the
 * query's public rows are distinct captured fixture rows, unchanged, under
 * their own keys, and with no field outside the schema but the live-query
 * virtual properties; position i holds a row that ranks equal, under the
 * history's sort terms, to the model's row at `offset + i`; and the count is
 * `min(limit, rows selected - offset)`. A second live query on the same
 * collection keeps its own window while the first one moves. The live-query
 * guide's "Order By, Limit, and Offset" section states the ranking, and the
 * `setWindow` contract states the checkpoint: its promise resolves when the
 * subset has been loaded. An explicit null placement holds whatever the
 * direction, as SQL's `NULLS FIRST` and `NULLS LAST` do, and a `locale`
 * sort orders as JavaScript's `Intl.Collator` does for its locale, so a
 * backend whose collation differs must not receive that sort.
 *
 * The histories are generated: each picks a fixture table, up to two filters
 * of the predicates grammar, one to three sort terms (a field or a tuple of
 * two, a direction, an explicit null placement, and `lexical` or `locale`
 * (`en-US`) strings), one or two queries with their own window, and up to
 * three `setWindow` moves. Constructed histories enter the states the law
 * turns on: a tie across a window edge, a window past the end, an empty
 * window, mixed directions, null sort values in a window (also under a
 * descending order with no tiebreak term), an order by a bigint field, a
 * window whose
 * locale and lexical orders differ, lexical strings that do not rank by
 * length, a tuple sort term, a moved window, and a
 * second query held while the first moves. The 29 persisted-host
 * regressions are fixed histories of the same grammar. The model
 * (pagination-model-oracle.ts) ranks the fixture rows that the driver
 * recorded; the driver (pagination-driver.ts) observes each query's public
 * rows; the shared judgment compares them at every checkpoint.
 *
 * Limits: one fixture's value distribution; the collection's default string
 * collation and default null placement are not exercised (every term states
 * both); a tuple's fields are never null; rows that rank equal may come in
 * any order, and two windows of one query may share a tied row. Windows are
 * judged after their receipts, not while a move is pending. The adapter's
 * requests are the pagination requests oracle's
 * (pagination-requests-oracle.ts). ICU versions differ slightly between
 * runtimes, so a locale order is judged by the runtime that runs the oracle.
 * A cache-backed adapter may resolve `preload()` of a reacquired subset with
 * the rows it cached when the subset was released, until its refetch lands
 * (Query's documented stale-while-revalidate), so the consumer drops
 * released subsets before each history.
 */
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '@tanstack/oracles'
import { observePaginationQueries } from './pagination-driver.js'
import {
  compareRows,
  judgeWindows,
  moveTarget,
  owedRanks,
  paginationRegressions,
  rankedRows,
  sortFields,
  windowCheckpoint,
  windowsAt,
} from './pagination-model-oracle.js'
import { predicateArbitrary } from './predicates-oracle.js'
import { fieldOf } from './predicates-model-oracle.js'
import type { Observation } from '@tanstack/oracles'
import type { CollectionOracleOptions } from './options.js'
import type {
  PaginationHistory,
  QueryWindow,
  SortTerm,
  WindowMove,
} from './pagination-model-oracle.js'
import type { EncodedRow, FixtureTable } from './predicates-model-oracle.js'
import type { GetCollectionOracleConfig } from './types.js'

const paginationLaw = {
  statement: `For every generated window history, at each checkpoint (preload() resolving, and each setWindow receipt), each query's public rows are distinct captured fixture rows that its filters select, unchanged, under their own keys, and with no field outside the schema but the live-query virtual properties; position i holds a row that ranks equal, under the history's sort terms, to the model's row at offset + i; and the count is min(limit, rows selected - offset). A second live query on the same collection keeps its own window while the first one moves.`,
  authority: `TanStack DB live-query guide, "Order By, Limit, and Offset" (call order sets precedence; later terms only break ties; strings use the configured collation, including its ties); Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: an explicit null placement holds whatever the direction, as SQL's ORDER BY ... NULLS FIRST | NULLS LAST does (ISO/IEC 9075-2, <sort specification>); Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: stringSort 'locale' orders as JavaScript's Intl.Collator for the given locale (Unicode collation as ICU implements it), so a backend that cannot match it must not receive that sort; live-query guide, "Virtual properties"; Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: a public row carries no field outside its schema but the live-query virtual properties; LiveQueryCollectionUtils.setWindow: its promise resolves when the subset has been loaded.`,
  limits: `One fixture's value distribution; the default string collation and default null placement are not exercised; tuple fields are never null; rows that rank equal may come in any order, and two windows of one query may share a tied row; windows are judged after their receipts; the adapter's requests are judged by paginationRequestsOracle, not here. ICU versions differ slightly between runtimes, so a locale order is judged by the runtime that runs the oracle. Lexical strings are ASCII: stringSort 'lexical' compares UTF-16 code units and a SQL backend's binary collation compares code points, which differ only between a character above U+FFFF and one from U+E000 to U+FFFF; an adapter assumes its backend collates as the query asks (Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17). A cache-backed adapter may resolve preload() of a reacquired subset with the rows it cached when the subset was released, until its refetch lands, so the consumer drops released subsets before each history.`,
}

// The history grammar. Offsets and limits span the fixture's 100 rows and
// beyond, so a window can be full, partial, past the end, or empty.
const directions = fc.constantFrom<SortTerm[`direction`]>(`asc`, `desc`)
const termArbitrary = (table: FixtureTable): fc.Arbitrary<SortTerm> =>
  fc.record({
    fields: fc.oneof(
      {
        arbitrary: fc.tuple(fc.constantFrom(...sortFields[table].single)),
        weight: 5,
      },
      {
        arbitrary: fc.uniqueArray(fc.constantFrom(...sortFields[table].tuple), {
          minLength: 2,
          maxLength: 2,
        }),
        weight: 1,
      },
    ),
    direction: directions,
    nulls: fc.constantFrom(`first` as const, `last` as const),
    stringSort: fc.constantFrom(`lexical` as const, `locale` as const),
  })
const offsets = fc.oneof(
  { arbitrary: fc.constant(0), weight: 3 },
  { arbitrary: fc.integer({ min: 0, max: 110 }), weight: 3 },
  { arbitrary: fc.integer({ min: 0, max: 250 }), weight: 1 },
)
const limits = fc.oneof(
  { arbitrary: fc.integer({ min: 0, max: 40 }), weight: 6 },
  { arbitrary: fc.integer({ min: 0, max: 120 }), weight: 1 },
  { arbitrary: fc.constant(null), weight: 1 },
  { arbitrary: fc.constant(1000), weight: 1 },
)
const windowArbitrary: fc.Arbitrary<QueryWindow> = fc.record({
  offset: offsets,
  limit: limits,
})
const moveArbitrary: fc.Arbitrary<WindowMove> = fc.record({
  query: fc.integer({ min: 0, max: 1 }),
  offset: fc.integer({ min: 0, max: 110 }),
  limit: fc.integer({ min: 0, max: 30 }),
})

// A move names its query by index modulo the number of queries, so every
// generated move targets a query (pagination-model-oracle.ts, `windowsAt`).
function historyArbitrary(
  table: FixtureTable,
): fc.Arbitrary<PaginationHistory> {
  return fc.record({
    table: fc.constant(table),
    wheres: fc.oneof(
      {
        arbitrary: fc.array(predicateArbitrary(table), { maxLength: 0 }),
        weight: 2,
      },
      {
        arbitrary: fc.array(predicateArbitrary(table), { maxLength: 2 }),
        weight: 1,
      },
    ),
    terms: fc.array(termArbitrary(table), { minLength: 1, maxLength: 3 }),
    queries: fc.array(windowArbitrary, { minLength: 1, maxLength: 2 }),
    moves: fc.array(moveArbitrary, { maxLength: 3 }),
  })
}

export const paginationHistories = fc.oneof(
  historyArbitrary(`users`),
  historyArbitrary(`posts`),
)

// The states the law turns on, read from the history and the model's ranking.
const states = [
  `tie across a window edge`,
  `window past the end`,
  `empty window`,
  `mixed directions`,
  `null sort values in a window`,
  `locale and lexical orders differ`,
  `tuple sort term`,
  `window moved`,
  `second query held`,
  `order by a bigint field`,
  `lexical order across string lengths`,
] as const

interface Expected {
  ranked: Array<EncodedRow> | undefined
}

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value

const fixtureOf = (trace: ReadonlyArray<Observation>) =>
  valueAt(trace, `fixture`) as ReadonlyArray<EncodedRow> | undefined

function model(
  history: PaginationHistory,
  trace: ReadonlyArray<Observation>,
): Expected {
  const fixture = fixtureOf(trace)
  return { ranked: fixture && rankedRows(history, fixture) }
}

const sameWindow = (a: QueryWindow, b: QueryWindow) =>
  a.offset === b.offset && a.limit === b.limit

function reachedStates(
  history: PaginationHistory,
  trace: ReadonlyArray<Observation>,
  { ranked }: Expected,
): Array<string> {
  if (ranked === undefined) return []
  const total = ranked.length
  const reached = new Set<string>()
  const ties = (a: number, b: number) =>
    a >= 0 &&
    b < total &&
    compareRows(ranked[a]!, ranked[b]!, history.terms) === 0
  for (let step = 0; step <= history.moves.length; step++)
    for (const window of windowsAt(history, step)) {
      const { from, to } = owedRanks(window, total)
      if (from < to && (ties(to - 1, to) || ties(from - 1, from)))
        reached.add(`tie across a window edge`)
      if (window.limit !== null && window.offset + window.limit > total)
        reached.add(`window past the end`)
      if (from === to) reached.add(`empty window`)
      const owed = ranked.slice(from, to)
      if (
        history.terms.some(
          (term) =>
            term.fields.length === 1 &&
            owed.some((row) => fieldOf(row, term.fields[0]!) === null),
        )
      )
        reached.add(`null sort values in a window`)
      if (
        owed.length > 1 &&
        history.terms.some((term) => term.stringSort === `locale`)
      ) {
        const lexical = rankedRows(
          {
            ...history,
            terms: history.terms.map((term) => ({
              ...term,
              stringSort: `lexical`,
            })),
          },
          fixtureOf(trace)!,
        ).slice(from, to)
        if (lexical.some((row, i) => row.id !== owed[i]!.id))
          reached.add(`locale and lexical orders differ`)
      }
      // Lexical strings that do not rank by length (`user6@…` between
      // `user70@…` and `user66@…`): a backend that sorts a stored form, such
      // as text behind its length, ranks them otherwise.
      const [first] = history.terms
      const lengths = owed.map((row) => fieldOf(row, first!.fields[0]!))
      if (
        first?.stringSort === `lexical` &&
        first.fields.length === 1 &&
        lengths.some(
          (value, i) =>
            typeof value === `string` &&
            typeof lengths[i + 1] === `string` &&
            (first.direction === `asc` ? 1 : -1) *
              (value.length - (lengths[i + 1] as string).length) >
              0,
        )
      )
        reached.add(`lexical order across string lengths`)
    }
  if (new Set(history.terms.map((term) => term.direction)).size > 1)
    reached.add(`mixed directions`)
  if (history.terms.some((term) => term.fields.length > 1))
    reached.add(`tuple sort term`)
  if (
    history.terms[0]?.fields[0] === `largeViewCount` &&
    windowsAt(history, 0).some((window) => {
      const { from, to } = owedRanks(window, total)
      return to > from
    })
  )
    reached.add(`order by a bigint field`)
  for (const [index, move] of history.moves.entries()) {
    const target = moveTarget(history, move)
    const before = windowsAt(history, index)
    const after = windowsAt(history, index + 1)
    const moved = after[target]!
    if (
      !sameWindow(before[target]!, moved) &&
      owedRanks(moved, total).to > owedRanks(moved, total).from
    )
      reached.add(`window moved`)
    if (
      after.some(
        (window, query) =>
          query !== target &&
          owedRanks(window, total).to > owedRanks(window, total).from,
      )
    )
      reached.add(`second query held`)
  }
  return [...reached]
}

// Constructed histories: each keeps what the state does not constrain.
const firstWindow = (base: PaginationHistory) => base.queries[0]!
// A final id term makes every rank distinct, so a moved window owes rows
// that no earlier window holds.
const totalOrder = (base: PaginationHistory): Array<SortTerm> => [
  ...base.terms.slice(0, 2),
  { ...base.terms[0]!, fields: [`id`] },
]
const ageTerm = (base: PaginationHistory): SortTerm => ({
  fields: [base.table === `users` ? `age` : `viewCount`],
  direction: base.terms[0]!.direction,
  nulls: base.terms[0]!.nulls,
  stringSort: base.terms[0]!.stringSort,
})

const constructed = [
  {
    // Nulls first under a descending order, with no tiebreak term: a backend
    // whose default puts nulls last descending returns the wrong rows. A
    // Post's content is text that adapters store as is.
    name: `null sort values in a window, no tiebreak`,
    enters: [`null sort values in a window`],
    build: (base: PaginationHistory): PaginationHistory => ({
      table: `posts`,
      wheres: [],
      terms: [
        {
          fields: [`content`],
          direction: `desc`,
          nulls: `first`,
          stringSort: `lexical`,
        },
      ],
      queries: [{ offset: 0, limit: 5 + (firstWindow(base).offset % 10) }],
      moves: [],
    }),
  },
  {
    // Emails highest first: `user6@example.com` ranks after `user70@…` and
    // before `user66@…`, so ranks 18 to 27 mix 17- and 18-character emails.
    name: `lexical order across string lengths`,
    enters: [`lexical order across string lengths`],
    build: (base: PaginationHistory): PaginationHistory => ({
      table: `users`,
      wheres: [],
      terms: [
        {
          fields: [`email`],
          direction: `desc`,
          nulls: `last`,
          stringSort: `lexical`,
        },
      ],
      queries: [{ offset: 16 + (firstWindow(base).offset % 4), limit: 10 }],
      moves: [],
    }),
  },
  {
    // Bigints of 5 and 16 digits, highest first: as text, `99000` sorts
    // above `9007199254740992`, so a backend that stores them as text puts
    // the wrong rows at the top.
    name: `order by a bigint field`,
    enters: [`order by a bigint field`],
    build: (base: PaginationHistory): PaginationHistory => ({
      table: `posts`,
      wheres: [],
      terms: [
        {
          fields: [`largeViewCount`],
          direction: `desc`,
          nulls: `last`,
          stringSort: `lexical`,
        },
      ],
      queries: [{ offset: firstWindow(base).offset % 5, limit: 10 }],
      moves: [],
    }),
  },
  {
    // Fixture ages 21..54 each occur twice: ranks 5 + 2j and 6 + 2j tie.
    name: `tie across a window edge`,
    enters: [`tie across a window edge`],
    build: (base: PaginationHistory): PaginationHistory => {
      const to = 6 + 2 * (firstWindow(base).offset % 30)
      return {
        table: `users`,
        wheres: [],
        terms: [{ ...ageTerm({ ...base, table: `users` }), direction: `asc` }],
        queries: [{ offset: to - 1 - (to % 5), limit: 1 + (to % 5) }],
        moves: [],
      }
    },
  },
  {
    name: `window past the end`,
    enters: [`window past the end`],
    build: (base: PaginationHistory): PaginationHistory => ({
      ...base,
      wheres: [],
      queries: [
        { offset: 95 + (firstWindow(base).offset % 10), limit: 10 },
        ...base.queries.slice(1),
      ],
      moves: base.moves.filter((move) => moveTarget(base, move) !== 0),
    }),
  },
  {
    name: `empty window`,
    enters: [`empty window`],
    build: (base: PaginationHistory): PaginationHistory => ({
      ...base,
      queries: [
        { offset: firstWindow(base).offset, limit: 0 },
        ...base.queries.slice(1),
      ],
      moves: base.moves.filter((move) => moveTarget(base, move) !== 0),
    }),
  },
  {
    name: `mixed directions`,
    enters: [`mixed directions`],
    build: (base: PaginationHistory): PaginationHistory => {
      const first = base.terms[0]!
      return {
        ...base,
        terms: [
          first,
          {
            ...ageTerm(base),
            direction: first.direction === `asc` ? `desc` : `asc`,
          },
        ],
      }
    },
  },
  {
    name: `null sort values in a window`,
    enters: [`null sort values in a window`],
    build: (base: PaginationHistory): PaginationHistory => ({
      ...base,
      wheres: [],
      terms: [
        {
          ...base.terms[0]!,
          fields: [base.table === `users` ? `email` : `content`],
        },
        ...base.terms.slice(1),
      ],
      // A third of each table's rows hold null here: the window takes the
      // end where the term's null placement puts them.
      queries: [
        { offset: base.terms[0]!.nulls === `first` ? 0 : 60, limit: 40 },
        ...base.queries.slice(1),
      ],
      moves: base.moves.filter((move) => moveTarget(base, move) !== 0),
    }),
  },
  {
    name: `locale and lexical orders differ`,
    enters: [`locale and lexical orders differ`],
    build: (base: PaginationHistory): PaginationHistory => ({
      table: `users`,
      wheres: [],
      terms: [
        {
          fields: [`name`],
          direction: base.terms[0]!.direction,
          nulls: base.terms[0]!.nulls,
          stringSort: `locale`,
        },
      ],
      queries: [{ offset: firstWindow(base).offset % 50, limit: 30 }],
      moves: [],
    }),
  },
  {
    name: `tuple sort term`,
    enters: [`tuple sort term`],
    build: (base: PaginationHistory): PaginationHistory => ({
      ...base,
      terms: [
        {
          ...base.terms[0]!,
          fields: sortFields[base.table].tuple.slice(0, 2),
        },
        ...base.terms.slice(1),
      ],
    }),
  },
  {
    name: `window moved`,
    enters: [`window moved`],
    build: (base: PaginationHistory): PaginationHistory => ({
      ...base,
      wheres: [],
      terms: totalOrder(base),
      queries: [{ offset: 0, limit: 10 }],
      moves: [
        { query: 0, offset: 10 + (firstWindow(base).offset % 20), limit: 10 },
      ],
    }),
  },
  {
    name: `second query held`,
    enters: [`second query held`, `window moved`],
    build: (base: PaginationHistory): PaginationHistory => ({
      ...base,
      wheres: [],
      terms: totalOrder(base),
      queries: [
        { offset: 0, limit: 10 },
        { offset: firstWindow(base).offset % 10, limit: 10 },
      ],
      moves: [
        { query: 0, offset: 20 + (firstWindow(base).offset % 20), limit: 10 },
      ],
    }),
  },
]

function check(
  history: PaginationHistory,
  trace: ReadonlyArray<Observation>,
  _expected: Expected,
) {
  for (const failure of [`error`, `cleanup error`]) {
    const message = valueAt(trace, failure)
    if (message !== undefined)
      return violation(
        windowCheckpoint(0),
        `${failure}: ${String(message)}`,
        paginationLaw.statement,
      )
  }
  const fixture = fixtureOf(trace)
  if (fixture === undefined)
    return violation(
      windowCheckpoint(0),
      `the driver recorded no fixture`,
      paginationLaw.statement,
    )
  const failure = judgeWindows(
    history,
    fixture,
    (step) =>
      valueAt(trace, windowCheckpoint(step)) as
        Array<Array<[string, EncodedRow]>> | undefined,
  )
  return failure === undefined
    ? pass
    : violation(failure.checkpoint, failure.message, paginationLaw.statement)
}

// Wrong answers that the check must reject, each on a history it fits.
type Windows = Array<Array<[string, EncodedRow]>>
const corruptAt =
  (
    step: number,
    change: (
      windows: Windows,
      history: PaginationHistory,
      trace: ReadonlyArray<Observation>,
    ) => Windows | undefined,
  ) =>
  (trace: ReadonlyArray<Observation>, history: PaginationHistory) => {
    const at = trace.findIndex((o) => o.checkpoint === windowCheckpoint(step))
    if (at === -1) return undefined
    const windows = change(
      structuredClone(trace[at]!.value as Windows),
      history,
      trace,
    )
    if (windows === undefined) return undefined
    return trace.map((o, i) => (i === at ? { ...o, value: windows } : o))
  }

const calibrations = [
  {
    name: `a window short of a row`,
    law: paginationLaw.statement,
    history: { constructed: `window moved` },
    corrupt: corruptAt(0, (windows) => [windows[0]!.slice(1)]),
  },
  {
    name: `a repeated row`,
    law: paginationLaw.statement,
    history: { constructed: `window moved` },
    corrupt: corruptAt(0, (windows) => {
      const rows = windows[0]!
      rows[1] = structuredClone(rows[0]!)
      return windows
    }),
  },
  {
    name: `a row from outside the window`,
    law: paginationLaw.statement,
    history: { constructed: `window moved` },
    corrupt: corruptAt(1, (windows, _history, trace) => {
      const step0 = valueAt(trace, windowCheckpoint(0)) as Windows
      windows[0]![0] = structuredClone(step0[0]![0]!)
      return windows
    }),
  },
  {
    name: `a stale window after a move`,
    law: paginationLaw.statement,
    history: { constructed: `window moved` },
    corrupt: corruptAt(1, (_windows, _history, trace) =>
      structuredClone(valueAt(trace, windowCheckpoint(0)) as Windows),
    ),
  },
  {
    name: `the held query moved too`,
    law: paginationLaw.statement,
    history: { constructed: `second query held` },
    corrupt: corruptAt(1, (windows) => [
      windows[0]!,
      structuredClone(windows[0]!),
    ]),
  },
  {
    name: `the order reversed`,
    law: paginationLaw.statement,
    history: { constructed: `locale and lexical orders differ` },
    corrupt: corruptAt(0, (windows) => [[...windows[0]!].reverse()]),
  },
  {
    // A request that sorts strings by code unit when the query asked for
    // the en-US collation.
    name: `lexical order where locale was asked`,
    law: paginationLaw.statement,
    history: { constructed: `locale and lexical orders differ` },
    corrupt: corruptAt(0, (windows, history, trace) => {
      const lexical = rankedRows(
        {
          ...history,
          terms: history.terms.map((term) => ({
            ...term,
            stringSort: `lexical`,
          })),
        },
        fixtureOf(trace)!,
      )
      const { offset, limit } = history.queries[0]!
      return [
        lexical
          .slice(offset, limit === null ? undefined : offset + limit)
          .map((row) => [row.id as string, row]),
      ]
    }),
  },
  {
    // A request that places nulls at the other end.
    name: `nulls at the other end`,
    law: paginationLaw.statement,
    history: { constructed: `null sort values in a window` },
    corrupt: corruptAt(0, (windows, history, trace) => {
      const flipped = rankedRows(
        {
          ...history,
          terms: history.terms.map((term, i) =>
            i === 0
              ? { ...term, nulls: term.nulls === `first` ? `last` : `first` }
              : term,
          ),
        },
        fixtureOf(trace)!,
      )
      const { offset } = history.queries[0]!
      return [
        flipped
          .slice(offset, offset + 40)
          .map((row) => [row.id as string, row]),
        ...windows.slice(1),
      ]
    }),
  },
  {
    // The right row under the right key, with one field's value changed.
    name: `a changed value under the right key`,
    law: paginationLaw.statement,
    history: { constructed: `window moved` },
    corrupt: corruptAt(0, (windows) => {
      const row = windows[0]![0]?.[1]
      if (row === undefined) return undefined
      const field = `name` in row ? `name` : `title`
      row[field] = `${String(row[field])}-wrong`
      return windows
    }),
  },
  {
    name: `a renamed key`,
    law: paginationLaw.statement,
    history: { constructed: `window moved` },
    corrupt: corruptAt(0, (windows) => {
      windows[0]![0]![0] += `-wrong`
      return windows
    }),
  },
]

/**
 * Register the pagination oracle against the collections that `getConfig`
 * returns. `owns` names the adapter code that the oracle judges, as the gap
 * report reads it: write it inline as a literal list.
 */
export function paginationOracle(
  getConfig: GetCollectionOracleConfig,
  { owns }: CollectionOracleOptions,
): void {
  oracleProperty({
    id: `collection-oracles.pagination`,
    owns,
    law: paginationLaw,
    histories: {
      arbitrary: paginationHistories,
      states,
      runs: 25,
      fixedSeeds: [20261214],
      bases: 2,
      constructed,
      fixed: paginationRegressions.map(({ group, name, history }) => ({
        name: `${group} > ${name}`,
        history,
      })),
    },
    model,
    reached: reachedStates,
    driver: (history, observe) =>
      observePaginationQueries(getConfig, history, observe),
    check,
    calibrations,
  })
}
