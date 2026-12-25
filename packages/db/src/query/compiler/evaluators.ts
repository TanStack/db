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
import { getRouteMetadata } from './route-metadata.js'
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
      // Flatten associative `and`/`or` chains iteratively so deeply nested
      // conjunctions/disjunctions compile without overflowing the call stack.
      let rawArgs = expr.args
      if (expr.name === `and` || expr.name === `or`) {
        const flat: Array<BasicExpression> = []
        const stack: Array<BasicExpression> = []
        for (let i = expr.args.length - 1; i >= 0; i--)
          stack.push(expr.args[i]!)
        while (stack.length > 0) {
          const item = stack.pop()!
          if (
            item.type === `func` &&
            item.name === expr.name &&
            item.args.length > 0
          ) {
            for (let i = item.args.length - 1; i >= 0; i--) {
              stack.push(item.args[i]!)
            }
          } else {
            flat.push(item)
          }
        }
        rawArgs = flat
      }
      // Compile every argument before resolving the function, as for received IR.
      const compiledArgs = rawArgs.map((arg) =>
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
  const explicitAlias = getPropRefSourceAlias(ref)
  const namespace = explicitAlias ?? ref.path[0]
  if (!namespace) {
    throw new EmptyReferencePathError()
  }
  const propertyPath =
    explicitAlias === undefined
      ? ref.path.slice(1)
      : getPropRefPropertyPath(ref)

  const projectedBindingKey = ref.bindingId
    ? JSON.stringify([ref.bindingId, propertyPath])
    : undefined
  const prop = propertyPath[0]
  const readFromRow: CompiledExpression =
    propertyPath.length === 0
      ? (namespacedRow) => namespacedRow[namespace]
      : propertyPath.length === 1
        ? (namespacedRow) => namespacedRow[namespace]?.[prop!]
        : (namespacedRow) =>
            readPropertyPath(namespacedRow[namespace], propertyPath)

  if (namespace === `$selected` || !projectedBindingKey) {
    return readFromRow
  }

  return (namespacedRow) => {
    const route = getRouteMetadata(namespacedRow)
    if (route !== undefined) {
      const projected = getParentContextProjectedValue(
        route.parentContext,
        projectedBindingKey,
      )
      if (projected !== PARENT_PROJECTION_NOT_FOUND) return projected
    }
    return readFromRow(namespacedRow)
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
