import {
  filter,
  groupBy,
  groupByOperators,
  map,
  serializeValue,
} from '@tanstack/db-ivm'
import {
  ConditionalSelect,
  Func,
  PropRef,
  Value,
  getHavingExpression,
  isExpressionLike,
} from '../ir.js'
import {
  SELECTED_RESULT_SCOPE,
  isRefProxy,
  isSelectedResultRef,
} from '../builder/ref-proxy-identity.js'
import { deepEquals, isTemporal } from '../../utils.js'
import { normalizedKey } from '../../utils/comparison.js'
import {
  AggregateFunctionNotInSelectError,
  NonAggregateExpressionNotInGroupByError,
  UnknownHavingExpressionTypeError,
  UnsupportedAggregateFunctionError,
} from '../../errors.js'
import {
  getEqualityValueIdentity,
  getParentContextIdentity,
  getParentContextValue,
} from '../equality-value-identity.js'

import {
  compileExpression,
  isCaseWhenConditionTrue,
  toBooleanPredicate,
} from './evaluators.js'
import {
  INCLUDES_PUBLIC_KEY,
  attachRouteMetadata,
  getNamespacedRouteMetadata,
} from './route-metadata.js'
import { deriveCompilerValue } from './compiler-provenance.js'
import { retainFunctionalOutput } from './functional-output.js'
import type { ValueIdentity } from '../equality-value-identity.js'
import type { RouteMetadata } from './route-metadata.js'
import type {
  Aggregate,
  BasicExpression,
  GroupBy,
  Having,
  Select,
  SelectValueExpression,
} from '../ir.js'
import type { NamespacedAndKeyedStream, NamespacedRow } from '../../types.js'

const RAW_REPRESENTATIVE = Symbol(`raw_group_representative`)

type InternalGroupFields = ReturnType<typeof createInternalGroupFields>

function createInternalGroupFields(groupCount: number, selectClause?: Select) {
  const aliases = Object.keys(selectClause ?? {})
  let prefix = `__tanstack_group_`
  while (aliases.some((alias) => alias.startsWith(prefix))) prefix += `_`

  return {
    route: `${prefix}route`,
    exactInputs: `${prefix}exact_inputs`,
    correlationIdentity: `${prefix}correlation_identity`,
    parentContextIdentity: `${prefix}parent_context_identity`,
    aggregatePrefix: `${prefix}aggregate_`,
    groupValuesNamespace: `${prefix}values`,
    groupKeys: Array.from(
      { length: groupCount },
      (_, i) => `${prefix}key_${i}`,
    ),
    groupValues: Array.from(
      { length: groupCount },
      (_, i) => `${prefix}value_${i}`,
    ),
  }
}

type Representative<T> = {
  key: string
  [RAW_REPRESENTATIVE]: T
}

function createPublicGroupKey(values: Array<unknown>): string | number {
  const identities = values.map(getEqualityValueIdentity)
  if (identities.length !== 1) return serializeValue(identities)

  const identity = identities[0]
  if (typeof identity === `string` || typeof identity === `number`) {
    return identity
  }

  // An authored string copied from a synthetic key remains a distinct group.
  return normalizedKey(`group`, serializeValue(identities))
}

function attachPublicGroupKey(
  row: Record<string, any>,
  publicKey: unknown,
): void {
  const keyedRow = row as Record<PropertyKey, unknown>
  keyedRow[INCLUDES_PUBLIC_KEY] = publicKey
}

function createRepresentative<T>(
  value: T,
  identity: unknown,
): Representative<T> {
  // Encode once per contribution, not once per member on every group change.
  // D2 consolidates contributions that hash equal (groupBy finds them by an
  // identity string that is equal for exactly those). The identity must
  // therefore separate every exactly different value, so a merged
  // contribution never projects a value that no positive member holds.
  const representative = {
    key: serializeValue(identity),
  } as Representative<T>
  Object.defineProperty(representative, RAW_REPRESENTATIVE, { value })
  return representative
}

/**
 * Members equal under query equality supply the value with the smallest exact
 * value: another primitive before -0, and every primitive before an object.
 * Objects are ordered by an explicit type tag, so the order survives
 * minification. Members of one tag are equal in content, so the smallest row
 * key decides among them: the choice does not depend on arrival order, and
 * the instance comes from a current member. Equal primitives share a key and
 * consolidate.
 *
 * The key is compared as a serialized string. Its first two parts have a
 * fixed format (a one-digit rank and a quoted tag), so the string order
 * matches the order above; the last part only breaks ties.
 */
function exactValueKey(
  value: unknown,
  rowKey: string,
  valueIdentity: ValueIdentity,
): unknown {
  if (Object.is(value, -0)) return [1, ``, ``]
  if (value === null || typeof value !== `object`) {
    return [0, ``, valueIdentity.exact(value)]
  }
  return [2, exactObjectTag(value), rowKey]
}

function exactObjectTag(value: object): string {
  if (value instanceof Date) return `Date`
  if (isTemporal(value)) return (value as any)[Symbol.toStringTag]
  if (typeof Buffer !== `undefined` && value instanceof Buffer) return `Buffer`
  return value instanceof Uint8Array ? `Uint8Array` : `Object`
}

function getRepresentative<T>(
  values: Array<[Representative<T>, number]>,
): Representative<T> | undefined {
  let selected: Representative<T> | undefined
  for (const [candidate, multiplicity] of values) {
    if (multiplicity <= 0) continue
    if (selected === undefined || candidate.key < selected.key) {
      selected = candidate
    }
  }
  return selected
}

function unwrapRepresentative<T>(
  value: Representative<T> | undefined,
): T | undefined {
  return value?.[RAW_REPRESENTATIVE]
}

function addCorrelationRouteIdentityToGroupKey(
  key: Record<string, unknown>,
  row: NamespacedRow,
  mainSource: string,
  fields: InternalGroupFields,
  valueIdentity: ValueIdentity,
): void {
  const route = getNamespacedRouteMetadata(row, mainSource)
  key[fields.correlationIdentity] = valueIdentity.equality(
    route?.correlationKey,
  )
  if (route?.parentContext != null) {
    key[fields.parentContextIdentity] = getParentContextIdentity(
      route.parentContext,
    )
  }
}

/** One representative carries the whole route so both parts come from one row. */
function addCorrelationRouteAggregate(
  aggregates: Record<string, any>,
  mainSource: string,
  fields: InternalGroupFields,
  valueIdentity: ValueIdentity,
): void {
  aggregates[fields.route] = {
    preMap: ([, row]: [string, NamespacedRow]) => {
      const route = getNamespacedRouteMetadata(row, mainSource)
      // Members of one route share its correlation key and parent context
      // instances, so they consolidate into one contribution. A changed
      // parent builds a new context, which stays separate.
      return createRepresentative(route, [
        valueIdentity.exact(route?.correlationKey),
        valueIdentity.exact(route?.parentContext),
      ])
    },
    reduce: getRepresentative,
    postMap: unwrapRepresentative,
  }
}

function getGroupRoute(
  aggregatedRow: Record<string, unknown>,
  fields: InternalGroupFields,
): RouteMetadata | undefined {
  return aggregatedRow[fields.route] as RouteMetadata | undefined
}

/** Structured expressions can follow captured bindings. Callbacks see a plain scope. */
function getGroupEvaluationRow(
  row: Record<string, unknown>,
  fields: InternalGroupFields,
  expressionSelection?: Record<string, unknown>,
): NamespacedRow {
  const route = getGroupRoute(row, fields)
  const namespace: NamespacedRow = {
    ...getParentContextValue(route?.parentContext),
    $selected:
      expressionSelection ?? (row.$selected as Record<string, unknown>),
  }
  if (expressionSelection !== undefined) {
    namespace[fields.groupValuesNamespace] = row
    if (route)
      attachRouteMetadata(namespace, route.correlationKey, route.parentContext)
  }
  return namespace
}

/**
 * Reduces namespaced input and constructs the selected result for each group.
 */
export function processGroupBy(
  pipeline: NamespacedAndKeyedStream,
  groupByClause: GroupBy,
  valueIdentity: ValueIdentity,
  /** Whether a ref reads a field of the query's own rows. */
  isSourceRef: (ref: PropRef) => boolean,
  havingClauses?: Array<Having>,
  selectClause?: Select,
  fnHavingClauses?: Array<(row: any) => any>,
  mainSource?: string,
): NamespacedAndKeyedStream {
  const fields = createInternalGroupFields(groupByClause.length, selectClause)
  const aggregates: Record<string, any> = {}

  if (mainSource !== undefined) {
    addCorrelationRouteAggregate(aggregates, mainSource, fields, valueIdentity)
  }

  const singleGroup = groupByClause.length === 0
  // Outside its aggregates, a select value has a value for the group only
  // when it is constant within it: a literal, a group key, or a parent field,
  // which the route fixes. A field of the query's own sources has none, and
  // neither does a spread: a route's parent context holds only the parent
  // fields the query names.
  if (selectClause) {
    for (const [alias, expr] of Object.entries(selectClause)) {
      if (lacksGroupValue(alias, expr, isSourceRef, groupByClause))
        throw new NonAggregateExpressionNotInGroupByError(
          alias.startsWith(SPREAD_SENTINEL) ? `...${spreadPath(alias)}` : alias,
        )
    }
  }

  // Pre-compile groupBy expressions
  const compiledGroupByExpressions = groupByClause.map((e) =>
    compileExpression(e),
  )

  // Include the complete route so distinct parent inputs stay apart.
  const keyExtractor = ([, row]: [string, NamespacedRow]) => {
    const key: Record<string, unknown> = {}

    // D2 must key groups by the same relation as the query evaluator. The raw
    // representative is retained separately as an aggregate for projection.
    for (let i = 0; i < groupByClause.length; i++) {
      const compiledExpr = compiledGroupByExpressions[i]!
      const value = compiledExpr(row)
      key[fields.groupKeys[i]!] = valueIdentity.equality(value)
    }

    if (mainSource !== undefined) {
      addCorrelationRouteIdentityToGroupKey(
        key,
        row,
        mainSource,
        fields,
        valueIdentity,
      )
    }

    return key
  }

  // Create aggregate functions for any aggregated columns in the SELECT clause
  const selectFields: Array<[string, (row: NamespacedRow) => unknown]> = []

  for (let i = 0; i < compiledGroupByExpressions.length; i++) {
    const compiledExpr = compiledGroupByExpressions[i]!
    aggregates[fields.groupValues[i]!] = {
      preMap: ([rowKey, row]: [string, NamespacedRow]) => {
        const value = compiledExpr(row)
        return createRepresentative(
          value,
          exactValueKey(value, rowKey, valueIdentity),
        )
      },
      reduce: getRepresentative,
      postMap: unwrapRepresentative,
    }
  }

  // D2 consolidates contributions that hash equal, and the hash treats -0 as 0
  // and equal Dates as one value. Today it keeps the instance it was last given;
  // db-ivm's groupBy tests assert that as current behavior, not as a promise. A min
  // or max returns one of its inputs, so each contribution carries the exact key
  // of the value it compares, as a group value does. A primitive's key is its
  // exact value, so equal primitives still consolidate. An object's key holds its
  // row key, so a retraction cancels its insert even when the argument builds a
  // new instance each time, and a merged contribution never keeps a deleted row's
  // instance. A sum, avg, or count only adds its coerced numbers, so merging
  // equal inputs cannot change its result.
  const exactInputs: Array<(entry: [string, NamespacedRow]) => unknown> = []
  const addAggregate = (alias: string, aggExpr: Aggregate) => {
    aggregates[alias] = getAggregateFunction(aggExpr)
    const name = aggExpr.name.toLowerCase()
    if (name === `min` || name === `max`) {
      exactInputs.push(minMaxInput(compileExpression(aggExpr.args[0]!)))
      aggregates[fields.exactInputs] ??= {
        preMap: (entry: [string, NamespacedRow]) =>
          exactInputs.map((input) =>
            exactValueKey(input(entry), entry[0], valueIdentity),
          ),
        reduce: () => undefined,
      }
    }
  }

  if (selectClause) {
    let aggregateIndex = 0
    const register = (aggregate: Aggregate, alias?: string) => {
      const field = alias ?? `${fields.aggregatePrefix}${aggregateIndex++}`
      addAggregate(field, aggregate)
      return new PropRef(
        [fields.groupValuesNamespace, field],
        SELECTED_RESULT_SCOPE,
      )
    }
    for (const [alias, expr] of Object.entries(selectClause)) {
      const transformed = extractNestedAggregates(
        expr as SelectValueExpression,
        register,
        alias,
      )
      selectFields.push([
        alias,
        compileGroupedSelectValue(
          replaceGroupByRefsInSelectValue(transformed, groupByClause, fields),
        ),
      ])
    }
  }

  const aggregateIdentityFields = Object.keys(aggregates).filter(
    (name) =>
      name !== fields.route &&
      name !== fields.exactInputs &&
      !fields.groupValues.includes(name),
  )
  // Apply the groupBy operator
  pipeline = pipeline.pipe(groupBy(keyExtractor, aggregates))

  // Update $selected to handle GROUP BY results
  pipeline = pipeline.pipe(
    map(([, aggregatedRow]) => {
      const finalResults: Record<string, any> = {}

      if (selectClause) {
        const scope = getGroupEvaluationRow(aggregatedRow, fields, finalResults)
        for (const [alias, evaluate] of selectFields)
          finalResults[alias] = evaluate(scope)
      } else {
        // No SELECT clause - just use the group keys
        for (let i = 0; i < groupByClause.length; i++) {
          finalResults[`__key_${i}`] = aggregatedRow[fields.groupValues[i]!]
        }
      }

      const publicKey = singleGroup
        ? `single_group`
        : createPublicGroupKey(
            fields.groupValues.map((field) => aggregatedRow[field]),
          )

      // When in includes mode, restore route metadata for output routing.
      const resultRow: Record<string, any> = {
        ...(aggregatedRow as Record<string, any>),
        $selected: finalResults,
      }
      resultRow.$key = publicKey
      const route = getGroupRoute(aggregatedRow, fields)
      let streamKey = publicKey
      if (route?.correlationKey !== undefined) {
        const correlationIdentity = aggregatedRow[fields.correlationIdentity]
        const correlationRoute =
          route.parentContext == null
            ? correlationIdentity
            : [correlationIdentity, aggregatedRow[fields.parentContextIdentity]]
        // Ordering can share one support map across routes. Only the internal
        // stream key includes the route; the child Collection key stays local.
        streamKey = singleGroup
          ? `single_group_${serializeValue(correlationRoute)}`
          : serializeValue([
              ...fields.groupKeys.map((field) => aggregatedRow[field]),
              correlationRoute,
            ])
        attachPublicGroupKey(resultRow, publicKey)
        attachRouteMetadata(
          resultRow,
          route.correlationKey,
          route.parentContext ?? null,
        )
      }
      const aggregateValues = aggregateIdentityFields.map((name) => [
        name,
        valueIdentity.exact(aggregatedRow[name]),
      ])
      deriveCompilerValue(
        resultRow,
        [
          streamKey,
          fields.groupValues.map((name) =>
            valueIdentity.exact(aggregatedRow[name]),
          ),
          aggregateValues,
          valueIdentity.exact(route?.correlationKey),
          getParentContextIdentity(route?.parentContext),
        ],
        valueIdentity,
      )
      return [streamKey, resultRow] as [unknown, Record<string, any>]
    }),
  )

  // Apply HAVING clauses if present
  if (havingClauses) {
    for (const havingClause of havingClauses) {
      const havingExpression = getHavingExpression(havingClause)
      // HAVING follows the select rule, and reads group keys the same way.
      if (lacksGroupValue(``, havingExpression, isSourceRef, groupByClause))
        throw new NonAggregateExpressionNotInGroupByError(`HAVING`)
      const transformedHavingClause = replaceGroupByRefsInExpression(
        replaceAggregatesByRefs(havingExpression, selectClause || {}),
        groupByClause,
        fields,
      )
      const compiledHaving = compileExpression(transformedHavingClause)

      pipeline = pipeline.pipe(
        filter(([, row]) => {
          const namespacedRow = getGroupEvaluationRow(
            row,
            fields,
            row.$selected as Record<string, unknown>,
          )
          const result = compiledHaving(namespacedRow)
          // Preserve each path's coercion for unchecked nonboolean IR values.
          return singleGroup ? toBooleanPredicate(result) : result
        }),
      )
    }
  }

  // Apply functional HAVING clauses if present
  if (fnHavingClauses) {
    for (const fnHaving of fnHavingClauses) {
      pipeline = retainFunctionalOutput(
        pipeline,
        (row) => {
          // Preserve the grouped callback's own scope and coercion.
          const namespacedRow = getGroupEvaluationRow(row, fields)
          return toBooleanPredicate(fnHaving(namespacedRow)) ? [row] : []
        },
        valueIdentity,
      )
    }
  }

  return pipeline
}

const SPREAD_SENTINEL = `__SPREAD_SENTINEL__`

/** The path a spread sentinel key names, as `__SPREAD_SENTINEL__<path>__<id>`. */
function spreadPath(key: string): string {
  const rest = key.slice(SPREAD_SENTINEL.length)
  const idIndex = rest.lastIndexOf(`__`)
  return idIndex >= 0 ? rest.slice(0, idIndex) : rest
}

/**
 * Whether a select value has no single value for an aggregate's group: it
 * spreads a row, or reads a field of one of `sources` outside an aggregate.
 * It walks only select and expression nodes.
 */
function lacksGroupValue(
  key: string,
  value: unknown,
  isSourceRef: (ref: PropRef) => boolean,
  groupKeys: GroupBy,
): boolean {
  if (key.startsWith(SPREAD_SENTINEL)) return true
  if (groupKeys.some((groupKey) => expressionsEqual(value, groupKey)))
    return false
  if (isConditionalSelect(value))
    return (
      value.branches.some(
        (branch) =>
          lacksGroupValue(``, branch.condition, isSourceRef, groupKeys) ||
          lacksGroupValue(``, branch.value, isSourceRef, groupKeys),
      ) || lacksGroupValue(``, value.defaultValue, isSourceRef, groupKeys)
    )
  if (isExpressionLike(value)) {
    const node = value as BasicExpression
    if (node.type === `ref`) return isSourceRef(node)
    if (node.type === `func`)
      return node.args.some((arg) =>
        lacksGroupValue(``, arg, isSourceRef, groupKeys),
      )
    return false
  }
  if (!isNestedSelectObject(value)) return false
  return Object.entries(value).some(([childKey, child]) =>
    lacksGroupValue(childKey, child, isSourceRef, groupKeys),
  )
}

/** Match the declared group expression, including each ref's scope. */
function expressionsEqual(first: unknown, second: BasicExpression): boolean {
  switch (second.type) {
    case `ref`:
      return (
        first instanceof PropRef &&
        first.bindingId === second.bindingId &&
        isSelectedResultRef(first) === isSelectedResultRef(second) &&
        first.path.length === second.path.length &&
        first.path.every((part, index) => part === second.path[index])
      )
    case `val`:
      return (
        first instanceof Value &&
        (typeof first.value === `number`
          ? Object.is(first.value, second.value)
          : deepEquals(first.value, second.value))
      )
    case `func`:
      return (
        first instanceof Func &&
        first.name === second.name &&
        first.args.length === second.args.length &&
        first.args.every((arg, index) =>
          expressionsEqual(arg, second.args[index]!),
        )
      )
  }
}

/** The value a min or max compares: strings, numbers, Dates, and bigints keep
 * their type, and anything else becomes a number. */
function minMaxInput(
  compiledExpr: (row: NamespacedRow) => unknown,
): (entry: [string, NamespacedRow]) => string | number | bigint | Date {
  return ([, namespacedRow]) => {
    const value = compiledExpr(namespacedRow)
    if (
      typeof value === `number` ||
      typeof value === `string` ||
      typeof value === `bigint` ||
      value instanceof Date
    ) {
      return value
    }
    return value != null ? Number(value) : 0
  }
}

/**
 * Helper function to get an aggregate function based on the Agg expression
 */
function getAggregateFunction(aggExpr: Aggregate) {
  // Pre-compile the value extractor expression
  const compiledExpr = compileExpression(aggExpr.args[0]!)

  // Create a value extractor function for the expression to aggregate
  const valueExtractor = ([, namespacedRow]: [string, NamespacedRow]) => {
    const value = compiledExpr(namespacedRow)
    // Ensure we return a number for numeric aggregate functions
    if (typeof value === `number`) {
      return value
    }
    return value != null ? Number(value) : 0
  }

  const valueExtractorForMinMax = minMaxInput(compiledExpr)

  // Create a raw value extractor function for the expression to aggregate
  const rawValueExtractor = ([, namespacedRow]: [string, NamespacedRow]) => {
    return compiledExpr(namespacedRow)
  }

  // Read the operators here: a top-level destructure counts as a side
  // effect and would keep them in bundles that never aggregate.
  const { sum, count, avg, min, max } = groupByOperators

  // Return the appropriate aggregate function
  switch (aggExpr.name.toLowerCase()) {
    case `sum`:
      return sum(valueExtractor)
    case `count`:
      return count(rawValueExtractor)
    case `avg`:
      return avg(valueExtractor)
    case `min`:
      return min(valueExtractorForMinMax)
    case `max`:
      return max(valueExtractorForMinMax)
    default:
      throw new UnsupportedAggregateFunctionError(aggExpr.name)
  }
}

/**
 * Transforms expressions to replace aggregate functions with references to computed values.
 *
 * For aggregate expressions, finds matching aggregates in the SELECT clause and replaces them
 * with PropRef([resultAlias, alias]) to reference the computed aggregate value.
 *
 * Ref expressions (table columns and $selected fields) and value expressions are passed through unchanged.
 * Function expressions are recursively transformed.
 *
 * @param havingExpr - The expression to transform (can be aggregate, ref, func, or val)
 * @param selectClause - The SELECT clause containing aliases and aggregate definitions
 * @param resultAlias - The namespace alias for SELECT results (default: '$selected')
 * @returns A transformed BasicExpression that references computed values instead of raw expressions
 */
export function replaceAggregatesByRefs(
  havingExpr: BasicExpression | Aggregate,
  selectClause: Select,
  resultAlias: string = `$selected`,
): BasicExpression {
  switch (havingExpr.type) {
    case `agg`: {
      const aggExpr = havingExpr
      // Find matching aggregate in SELECT clause
      for (const [alias, selectExpr] of Object.entries(selectClause)) {
        if (selectExpr.type === `agg` && aggregatesEqual(aggExpr, selectExpr)) {
          // Replace with a reference to the computed aggregate
          return new PropRef([resultAlias, alias], SELECTED_RESULT_SCOPE)
        }
      }
      // If no matching aggregate found in SELECT, throw error
      throw new AggregateFunctionNotInSelectError(aggExpr.name)
    }

    case `func`: {
      const funcExpr = havingExpr
      // Transform function arguments recursively
      const transformedArgs = funcExpr.args.map(
        (arg: BasicExpression | Aggregate) =>
          replaceAggregatesByRefs(arg, selectClause),
      )
      return new Func(funcExpr.name, transformedArgs)
    }

    case `ref`:
      // Ref expressions are passed through unchanged - they reference either:
      // - $selected fields (which are already in the correct namespace)
      // - Table column references (which remain valid)
      return havingExpr as BasicExpression

    case `val`:
      // Return as-is
      return havingExpr as BasicExpression

    default:
      throw new UnknownHavingExpressionTypeError((havingExpr as any).type)
  }
}

/** Register each nested aggregate and rewrite its read to the selected slot. */
function extractNestedAggregates(
  expr: SelectValueExpression,
  register: (value: Aggregate, alias?: string) => PropRef,
  alias?: string,
): SelectValueExpression {
  if (expr.type === `agg`) return register(expr, alias)

  if (expr.type === `func`) {
    return new Func(
      expr.name,
      expr.args.map(
        (arg) => extractNestedAggregates(arg, register) as BasicExpression,
      ),
    )
  }

  if (isConditionalSelect(expr)) {
    return new ConditionalSelect(
      expr.branches.map(({ condition, value }) => ({
        condition: extractNestedAggregates(
          condition,
          register,
        ) as BasicExpression,
        value: extractNestedAggregates(value, register),
      })),
      expr.defaultValue === undefined
        ? undefined
        : extractNestedAggregates(expr.defaultValue, register),
    )
  }

  if (isNestedSelectObject(expr)) {
    const transformed: Select = {}
    for (const [key, value] of Object.entries(expr))
      transformed[key] = extractNestedAggregates(
        value as SelectValueExpression,
        register,
      )
    return transformed
  }

  return expr
}

function replaceGroupByRefsInSelectValue(
  value: SelectValueExpression,
  groupByClause: GroupBy,
  fields: InternalGroupFields,
): SelectValueExpression {
  if (isConditionalSelect(value)) {
    return new ConditionalSelect(
      value.branches.map((branch) => ({
        condition: replaceGroupByRefsInExpression(
          branch.condition,
          groupByClause,
          fields,
        ),
        value: replaceGroupByRefsInSelectValue(
          branch.value,
          groupByClause,
          fields,
        ),
      })),
      value.defaultValue === undefined
        ? undefined
        : replaceGroupByRefsInSelectValue(
            value.defaultValue,
            groupByClause,
            fields,
          ),
    )
  }

  if (isNestedSelectObject(value)) {
    const transformed: Select = {}
    for (const [key, entry] of Object.entries(value)) {
      transformed[key] = replaceGroupByRefsInSelectValue(
        entry as SelectValueExpression,
        groupByClause,
        fields,
      )
    }
    return transformed
  }

  return replaceGroupByRefsInExpression(value, groupByClause, fields)
}

function replaceGroupByRefsInExpression(
  expr: BasicExpression,
  groupByClause: GroupBy,
  fields: InternalGroupFields,
): BasicExpression
function replaceGroupByRefsInExpression(
  expr: SelectValueExpression,
  groupByClause: GroupBy,
  fields: InternalGroupFields,
): SelectValueExpression
function replaceGroupByRefsInExpression(
  expr: SelectValueExpression,
  groupByClause: GroupBy,
  fields: InternalGroupFields,
): SelectValueExpression {
  // A group expression, a ref or a computed one, reads the group's value.
  const groupIndex = groupByClause.findIndex((groupExpr) =>
    expressionsEqual(expr, groupExpr),
  )
  if (groupIndex !== -1)
    return new PropRef(
      [fields.groupValuesNamespace, fields.groupValues[groupIndex]!],
      SELECTED_RESULT_SCOPE,
    )

  if (expr.type === `func`) {
    return new Func(
      expr.name,
      expr.args.map((arg) =>
        replaceGroupByRefsInExpression(arg, groupByClause, fields),
      ),
    )
  }

  return expr
}

function compileGroupedSelectValue(
  value: SelectValueExpression,
): (row: NamespacedRow) => any {
  if (isConditionalSelect(value)) {
    return compileGroupedConditionalSelect(value)
  }

  if (isNestedSelectObject(value)) {
    return compileGroupedSelectObject(value)
  }

  if (!isExpressionLike(value)) {
    return () => value
  }

  return compileExpression(value as BasicExpression)
}

/** Spreads and nested includes were rejected before compilation. */
function compileGroupedSelectObject(
  obj: Select,
): (row: NamespacedRow) => Record<string, any> {
  const entries = Object.entries(obj).map(
    ([key, value]) =>
      [key, compileGroupedSelectValue(value as SelectValueExpression)] as const,
  )
  return (row) => {
    const result: Record<string, any> = {}
    for (const [key, value] of entries) result[key] = value(row)
    return result
  }
}

function compileGroupedConditionalSelect(
  conditional: ConditionalSelect,
): (row: NamespacedRow) => any {
  const branches = conditional.branches.map((branch) => ({
    condition: compileExpression(branch.condition),
    value: compileGroupedSelectValue(branch.value),
  }))
  const defaultValue =
    conditional.defaultValue === undefined
      ? undefined
      : compileGroupedSelectValue(conditional.defaultValue)

  return (row) => {
    for (const branch of branches) {
      if (isCaseWhenConditionTrue(branch.condition(row))) {
        return branch.value(row)
      }
    }

    return defaultValue?.(row)
  }
}

function isNestedSelectObject(value: unknown): value is Select {
  return (
    value != null &&
    typeof value === `object` &&
    !Array.isArray(value) &&
    !isRefProxy(value) &&
    !isExpressionLike(value)
  )
}

function isConditionalSelect(value: unknown): value is ConditionalSelect {
  return (
    value instanceof ConditionalSelect ||
    (value != null &&
      typeof value === `object` &&
      (value as { type?: string }).type === `conditionalSelect`)
  )
}

/**
 * Checks if two aggregate expressions are equal
 */
function aggregatesEqual(agg1: Aggregate, agg2: Aggregate): boolean {
  return (
    agg1.name === agg2.name &&
    agg1.args.length === agg2.args.length &&
    agg1.args.every((arg, i) => expressionsEqual(arg, agg2.args[i]!))
  )
}
