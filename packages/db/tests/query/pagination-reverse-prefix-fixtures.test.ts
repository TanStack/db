/** Ordinary fixture controls; these examples do not discharge oracle reach. */
import { describe, expect, it } from 'vitest'
import { eq, gt } from '../../src/query/builder/functions.js'
import { PropRef } from '../../src/query/ir.js'
import { selectReversePrefixAnswer } from './pagination-reverse-prefix-fixtures.js'
import type { LoadSubsetOptions } from '../../src/types.js'
import type { PageRow } from './pagination-support.js'

const rows: ReadonlyArray<PageRow> = [
  { id: 4, rank: 40, keep: true },
  { id: 1, rank: 10, keep: true },
  { id: 5, rank: 50, keep: false },
  { id: 3, rank: 30, keep: true },
  { id: 2, rank: 20, keep: true },
]
const request: LoadSubsetOptions = {
  where: eq(new PropRef([`keep`]), true),
  orderBy: [
    {
      expression: new PropRef([`rank`]),
      compareOptions: {
        direction: `desc`,
        nulls: `last`,
        stringSort: `lexical`,
      },
    },
  ],
  cursor: {
    whereFrom: gt(new PropRef([`rank`]), 20),
    whereCurrent: eq(new PropRef([`rank`]), 20),
  },
  offset: 2,
  limit: 1,
}

describe(`reverse-prefix provider fidelity`, () => {
  it(`offset transport scopes and orders the actual request before offset and limit`, () => {
    // Main scope -> 40,10,30,20; requested DESC -> 40,30,20,10;
    // actual offset 2 -> 20. The supplied cursor is an alternative encoding.
    const actual = selectReversePrefixAnswer(rows, request, `offset`)
    expect(actual.rows.map((row) => row.id)).toEqual([2])
    expect(actual.usedEncoding).toBe(`offset`)
  })
  it(`cursor transport uses the actual strict scope and order without adding offset`, () => {
    const actual = selectReversePrefixAnswer(rows, request, `cursor`)
    expect(actual.rows.map((row) => row.id)).toEqual([4])
    expect(actual.usedEncoding).toBe(`cursor`)
  })
  it(`cursor transport honors offset when the request supplies no cursor`, () => {
    const actual = selectReversePrefixAnswer(
      rows,
      { ...request, cursor: undefined },
      `cursor`,
    )
    expect(actual.rows.map((row) => row.id)).toEqual([2])
    expect(actual.usedEncoding).toBe(`offset`)
  })
  it(`an absent limit supplies the complete matching scope and an exhausted offset supplies empty`, () => {
    expect(
      selectReversePrefixAnswer(
        rows,
        { ...request, limit: undefined },
        `offset`,
      ).rows.map((row) => row.id),
    ).toEqual([2, 1])
    expect(
      selectReversePrefixAnswer(
        rows,
        { ...request, offset: rows.length },
        `offset`,
      ).rows,
    ).toEqual([])
    expect(
      selectReversePrefixAnswer(
        rows,
        { ...request, where: eq(new PropRef([`keep`]), false), offset: 1 },
        `offset`,
      ).rows,
    ).toEqual([])
  })
  it(`selected answers retain duplicate membership and independent copies before writes`, () => {
    const backend: ReadonlyArray<PageRow> = [
      { id: 1, rank: 1 },
      { id: 2, rank: 2 },
    ]
    const first = selectReversePrefixAnswer(
      backend,
      { offset: 0, limit: 2 },
      `offset`,
    ).rows
    const repeated = selectReversePrefixAnswer(
      backend,
      { offset: 0, limit: 2 },
      `offset`,
    ).rows
    // A receiver may suppress both repeat writes; the complete answer still
    // contains both rows and its actual selected cardinality remains two.
    const delivered = new Set(first.map((row) => row.id))
    const writes = repeated.filter((row) => !delivered.has(row.id))
    expect(repeated.map((row) => row.id)).toEqual([1, 2])
    expect(repeated.length).toBe(2)
    expect(writes).toEqual([])
    expect(repeated[0]).not.toBe(backend[0])
    expect(backend).toEqual([
      { id: 1, rank: 1 },
      { id: 2, rank: 2 },
    ])
  })
})
