// Structural input lets recording drivers carry the same expression semantics
// as plain data. Production IR classes also satisfy this shape; evaluation is
// unchanged and depends only on these public expression operands.
export type ReferenceExpression =
  | { type: 'val'; value: unknown }
  | { type: 'ref'; path: ReadonlyArray<string> }
  | { type: 'func'; name: string; args: ReadonlyArray<ReferenceExpression> }

function compareReferenceValues(left: unknown, right: unknown): number {
  if (left === right) return 0
  if (typeof left === `number` && typeof right === `number`) {
    return left < right ? -1 : 1
  }
  if (typeof left === `string` && typeof right === `string`) {
    return left < right ? -1 : 1
  }
  throw new Error(`reference comparison requires like-typed numbers or strings`)
}

/** Evaluate the BasicExpression subset used by test-only reference models. */
export function evaluateReferenceExpression(
  expression: ReferenceExpression,
  row: object,
): unknown {
  if (expression.type === `val`) return expression.value
  if (expression.type === `ref`) {
    let value: unknown = row
    for (const segment of expression.path) {
      if (typeof value !== `object` || value === null) return undefined
      value = (value as Record<string, unknown>)[segment]
    }
    return value
  }

  const args = expression.args.map((argument) =>
    evaluateReferenceExpression(argument, row),
  )
  switch (expression.name) {
    case `and`:
      return args.every(Boolean)
    case `or`:
      return args.some(Boolean)
    case `not`:
      return !args[0]
    case `isNull`:
      return args[0] === null
    case `isUndefined`:
      return args[0] === undefined
    case `eq`:
      if (args[0] == null || args[1] == null) return null
      return args[0] === args[1]
    case `gt`:
      if (args[0] == null || args[1] == null) return null
      return compareReferenceValues(args[0], args[1]) > 0
    case `gte`:
      if (args[0] == null || args[1] == null) return null
      return compareReferenceValues(args[0], args[1]) >= 0
    case `lt`:
      if (args[0] == null || args[1] == null) return null
      return compareReferenceValues(args[0], args[1]) < 0
    case `lte`:
      if (args[0] == null || args[1] == null) return null
      return compareReferenceValues(args[0], args[1]) <= 0
    case `in`:
      if (!Array.isArray(args[1])) throw new Error(`IN requires an array`)
      return args[1].includes(args[0])
    default:
      throw new Error(`unsupported reference expression: ${expression.name}`)
  }
}
