/**
 * The independent model of `joinsOracle` (joins-oracle.ts), its judgment,
 * and the histories it judges. It imports only the predicates and pagination
 * models, which import nothing else, so the persisted hosts' WebView witness
 * runs the same model and judgment.
 *
 * A history joins Users to Posts on `user.id = post.userId`, and optionally
 * that result to Comments on `post.id = comment.postId`, each join with its
 * type; it reads each source eagerly or on demand, filters the joined rows,
 * and optionally orders and windows them. Before the query, it may insert
 * test-owned rows: Users without Posts, Posts under an owned or a fixture
 * User (a User with several Posts), and Posts whose User does not exist.
 * The fixture alone has none of these: each fixture User has exactly one
 * Post and each Post one Comment.
 *
 * The model follows the live-query guide's "Joins" section:
 *
 * - `inner` keeps each pair whose join fields are equal; `left` (the
 *   default) adds each unmatched left row with the right side absent;
 *   `right` adds each unmatched right row; `full` adds both.
 * - An absent side is `undefined`, not `null`: `isNull(post.content)` does
 *   not select a row without a Post, and `isUndefined(post)` does
 *   ("isUndefined(value), isNull(value)"). A comparison with an absent field
 *   is UNKNOWN, as with `null` ("Comparison semantics").
 * - Filters apply to the joined rows with SQL's three-valued logic.
 * - An ordered history ranks the joined rows by one field of one side, with
 *   explicit direction, null placement and lexical strings; an absent side's
 *   field counts as null for its placement. Rows that rank equal may come in
 *   any order.
 *
 * A row is compared whole: each present side is its source row, unchanged.
 */
import { compareByTerm } from './pagination-model-oracle.js'
import { evaluate } from './predicates-model-oracle.js'
import type { SortTerm } from './pagination-model-oracle.js'
import type { EncodedRow, Predicate } from './predicates-model-oracle.js'

export type JoinType = `inner` | `left` | `right` | `full`
/** A join's type as the query states it; `default` omits the argument. */
export type JoinChoice = JoinType | `default`
export type SourceMode = `eager` | `onDemand`
export type JoinAlias = `user` | `post` | `comment`

export type JoinFilter =
  /** A predicate of the predicates grammar over one side's fields. */
  | { kind: `predicate`; alias: JoinAlias; predicate: Predicate }
  /** `isUndefined(alias)`, or `not(isUndefined(alias))` when negated. */
  | { kind: `absent`; alias: JoinAlias; negated: boolean }

/**
 * The parent of an owned Post: an owned User (a missing User when the history
 * inserts fewer), a fixture User, or a User that does not exist.
 */
export type OwnedParent =
  | { kind: `owned`; index: number }
  | { kind: `fixture`; index: number }
  | { kind: `orphan` }

export interface OwnedPost {
  parent: OwnedParent
  viewCount: number
}

export interface JoinOrder {
  alias: `user` | `post`
  field: string
  direction: `asc` | `desc`
  nulls: `first` | `last`
  offset: number
  limit: number | null
}

export interface JoinHistory {
  modes: { users: SourceMode; posts: SourceMode; comments: SourceMode }
  postJoin: JoinChoice
  /** The Comments join, or null for a two-way join. */
  commentJoin: JoinChoice | null
  filters: Array<JoinFilter>
  order: JoinOrder | null
  /** How many owned Users the history inserts, without Posts of their own. */
  ownedUsers: number
  ownedPosts: Array<OwnedPost>
}

/** The schema fields of a Comment. */
export const commentFields = [
  `id`,
  `postId`,
  `userId`,
  `text`,
  `createdAt`,
  `deletedAt`,
] as const

/** The rows the model joins: the fixture's and the history's owned rows. */
export interface JoinSources {
  users: Array<EncodedRow>
  posts: Array<EncodedRow>
  comments: Array<EncodedRow>
  /** The fixture rows alone, which date values of a filter refer to. */
  fixture: {
    users: Array<EncodedRow>
    posts: Array<EncodedRow>
    comments: Array<EncodedRow>
  }
}

/** The model's input from the driver's `fixture` and `owned` observations. */
export function joinSources(
  fixture: JoinSources[`fixture`],
  owned: { users: Array<EncodedRow>; posts: Array<EncodedRow> },
): JoinSources {
  return {
    users: [...fixture.users, ...owned.users],
    posts: [...fixture.posts, ...owned.posts],
    comments: fixture.comments,
    fixture,
  }
}

/**
 * A joined row: the present sides, each a whole source row. The driver
 * records a field of the result outside its sides and the live-query
 * virtual properties under `(fields outside the schema)`; a model row
 * never has one.
 */
export type JoinedRow = Partial<Record<JoinAlias, EncodedRow>> & {
  '(fields outside the schema)'?: Array<string>
}

function joinOn(
  rows: Array<JoinedRow>,
  right: ReadonlyArray<EncodedRow>,
  choice: JoinChoice,
  leftField: (row: JoinedRow) => unknown,
  rightField: string,
  alias: JoinAlias,
): Array<JoinedRow> {
  // "Joins default to left" (live-query guide, "Joins").
  const type: JoinType = choice === `default` ? `left` : choice
  const joined: Array<JoinedRow> = []
  const matchedRight = new Set<EncodedRow>()
  for (const row of rows) {
    const key = leftField(row)
    const matches =
      key === undefined || key === null
        ? []
        : right.filter((candidate) => candidate[rightField] === key)
    for (const match of matches) {
      matchedRight.add(match)
      joined.push({ ...row, [alias]: match })
    }
    if (matches.length === 0 && (type === `left` || type === `full`))
      joined.push(row)
  }
  if (type === `right` || type === `full`)
    for (const candidate of right)
      if (!matchedRight.has(candidate)) joined.push({ [alias]: candidate })
  return joined
}

function selects(
  filter: JoinFilter,
  row: JoinedRow,
  sources: JoinSources,
): boolean {
  if (filter.kind === `absent`)
    return (row[filter.alias] === undefined) !== filter.negated
  const side = row[filter.alias] ?? {}
  const rows = sources.fixture[`${filter.alias}s`]
  return evaluate(filter.predicate, side, rows) === true
}

const sortTermOf = (order: JoinOrder): SortTerm => ({
  fields: [order.field],
  direction: order.direction,
  nulls: order.nulls,
  stringSort: `lexical`,
})

/** Compare two joined rows by the history's order; 0 is a tie. */
export function compareJoined(
  order: JoinOrder,
  left: JoinedRow,
  right: JoinedRow,
): number {
  return compareByTerm(
    left[order.alias] ?? { [order.field]: null },
    right[order.alias] ?? { [order.field]: null },
    sortTermOf(order),
  )
}

/**
 * The filters a history applies: a filter on Comments in a two-way join
 * names no source of the query, so it is not applied.
 */
export const appliedFilters = (history: JoinHistory): Array<JoinFilter> =>
  history.commentJoin === null
    ? history.filters.filter((filter) => filter.alias !== `comment`)
    : history.filters

/** Every joined row the history selects, ranked when it orders. */
export function expectedJoinedRows(
  history: JoinHistory,
  sources: JoinSources,
): Array<JoinedRow> {
  const users: Array<JoinedRow> = sources.users.map((user) => ({ user }))
  let rows = joinOn(
    users,
    sources.posts,
    history.postJoin,
    (row) => row.user?.id,
    `userId`,
    `post`,
  )
  if (history.commentJoin !== null)
    rows = joinOn(
      rows,
      sources.comments,
      history.commentJoin,
      (row) => row.post?.id,
      `postId`,
      `comment`,
    )
  const selected = rows.filter((row) =>
    appliedFilters(history).every((filter) => selects(filter, row, sources)),
  )
  const order = history.order
  if (order === null) return selected
  return selected.sort((a, b) => compareJoined(order, a, b))
}

/** A joined row's identity: the ids of its sides, absent ones as null. */
export const identityOf = (row: JoinedRow) =>
  JSON.stringify([
    row.user?.id ?? null,
    row.post?.id ?? null,
    row.comment?.id ?? null,
  ])

/** The rows that an ordered history's window owes, `[from, to)` of the ranks. */
export function owedJoinWindow(
  order: JoinOrder,
  total: number,
): { from: number; to: number } {
  const from = Math.min(order.offset, total)
  const to =
    order.limit === null ? total : Math.min(total, order.offset + order.limit)
  return { from, to }
}

/**
 * The shared judgment: the observed `[key, row]` entries against the
 * model's rows. Returns a failure message, or undefined for a legal answer.
 */
export function judgeJoinedRows(
  history: JoinHistory,
  expected: ReadonlyArray<JoinedRow>,
  observed: ReadonlyArray<[string, JoinedRow]>,
  sameValue: (left: unknown, right: unknown) => boolean,
): string | undefined {
  const keys = new Set(observed.map(([key]) => key))
  if (keys.size !== observed.length) return `two rows share a key`
  const byIdentity = new Map(expected.map((row) => [identityOf(row), row]))
  const seen = new Set<string>()
  for (const [, row] of observed) {
    const identity = identityOf(row)
    if (seen.has(identity)) return `the joined row ${identity} appears twice`
    seen.add(identity)
    const owed = byIdentity.get(identity)
    if (owed === undefined)
      return `the joined row ${identity} is not a row the history selects`
    if (!sameValue(row, owed))
      return `the joined row ${identity} differs from its source rows`
  }
  const order = history.order
  if (order === null)
    return observed.length === expected.length
      ? undefined
      : `the query holds ${observed.length} joined rows; the history selects ${expected.length}`
  const { from, to } = owedJoinWindow(order, expected.length)
  if (observed.length !== to - from)
    return `the window holds ${observed.length} joined rows; it owes ${to - from}`
  for (const [position, [, row]] of observed.entries())
    if (compareJoined(order, row, expected[from + position]!) !== 0)
      return `position ${position} holds ${identityOf(row)}; it owes a row of the rank of ${identityOf(expected[from + position]!)}`
  return undefined
}

// Builders for the fixed histories below.
const onDemand = {
  users: `onDemand`,
  posts: `onDemand`,
  comments: `onDemand`,
} as const
const twoWay = (
  filters: Array<JoinFilter> = [],
  order: JoinOrder | null = null,
  modes: JoinHistory[`modes`] = onDemand,
  postJoin: JoinType = `left`,
): JoinHistory => ({
  modes: { ...modes },
  postJoin,
  commentJoin: null,
  filters,
  order,
  ownedUsers: 0,
  ownedPosts: [],
})
const threeWay = (
  filters: Array<JoinFilter> = [],
  modes: JoinHistory[`modes`] = onDemand,
): JoinHistory => ({ ...twoWay(filters, null, modes), commentJoin: `left` })
const on = (alias: JoinAlias, predicate: Predicate): JoinFilter => ({
  kind: `predicate`,
  alias,
  predicate,
})
const activeUsers = on(`user`, {
  kind: `compare`,
  op: `eq`,
  field: `isActive`,
  value: true,
})

/**
 * The persisted hosts' 11 named join regressions, as histories of the same
 * grammar. Each `group` and `name` is a test name in
 * persisted-conformance-manifest.ts. A join without a type is a left join.
 */
export const joinRegressions: ReadonlyArray<{
  group: string
  name: string
  history: JoinHistory
}> = [
  ...(
    [
      [`should join Users and Posts`, twoWay()],
      [
        `should join with predicates on both collections`,
        twoWay([
          activeUsers,
          on(`post`, {
            kind: `compare`,
            op: `gt`,
            field: `viewCount`,
            value: 10,
          }),
        ]),
      ],
      [
        `should join with one eager, one on-demand`,
        twoWay([], null, {
          users: `eager`,
          posts: `onDemand`,
          comments: `onDemand`,
        }),
      ],
      [
        `should join with ordering across collections`,
        twoWay([], {
          alias: `post`,
          field: `viewCount`,
          direction: `desc`,
          nulls: `first`,
          offset: 0,
          limit: null,
        }),
      ],
      [
        `should join with pagination`,
        twoWay([], {
          alias: `post`,
          field: `id`,
          direction: `asc`,
          nulls: `first`,
          offset: 5,
          limit: 10,
        }),
      ],
    ] as const
  ).map(([name, history]) => ({
    group: `Two-Collection Joins`,
    name,
    history,
  })),
  ...(
    [
      [`should join Users + Posts + Comments`, threeWay()],
      [
        `should handle predicates on all three collections`,
        threeWay([
          activeUsers,
          on(`post`, { kind: `isNull`, field: `deletedAt` }),
          on(`comment`, { kind: `isNull`, field: `deletedAt` }),
        ]),
      ],
      [
        `should handle mixed syncModes in 3-way join`,
        threeWay([], {
          users: `eager`,
          posts: `onDemand`,
          comments: `onDemand`,
        }),
      ],
    ] as const
  ).map(([name, history]) => ({
    group: `Three-Collection Joins`,
    name,
    history,
  })),
  ...(
    [
      [
        `should apply predicates to the selected joined fields`,
        twoWay([
          on(`post`, {
            kind: `compare`,
            op: `gt`,
            field: `viewCount`,
            value: 50,
          }),
        ]),
      ],
      [
        `should exclude joined rows outside the user predicate`,
        twoWay([
          on(`user`, { kind: `compare`, op: `gt`, field: `age`, value: 30 }),
        ]),
      ],
    ] as const
  ).map(([name, history]) => ({
    group: `Predicates in Joined Results`,
    name,
    history,
  })),
  {
    group: `Left Joins`,
    name: `should handle left joins correctly`,
    history: {
      ...twoWay(),
      ownedUsers: 2,
      ownedPosts: [
        { parent: { kind: `owned`, index: 0 }, viewCount: 71 },
        { parent: { kind: `owned`, index: 0 }, viewCount: 72 },
      ],
    },
  },
].map(({ group, name, history }) => ({
  group,
  name: name,
  history: structuredClone(history) as JoinHistory,
}))
