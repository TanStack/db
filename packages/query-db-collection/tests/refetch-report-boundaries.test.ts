import { IR } from '@tanstack/db'
import { expect, it } from 'vitest'
import { answerReportBoundaryDemand } from './refetch-report-boundaries-oracle'

const rows = [
  { id: 1, rank: 1, group: 0, stamp: 0 },
  { id: 2, rank: 3, group: 0, stamp: 0 },
  { id: 3, rank: 2, group: 0, stamp: 0 },
]

it(`answers the actual request order when it differs from the authored history`, () => {
  const result = answerReportBoundaryDemand(rows, {
    orderBy: [
      {
        expression: new IR.PropRef([`rank`]),
        compareOptions: {
          direction: `desc`,
          nulls: `first`,
          stringSort: `lexical`,
        },
      },
    ],
    limit: 2,
  })
  expect(result.map((row) => row.id)).toEqual([2, 3])
})

it(`applies a finite offset and limit without an order`, () => {
  const result = answerReportBoundaryDemand(rows, { offset: 1, limit: 1 })
  expect(result.map((row) => row.id)).toEqual([2])
})
