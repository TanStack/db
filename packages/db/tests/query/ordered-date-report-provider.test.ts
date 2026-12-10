// These ordinary tests calibrate the provider fixture. They make no product
// mutation-coverage claim and remain separate from the generated oracle file.
import { describe, expect, it } from 'vitest'
import { PropRef } from '../../src/query/ir.js'
import { dateReportPage } from './ordered-date-report-oracle.js'
import type { LoadSubsetOptions } from '../../src/types.js'

const term = (path: Array<string>, direction: 'asc' | 'desc' = 'asc') => ({
  expression: new PropRef(path),
  compareOptions: {
    direction,
    nulls: 'first' as const,
    stringSort: 'lexical' as const,
  },
})
describe('Date report provider actual request controls', () => {
  it('orders the actual requested field rather than the intended Date field', () => {
    const rows = [
      { id: 10, data: { rank: new Date(0) } },
      { id: 0, data: { rank: new Date(1) } },
    ]
    const request: LoadSubsetOptions = { orderBy: [term(['id'])], limit: 1 }
    expect(dateReportPage(rows, request).map((row) => row.id)).toEqual([0])
    expect(
      dateReportPage(rows, {
        ...request,
        orderBy: [term(['data', 'rank'])],
      }).map((row) => row.id),
    ).toEqual([10])
  })
  it('uses every actual order term and its direction before the key tie break', () => {
    const rows = [
      { id: 0, data: { rank: new Date(0) } },
      { id: 10, data: { rank: new Date(0) } },
    ]
    expect(
      dateReportPage(rows, {
        orderBy: [term(['data', 'rank']), term(['id'], 'desc')],
        limit: 1,
      }).map((row) => row.id),
    ).toEqual([10])
  })
  it('rejects a dotted root field instead of reading the nested Date field', () => {
    const rows = [
      { id: 0, data: { rank: new Date(0) } },
      { id: 1, data: { rank: new Date(1) } },
    ]
    expect(() =>
      dateReportPage(rows, { orderBy: [term(['data.rank'])], limit: 1 }),
    ).toThrow('Unsupported exact Date report provider path')
  })
})
