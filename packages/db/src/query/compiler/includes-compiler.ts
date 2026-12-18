import {
  filter,
  groupedOrderByWithFractionalIndex,
  join as joinOperator,
  map,
  reduce,
  serializeValue,
  tap,
} from '@tanstack/db-ivm'
import {
  IncludeOperatorRequiredError,
  NonAggregateExpressionNotInGroupByError,
} from '../../errors.js'
import { ensureCollectionIndexForField } from '../../indexes/index-runtime.js'
import { normalizeValue } from '../../utils/comparison.js'
import { codedMessage, devBuild } from '../../error-message.js'
import {
  createParentContext,
  getParentContextIdentity,
  getParentContextProjectedBindings,
  getParentContextValue,
} from '../equality-value-identity.js'
import {
  ConditionalSelect,
  IncludesSubquery,
  PropRef,
  Value as ValClass,
  getWhereExpression,
  isExpressionLike,
} from '../ir.js'
import { isRefProxy } from '../builder/ref-proxy-identity.js'
import { compileExpression, isCaseWhenConditionTrue } from './evaluators.js'
import { registerLazyDemandPlan } from './joins.js'
import { getLazyLoadTargets } from './lazy-targets.js'
import { crossJoinParentRoutes } from './parent-routes.js'
import {
  INCLUDES_PUBLIC_KEY,
  INCLUDES_ROUTING,
  attachRouteMetadata,
  createRoutedEnvelope,
  getRouteMetadata,
  getSourceRouting,
  restoreInternalRouteMetadata,
} from './route-metadata.js'
import type { ValueIdentity } from '../equality-value-identity.js'
import type { IncludesRuntime } from '../live/includes-runtime.js'
import type { BasicExpression, QueryIR } from '../ir.js'
import type { LazyCollectionCallbacks } from './joins.js'
import type {
  CompilationResult,
  IncludesCompilationResult,
  SourceInclude,
} from './index.js'
import type { IStreamBuilder, KeyValue, MultiSet } from '@tanstack/db-ivm'
import type {
  InputRow,
  KeyedStream,
  NamespacedAndKeyedStream,
  NamespacedRow,
  ResultStream,
} from '../../types.js'

type ConditionalSelectGuard = {
  condition: BasicExpression
  expected: boolean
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

export type IncludeRouting = {
  active: boolean
  correlationKey: unknown
  parentContext: Record<string, any> | null
}

/** Rows a windowed query or a findOne shows, with their fractional index. */
export type WindowRows = IStreamBuilder<
  KeyValue<unknown, [NamespacedRow, string]>
>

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
      valueIdentity.equality(projectedValue),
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
    pipeline,
    parentKeyStream,
    (rowKey, row, correlationKey, parentContext) => {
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
        namespaced,
      ] as [string, NamespacedRow]
    },
  ) as NamespacedAndKeyedStream
}

function parameterizeJoinInputByParentRoutes(
  input: KeyedStream,
  parentKeyStream: KeyedStream,
  valueIdentity: ValueIdentity,
): KeyedStream {
  return crossJoinParentRoutes(
    input,
    parentKeyStream,
    (rowKey, row, correlationKey, parentContext, metadata) => {
      return [
        serializeValue([
          valueIdentity.equality(rowKey),
          valueIdentity.equality(correlationKey),
          getParentContextIdentity(parentContext),
        ]),
        createRoutedEnvelope(row, correlationKey, parentContext, rowKey),
        metadata,
      ] as unknown as [unknown, unknown]
    },
  )
}

function filterMainInputByParentKeys(
  mainInput: KeyedStream,
  childCorrelationField: PropRef,
  parentKeyStream: KeyedStream,
  valueIdentity: ValueIdentity,
): KeyedStream {
  // Join on query equality rather than raw JavaScript identity. Keep the raw
  // child value beside the row so result routing can still expose it.
  const childFieldPath = childCorrelationField.path.slice(1) // remove alias prefix
  const childRekeyed = mainInput.pipe(
    map(([key, row, metadata]: [...InputRow, unknown?]) => {
      const correlationValue = getNestedValue(row, childFieldPath)
      return [
        valueIdentity.serializeEquality(correlationValue),
        [key, row, correlationValue, metadata],
      ] as [unknown, [unknown, any, unknown, unknown?]]
    }),
  )

  const equalityParentKeys = parentKeyStream.pipe(
    map(([correlationValue, parentContext]: [unknown, unknown]) => [
      valueIdentity.serializeEquality(correlationValue),
      parentContext,
    ]),
    reduce((values: Array<[unknown, number]>) =>
      values.map(([value, multiplicity]) => [value, multiplicity > 0 ? 1 : 0]),
    ),
  )

  // Inner join: only children whose correlation key exists in parent keys pass through
  const joined = childRekeyed.pipe(joinOperator(equalityParentKeys, `inner`))

  // Extract: [correlationValue, [[childKey, childRow], parentContext]] → [childKey, childRow]
  // Keep routing metadata outside the user-visible row namespace.
  return joined.pipe(
    filter(([_correlationValue, [childSide]]: any) => {
      return childSide != null
    }),
    map(([_correlationIdentity, [childSide, parentSide]]: any) => {
      const [childKey, childRow, correlationValue, metadata] = childSide
      const tagged = createRoutedEnvelope(
        childRow,
        correlationValue,
        parentSide,
        childKey,
      )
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
}

function correlationValuesEqual(left: unknown, right: unknown): boolean {
  if (left == null || right == null) return false
  const normalizedLeft = normalizeValue(left)
  const normalizedRight = normalizeValue(right)
  return Object.is(normalizedLeft, normalizedRight)
}

function filterByParentCorrelation(
  pipeline: NamespacedAndKeyedStream,
  childCorrelationField: PropRef,
): NamespacedAndKeyedStream {
  const compiledChildCorrelation = compileExpression(childCorrelationField)
  return pipeline.pipe(
    filter(([, row]) =>
      correlationValuesEqual(
        compiledChildCorrelation(row),
        getRouteMetadata(row)?.correlationKey,
      ),
    ),
  ) as NamespacedAndKeyedStream
}

function buildIncludesGroupKeyFn(
  valueIdentity: ValueIdentity,
): (_key: unknown, row: unknown) => unknown {
  return (_key: unknown, row: unknown) => {
    const route = getRouteMetadata(row)
    const correlationKey = route?.correlationKey
    const parentContext = route?.parentContext
    if (parentContext != null) {
      return serializeValue([
        valueIdentity.equality(correlationKey),
        getParentContextIdentity(parentContext),
      ])
    }
    return valueIdentity.equality(correlationKey)
  }
}

function isInlineInclude(include: IncludesCompilationResult): boolean {
  return (
    include.materialization !== `collection` &&
    (include.childCompilationResult.includes ?? []).every(isInlineInclude)
  )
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
    const sourcePath =
      value instanceof PropRef ? value.path : pathStr.split(`.`).filter(Boolean)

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
      // Plain nested includes were already rejected by findSelectIncludesRuntime.
      continue
    }
    collectIncludesFromSelectValue(value, [key], [], results)
  }
  return results
}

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

function isNestedSelectObject(value: any): value is Record<string, any> {
  return (
    value != null &&
    typeof value === `object` &&
    !Array.isArray(value) &&
    !isExpressionLike(value) &&
    !isRefProxy(value)
  )
}

function replaceIncludesInSelectValue(value: any, path: Array<string>): any {
  if (path.length === 0 && value instanceof IncludesSubquery)
    return new ValClass(null)
  if (value instanceof ConditionalSelect) {
    const branches = value.branches.map((branch) => {
      const next = replaceIncludesInSelectValue(branch.value, path)
      return Object.is(next, branch.value) ? branch : { ...branch, value: next }
    })
    const defaultValue =
      value.defaultValue === undefined
        ? undefined
        : replaceIncludesInSelectValue(value.defaultValue, path)
    return branches.some((branch, index) => branch !== value.branches[index]) ||
      !Object.is(defaultValue, value.defaultValue)
      ? new ConditionalSelect(branches, defaultValue)
      : value
  }
  if (path.length === 0 || !isNestedSelectObject(value)) return value
  const [head, ...rest] = path
  const child = value[head!]
  const next = replaceIncludesInSelectValue(child, rest)
  return Object.is(next, child) ? value : { ...value, [head!]: next }
}

function getNestedValue(obj: any, path: Array<string>): any {
  let value = obj
  for (const segment of path) {
    if (value == null) return value
    value = value[segment]
  }
  return value
}

function readRouteTag(
  value: unknown,
  fieldName: string,
): IncludeRouting | undefined {
  const tag = (
    value as { [INCLUDES_ROUTING]?: Record<string, IncludeRouting> } | undefined
  )?.[INCLUDES_ROUTING]
  return tag?.[fieldName]
}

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

export type CompileIncludesStageParams = {
  query: QueryIR
  rawQuery: QueryIR
  pipeline: NamespacedAndKeyedStream
  directIncludes: Array<IncludesCompilationResult>
  sourceIncludes: Array<SourceInclude>
  selectHasAggregates: boolean
  parentHasTopK: boolean
  ancestorHasTopK: boolean
  mainCollectionId: string
  sourceWhereClauses: Map<string, BasicExpression<boolean>>
  aliasToCollectionId: Record<string, string>
  aliasRemapping: Record<string, string>
  valueIdentity: ValueIdentity
  callbacks: Record<string, LazyCollectionCallbacks>
  lazySources: Set<string>
  compileChild: (
    childQuery: QueryIR,
    parentKeys: KeyedStream,
    childCorrelationField: PropRef,
    ancestorHasTopK: boolean,
    isCollectionRoot: boolean,
    parentRuntime: IncludesRuntime,
  ) => CompilationResult
}

export type CompileIncludesStageResult = {
  query: QueryIR
  includesResults: Array<IncludesCompilationResult>
  deferredIncludes: Array<(windowRows: WindowRows) => void>
  hasRoutingFns: boolean
  materializeFnSelectInput: (
    pipeline: NamespacedAndKeyedStream,
  ) => NamespacedAndKeyedStream
  tagSelectedRouting: (
    pipeline: NamespacedAndKeyedStream,
    copySelectedRow: (
      row: Record<PropertyKey, any>,
    ) => Record<PropertyKey, any>,
  ) => NamespacedAndKeyedStream
}

function compileIncludesStage(
  params: CompileIncludesStageParams,
): CompileIncludesStageResult {
  const {
    rawQuery,
    pipeline,
    directIncludes,
    sourceIncludes,
    selectHasAggregates,
    parentHasTopK,
    ancestorHasTopK,
    mainCollectionId,
    sourceWhereClauses,
    aliasToCollectionId,
    aliasRemapping,
    valueIdentity,
    callbacks,
    lazySources,
    compileChild,
  } = params
  let query = params.query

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
      keyPrefix: `${sourceAlias}.`,
      paths:
        query.select != null
          ? findProjectedIncludePaths(query.select, [
              sourceAlias,
              ...include.resultPath,
            ])
          : query.fnSelect && !materializeSelectInput
            ? []
            : [{ path: [sourceAlias, ...include.resultPath], guards: [] }],
      route: (nsRow: NamespacedRow) =>
        (
          getSourceRouting(nsRow, sourceAlias) as
            Record<string, any> | undefined
        )?.[include.fieldName],
    })),
    ...(query.select ? directIncludes : []).map((include) => ({
      include,
      keyPrefix: ``,
      paths: findProjectedIncludePaths(query.select!, include.resultPath),
      route: (nsRow: NamespacedRow) => readRouteTag(nsRow, include.fieldName),
    })),
  ]
  for (const { include, keyPrefix, paths, route } of inheritedIncludes) {
    for (const { path: resultPath, guards } of paths) {
      const fieldName = getUniqueIncludesRoutingKey(
        keyPrefix + resultPath.join(`.`),
        includesRoutingFns,
      )
      includesResults.push({ ...include, fieldName, resultPath })
      includesRoutingFns.push({
        fieldName,
        getRouting: compileGuardedRouting(guards, route),
      })
    }
  }

  const deferredIncludes: Array<(windowRows: WindowRows) => void> = []
  if (query.select) {
    const includesEntries = extractIncludesFromSelect(query.select)
    // A nested include has one Collection per row, not one value per group,
    // so it cannot sit in a grouped or aggregate select.
    if (
      includesEntries.length > 0 &&
      ((query.groupBy?.length ?? 0) > 0 || selectHasAggregates)
    )
      throw new NonAggregateExpressionNotInGroupByError(
        includesEntries[0]!.path.join(`.`),
      )
    if (includesEntries.length > 0) {
      query = { ...query, select: { ...query.select } }
    }
    for (const { key, path, subquery, guards } of includesEntries) {
      // Query IR built by hand must carry the runtime its include needs.
      const runtime = subquery.runtime as Partial<IncludesRuntime> | undefined
      if (typeof runtime?.materializeCompilation !== `function`)
        throw new IncludeOperatorRequiredError(key)
      const fieldName = getUniqueIncludesRoutingKey(key, includesRoutingFns)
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
      const getRouting = compileGuardedRouting(guards, (nsRow) => ({
        active: true,
        correlationKey: compiledCorrelation(nsRow),
        parentContext:
          compiledProjections.length > 0
            ? projectParentContext(nsRow, compiledProjections, valueIdentity)
            : null,
      }))
      const compileInclude = (windowRows?: WindowRows) => {
        const routes = windowRows
          ? windowRows.pipe(map(([, [row]]) => windowRoute(row, fieldName)))
          : pipeline.pipe(map(([, row]) => getRouting(row)))
        let parentKeys: KeyedStream = routes.pipe(
          filter((routing: IncludeRouting) => routing.active),
          map(
            (routing) =>
              [routing.correlationKey, routing.parentContext] as InputRow,
          ),
          reduce((values) =>
            values.map(
              ([v, mult]) => [v, mult > 0 ? 1 : 0] as [typeof v, number],
            ),
          ),
        )

        const childSourceAlias = subquery.childCorrelationField.path[0]!
        const directChildCollection =
          subquery.query.from.type === `collectionRef`
            ? subquery.query.from.collection
            : undefined
        const lazyTargets = getLazyLoadTargets(
          subquery.query,
          subquery.query.from,
          childSourceAlias,
          subquery.childCorrelationField,
          directChildCollection,
          aliasRemapping,
        )

        if (lazyTargets.length > 0) {
          for (const target of lazyTargets) {
            lazySources.add(target.sourceId)
            const targetFieldName = target.path[0]
            if (targetFieldName) {
              ensureCollectionIndexForField(
                targetFieldName,
                target.path,
                target.collection,
              )
            }
          }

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
          const demandPlans = lazyTargets.map((target) =>
            registerLazyDemandPlan(callbacks, target, initialKeys),
          )
          const demandWeights = new Map<
            string,
            { key: unknown; weight: number }
          >()
          let activeDemandKeys = new Set<unknown>()

          parentKeys = parentKeys.pipe(
            tap((data: MultiSet<InputRow>) => {
              const changedKeys = new Set<string>()
              for (const [[correlationValue], weight] of data.getInner()) {
                if (correlationValue == null) continue
                const encoded =
                  valueIdentity.serializeEquality(correlationValue)
                const previous = demandWeights.get(encoded)
                const nextWeight = (previous?.weight ?? 0) + weight
                if ((previous?.weight ?? 0) > 0 !== nextWeight > 0) {
                  if (!changedKeys.delete(encoded)) changedKeys.add(encoded)
                }
                if (nextWeight === 0) demandWeights.delete(encoded)
                else
                  demandWeights.set(encoded, {
                    key: previous?.key ?? correlationValue,
                    weight: nextWeight,
                  })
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
        }

        const childQuery =
          subquery.parentFilters && subquery.parentFilters.length > 0
            ? {
                ...subquery.query,
                where: [
                  ...(subquery.query.where || []),
                  ...subquery.parentFilters,
                ],
              }
            : subquery.query

        const childResult = compileChild(
          childQuery,
          parentKeys,
          subquery.childCorrelationField,
          ancestorHasTopK || parentHasTopK,
          subquery.materialization === `collection`,
          subquery.runtime,
        )

        for (const [alias, whereClause] of childResult.sourceWhereClauses) {
          sourceWhereClauses.set(alias, whereClause)
        }

        includesResults.push({
          pipeline: childResult.pipeline,
          fieldName,
          resultPath: path,
          correlationField: subquery.correlationField,
          childCorrelationField: subquery.childCorrelationField,
          hasOrderBy: (subquery.query.orderBy?.length ?? 0) > 0,
          childCompilationResult: childResult,
          parentProjection: subquery.parentProjection,
          materialization: subquery.materialization,
          scalarField: subquery.scalarField,
          runtime: subquery.runtime,
        })
      }
      if (parentHasTopK) deferredIncludes.push(compileInclude)
      else compileInclude()

      includesRoutingFns.push({ fieldName, getRouting })

      query = {
        ...query,
        select: replaceIncludesInSelectValue(query.select!, path),
      }
    }
  }

  const routingFns = includesRoutingFns
  const getRowIncludesRouting = (row: NamespacedRow) =>
    Object.fromEntries(
      routingFns.map(({ fieldName, getRouting }) => [
        fieldName,
        getRouting(row),
      ]),
    )

  const materializeFnSelectInput = (
    currentPipeline: NamespacedAndKeyedStream,
  ): NamespacedAndKeyedStream => {
    if (!materializeSelectInput) return currentPipeline
    if (!inputIncludes.every(isInlineInclude)) {
      throw new Error(
        devBuild() && process.env.NODE_ENV !== `production`
          ? `fn.select() cannot consume Collection-valued includes. Use toArray() or materialize() in the upstream select(), or use an expression select() to keep live Collections.`
          : codedMessage(128),
      )
    }
    const inputPipeline = currentPipeline.pipe(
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
        collectionId: mainCollectionId,
        sourceWhereClauses,
        aliasToCollectionId,
        aliasRemapping,
      })
    const resolveInput = materializedInput.resolve
    const nextPipeline = materializedInput.pipeline.pipe(
      map(([key, [value]]) => {
        const resolved = resolveInput
          ? resolveInput(value, (leaf) => leaf)
          : value
        const row = (
          resolved === value ? { ...value } : resolved
        ) as NamespacedRow & Record<PropertyKey, unknown>
        restoreInternalRouteMetadata(row, value)
        delete row[INCLUDES_ROUTING]
        return [key, row]
      }),
    ) as NamespacedAndKeyedStream
    includesResults = []
    includesRoutingFns = []
    return nextPipeline
  }

  const tagSelectedRouting = (
    currentPipeline: NamespacedAndKeyedStream,
    copySelectedRow: (
      row: Record<PropertyKey, any>,
    ) => Record<PropertyKey, any>,
  ): NamespacedAndKeyedStream => {
    if (includesRoutingFns.length === 0) return currentPipeline
    return currentPipeline.pipe(
      map(([key, namespacedRow]: any) => {
        const selected = copySelectedRow(namespacedRow.$selected)
        selected[INCLUDES_ROUTING] = getRowIncludesRouting(namespacedRow)
        return [key, { ...namespacedRow, $selected: selected }]
      }),
    )
  }

  return {
    query,
    get includesResults() {
      return includesResults
    },
    deferredIncludes,
    get hasRoutingFns() {
      return includesRoutingFns.length > 0
    },
    materializeFnSelectInput,
    tagSelectedRouting,
  }
}

/**
 * Compiler helpers carried by `includesRuntime`. Apps that never import
 * `include()`, `toArray()`, or `materialize()` tree-shake all of this away.
 */
export const includesCompiler = {
  groupedOrderByWithFractionalIndex,
  crossJoinParentRoutes,
  parameterizeByParentRoutes,
  parameterizeJoinInputByParentRoutes,
  filterMainInputByParentKeys,
  filterByParentCorrelation,
  buildIncludesGroupKeyFn,
  compileIncludesStage,
}

export type IncludesCompiler = typeof includesCompiler
