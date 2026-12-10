// Apparatus controls for the eager window-return receiver. These ordinary
// tests establish cleanup and failure transport, not production-mutant kills.
import { describe, expect, it } from 'vitest'
import { LoadSubsetOperationAbortedError } from '../../src/errors.js'
import {
  checkEagerWindowReturn,
  driveEagerWindowReturn,
  eagerWindowReturnArbitrary,
  eagerWindowReturnConstructions,
  eagerWindowSettlementConstructions,
} from './pagination-eager-window-return-oracle.js'
import type { EagerWindowReturnHistory } from './pagination-eager-window-return-oracle.js'
import type { Observation } from '../oracle-config.js'

const history: EagerWindowReturnHistory = {
  ranks: [3, 1, 2],
  firstId: 1,
  idStep: 1,
  direction: `asc`,
  indexed: false,
  initialOffset: 0,
  initialLimit: 1,
  offset: 1,
  limit: 2,
  options: `both`,
}
function observation<T>(trace: ReadonlyArray<Observation>, cut: string): T {
  const found = trace.find(({ checkpoint }) => checkpoint === cut)
  if (!found) throw new Error(`Missing apparatus observation: ${cut}`)
  return found.value as T
}

describe(`eager window-return receiver apparatus`, () => {
  it(`starts real cleanup before an actual transaction-deferred move resumes`, async () => {
    const trace: Array<Observation> = []
    await driveEagerWindowReturn(
      history,
      (checkpoint, value) => trace.push({ checkpoint, value }),
      { transaction: true },
    )
    const direct = observation<{
      returned: string
      transaction: boolean
      sourceDependents: number
    }>(trace, `eager direct return`)
    expect(direct.returned).toBe(`promise`)
    expect(direct.transaction).toBe(true)
    expect(direct.sourceDependents).toBeGreaterThan(0)
    const outcome = observation<{ kind: string; error?: unknown }>(
      trace,
      `eager operation settled`,
    )
    expect(outcome.kind).toBe(`rejected`)
    expect(outcome.error).toBeInstanceOf(LoadSubsetOperationAbortedError)
    expect(observation(trace, `eager cleanup started`)).toEqual({
      sourceDependents: 0,
    })
    expect(observation(trace, `eager cleanup settled`)).toEqual({
      liveStatus: `cleaned-up`,
      sourceDependents: 0,
    })
    expect(observation(trace, `eager source cleanup`)).toEqual({
      sourceCleanupCalls: 1,
      status: `cleaned-up`,
    })
    // This legal asynchronous neighbor never enters the eager/no-deferral
    // state and receives no literal-true comparison.
    expect(trace.some(({ checkpoint }) => checkpoint === `reach`)).toBe(false)
  })

  it(`retains a saved return mismatch and the exact later cleanup fault`, async () => {
    const trace: Array<Observation> = []
    const cleanupFault = new Error(`eager receiver cleanup control`)
    let failure: unknown
    try {
      await driveEagerWindowReturn(
        history,
        (checkpoint, value) => trace.push({ checkpoint, value }),
        { sourceCleanupError: cleanupFault },
      )
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(AggregateError)
    const errors = (failure as AggregateError).errors as Array<unknown>
    expect(
      errors.some(
        (error) => error instanceof Error && error.cause === cleanupFault,
      ),
    ).toBe(true)
    const wrongReturn = trace.map((entry) =>
      entry.checkpoint === `eager direct return`
        ? {
            ...entry,
            value: { ...(entry.value as object), returned: `promise` },
          }
        : entry,
    )
    expect(checkEagerWindowReturn(history, wrongReturn)).toMatchObject({
      kind: `violation`,
      law: `eager window direct return`,
      checkpoint: `eager direct return`,
    })
    expect(observation(trace, `eager cleanup settled`)).toEqual({
      liveStatus: `cleaned-up`,
      sourceDependents: 0,
    })
    expect(observation(trace, `eager source cleanup`)).toEqual({
      sourceCleanupCalls: 1,
      status: `cleaned-up`,
    })
  })

  it(`takes back every constructed history and rejects invalid nearby input`, () => {
    for (const ranks of [
      [],
      [0],
      history.ranks,
      [-5, -4, -3, -2, 1, 2, 4, 5],
    ]) {
      for (const construction of [
        ...eagerWindowReturnConstructions,
        ...eagerWindowSettlementConstructions,
      ]) {
        expect(
          eagerWindowReturnArbitrary.canShrinkWithoutContext(
            construction.build({ ...history, ranks }),
          ),
        ).toBe(true)
      }
    }
    expect(
      eagerWindowReturnArbitrary.canShrinkWithoutContext({
        ...history,
        limit: -1,
      }),
    ).toBe(false)
    expect(
      eagerWindowReturnArbitrary.canShrinkWithoutContext({
        ...history,
        options: `transaction`,
      }),
    ).toBe(false)
  })
})
