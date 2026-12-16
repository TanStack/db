import {
  join as joinOperator,
  map,
  serializeValue,
  tap,
} from '@tanstack/db-ivm'
import {
  CollectionInputNotFoundError,
  InvalidJoinCondition,
  InvalidJoinConditionLeftSourceError,
  InvalidJoinConditionRightSourceError,
  InvalidJoinConditionSameSourceError,
  InvalidJoinConditionSourceMismatchError,
  JoinCollectionNotFoundError,
  UnsupportedFromTypeError,
  UnsupportedJoinSourceTypeError,
  UnsupportedJoinTypeError,
} from '../../errors.js'
import { getParentContextIdentity } from '../equality-value-identity.js'
import {
  builtInIndexResolverNames,
  ensureCollectionIndexForField,
  readExactBucket,
} from '../../indexes/index-runtime.js'
import { validateJoinConditions } from '../join-conditions.js'
import {
  collectPropRefs,
  getFromSources,
  getPropRefSourceAlias,
  requireCollectionSource,
} from '../ir.js'
import { SubsetDemandController } from '../live/subset-demand-controller.js'
import { unwrapValue } from './select.js'
import { compileExpression } from './evaluators.js'
import { getLazyLoadTargets } from './lazy-targets.js'
import { queriesMatchForCaching } from './query-equivalence.js'
import {
  INCLUDES_PUBLIC_KEY,
  attachRouteMetadataToResult,
  getRouteMetadata,
  mergeSourceContext,
  wrapInputRow,
} from './route-metadata.js'
import type { IncludesRuntime } from '../live/includes-runtime.js'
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
import type {
  IStreamBuilder,
  JoinSideBacking,
  JoinType,
} from '@tanstack/db-ivm'
import type { Collection } from '../../collection/index.js'
import type {
  InputRow,
  KeyedStream,
  NamespacedAndKeyedStream,
  NamespacedRow,
} from '../../types.js'
import type { QueryMapping } from './types.js'

type CompileSubquery = (
  query: QueryIR,
  parentKeyStream?: KeyedStream,
) => CompilationResult

export type LazyDemandPlan = {
  id: string
  path: Array<string>
  collectionId: string
  initialKeys: Set<unknown>
  SubsetDemandController: typeof SubsetDemandController
}

/** Callbacks for managing lazy-loaded collections in optimized joins */
export type LazyCollectionCallbacks = {
  plans?: Array<LazyDemandPlan>
  setDemand?: (plan: LazyDemandPlan, keys: Set<unknown>) => void
  /** @internal Trusted receivers promise not to mutate the demand Set. */
  readonlyKeys?: true
}

type JoinInputValue = [
  originalKey: unknown,
  namespacedRow: NamespacedRow,
  joinValue: unknown,
]

let nextLazyDemandPlanId = 0

function getRouteJoinKey(
  row: NamespacedRow,
  equalityKey: unknown,
  valueIdentity: ValueIdentity,
): string {
  const route = getRouteMetadata(row)
  return serializeValue([
    valueIdentity.equality(route?.correlationKey),
    getParentContextIdentity(route?.parentContext ?? null),
    equalityKey,
  ])
}

function keyJoinInput(
  originalKey: unknown,
  row: NamespacedRow,
  side: `main` | `joined`,
  expressions: Array<(row: NamespacedRow) => unknown>,
  routeJoinedSource: boolean,
  valueIdentity: ValueIdentity,
): [string, JoinInputValue] {
  const value = expressions[0]!(row)
  const input: JoinInputValue = [originalKey, row, undefined]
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
  input[2] = value
  return [
    routeJoinedSource
      ? getRouteJoinKey(row, key, valueIdentity)
      : serializeValue(key),
    input,
  ]
}

export function registerLazyDemandPlan(
  callbacks: Record<string, LazyCollectionCallbacks>,
  target: { sourceId: string; path: Array<string>; collection: Collection },
  initialKeys: Set<unknown> = new Set(),
): LazyDemandPlan {
  const plan: LazyDemandPlan = {
    id: `lazy-demand-${++nextLazyDemandPlanId}`,
    path: target.path,
    collectionId: target.collection.id,
    initialKeys: new Set(initialKeys),
    SubsetDemandController,
  }
  const state = (callbacks[target.sourceId] ??= {})
  ;(state.plans ??= []).push(plan)
  return plan
}

const EMPTY_JOIN_MATCHES: Array<[JoinInputValue, number]> = []

function createCollectionIndexBacking(
  collection: Collection,
  alias: string,
  fieldPath: Array<string>,
  compiledExpr: (row: NamespacedRow) => unknown,
  valueIdentity: ValueIdentity,
): JoinSideBacking<string, JoinInputValue> | undefined {
  if (collection.config.syncMode === `on-demand`) return undefined
  const indexes = collection.indexes
  type ExactBucketIndex = {
    id: number
    lookup: (operation: `in`, value: Array<unknown>) => Set<string | number>
    [readExactBucket]: (
      value: unknown,
    ) => { keys: () => Iterable<string | number>; size: number } | undefined
  }
  let targetIndex: ExactBucketIndex | undefined
  for (const index of indexes.values()) {
    const candidate = index as unknown as Partial<ExactBucketIndex>
    if (
      builtInIndexResolverNames.has(index.constructor) &&
      typeof candidate[readExactBucket] === `function` &&
      index.lookup === Object.getPrototypeOf(index).lookup &&
      index.equalityLookup === Object.getPrototypeOf(index).equalityLookup &&
      index.matchesField(fieldPath)
    ) {
      targetIndex = candidate as ExactBucketIndex
      break
    }
  }
  if (!targetIndex) return undefined

  const indexId = targetIndex.id
  const readBucket = (joinKey: string, sampleValue: unknown) => {
    if (joinKey === `\0m` || joinKey === `\0j` || sampleValue == null) {
      return { rawValue: undefined, bucket: undefined, removed: false }
    }
    const rawValue = (sampleValue as JoinInputValue)[2]
    if (rawValue == null) {
      return { rawValue: undefined, bucket: undefined, removed: false }
    }
    if (indexes.get(indexId) !== (targetIndex as unknown)) {
      return { rawValue, bucket: undefined, removed: true }
    }
    if (Object.hasOwn(targetIndex, `lookup`)) {
      return {
        rawValue,
        bucket: targetIndex.lookup(`in`, [rawValue]),
        removed: false,
      }
    }
    return {
      rawValue,
      bucket: targetIndex[readExactBucket](rawValue),
      removed: false,
    }
  }

  return {
    count(joinKey, sampleValue) {
      const { bucket, removed } = readBucket(joinKey, sampleValue)
      if (!removed) return bucket ? bucket.size : 0
      let total = 0
      for (const [, row] of collection._state.entries()) {
        const val = compiledExpr({ [alias]: row })
        if (val != null && valueIdentity.serializeEquality(val) === joinKey) {
          total++
        }
      }
      return total
    },
    lookup(joinKey, sampleValue) {
      const { rawValue, bucket, removed } = readBucket(joinKey, sampleValue)
      if (!removed) {
        if (!bucket || bucket.size === 0) return EMPTY_JOIN_MATCHES
        const result: Array<[JoinInputValue, number]> = []
        for (const pk of bucket.keys()) {
          const row = collection._state.getWithVirtualProps(pk)
          if (row !== undefined) {
            result.push([[pk, { [alias]: row }, rawValue], 1])
          }
        }
        return result
      }
      if (rawValue == null) return EMPTY_JOIN_MATCHES
      const result: Array<[JoinInputValue, number]> = []
      for (const [pk, row] of collection._state.entries()) {
        const val = compiledExpr({ [alias]: row })
        if (val != null && valueIdentity.serializeEquality(val) === joinKey) {
          const enriched = collection._state.getWithVirtualProps(pk)
          if (enriched !== undefined) {
            result.push([[pk, { [alias]: enriched }, rawValue], 1])
          }
        }
      }
      return result
    },
  }
}

/**
 * Processes all join clauses, applying lazy loading optimizations and maintaining
 * alias tracking for per-alias subscriptions (enables self-joins).
 */
export function processJoins(
  pipeline: NamespacedAndKeyedStream,
  joinClauses: Array<JoinClause>,
  sources: Record<string, KeyedStream>,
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
  parentRuntime?: IncludesRuntime,
  skipInitialSources?: Set<string>,
): NamespacedAndKeyedStream {
  const localBindings = new Set(
    getFromSources(localFrom).map((source) => source.bindingId),
  )

  // The loop owns the source bindings and compiler context for each join.
  function processJoin(
    inputPipeline: NamespacedAndKeyedStream,
    joinClause: JoinClause,
    isFirstJoin: boolean,
  ): NamespacedAndKeyedStream {
    const joinedSource = joinClause.from.alias
    const mainAliases = Object.keys(sources)
    const role = (ref: PropRef): JoinRefRole => {
      const alias = getJoinRefAlias(ref)
      if (ref.bindingId !== undefined) {
        if (ref.bindingId === joinClause.from.bindingId)
          return JoinRefRole.Joined
        return localBindings.has(ref.bindingId)
          ? JoinRefRole.Main
          : JoinRefRole.Ancestor
      }
      if (alias === joinedSource) return JoinRefRole.Joined
      if (
        alias &&
        (mainAliases.includes(alias) || rawQuery.from.type === `unionAll`)
      )
        return JoinRefRole.Main
      return JoinRefRole.Unknown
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
          return (
            (sourceRole & (JoinRefRole.Ancestor | JoinRefRole.Unknown)) !== 0
          )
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
      alias: processedJoinedSource,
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
      routeJoinedSource ? parentRuntime : undefined,
    )

    if (processedJoinedSource !== joinedSource) {
      throw new InvalidJoinConditionSourceMismatchError()
    }

    // Add the joined source to the sources map
    sources[joinedSource] = joinedInput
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

    const activeSource = getActiveSource(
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
          ),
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

    // When compiling a Collection-backed live query, probe an eager source's
    // active BTreeIndex directly instead of duplicating rows in JoinOperator.
    let backingA: JoinSideBacking<string, JoinInputValue> | undefined
    let backingB: JoinSideBacking<string, JoinInputValue> | undefined
    const canProbeDirectCollections =
      skipInitialSources !== undefined &&
      !routeJoinedSource &&
      parentKeyStream === undefined &&
      conditions.length === 1 &&
      (joinClause.type === `inner` || joinClause.type === `left`)

    if (canProbeDirectCollections) {
      if (
        joinClause.from.type === `collectionRef` &&
        !lazySources.has(joinClause.from.sourceId) &&
        !sourceWhereClauses.has(joinClause.from.sourceId) &&
        joinedExpr.type === `ref` &&
        joinedExpr.path.length >= 2
      ) {
        const joinedFieldPath = joinedExpr.path.slice(1)
        const fieldName = joinedFieldPath[0]
        if (fieldName && joinedCollection.config.autoIndex === `eager`) {
          ensureCollectionIndexForField(
            fieldName,
            joinedFieldPath,
            joinedCollection,
          )
        }
        backingB = createCollectionIndexBacking(
          joinedCollection,
          joinedSource,
          joinedFieldPath,
          compiledJoinedExpressions[0]!,
          valueIdentity,
        )
        if (backingB) {
          skipInitialSources.add(joinClause.from.sourceId)
        }
      }

      const hasOrderedWindow =
        (rawQuery.orderBy?.length ?? 0) > 0 || !!rawQuery.singleResult
      if (
        isFirstJoin &&
        !hasOrderedWindow &&
        localFrom.type === `collectionRef` &&
        !sourceWhereClauses.has(localFrom.sourceId) &&
        mainExpr.type === `ref` &&
        mainExpr.path.length >= 2
      ) {
        backingA = createCollectionIndexBacking(
          mainCollection,
          mainSource,
          mainExpr.path.slice(1),
          compiledMainExpressions[0]!,
          valueIdentity,
        )
      }
    }

    if (!backingB && activeSource && !routeJoinedSource) {
      // If the lazy collection comes from a subquery that has a limit and/or an offset clause
      // then we need to deoptimize the join because we don't know which rows are in the result set
      // since we simply lookup matching keys in the index but the index contains all rows
      // (not just the ones that pass the limit and offset clauses)
      const lazyFrom = activeSource === `main` ? joinClause.from : rawQuery.from
      const limitedSubquery =
        lazyFrom.type === `queryRef` &&
        (lazyFrom.query.limit !== undefined ||
          lazyFrom.query.offset !== undefined ||
          lazyFrom.query.singleResult)
      const resultUnionLazySide = lazyFrom.type === `unionAll`

      const lazySourceJoinExpr = activeSource === `main` ? joinedExpr : mainExpr
      const lazyAlias = activeSource === `main` ? joinedSource : mainSource
      const lazyTargets = resultUnionLazySide
        ? []
        : getLazyLoadTargets(
            rawQuery,
            lazyFrom,
            lazyAlias,
            lazySourceJoinExpr,
            activeSource === `main` ? joinedCollection : mainCollection,
            aliasRemapping,
          )

      if (!limitedSubquery && lazyTargets.length > 0) {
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
        }

        const demandPlans = lazyTargets.map((target) =>
          registerLazyDemandPlan(callbacks, target),
        )
        const demandWeights = new Map<
          string,
          { key: unknown; weight: number }
        >()
        let activeDemandKeys = new Set<unknown>()

        const activePipeline =
          activeSource === `main` ? mainPipeline : joinedPipeline

        for (const target of lazyTargets) {
          const fieldName = target.path[0]
          if (fieldName) {
            ensureCollectionIndexForField(
              fieldName,
              target.path,
              target.collection,
            )
          }
        }

        // Set up lazy loading: intercept active side's stream and dynamically load
        // matching rows from lazy side based on join keys.
        const activePipelineWithLoading: IStreamBuilder<
          [key: string, value: JoinInputValue]
        > = activePipeline.pipe(
          tap((data) => {
            // Crossing zero twice restores the batch's original membership.
            // Only keys with a net positivity change invalidate the cached Set.
            const changedKeys = new Set<string>()
            for (const [
              [joinKey, [, , joinValue]],
              weight,
            ] of data.getInner()) {
              if (joinValue == null) continue
              const previous = demandWeights.get(joinKey)
              const nextWeight = (previous?.weight ?? 0) + weight
              if ((previous?.weight ?? 0) > 0 !== nextWeight > 0) {
                if (!changedKeys.delete(joinKey)) changedKeys.add(joinKey)
              }
              if (nextWeight === 0) {
                demandWeights.delete(joinKey)
              } else {
                demandWeights.set(joinKey, {
                  key: previous?.key ?? joinValue,
                  weight: nextWeight,
                })
              }
            }

            if (changedKeys.size > 0) {
              const nextKeys = new Set<unknown>()
              for (const entry of demandWeights.values()) {
                if (entry.weight > 0) nextKeys.add(entry.key)
              }
              activeDemandKeys = nextKeys
            }
            for (let index = 0; index < lazyTargets.length; index++) {
              const target = lazyTargets[index]!
              const targetCallbacks = callbacks[target.sourceId]
              targetCallbacks?.setDemand?.(
                demandPlans[index]!,
                targetCallbacks.readonlyKeys
                  ? activeDemandKeys
                  : new Set(activeDemandKeys),
              )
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
      joinOperator(
        joinedPipeline,
        joinClause.type as JoinType,
        backingA || backingB ? { backingA, backingB } : undefined,
      ),
      processJoinResults(
        joinedSource,
        mainAliases,
        parentKeyStream !== undefined,
      ),
    )
  }

  for (let i = 0; i < joinClauses.length; i++) {
    const joinClause = joinClauses[i]!
    pipeline = processJoin(pipeline, joinClause, i === 0)
    localBindings.add(joinClause.from.bindingId)
  }

  return pipeline
}

// A union of reference roles needs membership only, never ordering or counts.
enum JoinRefRole {
  Joined = 1,
  Main = 2,
  Ancestor = 4,
  Unknown = 8,
}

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
  const leftRoles = leftRefs.reduce((roles, ref) => roles | role(ref), 0)
  const rightRoles = rightRefs.reduce((roles, ref) => roles | role(ref), 0)
  const leftMain = leftRoles & (JoinRefRole.Main | JoinRefRole.Ancestor)
  const rightMain = rightRoles & (JoinRefRole.Main | JoinRefRole.Ancestor)
  const leftJoined = leftRoles & JoinRefRole.Joined
  const rightJoined = rightRoles & JoinRefRole.Joined

  // If left expression refers to an available source and right refers to joined source, keep as is
  if (
    leftMain &&
    !leftJoined &&
    rightJoined &&
    !(rightRoles & JoinRefRole.Main)
  ) {
    return { mainExpr: left, joinedExpr: right }
  }

  // If left expression refers to joined source and right refers to an available source, swap them
  if (
    leftJoined &&
    !(leftRoles & JoinRefRole.Main) &&
    rightMain &&
    !rightJoined
  ) {
    return { mainExpr: right, joinedExpr: left }
  }

  // If one expression doesn't refer to any source, this is an invalid join
  if (leftRefs.length === 0 || rightRefs.length === 0) {
    throw new InvalidJoinConditionSourceMismatchError()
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

  // Left side must refer to an available source
  // This cannot happen with the query builder as there is no way to build a ref
  // to an unavailable source, but just in case, but could happen with the IR
  if (!leftMain) {
    throw new InvalidJoinConditionLeftSourceError(
      getJoinRefAlias(leftRefs[0]!)!,
    )
  }

  // Right side must refer to the joined source
  if (!rightJoined) {
    throw new InvalidJoinConditionRightSourceError(joinedSource)
  }

  // This should not be reachable given the logic above, but just in case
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
  parentRuntime?: IncludesRuntime,
): {
  alias: string
  input: KeyedStream
  collectionId: string
  includes?: Array<IncludesCompilationResult>
} {
  switch (from.type) {
    case `descriptorRef`:
      return requireCollectionSource(from)
    case `collectionRef`: {
      const input = allInputs[from.sourceId]
      if (!input) {
        throw new CollectionInputNotFoundError(
          from.alias,
          from.collection.id,
          Object.keys(allInputs),
        )
      }
      aliasToCollectionId[from.alias] = from.collection.id
      return {
        alias: from.alias,
        input:
          sourceKind === `join` && parentKeyStream && parentRuntime
            ? parentRuntime.compiler.parameterizeJoinInputByParentRoutes(
                input,
                parentKeyStream,
                valueIdentity,
              )
            : input,
        collectionId: from.collection.id,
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
      if (
        queryMapping.has(from.query) ||
        from.alias !== getFromSources(from.query.from)[0]?.alias
      ) {
        for (const [alias, where] of subQueryResult.sourceWhereClauses)
          sourceWhereClauses.set(alias, where)
      }
      // Resolve directly to the innermost alias, so nested scopes need one lookup.
      const innerAlias = Object.keys(subQueryResult.aliasToCollectionId).find(
        (alias) =>
          subQueryResult.aliasToCollectionId[alias] ===
          subQueryResult.collectionId,
      )
      if (innerAlias && innerAlias !== from.alias)
        aliasRemapping[from.alias] = innerAlias

      // Extract the pipeline from the compilation result
      const subQueryInput = subQueryResult.pipeline

      // Subqueries may return [key, [value, orderByIndex]] (with ORDER BY) or [key, value] (without ORDER BY)
      // We need to extract just the value for use in parent queries
      const extractedInput = subQueryInput.pipe(
        map((data: any) => {
          const [
            key,
            [
              value,
              _orderByIndex,
              correlationKey,
              parentContext,
              publicKey,
              metadata,
            ],
          ] = data
          const result = sourceKind === `from` ? unwrapValue(value) : value
          return [
            key,
            parentKeyStream
              ? attachRouteMetadataToResult(
                  result,
                  correlationKey,
                  parentContext,
                  publicKey,
                )
              : result,
            metadata,
          ] as unknown as InputRow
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
function encodeNonFiniteKey(value: unknown): unknown {
  return typeof value === `number` && !Number.isFinite(value)
    ? { number: String(value) }
    : value
}

// Raw compileQuery streams can carry nested keys, including values returned
// by toJSON. Keep the recursive encoding there. Collection keys and absent
// outer sides need only the two top-level conversions.
function needsKeyReplacer(key: unknown): boolean {
  return typeof key === 'object' || typeof key === 'function'
}

function joinKeyPair(main: unknown, joined: unknown): string {
  if (Number.isFinite(main) && Number.isFinite(joined))
    return `[${main},${joined}]`
  if (needsKeyReplacer(main) || needsKeyReplacer(joined))
    return JSON.stringify([main, joined], (_, value: unknown) =>
      encodeNonFiniteKey(value),
    )
  return JSON.stringify([encodeNonFiniteKey(main), encodeNonFiniteKey(joined)])
}

function processJoinResults(
  joinedSource: string,
  mainAliases: ReadonlyArray<string>,
  parentRouted: boolean,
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
        const mainNamespacedRow = main?.[1]
        const joinedKey = joined?.[0]
        const joinedNamespacedRow = joined?.[1]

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
        if (mainNamespacedRow && joinedNamespacedRow)
          mergeSourceContext(mergedNamespacedRow, joinedNamespacedRow)

        // Combine the main and joined keys without ambiguity: keys may contain
        // delimiters, numbers and strings may print alike, and a missing outer
        // side encodes as null, which no source key can be.
        const resultKey = joinKeyPair(mainKey, joinedKey)

        // A join contributes one row per pair, including an absent outer side.
        // Inherited source keys name only one member of that pair.
        if (parentRouted)
          mergedNamespacedRow[INCLUDES_PUBLIC_KEY] = joinKeyPair(
            (mainNamespacedRow as Record<PropertyKey, unknown> | undefined)?.[
              INCLUDES_PUBLIC_KEY
            ] ?? mainKey,
            (joinedNamespacedRow as Record<PropertyKey, unknown> | undefined)?.[
              INCLUDES_PUBLIC_KEY
            ] ?? joinedKey,
          )
        return [resultKey, mergedNamespacedRow] as [string, NamespacedRow]
      }),
    )
}

/**
 * Choose the fully iterated side. The opposite side receives lazy demand;
 * undefined keeps both sides active. Self-joins use per-alias subscriptions.
 */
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
      // Otherwise the smaller Collection supplies the active side.
      return mainSourceIsParentFiltered ||
        leftCollection.size < rightCollection.size
        ? `main`
        : `joined`
    default:
      return undefined
  }
}
