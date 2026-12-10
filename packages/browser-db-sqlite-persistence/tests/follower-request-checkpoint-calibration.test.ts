// @vitest-environment node
/**
 * The native receiver observes work at acquisition and caller-settlement cuts.
 * A completed-log mutant adds a repeated fresh c request only to the latter
 * snapshot. It is a checker calibration, not a claim that production issued
 * that request. The correct native driver must pass first; setup/runtime and
 * mixed cleanup errors propagate rather than becoming comparison verdicts.
 */
import { expect, it } from 'vitest'
import {
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import { runFollowerReceiver } from './follower-rotation-receiver'
import { withNodeFollowerTabs } from './follower-rotation-node-host'

it(`rejects a duplicate fresh request visible only at completed caller settlement`, async () => {
  const run = async (corrupt: boolean) => {
    const plan = { corrupt }
    await withNodeFollowerTabs((open) =>
      recordAssertionJudgment(
        `fresh request cardinality`,
        plan,
        () => {},
        () =>
          runFollowerReceiver(
            open,
            {
              order: [`a`, `b`],
              noticeBetween: false,
              fails: `none`,
              newDemand: true,
            },
            () => {},
            undefined,
            corrupt
              ? (state) => {
                  const request = state.remoteRequests.find(
                    ({ storageId, group }) =>
                      storageId === state.storageId && group === `c`,
                  )
                  if (!request)
                    throw new Error(`Calibration did not reach fresh c request`)
                  state.remoteRequests.push({ ...request })
                }
              : undefined,
          ),
      ),
    )
    return recordedAssertionJudgment(plan, [])
  }
  expect(await run(false)).toMatchObject({ kind: `pass` })
  expect(await run(true)).toMatchObject({
    kind: `violation`,
    checkpoint: `one acquisition per fresh demand at caller settlement`,
  })
}, 60_000)
