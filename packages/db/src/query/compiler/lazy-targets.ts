import {
  Func,
  PropRef,
  followRef,
  getFromSources,
  requireCollectionSource,
} from '../ir.js'
import type {
  BasicExpression,
  CollectionSourceRef,
  From,
  QueryIR,
  QueryRef,
} from '../ir.js'
import type { Collection } from '../../collection/index.js'

export type LazyLoadTarget = {
  sourceId: string
  collection: Collection
  path: Array<string>
}

function hasResultWindow(query: QueryIR): boolean {
  return (
    !!query.singleResult ||
    query.limit !== undefined ||
    query.offset !== undefined
  )
}

export function getLazyLoadTargets(
  rawQuery: QueryIR,
  lazyFrom: From,
  lazySourceExpr: BasicExpression,
): Array<LazyLoadTarget> {
  // A join on a bare result union names an input field in this scope.
  // Only a QueryRef exposes the selected output of that union as a source.
  if (lazyFrom.type === `unionAll`) return []

  if (lazyFrom.type === `unionFrom`) {
    return getTargetsFromExpression(rawQuery, lazySourceExpr)
  }

  if (lazyFrom.type === `queryRef` && containsUnionFrom(lazyFrom.query.from)) {
    return getTargetsFromQueryRef(
      lazyFrom.query,
      lazyFrom.alias,
      lazySourceExpr,
    )
  }

  const lazySourceRef = toPropRef(lazySourceExpr)
  if (!lazySourceRef) {
    return []
  }

  // A join or include consumes the result of each source. Its key may
  // constrain that result's stored field only before crossing a source window.
  const canReadQuery = (query: QueryIR) =>
    query === rawQuery || !hasResultWindow(query)
  const targets: Array<LazyLoadTarget> = []
  const addBranches = (branches: Array<QueryIR>, field: PropRef) => {
    for (const branch of branches) addTarget(branch, field)
  }
  function addTarget(query: QueryIR, ref: PropRef) {
    const result = followRef(query, ref, undefined, canReadQuery, addBranches)
    if (result) {
      const { sourceId, collection, path } = result
      targets.push({ sourceId, collection, path })
    }
  }
  addTarget(rawQuery, lazySourceRef)
  return targets
}

function containsUnionFrom(from: From): boolean {
  while (from.type === `queryRef`) {
    from = from.query.from
  }
  return from.type === `unionFrom`
}

function getTargetsFromQueryRef(
  query: QueryIR,
  outerAlias: string,
  expression: BasicExpression,
): Array<LazyLoadTarget> {
  if (hasResultWindow(query)) return []

  const ref = toPropRef(expression)
  return ref?.path[0] === outerAlias
    ? getTargetsFromPropRef(query, new PropRef(ref.path.slice(1)))
    : []
}

function getTargetsFromExpression(
  query: QueryIR,
  expr: unknown,
): Array<LazyLoadTarget> {
  if (expr instanceof PropRef) return getTargetsFromPropRef(query, expr)
  const from = query.from
  if (
    !(expr instanceof Func) ||
    expr.name !== `coalesce` ||
    from.type !== `unionFrom`
  )
    return []

  const { sources } = from
  const targets: Array<LazyLoadTarget> = []
  const derivedBranches = new Set<QueryRef>()
  // A source-union row belongs to one branch. Every key alternative must
  // trace to that branch's stored rows. A joined or opaque fallback can
  // match even when none of the branch's eligible stored fields matches.
  function addTargets(arg: BasicExpression): boolean | undefined {
    if (arg.type === `val`) return arg.value == null
    if (arg.type === `func`)
      return arg.name === `coalesce` && arg.args.every(addTargets)
    const [alias, field] = arg.path
    if (field === undefined) return
    const branch = sources.find(
      (source) =>
        source.alias === alias &&
        (arg.bindingId === undefined || source.bindingId === arg.bindingId),
    )
    if (!branch) return
    if (branch.type === `queryRef`) {
      // Two projected fields of one branch could require distinct joined
      // rows at once. A single projected field owns its whole derivation.
      if (derivedBranches.has(branch)) return
      derivedBranches.add(branch)
    }
    targets.push(...getTargetsFromSource(branch, arg))
    return true
  }
  return expr.args.every(addTargets) ? dedupeLazyLoadTargets(targets) : []
}

function getTargetsFromPropRef(
  query: QueryIR,
  ref: PropRef,
): Array<LazyLoadTarget> {
  const [first, next] = ref.path
  if (first === undefined) return []
  if (next === undefined)
    return getTargetsFromExpression(query, query.select?.[first])

  const source = getSourceFromAlias(query, first, ref.bindingId)
  return source ? getTargetsFromSource(source, ref) : []
}

function getTargetsFromSource(
  source: CollectionSourceRef | QueryRef,
  ref: PropRef,
): Array<LazyLoadTarget> {
  if (source.type === `queryRef`)
    return getTargetsFromQueryRef(source.query, source.alias, ref)

  return [
    {
      sourceId: source.sourceId,
      collection: requireCollectionSource(source),
      path: ref.path.slice(1),
    },
  ]
}

function getSourceFromAlias(
  query: QueryIR,
  alias: string,
  bindingId?: string,
): CollectionSourceRef | QueryRef | undefined {
  if (query.join) {
    for (const join of query.join) {
      if (
        join.from.alias === alias &&
        (bindingId === undefined || join.from.bindingId === bindingId)
      ) {
        return join.from
      }
    }
  }

  return getFromSources(query.from).find(
    (source) =>
      source.alias === alias &&
      (bindingId === undefined || source.bindingId === bindingId),
  )
}

function dedupeLazyLoadTargets(
  targets: Array<LazyLoadTarget>,
): Array<LazyLoadTarget> {
  const seen = new Set<string>()
  const deduped: Array<LazyLoadTarget> = []
  for (const target of targets) {
    const key = `${target.sourceId}:${JSON.stringify(target.path)}`
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(target)
    }
  }
  return deduped
}

function toPropRef(expr: unknown): PropRef | undefined {
  if (expr instanceof PropRef) {
    return expr
  }
  if (
    expr &&
    typeof expr === `object` &&
    `type` in expr &&
    (expr as { type?: string }).type === `ref` &&
    Array.isArray((expr as { path?: unknown }).path)
  ) {
    const ref = expr as unknown as {
      path: Array<string>
      sourceAlias?: string
    }
    return new PropRef(ref.path, ref.sourceAlias)
  }
  return undefined
}
