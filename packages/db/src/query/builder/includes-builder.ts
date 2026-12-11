import { isPlainObject as isRecord } from '../../utils/type-guards.js'
import {
  Aggregate as AggregateExpr,
  ConditionalSelect,
  Func as FuncExpr,
  INCLUDES_SCALAR_FIELD,
  IncludesSubquery,
  PropRef,
  QueryRef,
  collectPropRefs,
  isExpressionLike,
} from '../ir.js'
import { codedMessage, devBuild } from '../../error-message.js'
import { cloneQueryForPlacement } from './clone-query.js'
import { isRefProxy } from './ref-proxy-identity.js'
import type { IncludeWrapperEntry } from './wrapper-identity.js'
import type { IncludesRuntime } from '../live/includes-runtime.js'
import type {
  Aggregate,
  BasicExpression,
  CollectionSourceRef,
  IncludesMaterialization,
  QueryIR,
  Where,
} from '../ir.js'

export type ParentScope = {
  aliases: Array<string>
  bindingIds: ReadonlySet<string>
}

export type QueryBuilderLike = {
  _getQuery: () => QueryIR
}

function isNestedSelectRecord(value: any): value is Record<string, any> {
  return (
    isRecord(value) &&
    !Array.isArray(value) &&
    !isExpressionLike(value) &&
    !isRefProxy(value)
  )
}

function collectRefsFromSelectValue(value: unknown): Array<PropRef> {
  if (
    value instanceof PropRef ||
    value instanceof FuncExpr ||
    value instanceof AggregateExpr
  ) {
    return collectPropRefs(value)
  }
  if (value instanceof ConditionalSelect) {
    return [
      ...value.branches.flatMap((branch) => [
        ...collectPropRefs(branch.condition),
        ...collectRefsFromSelectValue(branch.value),
      ]),
      ...(value.defaultValue === undefined
        ? []
        : collectRefsFromSelectValue(value.defaultValue)),
    ]
  }
  if (value instanceof IncludesSubquery) {
    return [
      value.correlationField,
      ...(value.parentProjection ?? []),
      ...collectExternalRefsFromQuery(value.query),
    ]
  }
  if (!isNestedSelectRecord(value)) return []
  return Object.values(value).flatMap(collectRefsFromSelectValue)
}

export function collectExternalRefsFromQuery(query: QueryIR): Array<PropRef> {
  const localAliases = new Set(collectQueryAliases(query))
  const localBindings = collectDeclaredBindings(query)
  const refs: Array<PropRef> = []
  const addExpression = (expression: BasicExpression | Aggregate) => {
    refs.push(...collectPropRefs(expression))
  }
  const addWhere = (where: Where) => {
    addExpression(
      typeof where === `object` && `expression` in where
        ? where.expression
        : where,
    )
  }

  for (const where of query.where ?? []) addWhere(where)
  for (const join of query.join ?? []) {
    addExpression(join.on)
    if (join.from.type === `queryRef`) {
      refs.push(...collectExternalRefsFromQuery(join.from.query))
    }
  }
  for (const expression of query.groupBy ?? []) addExpression(expression)
  for (const having of query.having ?? []) addWhere(having)
  for (const { expression } of query.orderBy ?? []) addExpression(expression)
  refs.push(...collectRefsFromSelectValue(query.select))

  if (query.from.type === `queryRef`) {
    refs.push(...collectExternalRefsFromQuery(query.from.query))
  } else if (query.from.type === `unionFrom`) {
    for (const source of query.from.sources) {
      if (source.type === `queryRef`) {
        refs.push(...collectExternalRefsFromQuery(source.query))
      }
    }
  } else if (query.from.type === `unionAll`) {
    for (const branch of query.from.queries) {
      refs.push(...collectExternalRefsFromQuery(branch))
    }
  }

  const seen = new Set<string>()
  const external: Array<PropRef> = []
  for (const ref of refs) {
    // A single-segment ref with a binding ID is a whole source, including a
    // captured ancestor spread. An unbound single segment is ambiguous here.
    const alias =
      ref.path.length > 1 || ref.bindingId !== undefined
        ? ref.path[0]
        : undefined
    const path = JSON.stringify([ref.bindingId, ref.path])
    if (
      alias == null ||
      (alias === `$selected` && ref.bindingId === undefined) ||
      (ref.bindingId !== undefined
        ? localBindings.has(ref.bindingId)
        : localAliases.has(alias)) ||
      seen.has(path)
    ) {
      continue
    }
    seen.add(path)
    external.push(ref)
  }
  return external
}

function collectParentRefsFromQuery(
  query: QueryIR,
  parentAliases: Array<string>,
): Array<PropRef> {
  const localBindings = collectDeclaredBindings(query)
  const refs: Array<PropRef> = []
  const addExpression = (expression: BasicExpression | Aggregate) => {
    refs.push(...collectPropRefs(expression))
  }
  const addWhere = (where: Where) => {
    addExpression(
      typeof where === `object` && `expression` in where
        ? where.expression
        : where,
    )
  }

  for (const where of query.where ?? []) addWhere(where)
  for (const join of query.join ?? []) {
    addExpression(join.on)
    if (join.from.type === `queryRef`) {
      refs.push(...collectParentRefsFromQuery(join.from.query, parentAliases))
    }
  }
  for (const expression of query.groupBy ?? []) addExpression(expression)
  for (const having of query.having ?? []) addWhere(having)
  for (const { expression } of query.orderBy ?? []) addExpression(expression)
  if (query.select) {
    refs.push(...collectRefsFromSelectValue(query.select))
  }

  if (query.from.type === `queryRef`) {
    refs.push(...collectParentRefsFromQuery(query.from.query, parentAliases))
  } else if (query.from.type === `unionFrom`) {
    for (const source of query.from.sources) {
      if (source.type === `queryRef`) {
        refs.push(...collectParentRefsFromQuery(source.query, parentAliases))
      }
    }
  } else if (query.from.type === `unionAll`) {
    for (const branch of query.from.queries) {
      refs.push(...collectParentRefsFromQuery(branch, parentAliases))
    }
  }

  const seen = new Set<string>()
  return refs.filter((ref) => {
    const path = JSON.stringify([ref.bindingId, ref.path])
    if (
      ref.path[0] == null ||
      !parentAliases.includes(ref.path[0]) ||
      (ref.bindingId !== undefined && localBindings.has(ref.bindingId)) ||
      seen.has(path)
    ) {
      return false
    }
    seen.add(path)
    return true
  })
}

function collectExternalParentAliases(query: QueryIR): Array<string> {
  return [
    ...new Set(
      collectExternalRefsFromQuery(query)
        .map((ref) => ref.path[0])
        .filter((alias): alias is string => alias !== undefined),
    ),
  ]
}

/**
 * Checks whether a WHERE clause references any parent alias.
 */
function referencesParent(
  where: Where,
  parentAliases: Array<string>,
  localBindings: ReadonlySet<string>,
): boolean {
  const expr =
    typeof where === `object` && `expression` in where
      ? where.expression
      : where
  return collectPropRefs(expr).some(
    (ref) =>
      ref.path[0] != null &&
      parentAliases.includes(ref.path[0]) &&
      (ref.bindingId === undefined || !localBindings.has(ref.bindingId)),
  )
}

/** Reject one source declaration playing both ancestor and child roles. */
function reusesAncestorBinding(
  query: QueryIR,
  ancestorBindings: ReadonlySet<string>,
  seen = new Set<QueryIR>(),
): boolean {
  if (seen.has(query)) return false
  seen.add(query)

  const sourceReuses = (source: CollectionSourceRef | QueryRef): boolean =>
    ancestorBindings.has(source.bindingId) ||
    (source instanceof QueryRef &&
      reusesAncestorBinding(source.query, ancestorBindings, seen))
  const selectReuses = (value: unknown): boolean => {
    if (value instanceof IncludesSubquery)
      return reusesAncestorBinding(value.query, ancestorBindings, seen)
    if (value instanceof ConditionalSelect)
      return (
        value.branches.some((branch) => selectReuses(branch.value)) ||
        (value.defaultValue !== undefined && selectReuses(value.defaultValue))
      )
    return (
      isNestedSelectRecord(value) && Object.values(value).some(selectReuses)
    )
  }

  const from = query.from
  const fromReuses =
    from.type === `unionFrom`
      ? from.sources.some(sourceReuses)
      : from.type === `unionAll`
        ? from.queries.some((branch) =>
            reusesAncestorBinding(branch, ancestorBindings, seen),
          )
        : sourceReuses(from)
  return (
    fromReuses ||
    (query.join?.some((join) => sourceReuses(join.from)) ?? false) ||
    (query.select !== undefined && selectReuses(query.select))
  )
}

function collectQueryAliases(query: QueryIR): Array<string> {
  const aliases = new Set<string>(collectFromAliases(query.from))
  if (query.join) {
    for (const join of query.join) {
      aliases.add(join.from.alias)
    }
  }
  return [...aliases]
}

/** Source declarations visible in this query's lexical scope. */
function collectDeclaredBindings(query: QueryIR): Set<string> {
  const bindings = new Set<string>()
  const from = query.from
  if (from.type === `unionFrom`) {
    for (const source of from.sources) bindings.add(source.bindingId)
  } else if (from.type !== `unionAll`) {
    bindings.add(from.bindingId)
  }
  for (const join of query.join ?? []) bindings.add(join.from.bindingId)
  return bindings
}

function collectFromAliases(from: QueryIR[`from`]): Array<string> {
  if (from.type === `unionFrom`) {
    return from.sources.map((source) => source.alias)
  }

  if (from.type === `unionAll`) {
    return from.queries.flatMap((branch) => collectQueryAliases(branch))
  }

  return [from.alias]
}

/**
 * Checks if two eq() arguments form a parent-child correlation.
 * Returns the parent and child PropRefs if found, undefined otherwise.
 */
function extractCorrelation(
  argA: BasicExpression,
  argB: BasicExpression,
  parentAliases: Array<string>,
  childAliases: Array<string>,
  childBindings: ReadonlySet<string>,
): { parentRef: PropRef; childRef: PropRef } | undefined {
  if (argA.type === `ref` && argB.type === `ref`) {
    if (argA.bindingId !== undefined && argB.bindingId !== undefined) {
      const aIsChild = childBindings.has(argA.bindingId)
      const bIsChild = childBindings.has(argB.bindingId)
      if (aIsChild === bIsChild) return undefined
      return aIsChild
        ? { parentRef: argB, childRef: argA }
        : { parentRef: argA, childRef: argB }
    }
    const aAlias = argA.path[0]
    const bAlias = argB.path[0]

    if (
      aAlias &&
      bAlias &&
      parentAliases.includes(aAlias) &&
      childAliases.includes(bAlias)
    ) {
      return { parentRef: argA, childRef: argB }
    }

    if (
      aAlias &&
      bAlias &&
      parentAliases.includes(bAlias) &&
      childAliases.includes(aAlias)
    ) {
      return { parentRef: argB, childRef: argA }
    }
  }

  return undefined
}

/**
 * Builds an IncludesSubquery IR node from a child query builder.
 * Extracts the correlation condition from the child's WHERE clauses by finding
 * an eq() predicate that references both a parent alias and a child alias.
 */
function buildIncludesSubquery(
  childBuilder: QueryBuilderLike,
  fieldName: string,
  parentScope: ParentScope,
  materialization: IncludesMaterialization,
  runtime: IncludesRuntime,
): IncludesSubquery {
  const sourceQuery = childBuilder._getQuery()
  if (reusesAncestorBinding(sourceQuery, parentScope.bindingIds)) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Includes subquery for "${fieldName}" reuses an ancestor's source declaration. Use new Query().from({ alias: collection }) in the child instead of passing the ancestor builder to from().`
        : codedMessage(236, { fieldName }),
    )
  }
  const childQuery = cloneQueryForPlacement(sourceQuery)

  // Collect child's own aliases
  const childAliases = collectQueryAliases(childQuery)
  const childBindings = collectDeclaredBindings(childQuery)
  const visibleParentAliases = [
    ...new Set([
      ...parentScope.aliases,
      ...collectExternalParentAliases(childQuery),
    ]),
  ]

  // Walk child's WHERE clauses to find the correlation condition.
  // The correlation eq() may be a standalone WHERE or nested inside a top-level and().
  let parentRef: PropRef | undefined
  let childRef: PropRef | undefined
  let correlationWhereIndex = -1
  let correlationAndArgIndex = -1 // >= 0 when found inside an and()

  if (childQuery.where) {
    for (let i = 0; i < childQuery.where.length; i++) {
      const where = childQuery.where[i]!
      const expr =
        typeof where === `object` && `expression` in where
          ? where.expression
          : where

      // Try standalone eq()
      if (
        expr.type === `func` &&
        expr.name === `eq` &&
        expr.args.length === 2
      ) {
        const result = extractCorrelation(
          expr.args[0]!,
          expr.args[1]!,
          visibleParentAliases,
          childAliases,
          childBindings,
        )
        if (result) {
          parentRef = result.parentRef
          childRef = result.childRef
          correlationWhereIndex = i
          break
        }
      }

      // Try inside top-level and()
      if (
        expr.type === `func` &&
        expr.name === `and` &&
        expr.args.length >= 2
      ) {
        for (let j = 0; j < expr.args.length; j++) {
          const arg = expr.args[j]!
          if (
            arg.type === `func` &&
            arg.name === `eq` &&
            arg.args.length === 2
          ) {
            const result = extractCorrelation(
              arg.args[0]!,
              arg.args[1]!,
              visibleParentAliases,
              childAliases,
              childBindings,
            )
            if (result) {
              parentRef = result.parentRef
              childRef = result.childRef
              correlationWhereIndex = i
              correlationAndArgIndex = j
              break
            }
          }
        }
        if (parentRef) break
      }
    }
  }

  if (!parentRef || !childRef || correlationWhereIndex === -1) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Includes subquery for "${fieldName}" must have a WHERE clause with an eq() condition ` +
            `that correlates a parent field with a child field. ` +
            `Example: .where(({child}) => eq(child.parentId, parent.id))`
        : codedMessage(123, { fieldName }),
    )
  }

  // Remove the correlation eq() from the child query's WHERE clauses.
  // If it was inside an and(), remove just that arg (collapsing the and() if needed).
  const modifiedWhere = [...childQuery.where!]
  if (correlationAndArgIndex >= 0) {
    const where = modifiedWhere[correlationWhereIndex]!
    const expr =
      typeof where === `object` && `expression` in where
        ? where.expression
        : where
    const remainingArgs = (expr as any).args.filter(
      (_: any, idx: number) => idx !== correlationAndArgIndex,
    )
    if (remainingArgs.length === 1) {
      // Collapse and() with single remaining arg to just that expression
      const isResidual =
        typeof where === `object` && `expression` in where && where.residual
      modifiedWhere[correlationWhereIndex] = isResidual
        ? { expression: remainingArgs[0], residual: true }
        : remainingArgs[0]
    } else {
      // Rebuild and() without the extracted arg
      const newAnd = new FuncExpr(`and`, remainingArgs)
      const isResidual =
        typeof where === `object` && `expression` in where && where.residual
      modifiedWhere[correlationWhereIndex] = isResidual
        ? { expression: newAnd, residual: true }
        : newAnd
    }
  } else {
    modifiedWhere.splice(correlationWhereIndex, 1)
  }

  // Separate remaining WHEREs into pure-child vs parent-referencing
  const pureChildWhere: Array<Where> = []
  const parentFilters: Array<Where> = []
  for (const w of modifiedWhere) {
    if (referencesParent(w, visibleParentAliases, childBindings)) {
      parentFilters.push(w)
    } else {
      pureChildWhere.push(w)
    }
  }

  // Every parent input that can affect the child plan belongs to the route
  // identity, not only the main equality key or residual filters.
  const projectedParentRefs = collectParentRefsFromQuery(
    { ...childQuery, where: modifiedWhere },
    visibleParentAliases,
  )
  const parentProjection =
    projectedParentRefs.length > 0 ? projectedParentRefs : undefined

  const modifiedQuery: QueryIR = {
    ...childQuery,
    where: pureChildWhere.length > 0 ? pureChildWhere : undefined,
  }

  const rawChildSelect = modifiedQuery.select as any
  const hasObjectSelect =
    rawChildSelect === undefined || isNestedSelectRecord(rawChildSelect)
  let includesQuery = modifiedQuery
  let scalarField: string | undefined

  if (materialization === `concat`) {
    if (rawChildSelect === undefined || hasObjectSelect) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `concat(toArray(...)) for "${fieldName}" requires the subquery to select a scalar value`
          : codedMessage(124, { fieldName }),
      )
    }
  }

  if (!hasObjectSelect) {
    if (materialization === `collection`) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Includes subquery for "${fieldName}" must select an object when materializing as a Collection`
          : codedMessage(125, { fieldName }),
      )
    }

    scalarField = INCLUDES_SCALAR_FIELD
    includesQuery = {
      ...modifiedQuery,
      select: {
        [scalarField]: rawChildSelect,
      },
    }
  }

  return new IncludesSubquery(
    includesQuery,
    parentRef,
    childRef,
    fieldName,
    runtime,
    parentFilters.length > 0 ? parentFilters : undefined,
    parentProjection,
    materialization,
    scalarField,
  )
}

function buildIncludeWrapper(
  entry: IncludeWrapperEntry,
  parentScope: ParentScope,
  fieldName: string | undefined,
  inConditionalBranch: boolean,
  isQueryBuilder: (value: unknown) => boolean,
): IncludesSubquery {
  const { kind, query } = entry
  const runtime = entry.runtime as IncludesRuntime
  const isBuilder = (value: unknown): value is QueryBuilderLike =>
    isQueryBuilder(value)
  if (inConditionalBranch) {
    if (kind === `include`) {
      if (!isBuilder(query)) {
        throw new Error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `include() must wrap a subquery builder`
            : codedMessage(249),
        )
      }
      return buildIncludesSubquery(
        query,
        fieldName!,
        parentScope,
        `collection`,
        runtime,
      )
    }
    if (kind === `toArray`) {
      if (!isBuilder(query)) {
        throw new Error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `toArray() must wrap a subquery builder`
            : codedMessage(115),
        )
      }
      if (!fieldName) {
        throw new Error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `Conditional toArray() branch is missing a field name`
            : codedMessage(116),
        )
      }
      return buildIncludesSubquery(
        query,
        fieldName,
        parentScope,
        `array`,
        runtime,
      )
    }
    if (!isBuilder(query)) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `concat(toArray(...)) must wrap a subquery builder`
          : codedMessage(117),
      )
    }
    if (!fieldName) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Conditional concat(toArray(...)) branch is missing a field name`
          : codedMessage(118),
      )
    }
    return buildIncludesSubquery(
      query,
      fieldName,
      parentScope,
      `concat`,
      runtime,
    )
  }

  if (kind === `include`) {
    if (!isBuilder(query)) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `include() must wrap a subquery builder`
          : codedMessage(250),
      )
    }
    return buildIncludesSubquery(
      query,
      fieldName!,
      parentScope,
      `collection`,
      runtime,
    )
  }
  if (kind === `toArray`) {
    if (!isBuilder(query)) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `toArray() must wrap a subquery builder`
          : codedMessage(119),
      )
    }
    return buildIncludesSubquery(
      query,
      fieldName!,
      parentScope,
      `array`,
      runtime,
    )
  }
  if (kind === `concatToArray`) {
    if (!isBuilder(query)) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `concat(toArray(...)) must wrap a subquery builder`
          : codedMessage(120),
      )
    }
    return buildIncludesSubquery(
      query,
      fieldName!,
      parentScope,
      `concat`,
      runtime,
    )
  }
  if (!isBuilder(query)) {
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `materialize() must wrap a subquery builder`
        : codedMessage(121),
    )
  }
  const childQuery = query._getQuery()
  const materialization: IncludesMaterialization = childQuery.singleResult
    ? `singleton`
    : `array`
  return buildIncludesSubquery(
    query,
    fieldName!,
    parentScope,
    materialization,
    runtime,
  )
}

export interface IncludesBuilder {
  buildIncludeWrapper: typeof buildIncludeWrapper
  collectExternalRefsFromQuery: typeof collectExternalRefsFromQuery
}

export const includesBuilder: IncludesBuilder = {
  buildIncludeWrapper,
  collectExternalRefsFromQuery,
}
