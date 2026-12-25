import {
  Func,
  PropRef,
  Value,
  getPropRefPropertyPath,
  getPropRefSourceAlias,
} from '../ir.js'

import type { BasicExpression, OrderBy } from '../ir.js'

/** Extracts the source aliases referenced by an expression. */
export function getSourceAliasesFromExpression(
  expr: BasicExpression,
): Set<string> {
  switch (expr.type) {
    case `ref`: {
      const sourceAlias = getPropRefSourceAlias(expr) ?? expr.path[0]
      return new Set(sourceAlias ? [sourceAlias] : [])
    }
    case `func`: {
      const sourceAliases = new Set<string>()
      for (const arg of expr.args) {
        for (const alias of getSourceAliasesFromExpression(arg)) {
          sourceAliases.add(alias)
        }
      }
      return sourceAliases
    }
    default:
      return new Set()
  }
}

/**
 * Normalizes a WHERE clause expression by removing table aliases from property references.
 *
 * This function recursively traverses an expression tree and creates new BasicExpression
 * instances with normalized paths. The main transformation is removing the collection alias
 * from property reference paths (e.g., `['user', 'id']` becomes `['id']` when `collectionAlias`
 * is `'user'`), which is needed when converting query-level expressions to collection-level
 * expressions for subscriptions.
 *
 * @param whereClause - The WHERE clause expression to normalize
 * @param collectionAlias - The alias of the collection being filtered (to strip from paths)
 * @returns A new BasicExpression with normalized paths
 *
 * @example
 * // Input: ref with path ['user', 'id'] where collectionAlias is 'user'
 * // Output: ref with path ['id']
 */
export function normalizeExpressionPaths(
  whereClause: BasicExpression<boolean>,
  collectionAlias: string,
): BasicExpression<boolean> {
  const normalizeLeaf = (node: BasicExpression): BasicExpression => {
    if (node.type === `val`) {
      return new Value(node.value)
    }
    if (node.type === `ref`) {
      const path = node.path
      const sourceAlias = getPropRefSourceAlias(node)
      if (Array.isArray(path)) {
        if (sourceAlias === collectionAlias) {
          return new PropRef(getPropRefPropertyPath(node))
        } else if (sourceAlias !== undefined) {
          return new PropRef(path, sourceAlias)
        } else if (path[0] === collectionAlias && path.length > 1) {
          // Remove the table alias from the path for single-collection queries
          return new PropRef(path.slice(1))
        } else if (path.length === 1 && path[0] !== undefined) {
          // Single field reference
          return new PropRef([path[0]])
        }
      }
      // Fallback for non-array paths
      return new PropRef(Array.isArray(path) ? path : [String(path)])
    }
    return node
  }

  if (whereClause.type !== `func`) {
    return normalizeLeaf(whereClause) as BasicExpression<boolean>
  }

  type Frame = {
    expr: Func
    nextArgIndex: number
    args: Array<BasicExpression>
  }
  const stack: Array<Frame> = [
    {
      expr: whereClause,
      nextArgIndex: 0,
      args: new Array<BasicExpression>(whereClause.args.length),
    },
  ]
  let completed: BasicExpression = whereClause

  while (stack.length > 0) {
    const top = stack[stack.length - 1]!
    if (top.nextArgIndex < top.expr.args.length) {
      const arg = top.expr.args[top.nextArgIndex]!
      if (arg.type === `func`) {
        stack.push({
          expr: arg,
          nextArgIndex: 0,
          args: new Array<BasicExpression>(arg.args.length),
        })
      } else {
        top.args[top.nextArgIndex] = normalizeLeaf(arg)
        top.nextArgIndex++
      }
    } else {
      stack.pop()
      completed = new Func(top.expr.name, top.args)
      if (stack.length > 0) {
        const parent = stack[stack.length - 1]!
        parent.args[parent.nextArgIndex] = completed
        parent.nextArgIndex++
      }
    }
  }

  return completed as BasicExpression<boolean>
}

export function normalizeOrderByPaths(
  orderBy: OrderBy,
  collectionAlias: string,
): OrderBy {
  const normalizedOrderBy = orderBy.map((clause) => {
    const basicExp = normalizeExpressionPaths(
      clause.expression,
      collectionAlias,
    )

    return {
      ...clause,
      expression: basicExp,
    }
  })

  return normalizedOrderBy
}
