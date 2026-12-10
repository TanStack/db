import { describe, expect, it } from 'vitest'
import { pass, violation } from './oracle-property'
import { withReceivingDiagnostics } from './receiving-diagnostics'

describe(`receiving diagnostics after a completed judgment`, () => {
  it(`retains the semantic law and checkpoint beside secondary failures`, () => {
    const primary = new Error(`original comparison cause`)
    const verdict = {
      ...violation(
        `held`,
        `candidate appeared before acceptance`,
        `source order`,
      ),
      cause: primary,
    }
    const result = withReceivingDiagnostics(verdict, [
      `page error`,
      `context close`,
    ])
    expect(result).toMatchObject({
      kind: `violation`,
      law: `source order`,
      checkpoint: `held`,
      difference: `candidate appeared before acceptance`,
    })
    if (result.kind !== `violation`)
      throw new Error(`Expected the original violation`)
    expect(result.cause).toBeInstanceOf(AggregateError)
    const secondary = result.cause as AggregateError
    expect(secondary.cause).toBe(primary)
    expect(secondary.errors[0]).toBe(primary)
    expect(
      secondary.errors.slice(1).map((error: Error) => error.message),
    ).toEqual([`page error`, `context close`])
  })

  it(`fails receiving diagnostics after a clean product observation`, () => {
    expect(() => withReceivingDiagnostics(pass, [`database close`])).toThrow(
      AggregateError,
    )
  })

  it(`keeps the exact original verdict when receiving succeeded`, () => {
    const verdict = violation(`settled`, `rows differ`, `row preservation`)
    expect(withReceivingDiagnostics(verdict, [])).toBe(verdict)
    expect(withReceivingDiagnostics(pass, [])).toBe(pass)
  })
})
