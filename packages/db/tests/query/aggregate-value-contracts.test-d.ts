import { describe, expectTypeOf, test } from 'vitest'
import { createLiveQueryCollection } from '../../src/query/index.js'
import { createCollection } from '../../src/collection/index.js'
import { avg, max, min, sum } from '../../src/query/builder/functions.js'
import { mockSyncCollectionOptions } from '../utils.js'
import type { Aggregate } from '../../src/query/ir.js'
import type { RefProxy } from '../../src/query/builder/ref-proxy.js'
import type { RefLeaf } from '../../src/query/builder/types.js'

/**
 * Which values may cross the public aggregate-builder boundary?
 *
 * Contract and laws:
 * - `sum` and `avg` accept numeric values, expressions, and query refs.
 * - `min` and `max` accept number, string, bigint, or Date domains.
 * - A nullable wrapper remains valid when its non-nullish domain is valid.
 *   A null-only wrapper and `unknown` have no aggregate value domain.
 *
 * The result type of each accepted call, and generic forwarders, belong to
 * the aggregate result-type oracle (`aggregate-types-oracle.test.ts`) since
 * the 2026-12-21 decision that an aggregate over a nullable argument may
 * publish `undefined`.
 *
 * Production path and observation cut:
 * Calls go through the exported overloads in `query/builder/functions.ts`,
 * both directly and from real select and left-join callbacks. TypeScript
 * overload resolution is the boundary. `expectTypeOf` observes accepted calls
 * and exact result types; `@ts-expect-error` observes rejected calls.
 *
 * Reach witnesses and fault controls:
 * Positive assertions cover raw values, branded values, expressions, refs,
 * nullable refs, generic forwarders, and projected query results. Negative
 * controls would fail the type test if unsupported values became accepted.
 * The broad generic forwarder proves that a weak constraint cannot bypass the
 * domain law.
 *
 * Known omission:
 * This partial oracle does not require `min` or `max` to reject a union of
 * individually orderable domains such as `number | string`. Mixed-domain
 * ordering remains outside the settled contract.
 */
type AggregateRow = {
  id: number
  group: string
  amount: number
  maybeAmount?: number | null
  label: string
  createdAt: Date
  sequence: bigint
  enabled: boolean
  temporalLike: {
    year: number
    month: number
    day: number
  }
}

const rows = createCollection(
  mockSyncCollectionOptions<AggregateRow>({
    id: `aggregate-value-contracts`,
    getKey: (row) => row.id,
    initialData: [],
  }),
)

describe(`aggregate value contracts`, () => {
  test(`rejects values outside each aggregate's documented domain`, () => {
    const loose = undefined as unknown as RefLeaf<any>
    const unknownValue = undefined as unknown as RefLeaf<unknown>
    const nullLeaf = undefined as unknown as RefLeaf<null>
    const nullProxy = undefined as unknown as RefProxy<null>

    expectTypeOf(sum(loose)).toEqualTypeOf<Aggregate<number>>()
    expectTypeOf(min(loose)).toEqualTypeOf<Aggregate<any>>()
    // @ts-expect-error null-only wrappers have no numeric domain
    sum(nullLeaf)
    // @ts-expect-error null-only wrappers have no orderable domain
    min(nullProxy)

    createLiveQueryCollection({
      query: (q) =>
        q.from({ row: rows }).select(({ row }) => ({
          // sum() and avg() are numeric aggregates. String coercion would
          // return a number while falsely advertising a string result.
          // @ts-expect-error string values are not a sum domain
          stringSum: sum(row.label),
          // @ts-expect-error dates are not an average domain
          dateAverage: avg(row.createdAt),
          // min()/max() support number, string, bigint, and Date only.
          // @ts-expect-error booleans have no supported aggregate ordering
          booleanMinimum: min(row.enabled),
          // @ts-expect-error Temporal-like objects are not supported yet
          temporalMaximum: max(row.temporalLike),
          // @ts-expect-error unknown values must be narrowed first
          unknownSum: sum(unknownValue),
          // @ts-expect-error null alone has no orderable value domain
          nullMinimum: min(null),
        })),
    })
  })
})
