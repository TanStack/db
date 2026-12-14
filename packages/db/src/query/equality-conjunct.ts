import { normalizeValue } from '../utils/comparison.js'
import { isVirtualPropName } from '../virtual-props.js'
import type { BasicExpression, PropRef } from './ir.js'

type Row = Record<string, unknown>

export type EqualityValue = string | number | boolean

/** Scalar keys supported by equality filters and pooled partitions. */
export function equalityValue(value: unknown): EqualityValue | undefined {
  const normalized: unknown = normalizeValue(value)
  if (
    typeof normalized === `string` ||
    typeof normalized === `number` ||
    typeof normalized === `boolean`
  )
    return normalized
  return undefined
}

export function readPath(
  row: Row,
  path: Array<string>,
  propagateError = false,
): unknown {
  try {
    if (path.length === 1) return row[path[0]!]
    let value: unknown = row
    for (const segment of path) value = (value as Row | undefined)?.[segment]
    return value
  } catch (error) {
    if (propagateError) throw error
    // The full predicate treats a throwing read as false.
    return undefined
  }
}

/** Match either orientation of eq(field, literal) and normalize the literal once. */
export function equalityConjunct(
  expression: BasicExpression,
  rowPath: (ref: PropRef) => Array<string> | undefined,
) {
  if (expression.type !== `func` || expression.name !== `eq`) return undefined
  const args = expression.args
  if (args.length !== 2) return undefined
  const reversed = args[0]!.type === `val`
  const ref = args[reversed ? 1 : 0]!
  const literal = args[reversed ? 0 : 1]!
  if (ref.type !== `ref` || literal.type !== `val`) return undefined
  const path = rowPath(ref)
  if (!path?.length || isVirtualPropName(path[0]!)) return undefined
  const raw = literal.value
  const value = equalityValue(raw)
  return value === undefined
    ? undefined
    : { path, value, direct: value === raw }
}
