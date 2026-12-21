/**
 * The production driver of `predicatesOracle`. It builds a history's live
 * query over the adapter's on-demand collection with the public query API,
 * awaits `preload()`, and records two observations: `fixture`, the captured
 * rows of the history's table (the input the model reads), and
 * `PUBLIC_ROWS`, the query's `[key, row]` entries at that checkpoint. A
 * production error is recorded as `error`, so the check rejects it. The
 * driver imports nothing from the oracle framework, so the WebView witness
 * runs it too.
 */
import {
  and,
  coalesce,
  createLiveQueryCollection,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNull,
  like,
  lower,
  lt,
  lte,
  not,
  or,
} from '../index.js'
import { PUBLIC_ROWS } from './options.js'
import { dateMsOf, stringOf, tableFields } from './predicates-model-oracle.js'
import type { Collection } from '../collection/index.js'
import type { BasicExpression } from '../query/ir.js'
import type {
  EncodedRow,
  FixtureTable,
  Predicate,
  PredicateHistory,
  ScalarValue,
  StringValue,
} from './predicates-model-oracle.js'
import type { GetCollectionOracleConfig } from './types.js'

/**
 * A row as data: Dates become `{ date: <ms> }`. A field outside the table's
 * schema, other than the live-query virtual properties, is recorded under
 * `EXTRA_FIELDS`, so a row that carries one differs from its fixture row,
 * and `FIELD_KINDS` names the fields that hold a Date or no value.
 */
export function encodeRow(table: FixtureTable, row: object): EncodedRow {
  return encodeFields(tableFields[table], row)
}

/** The live-query guide's "Virtual properties", present on every row. */
export const virtualProperties = new Set([
  `$key`,
  `$origin`,
  `$hasPendingWrites`,
  `$collectionId`,
])

/** The entry under which a row's fields outside its schema are recorded. */
export const EXTRA_FIELDS = `(fields outside the schema)`

/**
 * The entry that names each field holding a Date or no value, so neither
 * encoding matches a plain value: a plain object `{ date: 5 }` is not the
 * Date 5, and the string `(missing)` is not a missing field.
 */
export const FIELD_KINDS = `(field kinds)`

/** A row's `fields` as data: Dates become `{ date: <ms> }`. */
export function encodeFields(
  fields: ReadonlyArray<string>,
  row: object,
): EncodedRow {
  const source = row as Record<string, unknown>
  const kinds = Object.fromEntries(
    fields.flatMap((field) => {
      const value = source[field]
      return value instanceof Date
        ? [[field, `Date`]]
        : value === undefined
          ? [[field, `missing`]]
          : []
    }),
  )
  const encoded: EncodedRow = Object.fromEntries(
    fields.map((field) => {
      const value = source[field]
      return [
        field,
        value instanceof Date
          ? { date: value.getTime() }
          : value === undefined
            ? `(missing)`
            : structuredClone(value),
      ]
    }),
  )
  const schema = new Set(fields)
  const extra = Object.keys(source).filter(
    (key) => !schema.has(key) && !virtualProperties.has(key),
  )
  if (extra.length > 0) encoded[EXTRA_FIELDS] = extra.sort()
  if (Object.keys(kinds).length > 0) encoded[FIELD_KINDS] = kinds
  return encoded
}

// A field reference of the query's single source. The builder types each
// field from the source's row type; this driver addresses fields by name, and
// a dotted name (`metadata.score`) by the path of a JSON member.
type FieldRef = Parameters<typeof eq>[0]
export type Row = Record<string, FieldRef>
const refOf = (row: Row, field: string): FieldRef =>
  field
    .split(`.`)
    .reduce<unknown>(
      (ref, key) => (ref as Record<string, unknown>)[key],
      row,
    ) as FieldRef

const comparisons = { eq, gt, gte, lt, lte }

function valueOf(
  value: ScalarValue | StringValue,
  rows: ReadonlyArray<EncodedRow>,
): unknown {
  if (typeof value === `object` && `template` in value) return stringOf(value)
  if (typeof value === `object` && `ref` in value)
    return new Date(dateMsOf(value, rows))
  return value
}

export function expressionOf(
  predicate: Predicate,
  row: Row,
  rows: ReadonlyArray<EncodedRow>,
): BasicExpression<boolean> {
  switch (predicate.kind) {
    case `compare`:
      return comparisons[predicate.op](
        refOf(row, predicate.field),
        valueOf(predicate.value, rows) as never,
      )
    case `like`: {
      const field = refOf(row, predicate.field)
      const operand = predicate.lower ? lower(field as never) : field
      const pattern = predicate.pattern.join(``)
      return predicate.op === `like`
        ? like(operand as never, pattern)
        : ilike(operand as never, pattern)
    }
    case `in`:
      return inArray(
        refOf(row, predicate.field),
        predicate.values.map((value) =>
          value === null ? null : valueOf(value, rows),
        ) as never,
      )
    case `inList`:
      return inArray(
        refOf(row, predicate.field),
        coalesce(refOf(row, predicate.list), predicate.fallback) as never,
      )
    case `isNull`:
      return isNull(refOf(row, predicate.field))
    case `truth`:
      return eq(expressionOf(predicate.arg, row, rows), predicate.value)
    case `not`:
      return not(expressionOf(predicate.arg, row, rows))
    case `and`:
    case `or`: {
      const [first, second, ...rest] = predicate.args.map((arg) =>
        expressionOf(arg, row, rows),
      )
      return (predicate.kind === `and` ? and : or)(first!, second!, ...rest)
    }
  }
}

export async function observePredicateQuery(
  getConfig: GetCollectionOracleConfig,
  history: PredicateHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const config = await getConfig()
  const fixtureRows = config
    .fixture()
    [history.table].map((row) => encodeRow(history.table, row))
  observe(`fixture`, fixtureRows)
  // The history names its fields as strings, so the driver reads the source
  // as a record of fields rather than as its User or Post row type.
  const source = config.collections.onDemand[
    history.table
  ] as unknown as Collection<Record<string, unknown>>
  let query: ReturnType<typeof createLiveQueryCollection> | undefined
  try {
    query = createLiveQueryCollection((q) => {
      let builder = q.from({ row: source })
      for (const predicate of history.wheres)
        builder = builder.where(({ row }) =>
          expressionOf(predicate, row as unknown as Row, fixtureRows),
        )
      const order = history.order
      if (order === null) return builder
      const ordered = builder.orderBy(
        ({ row }) => (row as unknown as Row)[order.field]!,
        { direction: order.direction, stringSort: `lexical` },
      )
      return order.limit === null ? ordered : ordered.limit(order.limit)
    })
    await query.preload()
    observe(
      PUBLIC_ROWS,
      [...query.entries()].map(([key, row]) => [
        key,
        encodeRow(history.table, row as object),
      ]),
    )
  } catch (error) {
    observe(`error`, error instanceof Error ? error.message : String(error))
  } finally {
    try {
      await query?.cleanup()
    } catch (error) {
      observe(
        `cleanup error`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }
}
