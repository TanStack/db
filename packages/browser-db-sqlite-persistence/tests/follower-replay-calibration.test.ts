/**
 * Replay selection is a harness contract. A failed schedule setup is injected
 * before any tab opens, so this diagnostic counts which independent schedules
 * the fixed replay invokes without pretending to judge persistence behavior.
 */
import fc from 'fast-check'
import { expect, it } from 'vitest'
import { pass } from '../../db/tests/oracle-property'
import { followerRotationReceivingHistory } from '../../db-sqlite-persistence-core/tests/follower-rotation-oracle'
import {
  followerRotationReceiverOptions,
  followerRotationSibReplayOptions,
} from './follower-rotation-receiving-oracle'

it(`isolates the retained-caller replay from unrelated receiving schedules`, async () => {
  let schedules = 0
  const options = followerRotationSibReplayOptions(`node`, async () => {
    schedules++
    throw new Error(`injected receiving setup failure`)
  })
  if (!(`enumerated` in options.histories))
    throw new Error(`The retained-caller replay must enumerate its schedule`)
  const history = options.histories.enumerated[0]!
  let failure: unknown
  try {
    await options.driver({ history }, () => {})
  } catch (error) {
    failure = error
  }
  expect(failure).toBeDefined()
  expect(schedules).toBe(1)
})

it(`keeps every generated history on the complete receiving matrix`, () => {
  const options = followerRotationReceiverOptions(`node`, async () => {})
  if (!(`arbitrary` in options.histories))
    throw new Error(
      `The receiving matrix must retain its generated history source`,
    )
  expect(options.histories.arbitrary).toBe(followerRotationReceivingHistory)
  expect(options.histories.runs).toBe(4)
  expect(options.histories.fixedSeeds).toEqual([2139])
  for (const seed of [2139, -2139])
    for (const history of fc.sample(options.histories.arbitrary, {
      seed,
      numRuns: 100,
    })) {
      expect(history.receivingSchedule).toBeUndefined()
      expect(options.histories.arbitrary.canShrinkWithoutContext(history)).toBe(
        true,
      )
    }
})

it(`requires the full matrix reach outside the isolated retained-caller replay`, async () => {
  const matrix = followerRotationReceiverOptions(`node`, async () => {})
  const replay = followerRotationSibReplayOptions(`node`, async () => {})
  if (!(`enumerated` in replay.histories))
    throw new Error(`The retained-caller replay must enumerate its schedule`)
  if (!(`arbitrary` in matrix.histories))
    throw new Error(
      `The receiving matrix must retain its generated history source`,
    )
  const history = replay.histories.enumerated[0]!
  // This is the registration failure that the separate source repairs. It
  // does not authorize adding a schedule flag to generated matrix histories.
  expect(matrix.histories.arbitrary.canShrinkWithoutContext(history)).toBe(
    false,
  )
  const trace = replay.histories.states!.map((state) => ({
    checkpoint: state,
    value: true,
  }))
  expect(await replay.check({ history }, trace, pass)).toEqual(pass)
  const { receivingSchedule, ...fullHistory } = history
  expect(receivingSchedule).toBe(`retained-a-retired-b`)
  expect(
    await matrix.check({ history: fullHistory }, trace, pass),
  ).toMatchObject({
    kind: `violation`,
    law: `native follower receiving reach`,
  })
  expect(
    await replay.check(
      { history },
      trace.filter(
        ({ checkpoint }) =>
          checkpoint !== `native response held before wrapper delivery`,
      ),
      pass,
    ),
  ).toMatchObject({
    kind: `violation`,
    law: `native follower receiving reach`,
  })
})
