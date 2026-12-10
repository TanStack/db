// Calibrate the integration instrument itself. These are ordinary checks of
// the shared fixture comparison; product windows keep their existing oracle.
import { IR } from '@tanstack/db'
import { describe, expect, it } from 'vitest'
import {
  validateFixtureCursor,
  validateFixtureOrder,
} from './cursor-pagination-integration-checks-oracle.js'
import type { LoadSubsetOptions } from '@tanstack/db'

const ref = (field = `rank`) => new IR.PropRef([field])
const value = (number: number) => new IR.Value(number)
const compare = (operator: string, field = `rank`) =>
  new IR.Func(operator, [ref(field), value(2)])
const cursor = (whereFrom: IR.BasicExpression) => ({
  whereCurrent: compare(`eq`),
  whereFrom,
})

describe.each([false, true])(
  `numeric cursor fixture descending=%s`,
  (descending) => {
    const strict = () => compare(descending ? `lt` : `gt`)
    const inclusive = () => compare(descending ? `lte` : `gte`)
    const opposite = () => compare(descending ? `gt` : `lt`)
    const ordering: NonNullable<LoadSubsetOptions[`orderBy`]> = [
      `rank`,
      `id`,
    ].map((field) => ({
      expression: ref(field),
      compareOptions: {
        direction: descending ? `desc` : `asc`,
        nulls: `first`,
      },
    }))

    it(`accepts the strict successor and equivalent nested Boolean forms`, () => {
      for (const expression of [
        strict(),
        new IR.Func(`or`, [
          strict(),
          new IR.Func(`and`, [
            inclusive(),
            new IR.Func(`not`, [compare(`eq`)]),
          ]),
        ]),
        new IR.Func(`not`, [compare(descending ? `gte` : `lte`)]),
        new IR.Func(`or`, [
          strict(),
          new IR.Func(`isNull`, [ref()]),
          new IR.Func(`isUndefined`, [ref()]),
        ]),
      ])
        expect(() =>
          validateFixtureCursor(cursor(expression), descending, []),
        ).not.toThrow()
      expect(() => validateFixtureOrder(ordering, descending)).not.toThrow()
    })

    it(`rejects an inclusive branch hidden inside a successor union`, () => {
      expect(() =>
        validateFixtureCursor(
          cursor(new IR.Func(`or`, [strict(), inclusive()])),
          descending,
          [],
        ),
      ).toThrow(/successor differs/)
    })

    it(`rejects a nested branch that admits rows before the boundary`, () => {
      expect(() =>
        validateFixtureCursor(
          cursor(new IR.Func(`or`, [strict(), opposite()])),
          descending,
          [],
        ),
      ).toThrow(/successor differs/)
    })

    it(`rejects a nested branch that drops every successor`, () => {
      expect(() =>
        validateFixtureCursor(
          cursor(
            new IR.Func(`and`, [strict(), new IR.Func(`not`, [strict()])]),
          ),
          descending,
          [],
        ),
      ).toThrow(/successor differs/)
    })

    it(`rejects continuation on the wrong field`, () => {
      expect(() =>
        validateFixtureCursor(
          cursor(compare(descending ? `lt` : `gt`, `id`)),
          descending,
          [],
        ),
      ).toThrow(/successor differs/)
    })

    it(`rejects unsupported functions and malformed nested arity`, () => {
      expect(() =>
        validateFixtureCursor(
          cursor(new IR.Func(`unsupported`, [strict()])),
          descending,
          [],
        ),
      ).toThrow(/Unsupported fixture cursor function/)
      expect(() =>
        validateFixtureCursor(
          cursor(new IR.Func(`not`, [strict(), strict()])),
          descending,
          [],
        ),
      ).toThrow(/arity/)
    })

    it(`rejects omitted, reordered and differently directed order terms`, () => {
      for (const order of [
        ordering.slice(0, 1),
        [...ordering].reverse(),
        [
          ordering[0]!,
          {
            ...ordering[1]!,
            compareOptions: {
              ...ordering[1]!.compareOptions,
              direction: descending ? (`asc` as const) : (`desc` as const),
            },
          },
        ],
        [...ordering, ordering[1]!],
      ])
        expect(() => validateFixtureOrder(order, descending)).toThrow(
          /rank then ID/,
        )
    })
  },
)
