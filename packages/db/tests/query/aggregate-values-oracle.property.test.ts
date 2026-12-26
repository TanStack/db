/**
 * This oracle owns the values that the five aggregates (`min`, `max`,
 * `count`, `sum` and `avg`) publish for each group of a live query, grouped
 * or not, checked on the live query's rows after preload and after each
 * committed sync transaction. It owns the aggregate functions that the
 * group-by compiler builds (`getAggregateFunction`) and the exact inputs it
 * keeps for `min` and `max` (`addAggregate`).
 *
 * ```ts
 * q.from({ r }).groupBy(({ r }) => r.g).select(({ r }) => ({
 *   lo: min(r.v), hi: max(r.v), count: count(r.v), sum: sum(r.w), avg: avg(r.w),
 * }))
 * min(r.v), max(r.v)            // → lo 1, hi 'a', when v is [1, 'a', '10'] (numbers sort before strings)
 * min(r.v), max(r.v), count(r.v) // → lo 2, hi 2, count 1, when v is [null, undefined, 2] (null and undefined are skipped)
 * max(r.v)                      // → hi 2 or 2n, when v is [2, 2n, 1] (values that tie in the order)
 * sum(r.w), avg(r.w)            // → sum 6, avg 3, when w is [null, 2, 4] (avg divides by the two non-null values)
 * min, max, sum, avg, count     // → lo, hi, sum and avg undefined, count 0, when every v and w is null or undefined
 * ```
 *
 * Why is `max(true, 0.5, 'a')` the string, and `avg(null, 2)` 2? An extreme
 * found with `<` depends on the values' kinds and on the order in which the
 * rows arrive: `'10' < 1` compares 10 with 1, `'a' < 1` is false either way
 * round, and NaN is less than nothing. A total that reads null as 0 counts the
 * null row, so the average halves.
 *
 * SQL decides both. Every aggregate skips null and undefined, and a group with
 * no other value gives NULL (SQLite, sqlite.org/lang_aggfunc.html: "the
 * minimum non-NULL value", "the average value of all non-NULL X", and NULL
 * when there is none; PostgreSQL agrees), which TanStack DB publishes as
 * `undefined`. The order for `min` and `max` is the sorting law's ascending
 * order (docs/guides/sorting.md, "Comparing values" and "Mixed kinds in local
 * queries"): numbers, bigints, booleans (0 and 1) and Dates (their
 * timestamps) form one numeric class ordered by value, with NaN and invalid
 * Dates tied after every other member; strings follow the numeric class and
 * compare by UTF-16 code unit, because an aggregate has no collation option.
 * That is SQLite's default `BINARY` order for text below U+10000. `sum` and
 * `avg` read a boolean as 0 or 1 and a bigint by value, as SQLite reads its
 * integers.
 *
 * - Extreme order: for every group that holds a non-null `v`, `min` is one of
 *   the group's non-null values that no other sorts before, and `max` one
 *   that no other sorts after. Values that tie in the order, such as 2 and
 *   2n, are equally correct. An object result (a Date) is a value of a row
 *   that is in the group at that checkpoint.
 * - Totals: for every group, `count` is the number of its rows whose `v` is
 *   neither null nor undefined. For every group that holds a non-null `w`,
 *   `sum` is the sum of those values as numbers and `avg` that sum divided by
 *   their number.
 * - Null group: for every group whose `v` values are all null or undefined,
 *   `min` and `max` are `undefined`; for every group whose `w` values are,
 *   `sum` and `avg` are `undefined`.
 *
 * The grammar draws from the values the runtime accepts, which are more than
 * the public types do: the types reject booleans in `min`, `max` and `sum`
 * and bigints in `sum`, so the driver passes its fields with `as never`.
 * Every value drawn is legal at runtime, so a checkpoint where production
 * throws violates the law being checked.
 *
 * Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: `min` and
 * `max` follow SQLite and use the core order; `sum`, `avg` and `count` follow
 * SQL's null rules; a group with no other value gives `undefined`; whether
 * `sum` and `avg` convert text is an open question.
 *
 * The model reads only the plan: each value is a token (a kind and an
 * integer), and the model ranks and adds tokens without building a value or
 * calling production. It predicts, at each checkpoint, each group's allowed
 * `min` and `max` and its exact `count`, `sum` and `avg`. Histories group rows
 * in two groups, or aggregate every row in one when the query has no
 * `groupBy`, and then commit transactions of one or more inserts, updates and
 * deletes, so an extreme or a null can leave its group. The driver runs a real
 * Collection and live query and records each published row with its values
 * encoded as tokens, marking a Date that no row of the group holds.
 *
 * Limits: one select of the five aggregates over two fields, with or without
 * `groupBy`. `v` holds no arrays, binary values, plain objects, Temporal
 * values or symbols. `w` holds only numbers, bigints, booleans, NaN, null and
 * undefined: text and Dates in `sum` and `avg` are open questions, and the
 * integers from -2 to 5 keep every sum exact, so a bigint beyond 2^53 is not
 * tried. A Date result may be an earlier, equal instance of a row that is
 * still in the group: exact inputs key a value by its row. Strings above
 * U+FFFF are not generated, and neither are aggregates inside includes.
 */
import { fc } from '@fast-check/vitest'
import { createCollection } from '../../src/collection/index.js'
import {
  avg,
  count,
  createLiveQueryCollection,
  max,
  min,
  sum,
} from '../../src/query/index.js'
import { mockSyncCollectionOptions, withOracleCleanup } from '../utils.js'
import { oracleProperty, pass, violation } from '../oracle-property.js'
import type { Observation, Verdict } from '../oracle-property.js'

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

/**
 * A value is a token: its kind and an integer. Tokens keep the history plain
 * data, so every history replays and every constructed history goes back
 * through the arbitrary. `resolve` and the driver turn a token into a value.
 * A row's `v` feeds `min`, `max` and `count`; its `w` feeds `sum` and `avg`
 * and draws only the kinds whose total the laws state.
 */
const valueKinds = [
  `number`,
  `bigint`,
  `boolean`,
  `date`,
  `string`,
  `nan`,
  `invalid date`,
  `null`,
  `undefined`,
] as const
const totalKinds = [
  `number`,
  `bigint`,
  `boolean`,
  `nan`,
  `null`,
  `undefined`,
] as const
type ValueKind = (typeof valueKinds)[number]
type Token = { kind: ValueKind; n: number }
type Group = `x` | `y`
type RowInput = { group: Group; v: Token; w: Token }
// A step's `commit` ends its transaction; the last step always does.
type StepInput = {
  op: `insert` | `update` | `delete`
  pick: number
  commit: boolean
} & RowInput
type History = {
  grouped: boolean
  rows: Array<RowInput>
  steps: Array<StepInput>
}

// Strings include numeric text and the empty string, which `<` converts to
// numbers, and two cases of one letter, which code-unit order separates.
const strings = [``, `0`, `1`, `10`, `a`, `B`]
const textOf = (n: number): string => strings[(n + 2) % strings.length]!

const arbitraryN = fc.integer({ min: -2, max: 5 })
const arbitraryRow = {
  group: fc.constantFrom<Group>(`x`, `y`),
  v: fc.record({ kind: fc.constantFrom(...valueKinds), n: arbitraryN }),
  w: fc.record({ kind: fc.constantFrom(...totalKinds), n: arbitraryN }),
}
const maxRows = 6
const maxSteps = 4

// One query in four has no `groupBy`, and one step in three leaves its
// transaction open. `pick` reaches every row a history can hold.
const arbitraryHistory: fc.Arbitrary<History> = fc.record({
  grouped: fc.constantFrom(true, true, true, false),
  rows: fc.array(fc.record(arbitraryRow), {
    minLength: 1,
    maxLength: maxRows,
  }),
  steps: fc.array(
    fc.record({
      op: fc.constantFrom(
        `insert` as const,
        `update` as const,
        `delete` as const,
      ),
      pick: fc.nat({ max: maxRows + maxSteps - 1 }),
      commit: fc.constantFrom(true, true, false),
      ...arbitraryRow,
    }),
    { maxLength: maxSteps },
  ),
})

type PlanRow = { id: string; group: Group; v: Token; w: Token }
type PlanStep =
  { op: `insert` | `update`; row: PlanRow } | { op: `delete`; id: string }
type Plan = {
  grouped: boolean
  initial: Array<PlanRow>
  transactions: Array<Array<PlanStep>>
}

// Each step acts on a row that exists: an update or delete picks among the
// present rows, and an insert takes the next unused id. A step with no row to
// act on becomes an insert, so every resolved step changes the source. Steps
// up to and including one with `commit`, or the last, form a transaction.
function resolve(history: History): Plan {
  const initial = history.rows.map(({ group, v, w }, index) => ({
    id: `r${index}`,
    group,
    v,
    w,
  }))
  const present = initial.map(({ id }) => id)
  let nextId = initial.length
  const transactions: Array<Array<PlanStep>> = []
  let open: Array<PlanStep> = []
  for (const [
    index,
    { op, pick, commit, group, v, w },
  ] of history.steps.entries()) {
    if (op === `insert` || present.length === 0) {
      const id = `r${nextId++}`
      present.push(id)
      open.push({ op: `insert`, row: { id, group, v, w } })
    } else {
      const id = present[pick % present.length]!
      if (op === `delete`) {
        present.splice(present.indexOf(id), 1)
        open.push({ op: `delete`, id })
      } else {
        open.push({ op: `update`, row: { id, group, v, w } })
      }
    }
    if (commit || index === history.steps.length - 1) {
      transactions.push(open)
      open = []
    }
  }
  return { grouped: history.grouped, initial, transactions }
}

function valueOf({ kind, n }: Token): unknown {
  switch (kind) {
    case `number`:
      return n
    case `bigint`:
      return BigInt(n)
    case `boolean`:
      return n > 0
    case `date`:
      return new Date(n)
    case `string`:
      return textOf(n)
    case `nan`:
      return Number.NaN
    case `invalid date`:
      return new Date(Number.NaN)
    case `null`:
      return null
    case `undefined`:
      return undefined
  }
}

// One encoding for a token and for a published value, so the check compares
// strings. Published null and undefined stay apart: the null-group law owes
// `undefined`.
function encodeValue(value: unknown): string {
  if (value === null) return `null`
  if (value === undefined) return `undefined`
  if (value instanceof Date)
    return Number.isNaN(value.getTime())
      ? `invalid date`
      : `date ${value.getTime()}`
  if (typeof value === `number` && Number.isNaN(value)) return `nan`
  if (typeof value === `string`) return `string ${JSON.stringify(value)}`
  return `${typeof value} ${String(value)}`
}
const encodeToken = (token: Token): string => encodeValue(valueOf(token))
const isNullish = ({ kind }: Token): boolean =>
  kind === `null` || kind === `undefined`
// The mark the driver adds to a Date that no row of its group holds.
const outsideMark = ` from a row outside the group`

// The group a row aggregates in: its own, or the single group of a query
// without `groupBy`.
type GroupKey = Group | `all`
const groupKeyOf = (grouped: boolean, { group }: { group: Group }): GroupKey =>
  grouped ? group : `all`

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/**
 * A token's place in the order. The numeric class orders by value: a boolean
 * as 0 or 1 and a Date as its timestamp; NaN and an invalid Date take one
 * place after every other member (sorting.md). Strings follow the numeric
 * class in code-unit order. Integers from -2 to 5 make every comparison
 * exact, so a bigint compares by its integer.
 */
type Place = { cls: 0; value: number } | { cls: 1; text: string }
const nonFinitePlace = Number.POSITIVE_INFINITY

function placeOf({ kind, n }: Token): Place | undefined {
  switch (kind) {
    case `number`:
    case `bigint`:
    case `date`:
      return { cls: 0, value: n }
    case `boolean`:
      return { cls: 0, value: n > 0 ? 1 : 0 }
    case `nan`:
    case `invalid date`:
      return { cls: 0, value: nonFinitePlace }
    case `string`:
      return { cls: 1, text: textOf(n) }
    case `null`:
    case `undefined`:
      return undefined
  }
}

function comparePlaces(a: Place, b: Place): number {
  if (a.cls !== b.cls) return a.cls - b.cls
  if (a.cls === 0 && b.cls === 0)
    return a.value === b.value ? 0 : a.value < b.value ? -1 : 1
  const left = (a as { text: string }).text
  const right = (b as { text: string }).text
  return left === right ? 0 : left < right ? -1 : 1
}

// The number a non-null `w` token adds: a boolean as 0 or 1, a bigint by its
// integer, NaN as NaN.
const amountOf = ({ kind, n }: Token): number =>
  kind === `nan` ? Number.NaN : kind === `boolean` ? (n > 0 ? 1 : 0) : n

type GroupExpectation = {
  // Null when every `v` of the group is null or undefined.
  lo: Array<string> | null
  hi: Array<string> | null
  count: string
  // Null when every `w` of the group is null or undefined.
  sum: string | null
  avg: string | null
}
type Groups = Partial<Record<GroupKey, GroupExpectation>>
type Expected = Array<{ checkpoint: string; groups: Groups }>

// The allowed extremes for one group are every non-null member that ties the
// least (or greatest) member. The totals add the non-null `w` members.
function expectGroup(rows: ReadonlyArray<PlanRow>): GroupExpectation {
  const ranked = rows.flatMap(({ v }) => {
    const place = placeOf(v)
    return place === undefined ? [] : [{ token: v, place }]
  })
  const extreme = (direction: 1 | -1) => {
    if (ranked.length === 0) return null
    const best = ranked.reduce((a, b) =>
      direction * comparePlaces(b.place, a.place) < 0 ? b : a,
    )
    return [
      ...new Set(
        ranked
          .filter(({ place }) => comparePlaces(place, best.place) === 0)
          .map(({ token }) => encodeToken(token)),
      ),
    ]
  }
  const amounts = rows.flatMap(({ w }) => (isNullish(w) ? [] : [amountOf(w)]))
  const total = amounts.reduce((a, b) => a + b, 0)
  return {
    lo: extreme(1),
    hi: extreme(-1),
    count: encodeValue(ranked.length),
    sum: amounts.length === 0 ? null : encodeValue(total),
    avg: amounts.length === 0 ? null : encodeValue(total / amounts.length),
  }
}

function membersOf(
  grouped: boolean,
  rows: ReadonlyMap<string, PlanRow>,
): Map<GroupKey, Array<PlanRow>> {
  const members = new Map<GroupKey, Array<PlanRow>>()
  for (const row of rows.values()) {
    const key = groupKeyOf(grouped, row)
    members.set(key, [...(members.get(key) ?? []), row])
  }
  return members
}

function groupsOf(
  grouped: boolean,
  rows: ReadonlyMap<string, PlanRow>,
): Groups {
  return Object.fromEntries(
    [...membersOf(grouped, rows)].map(([key, members]) => [
      key,
      expectGroup(members),
    ]),
  )
}

const apply = (rows: Map<string, PlanRow>, step: PlanStep): void => {
  if (step.op === `delete`) rows.delete(step.id)
  else rows.set(step.row.id, step.row)
}

// Replays the plan on plain rows and predicts every checkpoint: after
// preload and after each transaction commits.
function model(plan: Plan): Expected {
  const rows = new Map(plan.initial.map((row) => [row.id, row]))
  const expected: Expected = [
    { checkpoint: `preload`, groups: groupsOf(plan.grouped, rows) },
  ]
  for (const [index, transaction] of plan.transactions.entries()) {
    for (const step of transaction) apply(rows, step)
    expected.push({
      checkpoint: `commit ${index + 1}`,
      groups: groupsOf(plan.grouped, rows),
    })
  }
  return expected
}

// ---------------------------------------------------------------------------
// Declared states
// ---------------------------------------------------------------------------

/**
 * The states where a wrong order, a wrong skip rule, a lost multiplicity or a
 * stale exact input changes the answer. Each is a predicate over the plan; a
 * change is judged on the model's groups before and after a commit.
 */
const states = {
  numericAndText: `a group holds a numeric value and a string`,
  numericTie: `a group holds unlike numeric kinds that tie`,
  nonFinite: `a group holds NaN or an invalid Date beside a number`,
  nullBeside: `a group holds null or undefined beside a value`,
  allNullish: `a group holds only null or undefined`,
  totalNullBeside: `a group's sum input holds null or undefined beside a number`,
  totalAllNullish: `a group's sum input holds only null or undefined`,
  twins: `two rows of a group hold equal non-null values`,
  extremeChanges: `a commit changes the min or max of a group that remains`,
  becomesNull: `a commit leaves a group with no non-null value`,
  ungrouped: `a query without groupBy aggregates every row`,
  severalWrites: `a transaction commits several writes`,
} as const

function reached(plan: Plan): Array<string> {
  const entered = new Set<string>()
  const rows = new Map(plan.initial.map((row) => [row.id, row]))
  if (!plan.grouped) entered.add(states.ungrouped)
  const inspect = () => {
    for (const members of membersOf(plan.grouped, rows).values()) {
      const tokens = members.map(({ v }) => v)
      const places = tokens.map(placeOf)
      const numeric = tokens.filter((_, i) => places[i]?.cls === 0)
      if (numeric.length > 0 && places.some((place) => place?.cls === 1))
        entered.add(states.numericAndText)
      if (
        numeric.some((a) =>
          numeric.some(
            (b) =>
              a.kind !== b.kind &&
              comparePlaces(placeOf(a)!, placeOf(b)!) === 0,
          ),
        )
      )
        entered.add(states.numericTie)
      if (
        numeric.some(({ kind }) => kind === `nan` || kind === `invalid date`) &&
        numeric.some(({ kind }) => kind !== `nan` && kind !== `invalid date`)
      )
        entered.add(states.nonFinite)
      const nullish = tokens.filter(isNullish).length
      if (nullish > 0 && nullish < tokens.length) entered.add(states.nullBeside)
      if (nullish === tokens.length) entered.add(states.allNullish)
      const totalNullish = members.filter(({ w }) => isNullish(w)).length
      if (totalNullish > 0 && totalNullish < members.length)
        entered.add(states.totalNullBeside)
      if (totalNullish === members.length) entered.add(states.totalAllNullish)
      const encodings = members.flatMap(({ v, w }) => [
        ...(isNullish(v) ? [] : [`v ${encodeToken(v)}`]),
        ...(isNullish(w) ? [] : [`w ${encodeToken(w)}`]),
      ])
      if (new Set(encodings).size < encodings.length) entered.add(states.twins)
    }
  }
  inspect()
  for (const transaction of plan.transactions) {
    if (transaction.length > 1) entered.add(states.severalWrites)
    const before = groupsOf(plan.grouped, rows)
    for (const step of transaction) apply(rows, step)
    const after = groupsOf(plan.grouped, rows)
    for (const [key, group] of Object.entries(after) as Array<
      [GroupKey, GroupExpectation]
    >) {
      const prior = before[key]
      if (prior === undefined) continue
      if (
        String(prior.lo) !== String(group.lo) ||
        String(prior.hi) !== String(group.hi)
      )
        entered.add(states.extremeChanges)
      if (prior.lo !== null && group.lo === null)
        entered.add(states.becomesNull)
    }
    inspect()
  }
  return [...entered]
}

// Constructed histories put a known pair into group y of a grouped query and
// move every generated row into group x, so the pair decides group y whatever
// the base holds. Each keeps the base's steps and commits, within the
// grammar's bounds.
const string = (text: string): Token => ({
  kind: `string`,
  n: strings.indexOf(text) - 2,
})
const number = (n: number): Token => ({ kind: `number`, n })
const date = (n: number): Token => ({ kind: `date`, n })
const nullToken: Token = { kind: `null`, n: 0 }
const undefinedToken: Token = { kind: `undefined`, n: 0 }
type Pair = [{ v: Token; w: Token }, { v: Token; w: Token }]
const pairIntoY =
  (pair: Pair) =>
  (base: History): History => ({
    grouped: true,
    rows: [
      { group: `y` as const, ...pair[0] },
      { group: `y` as const, ...pair[1] },
      ...base.rows.map((row): RowInput => ({ ...row, group: `x` })),
    ].slice(0, maxRows),
    steps: base.steps.map((step): StepInput => ({ ...step, group: `x` })),
  })
// A pair whose `w` values are the numbers 1 and 3, for histories that
// concern `v`.
const extremesPair = (a: Token, b: Token): Pair => [
  { v: a, w: number(1) },
  { v: b, w: number(3) },
]
// The pair is rows r0 and r1, so a first step that picks 0 or 1 acts on it
// before the base's own steps run.
const withFirstStep =
  (pair: Pair, first: (base: History) => StepInput) =>
  (base: History): History => {
    const built = pairIntoY(pair)(base)
    return {
      ...built,
      steps: [first(base), ...built.steps].slice(0, maxSteps),
    }
  }
const deleteStep = (pick: number): StepInput => ({
  op: `delete`,
  pick,
  commit: true,
  group: `x`,
  v: nullToken,
  w: nullToken,
})

const constructed = [
  {
    name: `a number and a string`,
    enters: [states.numericAndText],
    build: pairIntoY(extremesPair(number(1), string(`a`))),
  },
  {
    name: `a number and numeric text`,
    enters: [states.numericAndText],
    build: pairIntoY(extremesPair(number(1), string(`10`))),
  },
  {
    name: `a number and a bigint that tie`,
    enters: [states.numericTie],
    build: pairIntoY(extremesPair(number(2), { kind: `bigint`, n: 2 })),
  },
  {
    name: `NaN beside a number`,
    enters: [states.nonFinite],
    build: pairIntoY([
      { v: { kind: `nan`, n: 0 }, w: { kind: `nan`, n: 0 } },
      { v: number(1), w: number(1) },
    ]),
  },
  {
    name: `null beside a number`,
    enters: [states.nullBeside, states.totalNullBeside],
    build: pairIntoY([
      { v: nullToken, w: nullToken },
      { v: number(2), w: number(2) },
    ]),
  },
  {
    name: `null and undefined`,
    enters: [states.allNullish, states.totalAllNullish],
    build: pairIntoY([
      { v: nullToken, w: nullToken },
      { v: undefinedToken, w: undefinedToken },
    ]),
  },
  {
    // Deleting r1 removes the group's maximum, and the 3 from its sum.
    name: `the maximum leaves its group`,
    enters: [states.extremeChanges],
    build: withFirstStep(extremesPair(number(1), number(3)), () =>
      deleteStep(1),
    ),
  },
  {
    // Deleting r0 leaves only a null in group y.
    name: `the last value leaves its group`,
    enters: [states.becomesNull],
    build: withFirstStep(
      [
        { v: number(1), w: number(1) },
        { v: nullToken, w: nullToken },
      ],
      () => deleteStep(0),
    ),
  },
  {
    // Two equal Dates and two equal sum inputs in group y; the base decides
    // which of the two rows a delete removes, so a stale exact input or a
    // lost multiplicity shows whichever row arrived first.
    name: `two equal values and one leaves`,
    enters: [states.twins],
    build: withFirstStep(
      [
        { v: date(5), w: number(2) },
        { v: date(5), w: number(2) },
      ],
      (base) => deleteStep(base.rows.length % 2),
    ),
  },
  {
    name: `a query without groupBy`,
    enters: [states.ungrouped],
    build: (base: History): History => ({ ...base, grouped: false }),
  },
  {
    // An insert into group y and a delete of its maximum (r1) commit
    // together, before the base's own steps.
    name: `several writes in one transaction`,
    enters: [states.severalWrites],
    build: (base: History): History => {
      const built = pairIntoY(extremesPair(number(1), number(3)))(base)
      const insert: StepInput = {
        op: `insert`,
        pick: 0,
        commit: false,
        group: `y`,
        v: number(2),
        w: number(2),
      }
      return {
        ...built,
        steps: [insert, deleteStep(1), ...built.steps].slice(0, maxSteps),
      }
    },
  },
]

// Fixed regressions: the groups that relational comparison and a null read
// as 0 got wrong.
const fixedRows = (
  grouped: boolean,
  name: string,
  values: Array<Token>,
  totals: Array<Token>,
) => ({
  name,
  history: {
    grouped,
    rows: values.map((v, index) => ({
      group: `x` as const,
      v,
      w: totals[index] ?? nullToken,
    })),
    steps: [],
  },
})
const fixed = [
  fixedRows(
    true,
    `numeric text after a number`,
    [string(`a`), number(1), string(`10`)],
    [],
  ),
  fixedRows(
    true,
    `a string after a boolean`,
    [{ kind: `boolean`, n: 1 }, string(`a`)],
    [],
  ),
  fixedRows(
    true,
    `NaN arriving last`,
    [number(2), number(1), { kind: `nan`, n: 0 }],
    [number(2), number(1), { kind: `nan`, n: 0 }],
  ),
  fixedRows(
    true,
    `a string after a Date`,
    [date(5), number(3), string(`B`)],
    [],
  ),
  fixedRows(
    true,
    `null and undefined before a number`,
    [nullToken, undefinedToken, number(2)],
    [nullToken, undefinedToken, number(4)],
  ),
  // The November 11 trace from the Supabase server-aggregate oracle.
  fixedRows(
    false,
    `text beside nulls without groupBy`,
    [string(`a`), nullToken, nullToken],
    [],
  ),
]

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

type SourceRow = { id: string; g: Group; v: unknown; w: unknown }
const ends = [`lo`, `hi`, `count`, `sum`, `avg`] as const
type End = (typeof ends)[number]
type Published = { group: GroupKey } & Record<End, string>
// What the driver records at a checkpoint: the published rows, or the error
// that production threw there.
type Observed = { rows: Array<Published> } | { error: string }

let collectionSerial = 0

// The checkpoints are after preload and after each committed sync
// transaction: the live query publishes each commit before `commit` returns
// for a mock sync source. Each observation is the published rows, sorted by
// group, with their values encoded. A Date `min` or `max` that is no value
// of a row in its group carries `outsideMark`. An error ends the history at
// the checkpoint where it was thrown.
async function driver(
  plan: Plan,
  observe: (checkpoint: string, value: Observed) => void,
): Promise<void> {
  // Each Date the driver writes, by the row it belongs to, and each row as
  // last written, which a delete in the same transaction reads before the
  // source has it.
  const ownerOf = new Map<object, string>()
  const written = new Map<string, SourceRow>()
  const sourceRow = (row: PlanRow): SourceRow => {
    const values = { v: valueOf(row.v), w: valueOf(row.w) }
    for (const value of Object.values(values))
      if (value instanceof Date) ownerOf.set(value, row.id)
    const source = { id: row.id, g: row.group, ...values }
    written.set(row.id, source)
    return source
  }
  const groupOf = (id: string): GroupKey | undefined => {
    const row = written.get(id)
    return row && groupKeyOf(plan.grouped, { group: row.g })
  }
  const options = mockSyncCollectionOptions<SourceRow>({
    id: `aggregate-values-${collectionSerial++}`,
    getKey: (row) => row.id,
    initialData: plan.initial.map(sourceRow),
    autoIndex: `off`,
  })
  const source = createCollection(options)
  const query = () =>
    createLiveQueryCollection((q) => {
      const from = q.from({ row: source })
      return plan.grouped
        ? from
            .groupBy(({ row }) => row.g)
            .select(({ row }) => ({
              group: row.g,
              lo: min(row.v as never),
              hi: max(row.v as never),
              count: count(row.v as never),
              sum: sum(row.w as never),
              avg: avg(row.w as never),
            }))
        : from.select(({ row }) => ({
            lo: min(row.v as never),
            hi: max(row.v as never),
            count: count(row.v as never),
            sum: sum(row.w as never),
            avg: avg(row.w as never),
          }))
    })
  let live: ReturnType<typeof query> | undefined
  const encodeEnd = (group: GroupKey, end: End, value: unknown): string => {
    const encoded = encodeValue(value)
    if ((end === `lo` || end === `hi`) && value instanceof Date) {
      const owner = ownerOf.get(value)
      if (owner === undefined || groupOf(owner) !== group)
        return encoded + outsideMark
    }
    return encoded
  }
  const published = (rows: Iterable<unknown>): Observed => ({
    rows: [...rows]
      .map((row) => {
        const values = row as { group?: Group } & Record<End, unknown>
        const group: GroupKey = values.group ?? `all`
        return {
          group,
          ...Object.fromEntries(
            ends.map((end) => [end, encodeEnd(group, end, values[end])]),
          ),
        } as Published
      })
      .sort((a, b) => (a.group < b.group ? -1 : 1)),
  })
  await withOracleCleanup(async () => {
    // Building the query is part of the preload checkpoint: the compiler
    // builds the aggregates there.
    let checkpoint = `preload`
    try {
      const view = (live = query())
      await view.preload()
      observe(checkpoint, published(view.values()))
      for (const [index, transaction] of plan.transactions.entries()) {
        checkpoint = `commit ${index + 1}`
        options.utils.begin()
        for (const step of transaction) {
          if (step.op === `delete`) {
            options.utils.write({
              type: `delete`,
              value: written.get(step.id)!,
            })
            written.delete(step.id)
          } else {
            options.utils.write({ type: step.op, value: sourceRow(step.row) })
          }
        }
        options.utils.commit()
        observe(checkpoint, published(view.values()))
      }
    } catch (error) {
      observe(checkpoint, {
        error:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
      })
    }
  }, [() => live?.cleanup(), () => source.cleanup()])
}

// ---------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------

type Law = `extreme order` | `totals` | `null group`

// The values a law owes for one group: each judged end and its allowed
// encodings. A group the law does not cover owes nothing here.
function owedBy(
  law: Law,
  group: GroupExpectation,
): Array<[End, Array<string>]> {
  const empty = [`undefined`]
  switch (law) {
    case `extreme order`:
      return group.lo === null || group.hi === null
        ? []
        : [
            [`lo`, group.lo],
            [`hi`, group.hi],
          ]
    case `totals`:
      return [
        [`count`, [group.count]],
        ...(group.sum === null || group.avg === null
          ? []
          : ([
              [`sum`, [group.sum]],
              [`avg`, [group.avg]],
            ] as Array<[End, Array<string>]>)),
      ]
    case `null group`:
      return [
        ...(group.lo === null
          ? ([
              [`lo`, empty],
              [`hi`, empty],
            ] as Array<[End, Array<string>]>)
          : []),
        ...(group.sum === null
          ? ([
              [`sum`, empty],
              [`avg`, empty],
            ] as Array<[End, Array<string>]>)
          : []),
      ]
  }
}

const names: Record<End, string> = {
  lo: `min`,
  hi: `max`,
  count: `count`,
  sum: `sum`,
  avg: `avg`,
}

// The check judges one law at every checkpoint: production did not throw,
// the published groups are the nonempty groups, and each value the law owes
// is in its allowed set.
function checkFor(law: Law) {
  return (
    _plan: Plan,
    trace: ReadonlyArray<Observation>,
    expected: Expected,
  ): Verdict => {
    for (const { checkpoint, groups } of expected) {
      const observation = trace.find((o) => o.checkpoint === checkpoint)
      if (observation === undefined)
        return violation(checkpoint, `the checkpoint was not observed`, law)
      const observed = observation.value as Observed
      if (`error` in observed)
        return violation(checkpoint, `production threw ${observed.error}`, law)
      const owed = Object.keys(groups).sort()
      const seen = observed.rows.map(({ group }) => group)
      if (seen.join() !== owed.join())
        return violation(checkpoint, `the published groups differ`, law, {
          actual: seen,
          expected: owed,
        })
      for (const row of observed.rows) {
        for (const [end, allowed] of owedBy(law, groups[row.group]!)) {
          if (!allowed.includes(row[end]))
            return violation(
              checkpoint,
              `group ${row.group} published ${names[end]} ${row[end]}`,
              law,
              { actual: row[end], expected: allowed },
            )
        }
      }
    }
    return pass
  }
}

// A calibration replaces one published value of group y at a checkpoint.
const replaceInY =
  (end: End, wrong: string, at = `preload`) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.map((observation) => {
      const observed = observation.value as Observed
      return observation.checkpoint === at && `rows` in observed
        ? {
            ...observation,
            value: {
              rows: observed.rows.map((row) =>
                row.group === `y` ? { ...row, [end]: wrong } : row,
              ),
            },
          }
        : observation
    })

// The laws share the histories, so each declares every state: a history that
// changes one law's answer is a nearby case for the others.
const histories = {
  arbitrary: arbitraryHistory,
  states: Object.values(states),
  runs: 40,
  fixedSeeds: [20_261_221],
  constructed,
  fixed,
}

const shape = `One select of min, max and count over v and sum and avg over w, with or without groupBy`
const valuesLimit = `v draws numbers, bigints, booleans, valid and invalid Dates, NaN and six strings below U+10000, and w numbers, bigints, booleans and NaN, each beside null and undefined, with integers from -2 to 5; this is the runtime's domain, wider than the public types. Arrays, binary values, plain objects, Temporal values, symbols, text or Dates in sum and avg, and includes are not generated. A Date result may be an earlier, equal instance of a row still in the group.`

oracleProperty({
  id: `aggregate.extreme-order`,
  law: {
    statement: `For every group of a live query that holds a non-null value, after preload and after each committed sync transaction, min(v) is one of the group's non-null values that no other sorts before, and max(v) one that no other sorts after, in the sorting law's ascending order with strings in UTF-16 code-unit order; values that tie in that order are equally correct, and an object result is a value of a row in the group.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: min and max follow SQLite ("The min() aggregate function returns the minimum non-NULL value", sqlite.org/lang_aggfunc.html) and use the core order of docs/guides/sorting.md, "Comparing values" and "Mixed kinds in local queries".`,
    limits: `${shape}. ${valuesLimit}`,
  },
  owns: [
    `src/query/compiler/group-by.ts#getAggregateFunction`,
    `src/query/compiler/group-by.ts#addAggregate`,
    `src/query/builder/functions.ts#count`,
    `src/query/builder/functions.ts#sum`,
    `src/query/builder/functions.ts#avg`,
    `src/query/builder/functions.ts#min`,
    `src/query/builder/functions.ts#max`,
  ],
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkFor(`extreme order`),
  calibrations: [
    {
      name: `max ignores a string beside a number`,
      law: `extreme order`,
      history: { constructed: `a number and a string` },
      corrupt: replaceInY(`hi`, `number 1`),
    },
    {
      name: `min converts numeric text`,
      law: `extreme order`,
      history: { constructed: `a number and numeric text` },
      corrupt: replaceInY(`lo`, `string "10"`),
    },
    {
      name: `max stops before NaN`,
      law: `extreme order`,
      history: { constructed: `NaN beside a number` },
      corrupt: replaceInY(`hi`, `number 1`),
    },
    {
      name: `min counts null as zero`,
      law: `extreme order`,
      history: { constructed: `null beside a number` },
      corrupt: replaceInY(`lo`, `number 0`),
    },
    {
      name: `max keeps a deleted row's Date`,
      law: `extreme order`,
      history: { constructed: `two equal values and one leaves` },
      corrupt: replaceInY(`hi`, `date 5${outsideMark}`, `commit 1`),
    },
  ],
})

oracleProperty({
  id: `aggregate.totals`,
  law: {
    statement: `For every group of a live query, after preload and after each committed sync transaction, count(v) is the number of the group's rows whose v is neither null nor undefined; and when the group holds a non-null w, sum(w) is the sum of its non-null w values as numbers (a boolean as 0 or 1, a bigint by value) and avg(w) that sum divided by their number.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: sum, avg and count follow SQL's null rules. docs/guides/live-queries.md, "count(value)": "Count non-null values"; SQLite: "The avg() function returns the average value of all non-NULL X within a group" (sqlite.org/lang_aggfunc.html).`,
    limits: `${shape}. ${valuesLimit} Whether sum and avg convert text is an open question.`,
  },
  owns: [
    `src/query/compiler/group-by.ts#getAggregateFunction`,
    `src/query/compiler/group-by.ts#addAggregate`,
    `src/query/builder/functions.ts#count`,
    `src/query/builder/functions.ts#sum`,
    `src/query/builder/functions.ts#avg`,
    `src/query/builder/functions.ts#min`,
    `src/query/builder/functions.ts#max`,
  ],
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkFor(`totals`),
  calibrations: [
    {
      name: `avg counts null as zero`,
      law: `totals`,
      history: { constructed: `null beside a number` },
      corrupt: replaceInY(`avg`, `number 1`),
    },
    {
      name: `count counts null`,
      law: `totals`,
      history: { constructed: `null beside a number` },
      corrupt: replaceInY(`count`, `number 2`),
    },
    {
      name: `sum loses a row`,
      law: `totals`,
      history: { constructed: `the maximum leaves its group` },
      corrupt: replaceInY(`sum`, `number 1`),
    },
    {
      name: `sum drops a merged multiplicity`,
      law: `totals`,
      history: { constructed: `two equal values and one leaves` },
      corrupt: replaceInY(`sum`, `number 2`),
    },
  ],
})

oracleProperty({
  id: `aggregate.null-group`,
  law: {
    statement: `For every group of a live query, after preload and after each committed sync transaction, min(v) and max(v) are undefined when every v of the group is null or undefined, and sum(w) and avg(w) are undefined when every w of the group is.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: the aggregates follow SQL, whose min(), max(), sum() and avg() return NULL when a group has no non-NULL value (sqlite.org/lang_aggfunc.html; PostgreSQL agrees), and TanStack DB publishes that as undefined.`,
    limits: `${shape}. ${valuesLimit}`,
  },
  owns: [
    `src/query/compiler/group-by.ts#getAggregateFunction`,
    `src/query/compiler/group-by.ts#addAggregate`,
    `src/query/builder/functions.ts#count`,
    `src/query/builder/functions.ts#sum`,
    `src/query/builder/functions.ts#avg`,
    `src/query/builder/functions.ts#min`,
    `src/query/builder/functions.ts#max`,
  ],
  histories,
  resolve,
  model,
  reached,
  driver,
  check: checkFor(`null group`),
  calibrations: [
    {
      name: `a null group publishes zero`,
      law: `null group`,
      history: { constructed: `null and undefined` },
      corrupt: replaceInY(`lo`, `number 0`),
    },
    {
      name: `a null group publishes null`,
      law: `null group`,
      history: { constructed: `null and undefined` },
      corrupt: replaceInY(`hi`, `null`),
    },
    {
      name: `a null sum publishes zero`,
      law: `null group`,
      history: { constructed: `null and undefined` },
      corrupt: replaceInY(`sum`, `number 0`),
    },
  ],
})
