import { afterEach, expect, it, vi } from 'vitest'
import { observeQueuedAnswer } from './queued-answer-progress-receiver.js'
import type { Receipt } from './queued-answer-progress-receiver.js'

afterEach(() => {
  vi.useRealTimers()
})

it('receives completion through cleanup and ignores messages after closing', async () => {
  vi.useFakeTimers()
  let send!: (receipt: Receipt) => void
  const observed: Array<string> = []
  const stop = vi.fn()
  const finished = observeQueuedAnswer(
    (deliver) => {
      send = deliver
      return stop
    },
    (checkpoint) => observed.push(checkpoint),
    { route: 'peer', truncateDuringReload: false },
  )

  send({ checkpoint: 'answer-executed', value: null })
  send({ checkpoint: 'final', value: null })
  await vi.advanceTimersByTimeAsync(900)
  expect(observed).toEqual(['answer-executed', 'final'])
  expect(stop).not.toHaveBeenCalled()

  send({ checkpoint: 'returned', value: null })
  await finished
  send({ checkpoint: 'answer-enqueued', value: null })
  expect(observed).toEqual(['answer-executed', 'final', 'returned'])
  expect(stop).toHaveBeenCalledTimes(1)
  expect(vi.getTimerCount()).toBe(0)
})

it('bounds how long the receiver waits for application', async () => {
  vi.useFakeTimers()
  let send!: (receipt: Receipt) => void
  const observed: Array<Receipt> = []
  const finished = observeQueuedAnswer(
    (deliver) => {
      send = deliver
      return () => {}
    },
    (checkpoint, value) => observed.push({ checkpoint, value }),
    { route: 'peer', truncateDuringReload: false },
  )

  send({ checkpoint: 'answer-executed', value: null })
  await vi.advanceTimersByTimeAsync(900)
  await finished
  expect(observed.at(-1)).toEqual({
    checkpoint: 'guard',
    value: 'awaiting application',
  })
})
