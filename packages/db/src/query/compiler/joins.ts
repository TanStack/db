import {
  join as joinOperator,
  map,
  serializeValue,
  tap,
} from '@tanstack/db-ivm'
import {
  CollectionInputNotFoundError,
  InvalidJoinCondition,
  InvalidJoinConditionRightSourceError,
  InvalidJoinConditionSameSourceError,
  InvalidJoinConditionSourceMismatchError,
  JoinCollectionNotFoundError,
  UnsupportedFromTypeError,
  UnsupportedJoinSourceTypeError,
  UnsupportedJoinTypeError,
} from '../../errors.js'
import { getParentContextIdentity } from '../equality-value-identity.js'
import { ensureIndexForField } from '../../indexes/auto-index.js'
import { validateJoinConditions } from '../join-conditions.js'
import {
  collectPropRefs,
  getFromSources,
  getPropRefSourceAlias,
  requireCollectionSource,
} from '../ir.js'
import { compileExpression } from './evaluators.js'
import { getLazyLoadTargets } from './lazy-targets.js'
import {
  crossJoinParentRoutes,
  opaqueParentRouteInput,
  readParentRouteInput,
} from './parent-routes.js'
import { queriesMatchForCaching } from './query-equivalence.js'
import {
  INCLUDES_PUBLIC_KEY,
  INCLUDES_ROUTING,
  attachRouteMetadata,
  attachRouteMetadataToResult,
  getNamespacedRouteMetadata,
  mergeSourceContext,
  wrapInputRow,
} from './route-metadata.js'
import {
  compilerIdentity,
  compilerPublicValue,
  deriveCompilerValue,
  opaqueCompilerValue,
  readCompilerValue,
} from './compiler-provenance.js'
import type { RowMetadata } from './route-metadata.js'
import type { ValueIdentity } from '../equality-value-identity.js'
import type {
  CompilationResult,
  IncludesCompilationResult,
  SourceInclude,
} from './index.js'
import type {
  BasicExpression,
  CollectionSourceRef,
  From,
  JoinClause,
  PropRef,
  QueryIR,
  QueryRef,
} from '../ir.js'
import type { IStreamBuilder, JoinType } from '@tanstack/db-ivm'
import type { Collection } from '../../collection/index.js'
import type {
  InputRow,
  KeyedStream,
  NamespacedAndKeyedStream,
  NamespacedRow,
} from '../../types.js'
import type { QueryMapping } from './types.js'
import type { OpaqueCompilerValue } from './compiler-provenance.js'

type CompileSubquery = (
  query: QueryIR,
  parentKeyStream?: KeyedStream,
) => CompilationResult

export type LazyDemandPlan = {
  id: string
  path: Array<string>
  collectionId: string
  initialKeys: Set<unknown>
  /** Include placement relative to the movable window. Joins use their own load rules. */
  followsWindow?: boolean
}

/** Callbacks for managing lazy-loaded collections in optimized joins */
export type LazyCollectionCallbacks = {
  plans?: Array<LazyDemandPlan>
  setDemand?: (plan: LazyDemandPlan, keys: Set<unknown>) => void
}

type JoinInputValue = [
  originalKey: unknown,
  value: OpaqueCompilerValue<{ row: NamespacedRow; joinValue: unknown }>,
]

let nextLazyDemandPlanId = 0

function parameterizeJoinInputByParentRoutes(
  input: KeyedStream,
  parentKeyStream: KeyedStream,
  valueIdentity: ValueIdentity,
): KeyedStream {
  return crossJoinParentRoutes(
    opaqueParentRouteInput(input, valueIdentity),
    opaqueParentRouteInput(parentKeyStream, valueIdentity, true),
    (_rowKey, rowValue, _correlationKey, parentValue) => {
      const [rowKey, row, metadata] = readParentRouteInput(rowValue)
      const [correlationKey, parentContext] = readParentRouteInput(parentValue)
      return [
        serializeValue([
          valueIdentity.equality(rowKey),
          valueIdentity.equality(correlationKey),
          getParentContextIdentity(parentContext),
        ]),
        deriveCompilerValue(attachRouteMetadata(
          { ...(row as Record<string, unknown>) }, correlationKey, parentContext,
        ), [compilerIdentity(row, valueIdentity), valueIdentity.exact(correlationKey), getParentContextIdentity(parentContext)], valueIdentity, row),
        metadata,
      ] as unknown as [unknown, unknown]
    },
  )
}

function getRouteJoinKey(
  row: NamespacedRow,
  source: string,
  equalityKey: unknown,
  valueIdentity: ValueIdentity,
): string {
  const route = getNamespacedRouteMetadata(row, source)
  return serializeValue([
    valueIdentity.equality(route?.correlationKey),
    getParentContextIdentity(route?.parentContext ?? null),
    equalityKey,
  ])
}

function keyJoinInput(
  originalKey: unknown,
  row: NamespacedRow,
  source: string,
  side: `main` | `joined`,
  expressions: Array<(row: NamespacedRow) => unknown>,
  routeJoinedSource: boolean,
  valueIdentity: ValueIdentity,
): [string, JoinInputValue] {
  const value = expressions[0]!(row)
  const payload = { row, joinValue: undefined as unknown }
  const input: JoinInputValue = [originalKey, opaqueCompilerValue(payload, valueIdentity,
    [valueIdentity.exact(originalKey), compilerIdentity(row, valueIdentity)])]
  // NUL-prefixed side-local keys cannot collide with serializeValue output.
  // Unsatisfiable tuples retain their row but contribute no lazy demand.
  const unmatchedKey = side === `main` ? `\0m` : `\0j`
  if (value == null) return [unmatchedKey, input]
  let key = valueIdentity.equality(value)
  // Keep the single-equality path free of temporary operand arrays.
  if (expressions.length > 1) {
    const values = [key]
    for (let index = 1; index < expressions.length; index++) {
      const component = expressions[index]!(row)
      if (component == null) return [unmatchedKey, input]
      values.push(valueIdentity.equality(component))
    }
    key = values
  }
  // Demand uses the raw value, while matching uses graph-local equality.
  payload.joinValue = value
  return [
    routeJoinedSource
      ? getRouteJoinKey(row, source, key, valueIdentity)
      : serializeValue(key),
    input,
  ]
}

export function registerLazyDemandPlan(
  callbacks: Record<string, LazyCollectionCallbacks>,
  target: { sourceId: string; path: Array<string>; collection: Collection },
  initialKeys?: Set<unknown>,
  followsWindow?: boolean,
): LazyDemandPlan {
  const plan: LazyDemandPlan = {
    id: `lazy-demand-${++nextLazyDemandPlanId}`,
    path: target.path,
    collectionId: target.collection.id,
    initialKeys: new Set(initialKeys),
    followsWindow,
  }
  const state = (callbacks[target.sourceId] ??= {})
  ;(state.plans ??= []).push(plan)
  return plan
}

/**
 * Processes all join clauses, applying lazy loading optimizations and maintaining
 * alias tracking for per-alias subscriptions (enables self-joins).
 */
export function processJoins(
  pipeline: NamespacedAndKeyedStream,
  joinClauses: Array<JoinClause>,
  mainCollectionId: string,
  mainSource: string,
  allInputs: Record<string, KeyedStream>,
  queryMapping: QueryMapping,
  collections: Record<string, Collection>,
  callbacks: Record<string, LazyCollectionCallbacks>,
  lazySources: Set<string>,
  rawQuery: QueryIR,
  localFrom: From,
  onCompileSubquery: CompileSubquery,
  aliasToCollectionId: Record<string, string>,
  aliasRemapping: Record<string, string>,
  sourceWhereClauses: Map<string, BasicExpression<boolean>>,
  mainSourceIsParentFiltered: boolean,
  valueIdentity: ValueIdentity,
  sourceIncludes: Array<SourceInclude>,
  parentKeyStream?: KeyedStream,
): NamespacedAndKeyedStream {
  const localSources = new Map(
    getFromSources(localFrom).map(({ bindingId, alias }) => [bindingId, alias]),
  )

  // The loop owns the source bindings and compiler context for each join.
  function processJoin(
    inputPipeline: NamespacedAndKeyedStream,
    joinClause: JoinClause,
  ): NamespacedAndKeyedStream {
    const joinedSource = joinClause.from.alias
    const mainAliases = [...localSources.values()]
    const role = (ref: PropRef): JoinRefRole => {
      const alias = getJoinRefAlias(ref)
      if (ref.bindingId !== undefined) {
        if (ref.bindingId === joinClause.from.bindingId) return `joined`
        return localSources.has(ref.bindingId) ? `main` : `ancestor`
      }
      if (alias === joinedSource) return `joined`
      if (
        alias !== undefined &&
        (mainAliases.includes(alias) || rawQuery.from.type === `unionAll`)
      )
        return `main`
      return `unknown`
    }
    const conditions = validateJoinConditions(joinClause.on).map(
      ([left, right]) =>
        analyzeJoinExpressions(left, right, joinedSource, role),
    )
    // The first equality supplies candidate demand; the full tuple decides matches.
    const { mainExpr, joinedExpr } = conditions[0]!
    const joinedExpressionUsesParent = conditions.some(
      ({ joinedExpr: expression }) =>
        collectPropRefs(expression).some((ref) => {
          const sourceRole = role(ref)
          return sourceRole === `ancestor`
        }),
    )
    const routeJoinedSource =
      parentKeyStream !== undefined &&
      (joinClause.from.type === `queryRef` ||
        ((joinClause.type === `right` || joinClause.type === `full`) &&
          !mainSourceIsParentFiltered) ||
        joinedExpressionUsesParent)

    // Get the joined source alias and input stream
    const {
      input: joinedInput,
      collectionId: joinedCollectionId,
      includes,
    } = processSource(
      joinClause.from,
      allInputs,
      queryMapping,
      onCompileSubquery,
      aliasToCollectionId,
      aliasRemapping,
      sourceWhereClauses,
      valueIdentity,
      `join`,
      routeJoinedSource ? parentKeyStream : undefined,
    )

    if (includes)
      sourceIncludes.push(
        ...includes.map((include) => ({ sourceAlias: joinedSource, include })),
      )

    const mainCollection = collections[mainCollectionId]
    const joinedCollection = collections[joinedCollectionId]

    if (!mainCollection) {
      throw new JoinCollectionNotFoundError(mainCollectionId)
    }

    if (!joinedCollection) {
      throw new JoinCollectionNotFoundError(joinedCollectionId)
    }

    const activeSource = routeJoinedSource
      ? undefined
      : getActiveSource(
          joinClause.type,
          mainCollection,
          joinedCollection,
          mainSourceIsParentFiltered,
        )

    // Pre-compile the join expressions
    const compiledMainExpressions = conditions.map((condition) =>
      compileExpression(condition.mainExpr),
    )
    const compiledJoinedExpressions = conditions.map((condition) =>
      compileExpression(condition.joinedExpr),
    )

    // Prepare both sides with the same key and raw-demand rules.
    let mainPipeline = inputPipeline.pipe(
      map(([currentKey, namespacedRow]) =>
        keyJoinInput(
          currentKey,
          namespacedRow,
          mainSource,
          `main`,
          compiledMainExpressions,
          routeJoinedSource,
          valueIdentity,
        ),
      ),
    )

    let joinedPipeline = joinedInput.pipe(
      map(([currentKey, row, metadata]: [...InputRow, unknown?]) =>
        keyJoinInput(
          currentKey,
          wrapInputRow(
            joinedSource,
            row,
            metadata as RowMetadata | null | undefined,
            routeJoinedSource || joinClause.from.type === `queryRef`,
            valueIdentity,
          ),
          joinedSource,
          `joined`,
          compiledJoinedExpressions,
          routeJoinedSource,
          valueIdentity,
        ),
      ),
    )

    // Apply the join operation
    if (![`inner`, `left`, `right`, `full`].includes(joinClause.type)) {
      throw new UnsupportedJoinTypeError(joinClause.type)
    }

    if (activeSource) {
      const lazyFrom = activeSource === `main` ? joinClause.from : rawQuery.from
      const lazySourceJoinExpr = activeSource === `main` ? joinedExpr : mainExpr
      const lazyTargets = getLazyLoadTargets(
        rawQuery,
        lazyFrom,
        lazySourceJoinExpr,
      )

      if (lazyTargets.length) {
        // This join can be optimized by having the active collection
        // dynamically load keys into the lazy collection
        // based on the value of the joinKey and by looking up
        // matching rows in the index of the lazy collection

        // Mark the lazy source aliases as lazy
        // this Set is passed by the liveQueryCollection to the compiler
        // such that the liveQueryCollection can check it after compilation
        // to know which source aliases should load data lazily (not initially)
        for (const target of lazyTargets) {
          lazySources.add(target.sourceId)
          ensureIndexForField(target.path, target.collection)
        }

        const demandPlans = lazyTargets.map((target) =>
          registerLazyDemandPlan(callbacks, target),
        )
        const demandWeights = new Map<
          string,
          { key: unknown; weight: number }
        >()

        const activePipeline =
          activeSource === `main` ? mainPipeline : joinedPipeline

        // Set up lazy loading: intercept active side's stream and dynamically load
        // matching rows from lazy side based on join keys.
        const activePipelineWithLoading: IStreamBuilder<
          [key: string, value: JoinInputValue]
        > = activePipeline.pipe(
          tap((data) => {
            for (const [[joinKey, [, packet]], weight] of data.getInner()) {
              const { joinValue } = readCompilerValue(packet)
              if (joinValue == null) continue
              const previous = demandWeights.get(joinKey)
              const nextWeight = (previous?.weight ?? 0) + weight
              if (nextWeight === 0) {
                demandWeights.delete(joinKey)
              } else {
                demandWeights.set(joinKey, {
                  key: previous?.key ?? joinValue,
                  weight: nextWeight,
                })
              }
            }

            const keys = new Set<unknown>()
            // Legal relation support is nonnegative; zero entries were removed.
            for (const { key } of demandWeights.values()) keys.add(key)
            for (let index = 0; index < lazyTargets.length; index++) {
              const target = lazyTargets[index]!
              callbacks[target.sourceId]?.setDemand?.(demandPlans[index]!, keys)
            }
          }),
        )

        if (activeSource === `main`) {
          mainPipeline = activePipelineWithLoading
        } else {
          joinedPipeline = activePipelineWithLoading
        }
      }
    }

    return mainPipeline.pipe(
      joinOperator(joinedPipeline, joinClause.type as JoinType),
      processJoinResults(
        joinedSource,
        mainAliases,
        parentKeyStream !== undefined,
        valueIdentity,
      ),
    )
  }

  for (const joinClause of joinClauses) {
    pipeline = processJoin(pipeline, joinClause)
    localSources.set(joinClause.from.bindingId, joinClause.from.alias)
  }

  return pipeline
}

type JoinRefRole = `joined` | `main` | `ancestor` | `unknown`

function getJoinRefAlias(ref: PropRef): string | undefined {
  return getPropRefSourceAlias(ref) ?? ref.path[0]
}

/**
 * Analyzes join expressions to determine which refers to which source
 * and returns them in the correct order (available source expression first, joined source expression second)
 */
function analyzeJoinExpressions(
  left: BasicExpression,
  right: BasicExpression,
  joinedSource: string,
  role: (ref: PropRef) => JoinRefRole,
): { mainExpr: BasicExpression; joinedExpr: BasicExpression } {
  const leftRefs = collectPropRefs(left)
  const rightRefs = collectPropRefs(right)
  const leftRoles = new Set(leftRefs.map(role))
  const rightRoles = new Set(rightRefs.map(role))
  // Every operand must name a source, and every named source must be in scope.
  // A declared ref beside an undeclared ref cannot admit the whole expression.
  if (
    leftRefs.length === 0 ||
    rightRefs.length === 0 ||
    leftRoles.has(`unknown`) ||
    rightRoles.has(`unknown`)
  ) {
    throw new InvalidJoinConditionSourceMismatchError()
  }
  const leftMain = leftRoles.has(`main`) || leftRoles.has(`ancestor`)
  const rightMain = rightRoles.has(`main`) || rightRoles.has(`ancestor`)
  const leftJoined = leftRoles.has(`joined`)
  const rightJoined = rightRoles.has(`joined`)

  // If left expression refers to an available source and right refers to joined source, keep as is
  if (leftMain && !leftJoined && rightJoined && !rightRoles.has(`main`)) {
    return { mainExpr: left, joinedExpr: right }
  }

  // If left expression refers to joined source and right refers to an available source, swap them
  if (leftJoined && !leftRoles.has(`main`) && rightMain && !rightJoined) {
    return { mainExpr: right, joinedExpr: left }
  }

  // If both expressions refer to the same alias, this is an invalid join
  if (
    leftRefs.length === 1 &&
    rightRefs.length === 1 &&
    (leftRefs[0]!.bindingId !== undefined &&
    rightRefs[0]!.bindingId !== undefined
      ? leftRefs[0]!.bindingId === rightRefs[0]!.bindingId
      : getJoinRefAlias(leftRefs[0]!) === getJoinRefAlias(rightRefs[0]!))
  ) {
    throw new InvalidJoinConditionSameSourceError(
      getJoinRefAlias(leftRefs[0]!)!,
    )
  }

  // Right side must refer to the joined source
  if (!rightJoined) {
    throw new InvalidJoinConditionRightSourceError(joinedSource)
  }

  // A computed operand can mix both local sides or omit the available side.
  // These malformed pairs have no valid orientation.
  throw new InvalidJoinCondition()
}

/**
 * Compiles a FROM or JOIN source and propagates its source metadata.
 */
export function processSource(
  from: CollectionSourceRef | QueryRef,
  allInputs: Record<string, KeyedStream>,
  queryMapping: QueryMapping,
  onCompileSubquery: CompileSubquery,
  aliasToCollectionId: Record<string, string>,
  aliasRemapping: Record<string, string>,
  sourceWhereClauses: Map<string, BasicExpression<boolean>>,
  valueIdentity: ValueIdentity,
  sourceKind: `from` | `join`,
  parentKeyStream?: KeyedStream,
): {
  alias: string
  input: KeyedStream
  collectionId: string
  includes?: Array<IncludesCompilationResult>
} {
  switch (from.type) {
    case `descriptorRef`:
    case `collectionRef`: {
      const collection = requireCollectionSource(from)
      const input = allInputs[from.sourceId]
      if (!input) {
        throw new CollectionInputNotFoundError(
          from.alias,
          collection.id,
          Object.keys(allInputs),
        )
      }
      aliasToCollectionId[from.alias] = collection.id
      return {
        alias: from.alias,
        input:
          sourceKind === `join` && parentKeyStream
            ? parameterizeJoinInputByParentRoutes(
                input,
                parentKeyStream,
                valueIdentity,
              )
            : input,
        collectionId: collection.id,
      }
    }
    case `queryRef`: {
      // Preserve the user-defined query as the cache key when optimization
      // only copied it. If the optimizer changed the query, compile that IR;
      // substituting its origin would discard pushed predicates.
      const originalQuery = queryMapping.get(from.query)
      const queryToCompile =
        originalQuery && queriesMatchForCaching(from.query, originalQuery)
          ? originalQuery
          : from.query
      const subQueryResult = onCompileSubquery(queryToCompile, parentKeyStream)

      Object.assign(aliasToCollectionId, subQueryResult.aliasToCollectionId)
      Object.assign(aliasRemapping, subQueryResult.aliasRemapping)
      // Optimizer-created wrappers already contributed their predicates to the
      // parent. User-authored subqueries must export their own source predicates.
      // Lineage identifies authored QueryRefs; synthetic wrappers retain their
      // source alias and cannot supply a new authored source scope.
      if (queryMapping.has(from.query)) {
        for (const [alias, where] of subQueryResult.sourceWhereClauses)
          sourceWhereClauses.set(alias, where)
      }
      // Resolve directly to the innermost alias, so nested scopes need one lookup.
      const innerAlias = Object.keys(subQueryResult.aliasToCollectionId).find(
        (alias) =>
          subQueryResult.aliasToCollectionId[alias] ===
          subQueryResult.collectionId,
      )
      if (innerAlias !== undefined && innerAlias !== from.alias)
        aliasRemapping[from.alias] = innerAlias

      // Extract the pipeline from the compilation result
      const subQueryInput = subQueryResult.pipeline

      // Subqueries may return [key, [value, orderByIndex]] (with ORDER BY) or [key, value] (without ORDER BY)
      // We need to extract just the value for use in parent queries
      const extractedInput = subQueryInput.pipe(
        map((data: any) => {
          const [key, payload] = data
          const [
            value,
            _orderByIndex,
            correlationKey,
            parentContext,
            publicKey,
            metadata,
          ] = payload
          const clean = compilerPublicValue(payload, valueIdentity)
          const envelope = attachRouteMetadataToResult(
            clean ? clean.value : value, correlationKey, parentContext, publicKey,
            valueIdentity, valueIdentity.exact(payload),
          ) as Record<PropertyKey, unknown>
          if (value !== null && typeof value === `object` && INCLUDES_ROUTING in value)
            envelope[INCLUDES_ROUTING] = value[INCLUDES_ROUTING]
          return [key, envelope, metadata] as unknown as InputRow
        }),
      )

      return {
        alias: from.alias,
        input: extractedInput as KeyedStream,
        collectionId: subQueryResult.collectionId,
        includes: subQueryResult.includes,
      }
    }
    default:
      throw sourceKind === `join`
        ? new UnsupportedJoinSourceTypeError((from as any).type)
        : new UnsupportedFromTypeError((from as any).type)
  }
}

// JSON prints non-finite numbers as null, the missing-side marker. An object
// never collides with a source key, which is a string or a number.
function encodeNonFiniteKey(_: string, value: unknown): unknown {
  return typeof value === `number` && !Number.isFinite(value)
    ? { number: String(value) }
    : value
}

function processJoinResults(
  joinedSource: string,
  mainAliases: ReadonlyArray<string>,
  parentRouted: boolean,
  valueIdentity: ValueIdentity,
): (
  pipeline: IStreamBuilder<
    [key: string, [JoinInputValue | undefined, JoinInputValue | undefined]]
  >,
) => NamespacedAndKeyedStream {
  return (pipeline) =>
    pipeline.pipe(
      map((result) => {
        const [_key, [main, joined]] = result
        const mainKey = main?.[0]
        const mainNamespacedRow = main ? readCompilerValue(main[1]).row : undefined
        const joinedKey = joined?.[0]
        const joinedNamespacedRow = joined ? readCompilerValue(joined[1]).row : undefined

        // The main side owns inherited parent aliases. Missing local sides
        // must not expose an ancestor with the same alias.
        const mergedNamespacedRow = {
          ...(mainNamespacedRow ?? joinedNamespacedRow),
        } as NamespacedRow & Record<PropertyKey, unknown>
        if (main == null)
          for (const alias of mainAliases) delete mergedNamespacedRow[alias]
        if (joinedNamespacedRow)
          mergedNamespacedRow[joinedSource] = joinedNamespacedRow[joinedSource]!
        else delete mergedNamespacedRow[joinedSource]
        mergeSourceContext(
          mergedNamespacedRow,
          mainNamespacedRow,
          joinedNamespacedRow,
        )

        // Combine the main and joined keys without ambiguity: keys may contain
        // delimiters, numbers and strings may print alike, and a missing outer
        // side encodes as null, which no source key can be.
        const resultKey = JSON.stringify(
          [mainKey ?? null, joinedKey ?? null],
          encodeNonFiniteKey,
        )

        // A join contributes one row per pair, including an absent outer side.
        // Inherited source keys name only one member of that pair.
        if (parentRouted)
          mergedNamespacedRow[INCLUDES_PUBLIC_KEY] = JSON.stringify(
            [
              (mainNamespacedRow as Record<PropertyKey, unknown> | undefined)?.[
                INCLUDES_PUBLIC_KEY
              ] ??
                mainKey ??
                null,
              (
                joinedNamespacedRow as Record<PropertyKey, unknown> | undefined
              )?.[INCLUDES_PUBLIC_KEY] ??
                joinedKey ??
                null,
            ],
            encodeNonFiniteKey,
          )
        deriveCompilerValue(mergedNamespacedRow,
          [main?.[0], main ? compilerIdentity(mainNamespacedRow, valueIdentity) : null,
            joined?.[0], joined ? compilerIdentity(joinedNamespacedRow, valueIdentity) : null], valueIdentity)
        return [resultKey, mergedNamespacedRow] as [string, NamespacedRow]
      }),
    )
}

/** Choose the side whose rows supply lazy demand for the opposite side. */
function getActiveSource(
  joinType: JoinClause[`type`],
  leftCollection: Collection,
  rightCollection: Collection,
  mainSourceIsParentFiltered: boolean,
): `main` | `joined` | undefined {
  switch (joinType) {
    case `left`:
      return `main`
    case `right`:
      return `joined`
    case `inner`:
      // A correlated include has already reduced the main relation to active
      // parent routes. Keep that relation active and load the joined side from
      // its keys; reversing the join would create an independent demand plan
      // that widens the correlated source back to a union of constraints.
      if (mainSourceIsParentFiltered) {
        return `main`
      }
      // Rank candidates by installed size. Either minimum is valid on a tie;
      // candidate order is an implementation choice, not a transfer promise.
      return [
        { source: `joined` as const, size: rightCollection.size },
        { source: `main` as const, size: leftCollection.size },
      ].sort((left, right) => left.size - right.size)[0]!.source
    default:
      return undefined
  }
}
