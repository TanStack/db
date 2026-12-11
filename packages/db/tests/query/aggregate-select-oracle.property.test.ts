import { describe, expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import {
  add,
  and,
  caseWhen,
  coalesce,
  concat,
  count,
  createLiveQueryCollection,
  eq,
  groupKeys,
  gt,
  inArray,
  include as includeWrap,
  materialize,
  max,
  min,
  sum,
  toArray,
  upper,
} from '../../src/query/index.js'
import { createCollection } from '../../src/collection/index.js'
import { BaseQueryBuilder } from '../../src/query/builder/index.js'
import { getQueryIR } from '../../src/query/builder/query-ir.js'
import {
  Aggregate,
  ConditionalSelect,
  Func,
  IncludesSubquery,
  PropRef,
  QueryRef,
  UnionAll,
  UnionFrom,
} from '../../src/query/ir.js'
import {
  AggregateFunctionNotInSelectError,
  GroupingOperatorRequiredError,
  IncludeOperatorRequiredError,
  NonAggregateExpressionNotInGroupByError,
} from '../../src/errors.js'
import {
  mockSyncCollectionOptions,
  stripVirtualProps,
  withOracleCleanup,
} from '../utils.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from '../oracle-assertion-adapter.js'
import type { InitialQueryBuilder } from '../../src/query/index.js'
import type { RefLeaf } from '../../src/query/builder/types.js'
import type { Observation } from '../oracle-config.js'

/**
 * # What does an aggregate query publish beside its aggregates?
 *
 * An aggregate query has one row per group. Without `groupBy` there is one
 * group: all source rows at the top level, or one group for each parent route
 * inside an include. With `groupBy(c.k)` there is one group per key, within
 * each route. A select value has a value for its group only when every part
 * of it outside an aggregate is constant within the group:
 *
 * - a literal;
 * - a group key (`c.k` in a grouped query);
 * - inside an include, a field of the parent row, which the route fixes.
 *
 * Any other field of the query's own source outside an aggregate has no single
 * value, so the query throws `NonAggregateExpressionNotInGroupByError` when it
 * compiles. That holds wherever the field appears: directly, inside a
 * function, in a conditional's condition or branch, or in a nested object. A
 * spread throws as well, because a route's parent context holds only the
 * parent fields the query names, and so does a nested include, which has one
 * Collection per row. Authority: maintainer decisions (2026-10-09) that such
 * queries throw rather than drop fields, and that literals and parent fields
 * are accepted with `groupBy` too; `ARCHITECTURE.md` states the law.
 *
 * The model evaluates a select shape over plain rows: each aggregate over the
 * group's source rows, each parent field from the parent's current row, each
 * literal as itself, `add` and `caseWhen(eq(...))` as arithmetic. A group with
 * no source rows publishes no row. The model never reads the compiler.
 *
 * The grammar generates a select object of one to three fields, each a tree of
 * depth at most two over literals, parent fields (include only), source fields,
 * and the aggregates `count`, `sum` and `max`, combined by `add` and
 * `caseWhen`. A field can also be a nested object of such expressions, or a
 * `caseWhen` whose branches are such objects (a conditional select). A shape
 * may spread the source or the parent row. Every shape
 * holds at least one aggregate. Each history runs the shape at the top level
 * and inside an include, then applies parent updates and source inserts,
 * updates and deletes. After each step the driver compares the published rows
 * with the model, or that compilation threw when the model says it must.
 *
 * Each history also chooses whether both queries group, by the ref `c.k`, by
 * the computed `upper(c.k)`, by `inArray(c.k, ['a', 'b'])`, by
 * `coalesce(c.d, new Date(5))` (one Date group) or by `add(c.v, NaN)` (one
 * NaN group). Each use builds its literals again, so a group key matches
 * only by value. The top-level query reads the comments directly or through
 * a unionAll, whose refs name fields of the union's rows rather than a source
 * alias. Every published top-level row keeps the select's field order. A shape may hold a nested include. The
 * raw field `c.k` is a group key only under `groupBy(c.k)`: under
 * `upper(c.k)` the keys `a` and `A` share a group. A shape may add a HAVING
 * condition, which follows the select rule and keeps only the groups for
 * which it holds. A HAVING aggregate reads the same aggregate selected as a
 * top-level field; one that no field selects throws
 * `AggregateFunctionNotInSelectError` (docs: "Having Clauses"). HAVING is
 * legal without `groupBy` whenever the select holds an aggregate, wrapped or
 * not. The include's source sometimes shadows the
 * parent alias; a parent ref captured from the outer scope still names the
 * parent row. A source update can change `k`, which moves the row to another
 * group and another parent's route. A
 * grouped history favours the group key over source fields, and conditions
 * can compare with key values, so a missing key changes the branch taken. Group order is not part of the law, so rows are
 * compared in a fixed order.
 *
 * A query also needs the operator code its select and grouping use. Group
 * keys passed to `groupBy` bare carry no grouping compiler, so a grouped
 * query with no aggregate anywhere, in its select, HAVING, or orderBy, throws
 * `GroupingOperatorRequiredError` unless it wraps its keys in `groupKeys()`;
 * any aggregate brings the compiler, and the query compiles all its
 * aggregates with it. A query builder in
 * a select value is a subquery only inside `include()`, `toArray()`, or
 * `materialize()`: a bare one throws `IncludeOperatorRequiredError` when the
 * select is built, as a field, inside a nested object, or in a conditional
 * branch. A wrapped include inside a nested object throws; a conditional
 * branch may be one, which the includes-collection oracle publishes. Authority: the
 * maintainer's decision in PR #2232 that these operators are opt-in and that
 * a missing operator throws. When several errors apply, the query throws one
 * of them; which one is not part of the law.
 *
 * Query IR built by hand must carry the same operator code: the grouping
 * compiler on each aggregate and on `groupKeys()` keys, and the include
 * runtime on each include. IR without it throws the coded error for the
 * missing operator when it compiles, on every path: a grouped query, one
 * implicit group, HAVING, and an include, unless another aggregate or
 * `groupKeys()` brings the grouping compiler. Authority: the changeset ("Code that
 * builds query IR by hand must supply the operator code") and AGENTS.md, which
 * requires a contract contradiction to fail at the boundary.
 *
 * Each history chooses whether a grouped query passes its keys bare, where a
 * nested include sits and how it is wrapped (`toArray()`, `include()`,
 * `materialize()`, or not at all), and, in three generated histories of six,
 * whether the driver strips one kind of operator code, the grouping compiler, the
 * include runtime, or the orderBy aggregate's compiler, from the IR it built before compiling it through
 * `new BaseQueryBuilder(ir)`. Stripping one kind at a time keeps a missing
 * include runtime from hiding behind a missing grouping compiler. A history
 * that strips the include runtime gives its include a child query that is
 * valid on its own, `count()` alone, so only the missing runtime can fail it.
 * Half the histories that strip the grouping compiler likewise give the
 * top-level query a select of `count()` alone, with an aggregate HAVING when
 * the generated shape has one. One history in four is such a forced
 * history: it strips the grouping compiler everywhere or from orderBy only,
 * with no grouping, one key, or two keys, to sample each compiler path. A
 * model error set of exactly
 * `groupingRequired` then witnesses each path, grouped, one implicit group,
 * and HAVING, where no other error can hide the missing compiler. The
 * property declares the states these laws need with `oracleProperty` and
 * fails when a campaign does not reach each of them.
 *
 * Both the top-level query and the include query may order their groups
 * with one or two `orderBy` calls, the first primary (docs: "Multiple Column
 * Ordering"). A term orders by an aggregate, ascending or descending, or by a
 * select field through `$selected` (docs: "Ordering by SELECT Fields"): a
 * number field, or a string group key with the documented `en-US` locale
 * collation. Published rows, and each parent's `kids`, then fall into blocks
 * whose orderBy values compare equal, in the order the terms give; order
 * within a block is not part of the law. An orderBy aggregate that no
 * top-level field selects throws `AggregateFunctionNotInSelectError`. In one
 * generated history of six, in half the forced ones, and in one ordered
 * history of three, the driver strips the grouping compiler from the
 * top-level orderBy aggregates only; the query then compiles with the
 * compiler that `groupKeys()` or a select or HAVING aggregate brings, and
 * throws `GroupingOperatorRequiredError` when none does. Generated shapes
 * with an orderBy rarely compile, so one history in four takes ordered
 * shapes from a grammar whose shapes compile. The source starts with a row
 * whose key `A` sorts between `a` and `b`, where locale and code-unit order
 * differ. Each campaign first runs twelve complete structural histories through
 * this same model, driver, and comparison. They guarantee the 21 initial
 * premises, including string ordering, independently of the seed, with no
 * mutations, shadowed alias, or union. A separate reach requires the
 * generated histories themselves to enter those states and the mutation and
 * route checkpoints below. A generated prefix constructs one history for each
 * structural family, varying literals, order direction and legal mutations.
 * The remaining 160 histories explore the broad grammar. Neither generated
 * reach nor structural reach can borrow the other's observations.
 *
 * Limits: one parent field (`x`) and one source field (`v`); groups by one,
 * two, or three keys; numbers and string keys only. A boolean, Date, `NaN`,
 * or nested-object select field never orders the rows, and no orderBy term
 * is a raw expression other than an aggregate. A nested include in a
 * unionAll query is rejected before compilation, so the driver checks only
 * that it throws.
 */

const PROPERTY = `aggregate.select-shapes`

type Part =
  | { k: `lit`; n: number }
  | { k: `parent` }
  | { k: `source` }
  | { k: `key` }
  /** The raw field `c.k`: the group key only when the query groups by it. */
  | { k: `rawKey` }
  | { k: `agg`; fn: `count` | `sum` | `max` }
  | { k: `add`; a: Part; b: Part }
  | { k: `case`; cond: Part; lit: number | string; a: Part; b: Part }
  | { k: `nested`; fields: Record<string, Part> }

type Shape = {
  fields: Record<string, Part>
  /**
   * A HAVING condition `eq(part, lit)` without aggregates. It follows the
   * select rule: its value outside an aggregate must be constant within the
   * group.
   */
  having?: { part: Part; lit: number | string; selected?: string }
  spread?: `source` | `parent`
  /**
   * One or two `orderBy` calls; the first is the primary sort. A term orders
   * by an aggregate, which reads the same aggregate selected as a top-level
   * field, or by a select field through `$selected`.
   */
  orderBy?: Array<OrderTerm>
  /**
   * A nested include beside the aggregate: wrapped in `toArray()` or bare, as
   * a field, inside a nested object, or in both branches of a conditional.
   */
  include?: {
    wrap: `toArray` | `include` | `materialize` | `bare`
    at: `field` | `nested` | `case`
  }
}

type OrderTerm =
  | { by: `agg`; fn: `count` | `sum` | `max`; dir: `asc` | `desc` }
  | {
      by: `selected`
      field: string
      /** A string field sorts with the documented `en-US` locale collation. */
      kind: `number` | `string`
      dir: `asc` | `desc`
    }

/**
 * How a history groups: not at all, by the ref `c.k`, or by the computed
 * expression `upper(c.k)` or `inArray(c.k, ['a', 'b'])`. The `key` leaf is
 * that group expression, built again with a new list literal each time.
 * `pair` groups by two keys, `c.k` and `gt(c.v, 1)`, and `triple` by three,
 * adding `gt(c.v, 2)`; their `key` leaf is `c.k`, and an update of `v` can
 * move a row to another group.
 */
type Grouping =
  `none` | `key` | `upper` | `inList` | `date` | `nan` | `pair` | `triple`

/** Groupings whose keys include the raw field `c.k`. */
function groupsByRawKey(grouping: Grouping): boolean {
  return grouping === `key` || grouping === `pair` || grouping === `triple`
}

type Issue = { id: number; k: string; x: number }
type Comment = { id: number; k: string; v: number }

// --- Model -----------------------------------------------------------------

function hasAggregate(part: Part): boolean {
  switch (part.k) {
    case `agg`:
      return true
    case `add`:
      return hasAggregate(part.a) || hasAggregate(part.b)
    case `case`:
      return [part.cond, part.a, part.b].some(hasAggregate)
    case `nested`:
      return Object.values(part.fields).some(hasAggregate)
    default:
      return false
  }
}

/**
 * A source field outside an aggregate has no value for the group, unless it
 * is the group key of a grouped query.
 */
function readsSourceOutsideAggregate(part: Part, grouping: Grouping): boolean {
  const reads = (child: Part) => readsSourceOutsideAggregate(child, grouping)
  switch (part.k) {
    case `source`:
      return true
    case `key`:
      return grouping === `none`
    // Under `upper(c.k)`, `a` and `A` share a group, so `c.k` is a source
    // field with no single value for it.
    case `rawKey`:
      return !groupsByRawKey(grouping)
    case `add`:
      return [part.a, part.b].some(reads)
    case `case`:
      return [part.cond, part.a, part.b].some(reads)
    case `nested`:
      return Object.values(part.fields).some(reads)
    default:
      return false
  }
}

/** The aggregates a part reads, outside or inside other expressions. */
function aggregatesOf(part: Part): Array<`count` | `sum` | `max`> {
  switch (part.k) {
    case `agg`:
      return [part.fn]
    case `add`:
      return [...aggregatesOf(part.a), ...aggregatesOf(part.b)]
    case `case`:
      return [part.cond, part.a, part.b].flatMap(aggregatesOf)
    case `nested`:
      return Object.values(part.fields).flatMap(aggregatesOf)
    default:
      return []
  }
}

/**
 * The compile error the model predicts. A HAVING aggregate reads the value
 * of the same aggregate selected as a top-level field, so one that no field
 * selects throws `AggregateFunctionNotInSelectError` (docs: "Having
 * Clauses"). The group-value rule is checked first.
 */
function modelError(
  shape: Shape,
  grouping: Grouping,
): `nonAggregate` | `aggregateNotInSelect` | undefined {
  if (modelThrows(shape, grouping)) return `nonAggregate`
  const selected = selectedAggregates(shape)
  if (
    shape.having &&
    shape.having.selected === undefined &&
    aggregatesOf(shape.having.part).some((fn) => !selected.has(fn))
  )
    return `aggregateNotInSelect`
  return undefined
}

/** The aggregates the select holds as top-level fields. */
function selectedAggregates(shape: Shape): Set<`count` | `sum` | `max`> {
  return new Set(
    Object.values(shape.fields).flatMap((part) =>
      part.k === `agg` ? [part.fn] : [],
    ),
  )
}

function modelThrows(shape: Shape, grouping: Grouping): boolean {
  return (
    shape.spread !== undefined ||
    (shape.having?.selected === undefined &&
      shape.having !== undefined &&
      readsSourceOutsideAggregate(shape.having.part, grouping)) ||
    (shape.include !== undefined && shape.include.wrap !== `bare`) ||
    Object.values(shape.fields).some((part) =>
      readsSourceOutsideAggregate(part, grouping),
    )
  )
}

type ModelError =
  | `nonAggregate`
  | `aggregateNotInSelect`
  | `includeRequired`
  | `groupingRequired`
  | `nestedInclude`

/** Whether the select or HAVING holds an aggregate. */
function selectOrHavingAggregate(shape: Shape): boolean {
  return (
    Object.values(shape.fields).some(hasAggregate) ||
    (shape.having !== undefined &&
      shape.having.selected === undefined &&
      hasAggregate(shape.having.part))
  )
}

/** The aggregates the orderBy terms read. */
function orderAggregates(shape: Shape): Array<`count` | `sum` | `max`> {
  return (shape.orderBy ?? []).flatMap((term) =>
    term.by === `agg` ? [term.fn] : [],
  )
}

/** An aggregate in the select, HAVING, or orderBy brings the grouping compiler. */
function shapeHasAggregate(shape: Shape): boolean {
  return selectOrHavingAggregate(shape) || orderAggregates(shape).length > 0
}

/**
 * Which operator code a hand-built history leaves out of its IR: the grouping
 * compiler everywhere, the include runtime, or the grouping compiler on the
 * orderBy aggregate only.
 */
type Stripped = `none` | `grouping` | `runtime` | `orderBy`
const runtimeForms = [`absent`, `legacy parent filters`, `incomplete`] as const
type RuntimeForm = (typeof runtimeForms)[number]

/** Every error the model says applies. The query must throw one of them. */
function modelErrors(
  shape: Shape,
  grouping: Grouping,
  bareKeys: boolean,
  stripped: Stripped,
): Set<ModelError> {
  const errors = new Set<ModelError>()
  // Every shape aggregates or groups, so IR without the grouping compiler
  // cannot compile.
  if (stripped === `grouping`) errors.add(`groupingRequired`)
  // A wrapped include without its runtime cannot compile either.
  if (
    stripped === `runtime` &&
    shape.include !== undefined &&
    shape.include.wrap !== `bare`
  )
    errors.add(`includeRequired`)
  // A bare query builder is no include; the select rejects it when built.
  if (shape.include?.wrap === `bare`) errors.add(`includeRequired`)
  // An include inside a nested object throws (db-core skill, "Includes
  // rules"). A conditional branch may be an include: the includes-collection
  // oracle publishes one through guard transitions.
  if (
    shape.include !== undefined &&
    shape.include.wrap !== `bare` &&
    shape.include.at === `nested`
  )
    errors.add(`nestedInclude`)
  // Bare group keys carry no grouping compiler, and no aggregate brings one.
  if (grouping !== `none` && bareKeys && !shapeHasAggregate(shape))
    errors.add(`groupingRequired`)
  // An orderBy aggregate without its compiler compiles with the one that
  // `groupKeys()` or a select or HAVING aggregate brings, if any.
  if (
    stripped === `orderBy` &&
    orderAggregates(shape).length > 0 &&
    !(grouping !== `none` && !bareKeys) &&
    !selectOrHavingAggregate(shape)
  )
    errors.add(`groupingRequired`)
  // An orderBy aggregate reads the same aggregate selected as a top-level
  // field (docs: "Ordering by SELECT Fields").
  if (orderAggregates(shape).some((fn) => !selectedAggregates(shape).has(fn)))
    errors.add(`aggregateNotInSelect`)
  const error = modelError(shape, grouping)
  if (error) errors.add(error)
  return errors
}

function errorName(error: unknown): ModelError | `other` {
  if (error instanceof IncludeOperatorRequiredError) return `includeRequired`
  if (error instanceof GroupingOperatorRequiredError) return `groupingRequired`
  if (error instanceof NonAggregateExpressionNotInGroupByError)
    return `nonAggregate`
  if (error instanceof AggregateFunctionNotInSelectError)
    return `aggregateNotInSelect`
  // This error site throws a plain coded Error; tests run the development
  // build, whose message names the rule.
  if (
    error instanceof Error &&
    /must be at the top level of select\(\)/.test(error.message)
  )
    return `nestedInclude`
  return `other`
}

function groupKeyOf(
  row: Comment,
  grouping: Grouping,
): string | boolean | number | Date {
  if (grouping === `inList`) return [`a`, `b`].includes(row.k)
  // Comments have no `d`, so `coalesce(c.d, new Date(5))` is one Date group.
  if (grouping === `date`) return new Date(5)
  if (grouping === `nan`) return NaN
  return grouping === `upper` ? row.k.toUpperCase() : row.k
}

/** Group identity by value: equal Dates and NaN each form one group. */
function groupIdOf(row: Comment, grouping: Grouping): string {
  if (grouping === `pair`) return `${row.k}|${String(row.v > 1)}`
  if (grouping === `triple`)
    return `${row.k}|${String(row.v > 1)}|${String(row.v > 2)}`
  const key = groupKeyOf(row, grouping)
  return key instanceof Date
    ? `date:${key.getTime()}`
    : `${typeof key}:${String(key)}`
}

function evaluate(
  part: Part,
  rows: ReadonlyArray<Comment>,
  parent: Issue | undefined,
  grouping: Grouping,
): unknown {
  switch (part.k) {
    case `lit`:
      return part.n
    case `parent`:
      return parent!.x
    case `source`:
      throw new Error(`unreachable: the model throws first`)
    case `key`:
      return groupKeyOf(rows[0]!, grouping)
    case `rawKey`:
      return rows[0]!.k
    case `agg`:
      if (part.fn === `count`) return rows.length
      if (part.fn === `sum`) return rows.reduce((t, r) => t + r.v, 0)
      return Math.max(...rows.map((r) => r.v))
    case `add`:
      return (
        (evaluate(part.a, rows, parent, grouping) as number) +
        (evaluate(part.b, rows, parent, grouping) as number)
      )
    case `case`:
      return evaluate(part.cond, rows, parent, grouping) === part.lit
        ? evaluate(part.a, rows, parent, grouping)
        : evaluate(part.b, rows, parent, grouping)
    case `nested`:
      return Object.fromEntries(
        Object.entries(part.fields).map(([key, child]) => [
          key,
          evaluate(child, rows, parent, grouping),
        ]),
      )
  }
}

/** The groups that HAVING keeps; a grouped query groups by `k`. */
function modelGroups(
  shape: Shape,
  rows: ReadonlyArray<Comment>,
  parent: Issue | undefined,
  grouping: Grouping,
): Array<ReadonlyArray<Comment>> {
  const groups =
    grouping !== `none`
      ? [...new Set(rows.map((row) => groupIdOf(row, grouping)))].map((k) =>
          rows.filter((row) => groupIdOf(row, grouping) === k),
        )
      : rows.length === 0
        ? []
        : [rows]
  // HAVING comes after the select, so it can read `$selected`. A condition
  // on `$selected` reads a select field's group value.
  const havingPart = (having: NonNullable<Shape[`having`]>) =>
    having.selected === undefined ? having.part : shape.fields[having.selected]!
  return shape.having
    ? groups.filter(
        (group) =>
          evaluate(havingPart(shape.having!), group, parent, grouping) ===
          shape.having!.lit,
      )
    : groups
}

function modelRow(
  shape: Shape,
  group: ReadonlyArray<Comment>,
  parent: Issue | undefined,
  grouping: Grouping,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(shape.fields).map(([key, part]) => [
      key,
      evaluate(part, group, parent, grouping),
    ]),
  )
}

/** One published row per kept group. */
function modelGroup(
  shape: Shape,
  rows: ReadonlyArray<Comment>,
  parent: Issue | undefined,
  grouping: Grouping,
): Array<Record<string, unknown>> {
  return sortRows(
    modelGroups(shape, rows, parent, grouping).map((group) =>
      modelRow(shape, group, parent, grouping),
    ),
  )
}

/** The documented `en-US` locale collation for string orderBy terms. */
const collator = new Intl.Collator(`en-US`)

/**
 * The published order under `orderBy`: blocks of rows whose orderBy values
 * compare equal, in the order the terms give, the first term primary. Order
 * within a block is not part of the law.
 */
function modelOrderBlocks(
  shape: Shape,
  rows: ReadonlyArray<Comment>,
  parent: Issue | undefined,
  grouping: Grouping,
): Array<Array<Record<string, unknown>>> {
  const terms = shape.orderBy!
  const keyed = modelGroups(shape, rows, parent, grouping).map((group) => {
    const row = modelRow(shape, group, parent, grouping)
    return {
      row,
      values: terms.map((term) =>
        term.by === `agg`
          ? evaluate({ k: `agg`, fn: term.fn }, group, parent, grouping)
          : row[term.field],
      ),
    }
  })
  const compare = (a: Array<unknown>, b: Array<unknown>): number => {
    for (const [index, term] of terms.entries()) {
      const [x, y] = [a[index], b[index]]
      const result =
        typeof x === `string` && typeof y === `string`
          ? collator.compare(x, y)
          : (x as number) - (y as number)
      if (result !== 0) return term.dir === `asc` ? result : -result
    }
    return 0
  }
  const sorted = [...keyed].sort((a, b) => compare(a.values, b.values))
  const blocks: Array<Array<Record<string, unknown>>> = []
  sorted.forEach((entry, index) => {
    if (index === 0 || compare(sorted[index - 1]!.values, entry.values) !== 0)
      blocks.push([])
    blocks[blocks.length - 1]!.push(entry.row)
  })
  return blocks.map(sortRows)
}

/** Group order is not part of the law. */
function sortRows(
  rows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  // Compare by a canonical form: key order is not part of the law either.
  const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, inner) =>
      inner !== null && typeof inner === `object` && !Array.isArray(inner)
        ? Object.fromEntries(
            Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)),
          )
        : inner,
    )
  return [...rows].sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1))
}

// --- Grammar ---------------------------------------------------------------

const literal = fc.integer({ min: 0, max: 3 })
// A condition may compare with a group key value, so a missing key changes
// the branch it takes.
const conditionLiteral = fc.oneof(literal, fc.constantFrom(`a`, `b`, `A`, `B`))
// A grouped history favours the group key over source fields, so more of its
// shapes compile and publish values.
const leaf = (include: boolean, grouped: boolean): fc.Arbitrary<Part> =>
  fc.oneof(
    literal.map((n): Part => ({ k: `lit`, n })),
    ...(include ? [fc.constant<Part>({ k: `parent` })] : []),
    { weight: grouped ? 1 : 2, arbitrary: fc.constant<Part>({ k: `source` }) },
    { weight: grouped ? 4 : 1, arbitrary: fc.constant<Part>({ k: `key` }) },
    fc.constant<Part>({ k: `rawKey` }),
    fc
      .constantFrom(`count` as const, `sum` as const, `max` as const)
      .map((fn): Part => ({ k: `agg`, fn })),
  )
// Function arguments and conditions are expressions; a nested object is a
// select value, so it appears only as a field.
const expressionArbitrary = (
  include: boolean,
  grouped: boolean,
  depth: number,
): fc.Arbitrary<Part> =>
  depth === 0
    ? leaf(include, grouped)
    : fc.oneof(
        { weight: 3, arbitrary: leaf(include, grouped) },
        fc
          .record({
            a: expressionArbitrary(include, grouped, depth - 1),
            b: expressionArbitrary(include, grouped, depth - 1),
          })
          .map(({ a, b }): Part => ({ k: `add`, a, b })),
        fc
          .record({
            cond: expressionArbitrary(include, grouped, depth - 1),
            lit: conditionLiteral,
            a: expressionArbitrary(include, grouped, depth - 1),
            b: expressionArbitrary(include, grouped, depth - 1),
          })
          .map((c): Part => ({ k: `case`, ...c })),
      )
const nestedObject = (
  include: boolean,
  grouped: boolean,
  depth: number,
): fc.Arbitrary<Part> =>
  fc
    .dictionary(
      fc.constantFrom(`p`, `q`),
      expressionArbitrary(include, grouped, depth),
      {
        minKeys: 1,
        maxKeys: 2,
      },
    )
    .map((fields): Part => ({ k: `nested`, fields }))
// A conditional whose branches are select objects compiles to a conditional
// select, not to a function call, so it reaches a separate validation path.
const selectPart = (
  include: boolean,
  grouped: boolean,
  depth: number,
): fc.Arbitrary<Part> =>
  fc.oneof(
    { weight: 4, arbitrary: expressionArbitrary(include, grouped, depth) },
    nestedObject(include, grouped, depth - 1),
    fc
      .record({
        cond: expressionArbitrary(include, grouped, depth - 1),
        lit: conditionLiteral,
        a: nestedObject(include, grouped, depth - 1),
        b: nestedObject(include, grouped, depth - 1),
      })
      .map((c): Part => ({ k: `case`, ...c })),
  )
// A grouped query needs no aggregate; an ungrouped one is an aggregate query
// only when it holds one.
const orderSeed: fc.Arbitrary<OrderSeed> = fc.record({
  fn: fc.constantFrom(`count` as const, `sum` as const, `max` as const),
  dir: fc.constantFrom(`asc` as const, `desc` as const),
  selected: fc.option(fc.nat(2), { nil: undefined, freq: 2 }),
})

const selectShape = (
  include: boolean,
  grouping: Grouping,
): fc.Arbitrary<Shape> =>
  fc
    .record({
      fields: fc.dictionary(
        fc.constantFrom(`f0`, `f1`, `f2`),
        selectPart(include, grouping !== `none`, 2),
        { minKeys: 1, maxKeys: 3 },
      ),
      spread: fc.option(
        fc.constantFrom<`source` | `parent`>(
          ...(include
            ? ([`source`, `parent`] as const)
            : ([`source`] as const)),
        ),
        { nil: undefined, freq: 5 },
      ),
      // Terms are chosen after the fields, so they can name one.
      orderSeeds: fc.option(
        fc.array(orderSeed, { minLength: 1, maxLength: 2 }),
        { nil: undefined, freq: 2 },
      ),
      include: fc.option(
        fc.record({
          wrap: fc.constantFrom(
            `toArray` as const,
            `include` as const,
            `materialize` as const,
            `bare` as const,
          ),
          at: fc.constantFrom(
            `field` as const,
            `nested` as const,
            `case` as const,
          ),
        }),
        { nil: undefined, freq: 2 },
      ),
      having: fc.option(
        fc.record({
          // A condition may read aggregates, selected as fields or not. One
          // in two compares an aggregate directly.
          part: fc.oneof(
            expressionArbitrary(include, grouping !== `none`, 1),
            fc
              .constantFrom(`count` as const, `sum` as const, `max` as const)
              .map((fn): Part => ({ k: `agg`, fn })),
          ),
          lit: conditionLiteral,
          // One in three reads a select field through `$selected` instead.
          selected: fc.option(fc.constant(true), { nil: undefined, freq: 2 }),
        }),
        { nil: undefined, freq: 3 },
      ),
    })
    .map((s) =>
      s.having?.selected
        ? {
            ...s,
            having: { ...s.having, selected: Object.keys(s.fields)[0]! },
          }
        : { ...s, having: s.having && { ...s.having, selected: undefined } },
    )
    .filter(
      (s) => grouping !== `none` || Object.values(s.fields).some(hasAggregate),
    )
    .map(({ orderSeeds, ...s }): Shape =>
      orderSeeds ? { ...s, orderBy: orderTerms(s, orderSeeds, grouping) } : s,
    )

type OrderSeed = {
  fn: `count` | `sum` | `max`
  dir: `asc` | `desc`
  selected: number | undefined
}

/**
 * The orderBy terms for some seeds. A seed with a field index orders by that
 * select field when the field has an order: a number, or a string group key.
 */
function orderTerms(
  s: Shape,
  seeds: ReadonlyArray<OrderSeed>,
  grouping: Grouping,
): Array<OrderTerm> {
  const orderable = Object.entries(s.fields).flatMap(([field, part]) => {
    const kind = orderKind(part, grouping)
    return kind ? [{ field, kind }] : []
  })
  return seeds.map(({ fn, dir, selected }): OrderTerm => {
    const target =
      selected === undefined || orderable.length === 0
        ? undefined
        : orderable[selected % orderable.length]!
    return target ? { by: `selected`, ...target, dir } : { by: `agg`, fn, dir }
  })
}

/**
 * Ordered shapes that compile: fields of aggregates, literals, the group
 * key (always, when it is a string), a parent field, or an aggregate plus a
 * literal, with no HAVING,
 * spread, or include, ordered by one or two terms. An aggregate term orders
 * by an aggregate that a field selects. Generated shapes compile too rarely
 * to reach the ordering laws on their own.
 */
const orderedShape = (
  include: boolean,
  grouping: Grouping,
): fc.Arbitrary<Shape> => {
  const agg = fc
    .constantFrom(`count` as const, `sum` as const, `max` as const)
    .map((fn): Part => ({ k: `agg`, fn }))
  const field = fc.oneof(
    { weight: 3, arbitrary: agg },
    literal.map((n): Part => ({ k: `lit`, n })),
    ...(grouping === `none` ? [] : [fc.constant<Part>({ k: `key` })]),
    ...(include ? [fc.constant<Part>({ k: `parent` })] : []),
    fc
      .tuple(agg, literal)
      .map(([a, n]): Part => ({ k: `add`, a, b: { k: `lit`, n } })),
  )
  return fc
    .tuple(
      fc.dictionary(fc.constantFrom(`f0`, `f1`, `f2`), field, {
        minKeys: 1,
        maxKeys: 3,
      }),
      fc.array(orderSeed, { minLength: 1, maxLength: 2 }),
    )
    .filter(
      ([fields]) =>
        grouping !== `none` || Object.values(fields).some(hasAggregate),
    )
    .map(([generated, seeds]): Shape => {
      // A grouping with a string key always selects it, so string terms occur.
      const fields =
        orderKind({ k: `key` }, grouping) === `string`
          ? { ...generated, fk: { k: `key` } as Part }
          : generated
      const s: Shape = { fields }
      const selected = [...selectedAggregates(s)]
      // An aggregate term names an aggregate the select holds, if any.
      const usable = seeds.map((seed) =>
        selected.length === 0 || selected.includes(seed.fn)
          ? seed
          : { ...seed, fn: selected[0]! },
      )
      return { ...s, orderBy: orderTerms(s, usable, grouping) }
    })
}

/**
 * Whether a select field has an order the model can state: numbers, or the
 * string group key under the documented locale collation. Booleans, Dates,
 * `NaN`, nested objects, and values that mix types do not.
 */
function orderKind(
  part: Part,
  grouping: Grouping,
): `number` | `string` | undefined {
  switch (part.k) {
    case `lit`:
    case `parent`:
    case `agg`:
      return `number`
    case `add`:
      return orderKind(part.a, grouping) === `number` &&
        orderKind(part.b, grouping) === `number`
        ? `number`
        : undefined
    case `case`: {
      const a = orderKind(part.a, grouping)
      return a !== undefined && a === orderKind(part.b, grouping)
        ? a
        : undefined
    }
    case `key`:
      return groupsByRawKey(grouping) || grouping === `upper`
        ? `string`
        : undefined
    case `rawKey`:
      return groupsByRawKey(grouping) ? `string` : undefined
    default:
      return undefined
  }
}

type Step =
  | { t: `parent`; id: number; x: number }
  | { t: `insert`; k: string; v: number }
  | { t: `update`; pick: number; v: number; k?: string }
  | { t: `delete`; pick: number }
// `A` matches no parent, and shares a group with `a` under `upper(c.k)`.
const sourceKey = fc.constantFrom(`a`, `b`, `A`)
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    t: fc.constant(`parent` as const),
    id: fc.constantFrom(1, 2),
    x: literal,
  }),
  fc.record({
    t: fc.constant(`insert` as const),
    k: sourceKey,
    v: literal,
  }),
  // An update can move a source row to another group and parent route.
  fc.record({
    t: fc.constant(`update` as const),
    pick: fc.nat(5),
    v: literal,
    k: fc.option(sourceKey, { nil: undefined }),
  }),
  fc.record({ t: fc.constant(`delete` as const), pick: fc.nat(5) }),
)

// --- Driver ----------------------------------------------------------------

/** Build the select value of a part from the query's refs. */
/** The group expression of the current history. */
let keyExpression: (c: any) => any = (c) => c.k
/** What the history passes to `groupBy`: its key, or for `pair` two keys. */
let groupExpressions: (c: any) => any = (c) => c.k

function buildPart(p: Part, c: any, issue: any): any {
  switch (p.k) {
    case `lit`:
      return p.n
    case `parent`:
      return issue.x
    case `source`:
      return c.v
    case `key`:
      return keyExpression(c)
    case `rawKey`:
      return c.k
    case `agg`:
      return p.fn === `count`
        ? count(c.id)
        : p.fn === `sum`
          ? sum(c.v)
          : max(c.v)
    case `add`:
      return add(buildPart(p.a, c, issue), buildPart(p.b, c, issue))
    case `case`:
      return caseWhen(
        eq(buildPart(p.cond, c, issue), p.lit),
        buildPart(p.a, c, issue),
        buildPart(p.b, c, issue),
      )
    case `nested`:
      return Object.fromEntries(
        Object.entries(p.fields).map(([key, child]) => [
          key,
          buildPart(child, c, issue),
        ]),
      )
  }
}

function buildSelect(
  s: Shape,
  c: any,
  issue: any,
  q: any,
  issueSource: any,
): Record<string, any> {
  const fields: Record<string, any> = Object.fromEntries(
    Object.entries(s.fields).map(([key, p]) => [key, buildPart(p, c, issue)]),
  )
  if (s.include) {
    const { wrap, at } = s.include
    // Each use builds its own child query, as separate select values do.
    const kids = () => {
      const child = q
        .from({ i: issueSource })
        .where(({ i }: any) => eq(i.k, c.k))
        .select(({ i }: any) => ({ id: i.id }))
      return wrap === `toArray`
        ? toArray(child)
        : wrap === `include`
          ? includeWrap(child)
          : wrap === `materialize`
            ? materialize(child)
            : child
    }
    // A constant condition, so the conditional reads no source field.
    fields.nestedKids =
      at === `field`
        ? kids()
        : at === `nested`
          ? { inner: kids() }
          : caseWhen(eq(1, 1), { inner: kids() }, { inner: kids() })
  }
  if (s.spread === `source`) return { ...c, ...fields }
  if (s.spread === `parent`) return { ...issue, ...fields }
  return fields
}

/**
 * A copy of query IR without its operator code, as hand-built IR that forgets
 * it would be: no grouping on the query or its aggregates, no runtime on its
 * includes. Source refs are kept as they are, because their identity is the
 * compiled input identity.
 */
function withoutOperatorCode<T>(
  value: T,
  stripped: Stripped,
  runtimeForm: RuntimeForm,
): T {
  const grouping = stripped === `grouping`
  const runtime = stripped === `runtime`
  const copied = (node: any, fields: Record<string, unknown>) =>
    Object.assign(Object.create(Object.getPrototypeOf(node)), node, fields)
  const strip = (node: any): any => {
    if (Array.isArray(node)) return node.map(strip)
    if (node instanceof Aggregate)
      return copied(node, {
        args: strip(node.args),
        ...(grouping ? { grouping: undefined } : {}),
      })
    if (node instanceof IncludesSubquery)
      return copied(node, {
        query: strip(node.query),
        ...(runtime
          ? {
              runtime:
                runtimeForm === `legacy parent filters`
                  ? (node.parentFilters ?? [])
                  : runtimeForm === `incomplete`
                    ? { ...node.runtime, builder: undefined }
                    : undefined,
            }
          : {}),
      })
    if (node instanceof QueryRef)
      return copied(node, { query: strip(node.query) })
    if (node instanceof UnionFrom || node instanceof UnionAll)
      return copied(
        node,
        Object.fromEntries(
          Object.entries(node).map(([key, field]) => [key, strip(field)]),
        ),
      )
    if (node instanceof Func) return copied(node, { args: strip(node.args) })
    if (node instanceof ConditionalSelect)
      return copied(node, {
        branches: node.branches.map((branch: any) => ({
          ...branch,
          condition: strip(branch.condition),
          value: strip(branch.value),
        })),
        defaultValue: strip(node.defaultValue),
      })
    if (node && Object.getPrototypeOf(node) === Object.prototype) {
      const fields = Object.fromEntries(
        Object.entries(node).map(([key, field]) => [key, strip(field)]),
      )
      if (grouping && `from` in node) fields.grouping = undefined
      return fields
    }
    return node
  }
  return strip(value)
}

/**
 * The published sequence splits into the model's blocks, in order. A
 * sequence with several blocks witnesses each kind of term it orders by.
 */
function expectOrder(
  label: string,
  shape: Shape,
  published: ReadonlyArray<unknown>,
  blocks: Array<Array<Record<string, unknown>>>,
): void {
  const rows = published.map((row: any) => stripVirtualProps(row))
  let at = 0
  for (const block of blocks) {
    oracleAssertion(`${label} rows in orderBy position ${at}`, () =>
      expect(
        sortRows(rows.slice(at, at + block.length)),
        `${label} rows in orderBy position ${at}`,
      ).toEqual(block),
    )
    at += block.length
  }
  oracleAssertion(`${label} row count`, () =>
    expect(rows.length, `${label} row count`).toBe(at),
  )
  if (blocks.length < 2) return
  const terms = shape.orderBy!
  if (terms.some((term) => term.by === `agg`))
    reach?.reach(`an aggregate orders the published rows`)
  if (terms.some((term) => term.by === `selected` && term.kind === `number`))
    reach?.reach(`a number select field orders the published rows`)
  const strings = terms.flatMap((term) =>
    term.by === `selected` && term.kind === `string` ? [term.field] : [],
  )
  if (strings.length > 0)
    reach?.reach(`a string select field orders the published rows`)
  // Locale and code-unit order differ only between `A` and a lowercase key.
  const keys = new Set(
    rows.flatMap((row: any) => strings.map((field) => row[field])),
  )
  if (keys.has(`A`) && (keys.has(`a`) || keys.has(`b`)))
    reach?.reach(`a string field orders A against a lowercase key`)
  if (terms.length > 1) reach?.reach(`two orderBy terms order the rows`)
}

/** A copy of query IR whose orderBy aggregates lack the grouping compiler. */
function withoutOrderByGrouping(ir: any): any {
  return {
    ...ir,
    orderBy: ir.orderBy?.map((clause: any) => ({
      ...clause,
      expression: Object.assign(
        Object.create(Object.getPrototypeOf(clause.expression)),
        clause.expression,
        { grouping: undefined },
      ),
    })),
  }
}

// History provenance belongs to the campaign, not to the generated input.
// Named options keep routing and operator-removal choices distinct.
type History = {
  top: Shape
  nested: Shape
  grouping: Grouping
  shadow?: boolean
  steps?: ReadonlyArray<Step>
  union?: boolean
  bareKeys?: boolean
  stripped?: Stripped
  runtimeForm?: RuntimeForm
  alone?: boolean
}

async function runHistory({
  top,
  nested,
  grouping,
  shadow = false,
  steps = [],
  union = false,
  bareKeys = false,
  stripped = `none`,
  runtimeForm = `absent`,
  alone = false,
}: History): Promise<void> {
  const grouped = grouping !== `none`
  // Most generated shapes throw on their own; a runtime-stripped history
  // needs an include that only the missing runtime can fail.
  if (stripped === `runtime`)
    nested = { fields: { f0: { k: `agg`, fn: `count` } } }
  // Half the grouping-stripped histories give the top-level query a select
  // that is valid on its own, with an aggregate HAVING when the generated
  // shape has one, so only the missing grouping compiler can fail it.
  if (stripped === `grouping` && alone)
    top = {
      fields: { f0: { k: `agg`, fn: `count` } },
      having: top.having && { part: { k: `agg`, fn: `count` }, lit: 2 },
    }
  // Likewise half the orderBy-stripped histories select the aggregate they
  // order by, so the select aggregate's compiler must order the rows.
  if (stripped === `orderBy` && alone) {
    const first = top.orderBy?.[0]
    const term: OrderTerm =
      first?.by === `agg` ? first : { by: `agg`, fn: `sum`, dir: `asc` }
    top = { fields: { f0: { k: `agg`, fn: term.fn } }, orderBy: [term] }
  }
  if (stripped === `runtime`) {
    reach?.reach(`include runtime stripped`)
    reach?.reach(`include runtime ${runtimeForm}`)
  }
  for (const s of [top, nested]) {
    if (s.include?.wrap === `bare`)
      reach?.reach(`bare include: ${s.include.at}`)
    if (s.include?.wrap === `toArray` && s.include.at === `case`)
      reach?.reach(`toArray include in a conditional branch`)
    if (s.include?.wrap === `include` || s.include?.wrap === `materialize`)
      reach?.reach(`${s.include.wrap}() wrap`)
    if (grouped && bareKeys)
      reach?.reach(
        shapeHasAggregate(s)
          ? `bare group keys beside an aggregate`
          : `bare group keys without an aggregate`,
      )
  }
  // Each use builds a new list literal, as separate query callbacks do.
  keyExpression =
    grouping === `upper`
      ? (c) => upper(c.k)
      : grouping === `inList`
        ? (c) => inArray(c.k, [`a`, `b`])
        : grouping === `date`
          ? (c) => coalesce(c.d, new Date(5))
          : grouping === `nan`
            ? (c) => add(c.v, NaN)
            : (c) => c.k
  groupExpressions =
    grouping === `pair`
      ? (c) => [c.k, gt(c.v, 1)]
      : grouping === `triple`
        ? (c) => [c.k, gt(c.v, 1), gt(c.v, 2)]
        : keyExpression
  const suffix = Math.random().toString(36).slice(2)
  let issues: Array<Issue> = [
    { id: 1, k: `a`, x: 1 },
    { id: 2, k: `b`, x: 2 },
  ]
  // `A` matches no parent; under `upper(c.k)` it shares a group with `a`,
  // and a string term orders it between `a` and `b` in `en-US` collation.
  let comments: Array<Comment> = [
    { id: 10, k: `a`, v: 1 },
    { id: 11, k: `a`, v: 2 },
    { id: 12, k: `b`, v: 3 },
    { id: 13, k: `A`, v: 2 },
  ]
  let nextId = 20
  const issueSource = createCollection(
    mockSyncCollectionOptions<Issue>({
      id: `sg-issues-${suffix}`,
      getKey: (r) => r.id,
      initialData: issues,
    }),
  )
  const commentSource = createCollection(
    mockSyncCollectionOptions<Comment>({
      id: `sg-comments-${suffix}`,
      getKey: (r) => r.id,
      initialData: comments,
    }),
  )

  const compile = <T>(
    make: () => T,
  ): { ok: true; value: T } | { ok: false; error: unknown } => {
    try {
      return { ok: true, value: make() }
    } catch (error) {
      return { ok: false, error }
    }
  }
  // A grouped query groups by `c.k`; its select may read that group key.
  // After a unionAll, refs name fields of the union's rows, not a source
  // alias.
  const rowOf = (refs: any, alias: string | undefined) =>
    alias === undefined ? refs : refs[alias]
  const group = (query: any, alias: string | undefined) => {
    if (!grouped) return query
    const keys = (refs: any) => groupExpressions(rowOf(refs, alias))
    return query.groupBy(bareKeys ? keys : groupKeys(keys))
  }
  const having = (
    s: Shape,
    query: any,
    alias: string | undefined,
    issue?: any,
  ) =>
    s.having
      ? query.having((refs: any) =>
          eq(
            s.having!.selected === undefined
              ? buildPart(s.having!.part, rowOf(refs, alias), issue)
              : refs.$selected[s.having!.selected],
            s.having!.lit,
          ),
        )
      : query
  // The include's source may shadow the parent alias. A parent ref captured
  // from the outer scope still names the parent row.
  const childAlias = shadow ? `issue` : `c`
  // The top-level query reads the comments directly, or through a unionAll
  // whose second branch is empty.
  const topSource = (q: any) =>
    union
      ? q.unionAll(
          q
            .from({ c: commentSource })
            .select(({ c }: any) => ({ id: c.id, k: c.k, v: c.v })),
          q
            .from({ e: commentSource })
            .where(({ e }: any) => eq(e.id, -1))
            .select(({ e }: any) => ({ id: e.id, k: e.k, v: e.v })),
        )
      : q.from({ c: commentSource })
  const topAlias = union ? undefined : `c`
  // The hand-built path compiles a copy of the built IR without its operator
  // code.
  const finish = (built: any) =>
    stripped === `none`
      ? built
      : new BaseQueryBuilder(
          stripped === `orderBy`
            ? withoutOrderByGrouping(getQueryIR(built))
            : withoutOperatorCode(getQueryIR(built), stripped, runtimeForm),
        )
  // Each term is one `orderBy` call, in order; a string term passes the
  // documented locale collation.
  const order = (s: Shape, query: any, alias: string | undefined) =>
    (s.orderBy ?? []).reduce(
      (ordered: any, term: OrderTerm) =>
        ordered.orderBy(
          (refs: any) =>
            term.by === `agg`
              ? buildPart(
                  { k: `agg`, fn: term.fn },
                  rowOf(refs, alias),
                  undefined,
                )
              : refs.$selected[term.field],
          term.by === `selected` && term.kind === `string`
            ? { direction: term.dir, stringSort: `locale`, locale: `en-US` }
            : term.dir,
        ),
      query,
    )
  const topQuery = compile(() =>
    createLiveQueryCollection((q) =>
      finish(
        order(
          top,
          having(
            top,
            group(topSource(q), topAlias).select((refs: any) =>
              buildSelect(
                top,
                rowOf(refs, topAlias),
                undefined,
                q,
                issueSource,
              ),
            ),
            topAlias,
          ),
          topAlias,
        ),
      ),
    ),
  )
  const includeQuery = compile(() =>
    createLiveQueryCollection((q) =>
      finish(
        q.from({ issue: issueSource }).select(({ issue }) => ({
          id: issue.id,
          kids: toArray(
            order(
              nested,
              having(
                nested,
                group(
                  q
                    .from({ [childAlias]: commentSource })
                    .where((refs: any) => eq(refs[childAlias].k, issue.k)),
                  childAlias,
                ).select((refs: any) =>
                  buildSelect(nested, refs[childAlias], issue, q, issueSource),
                ),
                childAlias,
                issue,
              ),
              childAlias,
            ),
          ),
        })),
      ),
    ),
  )
  // Compilation: the query throws exactly when the model says no value exists.
  for (const [label, result, s] of [
    [`top`, topQuery, top],
    [`include`, includeQuery, nested],
  ] as const) {
    // The orderBy strip reaches the top-level query only.
    const errors = modelErrors(
      s,
      grouping,
      bareKeys,
      label === `include` && stripped === `orderBy` ? `none` : stripped,
    )
    // The include query's `kids` include loses its runtime too.
    if (stripped === `runtime` && label === `include`)
      errors.add(`includeRequired`)
    // A stripped grouping compiler is witnessed on a path only where no
    // other error could hide it.
    if (stripped === `grouping` && errors.size === 1 && shapeHasAggregate(s)) {
      reach?.reach(
        grouped
          ? `grouping stripped alone: grouped`
          : `grouping stripped alone: one group`,
      )
      if (
        s.having !== undefined &&
        s.having.selected === undefined &&
        hasAggregate(s.having.part)
      )
        reach?.reach(`grouping stripped alone: HAVING aggregate`)
    }
    if (
      stripped === `orderBy` &&
      label === `top` &&
      orderAggregates(s).length > 0 &&
      errors.size === 0
    )
      reach?.reach(`orderBy aggregate stripped beside a select aggregate`)
    // A nested include cannot correlate with a unionAll row, which has no
    // source alias, so the builder rejects it first.
    const unionInclude = label === `top` && union && s.include !== undefined
    if (errors.size > 0) {
      oracleAssertion(`${label} compile throws`, () =>
        expect(result.ok, `${label} compile throws`).toBe(false),
      )
      if (!result.ok && !unionInclude)
        oracleAssertion(`${label} error class (${String(result.error)})`, () =>
          expect(
            [...errors],
            `${label} error class (${String(result.error)})`,
          ).toContain(errorName(result.error)),
        )
    } else {
      oracleAssertion(`${label} compiles`, () =>
        expect(result.ok, `${label} compiles`).toBe(true),
      )
    }
  }
  const live = (
    [
      [`top`, topQuery],
      [`include`, includeQuery],
    ] as const
  ).flatMap(([label, result]) =>
    result.ok ? [{ label, query: result.value }] : [],
  )
  try {
    // The admitted query must reach its first grouped publication. Fixtures
    // are installed and admission has already been compared at this cut.
    for (const { label, query } of live) {
      try {
        await query.preload()
      } catch (error) {
        if (error instanceof Error)
          rejectAt(`${label} grouped initial publication`, error)
        throw error
      }
    }
    const check = (label: string) => {
      if (topQuery.ok) {
        // A published row keeps the select's field order.
        for (const row of topQuery.value.toArray)
          oracleAssertion(`${label}: top-level field order`, () =>
            expect(
              Object.keys(stripVirtualProps(row)),
              `${label}: top-level field order`,
            ).toEqual(Object.keys(top.fields)),
          )
        oracleAssertion(`${label}: top-level rows`, () =>
          expect(
            sortRows(
              topQuery.value.toArray.map((row: any) => stripVirtualProps(row)),
            ),
            `${label}: top-level rows`,
          ).toEqual(modelGroup(top, comments, undefined, grouping)),
        )
        if (grouping === `pair` && topQuery.value.toArray.length > 1)
          reach?.reach(`two group keys publish several groups`)
        if (grouping === `triple` && topQuery.value.toArray.length > 1)
          reach?.reach(`three group keys publish several groups`)
        if (top.orderBy)
          expectOrder(
            `${label}: top-level`,
            top,
            topQuery.value.toArray,
            modelOrderBlocks(top, comments, undefined, grouping),
          )
      }
      if (includeQuery.ok) {
        for (const issue of issues) {
          const row = includeQuery.value.get(issue.id)
          oracleAssertion(`${label}: kids of issue ${issue.id}`, () =>
            expect(
              sortRows(
                (row?.kids ?? []).map((kid: any) => stripVirtualProps(kid)),
              ),
              `${label}: kids of issue ${issue.id}`,
            ).toEqual(
              modelGroup(
                nested,
                comments.filter((comment) => comment.k === issue.k),
                issue,
                grouping,
              ),
            ),
          )
          if (nested.orderBy && row) {
            expectOrder(
              `${label}: kids of issue ${issue.id}`,
              nested,
              row.kids,
              modelOrderBlocks(
                nested,
                comments.filter((comment) => comment.k === issue.k),
                issue,
                grouping,
              ),
            )
            reach?.reach(`an include query orders its rows`)
          }
        }
      }
    }
    check(`initial`)
    if (shadow && includeQuery.ok)
      reach?.reach(`a shadowed child alias publishes rows`)
    if (union && topQuery.ok) reach?.reach(`a union source publishes rows`)
    for (const [index, s] of steps.entries()) {
      let routeMoved = false
      if (s.t === `parent`) {
        const next = { ...issues.find((i) => i.id === s.id)!, x: s.x }
        issues = issues.map((i) => (i.id === s.id ? next : i))
        issueSource.utils.begin()
        issueSource.utils.write({ type: `update`, value: next })
        issueSource.utils.commit()
      } else if (s.t === `insert`) {
        const row = { id: nextId++, k: s.k, v: s.v }
        comments = [...comments, row]
        commentSource.utils.begin()
        commentSource.utils.write({ type: `insert`, value: row })
        commentSource.utils.commit()
      } else {
        if (comments.length === 0) continue
        const target = comments[s.pick % comments.length]!
        if (s.t === `update`) {
          const row = { ...target, v: s.v, k: s.k ?? target.k }
          routeMoved = row.k !== target.k
          comments = comments.map((c) => (c.id === target.id ? row : c))
          commentSource.utils.begin()
          commentSource.utils.write({ type: `update`, value: row })
          commentSource.utils.commit()
        } else {
          comments = comments.filter((c) => c.id !== target.id)
          commentSource.utils.begin()
          commentSource.utils.write({ type: `delete`, value: target })
          commentSource.utils.commit()
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      check(`step ${index} ${JSON.stringify(s)}`)
      if (topQuery.ok || includeQuery.ok) {
        const checkpoint = {
          parent: `published after a parent update`,
          insert: `published after a source insert`,
          update: `published after a source update`,
          delete: `published after a source delete`,
        } as const
        reach?.reach(checkpoint[s.t])
        if (routeMoved && includeQuery.ok)
          reach?.reach(`published after a source route move`)
      }
    }
  } finally {
    for (const { query } of live) await query.cleanup()
    await issueSource.cleanup()
    await commentSource.cleanup()
  }
}

const groupings = [
  `none`,
  `key`,
  `upper`,
  `inList`,
  `date`,
  `nan`,
  `pair`,
  `triple`,
] as const satisfies ReadonlyArray<Grouping>

const historyFor = (
  grouping: Grouping,
  stripped: fc.Arbitrary<Stripped>,
  alone: fc.Arbitrary<boolean>,
  shapes: typeof selectShape = selectShape,
) =>
  fc.record({
    top: shapes(false, grouping),
    nested: shapes(true, grouping),
    grouping: fc.constant(grouping),
    shadow: fc.boolean(),
    steps: fc.array(step, { maxLength: 6 }),
    union: fc.boolean(),
    bareKeys: fc.boolean(),
    stripped,
    runtimeForm: fc.constantFrom(...runtimeForms),
    alone,
  })

// Half the histories are generated; three in six of those build their IR by
// hand without one kind of operator code. One history in four instead strips
// the grouping compiler, everywhere or from orderBy only, and takes the
// forced shape, for one or several groups chosen in turn. One in four takes
// ordered shapes that compile, at the top level and in the include query,
// and in one of three strips the orderBy aggregates' compiler. These weights
// explore the grammar. Structural histories guarantee initial premises only;
// they never count toward the generated campaign's reach.
const aggregateHistory = fc.oneof(
  {
    weight: 2,
    arbitrary: fc
      .constantFrom(...groupings)
      .chain((grouping) =>
        historyFor(
          grouping,
          fc.oneof(
            { weight: 3, arbitrary: fc.constant<Stripped>(`none`) },
            fc.constant<Stripped>(`grouping`),
            fc.constant<Stripped>(`runtime`),
            fc.constant<Stripped>(`orderBy`),
          ),
          fc.boolean(),
        ),
      ),
  },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom(
        ...([`none`, `key`, `pair`] as const).flatMap((grouping) =>
          ([`grouping`, `orderBy`] as const).map(
            (stripped) => [grouping, stripped] as const,
          ),
        ),
      )
      .chain(([grouping, stripped]) =>
        historyFor(grouping, fc.constant(stripped), fc.constant(true)),
      ),
  },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom(...groupings)
      .chain((grouping) =>
        historyFor(
          grouping,
          fc.oneof(
            { weight: 2, arbitrary: fc.constant<Stripped>(`none`) },
            fc.constant<Stripped>(`orderBy`),
          ),
          fc.constant(false),
          orderedShape,
        ),
      ),
  },
)

/**
 * Structural histories use the same model and comparison as the generated
 * grammar. These complete, fixed histories have no mutations and force each
 * law's initial-publication premise: sampling
 * an ordered shape alone does not ensure its terms ever use a string field.
 * No history has a separate expected answer.
 */
const countShape: Shape = { fields: { f0: { k: `agg`, fn: `count` } } }
const keyShape: Shape = { fields: { f0: { k: `key` } } }
const fixedHistory = (
  top: Shape,
  nested: Shape = top,
  grouping: Grouping = `key`,
  stripped: Stripped = `none`,
  bareKeys = false,
): History => ({ top, nested, grouping, stripped, bareKeys })
const structuralHistories = [
  ...([`field`, `nested`, `case`] as const).map((at) =>
    fixedHistory({ ...countShape, include: { wrap: `bare`, at } }),
  ),
  fixedHistory({ ...countShape, include: { wrap: `toArray`, at: `case` } }),
  ...([`include`, `materialize`] as const).map((wrap) =>
    fixedHistory({ ...countShape, include: { wrap, at: `field` } }),
  ),
  fixedHistory(countShape, keyShape, `key`, `none`, true),
  fixedHistory(countShape, countShape, `key`, `grouping`),
  fixedHistory(
    { ...countShape, having: { part: { k: `agg`, fn: `count` }, lit: 2 } },
    countShape,
    `none`,
    `grouping`,
  ),
  fixedHistory(countShape, countShape, `key`, `runtime`),
  fixedHistory(
    {
      fields: { f0: { k: `agg`, fn: `sum` } },
      orderBy: [
        { by: `agg`, fn: `sum`, dir: `desc` },
        { by: `selected`, field: `f0`, kind: `number`, dir: `asc` },
      ],
    },
    undefined,
    `pair`,
    `orderBy`,
  ),
  fixedHistory(
    {
      ...keyShape,
      orderBy: [{ by: `selected`, field: `f0`, kind: `string`, dir: `asc` }],
    },
    undefined,
    `triple`,
  ),
]
/**
 * Required premises are constructive, rather than a lottery at campaign end.
 * Each family varies its authored literal, ordering direction and source/parent
 * writes. The final family also crosses union and shadowed-alias boundaries.
 * These generated examples use the campaign seed and the ordinary comparison;
 * they add to the broad run budget and remain available to seed/path replay.
 */
type RequiredHistoryInput = {
  value: number
  direction: `asc` | `desc`
  route: `b` | `A`
  shadow: boolean
  union: boolean
  tail: Array<Step>
}
const requiredInput: fc.Arbitrary<RequiredHistoryInput> = fc.record({
  value: literal,
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  route: fc.constantFrom(`b`, `A`),
  shadow: fc.boolean(),
  union: fc.boolean(),
  tail: fc.array(step, { maxLength: 2 }),
})
const requiredInputs = fc.tuple(...structuralHistories.map(() => requiredInput))

// Resolve the same generated record through the original template mapping.
// Moving this map out of the arbitrary makes its data inputs recognizable for
// native constructed-history membership, without changing any generated shape.
function requiredHistory(
  template: History,
  { value, direction, route, shadow, union, tail }: RequiredHistoryInput,
): History {
  const vary = (s: Shape): Shape => ({
    ...s,
    fields: { ...s.fields, generated: { k: `lit`, n: value } },
    orderBy: s.orderBy?.map((term) => ({ ...term, dir: direction })),
  })
  return {
    ...template,
    top: vary(template.top),
    nested: vary(template.nested),
    shadow: template.grouping === `triple` || shadow,
    union:
      template.grouping === `triple` ||
      (template.top.include === undefined && union),
    steps: [
      { t: `parent`, id: 1, x: value },
      { t: `insert`, k: route, v: value },
      { t: `update`, pick: 0, k: route, v: value },
      { t: `delete`, pick: 0 },
      ...tail,
    ],
  }
}
const expandRuntimeForms = (entries: ReadonlyArray<History>) =>
  entries.flatMap((entry) =>
    entry.stripped === `runtime`
      ? runtimeForms.map((runtimeForm) => ({ ...entry, runtimeForm }))
      : [entry],
  )

const resolveRequiredHistories = (
  inputs: ReadonlyArray<RequiredHistoryInput>,
) =>
  expandRuntimeForms(
    inputs.map((input, index) =>
      requiredHistory(structuralHistories[index]!, input),
    ),
  )

/** The states the operator laws need; each campaign must reach all of them. */
const reachStates = [
  `bare include: field`,
  `bare include: nested`,
  `bare include: case`,
  `toArray include in a conditional branch`,
  `bare group keys without an aggregate`,
  `bare group keys beside an aggregate`,
  `include() wrap`,
  `materialize() wrap`,
  `grouping stripped alone: grouped`,
  `grouping stripped alone: one group`,
  `grouping stripped alone: HAVING aggregate`,
  `include runtime stripped`,
  ...runtimeForms.map((form) => `include runtime ${form}` as const),
  `orderBy aggregate stripped beside a select aggregate`,
  `an aggregate orders the published rows`,
  `a number select field orders the published rows`,
  `a string select field orders the published rows`,
  `a string field orders A against a lowercase key`,
  `two orderBy terms order the rows`,
  `an include query orders its rows`,
  `two group keys publish several groups`,
  `three group keys publish several groups`,
] as const
// These checkpoints count only successful public comparisons from generated
// histories. Structural initial histories cannot discharge a mutation or route.
const generatedCheckpoints = [
  `published after a parent update`,
  `published after a source insert`,
  `published after a source update`,
  `published after a source delete`,
  `published after a source route move`,
  `a shadowed child alias publishes rows`,
  `a union source publishes rows`,
] as const
type ReachState =
  (typeof reachStates)[number] | (typeof generatedCheckpoints)[number]
let reach: { reach: (state: ReachState) => void } | undefined

type HistoryPlan = {
  entries: ReadonlyArray<History>
  required?: ReadonlyArray<ReachState>
}
async function driveHistories(
  plan: HistoryPlan,
  observe: Parameters<typeof recordAssertionJudgment>[2],
): Promise<void> {
  await recordAssertionJudgment(PROPERTY, plan, observe, async () => {
    const observed = new Set<ReachState>()
    const previous = reach
    reach = {
      reach: (state) => {
        observed.add(state)
        observe(`reach`, state)
      },
    }
    try {
      for (const entry of plan.entries) await runHistory(entry)
      for (const state of plan.required ?? [])
        oracleAssertion(`aggregate structural checkpoint ${state}`, () =>
          expect(observed.has(state), state).toBe(true),
        )
    } finally {
      reach = previous
    }
  })
}

const aggregateLaw = {
  statement: `Aggregate query select values, admission errors and ordered public rows agree with the independent group model at initial publication and after legal source/parent changes.`,
  authority: `The 2026-10-09 and PR2232 maintainer decisions, query-language guides and ARCHITECTURE.md contracts stated above.`,
  limits: `The unchanged bounded shapes, grouping forms, two-source/include paths and observation cuts described above.`,
}

// The check is `runHistory`: it runs each generated history, and after every
// step it compares the published rows and the compile outcome with
// `modelGroup` and `modelError`. Generated histories, structural examples,
// fixed regressions, and existing model replays use this same check.

describe(`aggregate select shapes`, () => {
  // One finite history is the original complete twelve-family structural
  // matrix. Its shared judgment requires every original initial premise.
  oracleProperty({
    id: `aggregate.select-structural`,
    law: aggregateLaw,
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/compiler/group-by.ts#processGroupBy',
      'src/query/compiler/group-by.ts#expressionsEqual',
      'src/query/compiler/group-by.ts#extractNestedAggregates',
    ],
    histories: [structuralHistories],
    resolve: (entries) => ({
      entries: expandRuntimeForms(entries),
      required: reachStates,
    }),
    model: recordedAssertionJudgment,
    driver: driveHistories,
    check: forwardAssertionJudgment,
  })

  // The old campaign sampled one twelve-family generated tuple. Keep that
  // scale separately from its broad budget. An identity construction retains
  // each generated value, direction, route and tail while guaranteeing all
  // original generated reach states. Reach counts these model-only bundles;
  // every bundle executes its twelve ordinary production histories.
  oracleProperty({
    id: `aggregate.select-required`,
    law: aggregateLaw,
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/compiler/order-by.ts#processOrderBy',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/compiler/group-by.ts#processGroupBy',
      'src/query/compiler/group-by.ts#expressionsEqual',
      'src/query/compiler/group-by.ts#extractNestedAggregates',
    ],
    histories: {
      arbitrary: requiredInputs,
      runs: 1,
      fixedSeeds: [2094],
      states: [...reachStates, ...generatedCheckpoints],
      constructed: [
        {
          name: `generated structural families and mutations`,
          enters: [...reachStates, ...generatedCheckpoints],
          build: (generated) => generated,
        },
      ],
    },
    resolve: (inputs) => ({ entries: resolveRequiredHistories(inputs) }),
    model: recordedAssertionJudgment,
    driver: driveHistories,
    check: forwardAssertionJudgment,
  })

  // The broad grammar keeps its original run budget and campaign seed.
  // Its optional reach remains measured separately from the required tuple.
  oracleProperty({
    id: PROPERTY,
    law: aggregateLaw,
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/compiler/group-by.ts#processGroupBy',
      'src/query/compiler/group-by.ts#expressionsEqual',
      'src/query/compiler/group-by.ts#extractNestedAggregates',
    ],
    histories: {
      arbitrary: aggregateHistory,
      runs: 160,
      fixedSeeds: [2094],
      states: [],
      measured: [...reachStates, ...generatedCheckpoints],
      constructed: [],
    },
    resolve: (entry) => ({ entries: [entry] }),
    model: recordedAssertionJudgment,
    driver: driveHistories,
    check: forwardAssertionJudgment,
  })

  // Fixed regressions of review and generated counterexamples. The broad
  // grammar cannot take them back, so each replays through `runHistory`, the
  // shared check, under its old test name.
  const aggregateRegressions: Array<{ name: string; history: History }> = [
    // A review counterexample: a grouped select value that holds the
    // group key inside a function must read the group's key.
    {
      name: `reads the group key inside a function`,
      history: {
        top: {
          fields: {
            f0: { k: `add`, a: { k: `lit`, n: 0 }, b: { k: `key` } },
          },
        },
        nested: { fields: { f0: { k: `agg`, fn: `count` } } },
        grouping: `key`,
      },
    },
    // A published row keeps the select's field order, also when a group
    // key comes before a plain aggregate.
    {
      name: `keeps the select's field order`,
      history: {
        top: {
          fields: {
            f0: { k: `key` },
            f1: { k: `agg`, fn: `count` },
          },
        },
        nested: { fields: { f0: { k: `agg`, fn: `count` } } },
        grouping: `key`,
      },
    },
    // A generated counterexample: an aggregate query without groupBy
    // whose select wraps its only aggregate still accepts HAVING.
    {
      name: `accepts HAVING beside a wrapped aggregate without groupBy`,
      history: {
        top: {
          fields: {
            f0: {
              k: `add`,
              a: { k: `agg`, fn: `count` },
              b: { k: `lit`, n: 1 },
            },
          },
          having: { part: { k: `lit`, n: 0 }, lit: 0 },
        },
        nested: {
          fields: {
            f0: {
              k: `add`,
              a: { k: `agg`, fn: `count` },
              b: { k: `parent` },
            },
          },
          having: { part: { k: `parent` }, lit: 1 },
        },
        grouping: `none`,
      },
    },
    // A parent field stays legal when the include's source shadows the
    // parent alias.
    {
      name: `reads a parent field under a shadowing child alias`,
      history: {
        top: { fields: { f0: { k: `agg`, fn: `count` } } },
        nested: {
          fields: {
            f0: { k: `parent` },
            f1: { k: `agg`, fn: `count` },
          },
        },
        grouping: `none`,
        shadow: true,
      },
    },
  ]
  oracleProperty({
    id: `aggregate.select-fixed`,
    law: {
      ...aggregateLaw,
      limits: `Four named regressions that the broad generated grammar cannot take back.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
    ],
    histories: aggregateRegressions,
    label: ({ name }) => name,
    resolve: (regression) => ({ regression }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(PROPERTY, plan, observe, () =>
        runHistory(plan.regression.history),
      ),
    check: forwardAssertionJudgment,
  })
})

/**
 * Grouping inside an include operates within each parent route. Equal group
 * keys may occur in two routes that carry distinct captured values. The
 * result of a query-branch union is a relation of projected branch rows and
 * must remain partitioned when joined and grouped, just like a source union.
 */
const routedGroupingForms = [`result union`, `source union`] as const
const routedGroupingFields = [
  `ordinary alias`,
  `captured route fallback alias`,
  `direct routes fallback alias`,
  `authored route slot`,
] as const
type RoutedGroupingHistory = {
  form: (typeof routedGroupingForms)[number]
  ordered: boolean
  fields: (typeof routedGroupingFields)[number]
  id: number
  bonus: number
}
const routedGroupingState = ({
  form,
  ordered,
  fields,
}: Pick<RoutedGroupingHistory, `form` | `ordered` | `fields`>) => {
  const receiver = ordered ? `${form} with unbounded order` : form
  return fields === `ordinary alias` ? receiver : `${receiver}, ${fields}`
}
const routedGroupingShapes = routedGroupingForms.flatMap((form) => [
  ...[false, true].map((ordered) => ({
    form,
    ordered,
    fields: `ordinary alias` as const,
  })),
  ...routedGroupingFields.slice(1).map((fields) => ({
    form,
    ordered: true,
    fields,
  })),
])
const routedGroupingConstructions = routedGroupingShapes.flatMap(
  (receivingShape) =>
    Array.from({ length: 5 }, (_, index) => ({
      receivingShape,
      name: `${routedGroupingState(receivingShape)}/${index}`,
    })),
)
const requiredRoutedGrouping = new WeakMap<RoutedGroupingHistory, string>()
const routedGroupingLaw = `Grouping a routed union preserves each parent's groups, captured values, and authored order.`
oracleProperty({
  id: `aggregate.routed-union-grouping`,
  law: {
    statement: routedGroupingLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and normative laws 4 and 8, and docs/guides/live-queries.md (Query-Branch unionAll and groupBy and Aggregations).`,
    limits: `Two eager union branches joined to an anchor in one inline include. Each of two correlation keys admits two groups. Routes can share group keys directly or through different captured parent values. An authored aggregate alias can spell a compiler slot or a missing field's name. Compares preload and deletion of a branch contribution, with no order or unbounded order by aggregate and then group key.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/group-by.ts#processGroupBy`,
    `src/query/compiler/group-by.ts#createInternalGroupFields`,
  ],
  histories: {
    arbitrary: fc
      .record({
        form: fc.constantFrom(...routedGroupingForms),
        ordered: fc.boolean(),
        fields: fc.constantFrom(...routedGroupingFields),
        id: fc.integer({ min: 1, max: 100 }),
        bonus: fc.integer({ min: -20, max: 20 }),
      })
      .filter(({ fields, ordered }) => fields === `ordinary alias` || ordered),
    runs: 20,
    fixedSeeds: [2326],
    states: routedGroupingShapes.map(routedGroupingState),
    constructed: routedGroupingConstructions.map(
      ({ receivingShape, name }) => ({
        name,
        enters: [routedGroupingState(receivingShape)],
        build(sample: RoutedGroupingHistory) {
          const generated = { ...sample, ...receivingShape }
          requiredRoutedGrouping.set(
            generated,
            routedGroupingState(receivingShape),
          )
          return generated
        },
      }),
    ),
  },
  resolve(plan) {
    const { id, bonus } = plan
    const directRoutes = plan.fields === `direct routes fallback alias`
    const membersAlias =
      plan.fields === `ordinary alias`
        ? `members`
        : plan.fields === `authored route slot`
          ? `__tanstack_group_route`
          : `undefined`
    return {
      ...plan,
      directRoutes,
      membersAlias,
      requiredState: requiredRoutedGrouping.get(plan),
      parents: [
        { id, group: 1, bonus },
        { id: id + 1, group: 1, bonus: bonus + 10 },
        { id: id + 2, group: 2, bonus: bonus - 5 },
      ],
      anchors: [
        { id: id + 3, route: 1, group: 1 },
        { id: id + 4, route: 2, group: directRoutes ? 1 : 2 },
        { id: id + 5, route: 1, group: 3 },
        { id: id + 6, route: 2, group: directRoutes ? 3 : 4 },
      ],
      left: [
        { id: id + 7, group: 1 },
        ...(directRoutes ? [] : [{ id: id + 8, group: 2 }]),
        { id: id + 9, group: 3 },
        ...(directRoutes ? [] : [{ id: id + 10, group: 4 }]),
      ],
      right: { id: id + 11, group: 1 },
    }
  },
  model({ parents, anchors, left, right, ordered, directRoutes }) {
    // Each anchor identifies one group admitted to its route. The union
    // branches contribute independently. The deletion ties the two groups
    // on the shared route, so the authored tie-breaker moves group 1 first.
    const snapshot = (rows: typeof left) =>
      parents.map((parent) => ({
        id: parent.id,
        groups: anchors
          .filter(({ route }) => route === parent.group)
          .map(({ group }) => {
            const members = rows.filter((row) => row.group === group).length
            return {
              group,
              count: members + (directRoutes ? 0 : parent.bonus),
              members,
            }
          })
          .sort(
            (a, b) => (ordered ? a.count - b.count : 0) || a.group - b.group,
          ),
      }))
    return { preload: snapshot([...left, right]), deletion: snapshot(left) }
  },
  async driver(plan, observe) {
    const source = <T extends { id: number }>(
      id: string,
      initialData: Array<T>,
    ) =>
      createCollection(
        mockSyncCollectionOptions({
          id: `routed-grouping-${id}`,
          getKey: (row: T) => row.id,
          initialData,
        }),
      )
    const parents = source(`parent`, plan.parents)
    const left = source(`left`, plan.left)
    const right = source(`right`, [plan.right])
    const anchors = source(`anchor`, plan.anchors)
    const project = (
      anchor: { id: RefLeaf<number>; group: RefLeaf<number> },
      parentBonus: RefLeaf<number>,
    ) => ({
      group: anchor.group,
      count: plan.directRoutes
        ? count(anchor.id)
        : add(count(anchor.id), parentBonus),
      [plan.membersAlias]: count(anchor.id),
    })
    const construct = () =>
      createLiveQueryCollection((q) =>
        q.from({ parent: parents }).select(({ parent }) => {
          // The unbounded ordering shares one D2 ordering operator across
          // routes. A group key common to two routes must still publish twice.
          if (plan.form === `result union`) {
            const grouped = q
              .unionAll(
                q.from({ left }).select(({ left: row }) => ({
                  group: row.group,
                })),
                q.from({ right }).select(({ right: row }) => ({
                  group: row.group,
                })),
              )
              .innerJoin({ anchor: anchors }, ({ group, anchor }) =>
                eq(group, anchor.group),
              )
              .where(({ anchor }) => eq(anchor.route, parent.group))
              .groupBy(groupKeys(({ anchor }) => anchor.group))
              .select(({ anchor }) => project(anchor, parent.bonus))
            return {
              id: parent.id,
              groups: toArray(
                plan.ordered
                  ? grouped
                      .orderBy(({ $selected }) => $selected.count)
                      .orderBy(({ $selected }) => $selected.group)
                  : grouped,
              ),
            }
          }
          const grouped = q
            .unionAll({ left, right })
            .innerJoin({ anchor: anchors }, ({ left: a, right: b, anchor }) =>
              eq(coalesce(a.group, b.group), anchor.group),
            )
            .where(({ anchor }) => eq(anchor.route, parent.group))
            .groupBy(groupKeys(({ anchor }) => anchor.group))
            .select(({ anchor }) => project(anchor, parent.bonus))
          return {
            id: parent.id,
            groups: toArray(
              plan.ordered
                ? grouped
                    .orderBy(({ $selected }) => $selected.count)
                    .orderBy(({ $selected }) => $selected.group)
                : grouped,
            ),
          }
        }),
      )
    let live: ReturnType<typeof construct> | undefined
    await withOracleCleanup(async () => {
      try {
        live = construct()
        await live.preload()
      } catch (error) {
        observe(
          `preload outcome`,
          error instanceof Error ? error.message : error,
        )
        return
      }
      observe(`preload outcome`, `ready`)
      const read = () =>
        live!.toArray
          .map(({ id, groups }) => {
            const rows = groups.map((row) => ({
              group: row.group,
              count: row.count,
              members: Object.getOwnPropertyDescriptor(row, plan.membersAlias)
                ?.value,
            }))
            if (!plan.ordered) rows.sort((a, b) => a.group - b.group)
            return { id, groups: rows }
          })
          .sort((a, b) => a.id - b.id)
      const initial = read()
      if (
        initial.length === plan.parents.length &&
        initial.every(({ groups }) => groups.length === 2)
      )
        observe(`reach`, routedGroupingState(plan))
      observe(`preload`, initial)
      right.utils.begin()
      right.utils.write({ type: `delete`, value: plan.right })
      await right.utils.commit()
      observe(`deletion`, read())
    }, [
      () => live?.cleanup(),
      ...[parents, left, right, anchors].map(
        (collection) => () => collection.cleanup(),
      ),
    ])
  },
  check(plan, trace, expected) {
    for (const [checkpoint, wanted] of [
      [`preload outcome`, `ready`],
      ...Object.entries(expected),
      [`reach`, plan.requiredState ?? routedGroupingState(plan)],
    ] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `Grouping changed a route's rows or its captured aggregate value.`,
          routedGroupingLaw,
          { expected: wanted, actual },
        )
    }
    return pass
  },
  calibrations: [
    ...routedGroupingConstructions.map(({ name }) => ({
      name: `${name} rejects missing constructed reach`,
      law: routedGroupingLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...routedGroupingForms.map((form) => ({
      name: `${form} rejects the wrong order within a route`,
      law: routedGroupingLaw,
      history: { constructed: `${form} with unbounded order/0` },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) => {
          if (entry.checkpoint !== `deletion` || !Array.isArray(entry.value))
            return entry
          return {
            ...entry,
            value: entry.value.map((parent) => ({
              ...parent,
              groups: [...parent.groups].reverse(),
            })),
          }
        }),
    })),
  ],
})

// An empty list adds no grouping expressions. Ordinary SELECT and functional
// HAVING still work row by row. With no projection, the explicit groupBy
// keeps the authored source namespace observable even though it adds no keys.
const emptyGroupingLaw = `An empty groupBy creates no groups or aggregate projection. Structured and functional selects and their functional HAVING remain row-wise, and an implicit select keeps the explicit groupBy's source namespace.`
const emptyGroupingForms = [`omitted`, `explicit empty`] as const
const emptyGroupingSelects = [`structured`, `functional`, `implicit`] as const
type EmptyGroupingHistory = {
  group: (typeof emptyGroupingForms)[number]
  projection: (typeof emptyGroupingSelects)[number]
  positive: number
  negative: number
}
const emptyGroupingStates = emptyGroupingForms.flatMap((group) =>
  emptyGroupingSelects.map((projection) => ({
    group,
    projection,
    name: `${group} groupBy with ${projection} select`,
  })),
)

oracleProperty({
  id: `aggregate.empty-grouping`,
  law: {
    statement: emptyGroupingLaw,
    authority: `Live-query ARCHITECTURE.md, Identity and grouping. The public groupBy callback admits an empty list, and the query identity owner preserves the observable source alias for an implicit empty groupBy.`,
    limits: `Two eager source rows, structured, functional, or implicit selection, omitted or empty groupBy, and functional HAVING on explicit selections. Construction, preload, and one source update.`,
  },
  owns: [`src/query/compiler/index.ts#compileQueryInternal`],
  histories: {
    arbitrary: fc.record({
      group: fc.constantFrom(...emptyGroupingForms),
      projection: fc.constantFrom(...emptyGroupingSelects),
      positive: fc.integer({ min: 1, max: 100 }),
      negative: fc.integer({ min: -100, max: -1 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: emptyGroupingStates.map(({ name }) => name),
    constructed: emptyGroupingStates.map(({ group, projection, name }) => ({
      name,
      enters: [name],
      build: (generated: EmptyGroupingHistory) => ({
        ...generated,
        group,
        projection,
      }),
    })),
  },
  resolve({ group, projection, positive, negative }) {
    return {
      group,
      projection,
      state: `${group} groupBy with ${projection} select`,
      rows: [
        { id: 1, value: positive },
        { id: 2, value: negative },
      ],
      updated: { id: 2, value: -negative },
    }
  },
  model({ group, projection, rows, updated }) {
    const select = (input: typeof rows) =>
      projection !== `implicit`
        ? input.filter(({ value }) => value > 0)
        : group === `explicit empty`
          ? input.map((row) => ({ row }))
          : input
    return { preload: select(rows), updated: select([rows[0]!, updated]) }
  },
  async driver({ group, projection, state, rows, updated }, observe) {
    const source = createCollection(
      mockSyncCollectionOptions({
        id: `empty-grouping-source`,
        getKey: ({ id }) => id,
        initialData: rows,
      }),
    )
    const base = (q: InitialQueryBuilder) => {
      const input = q.from({ row: source })
      return group === `explicit empty`
        ? input.groupBy(groupKeys(() => []))
        : input
    }
    const positive = ({ $selected }: { $selected?: { value: number } }) =>
      ($selected?.value ?? 0) > 0
    const construct = () => {
      if (projection === `implicit`) return createLiveQueryCollection(base)
      return createLiveQueryCollection((q) => {
        const input = base(q)
        const projected =
          projection === `functional`
            ? input.fn.select(({ row }) => ({ id: row.id, value: row.value }))
            : input.select(({ row }) => ({ id: row.id, value: row.value }))
        return projected.fn.having(positive)
      })
    }
    let live: ReturnType<typeof construct> | undefined
    await withOracleCleanup(async () => {
      try {
        live = construct()
      } catch (error) {
        observe(`construction`, {
          kind: `rejected`,
          error: error instanceof Error ? error.name : String(error),
        })
        return
      }
      observe(`construction`, { kind: `accepted` })
      const query = live
      const read = () =>
        query.toArray
          .map((result) => {
            const row = stripVirtualProps(result) as typeof result & {
              row?: (typeof rows)[number]
            }
            return row.row ? { ...row, row: stripVirtualProps(row.row) } : row
          })
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      await query.preload()
      observe(`preload`, read())
      source.utils.begin()
      source.utils.write({ type: `update`, value: updated })
      await source.utils.commit()
      observe(`updated`, read())
      if (source.get(updated.id)?.value === updated.value)
        observe(`reach`, state)
    }, [() => live?.cleanup(), () => source.cleanup()])
  },
  check({ state }, trace, expected) {
    const construction = trace.find(
      ({ checkpoint }) => checkpoint === `construction`,
    )?.value
    if (JSON.stringify(construction) !== JSON.stringify({ kind: `accepted` }))
      return violation(
        `construction`,
        `The public query rejected a legal empty-grouping shape.`,
        emptyGroupingLaw,
        { actual: construction, expected: { kind: `accepted` } },
      )
    for (const checkpoint of [`preload`, `updated`] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `The row-wise projection or namespace changed.`,
          emptyGroupingLaw,
          { actual, expected: expected[checkpoint] },
        )
    }
    return trace.some(
      ({ checkpoint, value }) => checkpoint === `reach` && value === state,
    )
      ? pass
      : violation(
          `updated`,
          `The source update did not reach the query.`,
          emptyGroupingLaw,
        )
  },
  calibrations: emptyGroupingStates.map(({ name }) => ({
    name: `${name}: rejects missing source-update reach`,
    law: emptyGroupingLaw,
    history: { constructed: name },
    corrupt: (trace) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** Aggregate admission identifies an authored include or spread with no group value.
 * Error 70 names that expression. A nested include is rejected earlier by
 * the top-level-only include rule (error 133), which identifies its full path.
 * The authored spread names its source, regardless of the compiler's sentinel.
 * This grammar checks admission only. */
const groupedIncludePlacements = [`direct`, `nested`, `spread`] as const
const groupedIncludeConstructions = groupedIncludePlacements.flatMap(
  (placement) =>
    Array.from({ length: 5 }, (_, index) => ({
      placement,
      name: `${placement}/${index}`,
    })),
)
type GroupedIncludeDiagnosticHistory = {
  placement: (typeof groupedIncludePlacements)[number]
  suffix: number
}
const requiredGroupedIncludePlacement = new WeakMap<
  GroupedIncludeDiagnosticHistory,
  string
>()
const groupedIncludeDiagnosticLaw = `An unsupported grouped include or spread is rejected by its admission rule and identified by its authored field or source path.`
oracleProperty({
  id: `aggregate.include-diagnostic`,
  law: {
    statement: groupedIncludeDiagnosticLaw,
    authority: `Live-query ARCHITECTURE.md, aggregate SELECT admission, and docs/errors.md, NonAggregateExpressionNotInGroupByError (error 70) and nested-include admission (error 133).`,
    limits: `A count aggregate beside one toArray include or source spread, directly or one object deep for includes, through construction and preload admission.`,
  },
  owns: [`src/query/compiler/index.ts#compileQueryInternal`],
  histories: {
    arbitrary: fc.record({
      placement: fc.constantFrom(...groupedIncludePlacements),
      suffix: fc.integer({ min: 0, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: groupedIncludePlacements,
    constructed: groupedIncludeConstructions.map(({ placement, name }) => ({
      name,
      enters: [placement],
      build: (sample: GroupedIncludeDiagnosticHistory) => {
        const history = { ...sample, placement }
        requiredGroupedIncludePlacement.set(history, placement)
        return history
      },
    })),
  },
  resolve(history) {
    const field = `kids${history.suffix}`
    return {
      ...history,
      field,
      path:
        history.placement === `nested`
          ? `container.${field}`
          : history.placement === `spread`
            ? `...parent`
            : field,
      requiredPlacement: requiredGroupedIncludePlacement.get(history),
    }
  },
  model: ({ placement }) => ({
    kind: placement === `nested` ? `nestedInclude` : `nonAggregate`,
    namedField: true,
  }),
  async driver({ placement, field, path }, observe) {
    const source = createCollection(
      mockSyncCollectionOptions({
        id: `grouped-include-diagnostic`,
        getKey: (row: { id: number; parentId: number }) => row.id,
        initialData: [{ id: 1, parentId: 1 }],
      }),
    )
    const construct = () =>
      createLiveQueryCollection((q) =>
        q.from({ parent: source }).select(({ parent }) => {
          if (placement === `spread`) {
            return { ...parent, [field]: count(parent.id) }
          }
          const children = toArray(
            q
              .from({ child: source })
              .where(({ child }) => eq(child.parentId, parent.id))
              .select(({ child }) => ({ id: child.id })),
          )
          return placement === `nested`
            ? { total: count(parent.id), container: { [field]: children } }
            : { total: count(parent.id), [field]: children }
        }),
      )
    let live: ReturnType<typeof construct> | undefined
    await withOracleCleanup(async () => {
      try {
        live = construct()
        await live.preload()
        observe(`admission`, { kind: `accepted`, namedField: false })
      } catch (error) {
        observe(
          `diagnostic`,
          error instanceof Error ? error.message : String(error),
        )
        observe(`admission`, {
          kind: errorName(error),
          namedField: error instanceof Error && error.message.includes(path),
        })
      }
      observe(`reach`, placement)
    }, [() => live?.cleanup(), () => source.cleanup()])
  },
  check({ placement, requiredPlacement }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `admission`,
    )?.value
    return JSON.stringify(actual) === JSON.stringify(expected) &&
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === (requiredPlacement ?? placement),
      )
      ? pass
      : violation(
          `admission diagnostic`,
          `The aggregate rejection lost the authored include field or spread source.`,
          groupedIncludeDiagnosticLaw,
          {
            actual: {
              admission: actual,
              diagnostic: trace.find(
                ({ checkpoint }) => checkpoint === `diagnostic`,
              )?.value,
            },
            expected,
          },
        )
  },
  calibrations: groupedIncludeConstructions.map(({ name }) => ({
    name: `${name} rejects missing admission reach`,
    law: groupedIncludeDiagnosticLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** A min or max chooses an exact input from a currently contributing row.
 * Equal Dates and signed zero can tie, so the model permits either live input
 * before deletion. After each deletion it permits only the remaining member.
 * The rebuilt receiver identifies which revision of a source row supplied
 * each Date through its public functional projection. It accepts any callback
 * result from the current revision. The fixture's revision changes on reentry.
 */
const extremaOperators = [`min`, `max`, `both`] as const
const extremaInputs = [`signed zero`, `stored Dates`, `rebuilt Dates`] as const
const extremaMinAliases = [
  `low`,
  `undefined`,
  `__tanstack_group_exact_inputs`,
] as const
type ExactExtremaHistory = {
  operator: (typeof extremaOperators)[number]
  inputs: (typeof extremaInputs)[number]
  minAlias: (typeof extremaMinAliases)[number]
  timestamp: number
  group: number
  reverse: boolean
}
const exactExtremaLaw = `Each grouped minimum or maximum returns one of the current members' exact extremal values.`
type ExtremaShape = Pick<
  ExactExtremaHistory,
  `operator` | `inputs` | `minAlias`
>
const exactExtremaState = ({ operator, inputs, minAlias }: ExtremaShape) =>
  `${operator} with ${inputs}${minAlias === `low` ? `` : ` and alias ${minAlias}`}`
const extremaShapes: Array<ExtremaShape> = [
  ...extremaInputs.flatMap((inputs) =>
    extremaOperators.map((operator) => ({
      operator,
      inputs,
      minAlias: `low` as const,
    })),
  ),
  ...extremaMinAliases.slice(1).map((minAlias) => ({
    minAlias,
    operator: `both` as const,
    inputs: `rebuilt Dates` as const,
  })),
]
const extremaConstructions = extremaShapes.flatMap((selectionShape) =>
  Array.from({ length: 5 }, (_, index) => ({
    selectionShape,
    name: `${exactExtremaState(selectionShape)}/${index}`,
  })),
)
const requiredExactExtrema = new WeakMap<ExactExtremaHistory, string>()
const extremaCuts = [
  { checkpoint: `after preload`, members: [0, 1], firstRevision: 0 },
  { checkpoint: `after first deletion`, members: [1], firstRevision: 0 },
  { checkpoint: `after reentry`, members: [0, 1], firstRevision: 1 },
  { checkpoint: `after second deletion`, members: [0], firstRevision: 1 },
] as const

oracleProperty({
  id: `aggregate.exact-extrema`,
  law: {
    statement: exactExtremaLaw,
    authority: `Live-query ARCHITECTURE.md, Identity: a min or max returns one of its inputs, and a merged contribution supplies only a value that a positive contributor holds.`,
    limits: `One numerical group over a controlled source with two tied members. Selects min, max or both on one argument. Checks stored Date identity, Dates rebuilt through a public functional QueryRef and the sign of zero after preload, deletions and reentry. Equal inputs may tie in either order. Authored minimum aliases can spell a compiler slot or a missing field's name.`,
  },
  owns: [
    `src/query/compiler/group-by.ts#processGroupBy`,
    `src/query/compiler/group-by.ts#createInternalGroupFields`,
  ],
  histories: {
    arbitrary: fc
      .record({
        operator: fc.constantFrom(...extremaOperators),
        inputs: fc.constantFrom(...extremaInputs),
        minAlias: fc.constantFrom(...extremaMinAliases),
        timestamp: fc.integer({ min: -1000, max: 1000 }),
        group: fc.integer({ min: 1, max: 100 }),
        reverse: fc.boolean(),
      })
      .filter(
        ({ operator, inputs, minAlias }) =>
          minAlias === `low` ||
          (operator === `both` && inputs === `rebuilt Dates`),
      ),
    runs: 20,
    fixedSeeds: [2326],
    states: extremaShapes.map(exactExtremaState),
    constructed: extremaConstructions.map(({ selectionShape, name }) => ({
      name,
      enters: [exactExtremaState(selectionShape)],
      build(sample: ExactExtremaHistory) {
        const plan = { ...sample, ...selectionShape }
        requiredExactExtrema.set(plan, exactExtremaState(selectionShape))
        return plan
      },
    })),
  },
  resolve(plan) {
    return { ...plan, requiredState: requiredExactExtrema.get(plan) }
  },
  model(plan) {
    const expectedMember = (index: number, firstRevision: number) =>
      plan.inputs === `signed zero`
        ? (index === 0) === plan.reverse
          ? `-0`
          : `+0`
        : {
            timestamp: plan.timestamp,
            member: index,
            revision:
              plan.inputs === `rebuilt Dates` && index === 0
                ? firstRevision
                : 0,
          }
    return extremaCuts.map(({ checkpoint, members, firstRevision }) => ({
      checkpoint,
      allowed: members.map((member) => expectedMember(member, firstRevision)),
    }))
  },
  async driver(plan, observe) {
    type Row = {
      id: number
      group: number
      revision: number
      value: number | Date
    }
    const origin = new WeakMap<Date, { member: number; revision: number }>()
    const makeDate = (member: number, revision: number) => {
      const date = new Date(plan.timestamp)
      origin.set(date, { member, revision })
      return date
    }
    const rows: Array<Row> = [0, 1].map((id) => ({
      id,
      group: plan.group,
      revision: 0,
      value:
        plan.inputs === `signed zero`
          ? (id === 0) === plan.reverse
            ? -0
            : 0
          : plan.inputs === `stored Dates`
            ? makeDate(id, 0)
            : plan.timestamp,
    }))
    const source = createCollection(
      mockSyncCollectionOptions({
        id: `group-extrema-source`,
        getKey: (row: Row) => row.id,
        initialData: rows,
      }),
    )
    const buildSummary = () =>
      createLiveQueryCollection((q) => {
        const input = q.from({ row: source })
        const query =
          plan.inputs === `rebuilt Dates`
            ? q.from({
                row: input.fn.select(({ row }) => ({
                  id: row.id,
                  group: row.group,
                  revision: row.revision,
                  value: makeDate(row.id, row.revision) as number | Date,
                })),
              })
            : input
        return query
          .groupBy(groupKeys(({ row }) => row.group))
          .select(({ row }) => ({
            group: row.group,
            ...(plan.operator === `max`
              ? {}
              : { [plan.minAlias]: min(row.value) }),
            ...(plan.operator === `min` ? {} : { high: max(row.value) }),
          }))
      })
    let live: ReturnType<typeof buildSummary> | undefined
    const recordValue = (value: unknown): unknown =>
      value instanceof Date
        ? { timestamp: value.getTime(), ...origin.get(value) }
        : Object.is(value, -0)
          ? `-0`
          : Object.is(value, 0)
            ? `+0`
            : value
    const record = (checkpoint: string) =>
      observe(
        checkpoint,
        live!.toArray.map((row) => ({
          group: row.group,
          low: recordValue(
            Object.getOwnPropertyDescriptor(row, plan.minAlias)?.value,
          ),
          high: recordValue(row.high),
        })),
      )
    await withOracleCleanup(async () => {
      let checkpoint: string = extremaCuts[0].checkpoint
      try {
        live = buildSummary()
        await live.preload()
        record(checkpoint)
        const writes = [
          [`delete`, rows[0]!],
          [`insert`, { ...rows[0]!, revision: 1 }],
          [`delete`, rows[1]!],
        ] as const
        for (const [index, [type, value]] of writes.entries()) {
          checkpoint = extremaCuts[index + 1]!.checkpoint
          source.utils.begin()
          source.utils.write({ type, value })
          await source.utils.commit()
          record(checkpoint)
        }
        observe(`reach`, exactExtremaState(plan))
      } catch (error) {
        observe(checkpoint, { error: errorName(error) })
      }
    }, [() => live?.cleanup(), () => source.cleanup()])
  },
  check(plan, trace, expected) {
    for (const { checkpoint, allowed } of expected) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      const includes = (value: unknown) =>
        allowed.some(
          (allowedValue) =>
            JSON.stringify(allowedValue) === JSON.stringify(value),
        )
      const row =
        Array.isArray(actual) && actual.length === 1 ? actual[0] : undefined
      if (
        row?.group !== plan.group ||
        (plan.operator === `max`
          ? row?.low !== undefined
          : !includes(row?.low)) ||
        (plan.operator === `min`
          ? row?.high !== undefined
          : !includes(row?.high))
      ) {
        return violation(
          checkpoint,
          `The aggregate lost a current exact extremum.`,
          exactExtremaLaw,
          {
            expected: {
              group: plan.group,
              operator: plan.operator,
              allowed,
            },
            actual,
          },
        )
      }
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` &&
        value === (plan.requiredState ?? exactExtremaState(plan)),
    )
      ? pass
      : violation(
          `reach`,
          `The generated deletion history did not complete.`,
          exactExtremaLaw,
        )
  },
  calibrations: [
    ...extremaConstructions.map(({ name }) => ({
      name: `${name} rejects missing constructed reach`,
      law: exactExtremaLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects a deleted Date instance`,
      law: exactExtremaLaw,
      history: { constructed: `both with stored Dates/0` },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (
            entry.checkpoint !== `after second deletion` ||
            !Array.isArray(entry.value)
          ) {
            return entry
          }
          return {
            ...entry,
            value: entry.value.map((row) => ({
              ...row,
              low: { ...row.low, member: 1 },
            })),
          }
        }),
    },
    {
      name: `rejects a rebuilt Date from the deleted revision of the same row`,
      law: exactExtremaLaw,
      history: { constructed: `both with rebuilt Dates/0` },
      corrupt: (trace) =>
        trace.map((entry) => {
          if (
            entry.checkpoint !== `after second deletion` ||
            !Array.isArray(entry.value)
          ) {
            return entry
          }
          return {
            ...entry,
            value: entry.value.map((row) => ({
              ...row,
              low: { ...row.low, revision: 0 },
            })),
          }
        }),
    },
  ],
})

/** A result union has flat authored columns. Its column named $selected
 * remains a source value when GROUP BY reads it, before grouping computes
 * the query's own selected result. The ordinary-column control has different
 * source values, so choosing the other column cannot satisfy either model.
 * A wrapped aggregate also uses an authored group path with the same spelling
 * as a synthetic aggregate slot. The group key and aggregate remain distinct.
 */
const unionGroupReceivers = [
  `root`,
  `inline include`,
  `Collection include`,
] as const
const unionGroupSelections = [
  `implicit`,
  `explicit`,
  `nongrouped field`,
  `wrapped aggregate`,
  `wrapped reduced slot`,
] as const
const unionGroupColumns = [`authored $selected`, `ordinary column`] as const
const wrappedAggregateField = `__tanstack_group_aggregate_0`
const reducedGroupFields = `__tanstack_group_values`
type UnionGroupHistory = {
  receiver: (typeof unionGroupReceivers)[number]
  selection: (typeof unionGroupSelections)[number]
  column: (typeof unionGroupColumns)[number]
  seed: number
}
type UnionGroupShape = Pick<
  UnionGroupHistory,
  `receiver` | `selection` | `column`
>
const unionGroupState = ({ receiver, selection, column }: UnionGroupShape) =>
  `${receiver}, ${selection} selection, ${
    selection === `wrapped reduced slot` && column === `authored $selected`
      ? `authored reduced-values column`
      : column
  }`
const unionGroupShapes = unionGroupReceivers.flatMap((receiver) =>
  unionGroupSelections.flatMap((selection) =>
    unionGroupColumns.map((column) => ({ receiver, selection, column })),
  ),
)
const unionGroupConstructions = unionGroupShapes.flatMap((receiverShape) =>
  Array.from({ length: 2 }, (_, index) => ({
    receiverShape,
    name: `${unionGroupState(receiverShape)}/${index}`,
  })),
)
const requiredUnionGroup = new WeakMap<UnionGroupHistory, string>()
const flatUnionGroupLaw = `Grouping a result union partitions its authored columns and rejects a nonaggregate projection outside the group.`
type UnionGroupRow = {
  id: number
  owner: number
  group: string
  control: string
}

oracleProperty({
  id: `aggregate.result-union-group-fields`,
  law: {
    statement: flatUnionGroupLaw,
    authority: `The live-query guide's Query-Branch unionAll and groupBy sections, and live-query ARCHITECTURE.md, Identity and route-context transport. GROUP BY reads the source values exposed by the query's input relation.`,
    limits: `Two eager union branches with an authored nested $selected column and a different ordinary column. A joined source supplies a bound correlation field. Observes grouped admission, explicit group rows with direct or wrapped counts, implicit public Collection keys, and implicit inline cardinality.`,
  },
  owns: [
    `src/query/compiler/index.ts#compileQueryInternal`,
    `src/query/compiler/group-by.ts#processGroupBy`,
    `src/query/compiler/group-by.ts#extractNestedAggregates`,
  ],
  histories: {
    arbitrary: fc.record({
      receiver: fc.noShrink(fc.constantFrom(...unionGroupReceivers)),
      selection: fc.noShrink(fc.constantFrom(...unionGroupSelections)),
      column: fc.noShrink(fc.constantFrom(...unionGroupColumns)),
      seed: fc.integer({ min: 0, max: 100 }),
    }),
    runs: 16,
    fixedSeeds: [2326],
    states: unionGroupShapes.map(unionGroupState),
    constructed: unionGroupConstructions.map(({ receiverShape, name }) => ({
      name,
      enters: [unionGroupState(receiverShape)],
      build(sample: UnionGroupHistory) {
        const input = { ...sample, ...receiverShape }
        requiredUnionGroup.set(input, unionGroupState(receiverShape))
        return input
      },
    })),
  },
  resolve(input) {
    const row = (id: number, owner: number, group: string): UnionGroupRow => ({
      id,
      owner,
      group: `projected-${group}-${input.seed}`,
      control: `control-${group}-${input.seed}`,
    })
    return {
      ...input,
      requiredState: requiredUnionGroup.get(input),
      wrapped:
        input.selection === `wrapped aggregate` ||
        input.selection === `wrapped reduced slot`,
      parents: [{ id: 1 }, { id: 2 }],
      left: [row(1, 1, `a`), row(2, 1, `b`), row(3, 2, `a`), row(4, 2, `b`)],
      right: [row(5, 1, `b`), row(6, 2, `a`)],
      moved: row(5, 1, `a`),
    }
  },
  model(plan) {
    if (plan.selection === `nongrouped field`) {
      return { preload: { kind: `nonAggregate`, field: `group` } }
    }
    const expected = (rows: ReadonlyArray<UnionGroupRow>) => {
      const owners =
        plan.receiver === `root` ? [0] : plan.parents.map(({ id }) => id)
      return owners.map((id) => {
        const partition = new Map<string, number>()
        for (const row of rows) {
          if (id !== 0 && row.owner !== id) continue
          const key =
            plan.column === `authored $selected` ? row.group : row.control
          partition.set(key, 1 + (partition.get(key) ?? 0))
        }
        const groups = [...partition.keys()].sort()
        const value =
          plan.selection !== `implicit`
            ? groups.map((group) => ({
                group,
                members: partition.get(group)! + (plan.wrapped ? 1 : 0),
              }))
            : plan.receiver === `inline include`
              ? groups.length
              : groups
        return { id, groups: value }
      })
    }
    return {
      preload: expected([...plan.left, ...plan.right]),
      'group move': expected([...plan.left, plan.moved, plan.right[1]!]),
    }
  },
  async driver(plan, observe) {
    const createSource = (name: string, initialData: Array<UnionGroupRow>) =>
      createCollection(
        mockSyncCollectionOptions<UnionGroupRow>({
          id: `union-group-${name}`,
          getKey: (row) => row.id,
          initialData,
        }),
      )
    const left = createSource(`left`, plan.left)
    const right = createSource(`right`, plan.right)
    const parents = createCollection(
      mockSyncCollectionOptions<{ id: number }>({
        id: `union-group-parents`,
        getKey: (row) => row.id,
        initialData: plan.parents,
      }),
    )
    const anchors = createCollection(
      mockSyncCollectionOptions<{ id: number }>({
        id: `union-group-anchors`,
        getKey: (row) => row.id,
        initialData: plan.parents,
      }),
    )
    const selectedField = plan.wrapped ? wrappedAggregateField : `group`
    const authoredNamespace =
      plan.selection === `wrapped reduced slot`
        ? reducedGroupFields
        : `$selected`
    const projectBranch = (row: {
      id: RefLeaf<number>
      owner: RefLeaf<number>
      group: RefLeaf<string>
      control: RefLeaf<string>
    }) => ({
      id: row.id,
      owner: row.owner,
      $selected: { group: row.group, [wrappedAggregateField]: row.group },
      [reducedGroupFields]: {
        group: row.group,
        [wrappedAggregateField]: row.group,
      },
      ordinary: { group: row.control, [wrappedAggregateField]: row.control },
    })
    const groupedUnion = (
      q: InitialQueryBuilder,
      parentId?: RefLeaf<number>,
    ) => {
      const united = q
        .unionAll(
          q.from({ left }).select(({ left: row }) => projectBranch(row)),
          q.from({ right }).select(({ right: row }) => projectBranch(row)),
        )
        .innerJoin({ anchor: anchors }, ({ owner, anchor }) =>
          eq(owner, anchor.id),
        )
      return (
        parentId === undefined
          ? united
          : united.where(({ anchor }) => eq(anchor.id, parentId))
      ).groupBy(
        groupKeys((refs) =>
          plan.column === `authored $selected`
            ? refs[authoredNamespace][selectedField]
            : refs.ordinary[selectedField],
        ),
      )
    }
    const project = (grouped: ReturnType<typeof groupedUnion>) =>
      grouped.select((refs) => ({
        group:
          (plan.column === `authored $selected`) !==
          (plan.selection === `nongrouped field`)
            ? refs[authoredNamespace][selectedField]
            : refs.ordinary[selectedField],
        members: plan.wrapped ? add(count(refs.id), 1) : count(refs.id),
      }))
    const readExplicit = (rows: ReadonlyArray<unknown>) =>
      rows
        .map((row) => {
          const { group, members } = row as {
            group?: unknown
            members?: unknown
          }
          return { group, members }
        })
        .sort((leftRow, rightRow) =>
          String(leftRow.group).localeCompare(String(rightRow.group)),
        )
    const readCollection = (collection: {
      keys: () => Iterable<unknown>
      toArray: ReadonlyArray<unknown>
    }) =>
      plan.selection !== `implicit`
        ? readExplicit(collection.toArray)
        : [...collection.keys()].sort()
    let cleanup: (() => Promise<void>) | undefined
    const receive = async () => {
      if (plan.receiver === `root`) {
        const collection =
          plan.selection !== `implicit`
            ? createLiveQueryCollection((q) => project(groupedUnion(q)))
            : createLiveQueryCollection((q) => groupedUnion(q))
        cleanup = () => collection.cleanup()
        await collection.preload()
        return () => [{ id: 0, groups: readCollection(collection) }]
      }
      const collection = createLiveQueryCollection((q) =>
        q.from({ parent: parents }).select(({ parent }) => {
          const grouped = groupedUnion(q, parent.id)
          if (plan.receiver === `inline include`) {
            return {
              id: parent.id,
              groups:
                plan.selection !== `implicit`
                  ? toArray(project(grouped))
                  : toArray(grouped),
            }
          }
          return {
            id: parent.id,
            groups:
              plan.selection !== `implicit`
                ? includeWrap(project(grouped))
                : includeWrap(grouped),
          }
        }),
      )
      cleanup = () => collection.cleanup()
      await collection.preload()
      return () =>
        collection.toArray
          .map(({ id, groups }) => ({
            id,
            groups: Array.isArray(groups)
              ? plan.selection !== `implicit`
                ? readExplicit(groups)
                : groups.length
              : readCollection(groups),
          }))
          .sort((leftParent, rightParent) => leftParent.id - rightParent.id)
    }
    await withOracleCleanup(async () => {
      let checkpoint = `preload`
      try {
        const read = await receive()
        observe(checkpoint, read())
        checkpoint = `group move`
        right.utils.begin()
        right.utils.write({ type: `update`, value: plan.moved })
        await right.utils.commit()
        observe(checkpoint, read())
        observe(`reach`, unionGroupState(plan))
      } catch (error) {
        if (
          checkpoint === `preload` &&
          error instanceof NonAggregateExpressionNotInGroupByError
        ) {
          observe(checkpoint, {
            kind: `nonAggregate`,
            field: error.message.includes(`'group'`) ? `group` : undefined,
          })
          observe(`reach`, unionGroupState(plan))
          return
        }
        observe(
          checkpoint,
          error instanceof Error
            ? { name: error.name, message: error.message }
            : error,
        )
      }
    }, [
      () => cleanup?.(),
      () => parents.cleanup(),
      () => anchors.cleanup(),
      () => left.cleanup(),
      () => right.cleanup(),
    ])
  },
  check(plan, trace, expected) {
    for (const [checkpoint, wanted] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
        return violation(
          checkpoint,
          `Grouping lost an authored union field or its contributions.`,
          flatUnionGroupLaw,
          { expected: wanted, actual },
        )
      }
    }
    return trace.find(({ checkpoint }) => checkpoint === `reach`)?.value ===
      (plan.requiredState ?? unionGroupState(plan))
      ? pass
      : violation(
          `reach`,
          `The constructed grouped union receiver was not observed.`,
          flatUnionGroupLaw,
        )
  },
  calibrations: unionGroupConstructions.map(({ name }) => ({
    name: `${name} rejects missing constructed reach`,
    law: flatUnionGroupLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** The grouped SELECT and HAVING evaluators keep a captured source's binding.
 * The ancestor spelling $selected does not refer to the child's projection.
 * Both parents read one child group; changing one parent's bonus changes only
 * that group's projection or HAVING visibility.
 */
const groupedParentAliases = [
  `parent`,
  `$selected`,
  `__tanstack_group_values`,
] as const
const groupedParentReceivers = [`inline include`, `Collection include`] as const
const groupedParentExpressions = [
  `SELECT`,
  `HAVING`,
  `functional HAVING`,
] as const
type GroupedParentHistory = {
  alias: (typeof groupedParentAliases)[number]
  receiver: (typeof groupedParentReceivers)[number]
  expression: (typeof groupedParentExpressions)[number]
  reference: `bound` | `unbound`
  bonus: number
}
type GroupedParentShape = Pick<
  GroupedParentHistory,
  `alias` | `receiver` | `expression` | `reference`
>
const groupedParentState = ({
  alias,
  receiver,
  expression,
  reference,
}: GroupedParentShape) =>
  `${receiver}, ${expression}, ancestor ${alias}${reference === `unbound` ? ` (unbound qualified reference)` : ``}`
const groupedParentShapes: Array<GroupedParentShape> = [
  ...groupedParentAliases.flatMap((alias) =>
    groupedParentReceivers.flatMap((receiver) =>
      groupedParentExpressions
        .filter(
          (expression) =>
            alias !== `$selected` || expression !== `functional HAVING`,
        )
        .map((expression) => ({
          alias,
          receiver,
          expression,
          reference: `bound` as const,
        })),
    ),
  ),
  ...groupedParentReceivers.map((receiver) => ({
    alias: `parent` as const,
    receiver,
    expression: `SELECT` as const,
    reference: `unbound` as const,
  })),
]
const requiredGroupedParent = new WeakMap<GroupedParentHistory, string>()
const groupedParentConstructions = groupedParentShapes.flatMap(
  (receiverShape) =>
    Array.from(
      { length: receiverShape.reference === `unbound` ? 5 : 1 },
      (_, index) => ({
        name: `${groupedParentState(receiverShape)}${receiverShape.reference === `unbound` ? `/${index}` : ``}`,
        enters: [groupedParentState(receiverShape)],
        build(sample: GroupedParentHistory): GroupedParentHistory {
          const input = { ...sample, ...receiverShape }
          requiredGroupedParent.set(input, groupedParentState(receiverShape))
          return input
        },
      }),
    ),
)
const groupedParentBindingLaw = `Grouped SELECT and HAVING evaluate captured parent fields through their lexical binding.`

oracleProperty({
  id: `aggregate.grouped-parent-binding`,
  law: {
    statement: groupedParentBindingLaw,
    authority: `Live-query ARCHITECTURE.md Identity, Route-context transport, and normative laws 1 and 8.`,
    limits: `Two eager parents and one group each. A structured SELECT or HAVING reads the bound ancestor before and after a parent update. The ordinary unshadowed parent alias also receives a qualified PropRef whose optional bindingId is absent. A functional HAVING reads an ordinary or compiler-shaped alias from the projected parent context. Checks the same projection or visibility in inline and Collection-valued includes; unbound shadowed references are outside this grammar.`,
  },
  owns: [
    `src/query/compiler/index.ts#isSourceRef`,
    `src/query/compiler/group-by.ts#processGroupBy`,
    `src/query/compiler/group-by.ts#getGroupEvaluationRow`,
  ],
  histories: {
    arbitrary: fc.oneof(
      fc
        .record({
          alias: fc.noShrink(fc.constantFrom(...groupedParentAliases)),
          receiver: fc.noShrink(fc.constantFrom(...groupedParentReceivers)),
          expression: fc.noShrink(fc.constantFrom(...groupedParentExpressions)),
          bonus: fc.integer({ min: 5, max: 30 }),
          reference: fc.constant(`bound` as const),
        })
        .filter(
          ({ alias, expression }) =>
            alias !== `$selected` || expression !== `functional HAVING`,
        ),
      fc.record({
        alias: fc.constant(`parent` as const),
        receiver: fc.constantFrom(...groupedParentReceivers),
        expression: fc.constant(`SELECT` as const),
        bonus: fc.integer({ min: 5, max: 30 }),
        reference: fc.constant(`unbound` as const),
      }),
    ),
    runs: 16,
    fixedSeeds: [2326],
    states: groupedParentShapes.map(groupedParentState),
    constructed: groupedParentConstructions,
  },
  resolve(input) {
    return {
      ...input,
      requiredState: requiredGroupedParent.get(input),
      parents: [
        { id: 1, bonus: input.bonus },
        { id: 2, bonus: input.bonus + 4 },
      ],
      updated: { id: 1, bonus: input.bonus + 2 },
    }
  },
  model({ parents, updated, expression, bonus }) {
    const expected = (facts: typeof parents) =>
      facts.map(({ id, bonus: captured }) => {
        const score = 1 + captured
        return {
          id,
          groups:
            expression === `SELECT`
              ? [{ kind: `a`, score }]
              : score > bonus + 1
                ? [{ kind: `a`, score: 1 }]
                : [],
        }
      })
    return {
      preload: expected(parents),
      'after parent update': expected([updated, parents[1]!]),
    }
  },
  async driver(plan, observe) {
    const parents = createCollection(
      mockSyncCollectionOptions({
        id: `grouped-binding-parents`,
        getKey: (row: { id: number; bonus: number }) => row.id,
        initialData: plan.parents,
      }),
    )
    const children = createCollection(
      mockSyncCollectionOptions({
        id: `grouped-binding-children`,
        getKey: (row: { id: number; parentId: number; kind: string }) => row.id,
        initialData: [
          { id: 1, parentId: 1, kind: `a` },
          { id: 2, parentId: 2, kind: `a` },
        ],
      }),
    )
    const build = () =>
      createLiveQueryCollection((q) =>
        q.from({ [plan.alias]: parents }).select((refs) => {
          const parent = refs[plan.alias]!
          // PropRef's public IR constructor permits an absent bindingId.
          // Without shadowing, its explicit parent alias still names the
          // route's constant parent field rather than this group's source.
          const parentBonus =
            plan.reference === `unbound`
              ? new PropRef([plan.alias, `bonus`], plan.alias)
              : parent.bonus
          const grouped = q
            .from({ child: children })
            .where(({ child }) => eq(child.parentId, parent.id))
            .groupBy(groupKeys(({ child }) => child.kind))
            .select(({ child }) => ({
              kind: child.kind,
              score:
                plan.expression === `SELECT`
                  ? add(count(child.id), parentBonus)
                  : count(child.id),
              ...(plan.expression === `functional HAVING`
                ? { capturedBonus: parent.bonus }
                : {}),
            }))
          const query =
            plan.expression === `HAVING`
              ? grouped.having(({ child, $selected }) =>
                  and(
                    eq(child.kind, `a`),
                    gt(add($selected.score, parent.bonus), plan.bonus + 1),
                  ),
                )
              : plan.expression === `functional HAVING`
                ? grouped.fn.having((row) => {
                    const ancestor = Object.getOwnPropertyDescriptor(
                      row,
                      plan.alias,
                    )?.value as { bonus: number } | undefined
                    return (
                      ancestor !== undefined &&
                      row.$selected.score + ancestor.bonus > plan.bonus + 1
                    )
                  })
                : grouped
          return {
            id: parent.id,
            groups:
              plan.receiver === `inline include`
                ? toArray(query)
                : includeWrap(query),
          }
        }),
      )
    let live: ReturnType<typeof build> | undefined
    await withOracleCleanup(async () => {
      let checkpoint = `preload`
      try {
        live = build()
        await live.preload()
        const read = () =>
          live!.toArray
            .map(({ id, groups }) => {
              const published: unknown = groups
              const rows: ReadonlyArray<unknown> = Array.isArray(published)
                ? published
                : (published as { toArray: ReadonlyArray<unknown> }).toArray
              return {
                id,
                groups: rows.map((row) => {
                  const { kind, score } = row as {
                    kind?: unknown
                    score?: unknown
                  }
                  return { kind, score }
                }),
              }
            })
            .sort((left, right) => left.id - right.id)
        observe(checkpoint, read())
        checkpoint = `after parent update`
        parents.utils.begin()
        parents.utils.write({ type: `update`, value: plan.updated })
        await parents.utils.commit()
        observe(checkpoint, read())
        observe(`reach`, groupedParentState(plan))
      } catch (error) {
        observe(
          checkpoint,
          error instanceof Error
            ? { name: error.name, message: error.message }
            : error,
        )
      }
    }, [
      () => live?.cleanup(),
      () => parents.cleanup(),
      () => children.cleanup(),
    ])
  },
  check(plan, trace, expected) {
    for (const [checkpoint, wanted] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
        return violation(
          checkpoint,
          `The grouped expression read the wrong ancestor value.`,
          groupedParentBindingLaw,
          { expected: wanted, actual },
        )
      }
    }
    return trace.find(({ checkpoint }) => checkpoint === `reach`)?.value ===
      (plan.requiredState ?? groupedParentState(plan))
      ? pass
      : violation(
          `reach`,
          `The constructed ancestor receiver was not observed.`,
          groupedParentBindingLaw,
        )
  },
  calibrations: groupedParentConstructions.map(({ name }) => ({
    name: `${name} rejects missing constructed reach`,
    law: groupedParentBindingLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** A selection supplies a group key only when the complete expression
 * matches. Shared arguments, argument prefixes and path prefixes do not make
 * an otherwise ungrouped source read a group value.
 */
const groupExpressionShapes = [
  `equal function`,
  `different function name`,
  `different function arity`,
  `different function literal`,
  `shorter input path`,
] as const
type GroupExpressionHistory = {
  shape: (typeof groupExpressionShapes)[number]
  seed: number
}
const requiredGroupExpression = new WeakMap<GroupExpressionHistory, string>()
const groupExpressionMatchLaw = `A grouped SELECT admits its complete group expression and rejects an ungrouped source read that merely shares part of the expression.`

oracleProperty({
  id: `aggregate.group-expression-match`,
  law: {
    statement: groupExpressionMatchLaw,
    authority: `Live-query ARCHITECTURE.md, grouping and aggregation. A group value can use its grouping expression, whose source bindings, function and literal operands are part of the expression.`,
    limits: `Two eager rows in one root group. Compares rebuilt equal function inputs, mismatched function name, arity and literal, and a shorter source path. Observes typed admission or exact grouped output at preload.`,
  },
  owns: [
    `src/query/compiler/group-by.ts#processGroupBy`,
    `src/query/compiler/group-by.ts#expressionsEqual`,
    `src/query/compiler/group-by.ts#replaceGroupByRefsInSelectValue`,
    `src/query/compiler/group-by.ts#replaceGroupByRefsInExpression`,
  ],
  histories: {
    arbitrary: fc.record({
      shape: fc.noShrink(fc.constantFrom(...groupExpressionShapes)),
      seed: fc.integer({ min: 0, max: 50 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: groupExpressionShapes,
    constructed: groupExpressionShapes.map((shape) => ({
      name: shape,
      enters: [shape],
      build(sample: GroupExpressionHistory) {
        const input = { ...sample, shape }
        requiredGroupExpression.set(input, shape)
        return input
      },
    })),
  },
  resolve(input) {
    const label = `label-${input.seed}`
    return {
      ...input,
      requiredState: requiredGroupExpression.get(input),
      label,
      suffix: `-suffix-${input.seed}`,
    }
  },
  model(plan) {
    return plan.shape === `equal function`
      ? [{ value: plan.label + plan.suffix, members: 2 }]
      : `nonAggregate`
  },
  async driver(plan, observe) {
    type Row = {
      id: number
      label: string
      payload: { rank: number; note: string }
    }
    const source = createCollection(
      mockSyncCollectionOptions({
        id: `group-expression-match`,
        getKey: (row: Row) => row.id,
        initialData: [1, 2].map((id) => ({
          id,
          label: plan.label,
          payload: { rank: plan.seed, note: `member-${id}` },
        })),
      }),
    )
    const build = () =>
      createLiveQueryCollection((q) =>
        q
          .from({ row: source })
          .groupBy(
            groupKeys(({ row }) =>
              plan.shape === `shorter input path`
                ? row.payload.rank
                : concat(row.label, plan.suffix),
            ),
          )
          .select(({ row }) => {
            let value
            switch (plan.shape) {
              case `equal function`:
                value = concat(row.label, plan.suffix)
                break
              case `different function name`:
                value = coalesce(row.label, plan.suffix)
                break
              case `different function arity`:
                value = concat(row.label)
                break
              case `different function literal`:
                value = concat(row.label, `${plan.suffix}!`)
                break
              case `shorter input path`:
                value = row.payload
                break
            }
            return { value, members: count(row.id) }
          }),
      )
    let live: ReturnType<typeof build> | undefined
    await withOracleCleanup(async () => {
      try {
        live = build()
        await live.preload()
        observe(
          `preload`,
          live.toArray.map(({ value, members }) => ({ value, members })),
        )
      } catch (error) {
        observe(`preload`, errorName(error))
      }
      observe(`reach`, plan.shape)
    }, [() => live?.cleanup(), () => source.cleanup()])
  },
  check(plan, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `preload`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `preload`,
        `Group expression matching changed admission or the group value.`,
        groupExpressionMatchLaw,
        { expected, actual },
      )
    return trace.find(({ checkpoint }) => checkpoint === `reach`)?.value ===
      (plan.requiredState ?? plan.shape)
      ? pass
      : violation(
          `reach`,
          `The constructed grouping expression was not observed.`,
          groupExpressionMatchLaw,
        )
  },
  calibrations: groupExpressionShapes.map((name) => ({
    name: `${name} rejects missing constructed reach`,
    law: groupExpressionMatchLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/** A projection conditional evaluates its condition and selected branch
 * over the same current group. A nonmatching projection with no default
 * supplies undefined. Changing each group's membership selects a different
 * branch without changing its key. A direct aggregate can have any authored
 * alias, including a spelling that would collide with a nested aggregate's
 * internal slot if that slot lost its namespace.
 */
const conditionalGroupAliases = [
  `total`,
  `__tanstack_group_aggregate_0`,
  `undefined0`,
] as const
type ConditionalGroupHistory = {
  fallback: boolean
  directAlias: (typeof conditionalGroupAliases)[number]
  target: number
  firstValue: number
}
type ConditionalGroupShape = Pick<
  ConditionalGroupHistory,
  `fallback` | `directAlias`
>
const conditionalGroupState = ({
  fallback,
  directAlias,
}: ConditionalGroupShape) =>
  `${fallback ? `projection default` : `no projection default`}${
    directAlias === `total` ? `` : ` with alias ${directAlias}`
  }`
const conditionalGroupShapes = [false, true].flatMap((fallback) =>
  conditionalGroupAliases.map((directAlias) => ({ fallback, directAlias })),
)
const conditionalGroupObligations = new WeakMap<
  ConditionalGroupHistory,
  string
>()
const conditionalGroupLaw = `A grouped projection condition and the branch it chooses each use the group's current members.`

oracleProperty({
  id: `aggregate.conditional-group-projection`,
  law: {
    statement: conditionalGroupLaw,
    authority: `Live-query ARCHITECTURE.md, Grouping and Aggregation. The caseWhen projection contract specifies undefined when no branch matches and no default is present.`,
    limits: `Two eager groups in a root Collection. The condition reads count and the group key. The matching branch and optional default both return the group key, with sum and max respectively. The sum also appears as a direct field with an ordinary or compiler-shaped alias. Observes preload, adding a member to the first group and deleting one from the second group.`,
  },
  owns: [
    `src/query/compiler/group-by.ts#processGroupBy`,
    `src/query/compiler/group-by.ts#createInternalGroupFields`,
    `src/query/compiler/group-by.ts#extractNestedAggregates`,
    `src/query/compiler/group-by.ts#compileGroupedConditionalSelect`,
  ],
  histories: {
    arbitrary: fc.record({
      fallback: fc.boolean(),
      directAlias: fc.noShrink(fc.constantFrom(...conditionalGroupAliases)),
      target: fc.integer({ min: 2, max: 4 }),
      firstValue: fc.integer({ min: 2, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [2326],
    states: conditionalGroupShapes.map(conditionalGroupState),
    constructed: conditionalGroupShapes.map((shape) => {
      const state = conditionalGroupState(shape)
      return {
        name: state,
        enters: [state],
        build(sample: ConditionalGroupHistory) {
          const input = { ...sample, ...shape }
          conditionalGroupObligations.set(input, state)
          return input
        },
      }
    }),
  },
  resolve(input) {
    const members = (group: string, start: number, length: number) =>
      Array.from({ length }, (_, position) => ({
        group,
        id: start + position,
        value: input.firstValue + start + position,
      }))
    const first = members(`first`, 1, input.target + 1)
    const second = members(`second`, 10, input.target + 1)
    return {
      ...input,
      requiredState: conditionalGroupObligations.get(input),
      initial: [...first.slice(1), ...second],
      added: first[0]!,
      removed: second[0]!,
    }
  },
  model(plan) {
    const expected = (rows: typeof plan.initial) =>
      [`first`, `second`].map((group) => {
        const values = rows
          .filter((row) => row.group === group)
          .map((row) => row.value)
        const direct = values.reduce((total, item) => total + item, 0)
        const value =
          values.length === plan.target
            ? direct
            : plan.fallback
              ? Math.max(...values)
              : undefined
        return {
          group,
          choice: value === undefined ? undefined : { value, group },
          direct,
        }
      })
    const afterAdd = [...plan.initial, plan.added]
    return {
      preload: expected(plan.initial),
      added: expected(afterAdd),
      removed: expected(afterAdd.filter((row) => row.id !== plan.removed.id)),
    }
  },
  async driver(plan, observe) {
    const source = createCollection(
      mockSyncCollectionOptions({
        id: `conditional-group-projection`,
        getKey: (row: (typeof plan.initial)[number]) => row.id,
        initialData: plan.initial,
      }),
    )
    const build = () =>
      createLiveQueryCollection((q) =>
        q
          .from({ row: source })
          .groupBy(groupKeys(({ row }) => row.group))
          .select(({ row }) => {
            const when = and(
              eq(count(row.id), plan.target),
              inArray(row.group, [`first`, `second`]),
            )
            const then = { value: sum(row.value), group: row.group }
            return {
              group: row.group,
              choice: plan.fallback
                ? caseWhen(when, then, {
                    value: max(row.value),
                    group: row.group,
                  })
                : caseWhen(when, then),
              [plan.directAlias]: sum(row.value),
            }
          }),
      )
    let live: ReturnType<typeof build> | undefined
    let checkpoint = `preload`
    await withOracleCleanup(async () => {
      try {
        live = build()
        await live.preload()
        const read = () =>
          live!.toArray
            .map((row) => ({
              group: row.group,
              choice: row.choice,
              direct: Object.getOwnPropertyDescriptor(row, plan.directAlias)
                ?.value,
            }))
            .sort((left, right) =>
              String(left.group).localeCompare(String(right.group)),
            )
        observe(checkpoint, read())
        checkpoint = `added`
        source.utils.begin()
        source.utils.write({ type: `insert`, value: plan.added })
        await source.utils.commit()
        observe(checkpoint, read())
        checkpoint = `removed`
        source.utils.begin()
        source.utils.write({ type: `delete`, value: plan.removed })
        await source.utils.commit()
        observe(checkpoint, read())
        observe(`reach`, conditionalGroupState(plan))
      } catch (error) {
        observe(checkpoint, { error: errorName(error) })
      }
    }, [() => live?.cleanup(), () => source.cleanup()])
  },
  check(plan, trace, expected) {
    for (const [checkpoint, wanted] of Object.entries({
      ...expected,
      reach: plan.requiredState ?? conditionalGroupState(plan),
    })) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(wanted) !== JSON.stringify(actual))
        return violation(
          checkpoint,
          `The grouped conditional chose the wrong branch or aggregate.`,
          conditionalGroupLaw,
          { expected: wanted, actual },
        )
    }
    return pass
  },
  calibrations: conditionalGroupShapes
    .map(conditionalGroupState)
    .map((name) => ({
      name: `${name} rejects missing constructed reach`,
      law: conditionalGroupLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
})

/** A HAVING callback sees the inputs in scope when it is declared. Before
 * SELECT, a field can denote an input group key. After SELECT, $selected
 * reads that query's projection, even when the input has the same path.
 * A direct HAVING aggregate reads the selected aggregate with that path.
 */
const havingScopeInputs = [`flat result union`, `bound source`] as const
const havingScopeColumns = [`$selected`, `ordinary`] as const
const havingScopePlacements = [`root`, `query source`] as const
const havingScopePredicates = [
  `before SELECT`,
  `after SELECT`,
  `after SELECT by descriptor`,
  `direct HAVING aggregate`,
  `direct HAVING with different operator`,
  `direct HAVING with different operand`,
] as const
function isUnselectedHavingAggregate(
  predicate: (typeof havingScopePredicates)[number],
) {
  return (
    predicate === `direct HAVING with different operator` ||
    predicate === `direct HAVING with different operand`
  )
}
type HavingScopeShape = {
  input: (typeof havingScopeInputs)[number]
  column: (typeof havingScopeColumns)[number]
  placement: (typeof havingScopePlacements)[number]
  predicate: (typeof havingScopePredicates)[number]
}
type HavingScopeHistory = HavingScopeShape & { seed: number }
const havingScopeState = ({
  input,
  column,
  placement,
  predicate,
}: HavingScopeShape) =>
  `${placement === `root` ? `` : `${placement}, `}${input}, ${column}, ${predicate}`
const havingScopeShapes = havingScopePlacements.flatMap((placement) =>
  havingScopeInputs.flatMap((input) =>
    havingScopeColumns.flatMap((column) =>
      havingScopePredicates.map((predicate) => ({
        input,
        column,
        placement,
        predicate,
      })),
    ),
  ),
)
const requiredHavingScope = new WeakMap<HavingScopeHistory, string>()
const havingScopeLaw = `Structured HAVING reads references in their authored scope, including the owning SELECT result.`

oracleProperty({
  id: `aggregate.having-reference-scope`,
  law: {
    statement: havingScopeLaw,
    authority: `Live-query guide, Having Clauses and Query-Branch unionAll. The callback receives input references and exposes the result through $selected once a SELECT is present.`,
    limits: `An eager grouped plan reads a bound source or the flat rows of a result union, at the root or as another query's source. A projected value and its input group field disagree. The callback reads the projected alias directly or through its descriptor, exercises reference metadata reflection, and reads the same field twice. A direct aggregate can match the selection or differ by operator or operand. Observes typed admission, group values and counts at preload and after a source update.`,
  },
  owns: [
    `src/query/builder/index.ts#BaseQueryBuilder.having`,
    `src/query/builder/ref-proxy.ts#createRefProxyWithSelected`,
    `src/query/compiler/group-by.ts#processGroupBy`,
    `src/query/compiler/group-by.ts#expressionsEqual`,
    `src/query/compiler/group-by.ts#replaceGroupByRefsInExpression`,
    `src/query/compiler/group-by.ts#replaceAggregatesByRefs`,
    `src/query/compiler/group-by.ts#aggregatesEqual`,
    `src/query/compiler/index.ts#compileQueryInternal`,
  ],
  histories: {
    arbitrary: fc.record({
      input: fc.noShrink(fc.constantFrom(...havingScopeInputs)),
      column: fc.noShrink(fc.constantFrom(...havingScopeColumns)),
      placement: fc.noShrink(fc.constantFrom(...havingScopePlacements)),
      predicate: fc.noShrink(fc.constantFrom(...havingScopePredicates)),
      seed: fc.integer({ min: 0, max: 100 }),
    }),
    runs: 16,
    fixedSeeds: [2326],
    states: havingScopeShapes.map(havingScopeState),
    constructed: havingScopeShapes.map((shape) => ({
      name: havingScopeState(shape),
      enters: [havingScopeState(shape)],
      build(sample: HavingScopeHistory) {
        const history = { ...sample, ...shape }
        requiredHavingScope.set(history, havingScopeState(shape))
        return history
      },
    })),
  },
  resolve(input) {
    const first = `first-${input.seed}`
    const second = `second-${input.seed}`
    return {
      ...input,
      requiredState: requiredHavingScope.get(input),
      first,
      second,
      left: [
        { id: 1, group: first },
        { id: 2, group: second },
      ],
      right: [
        { id: 3, group: first },
        { id: 4, group: second },
      ],
      moved: { id: 4, group: first },
    }
  },
  model(plan) {
    if (isUnselectedHavingAggregate(plan.predicate))
      return { preload: { error: `aggregateNotInSelect` } }
    const expected = (rows: typeof plan.left) =>
      [plan.first, plan.second].flatMap<{
        original: string
        group: string | number
        members: number
      }>((original, index) => {
        const members = rows.filter((row) => row.group === original).length
        const group = index === 0 ? plan.second : plan.first
        if (plan.predicate === `direct HAVING aggregate`) {
          return members > 1 ? [{ original, group: members, members }] : []
        }
        const comparison = plan.predicate === `before SELECT` ? original : group
        return comparison === plan.first ? [{ original, group, members }] : []
      })
    return {
      preload: expected([...plan.left, ...plan.right]),
      'after group move': expected([...plan.left, plan.right[0]!, plan.moved]),
    }
  },
  async driver(plan, observe) {
    type Row = { id: number; group: string }
    const source = (name: string, initialData: Array<Row>) =>
      createCollection(
        mockSyncCollectionOptions({
          id: `having-scope-${name}`,
          getKey: (row: Row) => row.id,
          initialData,
        }),
      )
    const left = source(`left`, plan.left)
    const right = source(`right`, plan.right)
    const bound = source(`bound`, [...plan.left, ...plan.right])
    const readsInput = plan.predicate === `before SELECT`
    const directAggregate =
      plan.predicate === `direct HAVING aggregate` ||
      isUnselectedHavingAggregate(plan.predicate)
    const directPredicate = (id: RefLeaf<number>, group: RefLeaf<string>) =>
      gt(
        plan.predicate === `direct HAVING with different operator`
          ? sum(id)
          : count(
              plan.predicate === `direct HAVING with different operand`
                ? group
                : id,
            ),
        1,
      )
    const invert = (input: RefLeaf<string>) =>
      caseWhen(eq(input, plan.first), plan.second, plan.first)
    const projectedPredicate = (refs: {
      $selected: { group: RefLeaf<string | number> }
    }) => {
      if (plan.predicate !== `after SELECT by descriptor`)
        return eq(refs.$selected.group, plan.first)
      const aliases = Object.keys(refs)
      const projected = Object.getOwnPropertyDescriptor(refs, `$selected`)
        ?.value as typeof refs.$selected | undefined
      if (
        aliases.filter((name) => name === `$selected`).length !== 1 ||
        !Reflect.has(refs, `$selected`) ||
        projected === undefined ||
        projected !== refs.$selected ||
        Reflect.has(refs, `missingScope`) ||
        Object.getOwnPropertyDescriptor(refs, `missingScope`) !== undefined ||
        (plan.input === `bound source` &&
          plan.column !== `$selected` &&
          (!aliases.includes(plan.column) ||
            !Reflect.has(refs, plan.column) ||
            Reflect.get(refs, plan.column) === undefined))
      ) {
        throw new Error(`HAVING did not expose its declared aliases.`)
      }
      const group = projected.group
      const metadata = [
        `__refProxy`,
        `__path`,
        `__sourceAlias`,
        `__bindingId`,
        `__type`,
      ]
      const exposed = metadata.every((name) => {
        const descriptor = Object.getOwnPropertyDescriptor(group, name)
        return (
          Reflect.has(group, name) &&
          descriptor?.enumerable === false &&
          descriptor.configurable === true &&
          descriptor.value === undefined
        )
      })
      // A symbol attached through ordinary reflection is outside the string
      // reference path grammar. The callback can still inspect that symbol.
      const probe = Symbol(`selected reference observation`)
      Object.defineProperty(group, probe, {
        value: plan.seed,
        configurable: true,
      })
      if (
        group !== projected.group ||
        !exposed ||
        Reflect.has(group, `missingField`) ||
        Reflect.get(group, `__refProxy`) !== true ||
        Reflect.get(group, `__type`) !== undefined ||
        Reflect.get(group, `__bindingId`) !== undefined ||
        !Reflect.has(group, probe) ||
        Reflect.get(group, probe) !== plan.seed ||
        Object.getOwnPropertyDescriptor(group, probe)?.value !== plan.seed ||
        Reflect.ownKeys(group).some((key) => key !== probe)
      ) {
        throw new Error(`HAVING changed reflection on its projected reference.`)
      }
      return eq(group, plan.first)
    }
    const buildBound = (q: InitialQueryBuilder) => {
      const grouped = q
        .from({ [plan.column]: bound })
        .groupBy(groupKeys((refs) => refs[plan.column]!.group))
      const filtered =
        readsInput || directAggregate
          ? grouped.having((refs) => {
              const row = refs[plan.column]!
              return directAggregate
                ? directPredicate(row.id, row.group)
                : eq(row.group, plan.first)
            })
          : grouped
      const projected = filtered.select((refs) => {
        const row = refs[plan.column]!
        return {
          original: row.group,
          group: directAggregate ? count(row.id) : invert(row.group),
          members: count(row.id),
        }
      })
      return readsInput || directAggregate
        ? projected
        : projected.having(projectedPredicate)
    }
    const buildUnion = (q: InitialQueryBuilder) => {
      const branch = ({
        id,
        group,
      }: {
        id: RefLeaf<number>
        group: RefLeaf<string>
      }) => ({
        id,
        $selected: { group },
        ordinary: { group },
      })
      const grouped = q
        .unionAll(
          q.from({ left }).select(({ left: row }) => branch(row)),
          q.from({ right }).select(({ right: row }) => branch(row)),
        )
        .groupBy(groupKeys((refs) => refs[plan.column].group))
      const filtered =
        readsInput || directAggregate
          ? grouped.having((refs) =>
              directAggregate
                ? directPredicate(refs.id, refs[plan.column].group)
                : eq(refs[plan.column].group, plan.first),
            )
          : grouped
      const projected = filtered.select((refs) => ({
        original: refs[plan.column].group,
        group: directAggregate
          ? count(refs.id)
          : invert(refs[plan.column].group),
        members: count(refs.id),
      }))
      return readsInput || directAggregate
        ? projected
        : projected.having(projectedPredicate)
    }
    const projectGroupedSource = ({
      grouped,
    }: {
      grouped: {
        original: RefLeaf<string>
        group: RefLeaf<string | number>
        members: RefLeaf<number>
      }
    }) => ({
      original: grouped.original,
      group: grouped.group,
      members: grouped.members,
    })
    const build = () => {
      if (plan.placement === `query source`) {
        return plan.input === `bound source`
          ? createLiveQueryCollection((q) =>
              q.from({ grouped: buildBound(q) }).select(projectGroupedSource),
            )
          : createLiveQueryCollection((q) =>
              q.from({ grouped: buildUnion(q) }).select(projectGroupedSource),
            )
      }
      return plan.input === `bound source`
        ? createLiveQueryCollection(buildBound)
        : createLiveQueryCollection(buildUnion)
    }
    let live: ReturnType<typeof build> | undefined
    await withOracleCleanup(async () => {
      let checkpoint = `preload`
      try {
        live = build()
        await live.preload()
        const read = () =>
          live!.toArray
            .map(({ original, group, members }) => ({
              original,
              group,
              members,
            }))
            .sort((a, b) => a.original.localeCompare(b.original))
        observe(checkpoint, read())
        checkpoint = `after group move`
        const active = plan.input === `bound source` ? bound : right
        active.utils.begin()
        active.utils.write({ type: `update`, value: plan.moved })
        await active.utils.commit()
        observe(checkpoint, read())
        observe(`reach`, havingScopeState(plan))
      } catch (error) {
        const admission = errorName(error)
        if (checkpoint === `preload` && admission === `aggregateNotInSelect`) {
          observe(checkpoint, { error: admission })
          observe(`reach`, havingScopeState(plan))
          return
        }
        observe(
          checkpoint,
          error instanceof Error
            ? { error: error.name, message: error.message }
            : { error },
        )
      }
    }, [
      () => live?.cleanup(),
      () => bound.cleanup(),
      () => left.cleanup(),
      () => right.cleanup(),
    ])
  },
  check(plan, trace, expected) {
    for (const [checkpoint, wanted] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
        return violation(
          checkpoint,
          `HAVING selected groups using the wrong reference scope.`,
          havingScopeLaw,
          { expected: wanted, actual },
        )
      }
    }
    return trace.find(({ checkpoint }) => checkpoint === `reach`)?.value ===
      (plan.requiredState ?? havingScopeState(plan))
      ? pass
      : violation(
          `reach`,
          `The authored HAVING history did not complete.`,
          havingScopeLaw,
        )
  },
  calibrations: havingScopeShapes.map((shape) => ({
    name: `${havingScopeState(shape)} rejects missing constructed reach`,
    law: havingScopeLaw,
    history: { constructed: havingScopeState(shape) },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})
