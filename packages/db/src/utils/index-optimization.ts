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
import {
  readExactBucket,
  reversedRangeOperation,
} from '../indexes/base-index.js'
import { ReverseIndex } from '../indexes/reverse-index.js'
import { hasVirtualPropPath } from '../virtual-props.js'
import { makeComparator } from './comparison.js'
import type { CompareOptions } from '../query/builder/types.js'
import type {
  IndexReader,
  KeyBucket,
  RangeOperation,
} from '../indexes/base-index.js'
import type { RangeQueryOptions } from '../indexes/btree-index.js'
import type { BasicExpression } from '../query/ir.js'
import type { CollectionLike } from '../types.js'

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

/** Static capability; a mixed current value domain can still disable ordering. */
export function supportsOrderedIndexStructure<TKey extends string | number>(
  index: IndexReader<TKey>,
): boolean {
  return index.supports(`gt`) && index.supportsRangeOptimization
}

/** Whether an index can serve a bounded ordered source read now. */
export function supportsOrderedRange<TKey extends string | number>(
  index: IndexReader<TKey>,
): boolean {
  return (
    supportsOrderedIndexStructure(index) && !!index.supportsOrderOptimization
  )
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
          new ReverseIndex(index, compareOpts.nulls === `first`)
        : index
      if (!canUse || canUse(reader)) return reader
    }
  }
  return undefined
}

/**
 * Intersects multiple sets (AND logic)
 */
function intersectSets<T>(sets: Array<KeyBucket<T>>): Set<T> {
  const result = new Set<T>()
  keys: for (const key of sets[0]?.keys() ?? []) {
    for (let index = 1; index < sets.length; index++) {
      if (!sets[index]!.has(key)) continue keys
    }
    result.add(key)
  }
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
  if (
    name === `eq` ||
    name === `in` ||
    Object.hasOwn(reversedRangeOperation, name)
  ) {
    return optimizeIndexedComparison(expression, collection, borrowBucket)
  }
  return undefined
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
interface CompoundRangeResult<TKey> extends IndexedMatch<TKey> {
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
  expression: Extract<BasicExpression, { type: `func` }>,
  collection: CollectionLike<T, TKey>,
): CompoundRangeResult<TKey> | undefined {
  const fieldOperations = new Map<
    string,
    Array<{ operation: RangeOperation; value: unknown; argIndex: number }>
  >()
  for (const [argIndex, arg] of expression.args.entries()) {
    if (arg.type !== `func` || !Object.hasOwn(reversedRangeOperation, arg.name))
      continue
    const operands = comparisonOperands(arg)
    if (!operands) continue
    const name = arg.name as RangeOperation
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
    if (operations.length >= 2) {
      const fieldPath = JSON.parse(fieldKey) as Array<string>
      const index = findIndexForField(collection, fieldPath)

      // Only collapse this field into a range query when every bound's domain
      // orders the same way the index does and the index supports trustworthy
      // range traversal. Otherwise the index may omit matching rows that
      // re-filtering cannot recover, so leave the field for a full scan.
      if (
        index &&
        operations.some((op) => !canRangeOptimize(op.value, index, collection))
      ) {
        continue
      }

      if (index && index.supports(`gt`) && index.supports(`lt`)) {
        // Compare values with the same semantics the index uses (dates,
        // locale strings, ...), in ascending order since bounds are about
        // value order regardless of the index direction
        const compare = makeComparator({
          ...DEFAULT_COMPARE_OPTIONS,
          ...collection.compareOptions,
          direction: `asc`,
        })

        // Keep the strictest bound on each side. Nullish operands
        // cannot form a bound and require the full predicate to recheck.
        const rangeOptions: RangeQueryOptions = {}
        let isExact = true
        for (const { operation, value } of operations) {
          if (!isExactComparisonValue(value)) {
            isExact = false
            continue
          }
          const lower = operation === `gt` || operation === `gte`
          const bound = lower ? `from` : `to`
          const inclusive = lower ? `fromInclusive` : `toInclusive`
          const exclusive = operation === `gt` || operation === `lt`
          const previous = rangeOptions[bound]
          const order =
            previous === undefined
              ? 1
              : compare(value, previous) * (lower ? 1 : -1)
          if (order > 0) {
            rangeOptions[bound] = value
            rangeOptions[inclusive] = !exclusive
          } else if (order === 0 && exclusive) {
            rangeOptions[inclusive] = false
          }
        }

        // An open lower bound can include nullish index values.
        isExact &&= rangeOptions.from !== undefined
        return {
          matchingKeys: index.rangeQuery(rangeOptions),
          isExact,
          coveredArgIndices: new Set(operations.map((op) => op.argIndex)),
        }
      }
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
  const index = findIndexForField(collection, operands.field.path)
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
  const operation =
    operands.reversed && name !== `eq` ? reversedRangeOperation[name] : name
  if (!index.supports(operation)) return
  // A range lookup must use the same ordering law as the predicate.
  // Re-filtering cannot recover keys an incompatible index omits.
  if (operation !== `eq` && !canRangeOptimize(queryValue, index, collection))
    return

  const borrowed =
    borrowBucket && operation === `eq`
      ? index[readExactBucket]?.(queryValue)
      : undefined
  const matchingKeys = borrowed ?? index.lookup(operation, queryValue)

  // A comparison against a nullish value is never true, but BTree indexes
  // store and return rows with nullish keys (they sort to the nulls end).
  // Determine whether the index result is exact or a superset that the
  // caller must re-filter:
  // - eq/gt/gte: a nullish query value matches nothing while the index
  //   still returns nullish-keyed rows -> inexact. A non-nullish lower
  //   bound (gt/gte) excludes those bottom-sorted rows, so they stay exact.
  // - lt/lte: the open lower bound always includes nullish-keyed rows,
  //   so the result is conservatively inexact.
  // NaN/invalid Dates are exact here: under PostgreSQL float semantics the
  // evaluator and the index agree on them (equal to self, greatest).
  const isExact =
    operation !== `lt` &&
    operation !== `lte` &&
    isExactComparisonValue(queryValue)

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
  let coveredArgIndices: Set<number> | undefined
  let isExact = true

  if (expression.args.length >= 2) {
    if (conjunction) {
      const range = optimizeCompoundRangeQuery(expression, collection)
      if (range) {
        matchingSets.push(range.matchingKeys)
        coveredArgIndices = range.coveredArgIndices
        isExact = range.isExact
      }
    }
    for (const [index, arg] of expression.args.entries()) {
      if (coveredArgIndices?.has(index)) continue
      const result = optimizeQueryRecursive(arg, collection, conjunction)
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
