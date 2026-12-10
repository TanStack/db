import { map } from '@tanstack/db-ivm'
import {
  ConditionalSelect,
  PropRef,
  Value as ValClass,
  isExpressionLike,
} from '../ir.js'
import { UnsafeAliasPathError } from '../../errors.js'
import { compilerIdentity, deriveCompilerValue } from './compiler-provenance.js'
import { compileExpression, isCaseWhenConditionTrue } from './evaluators.js'
import type { ValueIdentity } from '../equality-value-identity.js'
import type { BasicExpression, Select, SelectValueExpression } from '../ir.js'
import type {
  KeyedStream,
  NamespacedAndKeyedStream,
  NamespacedRow,
} from '../../types.js'

/**
 * Type for operations array used in select processing
 */
type SelectOp = (
  row: NamespacedRow,
  result: Record<string, unknown>,
  owned: WeakSet<object>,
) => void

const UNSAFE_ALIAS_SEGMENTS = new Set([`__proto__`, `prototype`, `constructor`])

function assertSafeAliasSegments(segments: ReadonlyArray<string>): void {
  for (const seg of segments) {
    if (UNSAFE_ALIAS_SEGMENTS.has(seg)) {
      throw new UnsafeAliasPathError(seg)
    }
  }
}

// A source spread copies enumerable own data, including user symbols. Defining
// fields avoids invoking inherited setters for ordinary source property names.
function mergeSourceFields(target: object, source: object): void {
  for (const key of Reflect.ownKeys(source)) {
    if (!Object.prototype.propertyIsEnumerable.call(source, key)) continue
    defineSelectField(target, key, Reflect.get(source, key))
  }
}

// Only containers created by this evaluation may be modified. A spread or ref
// can borrow a source object, so copy each borrowed destination at most once.
function ownedDestination(
  result: object,
  path: ReadonlyArray<string>,
  owned: WeakSet<object>,
): object {
  let cursor = result
  for (const segment of path) {
    const next = Object.hasOwn(cursor, segment)
      ? Reflect.get(cursor, segment)
      : undefined
    if (next != null && typeof next === `object` && owned.has(next)) {
      cursor = next
      continue
    }
    const destination = Array.isArray(next)
      ? new Array<unknown>(next.length)
      : {}
    if (Array.isArray(next)) {
      Object.setPrototypeOf(destination, Object.getPrototypeOf(next))
    }
    if (next != null && typeof next === `object`) {
      mergeSourceFields(destination, next)
    }
    owned.add(destination)
    defineSelectField(cursor, segment, destination)
    cursor = destination
  }
  return cursor
}

function defineSelectField(
  target: object,
  key: PropertyKey,
  value: unknown,
): void {
  // Owned fields are normalized data. Preserve intrinsic array-length attributes
  // when replacing its value; only newly created fields need ordinary defaults.
  Object.defineProperty(
    target,
    key,
    Object.hasOwn(target, key)
      ? { value }
      : { value, enumerable: true, configurable: true, writable: true },
  )
}

// Destination paths are fixed by compilation. Only a merge evaluates its
// source before traversing the destination; ordinary fields do the reverse.
function mergeOp(
  path: Array<string>,
  source: (row: NamespacedRow) => unknown,
): SelectOp {
  return (row, result, owned) => {
    const value = source(row)
    if (value && typeof value === `object`)
      mergeSourceFields(ownedDestination(result, path, owned), value)
  }
}

function destinationOp(
  path: Array<string>,
  compiled?: (row: NamespacedRow) => unknown,
): SelectOp {
  return (row, result, owned) => {
    const target = ownedDestination(result, path.slice(0, -1), owned)
    if (compiled) {
      defineSelectField(target, path[path.length - 1]!, compiled(row))
      return
    }
    const value = {}
    owned.add(value)
    defineSelectField(target, path[path.length - 1]!, value)
  }
}

/**
 * Processes the SELECT clause and places results in $selected
 * while preserving the original namespaced row for ORDER BY access
 */
export function processSelect(
  pipeline: NamespacedAndKeyedStream,
  select: Select,
  _allInputs: Record<string, KeyedStream>,
  identity: ValueIdentity,
): NamespacedAndKeyedStream {
  const compiled = isNestedSelectObject(select)
    ? (compileReturnedSourceRow(select as Record<string, unknown>) ??
      compileSelectObject(select as Record<string, any>))
    : compileSelectValue(select as SelectValueExpression)
  return pipeline.pipe(
    map(([key, namespacedRow]) => {
      // Object selections evaluate before copying the namespace.
      const selectResults = compiled(namespacedRow)
      const result = { ...namespacedRow, $selected: selectResults }
      return [
        key,
        deriveCompilerValue(
          result,
          compilerIdentity(namespacedRow, identity),
          identity,
        ),
      ]
    }),
  ) as NamespacedAndKeyedStream
}

// The builder spells a returned source alias, `select(({ c }) => c)`, as that
// alias's spread with ID 0; authored spreads count from 1 (ref-proxy.ts). The
// returned row passes through, as it does for `.fn.select(({ c }) => c)`, so a
// downstream callback receives that exact row (maintainer decision,
// 2026-12-09). The reference resolves through its lexical binding, so a
// captured parent row stays the parent's when a child alias shadows it. An
// absent row, such as an unmatched outer-join side, still selects an empty
// object, as its spread does.
function compileReturnedSourceRow(
  select: Record<string, unknown>,
): ((row: NamespacedRow) => unknown) | undefined {
  const [returned, ...others] = Object.keys(select)
  if (
    others.length > 0 ||
    !returned?.startsWith(`__SPREAD_SENTINEL__`) ||
    !returned.endsWith(`__0`)
  )
    return undefined
  const source = compileExpression(select[returned] as PropRef)
  return (row) => {
    const value = source(row)
    return value !== null && typeof value === `object` ? value : {}
  }
}

function compileSelectObject(
  obj: Record<string, any>,
): (row: NamespacedRow) => any {
  const ops: Array<SelectOp> = []
  addFromObject([], obj, ops)

  return (row) => {
    const selectResults: Record<string, unknown> = {}
    const owned = new WeakSet<object>([selectResults])
    for (const op of ops) op(row, selectResults, owned)
    return selectResults
  }
}

function compileSelectValue(
  value: SelectValueExpression | null | undefined,
): (row: NamespacedRow) => any {
  if (value == null) {
    return () => value
  }

  if (isConditionalSelectValue(value)) {
    return compileConditionalSelect(value)
  }

  if (value instanceof ValClass) {
    return () => value.value
  }

  if (value.type === `includesSubquery`) {
    return () => null
  }

  if (isNestedSelectObject(value)) {
    return compileSelectObject(value)
  }

  if (!isExpressionLike(value)) {
    return () => value
  }

  return compileExpression(value as BasicExpression)
}

function compileConditionalSelect(
  conditional: ConditionalSelect,
): (row: NamespacedRow) => any {
  const branches = conditional.branches.map((branch) => ({
    condition: compileExpression(branch.condition),
    value: compileSelectValue(branch.value),
  }))
  const defaultFn =
    conditional.defaultValue === undefined
      ? undefined
      : compileSelectValue(conditional.defaultValue)

  return (row) => {
    for (const branch of branches) {
      if (isCaseWhenConditionTrue(branch.condition(row))) {
        return branch.value(row)
      }
    }

    return defaultFn !== undefined ? defaultFn(row) : null
  }
}

/**
 * Helper function to check if an object is a nested select object
 *
 * .select({
 *   id: users.id,
 *   profile: { // <-- this is a nested select object
 *     name: users.name,
 *     email: users.email
 *   }
 * })
 */
function isNestedSelectObject(obj: any): boolean {
  return obj && typeof obj === `object` && !isExpressionLike(obj)
}

/**
 * Helper function to process select objects and build operations array
 */
function addFromObject(
  prefixPath: Array<string>,
  obj: any,
  ops: Array<SelectOp>,
) {
  // Each destination segment is validated once, before private operations
  // capture its path. A spread uses only the already-validated parent path.
  for (const [key, value] of Object.entries(obj)) {
    if (!key.startsWith(`__SPREAD_SENTINEL__`)) {
      assertSafeAliasSegments(key.split(`.`))
    }
    if (key.startsWith(`__SPREAD_SENTINEL__`)) {
      const rest = key.slice(`__SPREAD_SENTINEL__`.length)
      const splitIndex = rest.lastIndexOf(`__`)
      const pathStr = splitIndex >= 0 ? rest.slice(0, splitIndex) : rest
      const isRefExpr =
        value &&
        typeof value === `object` &&
        `type` in (value as any) &&
        (value as any).type === `ref`
      if (pathStr.includes(`.`) || isRefExpr) {
        // Merge into the current destination (prefixPath) from the referenced source path
        const targetPath = [...prefixPath]
        const path = pathStr.split(`.`)
        const expr = isRefExpr
          ? (value as BasicExpression)
          : (new PropRef(path, path[0]) as BasicExpression)
        const compiled = compileExpression(expr)
        ops.push(mergeOp(targetPath, compiled))
      } else {
        // Table-level: pathStr is the alias; merge from namespaced row at the current prefix
        const tableAlias = pathStr
        const targetPath = [...prefixPath]
        ops.push(mergeOp(targetPath, (row) => row[tableAlias]))
      }
      continue
    }

    const expression = value as any
    let compiled: (row: NamespacedRow) => unknown
    if (isConditionalSelectValue(expression)) {
      compiled = compileConditionalSelect(expression)
    } else if (expression && expression.type === `includesSubquery`) {
      // The output layer supplies the child Collection.
      compiled = () => null
    } else if (isNestedSelectObject(expression)) {
      // An authored object replaces any value supplied by an earlier spread.
      const targetPath = [...prefixPath, ...key.split(`.`)]
      ops.push(destinationOp(targetPath))
      addFromObject(targetPath, expression, ops)
      continue
    } else if (expression === undefined || !isExpressionLike(expression)) {
      compiled = () => expression
    } else if (expression instanceof ValClass) {
      // Capture the literal at compilation, as the field path requires.
      const val = expression.value
      compiled = () => val
    } else {
      compiled = compileExpression(expression as BasicExpression)
    }
    ops.push(destinationOp([...prefixPath, ...key.split(`.`)], compiled))
  }
}

function isConditionalSelectValue(value: unknown): value is ConditionalSelect {
  return (
    value instanceof ConditionalSelect ||
    (value != null &&
      typeof value === `object` &&
      (value as { type?: unknown }).type === `conditionalSelect` &&
      Array.isArray((value as { branches?: unknown }).branches))
  )
}
