import {
  EmptyReferencePathError,
  UnknownExpressionTypeError,
  UnknownFunctionError,
} from '../../errors.js'
import { getPropRefPropertyPath, getPropRefSourceAlias } from '../ir.js'
import {
  PARENT_PROJECTION_NOT_FOUND,
  getParentContextProjectedValue,
} from '../equality-value-identity.js'
import { getNamespacedRouteMetadata } from './route-metadata.js'
import {
  getFallbackFuncCompiler,
  getFuncCompiler,
} from './func-registry.js'
import {
  compileAnd,
  compileArray,
  compileEq,
  isCaseWhenConditionTrue,
} from './func-evaluators.js'
import type { BasicExpression, Func, PropRef } from '../ir.js'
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
  const compiledFn = compileExpressionInternal(expr, isSingleRow)
  return compiledFn
}

/**
 * Compiles a single-row expression into an optimized evaluator function.
 */
export function compileSingleRowExpression(
  expr: BasicExpression,
): CompiledSingleRowExpression {
  const compiledFn = compileExpressionInternal(expr, true)
  return compiledFn as CompiledSingleRowExpression
}

/**
 * Internal unified expression compiler that handles both namespaced and single-row evaluation
 */
function compileExpressionInternal(
  expr: BasicExpression,
  isSingleRow: boolean,
): (data: any) => any {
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
      // For functions, use the unified compiler
      return compileFunction(expr, isSingleRow)
    }

    default:
      throw new UnknownExpressionTypeError((expr as any).type)
  }
}

/**
 * Compiles a reference expression into an optimized evaluator
 */
function compileRef(ref: PropRef): CompiledExpression {
  const explicitAlias = getPropRefSourceAlias(ref)
  const [legacyNamespace, ...legacyPropertyPath] = ref.path
  const namespace = explicitAlias ?? legacyNamespace
  const propertyPath =
    explicitAlias === undefined
      ? legacyPropertyPath
      : getPropRefPropertyPath(ref)
  if (!namespace) {
    throw new EmptyReferencePathError()
  }

  const projectedBindingKey = ref.bindingId
    ? JSON.stringify([ref.bindingId, propertyPath])
    : undefined
  const projectedParentValue = projectedBindingKey
    ? (row: NamespacedRow) =>
        getParentContextProjectedValue(
          getNamespacedRouteMetadata(row, namespace)?.parentContext,
          projectedBindingKey,
        )
    : undefined

  const readFromRoot = (root: any) => {
    if (propertyPath.length === 0) return root
    if (propertyPath.length === 1) return root?.[propertyPath[0]!]
    let value: any = root
    for (const prop of propertyPath) {
      if (value == null) return value
      value = value[prop]
    }
    return value
  }

  if (namespace === `$selected` || !projectedParentValue) {
    return (namespacedRow) => readFromRoot((namespacedRow as any)[namespace])
  }

  return (namespacedRow) => {
    const projected = projectedParentValue(namespacedRow)
    return projected !== PARENT_PROJECTION_NOT_FOUND
      ? projected
      : readFromRoot(namespacedRow[namespace])
  }
}

/**
 * Compiles a reference expression for single-row evaluation
 */
function compileSingleRowRef(ref: PropRef): CompiledSingleRowExpression {
  const propertyPath = getPropRefPropertyPath(ref)

  // This function works for all path lengths including empty path
  return (item) => {
    let value: any = item
    for (const prop of propertyPath) {
      if (value == null) {
        return value
      }
      value = value[prop]
    }
    return value
  }
}

function getCoreFuncCompiler(name: string) {
  if (name === `eq`) return compileEq
  if (name === `and`) return compileAnd
  if (name === `array`) return compileArray
  return getFallbackFuncCompiler(name)
}

/**
 * Compiles a function expression for both namespaced and single-row evaluation
 */
function compileFunction(func: Func, isSingleRow: boolean): (data: any) => any {
  // Pre-compile all arguments using the appropriate compiler
  const compiledArgs = func.args.map((arg) =>
    compileExpressionInternal(arg, isSingleRow),
  )
  const compiler = getFuncCompiler(func) ?? getCoreFuncCompiler(func.name)
  if (!compiler) {
    throw new UnknownFunctionError(func.name)
  }
  return compiler(compiledArgs, func)
}
