/**
 * Controlled adapter response selection, separate from the pagination model.
 * These functions interpret the actual immutable request. They do not compute
 * an expected public window or inspect the collection's installed rows.
 */
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import type { LoadSubsetOptions } from '../../src/types.js'
import type { PageRow } from './pagination-support.js'

export type PrefixProviderStrategy = `cursor` | `offset`
export type PrefixProviderAnswer = {
  rows: Array<PageRow>
  usedEncoding: PrefixProviderStrategy
}

export function selectReversePrefixAnswer(
  backend: ReadonlyArray<PageRow>,
  request: LoadSubsetOptions,
  strategy: PrefixProviderStrategy,
): PrefixProviderAnswer {
  // This fact is the branch used below, not the configured provider policy.
  // Cursor policy without an actual cursor legally uses offset transport.
  const usedEncoding =
    strategy === `cursor` && request.cursor !== undefined ? `cursor` : `offset`
  // where is the main scope for either legal transport. Cursor transport uses
  // the strict leading suffix; core separately requests the boundary tie.
  const predicates = [
    request.where,
    usedEncoding === `cursor` ? request.cursor?.whereFrom : undefined,
  ].filter((predicate) => predicate !== undefined)
  let answer = backend.filter((row) =>
    predicates.every(
      (predicate) => evaluateReferenceExpression(predicate, row) === true,
    ),
  )
  if (request.orderBy) {
    answer.sort((left, right) => {
      for (const term of request.orderBy!) {
        const a = evaluateReferenceExpression(term.expression, left)
        const b = evaluateReferenceExpression(term.expression, right)
        if (typeof a !== `number` || typeof b !== `number`)
          throw new Error(`Reverse-prefix fixture received a non-numeric order`)
        const compared = a < b ? -1 : a > b ? 1 : 0
        if (compared !== 0)
          return term.compareOptions.direction === `asc` ? compared : -compared
      }
      return left.id - right.id
    })
  }
  // These encodings are alternatives. In particular, an offset provider must
  // honor the offset even when core also supplies cursor expressions.
  if (usedEncoding === `offset`) answer = answer.slice(request.offset ?? 0)
  return {
    rows: answer.slice(0, request.limit).map((row) => ({ ...row })),
    usedEncoding,
  }
}
