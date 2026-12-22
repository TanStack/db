import { compareKeys } from '@tanstack/db-ivm'
import { compareKeysReversed } from '../utils/array-utils.js'
import { ReverseIndex } from '../indexes/reverse-index.js'
import { compileSingleRowExpression } from '../query/compiler/public-evaluators.js'
import { toBooleanPredicate } from '../query/compiler/evaluators.js'
import {
  ensureCollectionIndexForField,
  findCollectionIndex,
  optimizeCollectionExpression,
  readExactBucket,
  supportsOrderedIndexStructure,
  supportsOrderedRange,
  usesBuiltInOrder,
} from '../indexes/index-runtime.js'
import { getPropRefPropertyPath } from '../query/ir.js'
import { equalityConjunct, readPath } from '../query/equality-conjunct.js'
import {
  areSameValueZeroEqual,
  makeComparator,
  normalizeValue,
} from '../utils/comparison.js'
import { buildCompareOptions } from '../query/compiler/order-by'
import { codedMessage, codedWarning, devBuild } from '../error-message.js'
import type {
  ChangeMessage,
  CollectionLike,
  CurrentStateAsChangesOptions,
  SubscribeChangesOptions,
} from '../types'
import type { CollectionImpl } from './index.js'
import type { KeyBucket } from '../indexes/base-index.js'
import type { BasicExpression, OrderBy } from '../query/ir.js'
import type { WithVirtualProps } from '../virtual-props.js'

/**
 * Yields visible entries, enriched with virtual properties, whose stored row
 * passes `prefilter`.
 */
export type StoredRowScan<T extends object, TKey extends string | number> = (
  prefilter: (row: object) => boolean,
) => Iterable<[TKey, WithVirtualProps<T, TKey>]>

/**
 * A test on a stored row that is false only when `expression` must be false
 * on the row's enriched copy, so a scan can skip enriching rows that fail.
 * It reads one `eq(field, literal)` conjunct. The copy holds each enumerable
 * own root field of the stored row and lacks the others, so its field is the
 * stored value or `undefined`, which matches no literal.
 */
export function compileStoredRowPrefilter(
  expression: BasicExpression<boolean>,
): ((row: object) => boolean) | undefined {
  const conjuncts =
    expression.type === `func` && expression.name === `and`
      ? expression.args
      : [expression]
  for (const conjunct of conjuncts) {
    const eq = equalityConjunct(conjunct, getPropRefPropertyPath)
    if (eq) {
      const { path, value, direct } = eq
      return (row) => {
        const field = readPath(row as Record<string, unknown>, path)
        // Unchanged primitive literals cannot collide with encoded keys.
        // NaN, reserved strings and object values need normalized equality.
        return direct && typeof field !== `object`
          ? field === value
          : areSameValueZeroEqual(normalizeValue(field), value)
      }
    }
  }
  return undefined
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
    const rows = prefilter ? scanStoredRows!(prefilter) : collection.entries()
    for (const [key, value] of rows) {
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

  const collectByKeys = (
    keys: Iterable<TKey>,
    filter?: (value: WithVirtualProps<T, TKey>) => boolean,
  ) => {
    const changes: Array<ChangeMessage<WithVirtualProps<T, TKey>, TKey>> = []
    for (const key of keys) {
      const value = collection.get(key)
      if (value !== undefined && (filter?.(value) ?? true)) {
        changes.push({ type: `insert`, key, value })
      }
    }
    return changes
  }

  // Validate that limit without orderBy doesn't happen
  if (options.limit !== undefined && !options.orderBy) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `limit cannot be used without orderBy`
        : codedMessage(94),
    )
  }

  const compileWhere = () => createFilterFunctionFromExpression(options.where!)

  // First check if orderBy is present (optionally with limit)
  if (options.orderBy) {
    // Get ordered keys using index optimization when possible
    const orderedKeys = getOrderedKeys(
      collection,
      options.orderBy,
      options.limit,
      options.where ? compileWhere() : undefined,
      options.optimizedOnly,
      options.where,
    )

    return orderedKeys && collectByKeys(orderedKeys)
  }

  // If no orderBy OR orderBy optimization failed, use where clause optimization
  if (!options.where) {
    // No filtering, return all items
    return collectFilteredResults()
  }

  const scan = () => collectFilteredResults(compileWhere())
  try {
    // Try to optimize the query using indexes
    const optimizationResult = optimizeCollectionExpression(
      options.where,
      collection,
    )

    if (optimizationResult.canOptimize) {
      // Use index optimization. When the index lookup is inexact, the keys
      // are a superset of the true result (some conditions could not be
      // served by an index), so re-check each row against the full expression.
      return collectByKeys(
        optimizationResult.matchingKeys,
        optimizationResult.isExact ? undefined : compileWhere(),
      )
    }
    if (!options.optimizedOnly) return scan()
  } catch (error) {
    // If anything goes wrong with the where clause, fall back to full scan
    console.warn(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `${collection.id ? `[${collection.id}] ` : ``}Error processing where clause, falling back to full scan:`
        : codedWarning(213, { id: collection.id }),
      error,
    )
    if (!options.optimizedOnly) return scan()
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
      const matches = filterFn(change.value)
      if (change.type !== `update`) {
        if (matches) filteredChanges.push(change)
      } else {
        const previous = change.previousValue
        const matchedBefore = previous && filterFn(previous)
        if (matches) {
          filteredChanges.push(
            matchedBefore ? change : { ...change, type: `insert` },
          )
        } else if (matchedBefore) {
          filteredChanges.push({ ...change, type: `delete`, value: previous })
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
function lookupSelectiveNonOrderByKeys<
  T extends object,
  TKey extends string | number,
>(
  expr: BasicExpression<boolean>,
  collection: CollectionLike<T, TKey>,
  orderByPath: ReadonlyArray<string> | undefined,
  maxKeys: number,
): Iterable<TKey> | undefined {
  if (expr.type !== `func`) return undefined
  if (expr.name === `and`) {
    for (const arg of expr.args) {
      const match = lookupSelectiveNonOrderByKeys(
        arg as BasicExpression<boolean>,
        collection,
        orderByPath,
        maxKeys,
      )
      if (match) return match
    }
    return undefined
  }
  if ((expr.name !== `eq` && expr.name !== `in`) || expr.args.length !== 2)
    return undefined
  const [a, b] = expr.args
  const refArg =
    a?.type === `ref`
      ? a
      : expr.name === `eq` && b?.type === `ref`
        ? b
        : undefined
  const valArg = refArg === a ? b : a
  if (!refArg || valArg?.type !== `val`) return undefined
  const propPath = getPropRefPropertyPath(refArg)
  if (
    orderByPath &&
    propPath.length === orderByPath.length &&
    propPath.every((seg, i) => seg === orderByPath[i])
  ) {
    return undefined
  }
  const index = findCollectionIndex(
    collection,
    propPath,
    undefined,
    (candidate) => candidate.supports(`eq`),
  )
  if (!index) return undefined
  const values =
    expr.name === `eq`
      ? [valArg.value]
      : Array.isArray(valArg.value)
        ? valArg.value
        : undefined
  if (!values) return undefined
  let total = 0
  const buckets: Array<KeyBucket<TKey>> = []
  for (const val of values) {
    let bucket: KeyBucket<TKey>
    try {
      bucket = index[readExactBucket]?.(val) ?? index.lookup(`eq`, val)
    } catch {
      return undefined
    }
    if (bucket.size === 0) continue
    total += bucket.size
    if (total > maxKeys) return undefined
    buckets.push(bucket)
  }
  if (buckets.length === 0) return []
  if (buckets.length === 1) return buckets[0]!.keys()
  const combined = new Set<TKey>()
  for (const bucket of buckets) {
    for (const key of bucket.keys()) combined.add(key)
  }
  return combined
}

function getOrderedKeys<T extends object, TKey extends string | number>(
  collection: CollectionLike<T, TKey>,
  orderBy: OrderBy,
  limit?: number,
  whereFilter?: (item: T) => boolean,
  optimizedOnly?: boolean,
  whereExpression?: BasicExpression<boolean>,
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
      ensureCollectionIndexForField(
        fieldPath[0]!,
        fieldPath,
        collection as CollectionImpl<T, TKey>,
        compareOpts,
        supportsOrderedIndexStructure,
      )

      // Find the index
      const index = findCollectionIndex(
        collection,
        fieldPath,
        compareOpts,
        supportsOrderedRange,
      )

      if (index) {
        // When `where` has a selective indexed eq/inArray filter on a different
        // field than `orderBy`, sorting those few matching keys avoids walking
        // the full orderBy index while matching BTreeIndex/ReverseIndex tie order.
        const collectionSize = (collection as { size?: number }).size
        // Only bypass the orderBy index when it uses built-in BTree/ReverseIndex
        // tie ordering; custom ordered index subclasses own their own tie order.
        const isBuiltInOrderIndex =
          (index as { readonly [usesBuiltInOrder]?: boolean })[
            usesBuiltInOrder
          ] === true
        if (whereExpression && collectionSize && isBuiltInOrderIndex) {
          if (limit !== undefined && limit <= 0) return []
          const maxKeys =
            limit !== undefined
              ? Math.min(
                  Math.floor(collectionSize / 8),
                  Math.max(Math.ceil(limit) * 2, 16),
                )
              : Math.floor(collectionSize / 8)
          const selectiveKeys = lookupSelectiveNonOrderByKeys(
            whereExpression,
            collection,
            fieldPath,
            maxKeys,
          )
          if (selectiveKeys) {
            const compareValues = makeComparator(compareOpts)
            const reversed = index instanceof ReverseIndex
            const matched: Array<{ key: TKey; term: unknown }> = []
            for (const key of selectiveKeys) {
              const value = collection.get(key)
              if (value === undefined || whereFilter?.(value) === false)
                continue
              matched.push({
                key,
                term: readPath(
                  value as Record<string, unknown>,
                  fieldPath,
                  true,
                ),
              })
            }
            matched.sort(
              (a, b) =>
                compareValues(a.term, b.term) ||
                (reversed && a.term != null
                  ? compareKeysReversed(a.key, b.key)
                  : compareKeys(a.key, b.key)),
            )
            return matched
              .slice(0, limit === undefined ? undefined : Math.ceil(limit))
              .map(({ key }) => key)
          }
        }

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

  // Evaluate each ordering term only when a comparison needs it.
  const clauses = orderBy.map((clause) => {
    const { expression } = clause
    return {
      extract:
        expression.type === `ref`
          ? (row: Record<string, unknown>) =>
              readPath(row, expression.path, true)
          : compileSingleRowExpression(expression),
      compare: makeComparator(buildCompareOptions(clause, collection)),
    }
  })
  const rows: Array<{
    key: TKey
    value: Record<string, unknown>
    terms: Array<unknown>
  }> = []
  const compare = (a: (typeof rows)[number], b: (typeof rows)[number]) => {
    for (let index = 0; index < clauses.length; index++) {
      const { extract, compare: compareValues } = clauses[index]!
      if (index === a.terms.length) a.terms.push(extract(a.value))
      if (index === b.terms.length) b.terms.push(extract(b.value))
      const order = compareValues(a.terms[index], b.terms[index])
      if (order !== 0) return order
    }
    return 0
  }

  for (const [key, value] of collection.entries()) {
    if (whereFilter?.(value) === false) continue
    rows.push({
      key,
      value: value as Record<string, unknown>,
      terms: [],
    })
  }

  rows.sort(compare)
  return rows.slice(0, limit).map(({ key }) => key)
}
