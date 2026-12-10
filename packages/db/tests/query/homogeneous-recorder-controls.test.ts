import { expect, it } from 'vitest'
import {
  compareAt,
  observeComparison,
  recordedComparison,
} from './ordered-comparison-oracle.js'
import type { Observation } from '../oracle-property.js'

async function record(run: () => unknown) {
  const history = {}
  const observations: Array<Observation> = []
  let thrown: unknown
  try {
    await observeComparison(
      history,
      (checkpoint, value) => observations.push({ checkpoint, value }),
      run,
    )
  } catch (error) {
    thrown = error
  }
  return {
    thrown,
    observations,
    verdict: recordedComparison(history, observations),
  }
}

it('keeps correct rows and bounded volume accepted without a cursor premise', async () => {
  const result = await record(() => {
    compareAt(`linear traversal: settled public window 0`, () =>
      expect([1, 2, 3]).toEqual([1, 2, 3]),
    )
    compareAt(`linear traversal: total provider row volume`, () =>
      expect(30).toBeLessThanOrEqual(50),
    )
  })
  expect(result.thrown).toBeUndefined()
  expect(result.verdict).toEqual({ kind: `pass` })
})

for (const kind of [`rows`, `volume`] as const) {
  it(`rejects wrong ${kind} through the existing comparison and preserves its Error`, async () => {
    let original: unknown
    const cut =
      kind === `rows`
        ? `linear traversal: settled public window 0`
        : `linear traversal: total provider row volume`
    const result = await record(() =>
      compareAt(cut, () => {
        try {
          if (kind === `rows`) expect([2, 1, 3]).toEqual([1, 2, 3])
          else expect(175).toBeLessThanOrEqual(50)
        } catch (error) {
          original = error
          throw error
        }
      }),
    )
    expect(result.thrown).toBe(original)
    expect(result.verdict.kind).toBe(`violation`)
    if (result.verdict.kind === `violation`) {
      expect(result.verdict.checkpoint).toBe(cut)
      expect(result.verdict.cause).toBe(original)
    }
  })
}

for (const boundary of [`setup`, `production`, `cleanup`] as const) {
  it(`preserves an unmarked ${boundary} Error outside the semantic verdict`, async () => {
    const error = new Error(boundary)
    const result = await record(() => {
      if (boundary === `production`)
        return compareAt(`linear traversal: settled public window 0`, () => {
          throw error
        })
      if (boundary === `cleanup`) {
        compareAt(`linear traversal: total provider row volume`, () =>
          expect(30).toBeLessThanOrEqual(50),
        )
        throw error
      }
      throw error
    })
    expect(result.thrown).toBe(error)
    expect(result.observations).toEqual([])
    expect(result.verdict).toEqual({ kind: `pass` })
  })
}
