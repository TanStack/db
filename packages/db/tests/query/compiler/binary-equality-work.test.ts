import { describe, expect, it } from 'vitest'
import { compileSingleRowExpression } from '../../../src/query/compiler/evaluators.js'
import { eq, inArray } from '../../../src/query/builder/functions.js'
import { PropRef, Value } from '../../../src/query/ir.js'

const makeOp = (op: string, left: PropRef, right: Value) =>
  op === `in` ? inArray(left, right) : eq(left, right)

// Count bytes encoded, without retaining one mock-call record per byte.
function measureEncoding(run: () => unknown) {
  const original = String.fromCharCode
  let bytes = 0
  String.fromCharCode = (...codes) => {
    bytes += codes.length
    return original(...codes)
  }
  try {
    return { result: run(), bytes }
  } finally {
    String.fromCharCode = original
  }
}

describe(`binary equality work`, () => {
  it.each([`eq`, `in`])(
    `compares a MiB using %s without encoding strings`,
    (operator) => {
      const left = new Uint8Array(1024 * 1024).fill(65)
      const right = left.slice()
      const evaluate = compileSingleRowExpression(
        makeOp(
          operator,
          new PropRef([`blob`]),
          new Value(operator === `in` ? [right] : right),
        ),
      )
      const equal = measureEncoding(() => evaluate({ blob: left }))
      expect(equal).toEqual({ result: true, bytes: 0 })
      const changedRow = left.slice()
      changedRow[changedRow.length - 1] = 66
      const different = measureEncoding(() => evaluate({ blob: changedRow }))
      expect(different).toEqual({ result: false, bytes: 0 })
    },
  )

  it.each([`eq`, `in`])(
    `keeps %s binary values separate from normalization-like strings`,
    (operator) => {
      const bytes = new Uint8Array([65])
      const text = '\u0000tanstack-db:binary:A'
      for (const [left, right] of [
        [bytes, text],
        [text, bytes],
      ]) {
        const evaluate = compileSingleRowExpression(
          makeOp(
            operator,
            new PropRef([`value`]),
            new Value(operator === `in` ? [right] : right),
          ),
        )
        expect(evaluate({ value: left })).toBe(false)
      }
    },
  )
})
