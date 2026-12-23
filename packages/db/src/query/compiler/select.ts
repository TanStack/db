import { map } from '@tanstack/db-ivm'
import {
  ConditionalSelect,
  PropRef,
  Value as ValClass,
  isExpressionLike,
} from '../ir.js'
import { UnsafeAliasPathError } from '../../errors.js'
import { compileExpression, isCaseWhenConditionTrue } from './evaluators.js'
import type { BasicExpression, Select, SelectValueExpression } from '../ir.js'
import type { NamespacedAndKeyedStream, NamespacedRow } from '../../types.js'

/**
 * Type for operations array used in select processing
 */
type SelectOp = (
  row: NamespacedRow,
  result: Record<string, unknown>,
  owned: WeakSet<object>,
) => void

// Only compiler-created Value instances are wrappers. User rows may have
// ordinary `type` and `value` fields with the same shape.
export function unwrapValue(input: unknown): unknown {
  return input instanceof ValClass ? input.value : input
}

const UNSAFE_ALIAS_SEGMENTS = new Set([`__proto__`, `prototype`, `constructor`])

function assertSafeAliasSegments(segments: ReadonlyArray<string>): void {
  for (const seg of segments) {
    if (UNSAFE_ALIAS_SEGMENTS.has(seg)) {
      throw new UnsafeAliasPathError(seg)
    }
  }
}

// A source spread copies enumerable own data, including user symbols. Assigning
// directly on plain targets preserves V8 fast properties while defining fields
// that exist on Object.prototype or on Array targets avoids invoking inherited
// setters or clobbering array length attributes.
function mergeSourceFields(target: object, source: object): void {
  const isArray = Array.isArray(target)
  const record = target as Record<PropertyKey, unknown>
  const src = source as Record<PropertyKey, unknown>
  for (const key of Object.keys(source)) {
    const value = unwrapValue(src[key])
    if (isArray || key in Object.prototype) defineSelectField(target, key, value)
    else record[key] = value
  }
  for (const key of Object.getOwnPropertySymbols(source)) {
    if (!Object.prototype.propertyIsEnumerable.call(source, key)) continue
    const value = unwrapValue(src[key])
    if (isArray || key in Object.prototype) defineSelectField(target, key, value)
    else record[key] = value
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
    const isArray = Array.isArray(next)
    const destination = isArray ? new Array<unknown>(next.length) : {}
    if (isArray) {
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
  const key = path[path.length - 1]!
  if (path.length === 1 && compiled) {
    return (row, result) => {
      const value = unwrapValue(compiled(row))
      // An inherited accessor can appear after compilation, even between rows.
      if (key in Object.prototype) defineSelectField(result, key, value)
      else result[key] = value
    }
  }
  const parent = path.slice(0, -1)
  return (row, result, owned) => {
    const target = ownedDestination(result, parent, owned)
    if (compiled)
      return defineSelectField(target, key, unwrapValue(compiled(row)))
    const value = {}
    owned.add(value)
    defineSelectField(target, key, value)
  }
}

export function compileSelect(select: Select) {
  return isNestedSelectObject(select)
    ? compileSelectObject(select as Record<string, any>)
    : compileSelectValue(select as SelectValueExpression)
}

/** Preserve the original namespaced row for ORDER BY access. */
export function processSelect(
  pipeline: NamespacedAndKeyedStream,
  compiled: (row: NamespacedRow) => unknown,
): NamespacedAndKeyedStream {
  return pipeline.pipe(
    map(([key, namespacedRow]): [unknown, NamespacedRow] => {
      // Selections evaluate before copying the namespace.
      const $selected = compiled(namespacedRow) as Record<string, unknown>
      return [key, { ...namespacedRow, $selected }]
    }),
  )
}

function compileSelectObject(
  obj: Record<string, any>,
): (row: NamespacedRow) => any {
  const ops: Array<SelectOp> = []
  let initialRootSpread: ((row: NamespacedRow) => unknown) | undefined
  const needsOwned = addFromObject([], obj, ops, (source) => {
    initialRootSpread = source
  })

  return (row) => {
    let selectResults: Record<string, unknown>
    if (initialRootSpread) {
      // Object spread uses CopyDataProperties: it copies enumerable own string
      // and symbol keys without invoking Object.prototype setters and keeps
      // V8 fast properties via CloneObjectIC.
      const value = initialRootSpread(row)
      selectResults =
        value && typeof value === `object`
          ? { ...(value as Record<string, unknown>) }
          : {}
    } else {
      selectResults = {}
    }
    // Only children can be borrowed. Traversal always starts at our own root.
    const owned = needsOwned
      ? new WeakSet<object>()
      : (undefined as unknown as WeakSet<object>)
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
    const val = value.value
    return () => val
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
function isNestedSelectObject(obj: unknown): boolean {
  // A shallow copy of a conditional loses its prototype but still selects a value.
  return (
    obj !== null &&
    typeof obj === `object` &&
    !isExpressionLike(obj) &&
    !isConditionalSelectValue(obj)
  )
}

const SPREAD_SENTINEL = `__SPREAD_SENTINEL__`

/**
 * Helper function to process select objects and build operations array
 */
function addFromObject(
  prefixPath: Array<string>,
  obj: any,
  ops: Array<SelectOp>,
  onInitialRootSpread?: (source: (row: NamespacedRow) => unknown) => void,
): boolean {
  let needsOwned = prefixPath.length > 0
  let canUseInitialSpread =
    prefixPath.length === 0 && onInitialRootSpread !== undefined
  // Each destination segment is validated once, before private operations
  // capture its path. A spread uses only the already-validated parent path.
  for (const [key, value] of Object.entries(obj)) {
    if (key.startsWith(SPREAD_SENTINEL)) {
      const rest = key.slice(SPREAD_SENTINEL.length)
      const splitIndex = rest.lastIndexOf(`__`)
      const pathStr = splitIndex >= 0 ? rest.slice(0, splitIndex) : rest
      const isRefExpr = (value as { type?: unknown } | null)?.type === `ref`
      const source =
        pathStr.includes(`.`) || isRefExpr
          ? compileExpression(
              isRefExpr
                ? (value as BasicExpression)
                : (new PropRef(
                    pathStr.split(`.`),
                    pathStr.split(`.`)[0],
                  ) as BasicExpression),
            )
          : (row: NamespacedRow) => row[pathStr]
      if (canUseInitialSpread && onInitialRootSpread) {
        onInitialRootSpread(source)
        canUseInitialSpread = false
      } else {
        ops.push(mergeOp(prefixPath, source))
      }
      continue
    }
    canUseInitialSpread = false

    const segments = key.split(`.`)
    assertSafeAliasSegments(segments)
    const targetPath = [...prefixPath, ...segments]
    if (isNestedSelectObject(value)) {
      // An authored object replaces any value supplied by an earlier spread.
      needsOwned = true
      ops.push(destinationOp(targetPath))
      addFromObject(targetPath, value, ops)
      continue
    }
    if (targetPath.length > 1) needsOwned = true
    ops.push(
      destinationOp(
        targetPath,
        compileSelectValue(value as SelectValueExpression | null | undefined),
      ),
    )
  }
  return needsOwned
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
