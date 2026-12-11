import {
  EmptyReferencePathError,
  UnknownExpressionTypeError,
  UnknownFunctionError,
} from '../../errors.js'
import { readsAuthoredSelected } from '../builder/ref-proxy-identity.js'
import { getPropRefPropertyPath } from '../ir.js'
import {
  PARENT_PROJECTION_NOT_FOUND,
  getParentContextProjectedValue,
} from '../equality-value-identity.js'
import {
  SELECTED_SOURCE_VALUE,
  getNamespacedRouteMetadata,
} from './route-metadata.js'
import {
  getBuiltInFuncCompiler,
  isCaseWhenConditionTrue,
} from './func-evaluators.js'
import type { BasicExpression, PropRef } from '../ir.js'
import type { NamespacedRow } from '../../types.js'

export { isCaseWhenConditionTrue }

/**
 * Converts a 3-valued logic result to a boolean for use in WHERE/HAVING filters.
 * In SQL, UNKNOWN (null) values in WHERE clauses exclude rows, matching false behavior.
 *
 * @param result - The 3-valued logic result: true, false, or null (UNKNOWN)
 * @returns true only if result is explicitly true, false otherwise
 *
 * Truth table:
 * - true → true (include row)
 * - false → false (exclude row)
 * - null (UNKNOWN) → false (exclude row, matching SQL behavior)
 */
export function toBooleanPredicate(result: boolean | null): boolean {
  return result === true
}

/**
 * Compiled expression evaluator function type
 */
export type CompiledExpression = (namespacedRow: NamespacedRow) => any

/**
 * Compiled single-row expression evaluator function type
 */
export type CompiledSingleRowExpression = (item: Record<string, unknown>) => any

/**
 * Compiles an expression into an optimized evaluator function.
 * This eliminates branching during evaluation by pre-compiling the expression structure.
 */
export function compileExpression(
  expr: BasicExpression,
  isSingleRow: boolean = false,
): CompiledExpression | CompiledSingleRowExpression {
  switch (expr.type) {
    case `val`: {
      // For constant values, return a function that just returns the value
      const value = expr.value
      return () => value
    }

    case `ref`: {
      // For references, compile based on evaluation mode
      return isSingleRow ? compileSingleRowRef(expr) : compileRef(expr)
    }

    case `func`: {
      // Compile every argument before resolving the function, as for received IR.
      const compiledArgs = expr.args.map((arg) =>
        compileExpression(arg, isSingleRow),
      )
      const compiler = getBuiltInFuncCompiler(expr.name)
      if (!compiler) {
        throw new UnknownFunctionError(expr.name)
      }
      return compiler(compiledArgs, expr)
    }

    default:
      throw new UnknownExpressionTypeError((expr as any).type)
  }
}

/**
 * Compiles a single-row expression into an optimized evaluator function.
 */
export function compileSingleRowExpression(
  expr: BasicExpression,
): CompiledSingleRowExpression {
  return compileExpression(expr, true) as CompiledSingleRowExpression
}

/**
 * Compiles a reference expression into an optimized evaluator
 */
function compileRef(ref: PropRef): CompiledExpression {
  const [namespace, ...propertyPath] = ref.path
  if (namespace === undefined) {
    throw new EmptyReferencePathError()
  }

  const projectedBindingKey = ref.bindingId
    ? JSON.stringify([ref.bindingId, propertyPath])
    : undefined
  // An authored source may be named $selected. SELECT keeps that source beside
  // its result so captured bound refs and unbound result refs stay distinct.
  const selectedSource = readsAuthoredSelected(ref)
  const sourceValue = (row: NamespacedRow) =>
    selectedSource && SELECTED_SOURCE_VALUE in row
      ? (row as Record<PropertyKey, unknown>)[SELECTED_SOURCE_VALUE]
      : row[namespace]
  const readFromRow: CompiledExpression = (namespacedRow) => {
    const root = sourceValue(namespacedRow)
    if (propertyPath.length === 0) return root
    if (propertyPath.length === 1)
      return (root as Record<string, unknown> | null | undefined)?.[
        propertyPath[0]!
      ]
    return readPropertyPath(root, propertyPath)
  }

  if (!projectedBindingKey) {
    return readFromRow
  }

  return (namespacedRow) => {
    const projected = getParentContextProjectedValue(
      getNamespacedRouteMetadata(namespacedRow, namespace)?.parentContext,
      projectedBindingKey,
    )
    return projected !== PARENT_PROJECTION_NOT_FOUND
      ? projected
      : readFromRow(namespacedRow)
  }
}

/**
 * Compiles a reference expression for single-row evaluation
 */
function compileSingleRowRef(ref: PropRef): CompiledSingleRowExpression {
  const propertyPath = getPropRefPropertyPath(ref)

  // This function works for all path lengths including empty path
  return (item) => readPropertyPath(item, propertyPath)
}

/** Walk the retained path with the same nullish short circuit in both modes. */
function readPropertyPath(
  value: unknown,
  propertyPath: ReadonlyArray<string>,
): unknown {
  for (const prop of propertyPath) {
    if (value == null) return value
    value = (value as Record<string, unknown>)[prop]
  }
  return value
}
