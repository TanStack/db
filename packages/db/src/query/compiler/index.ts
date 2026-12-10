import {
  concat as concatOperator,
  distinct,
  filter,
  join as joinOperator,
  map,
  serializeValue,
  tap,
} from '@tanstack/db-ivm'
import { isPlainObject } from '../../utils/type-guards.js'
import { getOrCreate } from '../../utils/get-or-create.js'
import { optimizeQuery } from '../optimizer.js'
import {
  createParentContext,
  createValueIdentity,
  getParentContextIdentity,
  getParentContextProjectedBindings,
  getParentContextValue,
} from '../equality-value-identity.js'
import {
  DistinctRequiresSelectError,
  FnSelectWithGroupByError,
  GroupingOperatorRequiredError,
  HavingRequiresGroupByError,
  IncludeOperatorRequiredError,
  LimitOffsetRequireOrderByError,
  NonAggregateExpressionNotInGroupByError,
  QueryCompilationError,
  UnsupportedFnSelectResultError,
  UnsupportedFromTypeError,
} from '../../errors.js'
import { VIRTUAL_PROP_NAMES } from '../../virtual-props.js'
import {
  BaseQueryBuilder,
  collectExternalRefsFromQuery,
} from '../builder/index.js'
import {
  isRefProxy,
  isSelectedResultRef,
  readsAuthoredSelected,
} from '../builder/ref-proxy-identity.js'
import {
  CaseWhenWrapper,
  ConcatToArrayWrapper,
  IncludeWrapper,
  MaterializeWrapper,
  ToArrayWrapper,
} from '../builder/functions.js'
import {
  ConditionalSelect,
  IncludesSubquery,
  PropRef,
  Value as ValClass,
  collectCollectionSources,
  collectPropRefs,
  getFromSources,
  getHavingExpression,
  getWhereExpression,
  isBasicOrAggregateExpression,
  isExpressionLike,
} from '../ir.js'
import { ensureIndexForField } from '../../indexes/auto-index.js'
import { createSourceRecord } from '../../utils/source-record.js'
import { deepEquals } from '../../utils.js'
import { normalizeValue } from '../../utils/comparison.js'
import { codedMessage, devBuild } from '../../error-message.js'
import {
  compileExpression,
  isCaseWhenConditionTrue,
  toBooleanPredicate,
} from './evaluators.js'
import { processJoins, processSource, registerLazyDemandPlan } from './joins.js'
import { findAggregate } from './find-aggregate.js'
import { getLazyLoadTargets } from './lazy-targets.js'
import { processOrderBy } from './order-by.js'
import {
  crossJoinParentRoutes,
  opaqueParentRouteInput,
  readParentRouteInput,
} from './parent-routes.js'
import {
  INCLUDES_PUBLIC_KEY,
  INCLUDES_ROUTING,
  ROW_METADATA,
  SELECTED_SOURCE_VALUE,
  attachRouteMetadata,
  attachRouteMetadataToResult,
  getNamespacedRouteMetadata,
  getRouteMetadata,
  getRoutedScalarMetadata,
  getSourceMetadata,
  getSourceRouting,
  isPublicContainer,
  namespaceIdentity,
  restoreInternalRouteMetadata,
  sourceMetadataIdentity,
  stripInternalCallbackMetadata,
  stripInternalRouteMetadata,
  wrapInputRow,
} from './route-metadata.js'
import { processSelect } from './select.js'
import { retainFunctionalOutput } from './functional-output.js'
import {
  compilerIdentity,
  compilerPublicValue,
  deriveCompilerValue,
  opaqueCompilerValue,
  readCompilerValue,
  reduceCompilerOutput,
} from './compiler-provenance.js'
import type { OpaqueCompilerValue } from './compiler-provenance.js'
import type { RowMetadata } from './route-metadata.js'
import type { ValueIdentity } from '../equality-value-identity.js'
import type { IncludesRuntime } from '../live/includes-runtime.js'
import type { CollectionSubscription } from '../../collection/subscription.js'
import type { OrderByOptimizationInfo } from './order-by.js'
import type {
  Aggregate,
  BasicExpression,
  CollectionRef,
  CollectionSourceRef,
  From,
  IncludesMaterialization,
  QueryIR,
  QueryRef,
  UnionAll,
} from '../ir.js'
import type { LazyCollectionCallbacks } from './joins.js'
import type { IStreamBuilder, KeyValue, MultiSet } from '@tanstack/db-ivm'
import type { Collection } from '../../collection/index.js'
import type {
  InputRow,
  KeyedStream,
  NamespacedAndKeyedStream,
  NamespacedRow,
  ResultStream,
} from '../../types.js'
import type { QueryCache, QueryMapping, WindowOptions } from './types.js'

export type { WindowOptions } from './types.js'
export { INCLUDES_PUBLIC_KEY, INCLUDES_ROUTING } from './route-metadata.js'

function getUnsupportedFnSelectResultDescription(
  value: unknown,
  seen: Set<object> = new Set(),
): string | undefined {
  if (value instanceof IncludeWrapper) return `include()`
  if (value instanceof BaseQueryBuilder) return `a child query builder`
  if (value instanceof ToArrayWrapper) return `toArray()`
  if (value instanceof ConcatToArrayWrapper) return `concat(toArray())`
  if (value instanceof MaterializeWrapper) return `materialize()`
  if (value instanceof CaseWhenWrapper) return `caseWhen()`
  if (isExpressionLike(value)) {
    return value &&
      typeof value === `object` &&
      `name` in value &&
      typeof value.name === `string`
      ? `${value.name}()`
      : `a query expression`
  }
  if (value === null || typeof value !== `object` || seen.has(value)) {
    return undefined
  }

  seen.add(value)
  const keys = Reflect.ownKeys(value).filter((key) =>
    Object.prototype.propertyIsEnumerable.call(value, key),
  )
  for (const key of keys) {
    const entry = (value as Record<PropertyKey, unknown>)[key]
    const unsupported = getUnsupportedFnSelectResultDescription(entry, seen)
    if (unsupported) return unsupported
  }
  return undefined
}

export function validateFnSelectResult(value: unknown): void {
  const unsupportedValueDescription =
    getUnsupportedFnSelectResultDescription(value)
  if (unsupportedValueDescription) {
    throw new UnsupportedFnSelectResultError(unsupportedValueDescription)
  }
}

type ConditionalSelectGuard = {
  condition: BasicExpression
  expected: boolean
}

export type SourceInclude = {
  sourceAlias: string
  include: IncludesCompilationResult
}

type ProjectedSourceIncludePath = {
  path: Array<string>
  guards: Array<ConditionalSelectGuard>
}

type CompiledParentProjection = {
  alias: string
  field: Array<string>
  bindingKey?: string
  compiled: (row: NamespacedRow) => unknown
}

function projectParentContext(
  nsRow: NamespacedRow,
  projections: Array<CompiledParentProjection>,
  valueIdentity: ValueIdentity,
): Record<string, any> {
  const inherited = getRouteMetadata(nsRow)?.parentContext
  const parentContext: Record<string, any> = {
    ...getParentContextValue(inherited),
  }
  const projectedBindings = {
    ...getParentContextProjectedBindings(inherited),
  }
  const projectedIdentity: Array<unknown> = []

  for (const projection of projections) {
    const projectedValue = projection.compiled(nsRow)
    projectedIdentity.push([
      projection.alias,
      projection.bindingKey,
      projection.field,
      valueIdentity.exact(projectedValue),
    ])
    if (projection.bindingKey !== undefined) {
      projectedBindings[projection.bindingKey] = projectedValue
    }
    if (projection.field.length === 0) {
      const projectedAlias = projectedValue
      parentContext[projection.alias] =
        projectedAlias != null && typeof projectedAlias === `object`
          ? { ...projectedAlias }
          : projectedAlias
      continue
    }

    const inheritedAlias = parentContext[projection.alias]
    const aliasContext =
      inheritedAlias != null && typeof inheritedAlias === `object`
        ? { ...inheritedAlias }
        : {}
    parentContext[projection.alias] = aliasContext

    let target = aliasContext
    for (let index = 0; index < projection.field.length - 1; index++) {
      const segment = projection.field[index]!
      const inheritedNested = target[segment]
      const nested =
        inheritedNested != null && typeof inheritedNested === `object`
          ? { ...inheritedNested }
          : {}
      target[segment] = nested
      target = nested
    }
    target[projection.field[projection.field.length - 1]!] = projectedValue
  }

  return createParentContext(
    parentContext,
    [getParentContextIdentity(inherited), projectedIdentity],
    projectedBindings,
  )
}

function parameterizeByParentRoutes(
  pipeline: NamespacedAndKeyedStream,
  parentKeyStream: KeyedStream,
  valueIdentity: ValueIdentity,
): NamespacedAndKeyedStream {
  return crossJoinParentRoutes(
    opaqueParentRouteInput(pipeline, valueIdentity),
    opaqueParentRouteInput(parentKeyStream, valueIdentity, true),
    (_rowKey, rowValue, _correlationKey, parentValue) => {
      const [rowKey, row] = readParentRouteInput(rowValue)
      const [correlationKey, parentContext] = readParentRouteInput(parentValue)
      const namespaced = {
        ...getParentContextValue(parentContext),
        ...(row as Record<string, unknown>),
      } as Record<PropertyKey, unknown>
      namespaced[INCLUDES_PUBLIC_KEY] =
        namespaced[INCLUDES_PUBLIC_KEY] ?? rowKey
      attachRouteMetadata(namespaced, correlationKey, parentContext)
      return [
        serializeValue([
          valueIdentity.equality(rowKey),
          valueIdentity.equality(correlationKey),
          getParentContextIdentity(parentContext),
        ]),
        deriveCompilerValue(namespaced,
          [compilerIdentity(row, valueIdentity), valueIdentity.exact(correlationKey), getParentContextIdentity(parentContext)], valueIdentity),
      ] as [string, NamespacedRow]
    },
  ) as NamespacedAndKeyedStream
}

function correlationValuesEqual(left: unknown, right: unknown): boolean {
  if (left == null || right == null) return false
  const normalizedLeft = normalizeValue(left)
  const normalizedRight = normalizeValue(right)
  return Object.is(normalizedLeft, normalizedRight)
}

/**
 * Result of compiling an includes subquery, including the child pipeline
 * and metadata needed to route child results to parent-scoped Collections.
 */
export interface IncludesCompilationResult {
  /** Result field name on parent (e.g., "issues") */
  fieldName: string
  /** Path where the included value is written in the parent result */
  resultPath: Array<string>
  /** Whether the child query has an ORDER BY clause */
  hasOrderBy: boolean
  /** Full compilation result for the child query (for nested includes + alias tracking) */
  childCompilationResult: CompilationResult
  /** How the output layer materializes the child result on the parent row */
  materialization: IncludesMaterialization
  /** Internal field used to unwrap scalar child selects */
  scalarField?: string
  /** The materializer the include value brought */
  runtime: IncludesRuntime
}

/**
 * Result of query compilation including both the pipeline and source-specific WHERE clauses
 */
export interface CompilationResult {
  /** The ID of the main collection */
  collectionId: string

  /** The compiled query pipeline (D2 stream) */
  pipeline: ResultStream

  /** Runtime identity scope owned by this compiled graph. */
  valueIdentity: ValueIdentity

  /** Map of opaque source IDs to their WHERE clauses for index optimization */
  sourceWhereClauses: Map<string, BasicExpression<boolean>>

  /**
   * Maps FROM and JOIN source aliases to collection IDs within this compiled
   * query. Includes keep their own alias maps in their child results.
   * Enables per-alias subscriptions for self-joins.
   * Example: `{ employee: 'employees-col-id', manager: 'employees-col-id' }`
   */
  aliasToCollectionId: Record<string, string>

  /**
   * Flattened mapping from outer alias to innermost alias for subqueries.
   * Always provides one-hop lookups, never recursive chains.
   *
   * Example: `{ activeUser: 'user' }` when `.from({ activeUser: subquery })`
   * where the subquery uses `.from({ user: collection })`.
   *
   * For deeply nested subqueries, the mapping goes directly to the innermost alias:
   * `{ author: 'user' }` (not `{ author: 'activeUser' }`), so `aliasRemapping[alias]`
   * always resolves in a single lookup.
   *
   * Used to resolve subscriptions during lazy loading when join aliases differ from
   * the inner aliases where collection subscriptions were created.
   */
  aliasRemapping: Record<string, string>

  /** Child pipelines for includes subqueries */
  includes?: Array<IncludesCompilationResult>
}

const valueIdentitiesByCache = new WeakMap<QueryCache, ValueIdentity>()

function getCompilationValueIdentity(cache: QueryCache): ValueIdentity {
  return getOrCreate(valueIdentitiesByCache, cache, createValueIdentity)
}

/**
 * Compiles a query IR into a D2 pipeline
 *
 * Each input stream carries `[key, row]` records. The compiled query identifies
 * a row value by its key and object reference: a retraction must send the exact
 * object that the input received for that key, as Collection subscriptions do.
 * A retraction by an equal copy is not supported.
 * @param rawQuery The query IR to compile
 * @param inputs Mapping of source aliases to input streams (e.g., `{ employee: input1, manager: input2 }`)
 * @param collections Mapping of collection IDs to Collection instances
 * @param subscriptions Mapping of source aliases to CollectionSubscription instances
 * @param callbacks Mapping of source aliases to lazy loading callbacks
 * @param lazySources Set of source identities that should load data lazily
 * @param optimizableOrderByCollections Map of source IDs to order-by optimization info
 * @param cache Optional cache for compiled subqueries (used internally for recursion)
 * @param queryMapping Optional lineage from optimized queries to user-defined queries
 * @returns A CompilationResult with the pipeline, source WHERE clauses, and alias metadata
 */
type CompileQueryArgs = [
  rawQuery: QueryIR,
  inputs: Record<string, KeyedStream>,
  collections: Record<string, Collection<any, any, any, any, any>>,
  subscriptions: Record<string, CollectionSubscription>,
  callbacks: Record<string, LazyCollectionCallbacks>,
  lazySources: Set<string>,
  optimizableOrderByCollections: Record<string, OrderByOptimizationInfo>,
  setWindowFn: (windowFn: (options: WindowOptions) => void) => void,
  cache?: QueryCache,
  queryMapping?: QueryMapping,
  parentKeyStream?: KeyedStream,
  childCorrelationField?: PropRef,
  // An enclosing windowed query or findOne can drop this include's parents.
  ancestorHasTopK?: boolean,
]

export function compileQuery(...args: CompileQueryArgs): CompilationResult {
  return compileQueryInternal(args, false)
}

export function compileCollectionQuery(
  ...args: CompileQueryArgs
): CompilationResult {
  return compileQueryInternal(args, false, undefined, true)
}

function compileQueryInternal(
  [
    rawQuery,
    inputs,
    collections,
    subscriptions,
    callbacks,
    lazySources,
    optimizableOrderByCollections,
    setWindowFn,
    cache = new WeakMap(),
    queryMapping = new WeakMap(),
    parentKeyStream,
    childCorrelationField,
    ancestorHasTopK = false,
  ]: CompileQueryArgs,
  scopeValidated: boolean,
  followsParentWindow?: boolean,
  isCollectionRoot = false,
): CompilationResult {
  // Publication changes metadata. A separately compiled authored root also
  // owns its movable top-K; reusing it as a source would couple the windows.
  const cacheSlot = isCollectionRoot ? 1 : scopeValidated ? 2 : 0
  const cachedResult =
    parentKeyStream === undefined ? cache.get(rawQuery)?.[cacheSlot] : undefined
  if (cachedResult) {
    return cachedResult
  }
  const valueIdentity = getCompilationValueIdentity(cache)

  // Validate the raw query BEFORE optimization to check user's original structure.
  // This must happen before optimization because the optimizer may create internal
  // subqueries (e.g., for predicate pushdown) that reuse aliases, which is fine.
  if (!scopeValidated) validateQueryStructure(rawQuery)
  const rawSources = collectCollectionSources(rawQuery)

  // Optimize the query before compilation
  const { optimizedQuery, sourceWhereClauses: aliasWhereClauses } =
    optimizeQuery(rawQuery)
  const sourceWhereClauses = keyWhereClausesBySource(
    rawQuery,
    aliasWhereClauses,
  )
  const query = optimizedQuery

  // Create mapping from optimized query to original for caching
  queryMapping.set(query, rawQuery)
  mapNestedQueries(query, rawQuery, queryMapping)

  // Create a copy of the inputs map to avoid modifying the original
  const allInputs = Object.assign(createSourceRecord<KeyedStream>(), inputs)
  bindSourceInputs(rawSources, allInputs)

  // Track alias to collection id relationships discovered during compilation.
  // This includes all user-declared aliases plus inner aliases from subqueries.
  const aliasToCollectionId = createSourceRecord<string>()

  // Track alias remapping for subqueries (outer alias → inner alias)
  // e.g., when .join({ activeUser: subquery }) where subquery uses .from({ user: collection })
  // we store: aliasRemapping['activeUser'] = 'user'
  const aliasRemapping = createSourceRecord<string>()

  // Union shape belongs to the optimized IR, not to parallel return metadata.
  const isUnionFrom =
    query.from.type === `unionFrom` || query.from.type === `unionAll`

  // Process the FROM clause to get the source stream.
  const {
    // A union has no single source namespace.
    alias: mainSource = ``,
    collectionId: mainCollectionId,
    pipeline: initialPipeline,
    input: mainInput,
    sourceIncludes,
    directIncludes,
    isParentRouted,
  } = processFromClause(
    query.from,
    allInputs,
    collections,
    subscriptions,
    callbacks,
    lazySources,
    optimizableOrderByCollections,
    ignoreWindow,
    cache,
    queryMapping,
    aliasToCollectionId,
    aliasRemapping,
    sourceWhereClauses,
    parentKeyStream,
    // A FROM source inherits the enclosing include's route. Its own query's
    // top-K still runs downstream of the source.
    followsParentWindow,
  )
  // If this is an includes child query, inner-join the raw input with parent keys.
  // This filters the child collection to only rows matching parents in the result set.
  // The inner join happens BEFORE namespace wrapping / WHERE / SELECT / ORDER BY,
  // so the child pipeline only processes rows that match parents.
  let pipeline: NamespacedAndKeyedStream = initialPipeline
  const childCorrelationAlias = childCorrelationField?.path[0]
  const joinsParentDirectly =
    mainInput !== undefined &&
    !isParentRouted &&
    parentKeyStream !== undefined &&
    childCorrelationField !== undefined &&
    childCorrelationAlias === mainSource
  if (joinsParentDirectly) {
    // Join on query equality rather than raw JavaScript identity. Keep the raw
    // child value beside the row so result routing can still expose it.
    const childFieldPath = childCorrelationField.path.slice(1) // remove alias prefix
    const childRekeyed = mainInput.pipe(
      map(([key, row, metadata]: [...InputRow, unknown?]) => {
        const correlationValue = getNestedValue(row, childFieldPath)
        // The row determines its correlation value, so the carrier's identity
        // needs only the key, the row and its metadata.
        return [
          valueIdentity.serializeEquality(correlationValue),
          opaqueCompilerValue([key, row, correlationValue, metadata], valueIdentity,
            [valueIdentity.exact(key), compilerIdentity(row, valueIdentity), sourceMetadataIdentity(metadata as RowMetadata | undefined, valueIdentity)]),
        ] as [string, OpaqueCompilerValue<[unknown, Record<string, unknown>, unknown, unknown?]>]
      }),
    )

    const equalityParentKeys = reduceCompilerOutput(parentKeyStream.pipe(
      map(([correlationValue, parentContext]: [unknown, unknown]) => [
        valueIdentity.serializeEquality(correlationValue), parentContext,
      ] as [string, unknown]),
    ), valueIdentity, getParentContextIdentity,
      (values) => values.map(([value]) => [value, 1]),
    )

    // Inner join: only children whose correlation key exists in parent keys pass through
    const joined = childRekeyed.pipe(joinOperator(equalityParentKeys, `inner`))

    // Extract: [correlationValue, [[childKey, childRow], parentContext]] → [childKey, childRow]
    // Keep routing metadata outside the user-visible row namespace.
    const filteredMainInput = joined.pipe(
      filter(([_correlationValue, [childSide]]: any) => {
        return childSide != null
      }),
      map(([_correlationIdentity, [childSide, parentSide]]: any) => {
        const [childKey, childRow, correlationValue, metadata] = readCompilerValue<[unknown, Record<string, unknown>, unknown, unknown]>(childSide)
        const tagged: any = attachRouteMetadata(
          {
            ...childRow,
            [INCLUDES_PUBLIC_KEY]: childKey,
          },
          correlationValue,
          parentSide,
        )
        deriveCompilerValue(tagged,
          [compilerIdentity(childRow, valueIdentity), valueIdentity.exact(correlationValue), getParentContextIdentity(parentSide)], valueIdentity, childRow)
        const effectiveKey =
          parentSide != null
            ? serializeValue([
                valueIdentity.equality(childKey),
                getParentContextIdentity(parentSide),
              ])
            : childKey
        return [effectiveKey, tagged, metadata] as unknown as InputRow
      }),
    )

    pipeline = wrapInputWithAlias(filteredMainInput, mainSource, true, valueIdentity)
  } else if (parentKeyStream && !isParentRouted) {
    // QueryRefs, unions, and joined-source correlations need the route before
    // source-local joins, filters, grouping, ordering, or windows run.
    pipeline = parameterizeByParentRoutes(
      initialPipeline,
      parentKeyStream,
      valueIdentity,
    )
  }

  // Process JOIN clauses if they exist
  if (query.join) {
    pipeline = processJoins(
      pipeline,
      query.join,
      mainCollectionId,
      mainSource,
      allInputs,
      queryMapping,
      collections,
      callbacks,
      lazySources,
      rawQuery,
      query.from,
      (subquery, parentRoutes) =>
        compileQueryInternal(
          [
            subquery,
            allInputs,
            collections,
            subscriptions,
            callbacks,
            lazySources,
            optimizableOrderByCollections,
            ignoreWindow,
            cache,
            queryMapping,
            parentRoutes,
          ],
          true,
          parentRoutes ? followsParentWindow : undefined,
        ),
      aliasToCollectionId,
      aliasRemapping,
      sourceWhereClauses,
      joinsParentDirectly,
      valueIdentity,
      sourceIncludes,
      parentKeyStream,
    )
  }

  // A RIGHT or FULL join can add a row without the main source after that
  // source was filtered by parent keys. Check the correlation again once the
  // joined row is visible; a missing main-side correlation cannot join a route.
  const canLoseMainSide = query.join?.some(
    ({ type }) => type === `right` || type === `full`,
  )
  if (
    parentKeyStream &&
    childCorrelationField &&
    (!joinsParentDirectly || canLoseMainSide)
  ) {
    const compiledChildCorrelation = compileExpression(childCorrelationField)
    pipeline = pipeline.pipe(
      filter(([, row]) =>
        correlationValuesEqual(
          compiledChildCorrelation(row),
          getNamespacedRouteMetadata(row, mainSource)?.correlationKey,
        ),
      ),
    ) as NamespacedAndKeyedStream
  }

  // Process the WHERE clause if it exists
  if (query.where) {
    // Apply each WHERE condition as a filter (they are ANDed together)
    for (const where of query.where) {
      const whereExpression = getWhereExpression(where)
      const compiledWhere = compileExpression(whereExpression)
      pipeline = pipeline.pipe(
        filter(([_key, namespacedRow]) => {
          return toBooleanPredicate(compiledWhere(namespacedRow))
        }),
      )
    }
  }

  // Process functional WHERE clauses if they exist
  if (query.fnWhere) {
    for (const fnWhere of query.fnWhere) {
      pipeline = retainFunctionalOutput(pipeline, (namespacedRow) => {
        const callbackRow = stripInternalCallbackMetadata(
          namespacedRow, valueIdentity,
        ) as NamespacedRow
        return toBooleanPredicate(fnWhere(callbackRow)) ? [namespacedRow] : []
      }, valueIdentity)
    }
  }

  // Extract includes after WHERE so their parent routes use filtered rows.
  // processSelect compiles IncludesSubquery values to null placeholders; the
  // materialization graph fills those fields without rewriting the authored IR.
  const inputIncludes = [
    ...directIncludes,
    ...sourceIncludes.map(({ include }) => include),
  ]
  const materializeSelectInput = !!query.fnSelect && inputIncludes.length > 0
  let includesResults: Array<IncludesCompilationResult> = !query.select
    ? [...directIncludes]
    : []
  let includesRoutingFns: Array<{
    fieldName: string
    getRouting: (nsRow: any) => IncludeRouting
  }> = []
  // Includes inherited from a source or a QueryRef route by the tag their
  // compiled rows already carry, at each path the select projects them to.
  const inheritedIncludes = [
    ...sourceIncludes.map(({ sourceAlias, include }) => ({
      include,
      paths:
        query.select != null
          ? findProjectedIncludePaths(query.select, [
              sourceAlias,
              ...include.resultPath,
            ])
          : [{ path: [sourceAlias, ...include.resultPath], guards: [] }],
      route: (nsRow: NamespacedRow) =>
        (
          getSourceRouting(nsRow, sourceAlias) as
            Record<string, any> | undefined
        )?.[include.fieldName],
    })),
    ...(query.select ? directIncludes : []).map((include) => ({
      include,
      paths: findProjectedIncludePaths(query.select!, include.resultPath),
      route: (nsRow: NamespacedRow) => readRouteTag(nsRow, include.fieldName),
    })),
  ]
  for (const { include, paths, route } of inheritedIncludes) {
    for (const { path: resultPath, guards } of paths) {
      const fieldName = getUniqueIncludesRoutingKey(
        resultPath.join(`.`),
        includesRoutingFns,
      )
      includesResults.push({ ...include, fieldName, resultPath })
      includesRoutingFns.push({
        fieldName,
        getRouting: compileGuardedRouting(guards, route),
      })
    }
  }
  // One walker finds aggregates; the aggregate it finds carries the grouping
  // compiler.
  const selectAggregate = findAggregate(query.select)
  const selectHasAggregates = selectAggregate !== undefined
  const grouped = (query.groupBy?.length ?? 0) > 0
  // A windowed query's or a findOne's includes compile after its top-K and
  // route only from the rows it shows (law 12); others compile here.
  const hasOrderBy = (query.orderBy?.length ?? 0) > 0
  const parentHasTopK = hasOrderBy || !!query.singleResult
  // A recursive include inherits its parent's route, even if the include
  // materializes a Collection with its own top-K.
  const followsWindow =
    followsParentWindow ?? (isCollectionRoot && parentHasTopK)
  const deferredIncludes: Array<(windowRows: WindowRows) => void> = []
  if (query.select) {
    const includesEntries = extractIncludesFromSelect(query.select)
    // A nested include has one Collection per row, not one value per group,
    // so it cannot sit in a grouped or aggregate select.
    if (includesEntries.length > 0 && (grouped || selectHasAggregates))
      throw new NonAggregateExpressionNotInGroupByError(
        includesEntries[0]!.path.join(`.`),
      )
    for (const { key, path, subquery, guards } of includesEntries) {
      // Query IR built by hand must carry the runtime its include needs.
      const runtime = subquery.runtime as Partial<IncludesRuntime> | undefined
      if (typeof runtime?.materializeCompilation !== `function`)
        throw new IncludeOperatorRequiredError(key)
      const fieldName = getUniqueIncludesRoutingKey(key, includesRoutingFns)
      // Branch parent pipeline: map to [correlationValue, parentContext]
      // When parentProjection exists, project referenced parent fields; otherwise null (zero overhead)
      const compiledCorrelation = compileExpression(subquery.correlationField)
      const compiledProjections: Array<CompiledParentProjection> =
        subquery.parentProjection?.map((ref) => ({
          alias: ref.path[0]!,
          field: ref.path.slice(1),
          bindingKey: ref.bindingId
            ? JSON.stringify([ref.bindingId, ref.path.slice(1)])
            : undefined,
          compiled: compileExpression(ref),
        })) ?? []
      // One routing function serves both the parent-key branch and the
      // INCLUDES_ROUTING tag on $selected.
      const getRouting = compileGuardedRouting(guards, (nsRow) => ({
        active: true,
        correlationKey: compiledCorrelation(nsRow),
        parentContext:
          compiledProjections.length > 0
            ? projectParentContext(nsRow, compiledProjections, valueIdentity)
            : null,
      }))
      const compileInclude = (windowRows?: WindowRows) => {
        // A top-K result row carries the route its select tagged; reading it
        // keeps the routes identical to the rows the query publishes.
        const routes = windowRows
          ? windowRows.pipe(map(([, [row]]) => windowRoute(row, fieldName)))
          : pipeline.pipe(map(([, row]) => getRouting(row)))
        // Deduplicate: when multiple parents share the same correlation key (and
        // parentContext), clamp multiplicity to 1 so the inner join doesn't
        // produce duplicate child entries that cause incorrect deletions.
        let parentKeys = reduceCompilerOutput(routes.pipe(
          filter((routing: IncludeRouting) => routing.active),
          map((routing) => [routing.correlationKey, routing.parentContext] as [unknown, unknown]),
        ), valueIdentity, getParentContextIdentity,
          (values) => values.map(([value]) => [value, 1]),
        ) as KeyedStream

        // --- Includes lazy loading (mirrors join lazy loading in joins.ts) ---
        // Resolve the child correlation field to concrete collection targets so
        // subquery and union child sources can load by branch when it is safe.
        const lazyTargets = getLazyLoadTargets(
          subquery.query,
          subquery.query.from,
          subquery.childCorrelationField,
        )

        // All targets consume the same current correlation set. Keep one
        // demand adapter, including route updates that retain that set: a
        // failed acquisition still needs retry when its context changes.
        const staticKeys = getStaticDemandKeys(
          rawQuery,
          subquery.correlationField,
        )
        const initialKeys =
          !ancestorHasTopK &&
          (!windowRows ||
            (query.singleResult &&
              query.offset === undefined &&
              (query.limit ?? 1) > 0 &&
              staticKeys.size === 1))
            ? staticKeys
            : new Set<unknown>()
        const demandPlans = lazyTargets.map((target) => {
          lazySources.add(target.sourceId)
          ensureIndexForField(target.path, target.collection)
          return registerLazyDemandPlan(
            callbacks,
            target,
            initialKeys,
            followsWindow,
          )
        })
        const demandWeights = new Map<
          string,
          { key: unknown; weight: number }
        >()
        parentKeys = parentKeys.pipe(
          tap((data: MultiSet<InputRow>) => {
            for (const [[candidate], weight] of data.getInner()) {
              if (candidate == null) continue
              const encoded = valueIdentity.serializeEquality(candidate)
              const nextWeight =
                (demandWeights.get(encoded)?.weight ?? 0) + weight
              if (nextWeight === 0) demandWeights.delete(encoded)
              else
                demandWeights.set(encoded, {
                  key: candidate,
                  weight: nextWeight,
                })
            }
            const keys = new Set(
              [...demandWeights.values()].map(
                ({ key: candidate }) => candidate,
              ),
            )
            for (let index = 0; index < lazyTargets.length; index++) {
              callbacks[lazyTargets[index]!.sourceId]!.setDemand?.(
                demandPlans[index]!,
                keys,
              )
            }
          }),
        )

        // If parent filters exist, append them to the child query's WHERE
        const childQuery = subquery.parentFilters
          ? {
              ...subquery.query,
              where: [
                ...(subquery.query.where || []),
                ...subquery.parentFilters,
              ],
            }
          : subquery.query

        // Recursively compile child query WITH the parent key stream
        const childResult = compileQueryInternal(
          [
            childQuery,
            allInputs,
            collections,
            subscriptions,
            callbacks,
            lazySources,
            optimizableOrderByCollections,
            ignoreWindow,
            cache,
            queryMapping,
            parentKeys,
            subquery.childCorrelationField,
            ancestorHasTopK || parentHasTopK,
          ],
          true,
          followsWindow,
          subquery.materialization === `collection`,
        )

        // Each include retains its own compilation result and lexical aliases.
        // Copying them into this scope would let a child shadow a source used by
        // the enclosing query's lazy join.
        for (const [alias, whereClause] of childResult.sourceWhereClauses) {
          sourceWhereClauses.set(alias, whereClause)
        }

        includesResults.push({
          fieldName,
          resultPath: path,
          hasOrderBy: (subquery.query.orderBy?.length ?? 0) > 0,
          childCompilationResult: childResult,
          materialization: subquery.materialization,
          scalarField: subquery.scalarField,
          runtime: subquery.runtime,
        })
      }
      if (parentHasTopK) deferredIncludes.push(compileInclude)
      else compileInclude()

      includesRoutingFns.push({ fieldName, getRouting })
    }
  }

  if (
    query.distinct &&
    !query.fnSelect &&
    !query.select &&
    query.from.type !== `unionAll`
  ) {
    throw new DistinctRequiresSelectError()
  }

  if (query.fnSelect && grouped) {
    throw new FnSelectWithGroupByError()
  }

  const routingFns = includesRoutingFns
  const getRowIncludesRouting = (row: NamespacedRow) =>
    Object.fromEntries(
      routingFns.map(({ fieldName, getRouting }) => [
        fieldName,
        getRouting(row),
      ]),
    )
  if (materializeSelectInput) {
    if (!inputIncludes.every(isInlineInclude)) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `fn.select() cannot consume Collection-valued includes. Use toArray() or materialize() in the upstream select(), or use an expression select() to keep live Collections.`
          : codedMessage(128),
      )
    }
    // Input paths belong before the callback: its arbitrary output may rename
    // or discard them. Inline values need no public Collection boundary.
    const inputPipeline = pipeline.pipe(
      map(
        ([key, row]: [
          unknown,
          NamespacedRow & { [INCLUDES_ROUTING]?: object },
        ]) => [
          key,
          [
            {
              ...row,
              [INCLUDES_ROUTING]: {
                ...row[INCLUDES_ROUTING],
                ...getRowIncludesRouting(row),
              },
            },
            undefined,
          ],
        ],
      ),
    ) as ResultStream
    const materializedInput =
      includesResults[0]!.runtime.materializeCompilation({
        pipeline: inputPipeline,
        includes: includesResults,
        valueIdentity,
      })
    const resolveInput = materializedInput.resolve
    pipeline = materializedInput.pipeline.pipe(
      map(([key, [value]]) => {
        // Resolution cleans public values, while this internal namespace must
        // keep its route and genuine source attribution through the callback.
        const resolved = resolveInput
          ? resolveInput(value, (leaf) => leaf)
          : value
        // The namespace is scratch for this stage; never edit a graph value.
        const row = { ...resolved } as NamespacedRow &
          Record<PropertyKey, unknown>
        restoreInternalRouteMetadata(row, value)
        delete row[INCLUDES_ROUTING]
        deriveCompilerValue(row, valueIdentity.exact(value), valueIdentity)
        return [key, row]
      }),
    ) as NamespacedAndKeyedStream
    includesResults = []
    includesRoutingFns = []
  }

  const sourceBindings = new Map(
    getAllSources(query).map((source) => [source.alias, source.bindingId]),
  )
  const sourceAliases = [...sourceBindings.keys()]
  const unionRows = query.from.type === `unionAll`
  // A bound source and the unbound SELECT result can share this spelling.
  // Preserve only the colliding source; ordinary aliases need no extra slot.
  if (
    sourceBindings.has(`$selected`) ||
    (unionRows &&
      query.orderBy?.some(({ expression }) =>
        collectPropRefs(expression).some(readsAuthoredSelected),
      ))
  )
    pipeline = pipeline.pipe(
      map(([key, row]) => [
        key,
        deriveCompilerValue({ ...row, [SELECTED_SOURCE_VALUE]: row.$selected }, compilerIdentity(row, valueIdentity), valueIdentity),
      ]),
    )
  // Process the SELECT clause early - always create $selected
  // This eliminates duplication and allows for DISTINCT implementation
  if (query.fnSelect) {
    // Handle functional select - apply the function to transform the row
    pipeline = retainFunctionalOutput(pipeline, (namespacedRow) => {
      const callbackRow = stripInternalCallbackMetadata(
        namespacedRow, valueIdentity,
      ) as NamespacedRow
      const selectResults = query.fnSelect!(callbackRow)
      validateFnSelectResult(selectResults)
      return [deriveCompilerValue({ ...namespacedRow, $selected: selectResults },
        [compilerIdentity(namespacedRow, valueIdentity), valueIdentity.exact(selectResults)], valueIdentity)]
    }, valueIdentity)
  } else if (query.select) {
    // An aggregate query computes its select values from each group, so it
    // does not project rows first.
    if (!selectHasAggregates && !grouped)
      pipeline = processSelect(pipeline, query.select, allInputs, valueIdentity)
  } else if (!grouped) {
    // Build the default projection only when grouping does not produce it.
    pipeline = pipeline.pipe(
      map(([key, namespacedRow]) => {
        const routedScalar = getRoutedScalarMetadata(namespacedRow)
        const selectResults =
          isUnionFrom && routedScalar
            ? routedScalar.value
            : !isUnionFrom && !query.join && !query.groupBy
              ? namespacedRow[mainSource]
              : namespacedRow

        return [
          key,
          deriveCompilerValue({ ...namespacedRow, $selected: selectResults },
            compilerIdentity(namespacedRow, valueIdentity), valueIdentity),
        ] as [string, typeof namespacedRow & { $selected: any }]
      }),
    )
  }

  // Tag $selected with routing metadata so the materialization graph can route
  // children without depending on the user's projection.
  if (includesRoutingFns.length > 0) {
    pipeline = pipeline.pipe(
      map(([key, namespacedRow]: any) => {
        const selected = copySelectedRow(namespacedRow.$selected)
        selected[INCLUDES_ROUTING] = getRowIncludesRouting(namespacedRow)
        return [key, deriveCompilerValue({ ...namespacedRow, $selected: selected }, compilerIdentity(namespacedRow, valueIdentity), valueIdentity)]
      }),
    )
  }

  // Process the GROUP BY clause if it exists.
  // When in includes mode (parentKeyStream), pass mainSource so that groupBy
  // preserves route metadata for per-parent aggregation.
  const groupByMainSource = parentKeyStream ? mainSource : undefined
  // A ref reads the query's own rows when it is bound to one of its sources.
  // A ref bound to an ancestor scope can reuse a source alias. After a
  // unionAll, an unbound ref names a field of the union's rows.
  const isSourceRef = (ref: PropRef) => {
    const binding = sourceBindings.get(ref.path[0]!)
    return (
      !isSelectedResultRef(ref) &&
      (binding !== undefined
        ? (ref.bindingId ?? binding) === binding
        : unionRows && ref.bindingId === undefined)
    )
  }
  // An aggregate value or groupKeys brings the grouping compiler. A groupBy,
  // or an aggregate anywhere, needs it; query IR built by hand may lack it.
  // The query compiles every aggregate with the compiler any one brings.
  const aggregate =
    selectAggregate ??
    findAggregate([
      query.having,
      query.orderBy?.map((clause) => clause.expression),
    ])
  const grouping = query.grouping ?? aggregate?.grouping
  if ((grouped || aggregate) && !grouping)
    throw new GroupingOperatorRequiredError()
  // SELECT aggregates without GROUP BY make one implicit group.
  if (grouping && (grouped || selectAggregate)) {
    pipeline = grouping.processGroupBy(
      pipeline,
      query.groupBy ?? [],
      valueIdentity,
      isSourceRef,
      query.having,
      query.select,
      query.fnHaving,
      groupByMainSource,
    )
  }

  // Process the HAVING clause if it exists (only applies after GROUP BY)
  // An aggregate anywhere in SELECT, wrapped or not, makes one implicit group.
  if (query.having && !grouped && !selectHasAggregates) {
    throw new HavingRequiresGroupByError()
  }

  // Process functional HAVING clauses outside of GROUP BY (treat as additional WHERE filters)
  if (query.fnHaving && !grouped) {
    // If there's no GROUP BY but there are fnHaving clauses, apply them as filters
    for (const fnHaving of query.fnHaving) {
      pipeline = retainFunctionalOutput(pipeline, (namespacedRow) => {
        const callbackRow = stripInternalCallbackMetadata(
          namespacedRow, valueIdentity,
        ) as NamespacedRow
        // $selected is compiler-created context at this stage. A flat
        // union's implicit selection can still hold namespace sidecars at
        // its root; remove them without visiting authored payloads.
        const selected = stripInternalCallbackMetadata(
          callbackRow.$selected, valueIdentity,
        ) as Record<string, unknown>
        return fnHaving(
          selected === callbackRow.$selected
            ? callbackRow
            : { ...callbackRow, $selected: selected },
        )
          ? [namespacedRow]
          : []
      }, valueIdentity)
    }
  }

  const getRoutePartition = parentKeyStream
    ? (row: unknown) => {
        // Every row in a parent-routed compilation carries its route.
        const route = getNamespacedRouteMetadata(row, mainSource)!
        const correlation = valueIdentity.equality(route.correlationKey)
        return route.parentContext == null
          ? correlation
          : serializeValue([
              correlation,
              getParentContextIdentity(route.parentContext),
            ])
      }
    : undefined

  // DISTINCT tracks visibility by selected value, so an insert-before-delete
  // replacement with the same key must be normalized first; joined
  // contributors may differ in unselected namespaces, and only the public
  // value and its route/order inputs must be congruent. Ordering already
  // batches each key's retractions before its insertions (topKBatch), and
  // materialized relations reduce by public key, so other queries keep their
  // compiled rows.
  if (!selectHasAggregates && query.distinct) {
    pipeline = canonicalizeSelectedRows(pipeline, query, valueIdentity)
  }

  if (query.distinct) {
    // Each parent sees the distinct values of its own child relation.
    pipeline = pipeline.pipe(
      distinct(([_key, row]) =>
        getRoutePartition
          ? [getRoutePartition(row), row.$selected]
          : row.$selected,
      ),
      map(([key, row]) => [key, deriveCompilerValue({ ...row },
        [`distinct`, valueIdentity.exact(row)], valueIdentity)]),
    )
  }

  const metadataSource = query.select
    ? getWholeRowSourceAliases(query.select)
    : query.from.type === `unionAll`
      ? undefined
      : query.join || isUnionFrom
        ? []
        : [mainSource]
  const finalizeRow = (
    key: unknown,
    row: Record<PropertyKey, any>,
    orderByIndex: string | undefined,
  ) => {
    const selected = row.$selected
    // Grouping supplies a public key even before Collection publication.
    // Authored fields still win at intermediate boundaries, including null.
    const selectedValue =
      !isCollectionRoot &&
      (grouped || selectAggregate) &&
      isPublicContainer(selected) &&
      !(`$key` in selected)
        ? Object.assign(copySelectedRow(selected), { $key: row.$key })
        : selected
    let metadata: RowMetadata | null = null
    if (query.fnSelect) {
      const alias = sourceAliases.find(
        (source) => selectedValue === row[source],
      )
      if (alias !== undefined) metadata = getSourceMetadata(row, alias)
    } else if (metadataSource === undefined) {
      metadata = row[ROW_METADATA] ?? null
    } else {
      for (const alias of metadataSource)
        if (row[alias] != null) metadata = getSourceMetadata(row, alias)
    }
    // A source owns attribution, but a joined occurrence has its own identity.
    // Collection publication supplies its computed or explicitly configured key.
    if (query.join && metadata && `$key` in metadata) {
      metadata = { ...metadata }
      delete metadata.$key
    }
    const publicView = !isCollectionRoot ? compilerPublicValue(selectedValue, valueIdentity) : undefined
    const finalResults = stripInternalRouteMetadata(
      isCollectionRoot
        ? attachVirtualPropsToSelected(selectedValue, metadata)
        : selectedValue,
    )
    const route = parentKeyStream
      ? getNamespacedRouteMetadata(row, mainSource)
      : undefined
    const payload = [
        finalResults,
        orderByIndex,
        route?.correlationKey,
        parentKeyStream ? (route!.parentContext ?? null) : undefined,
        parentKeyStream ? (row[INCLUDES_PUBLIC_KEY] ?? key) : undefined,
        metadata,
    ]
    if (!isCollectionRoot) deriveCompilerValue(payload, valueIdentity.exact(payload), valueIdentity,
      publicView ? publicView.value : stripInternalCallbackMetadata(finalResults, valueIdentity))
    return [key, payload] as unknown as [unknown, [any, string | undefined]]
  }

  // A single-result query must expose only its first row when another query
  // consumes it as a QueryRef, before the outer join or filter runs.
  const resultLimit = query.singleResult
    ? Math.min(query.limit ?? 1, 1)
    : query.limit
  if (
    !hasOrderBy &&
    (query.offset !== undefined ||
      (!query.singleResult && query.limit !== undefined))
  ) {
    throw new LimitOffsetRequireOrderByError()
  }
  let resultPipeline: ResultStream
  let ownWindowFn!: (options: WindowOptions) => void
  if (hasOrderBy || query.singleResult) {
    // When in includes mode with limit/offset, use grouped ordering so that
    // the limit is applied per parent (per correlation key), not globally.
    const includesGroupKeyFn =
      getRoutePartition &&
      (resultLimit !== undefined || query.offset !== undefined)
        ? (_key: unknown, row: unknown) => getRoutePartition(row)
        : undefined

    const ordered = processOrderBy(
      rawQuery,
      pipeline,
      // With no explicit order, top-K breaks ties by the public row key.
      query.orderBy ?? [],
      query.select || {},
      grouping,
      collections[mainCollectionId]!,
      optimizableOrderByCollections,
      (windowFn) => (ownWindowFn = windowFn),
      resultLimit,
      query.offset,
      includesGroupKeyFn,
    )
    for (const compileInclude of deferredIncludes) compileInclude(ordered)
    // Both ordering operators install their window callback synchronously.
    // Publish it only after includes compile, so a failed child leaves no window.
    setWindowFn(ownWindowFn)
    resultPipeline = isCollectionRoot
      ? ordered.pipe(map(([key, [row, orderByIndex]]) => finalizeRow(key, row, orderByIndex))) as ResultStream
      : reduceCompilerOutput(ordered.pipe(map(([key, [row, orderByIndex]]) => [key,
          deriveCompilerValue({ key, row, orderByIndex }, [namespaceIdentity(row, valueIdentity), orderByIndex], valueIdentity),
        ] as [unknown, { key: unknown; row: Record<PropertyKey, unknown>; orderByIndex: string | undefined }])), valueIdentity,
          (value) => compilerIdentity(value, valueIdentity),
          (values) => values.map(([value, weight]) => [finalizeRow(value.key, value.row, value.orderByIndex)[1], weight]),
        ) as ResultStream
  } else {
    resultPipeline = isCollectionRoot
      ? pipeline.pipe(map(([key, row]) => finalizeRow(key, row, undefined))) as ResultStream
      : reduceCompilerOutput(pipeline.pipe(map(([key, row]) => [key,
          deriveCompilerValue({ key, row }, namespaceIdentity(row, valueIdentity), valueIdentity),
        ] as [unknown, { key: unknown; row: Record<PropertyKey, unknown> }])), valueIdentity,
          (value) => compilerIdentity(value, valueIdentity),
          (values) => values.map(([value, weight]) => [finalizeRow(value.key, value.row, undefined)[1], weight]),
        ) as ResultStream
  }

  // Cache by original query and compilation role, preserving independent roots.
  const compilationResult: CompilationResult = {
    collectionId: mainCollectionId,
    pipeline: resultPipeline,
    valueIdentity,
    sourceWhereClauses,
    aliasToCollectionId,
    aliasRemapping,
    includes: includesResults.length > 0 ? includesResults : undefined,
  }
  if (parentKeyStream === undefined) {
    getOrCreate(
      cache,
      rawQuery,
      (): [CompilationResult?, CompilationResult?, CompilationResult?] => [],
    )[cacheSlot] = compilationResult
  }

  return compilationResult
}

function isInlineInclude(include: IncludesCompilationResult): boolean {
  return (
    include.materialization !== `collection` &&
    (include.childCompilationResult.includes ?? []).every(isInlineInclude)
  )
}

function keyWhereClausesBySource(
  query: QueryIR,
  clauses: Map<string, BasicExpression<boolean>>,
): Map<string, BasicExpression<boolean>> {
  const localSources = getAllSources(query).filter(
    (source): source is CollectionRef => source.type === `collectionRef`,
  )
  const localSourceByAlias = new Map(
    localSources.map((source) => [source.alias, source]),
  )
  const result = new Map<string, BasicExpression<boolean>>()
  for (const [key, clause] of clauses) {
    const source = localSourceByAlias.get(key)
    if (source) result.set(source.sourceId, clause)
  }
  return result
}

function bindSourceInputs(
  sources: Array<CollectionRef>,
  inputs: Record<string, KeyedStream>,
): void {
  // Callers may key inputs by alias. Bind them to source identities once;
  // compilation then reads inputs by SourceId only, so a source whose
  // identity was lost fails instead of reading a same-named source.
  for (const source of sources) {
    const input = inputs[source.sourceId] ?? inputs[source.alias]
    if (input) inputs[source.sourceId] = input
  }
}

function canonicalizeSelectedRows(
  pipeline: NamespacedAndKeyedStream,
  query: QueryIR,
  valueIdentity: ValueIdentity,
): NamespacedAndKeyedStream {
  const compiledOrder = (query.orderBy ?? []).map(({ expression }) =>
    compileExpression(expression),
  )
  const signature = (row: any) => {
    // The input key already identifies its containing route. Congruence
    // compares the value (including its enumerable include routes) and order.
    return {
      value: row.$selected,
      order: compiledOrder.map((evaluate) => evaluate(row)),
    }
  }

  return reduceCompilerOutput(pipeline, valueIdentity,
    (row) => namespaceIdentity(row, valueIdentity),
    (values) => {
      const totalMultiplicity = values.reduce(
        (total, [, multiplicity]) => total + multiplicity,
        0,
      )
      if (totalMultiplicity < 0) {
        throw new Error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `Query row has negative multiplicity`
            : codedMessage(129),
        )
      }

      if (totalMultiplicity === 0) return []
      // Legal relation states retain nonnegative support per contribution.
      // D2's index drops zero support, so every retained contributor is positive.
      const visible = values[0]![0]
      const visibleSignature = signature(visible)

      for (const [candidate] of values) {
        if (!deepEquals(visibleSignature, signature(candidate))) {
          throw new Error(
            devBuild() && process.env.NODE_ENV !== `production`
              ? `Query contributors with the same row key are not congruent`
              : codedMessage(131),
          )
        }
      }

      return [[visible, 1]]
    },
  ) as NamespacedAndKeyedStream
}

/** Validate each lexical scope before optimization changes the plan. */
function validateExpressionBindings(
  expression: BasicExpression | Aggregate,
  availableBindings: ReadonlySet<string>,
): void {
  for (const ref of collectPropRefs(expression)) {
    if (ref.bindingId !== undefined && !availableBindings.has(ref.bindingId)) {
      throw new QueryCompilationError(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Query reference "${ref.path.join(`.`)}" is out of scope. Use a source from this query or a containing query.`
          : codedMessage(238, { path: ref.path }),
      )
    }
  }
}

function validateSelectBindings(
  value: unknown,
  availableBindings: ReadonlySet<string>,
): void {
  if (value instanceof IncludesSubquery) return
  if (isBasicOrAggregateExpression(value)) {
    validateExpressionBindings(value, availableBindings)
  } else if (value instanceof ConditionalSelect) {
    for (const branch of value.branches) {
      validateExpressionBindings(branch.condition, availableBindings)
      validateSelectBindings(branch.value, availableBindings)
    }
    if (value.defaultValue !== undefined) {
      validateSelectBindings(value.defaultValue, availableBindings)
    }
  } else if (isNestedSelectObject(value)) {
    for (const nested of Object.values(value)) {
      validateSelectBindings(nested, availableBindings)
    }
  }
}

function validateQueryStructure(
  query: QueryIR,
  ancestorBindings: ReadonlySet<string> = new Set(),
): void {
  // One scope cannot name two sources alike.
  const levelAliases = getAllSources(query).map((source) => source.alias)
  for (const [index, alias] of levelAliases.entries()) {
    if (levelAliases.indexOf(alias) !== index) {
      throw new QueryCompilationError(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Query uses alias "${alias}" more than once. Give each source in one query a distinct alias.`
          : codedMessage(211, { alias }),
      )
    }
  }

  const availableBindings = new Set(ancestorBindings)

  // A FROM subquery sees ancestors, but not its own enclosing source
  // declaration. Union branches do not expose their sources to one another.
  if (query.from.type === `unionAll`) {
    for (const branch of query.from.queries) {
      validateQueryStructure(branch, ancestorBindings)
    }
  } else {
    for (const source of getFromSources(query.from)) {
      if (source.type === `queryRef`) {
        validateQueryStructure(source.query, ancestorBindings)
      }
      availableBindings.add(source.bindingId)
    }
  }

  // Each join may read sources declared before it and its joined source.
  // A binding captured from an unrelated query is not an ancestor, even if
  // that query happened to use the same alias text.
  if (query.join) {
    for (const joinClause of query.join) {
      if (joinClause.from.type === `queryRef`) {
        validateQueryStructure(joinClause.from.query, ancestorBindings)
      }
      const joinBindings = new Set(availableBindings)
      joinBindings.add(joinClause.from.bindingId)
      validateExpressionBindings(joinClause.on, joinBindings)
      availableBindings.add(joinClause.from.bindingId)
    }
  }

  for (const where of query.where ?? []) {
    validateExpressionBindings(getWhereExpression(where), availableBindings)
  }
  for (const expression of query.groupBy ?? []) {
    validateExpressionBindings(expression, availableBindings)
  }
  for (const having of query.having ?? []) {
    validateExpressionBindings(getHavingExpression(having), availableBindings)
  }
  for (const { expression } of query.orderBy ?? []) {
    validateExpressionBindings(expression, availableBindings)
  }
  if (query.select) {
    validateSelectBindings(query.select, availableBindings)
    for (const { subquery } of extractIncludesFromSelect(query.select)) {
      validateExpressionBindings(subquery.correlationField, availableBindings)
      const childBindings = new Set(availableBindings)
      for (const source of getAllSources(subquery.query)) {
        childBindings.add(source.bindingId)
      }
      validateExpressionBindings(subquery.childCorrelationField, childBindings)
      for (const where of subquery.parentFilters ?? []) {
        validateExpressionBindings(getWhereExpression(where), childBindings)
      }
      validateQueryStructure(subquery.query, availableBindings)
      const projected = new Set(
        (subquery.parentProjection ?? []).map((ref) =>
          JSON.stringify([ref.bindingId, ref.path]),
        ),
      )
      const required = [
        ...collectExternalRefsFromQuery(subquery.query),
        ...(subquery.parentFilters ?? []).flatMap((where) =>
          collectPropRefs(getWhereExpression(where)),
        ),
      ]
      for (const ref of required) {
        if (
          ref.bindingId !== undefined &&
          availableBindings.has(ref.bindingId) &&
          !projected.has(JSON.stringify([ref.bindingId, ref.path]))
        ) {
          throw new QueryCompilationError(
            devBuild() && process.env.NODE_ENV !== `production`
              ? `Include query is missing a captured parent projection for "${ref.path.join(`.`)}".`
              : codedMessage(239, { path: ref.path }),
          )
        }
      }
    }
  }
}

/**
 * Processes the FROM clause, handling direct collection references and subqueries.
 * Populates `aliasToCollectionId` and `aliasRemapping` for per-alias subscription tracking.
 */
function processFromClause(
  from: From,
  allInputs: Record<string, KeyedStream>,
  collections: Record<string, Collection>,
  subscriptions: Record<string, CollectionSubscription>,
  callbacks: Record<string, LazyCollectionCallbacks>,
  lazySources: Set<string>,
  optimizableOrderByCollections: Record<string, OrderByOptimizationInfo>,
  setWindowFn: (windowFn: (options: WindowOptions) => void) => void,
  cache: QueryCache,
  queryMapping: QueryMapping,
  aliasToCollectionId: Record<string, string>,
  aliasRemapping: Record<string, string>,
  sourceWhereClauses: Map<string, BasicExpression<boolean>>,
  parentKeyStream?: KeyedStream,
  followsParentWindow?: boolean,
): {
  alias?: string
  pipeline: NamespacedAndKeyedStream
  collectionId: string
  // Only a direct source can take the direct parent-correlation join above.
  // Union branches already contribute through their combined pipeline.
  input?: KeyedStream
  sourceIncludes: Array<SourceInclude>
  directIncludes: Array<IncludesCompilationResult>
  isParentRouted: boolean
} {
  const valueIdentity = getCompilationValueIdentity(cache)
  if (from.type === `unionAll`) {
    return processUnionAll(
      from,
      allInputs,
      collections,
      subscriptions,
      callbacks,
      lazySources,
      optimizableOrderByCollections,
      setWindowFn,
      cache,
      queryMapping,
      aliasToCollectionId,
      aliasRemapping,
      sourceWhereClauses,
      parentKeyStream,
      followsParentWindow,
    )
  }

  const compileSource = (source: CollectionSourceRef | QueryRef) => {
    const result = processSource(
      source,
      allInputs,
      queryMapping,
      (subquery, parentRoutes) =>
        compileQueryInternal(
          [
            subquery,
            allInputs,
            collections,
            subscriptions,
            callbacks,
            lazySources,
            optimizableOrderByCollections,
            setWindowFn,
            cache,
            queryMapping,
            parentRoutes,
          ],
          true,
          followsParentWindow,
        ),
      aliasToCollectionId,
      aliasRemapping,
      sourceWhereClauses,
      valueIdentity,
      `from`,
      parentKeyStream,
    )
    return {
      ...result,
      sourceIncludes:
        result.includes?.map((include) => ({
          sourceAlias: source.alias,
          include,
        })) ?? [],
      isParentRouted:
        source.type === `queryRef` && parentKeyStream !== undefined,
    }
  }

  if (from.type !== `unionFrom`) {
    const { alias, input, collectionId, sourceIncludes, isParentRouted } =
      compileSource(from)

    return {
      alias,
      pipeline: wrapInputWithAlias(input, alias, from.type === `queryRef`, valueIdentity),
      collectionId,
      input,
      sourceIncludes,
      directIncludes: [],
      isParentRouted,
    }
  }

  if (from.sources.length === 0) {
    throw new UnsupportedFromTypeError(`empty unionFrom`)
  }

  const sourceIncludes: Array<SourceInclude> = []
  let pipeline: NamespacedAndKeyedStream | undefined
  let mainCollectionId = ``

  for (const source of from.sources) {
    const {
      alias,
      input,
      collectionId,
      sourceIncludes: childSourceIncludes,
      isParentRouted,
    } = compileSource(source)

    sourceIncludes.push(...childSourceIncludes)

    const namespaced = wrapInputWithAlias(
      input,
      alias,
      source.type === `queryRef`,
      valueIdentity,
    )
    const routedBranch =
      parentKeyStream && !isParentRouted
        ? parameterizeByParentRoutes(namespaced, parentKeyStream, valueIdentity)
        : namespaced
    const branch = routedBranch.pipe(
      map(([key, row]) => {
        const branchKey = `${alias}:${encodeKeyForUnionBranch(key)}`
        const publicKey =
          (row as Record<PropertyKey, unknown>)[INCLUDES_PUBLIC_KEY] ?? key
        const branchPublicKey = `${alias}:${encodeKeyForUnionBranch(publicKey)}`
        const branchRow = parentKeyStream
          ? {
              ...row,
              [INCLUDES_PUBLIC_KEY]: branchPublicKey,
            }
          : row
        // Inactive local aliases still shadow an ancestor of the same name.
        // Captured references keep their binding in the separate route context.
        for (const sibling of from.sources) {
          if (sibling.alias !== alias) delete branchRow[sibling.alias]
        }
        // The copy keeps its row's identity. The branch key and public key
        // both follow from this record's key, and every re-keying operator
        // keeps that key beside the value, so the identity needs neither.
        if (branchRow !== row) deriveCompilerValue(branchRow,
          compilerIdentity(row, valueIdentity), valueIdentity)
        return [branchKey, branchRow] as [string, typeof row]
      }),
    )

    if (pipeline) {
      pipeline = pipeline.pipe(concatOperator(branch))
    } else {
      pipeline = branch
      mainCollectionId = collectionId
    }
  }

  return {
    pipeline: pipeline!,
    collectionId: mainCollectionId,
    sourceIncludes,
    directIncludes: [],
    isParentRouted: parentKeyStream !== undefined,
  }
}

function processUnionAll(
  from: UnionAll,
  allInputs: Record<string, KeyedStream>,
  collections: Record<string, Collection>,
  subscriptions: Record<string, CollectionSubscription>,
  callbacks: Record<string, LazyCollectionCallbacks>,
  lazySources: Set<string>,
  optimizableOrderByCollections: Record<string, OrderByOptimizationInfo>,
  setWindowFn: (windowFn: (options: WindowOptions) => void) => void,
  cache: QueryCache,
  queryMapping: QueryMapping,
  aliasToCollectionId: Record<string, string>,
  aliasRemapping: Record<string, string>,
  sourceWhereClauses: Map<string, BasicExpression<boolean>>,
  parentKeyStream?: KeyedStream,
  followsParentWindow?: boolean,
): {
  pipeline: NamespacedAndKeyedStream
  collectionId: string
  sourceIncludes: Array<SourceInclude>
  directIncludes: Array<IncludesCompilationResult>
  isParentRouted: boolean
} {
  if (from.queries.length === 0) {
    throw new UnsupportedFromTypeError(`empty unionAll`)
  }

  const valueIdentity = getCompilationValueIdentity(cache)
  const sourceIncludes: Array<SourceInclude> = []
  const directIncludes: Array<IncludesCompilationResult> = []
  let pipeline: NamespacedAndKeyedStream | undefined
  let mainCollectionId = ``
  const branchAliases = new Set<string>()

  for (let index = 0; index < from.queries.length; index++) {
    const branch = from.queries[index]!
    for (const source of getAllSources(branch)) {
      if (branchAliases.has(source.alias)) {
        throw new Error(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `Duplicate source alias "${source.alias}" in unionAll query branches. ` +
                `Use distinct aliases in each branch before passing them to unionAll().`
            : codedMessage(132, { alias: source.alias }),
        )
      }
      branchAliases.add(source.alias)
    }
    const branchResult = compileQueryInternal(
      [
        branch,
        allInputs,
        collections,
        subscriptions,
        callbacks,
        lazySources,
        optimizableOrderByCollections,
        setWindowFn,
        cache,
        queryMapping,
        parentKeyStream,
        undefined,
      ],
      true,
      followsParentWindow,
    )

    if (!mainCollectionId) {
      mainCollectionId = branchResult.collectionId
    }
    Object.assign(aliasToCollectionId, branchResult.aliasToCollectionId)
    Object.assign(aliasRemapping, branchResult.aliasRemapping)
    const branchIncludes = branchResult.includes
    const branchPrefix = `${index}:`
    // Branches can export the same field path. Give each branch's route its
    // own key before the union combines their rows.
    branchIncludes?.forEach((include) => {
      directIncludes.push({
        ...include,
        fieldName: branchPrefix + include.fieldName,
      })
    })
    for (const [alias, where] of branchResult.sourceWhereClauses) {
      sourceWhereClauses.set(alias, where)
    }

    const branchPipeline = branchResult.pipeline.pipe(
      map((data: any) => {
        const [
          key,
          payload,
        ] = data
        const [row, _order, correlationKey, parentContext, publicKey, metadata] = payload
        const producerIdentity = [branchPrefix, valueIdentity.exact(payload)]
        // Metadata belongs to a compiler copy, not an authored shared row.
        const branchKey = branchPrefix + encodeKeyForUnionBranch(key)
        const branchPublicKey =
          branchPrefix + encodeKeyForUnionBranch(publicKey ?? key)
        let routedRow = parentKeyStream
          ? attachRouteMetadataToResult(
              row,
              correlationKey,
              parentContext,
              branchPublicKey,
            )
          : row
        if (
          isPublicContainer(routedRow) &&
          (metadata != null || branchIncludes)
        ) {
          const selected = copySelectedRow(routedRow)
          selected[ROW_METADATA] = metadata
          if (branchIncludes)
            selected[INCLUDES_ROUTING] = Object.fromEntries(
              branchIncludes.map(({ fieldName }) => [
                branchPrefix + fieldName,
                readRouteTag(routedRow, fieldName),
              ]),
            )
          routedRow = selected
        }
        if (routedRow !== row && routedRow !== null && typeof routedRow === `object`) {
          const clean = compilerPublicValue(payload, valueIdentity)
          deriveCompilerValue(routedRow, producerIdentity, valueIdentity,
            clean ? clean.value : row)
        }
        return [branchKey, routedRow] as [string, Record<string, any>]
      }),
    )

    pipeline = pipeline
      ? pipeline.pipe(concatOperator(branchPipeline))
      : branchPipeline
  }

  return {
    pipeline: pipeline!,
    collectionId: mainCollectionId,
    sourceIncludes,
    directIncludes,
    isParentRouted: parentKeyStream !== undefined,
  }
}

function wrapInputWithAlias(
  input: KeyedStream,
  alias: string,
  hasInternalState: boolean,
  valueIdentity: ValueIdentity,
): NamespacedAndKeyedStream {
  return input.pipe(
    map(([key, row, metadata]: [...InputRow, unknown?]) => [
      key,
      wrapInputRow(
        alias,
        row,
        metadata as RowMetadata | null | undefined,
        hasInternalState,
        valueIdentity,
      ),
    ]),
  )
}

function encodeKeyForUnionBranch(key: unknown): string {
  const type = typeof key
  const value =
    type === `string` || type === `number` || type === `bigint`
      ? String(key)
      : JSON.stringify(key)
  return `${type}:${value}`
}

// A nullish spread contributes no properties. Keep source order so the last
// present whole-row spread supplies metadata, just as it supplies row fields.
function getWholeRowSourceAliases(select: unknown): Array<string> {
  if (select instanceof PropRef && select.path.length === 1)
    return [select.path[0]!]
  if (!isPlainObject(select)) return []
  return Object.entries(select).flatMap(([name, value]) =>
    name.startsWith(`__SPREAD_SENTINEL__`) &&
    value instanceof PropRef &&
    value.path.length === 1
      ? [value.path[0]!]
      : [],
  )
}

function copySelectedRow(
  selected: Record<PropertyKey, any>,
): Record<PropertyKey, any> {
  return Array.isArray(selected) ? [...selected] : { ...selected }
}

function attachVirtualPropsToSelected(
  selected: unknown,
  metadata: RowMetadata | null,
): unknown {
  if (!isPublicContainer(selected)) return selected
  const selectedRecord = selected as Record<PropertyKey, unknown>
  let result = selectedRecord
  for (const prop of VIRTUAL_PROP_NAMES) {
    const present = metadata !== null && prop in metadata
    if (
      present
        ? prop in selectedRecord && selectedRecord[prop] === metadata[prop]
        : !(prop in selectedRecord)
    )
      continue
    if (result === selectedRecord) result = copySelectedRow(selectedRecord)
    if (present) result[prop] = metadata[prop]
    else delete result[prop]
  }
  return result
}

/**
 * Recursively records the user-defined origin of optimized subqueries.
 * Compilation still consumes the optimized query; the mapping is lineage used
 * to distinguish user-defined subqueries from optimizer-created wrappers.
 */
function mapNestedQueries(
  optimizedQuery: QueryIR,
  originalQuery: QueryIR,
  queryMapping: QueryMapping,
): void {
  mapNestedFromQueries(optimizedQuery.from, originalQuery.from, queryMapping)

  // Map JOIN clauses if they exist
  if (optimizedQuery.join && originalQuery.join) {
    for (
      let i = 0;
      i < optimizedQuery.join.length && i < originalQuery.join.length;
      i++
    ) {
      mapNestedFromQueries(
        optimizedQuery.join[i]!.from,
        originalQuery.join[i]!.from,
        queryMapping,
      )
    }
  }
}

function getAllSources(query: QueryIR): Array<CollectionSourceRef | QueryRef> {
  return [
    ...getFromSources(query.from),
    ...(query.join?.map((join) => join.from) ?? []),
  ]
}

function findProjectedIncludePaths(
  select: Record<string, any>,
  targetPath: Array<string>,
): Array<ProjectedSourceIncludePath> {
  const resultPaths: Array<ProjectedSourceIncludePath> = []

  const visitSelectObject = (
    obj: Record<string, any>,
    prefix: Array<string>,
    guards: Array<ConditionalSelectGuard>,
  ) => {
    for (const [key, value] of Object.entries(obj)) {
      if (key.startsWith(`__SPREAD_SENTINEL__`)) {
        visitSpreadSentinel(key, value, prefix, guards)
        continue
      }
      visitSelectValue(value, [...prefix, key], guards)
    }
  }

  const visitSpreadSentinel = (
    key: string,
    value: any,
    path: Array<string>,
    guards: Array<ConditionalSelectGuard>,
  ) => {
    const rest = key.slice(`__SPREAD_SENTINEL__`.length)
    const splitIndex = rest.lastIndexOf(`__`)
    const pathStr = splitIndex >= 0 ? rest.slice(0, splitIndex) : rest
    const isRefExpr =
      value &&
      typeof value === `object` &&
      `type` in value &&
      value.type === `ref`
    const sourcePath = isRefExpr
      ? (value as PropRef).path
      : pathStr.split(`.`).filter(Boolean)

    if (pathStartsWith(targetPath, sourcePath)) {
      resultPaths.push({
        path: [...path, ...targetPath.slice(sourcePath.length)],
        guards,
      })
    }
  }

  const visitSelectValue = (
    value: any,
    path: Array<string>,
    guards: Array<ConditionalSelectGuard>,
  ) => {
    if (value instanceof PropRef && pathStartsWith(targetPath, value.path)) {
      resultPaths.push({
        path: [...path, ...targetPath.slice(value.path.length)],
        guards,
      })
      return
    }

    if (value instanceof ConditionalSelect) {
      visitConditionalSelect(value, guards, (child, childGuards) =>
        visitSelectValue(child, path, childGuards),
      )
      return
    }

    if (isNestedSelectObject(value)) {
      visitSelectObject(value, path, guards)
    }
  }

  visitSelectObject(select, [], [])
  return resultPaths
}

function pathStartsWith(path: Array<string>, prefix: Array<string>): boolean {
  return (
    prefix.length <= path.length && prefix.every((part, i) => path[i] === part)
  )
}

function mapNestedFromQueries(
  optimizedFrom: QueryIR[`from`],
  originalFrom: QueryIR[`from`],
  queryMapping: QueryMapping,
): void {
  if (optimizedFrom.type === `unionAll` && originalFrom.type === `unionAll`) {
    for (
      let i = 0;
      i < optimizedFrom.queries.length && i < originalFrom.queries.length;
      i++
    ) {
      const optimizedBranch = optimizedFrom.queries[i]!
      const originalBranch = originalFrom.queries[i]!
      queryMapping.set(optimizedBranch, originalBranch)
      mapNestedQueries(optimizedBranch, originalBranch, queryMapping)
    }
    return
  }

  const optimizedSources = getFromSources(optimizedFrom)
  const originalSources = getFromSources(originalFrom)

  for (
    let i = 0;
    i < optimizedSources.length && i < originalSources.length;
    i++
  ) {
    const optimizedSource = optimizedSources[i]!
    const originalSource = originalSources[i]!
    if (
      optimizedSource.type === `queryRef` &&
      originalSource.type === `queryRef`
    ) {
      queryMapping.set(optimizedSource.query, originalSource.query)
      mapNestedQueries(
        optimizedSource.query,
        originalSource.query,
        queryMapping,
      )
    }
  }
}

/**
 * Walks a Select object to find IncludesSubquery entries.
 * Plain nested objects still reject includes, but ConditionalSelect branches can
 * contain guarded nested includes that are only materialized when the branch
 * condition is true.
 */
function extractIncludesFromSelect(select: Record<string, any>): Array<{
  key: string
  path: Array<string>
  subquery: IncludesSubquery
  guards: Array<ConditionalSelectGuard>
}> {
  const results: Array<{
    key: string
    path: Array<string>
    subquery: IncludesSubquery
    guards: Array<ConditionalSelectGuard>
  }> = []
  for (const [key, value] of Object.entries(select)) {
    if (key.startsWith(`__SPREAD_SENTINEL__`)) continue
    if (isNestedSelectObject(value)) {
      // Plain nested includes remain invalid; conditional branches may contain them.
      assertNoNestedIncludes(value, key)
    } else {
      collectIncludesFromSelectValue(value, [key], [], results)
    }
  }
  return results
}

/** Each branch requires every earlier branch to be false. */
function visitConditionalSelect(
  conditional: ConditionalSelect,
  guards: Array<ConditionalSelectGuard>,
  visit: (value: any, guards: Array<ConditionalSelectGuard>) => void,
): void {
  const previousBranchGuards: Array<ConditionalSelectGuard> = []
  for (const branch of conditional.branches) {
    visit(branch.value, [
      ...guards,
      ...previousBranchGuards,
      { condition: branch.condition, expected: true },
    ])
    previousBranchGuards.push({ condition: branch.condition, expected: false })
  }
  if (conditional.defaultValue !== undefined)
    visit(conditional.defaultValue, [...guards, ...previousBranchGuards])
}

function collectIncludesFromSelectValue(
  value: any,
  prefixPath: Array<string>,
  guards: Array<ConditionalSelectGuard>,
  results: Array<{
    key: string
    path: Array<string>
    subquery: IncludesSubquery
    guards: Array<ConditionalSelectGuard>
  }>,
): void {
  if (value instanceof IncludesSubquery) {
    const key = getUniqueIncludesRoutingKey(prefixPath.join(`.`), results)
    results.push({ key, path: prefixPath, subquery: value, guards })
    return
  }

  if (value instanceof ConditionalSelect) {
    visitConditionalSelect(value, guards, (child, childGuards) =>
      collectIncludesFromSelectValue(child, prefixPath, childGuards, results),
    )
    return
  }

  if (!isNestedSelectObject(value)) {
    return
  }

  for (const [key, child] of Object.entries(value)) {
    if (key.startsWith(`__SPREAD_SENTINEL__`)) continue
    collectIncludesFromSelectValue(child, [...prefixPath, key], guards, results)
  }
}

function getUniqueIncludesRoutingKey(
  baseKey: string,
  entries: Array<{ key?: string; fieldName?: string }>,
): string {
  const taken = new Set(entries.map((entry) => entry.key ?? entry.fieldName))
  if (!taken.has(baseKey)) return baseKey
  let suffix = entries.length
  while (taken.has(`${baseKey}#${suffix}`)) suffix++
  return `${baseKey}#${suffix}`
}

/** Check if a value is a nested plain object in a select (not an IR expression node) */
function isNestedSelectObject(value: any): value is Record<string, any> {
  return (
    value != null &&
    typeof value === `object` &&
    !Array.isArray(value) &&
    !isExpressionLike(value) &&
    !isRefProxy(value)
  )
}

function assertNoNestedIncludes(
  obj: Record<string, any>,
  parentPath: string,
): void {
  for (const [key, value] of Object.entries(obj)) {
    if (key.startsWith(`__SPREAD_SENTINEL__`)) continue
    if (value instanceof IncludesSubquery) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `Includes subqueries must be at the top level of select(). ` +
              `Found nested includes at "${parentPath}.${key}".`
          : codedMessage(133, { parentPath, key }),
      )
    }
    if (isNestedSelectObject(value)) {
      assertNoNestedIncludes(value, `${parentPath}.${key}`)
    }
  }
}

/**
 * Gets a nested value from an object by path segments.
 * For v1 with single-level correlation fields (e.g., `projectId`), it's just `obj[path[0]]`.
 */
function getNestedValue(obj: any, path: Array<string>): any {
  let value = obj
  for (const segment of path) {
    if (value == null) return value
    value = value[segment]
  }
  return value
}

type IncludeRouting = {
  active: boolean
  correlationKey: unknown
  parentContext: Record<string, any> | null
}

/** Only the query's own top-K answers setWindow; subqueries never do. */
const ignoreWindow = () => {}

/** Rows a windowed query or a findOne shows, with their fractional index. */
type WindowRows = IStreamBuilder<KeyValue<unknown, [NamespacedRow, string]>>

/** The include route a compiled value's routing tag holds for one field. */
function readRouteTag(
  value: unknown,
  fieldName: string,
): IncludeRouting | undefined {
  const tag = (
    value as { [INCLUDES_ROUTING]?: Record<string, IncludeRouting> } | undefined
  )?.[INCLUDES_ROUTING]
  return tag?.[fieldName]
}

/** The route a top-K result row's select tagged; a missing tag is an invariant. */
function windowRoute(row: NamespacedRow, fieldName: string): IncludeRouting {
  const routing = readRouteTag(row.$selected, fieldName)
  if (!routing)
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `A windowed or findOne result row has no include route`
        : codedMessage(243),
    )
  return routing
}

/**
 * Compiles a select-branch guard set once and resolves the include route only
 * for rows whose guards hold. Every other row is routed as inactive.
 */
function compileGuardedRouting(
  guards: Array<ConditionalSelectGuard>,
  resolve: (nsRow: any) => IncludeRouting | undefined,
): (nsRow: any) => IncludeRouting {
  const compiledGuards = guards.map((guard) => ({
    condition: compileExpression(guard.condition),
    expected: guard.expected,
  }))
  return (nsRow) => {
    const active = compiledGuards.every(
      (guard) =>
        isCaseWhenConditionTrue(guard.condition(nsRow)) === guard.expected,
    )
    return (
      (active ? resolve(nsRow) : undefined) ?? {
        active: false,
        correlationKey: null,
        parentContext: null,
      }
    )
  }
}

export type CompileQueryFn = typeof compileQuery

function getStaticDemandKeys(query: QueryIR, ref: PropRef): Set<unknown> {
  const constraints: Array<Set<unknown>> = []
  const visit = (expression: BasicExpression): void => {
    if (expression.type !== `func`) return
    if (expression.name === `and`) {
      expression.args.forEach(visit)
      return
    }
    if (expression.name !== `eq` && expression.name !== `in`) return

    const [left, right] = expression.args
    const value =
      left?.type === `ref` &&
      pathsEqual(left.path, ref.path) &&
      right instanceof ValClass
        ? right.value
        : right?.type === `ref` &&
            pathsEqual(right.path, ref.path) &&
            left instanceof ValClass
          ? left.value
          : undefined
    if (value === undefined) return
    constraints.push(new Set(Array.isArray(value) ? value : [value]))
  }

  query.where?.forEach((where) => visit(getWhereExpression(where)))
  if (constraints.length === 0) return new Set()
  return new Set(
    [...constraints[0]!].filter((value) =>
      constraints.slice(1).every((constraint) => constraint.has(value)),
    ),
  )
}

function pathsEqual(left: Array<string>, right: Array<string>): boolean {
  return (
    left.length === right.length &&
    left.every((segment, index) => segment === right[index])
  )
}
