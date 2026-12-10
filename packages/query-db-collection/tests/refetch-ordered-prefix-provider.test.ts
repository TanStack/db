import { IR, eq, gt } from '@tanstack/db'
import { expect, it } from 'vitest'
import { answerOrderedPrefixProvider } from './refetch-ordered-prefix-driver-oracle'
import type { Item, Scenario } from './refetch-ordered-prefix-driver-oracle'
import type { LoadSubsetOptions } from '@tanstack/db'

const rows: Array<Item> = [
  { id: 1, rank: 1, label: `item10` },
  { id: 2, rank: 3, label: `item2` },
  { id: 3, rank: 2, label: `item1` },
]
const backend = new Map(rows.map((row) => [row.id, row]))
const scenario: Scenario = {
  encoding: `offset`,
  functionKey: false,
  terms: 2,
  orderKey: `rank`,
  pageCap: 1,
  limit: 2,
  offset: 0,
}
const rankOrder: NonNullable<LoadSubsetOptions[`orderBy`]> = [
  {
    expression: new IR.PropRef([`rank`]),
    compareOptions: { direction: `asc`, nulls: `first`, stringSort: `lexical` },
  },
]

it(`the primary provider preserves matching request order and page accounting`, () => {
  const answer = answerOrderedPrefixProvider(
    backend,
    {
      orderBy: [
        {
          ...rankOrder[0]!,
          compareOptions: {
            ...rankOrder[0]!.compareOptions,
            direction: `desc`,
          },
        },
      ],
      limit: 2,
    },
    scenario,
    `offset`,
  )
  expect(answer.rows.map((row) => row.id)).toEqual([2, 3])
  expect(answer.physicalPages).toBe(2)
  expect(answer.exhausted).toBe(false)
})

it(`the primary provider preserves the matching locale label order`, () => {
  const answer = answerOrderedPrefixProvider(
    backend,
    {
      orderBy: [
        {
          expression: new IR.PropRef([`label`]),
          compareOptions: {
            direction: `desc`,
            nulls: `last`,
            stringSort: `locale`,
          },
        },
      ],
    },
    scenario,
    `offset`,
  )
  expect(answer.rows.map((row) => row.id)).toEqual([2, 1, 3])
  expect(answer.physicalPages).toBe(3)
  expect(answer.exhausted).toBe(true)
})

it(`the primary provider follows the actual request order through physical pages`, () => {
  const answer = answerOrderedPrefixProvider(
    backend,
    { orderBy: rankOrder, limit: 2 },
    scenario,
    `offset`,
  )
  expect(answer.rows.map((row) => row.id)).toEqual([1, 3])
  expect(answer.physicalPages).toBe(2)
})

it(`the primary provider applies a finite offset and limit without order`, () => {
  const answer = answerOrderedPrefixProvider(
    backend,
    { offset: 1, limit: 1 },
    scenario,
    `offset`,
  )
  expect(answer.rows.map((row) => row.id)).toEqual([2])
  expect(answer.physicalPages).toBe(1)
})

it(`the primary provider serves no rows for an unordered zero limit`, () => {
  expect(
    answerOrderedPrefixProvider(backend, { limit: 0 }, scenario, `offset`).rows,
  ).toEqual([])
})

it(`the primary provider honors the requested locale options and expression`, () => {
  const answer = answerOrderedPrefixProvider(
    backend,
    {
      orderBy: [
        {
          expression: new IR.PropRef([`label`]),
          compareOptions: {
            direction: `asc`,
            nulls: `last`,
            stringSort: `locale`,
            locale: `en`,
            localeOptions: { numeric: true },
          },
        },
      ],
    },
    scenario,
    `offset`,
  )
  expect(answer.rows.map((row) => row.id)).toEqual([3, 2, 1])
})

it(`the primary provider honors lexical string order`, () => {
  const answer = answerOrderedPrefixProvider(
    backend,
    {
      orderBy: [
        {
          expression: new IR.PropRef([`label`]),
          compareOptions: {
            direction: `asc`,
            nulls: `last`,
            stringSort: `lexical`,
          },
        },
      ],
    },
    scenario,
    `offset`,
  )
  expect(answer.rows.map((row) => row.id)).toEqual([3, 1, 2])
})

it.each([`cursor`, `offset`] as const)(
  `the primary provider uses only its %s continuation encoding`,
  (encoding) => {
    const answer = answerOrderedPrefixProvider(
      backend,
      {
        orderBy: rankOrder,
        offset: 1,
        limit: 1,
        cursor: {
          whereFrom: gt(new IR.PropRef([`rank`]), 1),
          whereCurrent: eq(new IR.PropRef([`rank`]), 1),
        },
      },
      scenario,
      encoding,
    )
    expect(answer.rows.map((row) => row.id)).toEqual([3])
    expect(answer.physicalPages).toBe(1)
  },
)
