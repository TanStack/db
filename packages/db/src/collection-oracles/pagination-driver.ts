/**
 * The production driver of `paginationOracle`. It builds each of a history's
 * live queries over the adapter's on-demand collection with the public query
 * API (`where`, `orderBy` with explicit options, `offset`, `limit`), awaits
 * every `preload()`, and records each query's `[key, row]` entries. Then it
 * applies each `setWindow` move, awaits its receipt (`true`, or the promise
 * that resolves when the subset has loaded), and records every query's
 * entries again, so a query that the move did not target is judged too. A
 * production error is recorded as `error`. Given the backend's request
 * log, it also records the requests the backend received by each
 * checkpoint, as data. The driver imports nothing from the oracle
 * framework, so the WebView witness runs it too.
 */
import { createLiveQueryCollection } from '../index.js'
import { encodeRow, expressionOf } from './predicates-driver.js'
import {
  moveTarget,
  requestsCheckpoint,
  windowCheckpoint,
} from './pagination-model-oracle.js'
import type { Collection } from '../collection/index.js'
import type { Row } from './predicates-driver.js'
import type { LoadSubsetOptions } from '../types.js'
import type {
  EncodedExpression,
  EncodedRequest,
  PaginationHistory,
  QueryWindow,
} from './pagination-model-oracle.js'
import type { GetCollectionOracleConfig } from './types.js'

type WindowQuery = ReturnType<typeof createLiveQueryCollection>

function buildQuery(
  source: Collection<Record<string, unknown>>,
  history: PaginationHistory,
  fixtureRows: Parameters<typeof expressionOf>[2],
  window: QueryWindow,
): WindowQuery {
  return createLiveQueryCollection((q) => {
    let builder = q.from({ row: source })
    for (const predicate of history.wheres)
      builder = builder.where(({ row }) =>
        expressionOf(predicate, row as unknown as Row, fixtureRows),
      )
    for (const term of history.terms)
      builder = builder.orderBy(
        ({ row }) => {
          const fields = term.fields.map(
            (field) => (row as unknown as Row)[field]!,
          )
          return fields.length === 1 ? fields[0]! : fields
        },
        term.stringSort === `locale`
          ? {
              direction: term.direction,
              nulls: term.nulls,
              stringSort: `locale`,
              locale: `en-US`,
            }
          : {
              direction: term.direction,
              nulls: term.nulls,
              stringSort: `lexical`,
            },
      )
    const offset = window.offset === 0 ? builder : builder.offset(window.offset)
    return window.limit === null ? offset : offset.limit(window.limit)
  })
}

// An IR expression as data: `ref`, `val` and `func` nodes by their `type`.
function encodeExpression(expression: unknown): EncodedExpression {
  const node = expression as {
    type: string
    path?: Array<string>
    value?: unknown
    name?: string
    args?: Array<unknown>
  }
  if (node.type === `ref`) return { ref: [...node.path!] }
  if (node.type === `val`) return { val: encodeValue(node.value) }
  if (node.type === `func`)
    return { fn: node.name!, args: node.args!.map(encodeExpression) }
  return { fn: `(unknown node ${node.type})`, args: [] }
}
function encodeValue(value: unknown): unknown {
  if (value instanceof Date) return { date: value.getTime() }
  if (Array.isArray(value)) return value.map(encodeValue)
  return structuredClone(value)
}
const bigintText = (_key: string, value: unknown) =>
  typeof value === `bigint` ? `${value}n` : value

/** A request the backend received, as data. */
export function encodeRequest(options: LoadSubsetOptions): EncodedRequest {
  return {
    where: options.where === undefined ? null : encodeExpression(options.where),
    orderBy:
      options.orderBy === undefined
        ? null
        : options.orderBy.map(({ expression, compareOptions }) => ({
            expr: encodeExpression(expression),
            direction: compareOptions.direction,
            nulls: compareOptions.nulls,
            ...(compareOptions.stringSort === undefined
              ? {}
              : { stringSort: compareOptions.stringSort }),
            ...(compareOptions.stringSort === `locale` &&
            compareOptions.locale !== undefined
              ? { locale: compareOptions.locale }
              : {}),
            ...(compareOptions.stringSort === `locale` &&
            compareOptions.localeOptions !== undefined
              ? { localeOptions: structuredClone(compareOptions.localeOptions) }
              : {}),
          })),
    limit: options.limit ?? null,
  }
}

export async function observePaginationQueries(
  getConfig: GetCollectionOracleConfig,
  history: PaginationHistory,
  observe: (checkpoint: string, value: unknown) => void,
  takeRequests?: (
    config: Awaited<ReturnType<GetCollectionOracleConfig>>,
  ) => Array<LoadSubsetOptions>,
): Promise<void> {
  const config = await getConfig()
  // Requests from earlier histories are not this history's.
  takeRequests?.(config)
  const recordRequests = (step: number) => {
    if (takeRequests)
      // Requests in flight together have no order, so record them as a set.
      observe(
        requestsCheckpoint(step),
        takeRequests(config)
          .map(encodeRequest)
          .sort((a, b) =>
            JSON.stringify(a, bigintText) < JSON.stringify(b, bigintText)
              ? -1
              : 1,
          ),
      )
  }
  const fixtureRows = config
    .fixture()
    [history.table].map((row) => encodeRow(history.table, row))
  observe(`fixture`, fixtureRows)
  // The history names its fields as strings, so the driver reads the source
  // as a record of fields rather than as its User or Post row type.
  const source = config.collections.onDemand[
    history.table
  ] as unknown as Collection<Record<string, unknown>>
  const queries: Array<WindowQuery> = []
  const record = (step: number) =>
    observe(
      windowCheckpoint(step),
      queries.map((query) =>
        [...query.entries()].map(([key, row]) => [
          key,
          encodeRow(history.table, row as object),
        ]),
      ),
    )
  try {
    for (const window of history.queries)
      queries.push(buildQuery(source, history, fixtureRows, window))
    await Promise.all(queries.map((query) => query.preload()))
    record(0)
    recordRequests(0)
    for (const [index, move] of history.moves.entries()) {
      const receipt = queries[moveTarget(history, move)]!.utils.setWindow({
        offset: move.offset,
        limit: move.limit,
      })
      if (receipt !== true) await receipt
      record(index + 1)
      recordRequests(index + 1)
    }
  } catch (error) {
    observe(`error`, error instanceof Error ? error.message : String(error))
  } finally {
    for (const query of queries) {
      try {
        await query.cleanup()
      } catch (error) {
        observe(
          `cleanup error`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }
}
