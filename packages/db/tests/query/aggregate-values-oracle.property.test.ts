/**
 * This oracle owns the values that the five aggregates (`min`, `max`,
 * `count`, `sum` and `avg`) publish for each group of a grouped live query,
 * checked on the live query's rows after preload and after each committed
 * sync transaction. It owns the aggregate functions that the group-by
 * compiler builds (`getAggregateFunction`).
 *
 * ```ts
 * q.from({ r }).groupBy(({ r }) => r.g).select(({ r }) => ({
 *   lo: min(r.v), hi: max(r.v), count: count(r.v), sum: sum(r.w), avg: avg(r.w),
 * }))
 * // v [1, 'a', '10']: lo 1, hi 'a' (numbers sort before strings)
 * // v [null, undefined, 2]: lo 2, hi 2, count 1 (null and undefined are skipped)
 * // v [2, 2n, 1]: hi 2 or 2n (values that tie in the order)
 * // w [null, 2, 4]: sum 6, avg 3 (avg divides by the two non-null values)
 * // v and w all null or undefined: lo, hi, sum and avg nullish; count 0
 * ```
 *
 * Why is `max(true, 0.5, 'a')` the string, and `avg(null, 2)` 2? An extreme
 * found with `<` depends on the values' kinds and on the order in which the
 * rows arrive: `'10' < 1` compares 10 with 1, `'a' < 1` is false either way
 * round, and NaN is less than nothing. A total that reads null as 0 counts the
 * null row, so the average halves.
 *
 * SQL decides both. Every aggregate skips null and undefined, and a group with
 * no other value gives null (SQLite, sqlite.org/lang_aggfunc.html: "the
 * minimum non-NULL value", "the average value of all non-NULL X", and NULL
 * when there is none). The order for `min` and `max` is the sorting law's
 * ascending order (docs/guides/sorting.md, "Comparing values" and "Mixed kinds
 * in local queries"): numbers, bigints, booleans (0 and 1) and Dates (their
 * timestamps) form one numeric class ordered by value, with NaN and invalid
 * Dates tied after every other member; strings follow the numeric class and
 * compare by code unit, SQLite's default `BINARY` collation, because an
 * aggregate has no collation option. `sum` and `avg` read a boolean as 0 or 1
 * and a bigint by value, as SQLite reads its integers.
 *
 * - Extreme order: for every group that holds a non-null `v`, `min` is one of
 *   the group's non-null values that no other sorts before, and `max` one
 *   that no other sorts after. Values that tie in the order, such as 2 and
 *   2n, are equally correct.
 * - Totals: for every group, `count` is the number of its rows whose `v` is
 *   neither null nor undefined. For every group that holds a non-null `w`,
 *   `sum` is the sum of those values as numbers and `avg` that sum divided by
 *   their number.
 * - Null group: for every group whose `v` values are all null or undefined,
 *   `min` and `max` are null or undefined; for every group whose `w` values
 *   are, `sum` and `avg` are.
 *
 * Every value in the grammar is legal input, so a checkpoint where
 * production throws violates the law being checked.
 *
 * Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: `min` and
 * `max` follow SQLite and use the core order; `sum`, `avg` and `count` follow
 * SQL's null rules; whether `sum` and `avg` convert text is an open question.
 *
 * The model reads only the plan: each value is a token (a kind and an
 * integer), and the model ranks and adds tokens without building a value or
 * calling production. It predicts, at each checkpoint, each group's allowed
 * `min` and `max` and its exact `count`, `sum` and `avg`. Histories put rows
 * in two groups and then insert, update, or delete rows, so an extreme or a
 * null can leave its group. The driver runs a real Collection and live query
 * and records each published row with its values encoded as tokens.
 *
 * Limits: one aggregate query shape (`groupBy` with the five aggregates over
 * two fields). `v` holds no arrays, binary values, plain objects, Temporal
 * values or symbols. `w` holds only numbers, bigints, booleans, NaN, null and
 * undefined: text and Dates in `sum` and `avg` are open questions, and the
 * integers from -2 to 5 keep every sum exact, so a bigint beyond 2^53 is not
 * tried. Ungrouped aggregates and aggregates inside includes are not
 * generated, and null and undefined results are not told apart.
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
type StepInput = { op: `insert` | `update` | `delete`; pick: number } & RowInput
type History = { rows: Array<RowInput>; steps: Array<StepInput> }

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

const arbitraryHistory: fc.Arbitrary<History> = fc.record({
  rows: fc.array(fc.record(arbitraryRow), {
    minLength: 1,
    maxLength: maxRows,
  }),
  steps: fc.array(
    fc.record({
      op: fc.constantFrom(`insert` as const, `update` as const, `delete` as const),
      pick: fc.nat({ max: 7 }),
      ...arbitraryRow,
    }),
    { maxLength: maxSteps },
  ),
})

type PlanRow = { id: string; group: Group; v: Token; w: Token }
type PlanStep =
  | { op: `insert` | `update`; row: PlanRow }
  | { op: `delete`; id: string }
type Plan = { initial: Array<PlanRow>; steps: Array<PlanStep> }

// Each step acts on a row that exists: an update or delete picks among the
// present rows, and an insert takes the next unused id. A step with no row to
// act on becomes an insert, so every resolved step changes the source.
function resolve(history: History): Plan {
  const initial = history.rows.map(({ group, v, w }, index) => ({
    id: `r${index}`,
    group,
    v,
    w,
  }))
  const present = initial.map(({ id }) => id)
  let nextId = initial.length
  const steps = history.steps.map(({ op, pick, group, v, w }): PlanStep => {
    if (op === `insert` || present.length === 0) {
      const id = `r${nextId++}`
      present.push(id)
      return { op: `insert`, row: { id, group, v, w } }
    }
    const id = present[pick % present.length]!
    if (op === `delete`) {
      present.splice(present.indexOf(id), 1)
      return { op: `delete`, id }
    }
    return { op: `update`, row: { id, group, v, w } }
  })
  return { initial, steps }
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
// strings. Null and undefined share one encoding: the laws do not tell them
// apart.
function encodeValue(value: unknown): string {
  if (value === null || value === undefined) return `nullish`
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
type Place =
  | { cls: 0; value: number }
  | { cls: 1; text: string }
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
type Expected = Array<{
  checkpoint: string
  groups: Partial<Record<Group, GroupExpectation>>
}>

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
  rows: ReadonlyMap<string, PlanRow>,
): Map<Group, Array<PlanRow>> {
  const members = new Map<Group, Array<PlanRow>>()
  for (const row of rows.values())
    members.set(row.group, [...(members.get(row.group) ?? []), row])
  return members
}

function groupsOf(
  rows: ReadonlyMap<string, PlanRow>,
): Partial<Record<Group, GroupExpectation>> {
  return Object.fromEntries(
    [...membersOf(rows)].map(([group, members]) => [
      group,
      expectGroup(members),
    ]),
  )
}

// Replays the plan on plain rows and predicts every checkpoint.
function model(plan: Plan): Expected {
  const rows = new Map(plan.initial.map((row) => [row.id, row]))
  const expected: Expected = [{ checkpoint: `preload`, groups: groupsOf(rows) }]
  for (const [index, step] of plan.steps.entries()) {
    if (step.op === `delete`) rows.delete(step.id)
    else rows.set(step.row.id, step.row)
    expected.push({ checkpoint: `step ${index + 1}`, groups: groupsOf(rows) })
  }
  return expected
}

// ---------------------------------------------------------------------------
// Declared states
// ---------------------------------------------------------------------------

/**
 * The states where a wrong order or a wrong skip rule changes the answer.
 * Each is a predicate over the plan; a value leaving its group is judged on
 * the model's state before the step.
 */
const states = {
  numericAndText: `a group holds a numeric value and a string`,
  numericTie: `a group holds unlike numeric kinds that tie`,
  nonFinite: `a group holds NaN or an invalid Date beside a number`,
  nullBeside: `a group holds null or undefined beside a value`,
  allNullish: `a group holds only null or undefined`,
  totalNullBeside: `a group's sum input holds null or undefined beside a number`,
  totalAllNullish: `a group's sum input holds only null or undefined`,
  extremeLeaves: `a step removes or changes a group's extreme`,
} as const

function reached(plan: Plan): Array<string> {
  const entered = new Set<string>()
  const rows = new Map(plan.initial.map((row) => [row.id, row]))
  const inspect = () => {
    for (const members of membersOf(rows).values()) {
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
      if (nullish > 0 && nullish < tokens.length)
        entered.add(states.nullBeside)
      if (nullish === tokens.length) entered.add(states.allNullish)
      const totalNullish = members.filter(({ w }) => isNullish(w)).length
      if (totalNullish > 0 && totalNullish < members.length)
        entered.add(states.totalNullBeside)
      if (totalNullish === members.length) entered.add(states.totalAllNullish)
    }
  }
  inspect()
  for (const step of plan.steps) {
    const id = step.op === `delete` ? step.id : step.row.id
    const before = rows.get(id)
    if (before !== undefined) {
      const group = groupsOf(rows)[before.group]
      const encoded = encodeToken(before.v)
      if (group?.lo?.includes(encoded) || group?.hi?.includes(encoded))
        entered.add(states.extremeLeaves)
    }
    if (step.op === `delete`) rows.delete(step.id)
    else rows.set(step.row.id, step.row)
    inspect()
  }
  return [...entered]
}

// Constructed histories put a known pair into group y and move every
// generated row into group x, so the pair decides group y whatever the base
// holds. Each keeps the base's steps, within the grammar's bounds.
const string = (text: string): Token => ({
  kind: `string`,
  n: strings.indexOf(text) - 2,
})
const number = (n: number): Token => ({ kind: `number`, n })
const nullToken: Token = { kind: `null`, n: 0 }
const undefinedToken: Token = { kind: `undefined`, n: 0 }
type Pair = [{ v: Token; w: Token }, { v: Token; w: Token }]
const pairIntoY =
  (pair: Pair) =>
  (base: History): History => ({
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
    // The pair is rows r0 and r1, so a delete that picks 1 removes the
    // group's maximum, and the 3 from its sum, before the base's own steps
    // run.
    name: `the maximum leaves its group`,
    enters: [states.extremeLeaves],
    build: (base: History): History => {
      const built = pairIntoY(extremesPair(number(1), number(3)))(base)
      const leave: StepInput = {
        op: `delete`,
        pick: 1,
        group: `x`,
        v: nullToken,
        w: nullToken,
      }
      return {
        rows: built.rows,
        steps: [leave, ...built.steps].slice(0, maxSteps),
      }
    },
  },
]

// Fixed regressions: the groups that relational comparison and a null read
// as 0 got wrong.
const fixedGroup = (name: string, values: Array<Token>, totals: Array<Token>) => ({
  name,
  history: {
    rows: values.map((v, index) => ({
      group: `x` as const,
      v,
      w: totals[index] ?? nullToken,
    })),
    steps: [],
  },
})
const fixed = [
  fixedGroup(`numeric text after a number`, [string(`a`), number(1), string(`10`)], []),
  fixedGroup(`a string after a boolean`, [{ kind: `boolean`, n: 1 }, string(`a`)], []),
  fixedGroup(
    `NaN arriving last`,
    [number(2), number(1), { kind: `nan`, n: 0 }],
    [number(2), number(1), { kind: `nan`, n: 0 }],
  ),
  fixedGroup(`a string after a Date`, [{ kind: `date`, n: 5 }, number(3), string(`B`)], []),
  fixedGroup(
    `null and undefined before a number`,
    [nullToken, undefinedToken, number(2)],
    [nullToken, undefinedToken, number(4)],
  ),
]

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

type SourceRow = { id: string; g: Group; v: unknown; w: unknown }
const ends = [`lo`, `hi`, `count`, `sum`, `avg`] as const
type End = (typeof ends)[number]
type Published = { group: Group } & Record<End, string>
// What the driver records at a checkpoint: the published rows, or the error
// that production threw there.
type Observed = { rows: Array<Published> } | { error: string }

const sourceRow = ({ id, group, v, w }: PlanRow): SourceRow => ({
  id,
  g: group,
  v: valueOf(v),
  w: valueOf(w),
})

let collectionSerial = 0

// The checkpoints are after preload and after each committed sync
// transaction: the live query publishes each commit before `commit` returns
// for a mock sync source. Each observation is the published rows, sorted by
// group, with their values encoded. An error ends the history at the
// checkpoint where it was thrown.
async function driver(
  plan: Plan,
  observe: (checkpoint: string, value: Observed) => void,
): Promise<void> {
  const options = mockSyncCollectionOptions<SourceRow>({
    id: `aggregate-values-${collectionSerial++}`,
    getKey: (row) => row.id,
    initialData: plan.initial.map(sourceRow),
    autoIndex: `off`,
  })
  const source = createCollection(options)
  const query = () =>
    createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .groupBy(({ row }) => row.g)
        .select(({ row }) => ({
          group: row.g,
          lo: min(row.v as never),
          hi: max(row.v as never),
          count: count(row.v as never),
          sum: sum(row.w as never),
          avg: avg(row.w as never),
        })),
    )
  let live: ReturnType<typeof query> | undefined
  const published = (rows: Iterable<unknown>): Observed => ({
    rows: [...rows]
      .map((row) => {
        const values = row as { group: Group } & Record<End, unknown>
        return {
          group: values.group,
          ...Object.fromEntries(ends.map((end) => [end, encodeValue(values[end])])),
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
      for (const [index, step] of plan.steps.entries()) {
        checkpoint = `step ${index + 1}`
        options.utils.begin()
        if (step.op === `delete`) {
          const row = [...source.values()].find(({ id }) => id === step.id)!
          options.utils.write({ type: `delete`, value: row })
        } else {
          options.utils.write({ type: step.op, value: sourceRow(step.row) })
        }
        options.utils.commit()
        observe(checkpoint, published(view.values()))
      }
    } catch (error) {
      observe(checkpoint, {
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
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
function owedBy(law: Law, group: GroupExpectation): Array<[End, Array<string>]> {
  const nullish = [`nullish`]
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
              [`lo`, nullish],
              [`hi`, nullish],
            ] as Array<[End, Array<string>]>)
          : []),
        ...(group.sum === null
          ? ([
              [`sum`, nullish],
              [`avg`, nullish],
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

// A calibration replaces one published value of group y at preload.
const replaceInY =
  (end: End, wrong: string) =>
  (trace: ReadonlyArray<Observation>) =>
    trace.map((observation) => {
      const observed = observation.value as Observed
      return observation.checkpoint === `preload` && `rows` in observed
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

const shape = `One groupBy query selecting min, max and count over v and sum and avg over w`
const valuesLimit = `v draws numbers, bigints, booleans, valid and invalid Dates, NaN and six strings, and w numbers, bigints, booleans and NaN, each beside null and undefined, with integers from -2 to 5. Arrays, binary values, plain objects, Temporal values, symbols, text or Dates in sum and avg, ungrouped aggregates and includes are not generated.`

oracleProperty({
  id: `aggregate.extreme-order`,
  law: {
    statement: `For every group of a grouped live query that holds a non-null value, after preload and after each committed sync transaction, min(v) is one of the group's non-null values that no other sorts before, and max(v) one that no other sorts after, in the sorting law's ascending order with strings in code-unit order; values that tie in that order are equally correct.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: min and max follow SQLite ("The min() aggregate function returns the minimum non-NULL value", sqlite.org/lang_aggfunc.html) and use the core order of docs/guides/sorting.md, "Comparing values" and "Mixed kinds in local queries".`,
    limits: `${shape}. ${valuesLimit}`,
  },
  owns: [`src/query/compiler/group-by.ts#getAggregateFunction`],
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
  ],
})

oracleProperty({
  id: `aggregate.totals`,
  law: {
    statement: `For every group of a grouped live query, after preload and after each committed sync transaction, count(v) is the number of the group's rows whose v is neither null nor undefined; and when the group holds a non-null w, sum(w) is the sum of its non-null w values as numbers (a boolean as 0 or 1, a bigint by value) and avg(w) that sum divided by their number.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: sum, avg and count follow SQL's null rules. docs/guides/live-queries.md, "count(value)": "Count non-null values"; SQLite: "The avg() function returns the average value of all non-NULL X within a group" (sqlite.org/lang_aggfunc.html).`,
    limits: `${shape}. ${valuesLimit} Whether sum and avg convert text is an open question.`,
  },
  owns: [`src/query/compiler/group-by.ts#getAggregateFunction`],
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
  ],
})

oracleProperty({
  id: `aggregate.null-group`,
  law: {
    statement: `For every group of a grouped live query, after preload and after each committed sync transaction, min(v) and max(v) are null or undefined when every v of the group is null or undefined, and sum(w) and avg(w) are null or undefined when every w of the group is.`,
    authority: `Decision by Kyle Mathews (GitHub KyleAMathews), 2026-12-21: the aggregates follow SQL, whose min(), max(), sum() and avg() return NULL when a group has no non-NULL value (sqlite.org/lang_aggfunc.html).`,
    limits: `${shape}. ${valuesLimit} Whether a null group publishes null or undefined is not distinguished.`,
  },
  owns: [`src/query/compiler/group-by.ts#getAggregateFunction`],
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
      name: `a null sum publishes zero`,
      law: `null group`,
      history: { constructed: `null and undefined` },
      corrupt: replaceInY(`sum`, `number 0`),
    },
  ],
})
