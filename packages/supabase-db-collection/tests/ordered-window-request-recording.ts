import type { CursorExpressions } from '@tanstack/db'

export type CursorRequestPhase =
  string | { current: Array<string>; from: Array<string> }

// This recorder handles the oracle's authored, single-column native cursors.
// The cursor terms identify siblings; production request timing does not.
function cursorParameter(
  expression: CursorExpressions[`whereCurrent`],
): readonly [string, string] {
  if (
    expression.type !== `func` ||
    ![`eq`, `gt`, `lt`].includes(expression.name)
  )
    throw new Error(`The request recorder requires a native cursor comparison`)
  const [column, boundary] = expression.args
  if (
    column?.type !== `ref` ||
    column.path.length !== 1 ||
    boundary?.type !== `val` ||
    typeof boundary.value !== `number`
  )
    throw new Error(`The request recorder requires one numeric cursor column`)
  return [column.path[0]!, `${expression.name}.${boundary.value}`]
}

/**
 * The adapter may interleave the cursor's two disjoint reads. Their page
 * sequences remain ordered, as do requests outside those two predicates.
 * Each such request is a barrier: a later cursor phase cannot merge into an
 * earlier one. Arrays retain every occurrence and its exact search string;
 * only the cross-branch start order is absent from this observation.
 */
export function recordCursorRequests(
  requests: ReadonlyArray<URL>,
  cursor: CursorExpressions,
): Array<CursorRequestPhase> {
  const current = cursorParameter(cursor.whereCurrent)
  const from = cursorParameter(cursor.whereFrom)
  const phases: Array<CursorRequestPhase> = []
  let phase: Exclude<CursorRequestPhase, string> | undefined
  for (const request of requests) {
    const branch =
      request.searchParams.get(current[0]) === current[1]
        ? `current`
        : request.searchParams.get(from[0]) === from[1]
          ? `from`
          : undefined
    if (branch === undefined) {
      phases.push(request.search)
      phase = undefined
    } else {
      if (!phase) {
        phase = { current: [], from: [] }
        phases.push(phase)
      }
      phase[branch].push(request.search)
    }
  }
  return phases
}
