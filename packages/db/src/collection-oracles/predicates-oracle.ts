/**
 * This oracle owns a collection adapter's promise that a filtered live query
 * over its on-demand collection shows exactly the backend rows that the
 * filter selects, checked on the query's public rows when `preload()`
 * resolves. It owns the adapter entries that its caller names in `owns`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ user: onDemandUsers }).where(({ user }) => gte(user.age, 50)))
 *   // → every fixture User with age >= 50, and no other row
 * createLiveQueryCollection((q) => q.from({ post: onDemandPosts }).where(({ post }) => eq(post.largeViewCount, 9007199254740993n)))
 *   // → that Post, with largeViewCount still a bigint
 * createLiveQueryCollection((q) => q.from({ user: onDemandUsers }).where(({ user }) => not(eq(user.email, 'user3@example.com'))))
 *   // → every User with another email; a User whose email is null is not selected
 * ```
 *
 * Why can a backend that answers `gte` as `gt` pass most tests? An on-demand
 * adapter loads the subset that a query's filter asks for, and the live query
 * filters what arrives once more. A backend that sends too many rows is
 * hidden by that second filter; one that sends too few is not. So the
 * failures this oracle sees are a missing row, a row that arrives after
 * `preload()` resolves, and a row whose key or value changed on the way: a
 * Date turned into a string, a bigint into a number, JSON into text, a null
 * that a negated filter should have left out.
 *
 * The law: for every generated filter history, when `preload()` of its live
 * query resolves, the query's public rows are exactly the captured fixture
 * rows that the history's filters select under SQL's three-valued logic,
 * each under its own key with every schema field unchanged and no other
 * field but the live-query virtual properties (`$key`, `$origin`,
 * `$hasPendingWrites`, `$collectionId`), in the query's order when the
 * history orders it. The live-query guide's "Where Clauses" and
 * "Comparison semantics" sections state the filter semantics. The adapter
 * guide states the checkpoint: a successful `loadSubset` awaits every commit
 * that establishes its result, so `preload()` resolves with the rows present.
 *
 * The histories are generated: each picks a fixture table, up to three
 * `where` filters (two times in five, one focused filter: a negated
 * comparison over a nullable field, or a `like` on the names) built from
 * comparisons, `like`/`ilike` (with or without
 * `lower()`), `inArray`, `isNull`, `not`, `and`, `or`, and a filter compared
 * with a boolean (`eq(eq(user.age, 30), false)`), and an optional order and
 * limit. On a JSON member, `inArray` also takes a list that the query
 * computes, `coalesce(user.metadata.allowed, [...])`: no fixture row holds
 * that member, so the list is the fallback on every row, yet an adapter
 * cannot read it as a literal. Their values are written against the fixture (a string
 * template and index, a date offset from a fixture row), so they select some
 * rows, all, or none. Constructed histories enter the states the law turns
 * on: no row selected, a negated comparison over a null field, a bigint
 * beyond 2^53, a bigint range across digit lengths, a pattern across a
 * newline, an empty `inArray`, nested boolean
 * logic, an empty `inArray` over a field that holds null, a negated
 * membership whose list holds null, an equality on a member of a JSON
 * field and a negated comparison or empty membership on one, a negated
 * empty computed list on one (FALSE, not UNKNOWN, where `metadata` is null,
 * so the negation selects those Users), a member comparison compared with
 * false, a lone equality on a field that holds null, an ordered window,
 * and one over a filter on a JSON member whose first rows with that JSON
 * field are not the window (an adapter that sends only the column's test
 * must not send the limit with it). Number comparisons and memberships also
 * reach two members of the Users' JSON `metadata` (`metadata.score`,
 * `metadata.level`), which are null where `metadata` is. The 43 persisted-host regressions are fixed
 * histories of the same grammar. The model (predicates-model-oracle.ts)
 * evaluates each history over the fixture rows that the driver recorded; the
 * driver (predicates-driver.ts) observes the public rows; the check compares
 * them at `PUBLIC_ROWS`.
 *
 * Limits: one fixture's value distribution; ASCII strings only; string
 * equality and patterns, not string ranges; ordering only by fields whose
 * fixture values are distinct, with explicit lexical string order, so a
 * collection's configured collation and ties are the pagination oracle's.
 * The adapter's requests are not observed, so rows that the live query
 * filters out again are not judged.
 * A cache-backed adapter may resolve `preload()` of a reacquired subset with
 * the rows it cached when the subset was released, until its refetch lands
 * (Query's documented stale-while-revalidate), so the consumer drops
 * released subsets before each history.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass, violation } from '@tanstack/oracles'
import { PUBLIC_ROWS } from './options.js'
import {
  EXTRA_FIELDS,
  FIELD_KINDS,
  observePredicateQuery,
} from './predicates-driver.js'
import {
  comparablePredicateRows,
  evaluate,
  expectedPredicateRows,
  fieldOf,
  nullableFields,
  predicateRegressions,
  stringTemplates,
} from './predicates-model-oracle.js'
import type { Observation } from '@tanstack/oracles'
import type { CollectionOracleOptions } from './options.js'
import type {
  CompareOp,
  EncodedRow,
  FixtureTable,
  Predicate,
  PredicateHistory,
  StringValue,
} from './predicates-model-oracle.js'
import type { GetCollectionOracleConfig } from './types.js'

const predicatesLaw = {
  statement: `For every generated filter history, when preload() of its live query over the adapter's on-demand collection resolves, the query's public rows are exactly the captured fixture rows that the history's filters select under SQL three-valued logic, each under its own key with every schema field unchanged and no other field but the live-query virtual properties, in the query's order when the history orders it.`,
  authority: `TanStack DB live-query guide, "Where Clauses" and "Comparison semantics"; Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-17: inArray follows SQL's = ANY, so an empty list is FALSE even for a null value; live-query guide, "Virtual properties"; Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-16: a public row carries no field outside its schema but the live-query virtual properties; collection options creator guide, "Sync Implementation": a successful loadSubset awaits every commit receipt that establishes its result.`,
  limits: `One fixture's value distribution; ASCII strings; string equality and patterns, not string ranges; ordering only by fields with distinct fixture values, in explicit lexical order. The adapter's requests are not observed, so rows that the live query filters out again are not judged. A cache-backed adapter may resolve preload() of a reacquired subset with the rows it cached when the subset was released, until its refetch lands, so the consumer drops released subsets before each history.`,
}

// The history grammar. Values span the fixture's ranges and a little beyond,
// so a generated filter can select some rows, all of them, or none.
const ops = fc.constantFrom<CompareOp>(`eq`, `gt`, `gte`, `lt`, `lte`)
const index = fc.integer({ min: 0, max: 109 })
const stringValue = (templates: ReadonlyArray<string>) =>
  fc.record({ template: fc.constantFrom(...templates), index })
const dateValue = fc.record({
  ref: fc.integer({ min: 0, max: 99 }),
  offsetMs: fc.integer({ min: -86_400_000, max: 86_400_000 }),
})
const ages = fc.oneof(
  { arbitrary: fc.integer({ min: -10, max: 160 }), weight: 9 },
  { arbitrary: fc.integer({ min: -10, max: 1000 }), weight: 1 },
)
const viewCounts = fc.integer({ min: -20, max: 4200 })
const largeViewCounts = fc.oneof(
  fc.bigInt({ min: 9007199254740985n, max: 9007199254741005n }),
  fc.bigInt({ min: 0n, max: 100_000n }),
)
const patternTokens = fc.array(
  fc.constantFrom(
    `%`,
    `_`,
    `Alice`,
    `alice`,
    `ALICE`,
    `bob`,
    `Ursula`,
    `ursula`,
    `Newline`,
    `NEWLINE`,
    `\n`,
    ` `,
    `0`,
    `1`,
    `user`,
    `@example.com`,
    `Topic`,
    `introduction`,
    `ANNOUNCEMENT:`,
    `Lorem`,
    `NonExistent`,
  ),
  { maxLength: 4 },
)

interface TableShape {
  numbers: Record<string, fc.Arbitrary<number | bigint>>
  booleans: ReadonlyArray<string>
  dates: ReadonlyArray<string>
  orders: ReadonlyArray<string>
}

// Two members of the Users' JSON `metadata`, which is null for 60% of them.
const metadataScores = fc.integer({ min: -10, max: 1000 })
const metadataLevels = fc.integer({ min: -1, max: 12 })

const shapes: Record<FixtureTable, TableShape> = {
  users: {
    numbers: {
      age: ages,
      'metadata.score': metadataScores,
      'metadata.level': metadataLevels,
    },
    booleans: [`isActive`],
    dates: [`createdAt`, `deletedAt`],
    orders: [`name`],
  },
  posts: {
    numbers: { viewCount: viewCounts, largeViewCount: largeViewCounts },
    booleans: [],
    dates: [`publishedAt`, `deletedAt`],
    orders: [`viewCount`, `title`],
  },
}

/** A JSON member that no fixture row holds: `coalesce` falls back on it. */
const dynamicList = `metadata.allowed`

/** A membership list item, now and then null (SQL's `= ANY` with a NULL). */
const withNull = <T>(item: fc.Arbitrary<T>): fc.Arbitrary<T | null> =>
  fc.oneof(
    { weight: 5, arbitrary: item },
    { weight: 1, arbitrary: fc.constant(null) },
  )

function leafArbitrary(table: FixtureTable): fc.Arbitrary<Predicate> {
  const shape = shapes[table]
  const strings = stringTemplates[table]
  const leaves: Array<fc.Arbitrary<Predicate>> = []
  for (const [field, values] of Object.entries(shape.numbers)) {
    leaves.push(
      fc.record({
        kind: fc.constant(`compare` as const),
        op: ops,
        field: fc.constant(field),
        value: values,
      }),
      fc.record({
        kind: fc.constant(`in` as const),
        field: fc.constant(field),
        values: fc.array(withNull(values), { maxLength: 3 }),
      }),
    )
    // A list that the query computes, on a JSON member: where the JSON field
    // is null the member is UNKNOWN, but an empty list still makes the
    // membership FALSE, so its negation selects that row.
    if (field.includes(`.`))
      leaves.push(
        fc.record({
          kind: fc.constant(`inList` as const),
          field: fc.constant(field),
          list: fc.constant(dynamicList),
          fallback: fc.array(withNull(values as fc.Arbitrary<number>), {
            maxLength: 3,
          }),
        }),
      )
  }
  for (const field of shape.booleans)
    leaves.push(
      fc.record({
        kind: fc.constant(`compare` as const),
        op: fc.constant(`eq` as const),
        field: fc.constant(field),
        value: fc.boolean(),
      }),
    )
  for (const field of shape.dates)
    leaves.push(
      fc.record({
        kind: fc.constant(`compare` as const),
        op: ops,
        field: fc.constant(field),
        value: dateValue,
      }),
    )
  for (const [field, templates] of Object.entries(strings)) {
    leaves.push(
      fc.record({
        kind: fc.constant(`compare` as const),
        op: fc.constant(`eq` as const),
        field: fc.constant(field),
        value: stringValue(templates),
      }),
      fc.record({
        kind: fc.constant(`in` as const),
        field: fc.constant(field),
        values: fc.array(withNull(stringValue(templates)), { maxLength: 3 }),
      }),
    )
    if (field !== `id` && field !== `userId`)
      leaves.push(
        fc.record({
          kind: fc.constant(`like` as const),
          op: fc.constantFrom(`like` as const, `ilike` as const),
          field: fc.constant(field),
          lower: fc.boolean(),
          pattern: patternTokens,
        }),
      )
  }
  leaves.push(
    fc.record({
      kind: fc.constant(`isNull` as const),
      field: fc.constantFrom(...nullableFields[table], `id`),
    }),
  )
  return fc.oneof(...leaves)
}

export function predicateArbitrary(
  table: FixtureTable,
): fc.Arbitrary<Predicate> {
  const leaf = leafArbitrary(table)
  return fc.letrec<{ predicate: Predicate }>((tie) => ({
    predicate: fc.oneof(
      { maxDepth: 2, depthIdentifier: `predicate-${table}` },
      { arbitrary: leaf, weight: 4 },
      fc.record({ kind: fc.constant(`not` as const), arg: tie(`predicate`) }),
      // A filter used as a value: `eq(eq(user.age, 30), false)`.
      fc.record({
        kind: fc.constant(`truth` as const),
        arg: leaf,
        value: fc.boolean(),
      }),
      fc.record({
        kind: fc.constantFrom(`and` as const, `or` as const),
        args: fc.array(tie(`predicate`), { minLength: 2, maxLength: 3 }),
      }),
    ),
  })).predicate
}

// Two focused filter shapes that the general grammar rarely composes: a
// negated comparison over a field that holds null in some rows (the null
// rows then turn on NOT(UNKNOWN)), and a `like` on the User names, one of
// which spans a newline.
function negatedNullable(table: FixtureTable): fc.Arbitrary<Predicate> {
  const strings = Object.entries(stringTemplates[table]).filter(([field]) =>
    nullableFields[table].includes(field),
  )
  const dates = shapes[table].dates.filter((field) =>
    nullableFields[table].includes(field),
  )
  return fc.record({
    kind: fc.constant(`not` as const),
    arg: fc.oneof(
      ...strings.map(([field, templates]) =>
        fc.record({
          kind: fc.constant(`compare` as const),
          op: fc.constant(`eq` as const),
          field: fc.constant(field),
          value: stringValue(templates),
        }),
      ),
      ...dates.map((field) =>
        fc.record({
          kind: fc.constant(`compare` as const),
          op: ops,
          field: fc.constant(field),
          value: dateValue,
        }),
      ),
    ),
  })
}
const namePattern: fc.Arbitrary<Predicate> = fc.record({
  kind: fc.constant(`like` as const),
  op: fc.constantFrom(`like` as const, `ilike` as const),
  field: fc.constant(`name`),
  lower: fc.boolean(),
  // A start, any run, a middle that may cross the newline, and an end.
  pattern: fc.tuple(
    fc.constantFrom(`Ursula`, `%`, `ursula`),
    fc.constant(`%`),
    fc.constantFrom(`%`, `_`, `\n`, ` `),
    fc.constantFrom(`Newline`, `%`, `NEWLINE`),
  ),
})

function historyArbitrary(table: FixtureTable): fc.Arbitrary<PredicateHistory> {
  const focused =
    table === `users`
      ? fc.oneof(fc.tuple(negatedNullable(table)), fc.tuple(namePattern))
      : fc.tuple(negatedNullable(table))
  return fc.record({
    table: fc.constant(table),
    wheres: fc.oneof(
      {
        arbitrary: fc.array(predicateArbitrary(table), { maxLength: 3 }),
        weight: 3,
      },
      { arbitrary: focused, weight: 2 },
    ),
    order: fc.option(
      fc.record({
        field: fc.constantFrom(...shapes[table].orders),
        direction: fc.constantFrom(`asc` as const, `desc` as const),
        limit: fc.option(fc.integer({ min: 0, max: 7 }), { nil: null }),
      }),
      { nil: null },
    ),
  })
}

export const predicateHistories = fc.oneof(
  historyArbitrary(`users`),
  historyArbitrary(`posts`),
)

// The states the law turns on, read from the plan and the model's answer.
const states = [
  `no row selected`,
  `negated null comparison`,
  `bigint beyond 2^53`,
  `bigint range across digit lengths`,
  `pattern across a newline`,
  `empty inArray`,
  `empty inArray over a null field`,
  `negated membership with a null item`,
  `equality on a JSON member`,
  `negated comparison on a JSON member`,
  `negated empty dynamic list on a JSON member`,
  `comparison of a JSON-member comparison`,
  `window cut by a JSON-member filter`,
  `lone equality on a nullable field`,
  `nested boolean logic`,
  `ordered window`,
] as const

/** The JSON field that holds a member (`metadata` for `metadata.score`). */
const jsonFieldOf = (member: string) => member.slice(0, member.indexOf(`.`))

/** The leaves under an odd number of negations, where SQL's rules matter. */
function negatedLeaves(
  filters: ReadonlyArray<Predicate>,
  negated = false,
): Array<Predicate> {
  return filters.flatMap((predicate) => {
    if (predicate.kind === `not`)
      return negatedLeaves([predicate.arg], !negated)
    if (predicate.kind === `and` || predicate.kind === `or`)
      return negatedLeaves(predicate.args, negated)
    return negated ? [predicate] : []
  })
}
const negatedMemberships = (filters: ReadonlyArray<Predicate>) =>
  negatedLeaves(filters).filter(
    (p): p is Extract<Predicate, { kind: `in` }> => p.kind === `in`,
  )

function predicates(history: PredicateHistory): Array<Predicate> {
  const all: Array<Predicate> = []
  const visit = (predicate: Predicate) => {
    all.push(predicate)
    if (predicate.kind === `not`) visit(predicate.arg)
    if (predicate.kind === `and` || predicate.kind === `or`)
      predicate.args.forEach(visit)
  }
  history.wheres.forEach(visit)
  return all
}

function depth(predicate: Predicate): number {
  if (predicate.kind === `not`) return 1 + depth(predicate.arg)
  if (predicate.kind === `and` || predicate.kind === `or`)
    return 1 + Math.max(...predicate.args.map(depth))
  return 0
}

// A negation decides a row through UNKNOWN when the row's field under the
// negated comparison is null and every other filter of the history selects
// the row: that row is selected only if NOT(UNKNOWN) is read as TRUE.
function negatesANullRow(
  history: PredicateHistory,
  fixture: ReadonlyArray<EncodedRow>,
): boolean {
  const nullable = new Set(nullableFields[history.table])
  return history.wheres.some((where, at) => {
    const fields = predicates({ ...history, wheres: [where] }).flatMap((p) =>
      p.kind === `not`
        ? predicates({ ...history, wheres: [p.arg] }).flatMap((inner) =>
            (inner.kind === `compare` || inner.kind === `like`) &&
            nullable.has(inner.field)
              ? [inner.field]
              : [],
          )
        : [],
    )
    return fixture.some(
      (row) =>
        fields.some((field) => row[field] === null) &&
        history.wheres.every(
          (other, position) =>
            position === at || evaluate(other, row, fixture) === true,
        ),
    )
  })
}

function reachedStates(
  history: PredicateHistory,
  fixture: ReadonlyArray<EncodedRow> | undefined,
  expected: Expected,
): Array<string> {
  const all = predicates(history)
  const reached: Array<string> = []
  if (expected.rows?.length === 0) reached.push(`no row selected`)
  if (fixture !== undefined && negatesANullRow(history, fixture))
    reached.push(`negated null comparison`)
  if (
    all.some(
      (p) =>
        p.kind === `compare` &&
        typeof p.value === `bigint` &&
        p.value >= 9007199254740992n,
    )
  )
    reached.push(`bigint beyond 2^53`)
  if (
    all.some(
      (p) =>
        p.kind === `compare` &&
        p.op !== `eq` &&
        typeof p.value === `bigint` &&
        String(p.value).length < 16,
    )
  )
    reached.push(`bigint range across digit lengths`)
  if (
    expected.rows?.some(([, row]) => String(row.name).includes(`\n`)) &&
    all.some((p) => p.kind === `like` && p.field === `name`)
  )
    reached.push(`pattern across a newline`)
  if (all.some((p) => p.kind === `in` && p.values.length === 0))
    reached.push(`empty inArray`)
  const negated = negatedMemberships(history.wheres)
  if (
    negated.some(
      (p) =>
        p.values.length === 0 && fixture?.some((row) => row[p.field] === null),
    )
  )
    reached.push(`empty inArray over a null field`)
  if (negated.some((p) => p.values.includes(null)))
    reached.push(`negated membership with a null item`)
  // An equality on a JSON member that some fixture row holds: an adapter
  // that compares the whole JSON column instead drops that row.
  if (
    all.some(
      (p) =>
        p.kind === `compare` &&
        p.op === `eq` &&
        p.field.includes(`.`) &&
        fixture?.some((row) => fieldOf(row, p.field) === p.value),
    )
  )
    reached.push(`equality on a JSON member`)
  // A negated comparison on a JSON member over a fixture row that the
  // negation selects: there NOT keeps a FALSE member comparison, or turns
  // an empty membership TRUE even where the JSON field is null.
  if (
    negatedLeaves(history.wheres).some(
      (p) =>
        (p.kind === `compare` || p.kind === `in`) &&
        p.field.includes(`.`) &&
        fixture?.some((row) => evaluate(p, row, fixture) === false),
    )
  )
    reached.push(`negated comparison on a JSON member`)
  // A negated empty dynamic list over a selected row whose JSON field is
  // null: there the membership is FALSE, not UNKNOWN, so NOT selects the row.
  if (
    negatedLeaves(history.wheres).some(
      (p) =>
        p.kind === `inList` &&
        p.fallback.length === 0 &&
        expected.rows?.some(([, row]) => row[jsonFieldOf(p.field)] === null),
    )
  )
    reached.push(`negated empty dynamic list on a JSON member`)
  // A JSON-member comparison compared with a boolean, over a selected row
  // where the comparison is FALSE: the row's JSON field holds a value, and
  // the comparison's own truth, not the field's, decides the row.
  if (
    all.some(
      (p) =>
        p.kind === `truth` &&
        `field` in p.arg &&
        p.arg.field.includes(`.`) &&
        expected.rows?.some(
          ([, row]) => evaluate(p.arg, row, fixture ?? []) === false,
        ),
    )
  )
    reached.push(`comparison of a JSON-member comparison`)
  // An ordered window over a filter on a JSON member, where the first rows
  // in order whose JSON field holds a value are not the window: a backend
  // asked only for those rows, under the query's limit, cuts rows that the
  // query still selects.
  const memberColumns = all.flatMap((p) =>
    `field` in p && p.field.includes(`.`) ? [jsonFieldOf(p.field)] : [],
  )
  if (
    fixture !== undefined &&
    history.order?.limit != null &&
    memberColumns.length > 0
  ) {
    const holding = fixture.filter((row) =>
      memberColumns.every((column) => fieldOf(row, column) !== null),
    )
    const cut = expectedPredicateRows(
      { ...history, wheres: [] },
      holding,
    ).filter(([, row]) =>
      history.wheres.every((p) => evaluate(p, row, fixture) === true),
    )
    if (cut.length !== (expected.rows?.length ?? 0))
      reached.push(`window cut by a JSON-member filter`)
  }
  // A history whose only filter is one equality: the shape an adapter sends
  // to its backend most directly, here on a field that holds null.
  const [only] = history.wheres
  if (
    history.wheres.length === 1 &&
    only?.kind === `compare` &&
    only.op === `eq` &&
    nullableFields[history.table].includes(only.field)
  )
    reached.push(`lone equality on a nullable field`)
  if (history.wheres.some((p) => depth(p) >= 2))
    reached.push(`nested boolean logic`)
  if (history.order?.limit != null && (expected.rows?.length ?? 0) > 0)
    reached.push(`ordered window`)
  return reached
}

// Constructed histories: each keeps what the state does not constrain.
const counterpart = (table: FixtureTable) =>
  table === `users`
    ? ({ field: `age`, absent: 999 } as const)
    : ({ field: `viewCount`, absent: -15 } as const)
const nullableEquality = (table: FixtureTable): Predicate =>
  table === `users`
    ? {
        kind: `compare`,
        op: `eq`,
        field: `email`,
        value: { template: `user{i}@example.com`, index: 3 },
      }
    : {
        kind: `compare`,
        op: `eq`,
        field: `content`,
        value: {
          template: `This is the content for post {i}. Lorem ipsum dolor sit amet.`,
          index: 3,
        },
      }
const ursula = (base: PredicateHistory): StringValue => ({
  template: `Ursula {i}\nNewline`,
  index: 20 + 21 * ((base.wheres.length + 1) % 4),
})

const constructed = [
  {
    name: `no row selected`,
    enters: [`no row selected`],
    build: (base: PredicateHistory): PredicateHistory => ({
      ...base,
      wheres: [
        ...base.wheres.slice(0, 2),
        {
          kind: `compare`,
          op: `eq`,
          field: counterpart(base.table).field,
          value: counterpart(base.table).absent,
        },
      ],
    }),
  },
  {
    name: `negated null comparison`,
    enters: [`negated null comparison`],
    build: (base: PredicateHistory): PredicateHistory => ({
      ...base,
      wheres: [{ kind: `not`, arg: nullableEquality(base.table) }],
    }),
  },
  {
    name: `bigint beyond 2^53`,
    enters: [`bigint beyond 2^53`],
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `posts`,
      wheres: [
        {
          kind: `compare`,
          op: base.wheres.length % 2 === 0 ? `gt` : `eq`,
          field: `largeViewCount`,
          value: 9007199254740992n,
        },
      ],
      order: base.table === `posts` ? base.order : null,
    }),
  },
  {
    // The fixture's bigints have 5 and 16 digits, so a backend that compares
    // them as text puts `20000` above `100000`.
    name: `bigint range across digit lengths`,
    enters: [`bigint range across digit lengths`],
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `posts`,
      wheres: [
        {
          kind: `compare`,
          op: base.wheres.length % 2 === 0 ? `lt` : `gte`,
          field: `largeViewCount`,
          value: 100_000n,
        },
      ],
      order: null,
    }),
  },
  {
    name: `pattern across a newline`,
    enters: [`pattern across a newline`],
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `users`,
      wheres: [
        {
          kind: `like`,
          op: base.wheres.length % 2 === 0 ? `like` : `ilike`,
          field: `name`,
          lower: false,
          pattern: [`Ursula`, `%`, base.order === null ? `_` : `%`, `Newline`],
        },
        { kind: `compare`, op: `eq`, field: `name`, value: ursula(base) },
      ],
      // The base's direction stays; a limit could cut the selected row.
      order:
        base.table === `users` && base.order !== null
          ? { ...base.order, limit: null }
          : null,
    }),
  },
  {
    name: `empty inArray`,
    enters: [`empty inArray`],
    build: (base: PredicateHistory): PredicateHistory => ({
      ...base,
      wheres: [
        { kind: `not`, arg: { kind: `in`, field: `id`, values: [] } },
        ...base.wheres.slice(0, 2),
      ],
    }),
  },
  {
    // SQL: NULL = ANY('{}') is FALSE, so the negation selects null rows.
    name: `empty inArray over a null field`,
    enters: [`empty inArray`, `empty inArray over a null field`],
    build: (base: PredicateHistory): PredicateHistory => ({
      ...base,
      wheres: [
        {
          kind: `not`,
          arg: {
            kind: `in`,
            field: base.table === `users` ? `email` : `content`,
            values: [],
          },
        },
      ],
    }),
  },
  {
    // SQL: 30 = ANY('{31,NULL}') is NULL, so NOT selects no row at all.
    name: `negated membership with a null item`,
    enters: [`negated membership with a null item`],
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `users`,
      wheres: [
        {
          kind: `not`,
          arg: { kind: `in`, field: `age`, values: [31, null] },
        },
      ],
      order: base.table === `users` ? base.order : null,
    }),
  },
  {
    // The fixture gives User i a score of 10 * i when i % 5 is 0 or 1, so
    // 50, 60 and 100 are held; another filter of the base may stay.
    name: `equality on a JSON member`,
    enters: [`equality on a JSON member`],
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `users`,
      wheres: [
        {
          kind: `compare`,
          op: `eq`,
          field: `metadata.score`,
          value: [50, 60, 100][base.wheres.length % 3]!,
        },
      ],
      order: base.table === `users` ? base.order : null,
    }),
  },
  // NOT of a member equality selects the Users whose score differs; NOT of
  // an empty membership selects every User, those without metadata too.
  ...(
    [
      [`equality`, { kind: `compare`, op: `eq`, value: 50 }],
      [`empty membership`, { kind: `in`, values: [] }],
    ] as const
  ).map(([shape, leaf]) => ({
    name: `negated comparison on a JSON member, ${shape}`,
    enters: [`negated comparison on a JSON member`],
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `users`,
      wheres: [
        {
          kind: `not`,
          arg: { ...leaf, field: `metadata.score` } as Predicate,
        },
      ],
      order: base.table === `users` ? base.order : null,
    }),
  })),
  {
    // SQL: NULL = ANY(COALESCE(NULL, '{}')) is FALSE, so NOT selects the
    // Users without metadata too. No limit, so a selected row without
    // metadata stays in the window.
    name: `negated empty dynamic list on a JSON member`,
    enters: [`negated empty dynamic list on a JSON member`],
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `users`,
      wheres: [
        {
          kind: `not`,
          arg: {
            kind: `inList`,
            field:
              base.wheres.length % 2 === 0
                ? `metadata.score`
                : `metadata.level`,
            list: dynamicList,
            fallback: [],
          },
        },
      ],
      order:
        base.table === `users` && base.order !== null
          ? { ...base.order, limit: null }
          : null,
    }),
  },
  {
    // `eq(eq(metadata.score, 50), false)` selects the Users whose score is
    // held and differs from 50; without metadata the inner comparison is
    // UNKNOWN, and so is the outer one.
    name: `comparison of a JSON-member comparison`,
    enters: [`comparison of a JSON-member comparison`],
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `users`,
      wheres: [
        {
          kind: `truth`,
          arg: {
            kind: `compare`,
            op: `eq`,
            field: `metadata.score`,
            value: [50, 60, 100][base.wheres.length % 3]!,
          },
          value: false,
        },
      ],
      order:
        base.table === `users` && base.order !== null
          ? { ...base.order, limit: null }
          : null,
    }),
  },
  {
    name: `lone equality on a nullable field`,
    enters: [`lone equality on a nullable field`],
    // Users, whose email is the field an adapter is likeliest to convert.
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `users`,
      wheres: [nullableEquality(`users`)],
      order: base.table === `users` ? base.order : null,
    }),
  },
  {
    name: `nested boolean logic`,
    enters: [`nested boolean logic`],
    build: (base: PredicateHistory): PredicateHistory => ({
      ...base,
      wheres: [
        {
          kind: `or`,
          args: [
            {
              kind: `and`,
              args: [
                nullableEquality(base.table),
                { kind: `isNull`, field: `deletedAt` },
              ],
            },
            {
              kind: `not`,
              arg: {
                kind: `compare`,
                op: `gt`,
                field: counterpart(base.table).field,
                value: base.table === `users` ? 40 : 1000,
              },
            },
          ],
        },
      ],
    }),
  },
  {
    // User i has a score of 10 * i when i % 5 is 0 or 1, so four Users score
    // 900 or more; by name, in either direction, the first three Users with
    // metadata are other Users.
    name: `window cut by a JSON-member filter`,
    enters: [`window cut by a JSON-member filter`, `ordered window`],
    build: (base: PredicateHistory): PredicateHistory => ({
      table: `users`,
      wheres: [
        { kind: `compare`, op: `gte`, field: `metadata.score`, value: 900 },
      ],
      order: {
        field: `name`,
        direction: base.order?.direction ?? `asc`,
        limit: 3,
      },
    }),
  },
  {
    name: `ordered window`,
    enters: [`ordered window`],
    build: (base: PredicateHistory): PredicateHistory => ({
      ...base,
      wheres: [],
      order: {
        field: shapes[base.table].orders[0]!,
        direction: base.order?.direction ?? `desc`,
        limit: 3,
      },
    }),
  },
]

interface Expected {
  rows: Array<[string, EncodedRow]> | undefined
}

const entriesAt = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.find((observation) => observation.checkpoint === checkpoint)?.value

function model(
  history: PredicateHistory,
  trace: ReadonlyArray<Observation>,
): Expected {
  const fixture = entriesAt(trace, `fixture`) as
    ReadonlyArray<EncodedRow> | undefined
  return {
    rows:
      fixture === undefined
        ? undefined
        : comparablePredicateRows(
            history,
            expectedPredicateRows(history, fixture),
          ),
  }
}

function check(
  history: PredicateHistory,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
) {
  for (const failure of [`error`, `cleanup error`]) {
    const message = entriesAt(trace, failure)
    if (message !== undefined)
      return violation(
        PUBLIC_ROWS,
        `${failure}: ${String(message)}`,
        predicatesLaw.statement,
      )
  }
  const observed = entriesAt(trace, PUBLIC_ROWS) as
    Array<[string, EncodedRow]> | undefined
  if (observed === undefined || expected.rows === undefined)
    return violation(
      PUBLIC_ROWS,
      `the driver recorded no public rows`,
      predicatesLaw.statement,
    )
  return (
    differs(
      PUBLIC_ROWS,
      predicatesLaw.statement,
      comparablePredicateRows(history, observed),
      expected.rows,
      `the public rows differ from the fixture rows that the filters select`,
    ) ?? pass
  )
}

// Wrong answers that the check must reject, each on a history it fits.
const corruptRows =
  (
    change: (
      rows: Array<[string, EncodedRow]>,
      fixture: ReadonlyArray<EncodedRow>,
    ) => Array<[string, EncodedRow]> | undefined,
  ) =>
  (trace: ReadonlyArray<Observation>) => {
    const at = trace.findIndex((o) => o.checkpoint === PUBLIC_ROWS)
    if (at === -1) return undefined
    const rows = change(
      structuredClone(trace[at]!.value as Array<[string, EncodedRow]>),
      entriesAt(trace, `fixture`) as ReadonlyArray<EncodedRow>,
    )
    if (rows === undefined) return undefined
    return trace.map((o, i) => (i === at ? { ...o, value: rows } : o))
  }

const calibrations = [
  {
    name: `a missing row`,
    law: predicatesLaw.statement,
    history: { constructed: `ordered window` },
    corrupt: corruptRows((rows) => rows.slice(1)),
  },
  {
    name: `a renamed key`,
    law: predicatesLaw.statement,
    history: { constructed: `ordered window` },
    corrupt: corruptRows((rows) => {
      rows[0]![0] += `-wrong`
      return rows
    }),
  },
  {
    // An adapter that leaves a backend column outside the schema on the row.
    name: `a field outside the schema`,
    law: predicatesLaw.statement,
    history: { constructed: `ordered window` },
    corrupt: corruptRows((rows) => {
      if (rows.length === 0) return undefined
      rows[0]![1][EXTRA_FIELDS] = [`internalVersion`]
      return rows
    }),
  },
  {
    // An adapter that delivers a Date field as the plain object its
    // encoding resembles, `{ date: <ms> }`.
    name: `a Date delivered as a plain object`,
    law: predicatesLaw.statement,
    history: { constructed: `ordered window` },
    corrupt: corruptRows((rows) => {
      const row = rows[0]?.[1]
      const kinds = row?.[FIELD_KINDS] as Record<string, string> | undefined
      const field = Object.keys(kinds ?? {}).find((f) => kinds![f] === `Date`)
      if (row === undefined || field === undefined) return undefined
      const { [field]: _date, ...rest } = kinds!
      if (Object.keys(rest).length > 0) row[FIELD_KINDS] = rest
      else delete row[FIELD_KINDS]
      return rows
    }),
  },
  {
    // The right key with a same-type value changed.
    name: `a changed value under the right key`,
    law: predicatesLaw.statement,
    history: { constructed: `ordered window` },
    corrupt: corruptRows((rows) => {
      if (rows.length === 0) return undefined
      const row = rows[0]![1]
      const field = `name` in row ? `name` : `title`
      row[field] = `${String(row[field])}-wrong`
      return rows
    }),
  },
  {
    // One row twice in place of another: the count stays the same.
    name: `a row repeated in place of another`,
    law: predicatesLaw.statement,
    history: { constructed: `ordered window` },
    corrupt: corruptRows((rows) => {
      if (rows.length < 2) return undefined
      rows[1] = structuredClone(rows[0]!)
      return rows
    }),
  },
  {
    name: `a date delivered as a string`,
    law: predicatesLaw.statement,
    history: { constructed: `ordered window` },
    corrupt: corruptRows((rows) => {
      for (const [, row] of rows)
        for (const [field, value] of Object.entries(row))
          if (typeof value === `object` && value !== null && `date` in value) {
            row[field] = new Date(
              (value as { date: number }).date,
            ).toISOString()
            return rows
          }
      return undefined
    }),
  },
  {
    name: `a bigint delivered as a number`,
    law: predicatesLaw.statement,
    history: { constructed: `bigint beyond 2^53` },
    corrupt: corruptRows((rows) => {
      if (rows.length === 0) return undefined
      rows[0]![1].largeViewCount = Number(rows[0]![1].largeViewCount)
      return rows
    }),
  },
  {
    name: `the order reversed`,
    law: predicatesLaw.statement,
    history: { constructed: `ordered window` },
    corrupt: corruptRows((rows) => [...rows].reverse()),
  },
  {
    // A LIKE translated to a pattern whose `%` and `_` stop at a newline.
    name: `a pattern that stops at a newline`,
    law: predicatesLaw.statement,
    history: { constructed: `pattern across a newline` },
    corrupt: corruptRows((rows) => {
      const kept = rows.filter(([, row]) => !String(row.name).includes(`\n`))
      return kept.length === rows.length ? undefined : kept
    }),
  },
  {
    // The non-SQL rule: a null value is UNKNOWN even against an empty list,
    // so the negation leaves the null rows out.
    name: `an empty inArray that is UNKNOWN for null`,
    law: predicatesLaw.statement,
    history: { constructed: `empty inArray over a null field` },
    corrupt: corruptRows((rows) => {
      const kept = rows.filter(
        ([, row]) => row.email !== null && row.content !== null,
      )
      return kept.length === rows.length ? undefined : kept
    }),
  },
  {
    // A list that drops its null item, as a PostgREST NOT IN would: the
    // negation then selects every row the list does not name.
    name: `a negated membership that ignores its null item`,
    law: predicatesLaw.statement,
    history: { constructed: `negated membership with a null item` },
    corrupt: corruptRows((rows, fixture) => {
      if (rows.length > 0) return undefined
      return fixture
        .filter((row) => row.age !== 31)
        .slice(0, 3)
        .map((row): [string, EncodedRow] => [row.id as string, row])
    }),
  },
  {
    // A membership read as UNKNOWN wherever the JSON field is null, as a
    // test of the field in its place reads it: the negation then leaves the
    // Users without metadata out.
    name: `a negated dynamic list that drops the rows without the JSON field`,
    law: predicatesLaw.statement,
    history: { constructed: `negated empty dynamic list on a JSON member` },
    corrupt: corruptRows((rows) => {
      const kept = rows.filter(([, row]) => row.metadata !== null)
      return kept.length === rows.length ? undefined : kept
    }),
  },
  {
    // The inner comparison replaced by a test of its JSON field: compared
    // with false, the test keeps only the Users without metadata, whose
    // comparison is UNKNOWN, so no row is selected.
    name: `a compared comparison read as a test of its JSON field`,
    law: predicatesLaw.statement,
    history: { constructed: `comparison of a JSON-member comparison` },
    corrupt: corruptRows((rows) => {
      const kept = rows.filter(([, row]) => row.metadata === null)
      return kept.length === rows.length ? undefined : kept
    }),
  },
  {
    // Two-valued logic: NOT (null = x) read as true selects the null rows.
    name: `a null row that the negation selects`,
    law: predicatesLaw.statement,
    history: { constructed: `negated null comparison` },
    corrupt: corruptRows((rows, fixture) => {
      const nullRow = fixture.find(
        (row) => row.email === null || row.content === null,
      )
      return nullRow === undefined
        ? undefined
        : [...rows, [nullRow.id as string, nullRow]]
    }),
  },
]

/**
 * Register the predicate oracle against the collections that `getConfig`
 * returns. `owns` names the adapter code that the oracle judges, as the gap
 * report reads it: write it inline as a literal list.
 */
export function predicatesOracle(
  getConfig: GetCollectionOracleConfig,
  { owns }: CollectionOracleOptions,
): void {
  oracleProperty({
    id: `collection-oracles.predicates`,
    owns,
    law: predicatesLaw,
    histories: {
      arbitrary: predicateHistories,
      states,
      runs: 25,
      fixedSeeds: [20261214],
      bases: 2,
      constructed,
      fixed: predicateRegressions.map(({ group, name, history }) => ({
        name: `${group} > ${name}`,
        history,
      })),
    },
    model,
    reached: (history, trace, expected) =>
      reachedStates(
        history,
        entriesAt(trace, `fixture`) as ReadonlyArray<EncodedRow> | undefined,
        expected,
      ),
    driver: (history, observe) =>
      observePredicateQuery(getConfig, history, observe),
    check,
    calibrations,
  })
}
