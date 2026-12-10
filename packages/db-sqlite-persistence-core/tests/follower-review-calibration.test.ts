/**
 * These are ordinary checker diagnostics, not product-oracle evidence. Each
 * wrong observation retains a correct later result, so a final-row comparison
 * cannot distinguish it. Run these against the pre-repair checks first; the
 * failed expectations identify which intermediate distinction was lost.
 */
import { describe, expect, it } from 'vitest'
import {
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter'
import {
  followerApplicationCoverage,
  followerHeadApplicationViolations,
  followerPublicationViolations,
} from './follower-rotation-oracle'
import {
  assertFollowerFailedClaimExpiry,
  assertFollowerRemoteDemandHistory,
  assertFollowerReplyRenewal,
} from './persisted-follower-recovery-oracle'
import { assertRotatedReacquisition } from './follower-rotation-support'
import type { FollowerReadEntry } from './follower-rotation-support'
import type {
  FollowerPublicApplication,
  FollowerPublication,
  FollowerSourceRevision,
  RotatedReacquisitionHistory,
} from './follower-rotation-oracle'

// Only an authored semantic comparison is a calibration kill. Runtime,
// setup, timeout and mixed cleanup failures propagate out of the adapter.
async function expectFollowerComparisonRejects(
  judge: () => Promise<void>,
  checkpoints: ReadonlyArray<string>,
): Promise<void> {
  const plan = {}
  await recordAssertionJudgment(
    `follower checker calibration`,
    plan,
    () => {},
    judge,
  )
  const judgment = recordedAssertionJudgment(plan, [])
  expect(judgment.kind).toBe(`violation`)
  if (judgment.kind === `violation`)
    expect(checkpoints).toContain(judgment.checkpoint)
}

const history: RotatedReacquisitionHistory = {
  order: [`a`, `b`],
  noticeBetween: false,
  fails: `none`,
}
const authored: Array<FollowerSourceRevision> = [
  { token: `owner-a`, storageId: `fresh`, group: `a`, version: 2 },
  { token: `owner-b`, storageId: `fresh`, group: `b`, version: 2 },
]
const publication = (
  kind: FollowerPublication[`kind`],
): FollowerPublication => ({
  kind,
  applicationId: 0,
  storageId: `fresh`,
  observation: {
    rows: { a: 2, b: 2, c: undefined },
    status: `healthy`,
  },
  subscriberRows: { a: 2, b: 2, c: undefined },
  revisions: { 'a-row': `owner-a`, 'b-row': `owner-b` },
  deliveries: ([`a`, `b`] as const).map((group) => ({
    storageId: `fresh`,
    group,
    outcome: `fulfilled`,
  })),
})

describe(`follower observation checker calibrations`, () => {
  it(`rejects a wrong subscriber fold before a later callback repairs it`, () => {
    const correct = [publication(`change`), publication(`applied`)]
    expect(followerPublicationViolations(history, authored, correct)).toEqual(
      [],
    )
    const wrong = publication(`change`)
    wrong.subscriberRows.a = 1
    expect(
      followerPublicationViolations(history, authored, [wrong, ...correct]),
    ).not.toEqual([])
  })

  it(`does not certify a wrong applied row that is corrected before the final read`, () => {
    const applied: FollowerPublicApplication = {
      id: 0,
      storageId: `fresh`,
      keys: [`a-row`],
      revisions: { 'a-row': `owner-a` },
      outcome: `visible`,
      receiptKind: `promise`,
      observation: {
        rows: { a: 1, b: undefined, c: undefined },
        status: `healthy`,
      },
    }
    // A later correct row is deliberately present. The required token must
    // establish its own source-backed value at the real receipt checkpoint.
    const repaired: FollowerPublicApplication = {
      ...applied,
      id: 1,
      observation: {
        rows: { a: 2, b: undefined, c: undefined },
        status: `healthy`,
      },
    }
    expect(followerApplicationCoverage([repaired], [`owner-a`])).toBe(true)
    expect(
      followerHeadApplicationViolations(authored, [repaired], [`owner-a`]),
    ).toEqual([])
    expect(
      followerHeadApplicationViolations(
        authored,
        [applied, repaired],
        [`owner-a`],
      ),
    ).not.toEqual([])
    const coPublished = {
      ...repaired,
      revisions: { 'a-row': `owner-a-earlier` },
    }
    // The older commit's receipt can observe the same newer head. It is not
    // a required head and must not acquire a separate publication obligation.
    expect(
      followerHeadApplicationViolations(
        [
          {
            token: `owner-a-earlier`,
            storageId: `fresh`,
            group: `a`,
            version: 1,
          },
          ...authored,
        ],
        [coPublished, repaired],
        [`owner-a`],
      ),
    ).toEqual([])
  })

  it(`rejects a copied renewal error with the same name and message`, async () => {
    await assertFollowerReplyRenewal({ renewal: `fails-at-reply`, group: `a` })
    await expectFollowerComparisonRejects(
      () =>
        assertFollowerReplyRenewal(
          { renewal: `fails-at-reply`, group: `a` },
          undefined,
          (error) =>
            error instanceof Error
              ? Object.defineProperties(
                  new Error(error.message),
                  Object.getOwnPropertyDescriptors(error),
                )
              : error,
        ),
      [`the caller receives the exact reply renewal error`],
    )
  })

  it.each([`ensure`, `read`] as const)(
    `does not credit a reply-rotation %s against the retired cache`,
    async (targetFault) => {
      await expectFollowerComparisonRejects(
        () =>
          assertFollowerRemoteDemandHistory(
            {
              placement: `direct`,
              apply: `ok`,
              consumer: `load`,
              renewal: `rotates-at-reply`,
            },
            undefined,
            targetFault,
          ),
        [
          `replacement ensure names the current cache`,
          `replacement read names the current cache`,
        ],
      )
    },
  )

  it.each([`ensure`, `read`] as const)(
    `rejects current-owner credit when the %s names a retired generation`,
    async (targetFault) => {
      await expectFollowerComparisonRejects(
        () =>
          assertFollowerFailedClaimExpiry(
            { failedGroup: `a`, currentResult: `resolve` },
            undefined,
            targetFault,
          ),
        [
          `current cache provenance before owner replies`,
          `current cache provenance at the receiving read`,
        ],
      )
    },
  )

  it.each([`pending`, `fulfilled`, `copied error`] as const)(
    `rejects a %s failed original caller even when final rows and health agree`,
    async (fault) => {
      await expectFollowerComparisonRejects(
        () =>
          assertRotatedReacquisition(
            { ...history, fails: `a`, trigger: `claim-lost-during-reads` },
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            (group, observation) => {
              if (group !== `a` || observation.outcome !== `rejected`)
                return observation
              if (fault === `pending`) return { outcome: `pending` }
              if (fault === `fulfilled`)
                return { outcome: `fulfilled`, visibleVersion: 2 }
              return {
                outcome: `rejected`,
                error:
                  observation.error instanceof Error
                    ? new Error(observation.error.message)
                    : new Error(`copied rejection`),
              }
            },
          ),
        [`failed original caller follows the current acquisition`],
      )
    },
  )

  it(`records invoked callers separately from the serialized old read`, async () => {
    const checkpoints = new Map<string, ReadonlyArray<FollowerReadEntry>>()
    await assertRotatedReacquisition(
      {
        ...history,
        trigger: `claim-lost-during-reads`,
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (checkpoint, entries) => checkpoints.set(checkpoint, entries),
    )
    const held = checkpoints.get(`first old read held`)!
    expect(
      held
        .filter(({ kind }) => kind === `caller invoked`)
        .map(({ group }) => group),
    ).toEqual([`a`, `b`])
    expect(held.filter(({ kind }) => kind === `adapter entered`)).toHaveLength(
      1,
    )
    expect(held.some(({ kind }) => kind === `adapter returned`)).toBe(false)
    expect(held.some(({ kind }) => kind === `gate released`)).toBe(false)
    const settled = checkpoints.get(`history settled`)!
    expect(settled.some(({ kind }) => kind === `gate released`)).toBe(true)
    expect(
      settled.some(
        ({ kind, storageId }) =>
          kind === `adapter entered` && storageId === `reacquire-new`,
      ),
    ).toBe(true)
  })
})
