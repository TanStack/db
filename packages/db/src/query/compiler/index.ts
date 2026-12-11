import {
  concat as concatOperator,
  distinct,
  filter,
  map,
  serializeValue,
} from '@tanstack/db-ivm'
import { isPlainObject } from '../../utils/type-guards.js'
import { getOrCreate } from '../../utils/get-or-create.js'
import { optimizeQuery } from '../optimizer.js'
import {
  createValueIdentity,
  getParentContextIdentity,
} from '../equality-value-identity.js'
import {
  DistinctRequiresSelectError,
  FnSelectWithGroupByError,
  GroupingOperatorRequiredError,
  HavingRequiresGroupByError,
  IncludeOperatorRequiredError,
  LimitOffsetRequireOrderByError,
  QueryCompilationError,
  UnsupportedFnSelectResultError,
  UnsupportedFromTypeError,
} from '../../errors.js'
import { VIRTUAL_PROP_NAMES } from '../../virtual-props.js'
import { BaseQueryBuilder } from '../builder/index.js'
import { normalizeQueryWindows } from '../builder/clone-query.js'
import {
  isRefProxy,
  isSelectedResultRef,
  readsAuthoredSelected,
} from '../builder/ref-proxy-identity.js'
import { getWrapperExpressionName } from '../builder/wrapper-identity.js'
import {
  ConditionalSelect,
  IncludesSubquery,
  PropRef,
  collectCollectionSources,
  collectPropRefs,
  getFromSources,
  getHavingExpression,
  getWhereExpression,
  isBasicOrAggregateExpression,
  isExpressionLike,
} from '../ir.js'
import { createSourceRecord } from '../../utils/source-record.js'
import { deepEquals } from '../../utils.js'
import { codedMessage, devBuild } from '../../error-message.js'
import { compileExpression, toBooleanPredicate } from './evaluators.js'
import { processJoins, processSource } from './joins.js'
import { findAggregate } from './find-aggregate.js'
import { processOrderBy } from './order-by.js'
import {
  INCLUDES_PUBLIC_KEY,
  INCLUDES_ROUTING,
  ROW_METADATA,
  SELECTED_SOURCE_VALUE,
  attachRouteMetadataToResult,
  getNamespacedRouteMetadata,
  getRoutedScalarMetadata,
  getSourceMetadata,
  isPublicContainer,
  namespaceIdentity,
  readRouteTag,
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
  reduceCompilerOutput,
} from './compiler-provenance.js'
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
import type {
  InputRow,
  KeyedStream,
  NamespacedAndKeyedStream,
  NamespacedRow,
  ResultStream,
} from '../../types.js'
import type { Collection } from '../../collection/index.js'
import type { QueryCache, QueryMapping, WindowOptions } from './types.js'
import type { CompileIncludesStageResult } from './includes-compiler.js'

export type { WindowOptions } from './types.js'
export { INCLUDES_PUBLIC_KEY, INCLUDES_ROUTING } from './route-metadata.js'

function getUnsupportedFnSelectResultDescription(
  value: unknown,
  seen: Set<object> = new Set(),
): string | undefined {
  const wrapperName = getWrapperExpressionName(value)
  if (wrapperName) return wrapperName
  if (value instanceof BaseQueryBuilder) return `a child query builder`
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

export type SourceInclude = {
  sourceAlias: string
  include: IncludesCompilationResult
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
  parentRuntime?: IncludesRuntime,
]

export function compileQuery(...args: CompileQueryArgs): CompilationResult {
  return compileQueryInternal(args, false)
}

export function compileCollectionQuery(
  ...args: CompileQueryArgs
): CompilationResult {
  return compileQueryInternal(args, false, undefined, true)
}

/** Child compilation keeps source roles and include publication explicit. */
type CompileChildQuery = (
  childQuery: QueryIR,
  parentKeys?: KeyedStream,
  childCorrelationField?: PropRef,
  ancestorHasTopK?: boolean,
  isCollectionRoot?: boolean,
  parentRuntime?: IncludesRuntime,
  followsWindow?: boolean,
) => CompilationResult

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
    parentRuntime,
  ]: CompileQueryArgs,
  scopeValidated: boolean,
  followsParentWindow?: boolean,
  isCollectionRoot = false,
): CompilationResult {
  if (parentKeyStream && !parentRuntime)
    throw new Error(
      devBuild() && process.env.NODE_ENV !== `production`
        ? `Missing parent routing runtime`
        : codedMessage(265),
    )
  // Publication changes metadata. A separately compiled authored root also
  // owns its movable top-K; reusing it as a source would couple the windows.
  const authoredQuery = rawQuery
  const cacheSlot = isCollectionRoot ? 1 : scopeValidated ? 2 : 0
  const cachedResult =
    parentKeyStream === undefined
      ? cache.get(authoredQuery)?.[cacheSlot]
      : undefined
  if (cachedResult) {
    return cachedResult
  }
  const valueIdentity = getCompilationValueIdentity(cache)

  // Validate the raw query BEFORE optimization to check user's original structure.
  // This must happen before optimization because the optimizer may create internal
  // subqueries (e.g., for predicate pushdown) that reuse aliases, which is fine.
  if (!scopeValidated) {
    rawQuery = normalizeQueryWindows(rawQuery)
    validateQueryStructure(rawQuery)
  }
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
  queryMapping.set(query, authoredQuery)
  mapNestedQueries(query, authoredQuery, queryMapping)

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

  // Child queries share this environment; their routing and publication role
  // remain arguments, and only this query's own top-K can set its window.
  const compileChild: CompileChildQuery = (
    childQuery,
    parentKeys,
    childCorrField,
    childAncestorHasTopK,
    childIsCollectionRoot,
    childRuntime,
    childFollowsWindow,
  ) =>
    compileQueryInternal(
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
        childCorrField,
        childAncestorHasTopK,
        childRuntime,
      ],
      true,
      childFollowsWindow,
      childIsCollectionRoot,
    )
  const compileSourceQuery = (
    subquery: QueryIR,
    parentRoutes?: KeyedStream,
    followsWindow?: boolean,
  ) =>
    compileChild(
      subquery,
      parentRoutes,
      undefined,
      false,
      false,
      parentRoutes ? parentRuntime : undefined,
      followsWindow,
    )

  // Process the FROM clause to get the source stream.
  const [
    mainSource,
    initialPipeline,
    mainCollectionId,
    mainInput,
    sourceIncludes,
    directIncludes,
    isParentRouted,
  ] = processFromClause(
    query.from,
    allInputs,
    queryMapping,
    compileSourceQuery,
    compileChild,
    aliasToCollectionId,
    aliasRemapping,
    sourceWhereClauses,
    valueIdentity,
    parentKeyStream,
    parentRuntime,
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
  if (
    parentKeyStream &&
    parentRuntime &&
    childCorrelationField &&
    joinsParentDirectly
  ) {
    const filteredMainInput =
      parentRuntime.compiler.filterMainInputByParentKeys(
        mainInput,
        childCorrelationField,
        parentKeyStream,
        valueIdentity,
      )
    pipeline = wrapInputWithAlias(
      filteredMainInput,
      mainSource,
      true,
      valueIdentity,
    )
  } else if (parentKeyStream && parentRuntime && !isParentRouted) {
    // QueryRefs, unions, and joined-source correlations need the route before
    // source-local joins, filters, grouping, ordering, or windows run.
    pipeline = parentRuntime.compiler.parameterizeByParentRoutes(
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
        compileSourceQuery(
          subquery,
          parentRoutes,
          parentRoutes ? followsParentWindow : undefined,
        ),
      aliasToCollectionId,
      aliasRemapping,
      sourceWhereClauses,
      joinsParentDirectly,
      valueIdentity,
      sourceIncludes,
      parentKeyStream,
      parentRuntime,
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
    parentRuntime &&
    childCorrelationField &&
    (!joinsParentDirectly || canLoseMainSide)
  ) {
    pipeline = parentRuntime.compiler.filterByParentCorrelation(
      pipeline,
      childCorrelationField,
      mainSource,
    )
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
      pipeline = retainFunctionalOutput(
        pipeline,
        (namespacedRow) => {
          const callbackRow = stripInternalCallbackMetadata(
            namespacedRow,
            valueIdentity,
          ) as NamespacedRow
          return toBooleanPredicate(fnWhere(callbackRow)) ? [namespacedRow] : []
        },
        valueIdentity,
      )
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

  const selectIncludesRuntime = query.select
    ? findSelectIncludesRuntime(query.select)
    : undefined
  const activeIncludesRuntime =
    selectIncludesRuntime ??
    directIncludes[0]?.runtime ??
    sourceIncludes[0]?.include.runtime
  let includesStage: CompileIncludesStageResult | undefined
  if (activeIncludesRuntime) {
    includesStage = activeIncludesRuntime.compiler.compileIncludesStage({
      query,
      rawQuery,
      pipeline,
      directIncludes,
      sourceIncludes,
      selectHasAggregates,
      parentHasTopK,
      ancestorHasTopK,
      sourceWhereClauses,
      valueIdentity,
      callbacks,
      lazySources,
      compileChild,
      followsParentWindow,
      isCollectionRoot,
    })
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

  if (includesStage) {
    pipeline = includesStage.materializeFnSelectInput(pipeline)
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
        deriveCompilerValue(
          { ...row, [SELECTED_SOURCE_VALUE]: row.$selected },
          compilerIdentity(row, valueIdentity),
          valueIdentity,
        ),
      ]),
    )
  // Process the SELECT clause early - always create $selected
  // This eliminates duplication and allows for DISTINCT implementation
  if (query.fnSelect) {
    // Handle functional select - apply the function to transform the row
    pipeline = retainFunctionalOutput(
      pipeline,
      (namespacedRow) => {
        const callbackRow = stripInternalCallbackMetadata(
          namespacedRow,
          valueIdentity,
        ) as NamespacedRow
        const selectResults = query.fnSelect!(callbackRow)
        validateFnSelectResult(selectResults)
        return [
          deriveCompilerValue(
            { ...namespacedRow, $selected: selectResults },
            [
              compilerIdentity(namespacedRow, valueIdentity),
              valueIdentity.exact(selectResults),
            ],
            valueIdentity,
          ),
        ]
      },
      valueIdentity,
    )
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
          deriveCompilerValue(
            { ...namespacedRow, $selected: selectResults },
            compilerIdentity(namespacedRow, valueIdentity),
            valueIdentity,
          ),
        ] as [string, typeof namespacedRow & { $selected: any }]
      }),
    )
  }

  // Tag $selected with routing metadata so the materialization graph can route
  // children without depending on the user's projection.
  if (includesStage) {
    pipeline = includesStage.tagSelectedRouting(pipeline, copySelectedRow)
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
      pipeline = retainFunctionalOutput(
        pipeline,
        (namespacedRow) => {
          const callbackRow = stripInternalCallbackMetadata(
            namespacedRow,
            valueIdentity,
          ) as NamespacedRow
          // $selected is compiler-created context at this stage. A flat
          // union's implicit selection can still hold namespace sidecars at
          // its root; remove them without visiting authored payloads.
          const selected = stripInternalCallbackMetadata(
            callbackRow.$selected,
            valueIdentity,
          ) as Record<string, unknown>
          return fnHaving(
            selected === callbackRow.$selected
              ? callbackRow
              : { ...callbackRow, $selected: selected },
          )
            ? [namespacedRow]
            : []
        },
        valueIdentity,
      )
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
      map(([key, row]) => [
        key,
        deriveCompilerValue(
          { ...row },
          [`distinct`, valueIdentity.exact(row)],
          valueIdentity,
        ),
      ]),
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
    const publicView = !isCollectionRoot
      ? compilerPublicValue(selectedValue, valueIdentity)
      : undefined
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
    if (!isCollectionRoot)
      deriveCompilerValue(
        payload,
        valueIdentity.exact(payload),
        valueIdentity,
        publicView
          ? publicView.value
          : stripInternalCallbackMetadata(finalResults, valueIdentity),
      )
    return [key, payload] as unknown as [unknown, [any, string | undefined]]
  }

  // A single-result query must expose only its first row when another query
  // consumes it as a QueryRef, before the outer join or filter runs.
  const resultLimit = query.singleResult
    ? Math.min(query.limit ?? 1, 1)
    : query.limit
  if (
    !hasOrderBy &&
    (query.singleResult
      ? (query.offset ?? 0) !== 0
      : query.limit !== undefined || query.offset !== undefined)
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
      includesGroupKeyFn
        ? parentRuntime?.compiler.groupedOrderByWithFractionalIndex
        : undefined,
    )
    if (includesStage) {
      for (const compileInclude of includesStage.deferredIncludes)
        compileInclude(ordered)
    }
    // Both ordering operators install their window callback synchronously.
    // Publish it only after includes compile, so a failed child leaves no window.
    setWindowFn(ownWindowFn)
    resultPipeline = isCollectionRoot
      ? (ordered.pipe(
          map(([key, [row, orderByIndex]]) =>
            finalizeRow(key, row, orderByIndex),
          ),
        ) as ResultStream)
      : (reduceCompilerOutput(
          ordered.pipe(
            map(
              ([key, [row, orderByIndex]]) =>
                [
                  key,
                  deriveCompilerValue(
                    { key, row, orderByIndex },
                    [namespaceIdentity(row, valueIdentity), orderByIndex],
                    valueIdentity,
                  ),
                ] as [
                  unknown,
                  {
                    key: unknown
                    row: Record<PropertyKey, unknown>
                    orderByIndex: string | undefined
                  },
                ],
            ),
          ),
          valueIdentity,
          (value) => compilerIdentity(value, valueIdentity),
          (values) =>
            values.map(([value, weight]) => [
              finalizeRow(value.key, value.row, value.orderByIndex)[1],
              weight,
            ]),
        ) as ResultStream)
  } else {
    resultPipeline = isCollectionRoot
      ? (pipeline.pipe(
          map(([key, row]) => finalizeRow(key, row, undefined)),
        ) as ResultStream)
      : (reduceCompilerOutput(
          pipeline.pipe(
            map(
              ([key, row]) =>
                [
                  key,
                  deriveCompilerValue(
                    { key, row },
                    namespaceIdentity(row, valueIdentity),
                    valueIdentity,
                  ),
                ] as [
                  unknown,
                  { key: unknown; row: Record<PropertyKey, unknown> },
                ],
            ),
          ),
          valueIdentity,
          (value) => compilerIdentity(value, valueIdentity),
          (values) =>
            values.map(([value, weight]) => [
              finalizeRow(value.key, value.row, undefined)[1],
              weight,
            ]),
        ) as ResultStream)
  }

  // Cache by original query and compilation role, preserving independent roots.
  const includesResults = includesStage?.includesResults ?? []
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
      authoredQuery,
      (): [CompilationResult?, CompilationResult?, CompilationResult?] => [],
    )[cacheSlot] = compilationResult
  }

  return compilationResult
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

  return reduceCompilerOutput(
    pipeline,
    valueIdentity,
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
    visitSelectIncludes(query.select, (subquery, path) => {
      const runtime = requireIncludesRuntime(subquery, path)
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
        ...runtime.builder.collectExternalRefsFromQuery(subquery.query),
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
    })
  }
}

/** The private FROM carrier follows the same construction order in all forms. */
type FromCompilation = [
  alias: string,
  pipeline: NamespacedAndKeyedStream,
  collectionId: string,
  // Only a direct source has one input stream; a union has none.
  input: KeyedStream | undefined,
  sourceIncludes: Array<SourceInclude>,
  directIncludes: Array<IncludesCompilationResult>,
  isParentRouted: boolean,
]

/**
 * Processes the FROM clause, handling direct collection references and subqueries.
 * Populates `aliasToCollectionId` and `aliasRemapping` for per-alias subscription tracking.
 */
function processFromClause(
  from: From,
  allInputs: Record<string, KeyedStream>,
  queryMapping: QueryMapping,
  compileSourceQuery: (
    query: QueryIR,
    parentRoutes?: KeyedStream,
    followsWindow?: boolean,
  ) => CompilationResult,
  compileChild: CompileChildQuery,
  aliasToCollectionId: Record<string, string>,
  aliasRemapping: Record<string, string>,
  sourceWhereClauses: Map<string, BasicExpression<boolean>>,
  valueIdentity: ValueIdentity,
  parentKeyStream?: KeyedStream,
  parentRuntime?: IncludesRuntime,
  followsParentWindow?: boolean,
): FromCompilation {
  if (from.type === `unionAll`) {
    return processUnionAll(
      from,
      allInputs,
      compileChild,
      aliasToCollectionId,
      aliasRemapping,
      sourceWhereClauses,
      valueIdentity,
      parentKeyStream,
      parentRuntime,
      followsParentWindow,
    )
  }

  const compileSource = (source: CollectionSourceRef | QueryRef) => {
    const result = processSource(
      source,
      allInputs,
      queryMapping,
      (subquery, parentRoutes) =>
        compileSourceQuery(subquery, parentRoutes, followsParentWindow),
      aliasToCollectionId,
      aliasRemapping,
      sourceWhereClauses,
      valueIdentity,
      `from`,
      parentKeyStream,
      parentRuntime,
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

    return [
      alias,
      wrapInputWithAlias(input, alias, from.type === `queryRef`, valueIdentity),
      collectionId,
      input,
      sourceIncludes,
      [],
      isParentRouted,
    ]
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
      parentKeyStream && parentRuntime && !isParentRouted
        ? parentRuntime.compiler.parameterizeByParentRoutes(
            namespaced,
            parentKeyStream,
            valueIdentity,
          )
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
        if (branchRow !== row)
          deriveCompilerValue(
            branchRow,
            compilerIdentity(row, valueIdentity),
            valueIdentity,
          )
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

  return [
    ``,
    pipeline!,
    mainCollectionId,
    undefined,
    sourceIncludes,
    [],
    parentKeyStream !== undefined,
  ]
}

function processUnionAll(
  from: UnionAll,
  allInputs: Record<string, KeyedStream>,
  compileChild: CompileChildQuery,
  aliasToCollectionId: Record<string, string>,
  aliasRemapping: Record<string, string>,
  sourceWhereClauses: Map<string, BasicExpression<boolean>>,
  valueIdentity: ValueIdentity,
  parentKeyStream?: KeyedStream,
  parentRuntime?: IncludesRuntime,
  followsParentWindow?: boolean,
): FromCompilation {
  if (from.queries.length === 0) {
    throw new UnsupportedFromTypeError(`empty unionAll`)
  }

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
    const branchResult = compileChild(
      branch,
      parentKeyStream,
      undefined,
      false,
      false,
      parentRuntime,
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
        const [key, payload] = data
        const [
          row,
          _order,
          correlationKey,
          parentContext,
          publicKey,
          metadata,
        ] = payload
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
        if (
          routedRow !== row &&
          routedRow !== null &&
          typeof routedRow === `object`
        ) {
          const clean = compilerPublicValue(payload, valueIdentity)
          deriveCompilerValue(
            routedRow,
            producerIdentity,
            valueIdentity,
            clean ? clean.value : row,
          )
        }
        return [branchKey, routedRow] as [string, Record<string, any>]
      }),
    )

    pipeline = pipeline
      ? pipeline.pipe(concatOperator(branchPipeline))
      : branchPipeline
  }

  return [
    ``,
    pipeline!,
    mainCollectionId,
    undefined,
    sourceIncludes,
    directIncludes,
    parentKeyStream !== undefined,
  ]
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

function visitSelectIncludes(
  select: Record<string, any>,
  onInclude: (subquery: IncludesSubquery, path: string) => void,
): void {
  const visit = (value: any, path: string): void => {
    if (value instanceof IncludesSubquery) {
      onInclude(value, path)
      return
    }
    if (value instanceof ConditionalSelect) {
      for (const branch of value.branches) visit(branch.value, path)
      if (value.defaultValue !== undefined) visit(value.defaultValue, path)
      return
    }
    if (isNestedSelectObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        if (!key.startsWith(`__SPREAD_SENTINEL__`))
          visit(child, `${path}.${key}`)
      }
    }
  }
  for (const [key, value] of Object.entries(select)) {
    if (key.startsWith(`__SPREAD_SENTINEL__`)) continue
    if (isNestedSelectObject(value)) assertNoNestedIncludes(value, key)
    else visit(value, key)
  }
}

/**
 * Checks whether a SELECT object contains any IncludesSubquery (validating
 * plain nested objects and hand-built IR runtimes), returning the first valid
 * IncludesRuntime so queries without includes never load the includes compiler.
 */
function findSelectIncludesRuntime(
  select: Record<string, any>,
): IncludesRuntime | undefined {
  let found: IncludesRuntime | undefined
  visitSelectIncludes(select, (value, path) => {
    const runtime = requireIncludesRuntime(value, path)
    found ??= runtime
  })
  return found
}

function requireIncludesRuntime(
  value: IncludesSubquery,
  path: string,
): IncludesRuntime {
  const runtime = value.runtime as Partial<IncludesRuntime> | undefined
  if (
    typeof runtime?.materializeCompilation !== `function` ||
    typeof runtime.builder?.collectExternalRefsFromQuery !== `function` ||
    typeof runtime.compiler?.compileIncludesStage !== `function`
  )
    throw new IncludeOperatorRequiredError(path)
  return runtime as IncludesRuntime
}

/** Only the query's own top-K answers setWindow; subqueries never do. */
const ignoreWindow = () => {}

export type CompileQueryFn = typeof compileQuery
