/**
 * This oracle owns a collection adapter's promise that a join over its
 * collections shows exactly the joined backend rows, checked on the query's
 * public rows when `preload()` resolves. It owns the adapter entries that
 * its caller names in `owns`.
 *
 * ```ts
 * createLiveQueryCollection((q) =>
 *   q.from({ user: onDemandUsers })
 *     .join({ post: onDemandPosts }, ({ user, post }) => eq(user.id, post.userId), 'full'))
 *   // → one row per matching (User, Post) pair, plus each User without a Post
 *   //   and each Post without a User, the missing side absent
 * ```
 *
 * Why can an adapter get this wrong? An on-demand source of a join loads
 * lazily: the join asks the adapter for the rows whose join field is in the
 * keys that the other side holds (`inArray(post.userId, [...])`), and asks
 * again as those keys change. An adapter that answers such a request with
 * one row per key loses a User's second Post; one that misses rows written
 * after the collection started loses owned rows; one that changes a key's
 * type matches nothing. Mixed eager and on-demand sources take different
 * paths through the same join.
 *
 * The law: for every generated join history, when `preload()` resolves, the
 * query's public rows are exactly the model's join of the captured fixture
 * rows and the history's owned rows: `inner` keeps each matching pair;
 * `left` (the default) adds each unmatched left row with the right side
 * absent; `right` and `full` add the mirror rows. Filters on any side use
 * three-valued logic, an absent side is `undefined`, each row has a distinct
 * key, and every present side is its source row, unchanged, with no field
 * outside its schema but the live-query virtual properties. An ordered
 * history's window holds, at each position, a row of the rank the model puts
 * there. The live-query guide's "Joins", "isUndefined(value), isNull(value)"
 * and "Comparison semantics" sections state the semantics; the adapter guide
 * states the checkpoint. The backend must accept a Post whose User does not
 * exist, and deliver each owned write to the eager collections within ten
 * seconds.
 *
 * The histories are generated: each picks the source modes, a join type for
 * Posts and optionally for Comments, up to three filters (predicates on any
 * side, or `isUndefined` of a side), an optional order and window, and
 * owned rows: Users without Posts, Posts under an owned or fixture User,
 * and Posts without a User. Constructed histories enter the states the law
 * turns on: an unmatched left row, an unmatched right row, several matches
 * for one row, a three-way join, a filter on an absent side, mixed source
 * modes, an ordered join window, and no row selected. The 11 persisted-host
 * regressions are fixed histories of the same grammar. The model
 * (joins-model-oracle.ts) joins the rows that the driver recorded; the
 * driver (joins-driver.ts) writes the owned rows and observes the public
 * rows; the shared judgment compares them at `PUBLIC_ROWS`.
 *
 * Limits: one fixture's value distribution; joins only on the fixture's
 * foreign keys and only by equality; the composite key's format is not
 * judged, only its distinctness; owned rows are written before the query
 * starts, and no oracle judges a join's response to later writes; the law
 * promises delivery to the collection a history reads, so the driver waits
 * until each on-demand source the history reads holds the owned rows, and
 * until every on-demand collection drops them before the next history (an
 * on-demand preload served from an already-covered subset reflects the
 * collection's current rows; whether it should also reflect backend writes
 * made outside the collection is an open question, not a promise); order uses
 * one field with lexical strings; Comments are never
 * written; the adapter's requests are not observed.
 * A cache-backed adapter may resolve `preload()` of a reacquired subset with
 * the rows it cached when the subset was released, until its refetch lands
 * (Query's documented stale-while-revalidate), so the consumer drops
 * released subsets before each history.
 */
import fc from 'fast-check'
import { oracleProperty, pass, violation } from '@tanstack/oracles'
import { PUBLIC_ROWS } from './options.js'
import { observeJoinQuery } from './joins-driver.js'
import {
  appliedFilters,
  expectedJoinedRows,
  joinRegressions,
  joinSources,
  judgeJoinedRows,
  owedJoinWindow,
} from './joins-model-oracle.js'
import { sameValue } from './pagination-model-oracle.js'
import { predicateArbitrary } from './predicates-oracle.js'
import type { Observation } from '@tanstack/oracles'
import type { CollectionOracleOptions } from './options.js'
import type {
  JoinChoice,
  JoinFilter,
  JoinHistory,
  JoinOrder,
  JoinSources,
  JoinedRow,
  OwnedPost,
  SourceMode,
} from './joins-model-oracle.js'
import type { EncodedRow, Predicate } from './predicates-model-oracle.js'
import type { GetCollectionOracleConfig } from './types.js'

const joinsLaw = {
  statement: `For every generated join history, when preload() resolves, the query's public rows are exactly the model's join of the captured fixture rows and the history's owned rows: inner keeps each matching pair, left (the default) adds each unmatched left row with the right side absent, and right and full add the mirror rows; filters on any side use three-valued logic with an absent side undefined; each row has a distinct key and every present side is its source row unchanged, with no field outside its schema but the live-query virtual properties; an ordered window holds at each position a row of the rank the model puts there.`,
  authority: `TanStack DB live-query guide, "Joins" ("Joins default to left"), "isUndefined(value), isNull(value)", "Comparison semantics", and the $key note that joined rows have a composite key per pair; collection options creator guide, "Sync Implementation": a successful loadSubset awaits every commit receipt that establishes its result; live-query guide, "Virtual properties"; Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: a public row carries no field outside its schema but the live-query virtual properties; Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: the backend accepts a Post whose User does not exist, and delivers each owned write to the eager collections within ten seconds.`,
  limits: `One fixture's value distribution; equality joins on the fixture's foreign keys; the composite key's format is not judged, only its distinctness; owned rows are written before the query starts, and the law promises delivery to the collection a history reads, so the driver waits until each on-demand collection it reads holds the owned rows, and until every on-demand collection drops them before the next history; an on-demand preload served from an already-covered subset reflects the collection's current rows, and whether it should also reflect backend writes made outside the collection is an open question, not a promise; one order field with lexical strings; Comments are never written; the adapter's requests are not observed. A cache-backed adapter may resolve preload() of a reacquired subset with the rows it cached when the subset was released, until its refetch lands, so the consumer drops released subsets before each history.`,
}

// The history grammar.
const modes = fc.oneof(
  { arbitrary: fc.constant<SourceMode>(`onDemand`), weight: 2 },
  { arbitrary: fc.constant<SourceMode>(`eager`), weight: 1 },
)
const joinTypes = fc.constantFrom<JoinChoice>(
  `inner`,
  `left`,
  `right`,
  `full`,
  `default`,
)
const commentPredicates: fc.Arbitrary<Predicate> = fc.oneof(
  fc.record({
    kind: fc.constant(`isNull` as const),
    field: fc.constant(`deletedAt`),
  }),
  fc.record({
    kind: fc.constant(`not` as const),
    arg: fc.record({
      kind: fc.constant(`isNull` as const),
      field: fc.constant(`deletedAt`),
    }),
  }),
  fc.record({
    kind: fc.constant(`like` as const),
    op: fc.constantFrom(`like` as const, `ilike` as const),
    field: fc.constant(`text`),
    lower: fc.boolean(),
    pattern: fc.array(
      fc.constantFrom(`%`, `_`, `Great`, `comment`, `AMAZING`, `1`, ` `),
      { maxLength: 4 },
    ),
  }),
)
const filterArbitrary: fc.Arbitrary<JoinFilter> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant(`predicate` as const),
      alias: fc.constant(`user` as const),
      predicate: predicateArbitrary(`users`),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant(`predicate` as const),
      alias: fc.constant(`post` as const),
      predicate: predicateArbitrary(`posts`),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant(`predicate` as const),
      alias: fc.constant(`comment` as const),
      predicate: commentPredicates,
    }),
    weight: 1,
  },
  {
    // isUndefined(side): how a user finds the rows a join left unmatched.
    arbitrary: fc.record({
      kind: fc.constant(`absent` as const),
      alias: fc.constantFrom(
        `user` as const,
        `post` as const,
        `comment` as const,
      ),
      negated: fc.boolean(),
    }),
    weight: 3,
  },
)
const orderArbitrary: fc.Arbitrary<JoinOrder> = fc.oneof(
  ...(
    [
      [`user`, [`id`, `name`, `age`]],
      [`post`, [`id`, `title`, `viewCount`, `publishedAt`]],
    ] as const
  ).map(([alias, fields]) =>
    fc.record({
      alias: fc.constant(alias),
      field: fc.constantFrom(...fields),
      direction: fc.constantFrom(`asc` as const, `desc` as const),
      nulls: fc.constantFrom(`first` as const, `last` as const),
      offset: fc.oneof(
        { arbitrary: fc.constant(0), weight: 3 },
        { arbitrary: fc.integer({ min: 0, max: 20 }), weight: 1 },
      ),
      limit: fc.oneof(
        { arbitrary: fc.integer({ min: 0, max: 30 }), weight: 3 },
        { arbitrary: fc.constant(null), weight: 1 },
      ),
    }),
  ),
)
const ownedPostArbitrary: fc.Arbitrary<OwnedPost> = fc.record({
  parent: fc.oneof(
    {
      arbitrary: fc.record({
        kind: fc.constant(`owned` as const),
        index: fc.integer({ min: 0, max: 1 }),
      }),
      weight: 1,
    },
    {
      arbitrary: fc.record({
        kind: fc.constant(`fixture` as const),
        index: fc.integer({ min: 0, max: 99 }),
      }),
      weight: 2,
    },
    {
      arbitrary: fc.record({ kind: fc.constant(`orphan` as const) }),
      weight: 1,
    },
  ),
  viewCount: fc.integer({ min: -5, max: 5000 }),
})

const histories: fc.Arbitrary<JoinHistory> = fc.record({
  modes: fc.record({ users: modes, posts: modes, comments: modes }),
  postJoin: joinTypes,
  commentJoin: fc.option(joinTypes, { nil: null }),
  // Most histories keep every joined row, so owned rows reach the result.
  filters: fc.oneof(
    { arbitrary: fc.array(filterArbitrary, { maxLength: 0 }), weight: 2 },
    {
      arbitrary: fc.array(filterArbitrary, { minLength: 1, maxLength: 3 }),
      weight: 1,
    },
  ),
  order: fc.oneof(
    { arbitrary: fc.constant(null), weight: 3 },
    { arbitrary: orderArbitrary, weight: 1 },
  ),
  ownedUsers: fc.integer({ min: 0, max: 2 }),
  ownedPosts: fc.array(ownedPostArbitrary, { maxLength: 3 }),
})

// The states the law turns on, read from the history and the model's rows.
const states = [
  `unmatched left row`,
  `unmatched right row`,
  `several matches for one row`,
  `three-way join`,
  `filter on an absent side`,
  `mixed source modes`,
  `ordered join window`,
  `no row selected`,
  `default join type`,
] as const

interface Expected {
  sources: JoinSources | undefined
  rows: Array<JoinedRow> | undefined
}

const valueAt = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value

function sourcesOf(trace: ReadonlyArray<Observation>): JoinSources | undefined {
  const fixture = valueAt(trace, `fixture`) as
    JoinSources[`fixture`] | undefined
  const owned = valueAt(trace, `owned`) as
    { users: Array<EncodedRow>; posts: Array<EncodedRow> } | undefined
  if (fixture === undefined || owned === undefined) return undefined
  return joinSources(fixture, owned)
}

function model(
  history: JoinHistory,
  trace: ReadonlyArray<Observation>,
): Expected {
  const sources = sourcesOf(trace)
  return { sources, rows: sources && expectedJoinedRows(history, sources) }
}

/** The rows that the query owes: all of them, or the ordered window. */
function owedRows(history: JoinHistory, rows: Array<JoinedRow>) {
  if (history.order === null) return rows
  const { from, to } = owedJoinWindow(history.order, rows.length)
  return rows.slice(from, to)
}

function reachedStates(
  history: JoinHistory,
  _trace: ReadonlyArray<Observation>,
  { sources, rows }: Expected,
): Array<string> {
  if (sources === undefined || rows === undefined) return []
  const owed = owedRows(history, rows)
  const reached: Array<string> = []
  if (owed.some((row) => row.user !== undefined && row.post === undefined))
    reached.push(`unmatched left row`)
  if (owed.some((row) => row.post !== undefined && row.user === undefined))
    reached.push(`unmatched right row`)
  const postsPerUser = new Map<unknown, number>()
  for (const row of owed)
    if (row.user && row.post)
      postsPerUser.set(row.user.id, (postsPerUser.get(row.user.id) ?? 0) + 1)
  if ([...postsPerUser.values()].some((count) => count > 1))
    reached.push(`several matches for one row`)
  if (
    history.commentJoin !== null &&
    owed.some((row) => row.comment !== undefined)
  )
    reached.push(`three-way join`)
  const unfiltered = expectedJoinedRows(
    { ...history, filters: [], order: null },
    sources,
  )
  if (
    appliedFilters(history).some((filter) =>
      unfiltered.some((row) => row[filter.alias] === undefined),
    )
  )
    reached.push(`filter on an absent side`)
  const sourceModes = new Set([
    history.modes.users,
    history.modes.posts,
    ...(history.commentJoin === null ? [] : [history.modes.comments]),
  ])
  if (sourceModes.size > 1) reached.push(`mixed source modes`)
  if (history.order?.limit != null && owed.length > 0)
    reached.push(`ordered join window`)
  if (owed.length === 0) reached.push(`no row selected`)
  if (
    history.postJoin === `default` &&
    owed.some((row) => row.user !== undefined && row.post === undefined)
  )
    reached.push(`default join type`)
  return reached
}

// Constructed histories: each keeps what the state does not constrain.
const pick = <T>(base: JoinHistory, values: ReadonlyArray<T>): T =>
  values[(base.ownedPosts.length + base.filters.length) % values.length]!
// A Comments join that keeps rows without a Comment: owned Posts have none.
const keepsUnmatched = (base: JoinHistory): JoinChoice | null =>
  base.commentJoin === `inner` || base.commentJoin === `right`
    ? `left`
    : base.commentJoin

const constructed = [
  {
    // `.join(source, on)` without a type, over owned Users without Posts.
    name: `default join type`,
    enters: [`default join type`, `unmatched left row`],
    build: (base: JoinHistory): JoinHistory => ({
      ...base,
      postJoin: `default`,
      commentJoin: null,
      filters: [],
      order: null,
      ownedUsers: Math.max(1, base.ownedUsers),
      ownedPosts: [],
    }),
  },
  {
    name: `unmatched left row`,
    enters: [`unmatched left row`],
    build: (base: JoinHistory): JoinHistory => ({
      ...base,
      postJoin: pick(base, [`left`, `full`] as const),
      commentJoin: keepsUnmatched(base),
      filters: [],
      order: null,
      ownedUsers: Math.max(1, base.ownedUsers),
      ownedPosts: base.ownedPosts.filter(
        (post) => post.parent.kind !== `owned`,
      ),
    }),
  },
  {
    name: `unmatched right row`,
    enters: [`unmatched right row`],
    build: (base: JoinHistory): JoinHistory => ({
      ...base,
      postJoin: pick(base, [`right`, `full`] as const),
      commentJoin: keepsUnmatched(base),
      filters: [],
      order: null,
      ownedPosts: [
        { parent: { kind: `orphan` }, viewCount: 4242 },
        ...base.ownedPosts.slice(0, 2),
      ],
    }),
  },
  {
    name: `several matches for one row`,
    enters: [`several matches for one row`],
    build: (base: JoinHistory): JoinHistory => {
      const index = (base.ownedUsers * 37 + base.filters.length * 11) % 100
      return {
        ...base,
        postJoin: pick(base, [`inner`, `left`, `right`, `full`] as const),
        commentJoin: keepsUnmatched(base),
        filters: [],
        order: null,
        ownedPosts: [
          { parent: { kind: `fixture`, index }, viewCount: 71 },
          { parent: { kind: `fixture`, index }, viewCount: 72 },
        ],
      }
    },
  },
  {
    name: `three-way join`,
    enters: [`three-way join`],
    build: (base: JoinHistory): JoinHistory => ({
      ...base,
      commentJoin: base.commentJoin ?? `left`,
      postJoin: base.postJoin === `inner` ? `inner` : `left`,
      filters: [],
      order: null,
    }),
  },
  {
    name: `filter on an absent side`,
    enters: [`filter on an absent side`, `unmatched left row`],
    build: (base: JoinHistory): JoinHistory => ({
      ...base,
      postJoin: `left`,
      commentJoin: null,
      filters: [{ kind: `absent`, alias: `post`, negated: false }],
      order: null,
      ownedUsers: Math.max(1, base.ownedUsers),
      ownedPosts: base.ownedPosts.filter(
        (post) => post.parent.kind !== `owned`,
      ),
    }),
  },
  {
    name: `mixed source modes`,
    enters: [`mixed source modes`],
    build: (base: JoinHistory): JoinHistory => {
      const users = base.modes.users
      return {
        ...base,
        modes: {
          users,
          posts: users === `eager` ? `onDemand` : `eager`,
          comments: base.modes.comments,
        },
        filters: [],
      }
    },
  },
  {
    name: `ordered join window`,
    enters: [`ordered join window`],
    build: (base: JoinHistory): JoinHistory => ({
      ...base,
      postJoin: `inner`,
      filters: [],
      // Fixture view counts are distinct; owned ones could tie with them.
      ownedPosts: [],
      order: {
        alias: `post`,
        field: `viewCount`,
        direction: base.order?.direction ?? `desc`,
        nulls: base.order?.nulls ?? `first`,
        offset: (base.order?.offset ?? 0) % 10,
        limit: 5,
      },
    }),
  },
  {
    name: `no row selected`,
    enters: [`no row selected`],
    build: (base: JoinHistory): JoinHistory => ({
      ...base,
      postJoin: `inner`,
      filters: [
        {
          kind: `predicate`,
          alias: `user`,
          predicate: { kind: `compare`, op: `eq`, field: `age`, value: 999 },
        },
        ...base.filters.slice(0, 1),
      ],
    }),
  },
]

function check(
  history: JoinHistory,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
) {
  for (const failure of [`error`, `cleanup error`]) {
    const message = valueAt(trace, failure)
    if (message !== undefined)
      return violation(
        PUBLIC_ROWS,
        `${failure}: ${String(message)}`,
        joinsLaw.statement,
      )
  }
  const observed = valueAt(trace, PUBLIC_ROWS) as
    Array<[string, JoinedRow]> | undefined
  if (observed === undefined || expected.rows === undefined)
    return violation(
      PUBLIC_ROWS,
      `the driver recorded no public rows`,
      joinsLaw.statement,
    )
  const failure = judgeJoinedRows(history, expected.rows, observed, sameValue)
  return failure === undefined
    ? pass
    : violation(PUBLIC_ROWS, failure, joinsLaw.statement)
}

// Wrong answers that the check must reject, each on a history it fits.
type Entries = Array<[string, JoinedRow]>
const corruptRows =
  (change: (rows: Entries) => Entries | undefined) =>
  (trace: ReadonlyArray<Observation>) => {
    const at = trace.findIndex((o) => o.checkpoint === PUBLIC_ROWS)
    if (at === -1) return undefined
    const rows = change(structuredClone(trace[at]!.value as Entries))
    if (rows === undefined) return undefined
    return trace.map((o, i) => (i === at ? { ...o, value: rows } : o))
  }

const calibrations = [
  {
    // One row per key in the lazy request: a User's second Post is lost.
    name: `a second match lost`,
    law: joinsLaw.statement,
    history: { constructed: `several matches for one row` },
    corrupt: corruptRows((rows) => {
      const at = rows.findIndex(([, row]) => row.post?.title === `Owned post 1`)
      return at === -1 ? undefined : rows.filter((_, i) => i !== at)
    }),
  },
  {
    // An adapter that leaves a field of its own on the joined result.
    name: `a field outside the schema on the joined row`,
    law: joinsLaw.statement,
    history: { constructed: `several matches for one row` },
    corrupt: corruptRows((rows) => {
      if (rows.length === 0) return undefined
      rows[0]![1][`(fields outside the schema)`] = [`debug`]
      return rows
    }),
  },
  {
    // A default read as inner: the Users without Posts are lost.
    name: `a default join read as inner`,
    law: joinsLaw.statement,
    history: { constructed: `default join type` },
    corrupt: corruptRows((rows) => {
      const kept = rows.filter(([, row]) => row.post !== undefined)
      return kept.length === rows.length ? undefined : kept
    }),
  },
  {
    // A join on the wrong edge: a Post paired with another User.
    name: `a Post joined to the wrong User`,
    law: joinsLaw.statement,
    history: { constructed: `several matches for one row` },
    corrupt: corruptRows((rows) => {
      const paired = rows.filter(([, row]) => row.user && row.post)
      const other = paired.find(
        ([, row]) => row.user!.id !== paired[0]?.[1].user!.id,
      )
      if (paired.length === 0 || other === undefined) return undefined
      paired[0]![1].post = structuredClone(other[1].post)
      return rows
    }),
  },
  {
    name: `an unmatched left row dropped`,
    law: joinsLaw.statement,
    history: { constructed: `unmatched left row` },
    corrupt: corruptRows((rows) =>
      rows.filter(
        ([, row]) => row.post !== undefined || row.user === undefined,
      ),
    ),
  },
  {
    name: `an unmatched right row dropped`,
    law: joinsLaw.statement,
    history: { constructed: `unmatched right row` },
    corrupt: corruptRows((rows) =>
      rows.filter(([, row]) => row.user !== undefined),
    ),
  },
  {
    // An absent side delivered as a row of nulls, as SQL prints it.
    name: `an absent side as nulls`,
    law: joinsLaw.statement,
    history: { constructed: `unmatched left row` },
    corrupt: corruptRows((rows) => {
      const row = rows.find(([, joined]) => joined.post === undefined)
      if (row === undefined) return undefined
      row[1].post = { id: null, userId: null, title: null }
      return rows
    }),
  },
  {
    name: `a joined row repeated under another key`,
    law: joinsLaw.statement,
    history: { constructed: `three-way join` },
    corrupt: corruptRows((rows) =>
      rows.length === 0
        ? undefined
        : [...rows, [`${rows[0]![0]}-again`, structuredClone(rows[0]![1])]],
    ),
  },
  {
    name: `two rows under one key`,
    law: joinsLaw.statement,
    history: { constructed: `three-way join` },
    corrupt: corruptRows((rows) => {
      if (rows.length < 2) return undefined
      rows[1]![0] = rows[0]![0]
      return rows
    }),
  },
  {
    name: `a side's value changed`,
    law: joinsLaw.statement,
    history: { constructed: `three-way join` },
    corrupt: corruptRows((rows) => {
      const row = rows.find(([, joined]) => joined.user !== undefined)
      if (row === undefined) return undefined
      row[1].user!.name = `${String(row[1].user!.name)}-wrong`
      return rows
    }),
  },
  {
    name: `the window's order reversed`,
    law: joinsLaw.statement,
    history: { constructed: `ordered join window` },
    corrupt: corruptRows((rows) => [...rows].reverse()),
  },
]

/**
 * Register the join oracle against the collections that `getConfig`
 * returns. `owns` names the adapter code that the oracle judges, as the gap
 * report reads it: write it inline as a literal list.
 */
export function joinsOracle(
  getConfig: GetCollectionOracleConfig,
  { owns }: CollectionOracleOptions,
): void {
  oracleProperty({
    id: `collection-oracles.joins`,
    owns,
    law: joinsLaw,
    histories: {
      arbitrary: histories,
      states,
      runs: 25,
      fixedSeeds: [20261214],
      bases: 2,
      constructed,
      fixed: joinRegressions.map(({ group, name, history }) => ({
        name: `${group} > ${name}`,
        history,
      })),
    },
    model,
    reached: reachedStates,
    driver: (history, observe) => observeJoinQuery(getConfig, history, observe),
    check,
    calibrations,
  })
}
