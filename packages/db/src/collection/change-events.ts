import { compareKeys, normalizeWindowCount } from '@tanstack/db-ivm'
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
import { PropRef, getPropRefPropertyPath } from '../query/ir.js'
import { equalityConjunct, readPath } from '../query/equality-conjunct.js'
import {
  areSameValueZeroEqual,
  makeComparator,
  normalizeValue,
} from '../utils/comparison.js'
import { buildCompareOptions } from '../query/compiler/order-by'
import { codedMessage, devBuild } from '../error-message.js'
import { CollectionChangedDuringSnapshotError } from '../errors.js'
import type {
  ChangeMessage,
  CollectionLike,
  CurrentStateAsChangesOptions,
  SubscribeChangesOptions,
} from '../types'
import type { CollectionImpl } from './index.js'
import type { KeyBucket } from '../indexes/base-index.js'
import type { BasicExpression, Func } from '../query/ir.js'
import type { WithVirtualProps } from '../virtual-props.js'

/**
 * Visits visible entries, enriched with virtual properties, whose stored row
 * passes `prefilter`.
 */
export type StoredRowScan<T extends object, TKey extends string | number> = (
  prefilter: (row: object) => boolean,
  visit: RowVisitor<T, TKey>,
) => void

type RowVisitor<T extends object, TKey extends string | number> = (
  key: TKey,
  value: WithVirtualProps<T, TKey>,
) => void

/**
 * Visits the visible rows that pass `filterFn`, or every row without one.
 */
type RowScan<T extends object, TKey extends string | number> = (
  filterFn: ((value: WithVirtualProps<T, TKey>) => boolean) | undefined,
  visit: RowVisitor<T, TKey>,
) => void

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
 * import { eq, IR } from '@tanstack/db'
 *
 * // Given an existing collection with status, name, and score fields:
 * // Get all items as changes
 * const allChanges = currentStateAsChanges(collection)
 *
 * // Use a single-row expression to filter by status.
 * const active = eq(new IR.PropRef<string>(['status']), 'active')
 * const activeChanges = currentStateAsChanges(collection, { where: active })
 *
 * // Get items ordered by name with limit
 * const topUsers = currentStateAsChanges(collection, {
 *   orderBy: [
 *     {
 *       expression: new IR.PropRef<string>(['name']),
 *       compareOptions: { direction: 'asc', nulls: 'last' },
 *     },
 *   ],
 *   limit: 10
 * })
 *
 * // Get active users ordered by score (highest score first)
 * const topActiveUsers = currentStateAsChanges(collection, {
 *   where: active,
 *   orderBy: [
 *     {
 *       expression: new IR.PropRef<number>(['score']),
 *       compareOptions: { direction: 'desc', nulls: 'last' },
 *     },
 *   ],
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
  const scanRows: RowScan<T, TKey> = (filterFn, visit) => {
    const accept: RowVisitor<T, TKey> = filterFn
      ? (key, value) => {
          if (filterFn(value)) visit(key, value)
        }
      : visit
    // Reject rows by a stored field before enriching them; survivors still
    // pass through the full predicate. Without a prefilter, still scan stored
    // rows directly to avoid generator and tuple allocations.
    if (scanStoredRows)
      scanStoredRows(
        (options.where && compileStoredRowPrefilter(options.where)) ||
          (() => true),
        accept,
      )
    else for (const [key, value] of collection.entries()) accept(key, value)
  }

  // Collects the rows of one scan as inserts.
  const collect = (
    filterFn?: (value: WithVirtualProps<T, TKey>) => boolean,
    keys?: Iterable<TKey>,
  ): Array<ChangeMessage<WithVirtualProps<T, TKey>, TKey>> => {
    const result: Array<ChangeMessage<WithVirtualProps<T, TKey>, TKey>> = []
    if (keys) {
      // A loop of its own: an indexed read pays no call per row. The keys
      // come from an index or from a scan of the visible rows, so a key
      // without a row lost it during the read: a comparator deleted it,
      // which `StringCollationConfig` forbids.
      for (const key of keys) {
        const value = collection.get(key)
        if (value === undefined)
          throw new CollectionChangedDuringSnapshotError()
        if (filterFn?.(value) ?? true)
          result.push({ type: `insert`, key, value })
      }
    } else {
      scanRows(filterFn, (key, value) => {
        result.push({ type: `insert`, key, value })
      })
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

  const compileWhere = () => createFilterFunctionFromExpression(options.where!)

  // First check if orderBy is present (optionally with limit)
  if (options.orderBy) {
    const orderBy = options.orderBy
    const whereFilter = options.where ? compileWhere() : undefined
    // A limit is a PostgreSQL window count: it rounds, and an invalid one
    // throws before any index or row is read.
    const limit = normalizeWindowCount(options.limit)

    // For single-column orderBy on a ref expression, try index optimization
    if (orderBy.length === 1) {
      const clause = orderBy[0]!
      const orderByExpression = clause.expression

      if (orderByExpression.type === `ref`) {
        const fieldPath = orderByExpression.path
        const compareOpts = buildCompareOptions(clause, collection)

        ensureCollectionIndexForField(
          fieldPath,
          collection as CollectionImpl<T, TKey>,
          compareOpts,
          supportsOrderedIndexStructure,
        )

        const index = findCollectionIndex(
          collection,
          fieldPath,
          compareOpts,
          supportsOrderedRange,
        )

        if (index) {
          // When `where` has a selective indexed eq/inArray filter on a
          // different field than `orderBy`, sorting those few matching keys
          // avoids walking the full orderBy index. Only a built-in
          // BTree/ReverseIndex order index is bypassed: a custom ordered index
          // owns its own tie order.
          const collectionSize = (collection as { size?: number }).size
          const isBuiltInOrderIndex =
            (index as { readonly [usesBuiltInOrder]?: boolean })[
              usesBuiltInOrder
            ] === true
          if (options.where && collectionSize && isBuiltInOrderIndex) {
            if (limit === 0) return []
            const maxKeys = Math.min(
              Math.floor(collectionSize / 8),
              limit === undefined ? Infinity : Math.max(limit * 2, 16),
            )
            const selectiveKeys = lookupSelectiveNonOrderByKeys(
              options.where,
              collection,
              fieldPath,
              maxKeys,
            )
            if (selectiveKeys) {
              const compareValues = makeComparator(compareOpts)
              const extractTerm = compileSingleRowExpression(
                new PropRef(fieldPath),
              )
              const reversed = index instanceof ReverseIndex
              const matched: Array<{ key: TKey; term: unknown }> = []
              for (const key of selectiveKeys) {
                const value = collection.get(key)
                if (value === undefined || whereFilter?.(value) === false)
                  continue
                matched.push({
                  key,
                  term: extractTerm(value as Record<string, unknown>),
                })
              }
              matched.sort(
                (a, b) =>
                  compareValues(a.term, b.term) ||
                  (reversed && a.term != null
                    ? compareKeysReversed(a.key, b.key)
                    : compareKeys(a.key, b.key)),
              )
              return collect(
                undefined,
                matched.slice(0, limit).map(({ key }) => key),
              )
            }
          }

          // Use index optimization: take the keys that match the filter and
          // limit. An index holds exactly the visible keys, so each key it
          // returns has a row.
          return collect(
            undefined,
            index.takeFromStart(
              limit ?? index.keyCount,
              whereFilter && ((key) => whereFilter(collection.get(key)!)),
            ),
          )
        }
      }
    }

    if (options.optimizedOnly) return
    // A limit of zero returns no row, so it reads none.
    if (limit === 0) return []

    // Evaluate each ordering term only when a comparison needs it.
    const clauses = orderBy.map((clause) => {
      const { expression } = clause
      return [
        compileSingleRowExpression(
          expression.type === `ref` ? new PropRef(expression.path) : expression,
        ),
        makeComparator(buildCompareOptions(clause, collection)),
      ] as const
    })
    type OrderedRow = [TKey, WithVirtualProps<T, TKey>, Array<unknown>]
    const rows: Array<OrderedRow> = []
    const compare = (a: OrderedRow, b: OrderedRow) => {
      for (let index = 0; index < clauses.length; index++) {
        const [extract, compareValues] = clauses[index]!
        if (index === a[2].length)
          a[2].push(extract(a[1] as Record<string, unknown>))
        if (index === b[2].length)
          b[2].push(extract(b[1] as Record<string, unknown>))
        const order = compareValues(a[2][index], b[2][index])
        if (order !== 0) return order
      }
      return 0
    }

    // A bounded scan holds at most twice its limit. At that size it keeps only
    // the ordered prefix, and a later row enters only when it sorts before the
    // last row of that prefix: a row that ties it stays behind it. Without a
    // limit it keeps every row.
    const keep = limit ?? Infinity
    let last: OrderedRow | undefined
    let row: OrderedRow = [undefined!, undefined!, []]
    scanRows(whereFilter, (key, value) => {
      row[0] = key
      row[1] = value
      row[2].length = 0
      if (last && compare(row, last) >= 0) return
      rows.push(row)
      row = [key, value, []]
      if (rows.length >= 2 * keep) {
        rows.sort(compare)
        rows.splice(keep)
        last = rows[rows.length - 1]
      }
    })

    rows.sort(compare)
    // The comparator ran during the scan and the sort. A returned key without
    // a row lost it then: the comparator deleted it, which
    // `StringCollationConfig` forbids.
    return rows.slice(0, limit).map(([key, value]) => {
      if (!collection.has(key)) throw new CollectionChangedDuringSnapshotError()
      return { type: `insert`, key, value }
    })
  }

  // If no orderBy OR orderBy optimization failed, use where clause optimization
  if (!options.where) {
    // No filtering, return all items
    return collect()
  }

  const expression = options.where
  // Try to optimize the query using indexes
  const optimizationResult = optimizeCollectionExpression(
    expression,
    collection,
  )

  if (optimizationResult.canOptimize) {
    // Use index optimization. When the index lookup is inexact, the keys
    // are a superset of the true result (some conditions could not be
    // served by an index), so re-check each row against the full expression.
    const filterFn = optimizationResult.isExact ? undefined : compileWhere()
    return collect(filterFn, optimizationResult.matchingKeys)
  }
  if (!options.optimizedOnly) return collect(compileWhere())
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
 * Keys of a selective indexed `eq`/`in` conjunct on a field other than the
 * order field, or undefined when no conjunct is selective enough: at most
 * `maxKeys` keys.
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
  // Depth-first, left to right, on an explicit stack: a deep conjunction
  // must not overflow the call stack.
  const pending: Array<BasicExpression<boolean>> = [expr]
  while (pending.length > 0) {
    const node = pending.pop()!
    if (node.type === `func` && node.name === `and`) {
      for (let i = node.args.length - 1; i >= 0; i--)
        pending.push(node.args[i] as BasicExpression<boolean>)
      continue
    }
    const match = selectiveEqualityKeys(node, collection, orderByPath, maxKeys)
    if (match) return match
  }
  return undefined
}

function selectiveEqualityKeys<T extends object, TKey extends string | number>(
  expr: BasicExpression<boolean>,
  collection: CollectionLike<T, TKey>,
  orderByPath: ReadonlyArray<string> | undefined,
  maxKeys: number,
): Iterable<TKey> | undefined {
  // A non-function operand has no name, so the name check below rejects it.
  const func = expr as Func<boolean>
  if ((func.name !== `eq` && func.name !== `in`) || func.args.length !== 2)
    return undefined
  // The arity check above makes both operands expressions: the builder lowers
  // every argument, undefined included, to one.
  const a = func.args[0]!
  const b = func.args[1]!
  const refArg =
    a.type === `ref`
      ? a
      : func.name === `eq` && b.type === `ref`
        ? b
        : undefined
  const valArg = refArg === a ? b : a
  if (!refArg || valArg.type !== `val`) return undefined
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
    func.name === `eq`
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
