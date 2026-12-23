// @vitest-environment node
/**
 * This oracle owns, on native Node Browser coordinators over real SQLite, the
 * follower-rotation receiving promise of
 * `follower-rotation-receiving-oracle.ts`: a fresh follower holds elected-owner
 * notices until retained demands reacquire, checked on the follower's rows and
 * load settlement. It owns `src/browser-coordinator.ts` and
 * `src/browser-persistence.ts`.
 *
 * ```ts
 * a fresh follower generation after cache rotation // → holds elected-owner notices until every retained demand reacquires
 * the resulting revisions                          // → apply before crossing loads settle
 * a retired transport                              // → is not waited for
 * ```
 */
import { recordAssertionJudgment } from '../../db/tests/oracle-assertion-adapter'
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  followerRotationReceiverOptions,
  followerRotationSibReplayOptions,
} from './follower-rotation-receiving-oracle'
import { runFollowerReceiver } from './follower-rotation-receiver'
import { withNodeFollowerTabs } from './follower-rotation-node-host'
import type { FollowerReceiverCut } from './follower-rotation-receiver'
import type { RotatedReacquisitionHistory } from '../../db-sqlite-persistence-core/tests/follower-rotation-oracle'

const { check, ...options } = followerRotationReceiverOptions(
  `node`,
  withNodeFollowerTabs,
)
// Run the actual native receiving path for one variant of the constructed
// history, corrupting one recorded snapshot at a named cut. The calibration
// fails as an instrument error if its corruption never applied, so a
// rejection cannot come from a missed premise.
function corruptedReceiver(
  plan: { history: RotatedReacquisitionHistory },
  observe: (checkpoint: string, value: unknown) => void,
  variant: Partial<Parameters<typeof runFollowerReceiver>[1]>,
  corrupt: (
    cut: FollowerReceiverCut,
    state: Parameters<
      NonNullable<Parameters<typeof runFollowerReceiver>[4]>
    >[1],
  ) => boolean,
) {
  let corrupted = false
  return recordAssertionJudgment(
    `fresh elected-owner evidence`,
    plan,
    observe,
    async () => {
      const missed = new Error(`Calibration did not reach its corrupted cut`)
      await withNodeFollowerTabs((open) =>
        runFollowerReceiver(
          open,
          { ...plan.history, ...variant },
          observe,
          undefined,
          (cut, state) => {
            if (!corrupted) corrupted = corrupt(cut, state)
          },
        ),
      ).catch((error: unknown) => {
        throw corrupted ? error : missed
      })
      if (!corrupted) throw missed
    },
  )
}

const [matrix] =
  `constructed` in options.histories
    ? (options.histories.constructed ?? [])
    : []
if (!matrix) throw new Error(`The receiving matrix lost its construction`)

oracleProperty({
  id: `persistence.follower-rotation-node`,
  owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
  ...options,
  check,
  calibrations: [
    ...(options.calibrations ?? []),
    // The receiver compares the fresh demand's requests at acquisition and
    // again at caller settlement. This wrong answer repeats the fresh c
    // request only in the settlement snapshot, after the actual native path
    // and its acquisition snapshot, so only the settlement cut can see it.
    {
      name: `a duplicate fresh request visible only at caller settlement`,
      law: `fresh elected-owner evidence`,
      history: { constructed: matrix.name },
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `fresh elected-owner evidence`,
          plan,
          observe,
          () =>
            withNodeFollowerTabs((open) =>
              runFollowerReceiver(
                open,
                { ...plan.history, newDemand: true },
                observe,
                undefined,
                (cut, state) => {
                  if (cut !== `caller settlement`) return
                  const request = state.remoteRequests.find(
                    ({ storageId, group }) =>
                      storageId === state.storageId && group === `c`,
                  )
                  if (!request)
                    throw new Error(`Calibration did not reach fresh c request`)
                  state.remoteRequests.push({ ...request })
                },
              ),
            ),
        ),
    },
    // The raw subscription trace keeps a correct later change and applied
    // publication. This wrong answer inserts, before the first fresh change
    // that shows a, a copy whose subscriber fold reports a = 1 while the
    // Collection row is already the fresh value. The final rows and the
    // repaired later publications agree with the model, so only the
    // per-publication subscriber-fold comparison can reject it.
    {
      name: `a wrong subscriber fold before a later publication repairs it`,
      law: `fresh elected-owner evidence`,
      history: { constructed: matrix.name },
      driver: (plan, observe) =>
        corruptedReceiver(
          plan,
          observe,
          { holdApplication: false },
          (cut, state) => {
            if (cut !== `publication trace`) return false
            const index = state.publications.findIndex(
              ({ kind, storageId, observation }) =>
                kind === `change` &&
                storageId === state.storageId &&
                observation.rows.a !== undefined &&
                observation.rows.a !== 1,
            )
            if (index < 0) return false
            const correct = state.publications[index]!
            state.publications.splice(index, 0, {
              ...correct,
              subscriberRows: { ...correct.subscriberRows, a: 1 },
            })
            return true
          },
        ),
    },
    // A deferred applied receipt must itself show the required source head.
    // This wrong answer inserts, before the visible receipt that credits a's
    // head, a receipt with the same revision whose row reads a = 1. The
    // repaired receipt stays, so application coverage still holds and a
    // final-row read would pass; only the per-receipt head comparison can
    // reject it.
    {
      name: `a wrong applied row before a repaired receipt`,
      law: `fresh elected-owner evidence`,
      history: { constructed: matrix.name },
      driver: (plan, observe) =>
        corruptedReceiver(
          plan,
          observe,
          { newDemand: true, holdApplication: true },
          (cut, state) => {
            if (cut !== `head applications`) return false
            const index = state.applications.findIndex(
              ({ outcome, storageId, revisions, observation }) =>
                outcome === `visible` &&
                storageId === state.storageId &&
                revisions[`a-row`] !== undefined &&
                observation?.rows.a !== undefined &&
                observation.rows.a !== 1,
            )
            if (index < 0) return false
            const repaired = state.applications[index]!
            state.applications.splice(index, 0, {
              ...repaired,
              observation: {
                ...repaired.observation!,
                rows: { ...repaired.observation!.rows, a: 1 },
              },
            })
            return true
          },
        ),
    },
  ],
})

const { check: replayCheck, ...replayOptions } =
  followerRotationSibReplayOptions(`node`, withNodeFollowerTabs)

oracleProperty({
  id: `persistence.follower-rotation-node.sib002`,
  owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
  ...replayOptions,
  check: replayCheck,
})
