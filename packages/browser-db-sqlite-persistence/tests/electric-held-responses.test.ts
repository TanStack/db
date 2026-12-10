import { expect, it } from 'vitest'
import {
  releaseHeldElectricResponses,
  takeCompletingElectricResponse,
} from '../e2e/electric-held-responses'

it.each([false, true])(
  `cleanup releases an incomplete held response after a refused control (requires write: %s)`,
  async (requireWrite) => {
    let released = false
    let release!: () => void
    const delivery = new Promise<void>((resolve) => {
      release = resolve
    }).then(() => {
      released = true
    })
    const pending = [{ complete: false, changes: [{}], release }]
    expect(() => takeCompletingElectricResponse(pending, requireWrite)).toThrow(
      /expected/,
    )
    releaseHeldElectricResponses(pending)
    // Delivery is already held on this exact callback. Releasing it schedules
    // this continuation in the same microtask turn; no elapsed wait is needed.
    await Promise.resolve()
    expect(released).toBe(true)
    await delivery
  },
)

it.each([false, true])(
  `a complete held response still releases after admission (requires write: %s)`,
  async (requireWrite) => {
    let released = false
    const pending = [
      {
        complete: true,
        changes: [{}],
        release: () => {
          released = true
        },
      },
    ]
    const admitted = takeCompletingElectricResponse(pending, requireWrite)
    expect(released).toBe(false)
    admitted.release()
    expect(released).toBe(true)
    releaseHeldElectricResponses(pending)
  },
)
