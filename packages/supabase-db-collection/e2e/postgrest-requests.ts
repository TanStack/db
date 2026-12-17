/**
 * Read a PostgREST request back as the `LoadSubsetOptions` it stands for, so
 * `paginationRequestsOracle` can judge what the Supabase backend received.
 * This is the e2e harness's own reading of the PostgREST query string, not
 * the adapter's: it parses `order` (`col.asc.nullsfirst`), `limit`, column
 * filters (`col=op.value`, `col=not.op.value`) and logic groups (`or=(...)`,
 * `and(...)`, `not.or(...)`), and types each value by the e2e table's column.
 * PostgREST names no collation, so an order term carries none: the backend
 * collates as the query asks (the e2e tables use "C", code-point order, which
 * agrees with `stringSort: 'lexical'` on the generated fixtures).
 *
 * The adapter writes every term of a query's order with its null placement
 * (`col.asc.nullsfirst`), and pages a read past PostgREST's row cap with the
 * key columns appended without one (`id.asc`) so the pages agree. Those key
 * terms are the adapter's paging, not the subset's order, so they are left
 * out; a page whose order is only key terms pages through a subset with no
 * order, which the core never limits, so it reads as unlimited.
 */
import type { LoadSubsetOptions } from '@tanstack/db'

type Node =
  | { type: `ref`; path: Array<string> }
  | { type: `val`; value: unknown }
  | { type: `func`; name: string; args: Array<Node> }

const numbers = new Set([`age`, `viewCount`])
const booleans = new Set([`isActive`])
const dates = new Set([`createdAt`, `deletedAt`, `publishedAt`])

/** A PostgREST value as the column's TanStack DB value. */
function typed(column: string, text: string): unknown {
  if (numbers.has(column)) return Number(text)
  if (booleans.has(column)) return text === `true`
  if (dates.has(column)) return new Date(text)
  if (column === `largeViewCount`) return BigInt(text)
  return text
}

/** Split on commas outside parentheses and double quotes. */
function splitTop(text: string): Array<string> {
  const parts: Array<string> = []
  let depth = 0
  let quoted = false
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === `\\` && quoted) i++
    else if (char === `"`) quoted = !quoted
    else if (!quoted && char === `(`) depth++
    else if (!quoted && char === `)`) depth--
    else if (!quoted && depth === 0 && char === `,`) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts.filter((part) => part !== ``)
}

const unquote = (text: string) =>
  text.startsWith(`"`) && text.endsWith(`"`)
    ? text.slice(1, -1).replace(/\\(.)/g, `$1`)
    : text

const call = (name: string, ...args: Array<Node>): Node => ({
  type: `func`,
  name,
  args,
})

/** `op.value` for `column`, with an optional `not.` prefix. */
function condition(column: string, operation: string): Node {
  if (operation.startsWith(`not.`))
    return call(`not`, condition(column, operation.slice(4)))
  const dot = operation.indexOf(`.`)
  const op = operation.slice(0, dot)
  const value = operation.slice(dot + 1)
  const ref: Node = { type: `ref`, path: [column] }
  if (op === `is`)
    return value === `null`
      ? call(`isNull`, ref)
      : call(`eq`, ref, { type: `val`, value: value === `true` })
  if (op === `in`)
    return call(`in`, ref, {
      type: `val`,
      value: splitTop(value.slice(1, -1)).map((item) =>
        typed(column, unquote(item)),
      ),
    })
  return call(op, ref, { type: `val`, value: typed(column, unquote(value)) })
}

/** One element of a logic group: `col.op.value` or a nested group. */
function element(text: string): Node {
  const group = /^(not\.)?(and|or)\((.*)\)$/s.exec(text)
  if (group) {
    const node = call(group[2]!, ...splitTop(group[3]!).map(element))
    return group[1] ? call(`not`, node) : node
  }
  const dot = text.indexOf(`.`)
  return condition(text.slice(0, dot), text.slice(dot + 1))
}

/** The `LoadSubsetOptions` a PostgREST query string stands for. */
export function postgrestRequestToLoadSubsetOptions(
  search: string,
): LoadSubsetOptions {
  const params = new URLSearchParams(search)
  const conjuncts: Array<Node> = []
  let limit: number | undefined
  let orderBy: Array<unknown> | undefined
  for (const [key, value] of params) {
    if (key === `select` || key === `offset`) continue
    if (key === `limit`) limit = Number(value)
    else if (key === `order`)
      orderBy = value
        .split(`,`)
        .filter((term) => term.split(`.`).length === 3)
        .map((term) => {
          const [column, direction, nulls] = term.split(`.`)
          return {
            expression: { type: `ref`, path: [column!] },
            compareOptions: {
              direction,
              nulls: nulls === `nullsfirst` ? `first` : `last`,
            },
          }
        })
    else if (
      key === `or` ||
      key === `and` ||
      key === `not.or` ||
      key === `not.and`
    )
      conjuncts.push(element(`${key}${value}`))
    else conjuncts.push(condition(key, value))
  }
  const where =
    conjuncts.length === 0
      ? undefined
      : conjuncts.length === 1
        ? conjuncts[0]
        : call(`and`, ...conjuncts)
  if (orderBy?.length === 0) {
    orderBy = undefined
    limit = undefined
  }
  return {
    ...(where === undefined ? {} : { where }),
    ...(orderBy === undefined ? {} : { orderBy }),
    ...(limit === undefined ? {} : { limit }),
  } as unknown as LoadSubsetOptions
}
