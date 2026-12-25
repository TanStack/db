/**
 * # Index-Based Query Optimization
 *
 * This module provides utilities for optimizing query expressions by leveraging
 * available indexes to quickly find matching keys instead of scanning all data.
 *
 * This is different from the query structure optimizer in `query/optimizer.ts`
 * which rewrites query IR structure. This module focuses on using indexes during
 * query execution to speed up data filtering.
 *
 * ## Key Features:
 * - Uses indexes to find matching keys for WHERE conditions
 * - Supports AND/OR logic with set operations
 * - Handles range queries (eq, gt, gte, lt, lte)
 * - Optimizes IN array expressions
 */

import { DEFAULT_COMPARE_OPTIONS } from '../utils.js'
import { ReverseIndex } from '../indexes/reverse-index.js'
import { hasVirtualPropPath } from '../virtual-props.js'
import { createFilterFunctionFromExpression } from '../collection/change-events.js'
import { splitAndClauses } from '../query/optimizer.js'
import {
  readExactBucket,
  reversedRangeOperation,
  supportsOrderedIndexStructure,
  supportsOrderedRange,
} from '../indexes/index-runtime.js'
import { ascComparator } from './comparison.js'
import type { CompareOptions } from '../query/builder/types.js'
import type {
  IndexReader,
  KeyBucket,
  RangeOperation,
} from '../indexes/base-index.js'
import type { RangeQueryOptions } from '../indexes/btree-index.js'
import type { BasicExpression, Func } from '../query/ir.js'
import type { CollectionLike } from '../types.js'
import type { CollectionImpl } from '../collection/index.js'

export { supportsOrderedIndexStructure, supportsOrderedRange }

/**
 * Result of index-based query optimization
 */
export interface OptimizationResult<TKey> {
  canOptimize: boolean
  matchingKeys: Set<TKey>
  /**
   * Whether `matchingKeys` is exactly the set of keys matching the expression.
   * When `false`, the keys are a superset of the true result (some conditions
   * could not be served by an index) and each row must be re-checked against
   * the full expression before being included in the result.
   */
  isExact: boolean
}

type IndexedMatch<TKey> = {
  matchingKeys: KeyBucket<TKey>
  isExact: boolean
}

/**
 * Read through a leading value already admitted for finite continuation.
 * The loader completes an inexpressible boundary before it can count a prefix.
 */
export function readOrderedPrefixKeys<TKey extends string | number>(
  index: IndexReader<TKey>,
  value: unknown,
  nullsFirst: boolean,
): Set<TKey> {
  const reversed = index instanceof ReverseIndex
  // A reverse reader's physical nullish group is at the opposite end.
  // Exclude that later group by bounds, without materializing its keys.
  if (reversed && !nullsFirst)
    return index.rangeQuery({
      from: undefined,
      fromInclusive: false,
      to: value,
    })
  const keys = index.rangeQuery({ to: value })
  // Combine the required prefix without changing either input range.
  return reversed
    ? new Set([...keys, ...index.rangeQuery({ from: undefined })])
    : keys
}

/**
 * Count source rows through a leading value in index order: visible rows that
 * match the predicate, without an optimistic overlay. Only source rows can
 * establish a provider offset.
 */
export function countOrderedPrefixRows<TKey extends string | number>(
  index: IndexReader<TKey>,
  value: unknown,
  nullsFirst: boolean,
  collection: Pick<CollectionImpl<any, TKey>, `get` | `_hasOptimisticOverlay`>,
  where?: BasicExpression<boolean>,
): number {
  const matches = where ? createFilterFunctionFromExpression(where) : undefined
  let count = 0
  for (const key of readOrderedPrefixKeys(index, value, nullsFirst)) {
    const row = collection.get(key)
    if (
      row !== undefined &&
      (matches?.(row) ?? true) &&
      !collection._hasOptimisticOverlay(key)
    )
      count++
  }
  return count
}

/** Finds the first usable index matching a field path and comparison options. */
export function findIndexForField<TKey extends string | number>(
  collection: CollectionLike<any, TKey>,
  fieldPath: Array<string>,
  compareOptions?: CompareOptions,
  canUse?: (index: IndexReader<TKey>) => boolean,
): IndexReader<TKey> | undefined {
  if (hasVirtualPropPath(fieldPath)) {
    return undefined
  }
  const compareOpts = compareOptions ?? {
    ...DEFAULT_COMPARE_OPTIONS,
    ...collection.compareOptions,
  }

  for (const index of collection.indexes.values()) {
    if (
      index.matchesField(fieldPath) &&
      index.matchesCompareOptions(compareOpts)
    ) {
      const reader = !index.matchesDirection(compareOpts.direction)
        ? // Reversing the index also reverses where it keeps nulls, so the
          // reader moves them back to the requested end.
          new ReverseIndex(index, compareOpts.nulls === `first`, true)
        : index
      if (!canUse || canUse(reader)) return reader
    }
  }
  return undefined
}

/** Predicate ranges use ascending value order; physical null placement is free. */
function findPredicateIndex<T extends object, TKey extends string | number>(
  collection: CollectionLike<T, TKey>,
  fieldPath: Array<string>,
  canUse?: (index: IndexReader<TKey>) => boolean,
): IndexReader<TKey> | undefined {
  const options = {
    ...DEFAULT_COMPARE_OPTIONS,
    ...collection.compareOptions,
    direction: `asc` as const,
  }
  return (
    findIndexForField(collection, fieldPath, options, canUse) ??
    findIndexForField(
      collection,
      fieldPath,
      { ...options, nulls: options.nulls === `first` ? `last` : `first` },
      canUse,
    )
  )
}

/**
 * Intersects multiple sets (AND logic)
 */
function intersectSets<T>(sets: Array<KeyBucket<T>>): Set<T> {
  const result = new Set<T>()
  const [smallest, ...others] = sets.sort((a, b) => a.size - b.size)
  for (const key of smallest!.keys())
    if (others.every((set) => set.has(key))) result.add(key)
  return result
}

/**
 * Unions multiple sets (OR logic)
 */
function unionSets<T>(sets: Array<KeyBucket<T>>): Set<T> {
  const result = new Set<T>()
  for (const set of sets) {
    for (const item of set.keys()) {
      result.add(item)
    }
  }
  return result
}

/**
 * Whether a value can be matched exactly by an index lookup, i.e. the index
 * result for it is not a superset that the caller must re-filter.
 *
 * Only `null`/`undefined` are inexact: the WHERE evaluator's three-valued logic
 * makes any comparison against them UNKNOWN, yet a BTree index stores and
 * returns rows with nullish keys (they sort to the nulls end), so a result that
 * could include such rows must be re-filtered.
 *
 * `NaN` and invalid Dates are exact: under the engine's PostgreSQL float
 * semantics they are equal to themselves and ordered (greatest non-null value),
 * so the evaluator and the index agree on them and no re-filtering is needed.
 */
function isExactComparisonValue(value: unknown): boolean {
  return value != null
}

/**
 * Whether the collection orders strings differently from the WHERE
 * evaluator's lexical relational operators.
 *
 * Locale and custom string indexes may disagree with that lexical order, so a
 * range lookup can omit matching rows. Such omissions cannot be recovered by
 * re-filtering; only lexical string indexes can optimize ordinary ranges.
 */
function usesNonLexicalStringSort(
  collection: CollectionLike<any, any>,
): boolean {
  const opts = { ...DEFAULT_COMPARE_OPTIONS, ...collection.compareOptions }
  return opts.stringSort !== `lexical`
}

/**
 * Whether a range predicate on this operand would use an index ordering that
 * differs from the WHERE evaluator's relational operators, so an index range
 * lookup could omit genuine matches that re-filtering cannot recover.
 *
 * The evaluator compares with JS relational operators (extended with
 * PostgreSQL float semantics for `NaN`/invalid Dates). That order matches the
 * index comparator for numbers, booleans, bigints, lexically-sorted strings,
 * Dates (valid, ordered by time; invalid, ordered as the greatest value) and
 * `NaN`. It diverges for locale-sorted strings (localeCompare vs code-point
 * order) and for arrays, plain objects, Temporal values and typed arrays
 * (recursive/identity ordering vs string coercion).
 *
 * Note: `null`/`undefined` operands are not handled here — those are superset
 * cases handled by re-filtering ({@link isExactComparisonValue}).
 */
function isRangeOrderingDivergent(
  value: unknown,
  collection: CollectionLike<any, any>,
): boolean {
  const type = typeof value
  return (
    type === `symbol` ||
    (type === `object` && value !== null && !(value instanceof Date)) ||
    (type === `string` && usesNonLexicalStringSort(collection))
  )
}

/**
 * Whether a range predicate (gt/gte/lt/lte) on this operand can be safely
 * served by the given index: the operand's domain must order the same way the
 * index does, and the index itself must support trustworthy range traversal
 * (no custom comparator).
 */
function canRangeOptimize(
  value: unknown,
  index: IndexReader<any>,
  collection: CollectionLike<any, any>,
): boolean {
  return (
    !isRangeOrderingDivergent(value, collection) &&
    index.supportsRangeOptimization &&
    (index.canOptimizeRangeFor?.(value) ?? true)
  )
}

/**
 * Optimizes a query expression using available indexes to find matching keys
 */
export function optimizeExpressionWithIndexes<
  T extends object,
  TKey extends string | number,
>(
  expression: BasicExpression,
  collection: CollectionLike<T, TKey>,
): OptimizationResult<TKey> {
  // Only the AND combiner borrows exact buckets. It returns a new set
  // before a result reaches this public API.
  const result = optimizeQueryRecursive(expression, collection)
  return result
    ? {
        canOptimize: true,
        matchingKeys: result.matchingKeys as Set<TKey>,
        isExact: result.isExact,
      }
    : { canOptimize: false, matchingKeys: new Set(), isExact: false }
}

/**
 * Recursively optimizes query expressions
 */
function optimizeQueryRecursive<T extends object, TKey extends string | number>(
  expression: BasicExpression,
  collection: CollectionLike<T, TKey>,
  borrowBucket = false,
): IndexedMatch<TKey> | undefined {
  if (expression.type !== `func`) return
  const { name } = expression
  if (name === `and` || name === `or`) {
    return optimizeLogicalExpression(expression, collection)
  }
  if (name === `eq` || name === `in` || isRangeComparison(expression)) {
    return optimizeIndexedComparison(expression, collection, borrowBucket)
  }
  return undefined
}

function isRangeComparison(expression: BasicExpression): boolean {
  return (
    expression.type === `func` &&
    Object.hasOwn(reversedRangeOperation, expression.name)
  )
}

function comparisonOperands(expression: BasicExpression) {
  if (expression.type !== `func` || expression.args.length !== 2) return
  const left = expression.args[0]!
  const right = expression.args[1]!
  if (left.type === `ref` && right.type === `val`) {
    return { field: left, literal: right, reversed: false }
  }
  if (right.type === `ref` && left.type === `val`) {
    return { field: right, literal: left, reversed: true }
  }
  return undefined
}

/**
 * Result of compound range optimization, including which AND arguments
 * were covered by the range query so the caller can process the rest.
 */
interface CompoundRangeResult<TKey> {
  /**
   * Either physical end can hold nullish rows, so the complete WHERE
   * predicate judges range membership after the index narrows it.
   */
  matchingKeys: Set<TKey>
  coveredArgIndices: Set<number>
}

/**
 * Optimizes compound range queries on the same field
 * Example: WHERE age > 5 AND age < 10
 */
function optimizeCompoundRangeQuery<
  T extends object,
  TKey extends string | number,
>(
  conjuncts: Array<BasicExpression>,
  collection: CollectionLike<T, TKey>,
): CompoundRangeResult<TKey> | undefined {
  const fieldOperations = new Map<
    string,
    Array<{ operation: RangeOperation; value: unknown; argIndex: number }>
  >()
  for (const [argIndex, arg] of conjuncts.entries()) {
    if (!isRangeComparison(arg)) continue
    const operands = comparisonOperands(arg)
    if (!operands) continue
    const name = (arg as Func).name as RangeOperation
    // Preserve segment boundaries: [`a.b`] and [`a`, `b`] are distinct.
    const fieldKey = JSON.stringify(operands.field.path)
    let operations = fieldOperations.get(fieldKey)
    if (!operations) fieldOperations.set(fieldKey, (operations = []))
    operations.push({
      operation: operands.reversed ? reversedRangeOperation[name] : name,
      value: operands.literal.value,
      argIndex,
    })
  }

  // Check if we have multiple operations on the same field
  for (const [fieldKey, operations] of fieldOperations) {
    if (operations.length < 2) continue
    const fieldPath = JSON.parse(fieldKey) as Array<string>
    // Compare values with the same semantics the index uses (dates,
    // locale strings, ...), in ascending order since bounds are about
    // value order regardless of the index direction
    const compareOptions = {
      ...DEFAULT_COMPARE_OPTIONS,
      ...collection.compareOptions,
    }

    // Keep the strictest bound on each side. Nullish operands
    // cannot form a bound and require the full predicate to recheck.
    const rangeOptions: RangeQueryOptions = {}
    for (const { operation, value } of operations) {
      if (!isExactComparisonValue(value)) continue
      const lower = operation === `gt` || operation === `gte`
      const bound = lower ? `from` : `to`
      const inclusive = lower ? `fromInclusive` : `toInclusive`
      const exclusive = operation === `gt` || operation === `lt`
      const previous = rangeOptions[bound]
      const order =
        previous === undefined
          ? 1
          : ascComparator(value, previous, compareOptions) * (lower ? 1 : -1)
      if (order > 0) {
        rangeOptions[bound] = value
        rangeOptions[inclusive] = !exclusive
      } else if (order === 0 && exclusive) {
        rangeOptions[inclusive] = false
      }
    }

    // Select by capability and every bound's domain as well as field and
    // collation. Each chosen bound is a lookup under the operation it uses
    // (gte or gt for a lower bound, lte or lt for an upper bound), so the
    // reader must advertise exactly those. An unusable earlier reader must
    // not hide a later one.
    const index = findPredicateIndex(
      collection,
      fieldPath,
      (candidate) =>
        (rangeOptions.from === undefined ||
          candidate.supports(rangeOptions.fromInclusive ? `gte` : `gt`)) &&
        (rangeOptions.to === undefined ||
          candidate.supports(rangeOptions.toInclusive ? `lte` : `lt`)) &&
        operations.every(
          (op) =>
            canRangeOptimize(op.value, candidate, collection) &&
            (isExactComparisonValue(op.value) ||
              candidate.supports(op.operation)),
        ),
    )
    if (!index) continue

    return {
      // A nullish operand is UNKNOWN for every row (func-evaluators.ts,
      // compileComparison), so no row can satisfy the conjunction.
      matchingKeys: operations.every((op) => isExactComparisonValue(op.value))
        ? index.rangeQuery(rangeOptions)
        : new Set(),
      coveredArgIndices: new Set(operations.map((op) => op.argIndex)),
    }
  }

  return undefined
}

/**
 * Optimizes comparisons of an indexed field with a literal.
 */
function optimizeIndexedComparison<
  T extends object,
  TKey extends string | number,
>(
  expression: Extract<BasicExpression, { type: `func` }>,
  collection: CollectionLike<T, TKey>,
  borrowBucket: boolean,
): IndexedMatch<TKey> | undefined {
  const operands = comparisonOperands(expression)
  if (!operands) return
  const queryValue = operands.literal.value
  const name = expression.name as RangeOperation | `eq` | `in`
  if (name === `in` && (operands.reversed || !Array.isArray(queryValue))) return
  const operation =
    name === `eq` || name === `in` || !operands.reversed
      ? name
      : reversedRangeOperation[name]
  const index = findPredicateIndex(
    collection,
    operands.field.path,
    (candidate) =>
      operation === `in`
        ? candidate.supports(`in`) || candidate.supports(`eq`)
        : candidate.supports(operation) &&
          (operation === `eq` ||
            canRangeOptimize(queryValue, candidate, collection)),
  )
  if (!index) return
  if (name === `in`) {
    // Nullish members cannot match. Recheck a result that may include them.
    const values = queryValue as Array<unknown>
    const isExact = values.every(isExactComparisonValue)
    if (index.supports(`in`)) {
      return { matchingKeys: index.lookup(`in`, values), isExact }
    }
    if (index.supports(`eq`)) {
      const matchingKeys = new Set<TKey>()
      for (const value of values) {
        for (const key of index.lookup(`eq`, value)) matchingKeys.add(key)
      }
      return { matchingKeys, isExact }
    }
    return
  }
  // An AND intersection reads an equality bucket without copying it.
  const borrowed =
    borrowBucket && operation === `eq`
      ? index[readExactBucket]?.(queryValue)
      : undefined
  // A nullish range operand is UNKNOWN for every row, so no row can match.
  const matchingKeys =
    borrowed ??
    (operation === `eq` || isExactComparisonValue(queryValue)
      ? index.lookup(operation, queryValue)
      : new Set<TKey>())

  // Exact non-nullish equality buckets need no recheck. A range can include
  // nullish rows at either physical end or after direction reversal; WHERE
  // must reject them regardless of the index's null placement.
  const isExact = operation === `eq` && isExactComparisonValue(queryValue)

  return { matchingKeys, isExact }
}

/**
 * Intersects indexed conjuncts or unions fully indexed disjunctions.
 */
function optimizeLogicalExpression<
  T extends object,
  TKey extends string | number,
>(
  expression: Extract<BasicExpression, { type: `func` }>,
  collection: CollectionLike<T, TKey>,
): IndexedMatch<TKey> | undefined {
  const matchingSets: Array<KeyBucket<TKey>> = []
  const conjunction = expression.name === `and`
  // Ranges come last: an index reports an equality's size without reading its
  // keys, but must gather a range's keys, which can be every row.
  const args = conjunction
    ? splitAndClauses([expression as BasicExpression<boolean>]).sort(
        (a, b) => +isRangeComparison(a) - +isRangeComparison(b),
      )
    : expression.args
  const { size } = collection as { size?: number }
  let coveredArgIndices: Set<number> | undefined
  let isExact = true

  for (const [index, arg] of args.entries()) {
    if (conjunction && isRangeComparison(arg)) {
      // The caller rechecks an inexact result, and rechecking a few rows costs
      // less than reading another range.
      isExact = false
      if (matchingSets.some((keys) => keys.size <= Math.min(size! / 8, 64)))
        break
      if (!coveredArgIndices) {
        const range = optimizeCompoundRangeQuery(args, collection)
        coveredArgIndices = range?.coveredArgIndices ?? new Set()
        if (range) matchingSets.push(range.matchingKeys)
      }
      if (coveredArgIndices.has(index)) continue
    }
    // Both intersectSets and unionSets build a fresh Set, so either logical
    // combiner can safely borrow exact equality buckets without copying them.
    const result = optimizeQueryRecursive(arg, collection, true)
    if (result) {
      matchingSets.push(result.matchingKeys)
      isExact &&= result.isExact
    } else if (conjunction) {
      // A partially indexed intersection is a superset. A partially
      // indexed union could miss rows, so it requires a full scan.
      isExact = false
    } else {
      return
    }
  }

  return matchingSets.length
    ? {
        matchingKeys: conjunction
          ? intersectSets(matchingSets)
          : unionSets(matchingSets),
        isExact,
      }
    : undefined
}
