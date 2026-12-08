import { MultiSet } from '@tanstack/db-ivm'
import { UnsupportedRootScalarSelectError } from '../../errors.js'
import { normalizeOrderByPaths } from '../compiler/expressions.js'
import { buildQuery, getQueryIR } from '../builder/index.js'
import {
  ConditionalSelect,
  IncludesSubquery,
  collectCollectionSources,
  getHavingExpression,
  getWhereExpression,
  isBasicOrAggregateExpression,
  isExpressionLike,
  requireCollectionSource,
} from '../ir.js'
import { isRefProxy } from '../builder/ref-proxy-identity.js'
import { codedMessage, devBuild } from '../../error-message.js'
import {
  areWatchedPathsEqual,
  mergeWatchedPaths,
  normalizeWatchedPaths,
} from './watched-paths.js'
import type { WatchedPaths } from './watched-paths.js'
import type { MultiSetArray, RootStreamBuilder } from '@tanstack/db-ivm'
import type { Collection } from '../../collection/index.js'
import type { ChangeMessage, StringCollationConfig } from '../../types.js'
import type { InitialQueryBuilder, QueryBuilder } from '../builder/index.js'
import type { Context } from '../builder/types.js'
import type {
  CollectionSourceRef,
  From,
  OrderBy,
  PropRef,
  QueryIR,
} from '../ir.js'

export { areWatchedPathsEqual, mergeWatchedPaths, normalizeWatchedPaths }
export type { WatchedPaths }

/**
 * Helper function to extract collections from a compiled query.
 * Traverses the query IR to find all collection references.
 * Maps collections by their ID (not alias) as expected by the compiler.
 */
export function extractCollectionsFromQuery(
  query: QueryIR,
): Record<string, Collection<any, any, any>> {
  const collections: Record<string, Collection<any, any, any>> = {}
  for (const source of collectCollectionSources(query)) {
    collections[source.collection.id] = source.collection
  }
  return collections
}

export { collectCollectionSources as extractCollectionSources }

/**
 * Whether a source permits initial-query readiness, which live queries and
 * `skipInitial` Effects share. An on-demand source serves its consumer through
 * subset demand, whose settlement each consumer tracks, so its own Collection
 * readiness does not gate the consumer; that readiness can lag, as a
 * progressive source's background full sync does. An eager source serves no
 * subset demand, so it must reach ready.
 */
export function sourcePermitsInitialReadiness(
  collection: Pick<Collection, `config` | `isReady`>,
): boolean {
  return collection.config.syncMode === `on-demand` || collection.isReady()
}

/**
 * Helper function to extract the collection that is referenced in the query's FROM clause.
 * The FROM clause may refer directly to a collection or indirectly to a subquery.
 */
export function extractCollectionFromSource(query: {
  readonly from: any
}): Collection<any, any, any> {
  const from = query.from

  if (from.type === `collectionRef`) {
    return from.collection
  } else if (from.type === `descriptorRef`) {
    return requireCollectionSource(from)
  } else if (from.type === `queryRef`) {
    // Recursively extract from subquery
    return extractCollectionFromSource(from.query)
  } else if (from.type === `unionFrom`) {
    return extractCollectionFromSource({ from: from.sources[0] })
  } else if (from.type === `unionAll`) {
    return extractCollectionFromSource(from.queries[0])
  }

  throw new Error(
    devBuild() && process.env.NODE_ENV !== `production`
      ? `Failed to extract collection. Invalid FROM clause: ${JSON.stringify(query)}`
      : codedMessage(160),
  )
}

/**
 * Check if a value is a nested select object (plain object, not an expression)
 */
function isNestedSelectObject(obj: any): boolean {
  if (obj === null || typeof obj !== `object`) return false
  if (isExpressionLike(obj)) return false
  // Ref proxies from spread operations
  if (isRefProxy(obj)) return false
  return true
}

/**
 * Builds a query IR from a config object that contains either a query builder
 * function or a QueryBuilder instance.
 */
export function buildQueryFromConfig<TContext extends Context>(config: {
  query:
    | ((q: InitialQueryBuilder) => QueryBuilder<TContext>)
    | QueryBuilder<TContext>
  requireObjectResult?: boolean
}): QueryIR {
  // Build the query using the provided query builder function or instance
  const query =
    typeof config.query === `function`
      ? buildQuery<TContext>(config.query)
      : getQueryIR(config.query)

  if (
    config.requireObjectResult &&
    query.select &&
    !isNestedSelectObject(query.select)
  ) {
    throw new UnsupportedRootScalarSelectError()
  }

  return query
}

/**
 * Helper function to send changes to a D2 input stream.
 * Converts ChangeMessages to D2 MultiSet data and sends to the input.
 *
 * @returns The number of multiset entries sent
 */
export function sendChangesToInput(
  input: RootStreamBuilder<unknown>,
  changes: Iterable<ChangeMessage>,
): number {
  const multiSetArray: MultiSetArray<unknown> = []
  for (const change of changes) {
    const key = change.key
    if (change.type === `insert`) {
      multiSetArray.push([[key, change.value], 1])
    } else if (change.type === `update`) {
      multiSetArray.push([[key, change.previousValue], -1])
      multiSetArray.push([[key, change.value], 1])
    } else {
      // change.type === `delete`
      multiSetArray.push([[key, change.value], -1])
    }
  }

  if (multiSetArray.length !== 0) {
    input.sendData(new MultiSet(multiSetArray))
  }

  return multiSetArray.length
}

/** Splits updates into a delete of the old value and an insert of the new value */
export function* splitUpdates<
  T extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
>(
  changes: Iterable<ChangeMessage<T, TKey>>,
): Generator<ChangeMessage<T, TKey>> {
  for (const change of changes) {
    if (change.type === `update`) {
      yield { type: `delete`, key: change.key, value: change.previousValue! }
      yield { type: `insert`, key: change.key, value: change.value }
    } else {
      yield change
    }
  }
}

function findSourceScope(
  query: QueryIR,
  sourceId: string,
): { ownerQuery: QueryIR; sourceRef: CollectionSourceRef } | null {
  const checkSource = (
    source: From | undefined,
  ): { ownerQuery: QueryIR; sourceRef: CollectionSourceRef } | null => {
    if (!source) return null
    if (source.type === `collectionRef` || source.type === `descriptorRef`) {
      return source.sourceId === sourceId
        ? { ownerQuery: query, sourceRef: source }
        : null
    }
    if (source.type === `queryRef`) {
      return findSourceScope(source.query, sourceId)
    }
    return null
  }

  const fromMatch = checkSource(query.from)
  if (fromMatch) return fromMatch

  if (query.join) {
    for (const join of query.join) {
      const joinMatch = checkSource(join.from)
      if (joinMatch) return joinMatch
    }
  }

  return null
}

function isConditionalSelectNode(value: unknown): value is ConditionalSelect {
  return (
    value instanceof ConditionalSelect ||
    (value !== null &&
      typeof value === `object` &&
      (value as { type?: unknown }).type === `conditionalSelect` &&
      Array.isArray((value as { branches?: unknown }).branches))
  )
}

function isIncludesSubqueryNode(value: unknown): value is IncludesSubquery {
  return (
    value instanceof IncludesSubquery ||
    (value !== null &&
      typeof value === `object` &&
      (value as { type?: unknown }).type === `includesSubquery`)
  )
}

/**
 * Statically extracts the property paths read from `sourceId` in its owning
 * query scope (`where`, `join.on`, `groupBy`, `having`, `orderBy`, `select`).
 * Returns `null` (fail closed) whenever the query can observe arbitrary fields
 * (functional callbacks, unions, omitted `select` without `groupBy`, whole-row
 * refs/spreads, includes subqueries, or unknown IR nodes).
 */
export function extractWatchedPathsForSource(
  rootQuery: QueryIR,
  sourceId: string,
): WatchedPaths | null {
  const scope = findSourceScope(rootQuery, sourceId)
  if (!scope) return null

  const { ownerQuery, sourceRef } = scope
  if (
    ownerQuery.fnSelect ||
    ownerQuery.fnWhere?.length ||
    ownerQuery.fnHaving?.length
  ) {
    return null
  }
  if (
    ownerQuery.from.type === `unionFrom` ||
    ownerQuery.from.type === `unionAll`
  ) {
    return null
  }
  if (
    !ownerQuery.select &&
    !(ownerQuery.groupBy && ownerQuery.groupBy.length > 0)
  ) {
    return null
  }

  const isSingleSource =
    ownerQuery.from === sourceRef &&
    !(ownerQuery.join && ownerQuery.join.length > 0)
  const rawPaths: Array<ReadonlyArray<string>> = []

  const matchesSource = (ref: PropRef): boolean => {
    if (ref.bindingId !== undefined) {
      return ref.bindingId === sourceRef.bindingId
    }
    if (ref.sourceAlias !== undefined) {
      return ref.sourceAlias === sourceRef.alias
    }
    if (ref.path.length > 0 && ref.path[0] === sourceRef.alias) {
      return true
    }
    return isSingleSource
  }

  const propPathForRef = (ref: PropRef): ReadonlyArray<string> => {
    if (ref.sourceAlias !== undefined && ref.path[0] === ref.sourceAlias) {
      return ref.path.slice(1)
    }
    if (ref.path[0] === sourceRef.alias) {
      return ref.path.slice(1)
    }
    return ref.path
  }

  const walkExpr = (expr: unknown, inPresenceCheck: boolean): boolean => {
    if (expr === null || expr === undefined) return true
    if (!isBasicOrAggregateExpression(expr)) return false
    if (expr.type === `val`) return true
    if (expr.type === `ref`) {
      if (!matchesSource(expr)) return true
      const propPath = propPathForRef(expr)
      if (propPath.length === 0) return inPresenceCheck
      rawPaths.push(propPath)
      return true
    }
    if (expr.type === `func`) {
      const isPresenceFunc =
        (expr.name === `isUndefined` || expr.name === `isNull`) &&
        expr.args.length === 1
      for (const arg of expr.args) {
        if (!walkExpr(arg, isPresenceFunc)) return false
      }
      return true
    }
    for (const arg of expr.args) {
      if (!walkExpr(arg, false)) return false
    }
    return true
  }

  const walkSelect = (val: unknown): boolean => {
    if (val === null || val === undefined || typeof val !== `object`) {
      return true
    }
    if (isIncludesSubqueryNode(val)) return false
    if (isConditionalSelectNode(val)) {
      for (const branch of val.branches) {
        if (!walkExpr(branch.condition, false)) return false
        if (!walkSelect(branch.value)) return false
      }
      if (val.defaultValue !== undefined && !walkSelect(val.defaultValue)) {
        return false
      }
      return true
    }
    if (isBasicOrAggregateExpression(val)) return walkExpr(val, false)
    if (isExpressionLike(val)) return false
    if (isRefProxy(val) || Array.isArray(val)) return false
    for (const [key, child] of Object.entries(val)) {
      if (key.startsWith(`__SPREAD_SENTINEL__`)) {
        if (!isBasicOrAggregateExpression(child) || child.type !== `ref`) {
          return false
        }
        if (!walkExpr(child, false)) return false
        continue
      }
      if (!walkSelect(child)) return false
    }
    return true
  }

  if (ownerQuery.where) {
    for (const w of ownerQuery.where) {
      if (!walkExpr(getWhereExpression(w), false)) return null
    }
  }
  if (ownerQuery.join) {
    for (const j of ownerQuery.join) {
      if (!walkExpr(j.on, false)) return null
    }
  }
  if (ownerQuery.groupBy) {
    for (const g of ownerQuery.groupBy) {
      if (!walkExpr(g, false)) return null
    }
  }
  if (ownerQuery.having) {
    for (const h of ownerQuery.having) {
      if (!walkExpr(getHavingExpression(h), false)) return null
    }
  }
  if (ownerQuery.orderBy) {
    for (const o of ownerQuery.orderBy) {
      if (!walkExpr(o.expression, false)) return null
    }
  }
  if (ownerQuery.select && !walkSelect(ownerQuery.select)) {
    return null
  }

  return normalizeWatchedPaths(rawPaths)
}

/**
 * Drops `update` changes whose watched paths match the row already in `sentRows`.
 * Once a key has an earlier non-skipped change in the same batch, subsequent
 * events for that key pass through so intra-batch order is preserved.
 */
export function filterUnchangedUpdates<
  T extends object,
  TKey extends string | number,
>(
  changes: Array<ChangeMessage<T, TKey>>,
  sentRows: ReadonlyMap<TKey, T>,
  watchedPaths?: WatchedPaths | null,
): Array<ChangeMessage<T, TKey>> {
  if (!watchedPaths || changes.length === 0) return changes
  let dirtyKeys: Set<TKey> | undefined
  let filtered: Array<ChangeMessage<T, TKey>> | undefined
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i]!
    if (
      change.type === `update` &&
      (!dirtyKeys || !dirtyKeys.has(change.key))
    ) {
      const previousValue = sentRows.get(change.key)
      if (
        previousValue !== undefined &&
        areWatchedPathsEqual(previousValue, change.value, watchedPaths)
      ) {
        if (!filtered) filtered = changes.slice(0, i)
        continue
      }
    }
    if (changes.length > 1) (dirtyKeys ??= new Set<TKey>()).add(change.key)
    if (filtered) filtered.push(change)
  }
  return filtered ?? changes
}

/** Keep each source key at one exact D2 contribution. */
export function reconcileChangesForD2<
  T extends object,
  TKey extends string | number,
>(
  changes: Array<ChangeMessage<T, TKey>>,
  sentRows: Map<TKey, T>,
  watchedPaths?: WatchedPaths | null,
): Array<ChangeMessage<T, TKey>> {
  const reconciled: Array<ChangeMessage<T, TKey>> = []
  for (const change of changes) {
    const previousValue = sentRows.get(change.key)
    if (change.type === `insert`) {
      if (previousValue !== undefined) continue
      sentRows.set(change.key, change.value)
      reconciled.push(change)
    } else if (change.type === `delete`) {
      if (previousValue === undefined) continue
      sentRows.delete(change.key)
      reconciled.push({ ...change, value: previousValue })
    } else {
      if (
        previousValue !== undefined &&
        watchedPaths &&
        areWatchedPathsEqual(previousValue, change.value, watchedPaths)
      ) {
        continue
      }
      sentRows.set(change.key, change.value)
      reconciled.push(
        previousValue === undefined
          ? { type: `insert`, key: change.key, value: change.value }
          : { ...change, previousValue },
      )
    }
  }
  return reconciled
}

/**
 * Compute orderBy/limit subscription hints for an alias.
 * Returns normalised orderBy and effective limit suitable for passing to
 * `subscribeChanges`, or `undefined` values when the query's orderBy cannot
 * be scoped to the given alias (e.g. cross-collection refs or aggregates), or
 * when its resolved string collation is a local custom comparator.
 */
export function computeSubscriptionOrderByHints(
  query: { orderBy?: OrderBy; limit?: number; offset?: number },
  alias: string,
  queryCompareOptions: StringCollationConfig,
): { orderBy: OrderBy | undefined; limit: number | undefined } {
  const { orderBy, limit, offset } = query
  const effectiveLimit =
    limit !== undefined && offset !== undefined ? limit + offset : limit

  const normalizedOrderBy = orderBy
    ? normalizeOrderByPaths(orderBy, alias)
    : undefined

  const usesCustomLocalOrder =
    normalizedOrderBy?.some(
      (clause) =>
        (clause.compareOptions.stringSort ?? queryCompareOptions.stringSort) ===
        `custom`,
    ) ?? false

  // Only pass orderBy when it is scoped to this alias and uses simple refs,
  // to avoid leaking cross-collection paths into backend-specific compilers.
  const canPassOrderBy =
    !usesCustomLocalOrder &&
    (normalizedOrderBy?.every((clause) => {
      const exp = clause.expression
      if (exp.type !== `ref`) return false
      const path = exp.path
      return Array.isArray(path) && path.length === 1
    }) ??
      false)

  return {
    orderBy: canPassOrderBy ? normalizedOrderBy : undefined,
    limit: canPassOrderBy ? effectiveLimit : undefined,
  }
}
