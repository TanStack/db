// @vitest-environment node
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { nodeQueuedAnswerReceiver } from './queued-answer-progress-node.js'
import { check, histories, model } from './queued-answer-progress-oracle.js'
import type { Observation } from '../../db/tests/oracle-property.js'

it('accepts either callback order for an installed root and facade result', async () => {
  const construction = histories.constructed.find(
    ({ name }) =>
      name ===
      'a held root keeps its nonempty facade until replacement applies',
  )!
  const [base] = fc.sample(histories.arbitrary, { seed: 20261130, numRuns: 1 })
  const history = construction.build(base!)
  const receiver = nodeQueuedAnswerReceiver()
  const trace: Array<Observation> = []
  await receiver(history, (checkpoint, value) => {
    trace.push({ checkpoint, value })
  })

  const facade = trace.find(
    ({ checkpoint }) => checkpoint === 'facade-callback',
  )!
  const live = (facade.value as { live: unknown }).live
  const withoutFacade = trace.filter((entry) => entry !== facade)
  const rootPosition = withoutFacade.findIndex(
    ({ checkpoint, value }) =>
      checkpoint === 'live-callback' &&
      isDeepStrictEqual((value as { live: unknown }).live, live),
  )
  expect(rootPosition).toBeGreaterThanOrEqual(0)

  const expected = model(history)
  for (const position of [rootPosition, rootPosition + 1]) {
    const reordered = [...withoutFacade]
    reordered.splice(position, 0, facade)
    expect(check(history, reordered, expected)).toEqual({ kind: 'pass' })
  }
})

it('accepts an empty cleanup callback before complete restart publication', async () => {
  const construction = histories.constructed.find(
    ({ name }) =>
      name === 'a waiting window rejects when cleanup retires paused work',
  )!
  const [base] = fc.sample(histories.arbitrary, { seed: 20261130, numRuns: 1 })
  const history = construction.build(base!)
  const trace: Array<Observation> = []
  await nodeQueuedAnswerReceiver()(history, (checkpoint, value) => {
    trace.push({ checkpoint, value })
  })
  const withEmptyCallbacks = trace.flatMap((entry) =>
    entry.checkpoint === 'live cleanup starts'
      ? [
          entry,
          { checkpoint: 'live-callback', value: { live: [] } },
          { checkpoint: 'downstream-callback', value: { downstream: [] } },
        ]
      : [entry],
  )
  expect(check(history, withEmptyCallbacks, model(history))).toEqual({
    kind: 'pass',
  })
})
