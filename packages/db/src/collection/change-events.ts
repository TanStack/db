import {
  compileSingleRowExpression,
  toBooleanPredicate,
} from '../query/compiler/evaluators.js'
import {
  findIndexForField,
  optimizeExpressionWithIndexes,
  supportsOrderedIndexStructure,
  supportsOrderedRange,
} from '../utils/index-optimization.js'
import { ensureIndexForField } from '../indexes/auto-index.js'
import { getPropRefPropertyPath } from '../query/ir.js'
import { isVirtualPropName } from '../virtual-props.js'
import { makeComparator } from '../utils/comparison.js'
import { buildCompareOptions } from '../query/compiler/order-by'
import { codedMessage, codedWarning, devBuild } from '../error-message.js'
import type {
  ChangeMessage,
  CollectionLike,
  CurrentStateAsChangesOptions,
  SubscribeChangesOptions,
} from '../types'
import type { CollectionImpl } from './index.js'
import type { BasicExpression, OrderBy } from '../query/ir.js'
import type { WithVirtualProps } from '../virtual-props.js'

/**
 * Visits visible entries, enriched with virtual properties, whose stored row
 * passes `prefilter`.
 */
export type StoredRowScan<T extends object, TKey extends string | number> = (
  prefilter: (row: object) => boolean,
  visit: (key: TKey, value: WithVirtualProps<T, TKey>) => void,
) => void

function compileStoredFieldGetter(
  path: Array<string>,
): (row: Record<string, unknown>) => unknown {
  if (path.length === 1) {
    const key = path[0]!
    return (row) => {
      try {
        return row[key]
      } catch {
        return undefined
      }
    }
  }
  return (row) => {
    try {
      let value: unknown = row
      for (let i = 0; i < path.length; i++) {
        value = (value as Record<string, unknown> | undefined)?.[path[i]!]
      }
      return value
    } catch {
      return undefined
    }
  }
}

function compileConjunctPrefilter(
  conjunct: BasicExpression,
): ((row: object) => boolean) | undefined {
  if (conjunct.type !== `func` || conjunct.args.length !== 2) return undefined
  if (conjunct.name === `eq`) {
    const left = conjunct.args[0]!
    const right = conjunct.args[1]!
    const ref = left.type === `ref` ? left : right
    const literal = left.type === `val` ? left : right
    if (ref.type !== `ref` || literal.type !== `val`) return undefined
    const path = getPropRefPropertyPath(ref)
    if (!path.length || isVirtualPropName(path[0]!)) return undefined
    const target = literal.value
    const getField = compileStoredFieldGetter(path)
    if (typeof target === `string` || typeof target === `boolean`) {
      return (row) => getField(row as Record<string, unknown>) === target
    }
    if (typeof target === `number` || target instanceof Date) {
      const numericTarget =
        target instanceof Date ? target.getTime() : target
      if (Number.isNaN(numericTarget)) {
        return (row) => {
          const val = getField(row as Record<string, unknown>)
          return (
            (typeof val === `number` && Number.isNaN(val)) ||
            (val instanceof Date && Number.isNaN(val.getTime()))
          )
        }
      }
      return (row) => {
        const val = getField(row as Record<string, unknown>)
        return (
          val === numericTarget ||
          (typeof val === `object` &&
            val instanceof Date &&
            val.getTime() === numericTarget)
        )
      }
    }
    return undefined
  }
  if (conjunct.name === `in`) {
    const fieldArg = conjunct.args[0]!
    const arrayArg = conjunct.args[1]!
    if (
      fieldArg.type !== `ref` ||
      arrayArg.type !== `val` ||
      !Array.isArray(arrayArg.value)
    ) {
      return undefined
    }
    const path = getPropRefPropertyPath(fieldArg)
    if (!path.length || isVirtualPropName(path[0]!)) return undefined
    const set = new Set<string | number | boolean>()
    let hasNumbers = false
    for (const item of arrayArg.value) {
      if (item === null || item === undefined) continue
      const type = typeof item
      if (type === `string`) {
        if ((item as string).startsWith(`__temporal__`)) return undefined
        set.add(item as string)
      } else if (type === `boolean`) {
        set.add(item as boolean)
      } else if (type === `number`) {
        if (Number.isNaN(item)) return undefined
        hasNumbers = true
        set.add(item === 0 ? 0 : (item as number))
      } else {
        return undefined
      }
    }
    const getField = compileStoredFieldGetter(path)
    if (set.size === 0) return () => false
    if (!hasNumbers) {
      return (row) => set.has(getField(row as Record<string, unknown>) as any)
    }
    return (row) => {
      const val = getField(row as Record<string, unknown>)
      if (set.has(val as any)) return true
      if (typeof val === `object` && val instanceof Date) {
        return set.has(val.getTime())
      }
      return false
    }
  }
  return undefined
}

/**
 * A test on a stored row that is false only when `expression` must be false
 * on the row's enriched copy, so a scan can skip enriching rows that fail.
 * Combines all simple `eq` and `in` conjuncts.
 */
export function compileStoredRowPrefilter(
  expression: BasicExpression<boolean>,
): ((row: object) => boolean) | undefined {
  const conjuncts =
    expression.type === `func` && expression.name === `and`
      ? expression.args
      : [expression]
  const tests: Array<(row: object) => boolean> = []
  for (const conjunct of conjuncts) {
    const test = compileConjunctPrefilter(conjunct)
    if (test) tests.push(test)
  }
  if (tests.length === 0) return undefined
  if (tests.length === 1) return tests[0]
  if (tests.length === 2) {
    const t0 = tests[0]!
    const t1 = tests[1]!
    return (row) => t0(row) && t1(row)
  }
  return (row) => {
    for (let i = 0; i < tests.length; i++) {
      if (!tests[i]!(row)) return false
    }
    return true
  }
}

/**
 * Returns the current state of the collection as an array of changes
 * @param collection - The collection to get changes from
 * @param options - Options including optional where filter, orderBy, and limit
 * @returns An array of changes
 * @example
 * // Get all items as changes
 * const allChanges = currentStateAsChanges(collection)
 *
 * // Get only items matching a condition
 * const activeChanges = currentStateAsChanges(collection, {
 *   where: (row) => row.status === 'active'
 * })
 *
 * // Get only items using a pre-compiled expression
 * const activeChanges = currentStateAsChanges(collection, {
 *   where: eq(row.status, 'active')
 * })
 *
 * // Get items ordered by name with limit
 * const topUsers = currentStateAsChanges(collection, {
 *   orderBy: [{ expression: row.name, compareOptions: { direction: 'asc' } }],
 *   limit: 10
 * })
 *
 * // Get active users ordered by score (highest score first)
 * const topActiveUsers = currentStateAsChanges(collection, {
 *   where: eq(row.status, 'active'),
 *   orderBy: [{ expression: row.score, compareOptions: { direction: 'desc' } }],
 * })
 */
export function currentStateAsChanges<
  T extends object,
  TKey extends string | number,
>(
  collection: CollectionLike<WithVirtualProps<T, TKey>, TKey>,
  options: CurrentStateAsChangesOptions = {},
  scanStoredRows?: StoredRowScan<T, TKey>,
): Array<ChangeMessage<WithVirtualProps<T, TKey>, TKey>> | void {
  // Helper function to collect filtered results
  const collectFilteredResults = (
    filterFn?: (value: WithVirtualProps<T, TKey>) => boolean,
  ): Array<ChangeMessage<WithVirtualProps<T, TKey>, TKey>> => {
    const result: Array<ChangeMessage<WithVirtualProps<T, TKey>, TKey>> = []
    // Reject rows by a stored field before enriching them; survivors still
    // pass through the full predicate.
    const prefilter =
      filterFn && scanStoredRows && options.where
        ? compileStoredRowPrefilter(options.where)
        : undefined
    if (prefilter && scanStoredRows) {
      scanStoredRows(prefilter, (key, value) => {
        if (filterFn!(value)) {
          result.push({
            type: `insert`,
            key,
            value,
          })
        }
      })
      return result
    }
    for (const [key, value] of collection.entries()) {
      // If no filter function is provided, include all items
      if (filterFn?.(value) ?? true) {
        result.push({
          type: `insert`,
          key,
          value,
        })
      }
    }
    return result
  }

  // Validate that limit without orderBy doesn't happen
  if (options.limit !== undefined && !options.orderBy) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `limit cannot be used without orderBy`
        : codedMessage(94),
    )
  }

  // First check if orderBy is present (optionally with limit)
  if (options.orderBy) {
    // Create where filter function if present
    const whereFilter = options.where
      ? createFilterFunctionFromExpression(options.where)
      : undefined

    // Get ordered keys using index optimization when possible
    const orderedKeys = getOrderedKeys(
      collection,
      options.orderBy,
      options.limit,
      whereFilter,
      options.optimizedOnly,
      options.where,
      scanStoredRows,
    )

    if (orderedKeys === undefined) {
      // `getOrderedKeys` returned undefined because we asked for `optimizedOnly` and there was no index to use
      return
    }

    // Convert keys to change messages
    const result: Array<ChangeMessage<WithVirtualProps<T, TKey>, TKey>> = []
    for (const key of orderedKeys) {
      const value = collection.get(key)
      if (value !== undefined) {
        result.push({
          type: `insert`,
          key,
          value,
        })
      }
    }
    return result
  }

  // If no orderBy OR orderBy optimization failed, use where clause optimization
  if (!options.where) {
    // No filtering, return all items
    return collectFilteredResults()
  }

  // There's a where clause, let's see if we can use an index
  try {
    const expression: BasicExpression<boolean> = options.where

    // Try to optimize the query using indexes
    const optimizationResult = optimizeExpressionWithIndexes(
      expression,
      collection,
    )

    if (optimizationResult.canOptimize) {
      // Use index optimization. When the index lookup is inexact, the keys
      // are a superset of the true result (some conditions could not be
      // served by an index), so re-check each row against the full expression.
      const filterFn = optimizationResult.isExact
        ? undefined
        : createFilterFunctionFromExpression(expression)
      const result: Array<ChangeMessage<WithVirtualProps<T, TKey>, TKey>> = []
      for (const key of optimizationResult.matchingKeys) {
        const value = collection.get(key)
        if (value !== undefined && (filterFn?.(value) ?? true)) {
          result.push({
            type: `insert`,
            key,
            value,
          })
        }
      }
      return result
    } else {
      if (options.optimizedOnly) {
        return
      }

      const filterFn = createFilterFunctionFromExpression(expression)
      return collectFilteredResults(filterFn)
    }
  } catch (error) {
    // If anything goes wrong with the where clause, fall back to full scan
    console.warn(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `${collection.id ? `[${collection.id}] ` : ``}Error processing where clause, falling back to full scan:`
        : codedWarning(213, { id: collection.id }),
      error,
    )

    const filterFn = createFilterFunctionFromExpression(options.where)

    if (options.optimizedOnly) {
      return
    }

    return collectFilteredResults(filterFn)
  }
}

/**
 * Creates a filter function from a pre-compiled expression
 * @param expression - The pre-compiled expression to evaluate
 * @returns A function that takes an item and returns true if it matches the filter
 */
export function createFilterFunctionFromExpression<T extends object>(
  expression: BasicExpression<boolean>,
): (item: T) => boolean {
  // Compile expression once when filter function is created, not on every invocation
  const evaluator = compileSingleRowExpression(expression)

  return (item: T): boolean => {
    try {
      const result = evaluator(item as Record<string, unknown>)
      return toBooleanPredicate(result)
    } catch {
      // If evaluation fails, exclude the item
      return false
    }
  }
}

/**
 * Creates a filtered callback that only calls the original callback with changes that match the where clause
 * @param originalCallback - The original callback to filter
 * @param options - The subscription options containing the where clause
 * @returns A filtered callback function
 */
export function createFilteredCallback<
  T extends object,
  TKey extends string | number = string | number,
>(
  originalCallback: (changes: Array<ChangeMessage<T>>) => void,
  options: SubscribeChangesOptions<T, TKey>,
): (changes: Array<ChangeMessage<T>>) => boolean {
  const filterFn = createFilterFunctionFromExpression(options.whereExpression!)

  return (changes: Array<ChangeMessage<T>>) => {
    const filteredChanges: Array<ChangeMessage<T>> = []

    for (const change of changes) {
      if (change.type === `insert`) {
        // For inserts, check if the new value matches the filter
        if (filterFn(change.value)) {
          filteredChanges.push(change)
        }
      } else if (change.type === `update`) {
        // For updates, we need to check both old and new values
        const newValueMatches = filterFn(change.value)
        const oldValueMatches = change.previousValue
          ? filterFn(change.previousValue)
          : false

        if (newValueMatches && oldValueMatches) {
          // Both old and new match: emit update
          filteredChanges.push(change)
        } else if (newValueMatches && !oldValueMatches) {
          // New matches but old didn't: emit insert
          filteredChanges.push({
            ...change,
            type: `insert`,
          })
        } else if (!newValueMatches && oldValueMatches) {
          // Old matched but new doesn't: emit delete
          filteredChanges.push({
            ...change,
            type: `delete`,
            value: change.previousValue!, // Use the previous value for the delete
          })
        }
        // If neither matches, don't emit anything
      } else {
        // For deletes, include if the previous value would have matched
        // (so subscribers know something they were tracking was deleted)
        if (filterFn(change.value)) {
          filteredChanges.push(change)
        }
      }
    }

    // Always call the original callback if we have filtered changes OR
    // if the original changes array was empty (which indicates a ready signal)
    if (filteredChanges.length > 0 || changes.length === 0) {
      originalCallback(filteredChanges)
      return true
    }
    return false
  }
}

/**
 * Gets ordered keys from a collection using index optimization when possible
 * @param collection - The collection to get keys from
 * @param orderBy - The order by clause
 * @param limit - Optional limit on number of keys to return
 * @param whereFilter - Optional filter function to apply while traversing
 * @returns Array of keys in sorted order
 */
function compileOrderExtractor(
  expression: BasicExpression,
): (item: any) => any {
  if (expression.type === `ref`) {
    const path = expression.path
    if (path.length === 1) {
      const prop = path[0]!
      return (item) => item?.[prop]
    }
    return (item) => {
      let value = item
      for (let i = 0; i < path.length; i++) {
        value = value?.[path[i]!]
      }
      return value
    }
  }
  if (expression.type === `val`) {
    const val = expression.value
    return () => val
  }
  const evaluator = compileSingleRowExpression(expression)
  return (item) => evaluator(item as Record<string, unknown>)
}

function getOrderedKeys<T extends object, TKey extends string | number>(
  collection: CollectionLike<WithVirtualProps<T, TKey>, TKey>,
  orderBy: OrderBy,
  limit?: number,
  whereFilter?: (item: WithVirtualProps<T, TKey>) => boolean,
  optimizedOnly?: boolean,
  whereExpression?: BasicExpression<boolean>,
  scanStoredRows?: StoredRowScan<T, TKey>,
): Array<TKey> | undefined {
  // For single-column orderBy on a ref expression, try index optimization
  if (orderBy.length === 1) {
    const clause = orderBy[0]!
    const orderByExpression = clause.expression

    if (orderByExpression.type === `ref`) {
      const propRef = orderByExpression
      const fieldPath = propRef.path
      const compareOpts = buildCompareOptions(clause, collection)

      // Ensure index exists for this field
      ensureIndexForField(
        fieldPath[0]!,
        fieldPath,
        collection as CollectionImpl<T, TKey>,
        compareOpts,
        supportsOrderedIndexStructure,
      )

      // Find the index
      const index = findIndexForField(
        collection,
        fieldPath,
        compareOpts,
        supportsOrderedRange,
      )

      if (index) {
        // Use index optimization
        const filterFn = (key: TKey): boolean => {
          const value = collection.get(key)
          if (value === undefined) {
            return false
          }
          return whereFilter?.(value) ?? true
        }

        // Take the keys that match the filter and limit
        // if no limit is provided `index.keyCount` is used,
        // i.e. we will take all keys that match the filter
        return index.takeFromStart(limit ?? index.keyCount, filterFn)
      }
    }
  }

  if (optimizedOnly) {
    return
  }

  if (limit !== undefined && limit <= 0) {
    return []
  }

  const prefilter =
    whereFilter && scanStoredRows && whereExpression
      ? compileStoredRowPrefilter(whereExpression)
      : undefined
  const forEachRow = (
    visit: (key: TKey, value: WithVirtualProps<T, TKey>) => void,
  ): void => {
    if (prefilter && scanStoredRows) {
      scanStoredRows(prefilter, visit)
      return
    }
    for (const [key, value] of collection.entries()) {
      visit(key, value)
    }
  }

  // Single-clause fast path with pre-extracted sort values and bounded top-K heap.
  if (orderBy.length === 1) {
    const clause = orderBy[0]!
    const extract = compileOrderExtractor(clause.expression)
    const compareVal = makeComparator(buildCompareOptions(clause, collection))

    if (limit !== undefined) {
      type HeapItem = { key: TKey; sortVal: any; seq: number }
      const heap: Array<HeapItem> = []
      const isGreater = (a: HeapItem, b: HeapItem) => {
        const cmp = compareVal(a.sortVal, b.sortVal)
        return cmp !== 0 ? cmp > 0 : a.seq > b.seq
      }
      let seq = 0
      forEachRow((key, value) => {
        if (whereFilter && !whereFilter(value)) return
        const sortVal = extract(value)
        const currentSeq = seq++
        if (heap.length < limit) {
          const item: HeapItem = { key, sortVal, seq: currentSeq }
          heap.push(item)
          let idx = heap.length - 1
          while (idx > 0) {
            const parent = (idx - 1) >> 1
            if (!isGreater(heap[idx]!, heap[parent]!)) break
            heap[idx] = heap[parent]!
            heap[parent] = item
            idx = parent
          }
        } else {
          const worst = heap[0]!
          const cmp = compareVal(sortVal, worst.sortVal)
          if (cmp < 0) {
            const item: HeapItem = { key, sortVal, seq: currentSeq }
            heap[0] = item
            let idx = 0
            const len = heap.length
            while (true) {
              const left = (idx << 1) + 1
              const right = left + 1
              let largest = idx
              if (left < len && isGreater(heap[left]!, heap[largest]!))
                largest = left
              if (right < len && isGreater(heap[right]!, heap[largest]!))
                largest = right
              if (largest === idx) break
              heap[idx] = heap[largest]!
              heap[largest] = item
              idx = largest
            }
          }
        }
      })
      heap.sort((a, b) => compareVal(a.sortVal, b.sortVal) || a.seq - b.seq)
      return heap.map((item) => item.key)
    }

    const allItems: Array<{ key: TKey; sortVal: any }> = []
    forEachRow((key, value) => {
      if (whereFilter && !whereFilter(value)) return
      allItems.push({ key, sortVal: extract(value) })
    })
    allItems.sort((a, b) => compareVal(a.sortVal, b.sortVal))
    return allItems.map((item) => item.key)
  }

  // Multi-clause fallback with pre-compiled extractors
  const clauses = orderBy.map((clause) => ({
    extract: compileOrderExtractor(clause.expression),
    compare: makeComparator(buildCompareOptions(clause, collection)),
  }))
  const allItems: Array<{ key: TKey; sortVals: Array<any> }> = []
  forEachRow((key, value) => {
    if (whereFilter && !whereFilter(value)) return
    allItems.push({
      key,
      sortVals: clauses.map((c) => c.extract(value)),
    })
  })
  allItems.sort((a, b) => {
    for (let i = 0; i < clauses.length; i++) {
      const result = clauses[i]!.compare(a.sortVals[i], b.sortVals[i])
      if (result !== 0) return result
    }
    return 0
  })
  const sortedKeys = allItems.map((item) => item.key)
  return limit !== undefined ? sortedKeys.slice(0, limit) : sortedKeys
}
