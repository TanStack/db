// Passive facts for the existing initial ordered-load production drivers.
// This module has no model or judgment. Results are returned and awaited by
// their original callers; observing them adds no wrapper or acquisition gate.
// A bookkeeping failure is retained here and rethrown from the outer production
// driver inside its cleanup region, before any semantic comparison can name it.
import type { LoadSubsetOptions } from '../../src/types.js'
import type { BasicExpression } from '../../src/query/ir.js'

type ResultFact = {
  boundary: `receipt` | `adapter` | `preload`
  request: number | undefined
  result: `literal-true` | `promise`
  outcome: `pending` | `fulfilled` | `rejected`
}

export function createInitialLoadObservation() {
  const results: Array<ResultFact> = []
  let firstFailure: { error: unknown } | undefined
  return {
    result(
      boundary: ResultFact[`boundary`],
      result: true | Promise<unknown>,
      request?: number,
    ): void {
      try {
        const fact: ResultFact = {
          boundary,
          request,
          result: result === true ? `literal-true` : `promise`,
          outcome: result === true ? `fulfilled` : `pending`,
        }
        results.push(fact)
        if (result !== true)
          void result.then(
            () => {
              fact.outcome = `fulfilled`
            },
            () => {
              fact.outcome = `rejected`
            },
          )
      } catch (error) {
        // Keep the exact first thrown value, including undefined. Error names
        // and later public symptoms never decide whether this is a verdict.
        firstFailure ??= { error }
      }
    },
    rethrowFailure(): void {
      if (firstFailure) throw firstFailure.error
    },
    snapshot: () => results.map((fact) => ({ ...fact })),
  }
}

// Native observations require plain data, so project these drivers' actual IR
// without evaluating it. Their constants are scalar and their string order is
// lexical or locale. A future unsupported diagnostic value fails the instrument
// outside the semantic comparison; it is never silently omitted or normalized.
function expressionData(expression: BasicExpression): unknown {
  if (expression.type === `ref`)
    return {
      type: expression.type,
      path: [...expression.path],
      sourceAlias: expression.sourceAlias,
      bindingId: expression.bindingId,
    }
  if (expression.type === `val`) {
    const value: unknown = expression.value
    if (
      (value !== null && typeof value === `object`) ||
      typeof value === `function` ||
      typeof value === `symbol`
    )
      throw new Error(
        `Initial-load observation needs a scalar request constant`,
      )
    return { type: expression.type, value }
  }
  return {
    type: expression.type,
    name: expression.name,
    args: expression.args.map(expressionData),
  }
}

// Request data stays immutable after submission. Copy arrays and option records
// at this cut. Presence is explicit because omitted offset differs from zero.
export function snapshotInitialRequests(
  requests: ReadonlyArray<LoadSubsetOptions>,
) {
  return requests.map((request) => ({
    where: request.where ? expressionData(request.where) : undefined,
    orderBy: request.orderBy?.map((term) => {
      const options = term.compareOptions
      if (options.stringSort === `custom`)
        throw new Error(
          `Initial-load observation needs lexical or locale order`,
        )
      return {
        expression: expressionData(term.expression),
        compareOptions: {
          ...options,
          ...(options.stringSort === `locale`
            ? {
                locale: Array.isArray(options.locale)
                  ? [...options.locale]
                  : options.locale,
                localeOptions: options.localeOptions
                  ? { ...options.localeOptions }
                  : undefined,
              }
            : {}),
        },
      }
    }),
    limit: request.limit,
    hasOffset: Object.hasOwn(request, `offset`),
    offset: request.offset,
    cursor: request.cursor
      ? {
          whereFrom: expressionData(request.cursor.whereFrom),
          whereCurrent: expressionData(request.cursor.whereCurrent),
        }
      : undefined,
    refetch: request.refetch,
    aborted: request.signal?.aborted ?? false,
  }))
}
