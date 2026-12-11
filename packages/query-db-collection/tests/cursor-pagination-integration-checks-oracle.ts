/**
 * The opaque-pager integration provider uses offset transport. Cursor hints
 * must still describe the same numeric leading boundary as the request:
 * whereCurrent matches its rank tie and whereFrom matches its strict successor
 * in the declared direction. Equivalent Boolean IR is permitted. The value
 * oracle remains the complete filter/sort/slice in cursor-pagination/model-oracle.
 *
 * These checks judge the controlled provider seam, not general predicate IR.
 * They support finite numeric rank/ID references, comparisons, null checks and
 * Boolean composition. Boundary-centered probes include the boundary itself,
 * both neighboring sides, fractional neighbors and every backend row. A bad
 * nested branch cannot hide behind an empty or exhausted backend. Unknown
 * expressions reject instead of silently broadening the provider's answer.
 */
import type { LoadSubsetOptions } from '@tanstack/db'
import type { Row } from './cursor-pagination/model-oracle.js'

type Expression = NonNullable<LoadSubsetOptions[`where`]>
type Cursor = NonNullable<LoadSubsetOptions[`cursor`]>

function evaluate(expression: Expression, row: Row): unknown {
  if (expression.type === `val`) return expression.value
  if (expression.type === `ref`) {
    if (
      expression.path.length !== 1 ||
      ![`rank`, `id`].includes(expression.path[0]!)
    )
      throw new Error(`Unsupported fixture cursor reference`)
    return row[expression.path[0] as `rank` | `id`]
  }
  const args = expression.args.map((arg) => evaluate(arg, row))
  const left = args[0]
  const right = args[1]
  const arity = (count: number) => {
    if (args.length !== count)
      throw new Error(`Unsupported fixture cursor arity for ${expression.name}`)
  }
  switch (expression.name) {
    case `eq`:
      arity(2)
      return left == null || right == null ? null : left === right
    case `gt`:
    case `gte`:
    case `lt`:
    case `lte`:
      arity(2)
      if (left == null || right == null) return null
      if (typeof left !== `number` || typeof right !== `number`)
        throw new Error(`Fixture cursor comparison requires numeric operands`)
      return expression.name === `gt`
        ? left > right
        : expression.name === `gte`
          ? left >= right
          : expression.name === `lt`
            ? left < right
            : left <= right
    case `isNull`:
      arity(1)
      return left === null
    case `isUndefined`:
      arity(1)
      return left === undefined
    case `not`:
      arity(1)
      return left == null ? null : !left
    case `or`:
      return args.some((arg) => arg === true)
        ? true
        : args.some((arg) => arg == null)
          ? null
          : false
    case `and`:
      return args.some((arg) => arg === false)
        ? false
        : args.some((arg) => arg == null)
          ? null
          : true
    default:
      throw new Error(`Unsupported fixture cursor function ${expression.name}`)
  }
}

export function validateFixtureCursor(
  cursor: Cursor,
  descending: boolean,
  backendRows: ReadonlyArray<Row>,
): void {
  // This fixture's tie reader has always supported one numeric rank equality.
  // Reading that bound does not prescribe the syntax of its successor hint.
  const current = cursor.whereCurrent
  if (
    current.type !== `func` ||
    current.name !== `eq` ||
    current.args.length !== 2 ||
    current.args[0]?.type !== `ref` ||
    current.args[0].path.length !== 1 ||
    current.args[0].path[0] !== `rank` ||
    current.args[1]?.type !== `val` ||
    typeof current.args[1].value !== `number` ||
    !Number.isFinite(current.args[1].value)
  )
    throw new Error(`Unsupported fixture cursor equality boundary`)
  const boundary = current.args[1].value
  const probes = [
    ...backendRows,
    ...[-1, -0.5, 0, 0.5, 1].flatMap((delta) =>
      [-1024, 1024].map((id) => ({ id, rank: boundary + delta, group: 0 })),
    ),
  ]
  for (const row of probes) {
    const equal = evaluate(cursor.whereCurrent, row) === true
    const after = evaluate(cursor.whereFrom, row) === true
    if (equal !== (row.rank === boundary))
      throw new Error(`Fixture cursor equality differs at rank ${row.rank}`)
    if (after !== (descending ? row.rank < boundary : row.rank > boundary))
      throw new Error(`Fixture cursor successor differs at rank ${row.rank}`)
  }
}

export function validateFixtureOrder(
  order: NonNullable<LoadSubsetOptions[`orderBy`]>,
  descending: boolean,
): void {
  const direction = descending ? `desc` : `asc`
  if (
    order.length !== 2 ||
    order.some(
      (term, index) =>
        term.expression.type !== `ref` ||
        term.expression.path.length !== 1 ||
        term.expression.path[0] !== (index === 0 ? `rank` : `id`) ||
        term.compareOptions.direction !== direction,
    )
  )
    throw new Error(`Fixture order must use ${direction} rank then ID`)
}
