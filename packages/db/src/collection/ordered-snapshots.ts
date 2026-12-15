// Ordered snapshots for a Collection subscription: the index-ordered reads and
// requests that the ordered source loader and the index runtime use. Only
// those modules import this file, so an app without indexes or ordered
// loading does not ship it. The subscription forwards each call with a host
// object that exposes exactly the members these functions read.
import { and, eq } from '../query/builder/functions.js'
import { PropRef, Value, getPropRefPropertyPath } from '../query/ir.js'
import { codedMessage, devBuild } from '../error-message.js'
import type { BasicExpression } from '../query/ir.js'
import type { compileExpression } from '../query/compiler/evaluators.js'
import type { IndexRuntime } from '../indexes/index-runtime.js'
import type { createFilterFunctionFromExpression } from './change-events.js'
import type { IndexReader } from '../indexes/base-index.js'
import type {
  ChangeMessage,
  LoadSubsetOptions,
  LoadSubsetRequestResult,
} from '../types.js'
import type { CollectionImpl } from './index.js'
import type {
  CollectionSubscription,
  CollectionSubscriptionOptions,
  RequestLimitedSnapshotOptions,
  SubsetDemand,
} from './subscription.js'

export type OrderedSnapshotHost = {
  subscription: CollectionSubscription
  source: CollectionImpl<any, any, any, any, any>
  config: CollectionSubscriptionOptions
  sent: Set<string | number>
  index: IndexReader<string | number> | undefined
  runtime: IndexRuntime | undefined
  isClosed: () => boolean
  publish: (changes: Array<ChangeMessage<any, any>>) => void
  startDemand: (options: LoadSubsetOptions) => {
    demand: SubsetDemand
    result: LoadSubsetRequestResult
    started: boolean
  }
  isActive: (demand: SubsetDemand) => boolean
  release: (demand: SubsetDemand, failure?: { error: unknown }) => void
  observe: (
    result: LoadSubsetRequestResult,
    demand: SubsetDemand,
    options: LoadSubsetOptions,
    trackStatus: boolean,
  ) => void
  compileExpression: typeof compileExpression
  createFilter: typeof createFilterFunctionFromExpression
}

/**
 * Count source rows within this subscription's predicate, in index order
 * through a boundary value. The index runtime counts them, so an app
 * without indexes does not ship it. An index without the runtime cannot
 * continue from a cursor, and the continuation request reports that.
 */
export function countSourceRows(
  host: OrderedSnapshotHost,
  boundaryValue: unknown,
  nullsFirst: boolean,
): number {
  const index = host.index!
  return (
    host.runtime?.countOrderedPrefixRows(
      index,
      boundaryValue,
      nullsFirst,
      host.source,
      host.config.whereExpression,
    ) ?? 0
  )
}

/** Read source-derived ordered rows without starting demand. */
export function readOrderedSnapshot(
  host: OrderedSnapshotHost,
  options: LoadSubsetOptions,
): Array<ChangeMessage<Record<string, unknown>, string | number>> {
  const predicates = [
    host.config.whereExpression,
    options.where,
    options.cursor?.whereFrom,
  ].filter((where) => where !== undefined)
  const snapshot = host.source.currentStateAsChanges({
    orderBy: options.orderBy,
    limit: options.limit,
    where:
      predicates.length > 0
        ? predicates.reduce((left, right) => and(left, right))
        : undefined,
  })
  // Optimistic rows can fill the visible window but cannot establish a
  // provider offset or cursor boundary. Excluding their keys is conservative
  // when an optimistic update hides a source row in the local ordered view.
  return Array.isArray(snapshot)
    ? snapshot.filter(({ key }) => !host.source._hasOptimisticOverlay(key))
    : []
}

/**
 * Sends a snapshot that fulfills the `where` clause and all rows are bigger or equal to the cursor.
 * Requires a range index to be set with `setOrderByIndex` prior to calling this method.
 * It uses that range index to load the items in the order of the index.
 *
 * Cursor requests use one minValue for the leading order term. For a
 * multi-column order, a separate equality request loads the complete
 * leading-value tie before local ordering applies the trailing terms.
 *
 * Note 1: it may load more rows than the provided LIMIT because it loads all values equal to the first cursor value + limit values greater.
 *         This is needed to ensure that it does not accidentally skip duplicate values when the limit falls in the middle of some duplicated values.
 * Note 2: it does not send keys that have already been sent before.
 */
export function requestLimitedSnapshot(
  host: OrderedSnapshotHost,
  {
    refetch,
    orderBy,
    limit,
    minValues,
    offset,
    trackLoadSubsetPromise: shouldTrackLoadSubsetPromise = true,
    onLoadSubsetResult,
  }: RequestLimitedSnapshotOptions,
) {
  // The subscription checks closure, the limit and the index before this.
  // Validate cursor input before local delivery changes sent keys or calls user code.
  const indexRuntime = host.runtime
  if (minValues?.length && !indexRuntime)
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Missing cursor runtime`
        : codedMessage(264),
    )
  const whereFromCursor = minValues
    ? indexRuntime?.buildCursor(orderBy, minValues)
    : undefined

  // Check if minValues has a first element (regardless of its value)
  // This distinguishes between "no min value provided" vs "min value is undefined"
  const hasMinValue = minValues !== undefined && minValues.length > 0
  // Derive first column value from minValues (used for local index operations)
  const minValue = minValues?.[0]
  // Cast for index operations (index expects string | number)
  const minValueForIndex = minValue as string | number | undefined

  const index = host.index!
  const where = host.config.whereExpression
  const whereFilterFn = where ? host.createFilter(where) : undefined

  const filterFn = (key: string | number | undefined): boolean => {
    if (key !== undefined && host.sent.has(key)) {
      return false
    }

    const value = host.source.get(key)
    if (value === undefined) {
      return false
    }

    return whereFilterFn?.(value) ?? true
  }

  let biggestObservedValue = minValueForIndex
  const changes: Array<ChangeMessage<any, string | number>> = []

  // If we have a minValue we need to handle the case
  // where there might be duplicate values equal to minValue that we need to include
  // because we can have data like this: [1, 2, 3, 3, 3, 4, 5]
  // so if minValue is 3 then the previous snapshot may not have included all 3s
  // e.g. if it was offset 0 and limit 3 it would only have loaded the first 3
  //      so we load all rows equal to minValue first, to be sure we don't skip any duplicate values
  let keys: Array<string | number> = []
  if (hasMinValue) {
    // First, get all items with the same FIRST COLUMN value as minValue
    // This provides wide bounds for the local index
    const { expression } = orderBy[0]!
    const allRowsWithMinValue = host.source.currentStateAsChanges({
      where: eq(expression, new Value(minValueForIndex)),
    })

    if (allRowsWithMinValue) {
      const keysWithMinValue = allRowsWithMinValue
        .map((change) => change.key)
        .filter(filterFn)

      // Add items with the minValue first without spreading large arrays onto
      // the JS call stack.
      for (const key of keysWithMinValue) keys.push(key)

      // Then get items greater than minValue
      const keysGreaterThanMin = index.take(
        limit - keys.length,
        minValueForIndex!,
        filterFn,
      )
      for (const key of keysGreaterThanMin) keys.push(key)
    } else {
      keys = index.take(limit, minValueForIndex!, filterFn)
    }
  } else {
    // No min value provided, start from the beginning
    keys = index.takeFromStart(limit, filterFn)
  }

  const valuesNeeded = () => Math.max(limit - changes.length, 0)
  const collectionExhausted = () => keys.length === 0

  // Create a value extractor for the orderBy field to properly track the biggest indexed value
  const orderByExpression = orderBy[0]!.expression
  const valueExtractor =
    orderByExpression.type === `ref`
      ? host.compileExpression(
          new PropRef(getPropRefPropertyPath(orderByExpression)),
          true,
        )
      : null

  while (valuesNeeded() > 0 && !collectionExhausted()) {
    for (const key of keys) {
      const value = host.source.get(key)!
      changes.push({
        type: `insert`,
        key,
        value,
      })
      // Extract the indexed value (e.g., salary) from the row, not the full row
      // This is needed for index.take() to work correctly with the BTree comparator
      biggestObservedValue = valueExtractor ? valueExtractor(value) : value
    }

    keys = index.take(valuesNeeded(), biggestObservedValue!, filterFn)
  }

  // Reserve rows before publication. A direct truncate replay keeps them in
  // the private replacement, but repeated ordered snapshots must continue.
  for (const change of changes) {
    host.sent.add(change.key)
  }

  host.publish(changes)
  // A subscriber callback can synchronously tear down this subscription.

  if (host.isClosed()) return

  // Build cursor expressions for sync layer loadSubset
  // The cursor expressions are separate from the main where clause
  // so the sync layer can choose cursor-based or offset-based pagination.
  // A local key is not an authoritative provider cursor: sparse source rows
  // and callback reentry can leave lower-ranked provider rows unseen.
  let cursorExpressions:
    | {
        whereFrom: BasicExpression<boolean>
        whereCurrent: BasicExpression<boolean>
      }
    | undefined

  if (whereFromCursor && minValues) {
    const whereCurrentCursor = indexRuntime?.buildCursorCurrent(
      orderBy,
      minValues,
    )
    if (whereCurrentCursor) {
      cursorExpressions = {
        whereFrom: whereFromCursor,
        whereCurrent: whereCurrentCursor,
      }
    }
  }

  // A cursor value does not bound how many provider rows precede it. When an
  // adapter ignores cursor expressions and no offset was supplied, only a
  // full-source request can reach an arbitrary cursor value. Otherwise,
  // selected keys and optimistic overlays can each hide source rows from a
  // local page. Their cardinalities bound how many extra provider rows the
  // request may need to reach `limit` visible rows.
  const overlaySize = host.source._optimisticOverlaySize()
  const providerLimit =
    offset !== undefined
      ? limit + overlaySize
      : hasMinValue
        ? undefined
        : limit + host.sent.size + overlaySize

  // Request the sync layer to load more data
  // don't await it, we will load the data into the collection when it comes in
  // Note: `where` does NOT include cursor expressions - they are passed separately
  // The sync layer can choose to use cursor-based or offset-based pagination
  const loadOptions: LoadSubsetOptions = {
    ...(refetch ? { refetch: true } : {}),
    where, // Main filter only, no cursor
    limit: providerLimit,
    orderBy,
    cursor: cursorExpressions, // Cursor expressions passed separately
    offset: offset ?? 0,
    subscription: host.subscription,
  }

  const { demand, result: syncResult, started } = host.startDemand(loadOptions)
  if (!host.isActive(demand)) return

  // Report the result synchronously, including a wait for an unavailable loader.
  onLoadSubsetResult?.(
    syncResult,
    demand.acquisition.options,
    (primaryFailure) => host.release(demand, primaryFailure),
  )
  if (!host.isActive(demand)) return
  if (started) {
    host.observe(
      syncResult,
      demand,
      demand.acquisition.options,
      shouldTrackLoadSubsetPromise,
    )
  }
  if (!host.isActive(demand)) return
}
