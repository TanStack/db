import { expect, it } from 'vitest'
import { createRecoveryRecorder } from './sync-metadata-recovery-recorder'

const input = () => ({
  type: `unknown-storage-observation` as const,
  fromRowVersion: 0,
  latestRowVersion: 2,
})

it(`withholds a response until storage reading and application both finish`, async () => {
  const recorder = createRecoveryRecorder()
  const response = input()
  recorder.delivered(response)
  expect(() => recorder.take()).toThrow(`was not applied`)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const hydration = recorder.hydrate(async (read) => {
    read()
    await gate
  })
  expect(() => recorder.take()).toThrow(`was not applied`)
  release()
  await hydration
  expect(recorder.take()).toEqual([response])
  expect(recorder.take()).toEqual([])
})

it(`rejects a completed task that never read storage`, async () => {
  const recorder = createRecoveryRecorder()
  recorder.delivered(input())
  await expect(recorder.hydrate(() => Promise.resolve())).rejects.toThrow(
    `no storage observation`,
  )
  expect(() => recorder.take()).toThrow(`was not applied`)
})

it(`credits a delivered journal to its own recovery after application`, async () => {
  const recorder = createRecoveryRecorder()
  const journal = input()
  recorder.delivered(journal, true)
  await recorder.hydrate(() => Promise.resolve())
  expect(recorder.take()).toEqual([journal])

  recorder.delivered(journal, true)
  const unread = input()
  recorder.delivered(unread)
  await expect(recorder.hydrate(() => Promise.resolve())).rejects.toThrow(
    `no storage observation`,
  )
  expect(recorder.pendingCount()).toBe(2)
  expect(() => recorder.take()).toThrow(`was not applied`)
  await recorder.hydrate(async (read) => {
    read()
  })
  const recovered = recorder.take()
  expect(recovered).toHaveLength(2)
  expect(recovered[0]).toBe(journal)
  expect(recovered[1]).toBe(unread)
  expect(recorder.take()).toEqual([])
})

it(`preserves failed and later responses instead of crediting an unrelated task`, async () => {
  const recorder = createRecoveryRecorder()
  recorder.delivered(input())
  await expect(
    recorder.hydrate((read) => {
      read()
      return Promise.reject(new Error(`application failed`))
    }),
  ).rejects.toThrow(`application failed`)
  expect(() => recorder.take()).toThrow(`was not applied`)
  recorder.discard()
  const later = input()
  await recorder.hydrate((read) => {
    read()
    recorder.delivered(later)
    return Promise.resolve()
  })
  expect(() => recorder.take()).toThrow(`was not applied`)
  await recorder.hydrate((read) => {
    read()
    return Promise.resolve()
  })
  expect(recorder.take()).toEqual([later])
})

it(`discards an invalidated sync run's response without a model input`, () => {
  const recorder = createRecoveryRecorder()
  recorder.delivered(input())
  recorder.discard()
  expect(recorder.take()).toEqual([])
})

it(`does not credit a hydration that finishes after cleanup`, async () => {
  const recorder = createRecoveryRecorder()
  recorder.delivered(input())
  await recorder.hydrate((read) => {
    read()
    recorder.discard()
    return Promise.resolve()
  })
  expect(recorder.take()).toEqual([])
})

// One delivered response is one model input, even when two successful tasks
// capture it before either applies. Distinct responses remain distinct inputs.
it.each([false, true])(
  `records an overlapping response once with journal credit %s`,
  async (journal) => {
    for (const first of [0, 1]) {
      const recorder = createRecoveryRecorder()
      const response = input()
      recorder.delivered(response, journal)
      const releases: Array<() => void> = []
      const tasks = [0, 1].map(() =>
        recorder.hydrate(async (read) => {
          if (!journal) read()
          await new Promise<void>((resolve) => releases.push(resolve))
        }),
      )
      releases[first]!()
      await tasks[first]
      releases[1 - first]!()
      await tasks[1 - first]
      expect(recorder.take()).toEqual([response])
      expect(recorder.take()).toEqual([])
    }
  },
)

it(`keeps equal responses distinct across overlapping hydration`, async () => {
  const recorder = createRecoveryRecorder()
  const earlier = input()
  const later = input()
  recorder.delivered(earlier)
  let release!: () => void
  const held = recorder.hydrate(async (read) => {
    read()
    await new Promise<void>((resolve) => {
      release = resolve
    })
  })
  recorder.delivered(later)
  await recorder.hydrate(async (read) => {
    read()
  })
  release()
  await held
  const completed = recorder.take()
  expect(completed).toHaveLength(2)
  expect(completed[0]).toBe(earlier)
  expect(completed[1]).toBe(later)
})

it(`lets a successful overlapping task credit a failed task's response`, async () => {
  const recorder = createRecoveryRecorder()
  const response = input()
  recorder.delivered(response)
  let release!: () => void
  const held = recorder.hydrate(async (read) => {
    read()
    await new Promise<void>((resolve) => {
      release = resolve
    })
  })
  const failure = new Error(`failed overlapping application`)
  await expect(
    recorder.hydrate(async (read) => {
      read()
      throw failure
    }),
  ).rejects.toBe(failure)
  release()
  await held
  expect(recorder.take()).toEqual([response])
})

it.each([false, true])(
  `credits held delivery only in its captured recorder generation (discard=%s)`,
  async (discard) => {
    const recorder = createRecoveryRecorder<string>()
    const generation = recorder.captureDeliveryGeneration()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const delivery = gate.then(() =>
      recorder.delivered(`held response`, false, generation),
    )
    // An unrelated completed hydration cannot credit a response still held.
    await recorder.hydrate(async (read) => {
      read()
    })
    expect(recorder.take()).toEqual([])
    expect(recorder.pendingCount()).toBe(0)
    if (discard) recorder.discard()
    release()
    await delivery
    expect(recorder.pendingCount()).toBe(discard ? 0 : 1)
    if (discard) {
      expect(recorder.take()).toEqual([])
      recorder.delivered(
        `new response`,
        false,
        recorder.captureDeliveryGeneration(),
      )
    }
    await recorder.hydrate(async (read) => {
      read()
    })
    expect(recorder.take()).toEqual([
      discard ? `new response` : `held response`,
    ])
    expect(recorder.take()).toEqual([])
  },
)

it(`preserves an actual current application failure after an old delayed delivery`, async () => {
  const recorder = createRecoveryRecorder<string>()
  const oldGeneration = recorder.captureDeliveryGeneration()
  recorder.discard()
  recorder.delivered(`retired response`, false, oldGeneration)
  recorder.delivered(
    `current response`,
    false,
    recorder.captureDeliveryGeneration(),
  )
  const primary = new Error(`current application failed exactly`)
  await expect(
    recorder.hydrate(async (read) => {
      read()
      throw primary
    }),
  ).rejects.toBe(primary)
  expect(recorder.pendingCount()).toBe(1)
  expect(() => recorder.take()).toThrow(`was not applied`)
  await recorder.hydrate(async (read) => {
    read()
  })
  expect(recorder.take()).toEqual([`current response`])
})
