import { setTimeout as turn } from 'node:timers/promises'
import { expect } from 'vitest'
import { oracleAssertion } from '../../db/tests/oracle-assertion-adapter'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import {
  expectedReacquisition,
  followerApplicationCoverage,
  followerHeadApplicationViolations,
  followerPublicationViolations,
  followerReacquisitionViolations,
} from '../../db-sqlite-persistence-core/tests/follower-rotation-oracle'
import type { RotatedReacquisitionHistory } from '../../db-sqlite-persistence-core/tests/follower-rotation-oracle'
import type { createFollowerRotationTab } from './follower-rotation-support'

export type FollowerTab = ReturnType<typeof createFollowerRotationTab>
export type InvokeFollowerTab = <K extends keyof FollowerTab>(
  method: K,
  ...args: Parameters<FollowerTab[K]>
) => Promise<Awaited<ReturnType<FollowerTab[K]>>>

type RecordedState = ReturnType<FollowerTab[`state`]>
// `caller settlement` is the completed crossing load. `publication trace` is
// the raw subscription trace that followerPublicationViolations judges.
// `head applications` are the deferred applied receipts that
// followerHeadApplicationViolations judges after the held application.
export type FollowerReceiverCut =
  `caller settlement` | `publication trace` | `head applications`
type OpenTab = (version: number, held: boolean) => Promise<InvokeFollowerTab>

function throwReceiverFailures(failures: Array<unknown>) {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `Follower receiving comparisons and progress`,
      { cause: failures[0] },
    )
}

async function waitFor<T>(
  read: () => T | Promise<T>,
  reached: (value: T) => boolean,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 5000
  let value = await read()
  while (!reached(value) && Date.now() < deadline) {
    await turn(10)
    value = await read()
  }
  if (!reached(value)) throw new Error(`Receiving premise missing: ${label}`)
  return value
}

// Native Node and Chromium run this very same schedule and judgment. Let
// SQLite create the fresh generation, then let another tab elect in it before
// the follower binds it. Separate native reply receipt from wrapper delivery
// and select applied cuts by authored revision identity.
export async function runFollowerReceiver(
  open: OpenTab,
  history: RotatedReacquisitionHistory & {
    holdApplication?: boolean
    publicDemand?: boolean
    compiledDemand?: boolean
    crossingOnly?: boolean
    crossingFailedDemand?: `retain` | `release` | `abort`
    journalGap?: `reinsert` | `delete` | `overtaken`
    unrotatedReceiptControl?: boolean
    contendedRetirement?: boolean
    originalRejection?:
      `current owner` | `rotation before binding` | `fresh indexing`
  },
  reach: (state: string, value: unknown) => void,
  beforeCleanup?: (judge: () => void) => Promise<void>,
  // A checker calibration can corrupt one recorded snapshot at a named cut
  // while preserving the actual native path and every other snapshot. Each
  // wrong answer keeps a correct later result beside it, so only the
  // intermediate distinction at that cut can reject it.
  corruptObservation?: (cut: FollowerReceiverCut, state: RecordedState) => void,
) {
  const cleanups: Array<() => Promise<void>> = []
  const openTracked: OpenTab = async (version, held) => {
    const invoke = await open(version, held)
    cleanups.push(() => invoke(`cleanup`))
    return invoke
  }
  const failures: Array<unknown> = []
  const compare = async (check: () => void | Promise<void>) => {
    try {
      await check()
    } catch (error) {
      failures.push(error)
    }
  }
  return withOracleCleanup(async () => {
    try {
      const rejection = history.originalRejection
      const oldOwner = await openTracked(1, rejection !== undefined)
      await waitFor(
        () => oldOwner(`state`),
        (state) => state.leader && state.sourceStarted,
        `old owner elected`,
      )
      const follower = await openTracked(1, true)
      const old = await waitFor(
        () => follower(`state`),
        (state) => state.storageId !== undefined && state.sourceStarted,
        `old follower bound`,
      )
      if (old.leader)
        throw new Error(`Receiving premise missing: distinct old owner`)
      if (history.restartFailure) {
        // A provider's hook may settle after a newer recovery owns this sync
        // run. Native SQLite rotation and elected owners supply the same
        // premise as the controlled core history; no stale callback is used.
        await follower(`load`, `a`)
        await follower(`load`, `b`)
        await follower(`holdSourceRestart`)
        const first = follower(`rotate`).then(
          () => ({ outcome: `fulfilled` as const }),
          (error: unknown) => ({
            outcome: `rejected` as const,
            message: error instanceof Error ? error.message : String(error),
          }),
        )
        const rotating = await waitFor(
          () => follower(`state`),
          ({ rotationReached }) => rotationReached,
          `native first rotation waits before binding`,
        )
        const middleOwner = await openTracked(2, true)
        const middle = await waitFor(
          () => middleOwner(`state`),
          ({ leader, sourceStarted }) => leader && sourceStarted,
          `native middle owner elected`,
        )
        if (middle.storageId !== rotating.rotatedId)
          throw new Error(
            `Receiving premise missing: middle-generation election`,
          )
        await follower(`releaseRotation`)
        await waitFor(
          () => follower(`state`),
          ({ sourceRestartEntries }) => sourceRestartEntries.includes(1),
          `first source restart entered its held promise`,
        )
        const message = `held native source restart failed`
        if (history.restartFailure === `current`) {
          await follower(`rejectSourceRestart`, 1, message)
          const outcome = await first
          const observed = await follower(`observe`)
          reach(`current native source restart failure remains terminal`, true)
          oracleAssertion(
            `current native restart failure remains terminal`,
            () => {
              expect(outcome.outcome).toBe(`rejected`)
              if (outcome.outcome === `rejected`)
                expect(outcome.message).toContain(message)
              expect(observed.status).toBe(`crashed`)
            },
          )
          return
        }
        // The next hook has no hold. Keep the old hook's captured gate pending
        // while the second native cache generation elects another owner.
        await follower(`allowNextSourceRestart`)
        await follower(`holdNextRotation`)
        const second = follower(`rotate`)
        void second.catch(() => undefined)
        const replacing = await waitFor(
          () => follower(`state`),
          ({ rotationReached, rotatedId }) =>
            rotationReached && rotatedId !== middle.storageId,
          `native replacement rotation waits before binding`,
        )
        const currentOwner = await openTracked(4, true)
        const current = await waitFor(
          () => currentOwner(`state`),
          ({ leader, sourceStarted }) => leader && sourceStarted,
          `native current owner elected`,
        )
        if (current.storageId !== replacing.rotatedId)
          throw new Error(
            `Receiving premise missing: current-generation election`,
          )
        await follower(`releaseRotation`)
        await second
        await waitFor(
          () => currentOwner(`state`),
          ({ loaded }) => loaded.includes(`a`) && loaded.includes(`b`),
          `current native owner has both retained demands`,
        )
        const rejectObsolete = async () => {
          await follower(`rejectSourceRestart`, 1, message)
          await first
          const checkpoint =
            history.restartFailure === `before-current-result`
              ? `obsolete native restart rejects while current acquisition is held`
              : `obsolete native restart rejects after current rows apply`
          reach(checkpoint, true)
        }
        const modelHistory = {
          ...history,
          supersededResult: `resolve` as const,
        }
        if (history.restartFailure === `before-current-result`) {
          await rejectObsolete()
          const observed = await follower(`observe`)
          delete observed.newLoad
          oracleAssertion(
            `pending native replacement retains runtime authority`,
            () =>
              expect(
                followerReacquisitionViolations(
                  observed,
                  expectedReacquisition(modelHistory, 0),
                ),
              ).toEqual([]),
          )
        }
        await currentOwner(`release`, `a`)
        await currentOwner(`release`, `b`)
        const applied = await waitFor(
          () => follower(`state`),
          ({ applications }) => {
            const heads = applications.filter(
              ({ outcome, storageId }) =>
                outcome === `visible` && storageId === current.storageId,
            )
            return [`a-row`, `b-row`].every((key) =>
              heads.some(({ keys }) => keys.includes(key)),
            )
          },
          `current native retained rows have real applied receipts`,
        )
        if (!applied.sourceRestartEntries.includes(2))
          throw new Error(`Receiving premise missing: replacement hook entered`)
        if (history.restartFailure === `after-current-result`)
          await rejectObsolete()
        const observed = await follower(`observe`)
        delete observed.newLoad
        oracleAssertion(
          `obsolete native restart preserves applied current rows`,
          () =>
            expect(
              followerReacquisitionViolations(
                observed,
                expectedReacquisition(modelHistory, 2),
              ),
            ).toEqual([]),
        )
        // A snapshot can survive terminalization. A new load must still reach
        // the actual current owner and settle with its current source row.
        await follower(`beginNewLoad`)
        const settled = await waitFor(
          () => follower(`state`),
          ({ newLoad }) => newLoad !== `pending`,
          `native next demand settles after obsolete hook rejection`,
        )
        oracleAssertion(
          `native runtime continues after obsolete restart failure`,
          () => {
            expect(settled.newLoad).toBe(`fulfilled`)
            expect(settled.rowAtNewLoadSettlement).toBe(4)
          },
        )
        return
      }
      if (history.journalGap) {
        await follower(`load`, `a`)
        await follower(`load`, `b`)
        const before = await follower(`state`)
        await follower(`holdGapNotices`)
        const [updated, removed] = history.order
        const last = history.noticeBetween ? 4 : 3
        const restore = history.journalGap === `reinsert`
        const overtaken = history.journalGap === `overtaken`
        const initial = { a: 1, b: 1, c: undefined }
        const changed = { ...initial, [updated]: 2 }
        const deleted = { ...changed, [removed]: undefined }
        const head = {
          ...deleted,
          [restore || overtaken ? removed : updated]: last,
        }
        let allowed = [initial, changed, deleted, head]
        const waitForHeldNotices = (count: number) =>
          waitFor(
            () => follower(`state`),
            ({ heldGapNoticeCount }) => heldGapNoticeCount === count,
            `actual notifications were withheld from the follower`,
          )
        await oldOwner(`commit`, updated, 2)
        if (overtaken) {
          const pulledHead = { ...changed, [removed]: 2 }
          allowed = [
            initial,
            changed,
            pulledHead,
            { ...pulledHead, [removed]: undefined },
            head,
          ]
          await oldOwner(`commit`, removed, 2)
          await waitForHeldNotices(2)
          await follower(`holdJournalReply`)
          await follower(`deliverLastGapNotice`)
          const held = await waitFor(
            () => follower(`state`),
            ({ pulledJournal }) =>
              pulledJournal
                .slice(before.pulledJournal.length)
                .some(({ count }) => count === 2),
            `actual two-delta journal reply is held`,
          )
          // These writes are newer than the journal response. Its subsequent
          // re-read can already see them while their notices are held.
          await follower(`holdGapNotices`)
          await oldOwner(`deleteRow`, removed)
          await oldOwner(`commit`, removed, last)
          const queued = await waitForHeldNotices(2)
          const pulledVersion = held.pulledJournal.at(-1)!.rowVersion
          const [deletion, reinsertion] = queued.noticeReceipts.slice(-2)
          const key = `${removed}-row`
          if (
            !deletion?.deletedKeys.includes(key) ||
            !reinsertion?.changedKeys.includes(key) ||
            !(
              pulledVersion < deletion.rowVersion &&
              deletion.rowVersion < reinsertion.rowVersion
            )
          )
            throw new Error(
              `Receiving premise missing: newer durable deletion and reinsertion`,
            )
          await follower(`releaseJournalReply`)
          await follower(`scanPersistedRows`)
          await follower(`deliverFirstGapNotice`)
          await follower(`scanPersistedRows`)
          await follower(`deliverLastGapNotice`)
        } else {
          await oldOwner(`deleteRow`, removed)
          await oldOwner(`commit`, restore ? removed : updated, last)
          await waitForHeldNotices(3)
          await follower(`deliverLastGapNotice`)
        }
        await follower(`scanPersistedRows`)
        const after = await follower(`state`)
        if (
          !after.pulledJournal
            .slice(before.pulledJournal.length)
            .some(({ count }) => count === (overtaken ? 2 : 3))
        )
          throw new Error(`Receiving premise missing: SQLite journal deltas`)
        reach(
          restore
            ? `a notice gap spans an update, deletion and reinsertion`
            : overtaken
              ? `later source writes overtake a held SQLite journal reply`
              : `a notice gap spans a deletion that remains at the source head`,
          true,
        )

        // Raw subscribers can see each authored revision or advance straight to
        // the durable head. Every later frame must follow the same source order.
        const trace = after.publications
          .slice(before.publications.length)
          .filter(({ kind }) => kind === `change`)
        const observed = await follower(`observe`)
        const rows = await follower(`durable`)
        const durable = {
          a: rows.find(({ key }) => key === `a-row`)?.value.v,
          b: rows.find(({ key }) => key === `b-row`)?.value.v,
          c: rows.find(({ key }) => key === `c-row`)?.value.v,
        }
        oracleAssertion(
          `journal recovery publishes source revisions in order`,
          () => {
            let revision = 0
            for (const frame of trace) {
              expect(frame.subscriberRows).toEqual(frame.observation.rows)
              revision = allowed.findIndex(
                (rows, index) =>
                  index >= revision &&
                  rows.a === frame.subscriberRows.a &&
                  rows.b === frame.subscriberRows.b &&
                  rows.c === frame.subscriberRows.c,
              )
              expect(revision, JSON.stringify(trace)).toBeGreaterThanOrEqual(0)
            }
            expect(trace.at(-1)?.subscriberRows).toEqual(head)
            expect(observed.rows).toEqual(head)
            expect(observed.status).toBe(`healthy`)
            expect(durable).toEqual(head)
          },
        )
        return
      }
      if (history.unrotatedReceiptControl) {
        // Calibrate the actual pending core receipt on the same native host,
        // without depending on successful rotated-cache restoration.
        await follower(`subscribeToDemands`)
        await follower(`holdCrossingNotice`)
        await follower(`holdRemoteResult`, `c`)
        await follower(`beginNewLoad`)
        const authored = await waitFor(
          () => oldOwner(`state`),
          ({ loaded }) => loaded.includes(`c`),
          `current owner served the unrotated demand`,
        )
        const token = authored.sourceRevisions.find(
          ({ group }) => group === `c`,
        )!.token
        await waitFor(
          () => follower(`state`),
          ({ remoteReceipts, noticeReceipts }) =>
            remoteReceipts.some(({ group }) => group === `c`) &&
            noticeReceipts.some(({ revisions }) => revisions.includes(token)),
          `unrotated native reply and notice are held`,
        )
        await follower(`holdApplication`)
        await follower(`releaseCrossingNotice`)
        const held = await waitFor(
          () => follower(`state`),
          ({ applications }) =>
            applications.some(
              ({ revisions, receiptKind, outcome }) =>
                Object.values(revisions).includes(token) &&
                receiptKind === `promise` &&
                outcome === `pending`,
            ),
          `unrotated native receipt entered the core hold`,
        )
        oracleAssertion(
          `the applied receipt records the pending transaction`,
          () => {
            expect(held.newLoad).toBe(`pending`)
            expect(
              followerApplicationCoverage(held.applications, [token]),
            ).toBe(false)
          },
        )
        await follower(`releaseApplication`)
        await waitFor(
          () => follower(`state`),
          ({ applications }) =>
            followerApplicationCoverage(applications, [token]),
          `unrotated native receipt applied`,
        )
        await follower(`releaseRemoteResult`, `c`)
        const settled = await waitFor(
          () => follower(`state`),
          ({ newLoad }) => newLoad === `fulfilled`,
          `unrotated subscription settled`,
        )
        oracleAssertion(`the unrotated subscription sees the applied row`, () =>
          expect(settled.rowAtNewLoadSettlement).toBe(1),
        )
        console.info(`Unrotated native applied receipt crossed the core hold`)
        reach(`unrotated native applied receipt crosses the core hold`, true)
        return
      }
      if (history.publicDemand && !history.crossingOnly)
        await follower(`subscribeToDemands`)
      const deliverOldRejection = () =>
        waitFor(
          () => follower(`state`),
          ({ remoteDeliveries }) =>
            remoteDeliveries.some(
              ({ storageId, group, outcome }) =>
                storageId === old.storageId &&
                group === `a` &&
                outcome === `rejected`,
            ),
          `original native error delivered to the wrapper`,
        )
      if (rejection) {
        if (rejection === `fresh indexing`) await follower(`holdFreshIndex`)
        await follower(`holdRemoteResult`, `a`)
        await follower(`beginOriginalLoad`)
        const other = follower(`load`, `b`)
        void other.catch(() => undefined)
        await waitFor(
          () => oldOwner(`state`),
          ({ loaded }) => loaded.includes(`a`) && loaded.includes(`b`),
          `old elected owner served both original calls`,
        )
        await oldOwner(`release`, `b`)
        await other
        await oldOwner(`reject`, `a`, `error`, `original owner failed demand a`)
        await waitFor(
          () => follower(`state`),
          ({ remoteReceipts }) =>
            remoteReceipts.some(
              ({ storageId, group, outcome }) =>
                storageId === old.storageId &&
                group === `a` &&
                outcome === `rejected`,
            ),
          `old native rejection received and held before wrapper delivery`,
        )
        if (rejection === `current owner`) {
          await follower(`releaseRemoteResult`, `a`)
          await deliverOldRejection()
          const { originalLoad } = await waitFor(
            () => follower(`state`),
            ({ originalLoad }) => originalLoad?.outcome !== `pending`,
            `the current owner's error settles the load`,
          )
          reach(`current owner rejection settles the original caller`, true)
          oracleAssertion(
            `current-owner rejection preserves its reason`,
            () => {
              expect(originalLoad?.outcome).toBe(`rejected`)
              if (originalLoad?.outcome === `rejected`)
                expect(originalLoad.message).toContain(
                  `original owner failed demand a`,
                )
            },
          )
          return
        }
      } else if (!history.crossingOnly) {
        await follower(`load`, `a`)
        await follower(`load`, `b`)
      }
      const beforeRotation = await follower(`state`)
      if (!history.crossingOnly)
        await compare(async () => {
          const observation = await follower(`observe`)
          oracleAssertion(
            `both old demand rows are visible before rotation`,
            () => expect(observation.rows).toMatchObject({ a: 1, b: 1 }),
          )
        })

      if (history.demandBeforeSourceRestart) await follower(`holdSourceRestart`)
      const rotation = follower(`rotate`)
      // Retain an actual startup rejection as the primary diagnostic.
      const rotationFailure = rotation.then(
        () => new Promise<never>(() => {}),
        (error: unknown) => Promise.reject(error),
      )
      const rotating = await Promise.race([
        waitFor(
          () => follower(`state`),
          (state) => state.rotationReached,
          `SQLite rotated the claim`,
        ),
        rotationFailure,
      ])
      const owner = await openTracked(2, true)
      const elected = await waitFor(
        () => owner(`state`),
        (state) => state.leader && state.sourceStarted,
        `fresh owner elected`,
      )
      const freshId = elected.storageId!
      if (freshId !== rotating.rotatedId || freshId === old.storageId)
        throw new Error(
          `Receiving premise missing: election in distinct rotated generation`,
        )
      await follower(`holdRemoteResult`, `b`)
      if (rejection) {
        if (rejection === `fresh indexing`) {
          await follower(`releaseRotation`)
          await waitFor(
            () => follower(`state`),
            ({ storageId, freshIndexReached }) =>
              storageId === freshId && freshIndexReached,
            `fresh claim bound and index work held`,
          )
        }
        await follower(`releaseRemoteResult`, `a`)
        await deliverOldRejection()
        // The receipt is recorded before the wrapper's promise continuations.
        // Drain those continuations while the rotation or index hold is active.
        await turn(0)
        const { storageId, originalLoad } = await follower(`state`)
        const beforeBinding = rejection === `rotation before binding`
        if (storageId !== (beforeBinding ? old.storageId : freshId))
          throw new Error(
            `Receiving premise missing: storage binding at ${rejection}`,
          )
        reach(
          beforeBinding
            ? `old native error delivered before the fresh claim binds`
            : `old native error delivered during fresh index setup`,
          true,
        )
        await compare(() =>
          oracleAssertion(
            `an old error at ${rejection} leaves the retained caller pending`,
            () => expect(originalLoad?.outcome).toBe(`pending`),
          ),
        )
      }
      await follower(`holdRemoteResult`, `a`)
      await follower(`releaseRotation`)
      if (rejection === `fresh indexing`) await follower(`releaseFreshIndex`)
      if (history.demandBeforeSourceRestart) {
        await waitFor(
          () => follower(`state`),
          ({ sourceRestartEntered }) => sourceRestartEntered,
          `fresh cache bound while source restart is held`,
        )
        if (history.crossingOnly && history.publicDemand)
          await follower(`subscribeToDemands`)
        if (history.crossingFailedDemand)
          await follower(`holdRemoteResult`, `c`)
        if (history.crossingOnly && history.holdApplication) {
          await follower(`holdCrossingNotice`)
          await follower(`holdRemoteResult`, `c`)
        }
        await follower(`beginNewLoad`, history.compiledDemand)
        await waitFor(
          () => owner(`state`),
          ({ loaded }) => loaded.includes(`c`),
          `crossing demand already reached the fresh owner`,
        )
        if (history.crossingOnly && history.holdApplication) {
          await follower(`holdApplication`)
          await follower(`releaseCrossingNotice`)
          await follower(`releaseRemoteResult`, `c`)
        }
        await follower(`releaseSourceRestart`)
      }
      await rotation
      if (history.crossingOnly) {
        // An empty retained set removes the earlier duplicate-acquisition
        // defect from the history. The new demand still crosses the real
        // fresh-generation route and its own Collection application.
        if (!history.demandBeforeSourceRestart) {
          if (history.publicDemand) await follower(`subscribeToDemands`)
          if (history.holdApplication) await follower(`holdApplication`)
          await follower(`beginNewLoad`, history.compiledDemand)
        }
        const ownerState = await waitFor(
          () => owner(`state`),
          ({ loaded }) => loaded.includes(`c`),
          `the elected owner served the only fresh demand`,
        )
        const token = ownerState.sourceRevisions.find(
          ({ group }) => group === `c`,
        )!.token
        const observed = await waitFor(
          () => follower(`state`),
          (state) =>
            state.remoteDeliveries.some(
              ({ storageId, group, outcome }) =>
                storageId === freshId &&
                group === `c` &&
                outcome === `fulfilled`,
            ) &&
            state.noticeReceipts.some(
              ({ storageId, revisions }) =>
                storageId === freshId && revisions.includes(token),
            ),
          `native delivery of the fresh demand's result and notice`,
        )
        if (history.holdApplication) {
          reach(`fresh-only native response while application is held`, true)
          await compare(() =>
            oracleAssertion(
              `fresh crossing caller remains pending under an application hold`,
              () => {
                expect(observed.newLoad).toBe(`pending`)
                expect(
                  followerApplicationCoverage(observed.applications, [token]),
                ).toBe(false)
              },
            ),
          )
          const held = await waitFor(
            () => follower(`state`),
            ({ applications, newLoad }) =>
              newLoad !== `pending` ||
              applications.some(
                ({ revisions, receiptKind, outcome }) =>
                  Object.values(revisions).includes(token) &&
                  receiptKind === `promise` &&
                  outcome === `pending`,
              ),
            `the fresh demand's real applied receipt is held`,
          )
          oracleAssertion(
            `fresh crossing caller waits for the held receipt`,
            () => expect(held.newLoad).toBe(`pending`),
          )
          reach(`fresh-only receipt remains pending before application`, true)
          await follower(`releaseApplication`)
        }
        const settled = await waitFor(
          () => follower(`state`),
          ({ newLoad }) => newLoad !== `pending`,
          `fresh crossing caller settles`,
        )
        reach(`fresh-only native consumer settlement observed`, true)
        oracleAssertion(
          `fresh crossing settlement already has an applied row`,
          () => {
            expect(settled.newLoad).toBe(`fulfilled`)
            expect(settled.rowAtNewLoadSettlement).toBe(2)
          },
        )
        const applied = await waitFor(
          () => follower(`state`),
          (state) => followerApplicationCoverage(state.applications, [token]),
          `actual application of the fresh demand`,
        )
        reach(
          history.compiledDemand
            ? `fresh-only compiled query settled at its applied row`
            : `fresh-only subscription settled at its applied row`,
          true,
        )
        await compare(() =>
          oracleAssertion(
            `fresh crossing caller fulfills with the applied revision`,
            () => {
              expect(
                applied.publications.some(
                  ({ observation }) => observation.rows.c === 2,
                ),
              ).toBe(true)
            },
          ),
        )
        throwReceiverFailures(failures.splice(0))
        return
      }
      const authored = await waitFor(
        () => owner(`state`),
        ({ loaded }) => loaded.includes(`a`) && loaded.includes(`b`),
        `both fresh owner source transactions committed`,
      ).catch(async (error: unknown) => {
        const provider = await owner(`state`)
        const receiver = await follower(`state`)
        throw new Error(
          `The fresh owner served ${provider.loaded.join(`, `)}. Receiver requests: ${JSON.stringify(receiver.remoteRequests)}. Receiver results: ${JSON.stringify(receiver.remoteDeliveries)}.`,
          { cause: error },
        )
      })
      const tokens = authored.sourceRevisions.map(({ token }) => token)
      const fresh = (state: RecordedState) =>
        state.remoteDeliveries.filter(({ storageId }) => storageId === freshId)
      const duplicateRequest = (state: RecordedState) =>
        state.remoteRequests.some(
          ({ storageId, group }, index, requests) =>
            storageId === freshId &&
            requests
              .slice(0, index)
              .some(
                (previous) =>
                  previous.storageId === freshId && previous.group === group,
              ),
        )
      const hasNotice = (state: RecordedState, token: string) =>
        state.noticeReceipts.some(
          (notice) =>
            notice.storageId === freshId && notice.revisions.includes(token),
        )
      const received = await waitFor(
        () => follower(`state`),
        (state) => tokens.every((token) => hasNotice(state, token)),
        `both fresh native notices`,
      )
      if (received.leader)
        throw new Error(
          `Receiving premise missing: rotated claimant is a follower`,
        )
      reach(`rotated follower received both owner notices`, true)
      await compare(() =>
        oracleAssertion(
          `no repeat request while the fresh owner controls retained demand`,
          () => expect(duplicateRequest(received)).toBe(false),
        ),
      )

      const compareRows = async (
        checkpoint: string,
        expected: ReturnType<typeof expectedReacquisition>,
      ) => {
        const observed = await follower(`observe`)
        if (!history.newDemand) delete observed.newLoad
        const violations = followerReacquisitionViolations(observed, expected)
        await compare(() =>
          oracleAssertion(checkpoint, () =>
            expect(
              violations,
              `${checkpoint}: ${violations.join(`; `)}`,
            ).toEqual([]),
          ),
        )
      }
      const compareTrace = async (state: RecordedState) => {
        const truncate = state.applications.find(
          (application) =>
            application.id >= beforeRotation.applications.length &&
            application.truncate &&
            application.outcome === `visible`,
        )
        if (
          !truncate ||
          !state.publications.some(
            ({ kind, applicationId }) =>
              kind === `applied` && applicationId === truncate.id,
          )
        )
          throw new Error(
            `Receiving premise missing: publicly applied rotation truncate`,
          )
        reach(`raw subscription observed a public rotation truncate`, true)
        const source = [
          ...(await oldOwner(`state`)).sourceRevisions,
          ...(await owner(`state`)).sourceRevisions,
        ]
        if (
          state.applications.some(
            ({ storageId, receiptKind }) =>
              storageId === freshId && receiptKind !== `true`,
          )
        )
          throw new Error(
            `Receiving premise missing: synchronous applied-receipt grammar`,
          )
        corruptObservation?.(`publication trace`, state)
        await compare(() =>
          oracleAssertion(`fresh follower publication trace`, () =>
            expect(
              followerPublicationViolations(
                history,
                source,
                state.publications.filter(
                  ({ storageId, applicationId }) =>
                    storageId === freshId || applicationId === truncate.id,
                ),
              ),
            ).toEqual([]),
          ),
        )
      }
      if (history.newDemand && !history.demandBeforeSourceRestart) {
        await follower(`beginNewLoad`, history.compiledDemand)
        await waitFor(
          () => owner(`state`),
          ({ loaded }) => loaded.includes(`c`),
          `crossing demand reached the owner`,
        )
      }
      if (history.holdApplication) await follower(`holdApplication`)
      if (history.retirement) await follower(`retire`, `b`, history.retirement)

      const retained = history.retirement ? ([`a`] as const) : history.order
      const settled: Array<`a` | `b`> = []
      for (const group of retained) {
        if (
          history.noticeBetween &&
          (settled.length > 0 || history.retirement)
        ) {
          await owner(`commit`, `a`, 3)
        }
        const outcome =
          history.fails === group || (group === `a` && history.retainedFailure)
            ? `rejected`
            : `fulfilled`
        if (outcome === `rejected`)
          await owner(`reject`, group, `error`, `retained ${group} failed`)
        else await owner(`release`, group)
        const held = await waitFor(
          () => follower(`state`),
          (state) =>
            state.remoteReceipts.some(
              ({ storageId, group: demand, outcome: actual }) =>
                storageId === freshId && demand === group && actual === outcome,
            ),
          `actual native RPC response at ${group}`,
        )
        if (fresh(held).some(({ group: demand }) => demand === group))
          throw new Error(
            `Receiving premise missing: held wrapper delivery of ${group}`,
          )
        // This is the distinguishing SIB002 cut. The received transport result
        // cannot advance the model while wrapper delivery is held.
        await compareRows(
          `native response held before wrapper delivery`,
          expectedReacquisition(history, {
            settled,
            noticeApplied: false,
          }),
        )
        // The earlier applied truncate must already be in the raw subscriber
        // fold, independent of whether the fresh restore can make progress.
        if (!history.holdApplication) await compareTrace(held)
        reach(`native response held before wrapper delivery`, true)
        await follower(`releaseRemoteResult`, group)
        await waitFor(
          () => follower(`state`),
          (state) =>
            fresh(state).some(
              ({ group: demand, outcome: actual }) =>
                demand === group && actual === outcome,
            ),
          `wrapper received the ${outcome} result for ${group}`,
        )
        settled.push(group)
      }

      if (history.fails === `b` || history.retainedFailure) {
        // b's rejection is normalized by the real coordinator. Reaching
        // the rejection callback proves the provider premise; a bounded
        // wait for its public health frame is part of the comparison.
        await compare(async () => {
          let actual = await follower(`state`)
          try {
            actual = await waitFor(
              () => follower(`state`),
              (state) =>
                state.publications.some(
                  ({ kind, observation }) =>
                    kind === `health` && observation.status === `retrying`,
                ),
              `retained rejection health frame`,
            )
          } catch {
            // Preserve the semantic comparison below for a missing frame.
            actual = await follower(`state`)
          }
          oracleAssertion(`retained native rejection remains reportable`, () =>
            expect(
              actual.publications.some(
                ({ kind, observation }) =>
                  kind === `health` && observation.status === `retrying`,
              ),
            ).toBe(true),
          )
        })
        await compareRows(
          `retained native rejection keeps the cache untrusted`,
          expectedReacquisition(history, {
            settled,
            noticeApplied: false,
            crossingReplyHeld: history.crossingFailedDemand !== undefined,
          }),
        )
        reach(`retained rejection reached the native wrapper`, true)
        if (history.crossingFailedDemand) {
          const retirement = history.crossingFailedDemand
          await waitFor(
            () => follower(`state`),
            ({ remoteReceipts }) =>
              remoteReceipts.some(
                ({ group, storageId, outcome }) =>
                  group === `c` &&
                  storageId === freshId &&
                  outcome === `fulfilled`,
              ),
            `current owner has granted the crossing load`,
          )
          // A real persisted scan can keep the apply turn occupied while
          // demand retires. The adapter has already returned its SQLite rows
          // before we hold the scan, so the owner remains free to make progress.
          await turn(0)
          await follower(`holdPersistedScan`)
          const scan = follower(`scanPersistedRows`)
          void scan.catch(() => undefined)
          await waitFor(
            () => follower(`state`),
            ({ persistedScanHeld }) => persistedScanHeld,
            `a real SQLite scan holds the apply turn`,
          )
          if (retirement !== `retain`) await follower(`retire`, `b`, retirement)
          await follower(`releaseRemoteResult`, `c`)
          await waitFor(
            () => follower(`state`),
            (state) =>
              fresh(state).some(
                ({ group, outcome }) =>
                  group === `c` && outcome === `fulfilled`,
              ),
            `the crossing load receives its successful owner result`,
          )
          await turn(0)
          const duringScan = await follower(`state`)
          await follower(`releasePersistedScan`)
          await scan
          const final = await waitFor(
            () => follower(`state`),
            ({ newLoad }) => newLoad !== `pending`,
            `the crossing load settles after the held scan`,
          )
          reach(
            `crossing owner success after failed demand ${retirement}`,
            true,
          )
          await compare(() =>
            oracleAssertion(
              `failed demand ${retirement} governs the crossing caller`,
              () => {
                if (retirement === `retain`) {
                  expect(final.newLoad).toBe(`rejected`)
                  expect(final.newLoadError).toContain(`retained b failed`)
                } else {
                  expect([`pending`, `fulfilled`]).toContain(duringScan.newLoad)
                  if (duringScan.newLoad === `fulfilled`)
                    expect(duringScan.rowAtNewLoadSettlement).toBe(2)
                  expect({
                    settled: final.newLoad,
                    appliedRow: final.rowAtNewLoadSettlement,
                  }).toEqual({
                    settled: `fulfilled`,
                    appliedRow: 2,
                  })
                }
              },
            ),
          )
          throwReceiverFailures(failures.splice(0))
          return
        }
        if (history.failedDemand) {
          const retires = history.failedDemand !== `retain`
          const retirement = history.failedDemand
          let later
          if (history.contendedRetirement && retirement !== `retain`) {
            await owner(`holdOwnerCommit`)
            const commit = owner(`commit`, `a`, 3)
            void commit.catch(() => undefined)
            let read: ReturnType<FollowerTab[`durable`]> | undefined
            try {
              await waitFor(
                () => owner(`state`),
                ({ ownerCommitHeld }) => ownerCommitHeld,
                `the elected owner holds its SQLite transaction`,
              )
              read = oldOwner(`durable`)
              void read.catch(() => undefined)
              await waitFor(
                () => oldOwner(`state`),
                ({ durableReadStarted }) => durableReadStarted,
                `the older generation starts a read through its live claim`,
              )
              await follower(`retire`, `b`, retirement)
              reach(
                `old cache read and demand retirement overlap an owner commit`,
                true,
              )
              // Let the follower's retirement work enter SQLite if the
              // adapter can start it while the owner holds a transaction.
              await turn(0)
            } finally {
              await owner(`releaseOwnerCommit`)
            }
            later = await commit
            const olderRead = await read.then(
              (rows) => ({ rows }),
              (error: unknown) => ({ error }),
            )
            await compare(() =>
              oracleAssertion(
                `the retired generation still serves its live claim`,
                () => {
                  expect(
                    `error` in olderRead
                      ? { error: String(olderRead.error) }
                      : olderRead.rows
                          .map(({ key, value }) => ({ key, value }))
                          .sort((left, right) =>
                            String(left.key).localeCompare(String(right.key)),
                          ),
                  ).toEqual([
                    { key: `a-row`, value: { id: `a-row`, group: `a`, v: 1 } },
                    { key: `b-row`, value: { id: `b-row`, group: `b`, v: 1 } },
                  ])
                },
              ),
            )
          } else {
            if (retirement !== `retain`)
              await follower(`retire`, `b`, retirement)
            later = await owner(`commit`, `a`, 3)
          }
          // The owner can author the same value twice. Each write carries
          // its own metadata, so correlate this receipt with its own token.
          if (history.noticeBetween && retires) {
            const { sourceRevisions } = await owner(`state`)
            reach(
              `later owner commit repeats an earlier row value`,
              sourceRevisions.some(
                ({ group, version, token }) =>
                  group === later.group &&
                  version === later.version &&
                  token !== later.token,
              ),
            )
          }
          await waitFor(
            () => follower(`state`),
            (state) => hasNotice(state, later.token),
            `later owner notice delivered while the failed demand is retained or retired`,
          )
          if (retires)
            reach(`later native notice after failed demand retires`, true)
          const expected = expectedReacquisition(history, {
            settled,
            noticeApplied: true,
            failedDemandRetired: retires,
          })
          const hasAppliedLaterWrite = ({ publications }: RecordedState) =>
            publications.some(
              ({ kind, revisions }) =>
                kind === `applied` && revisions[`a-row`] === later.token,
            )
          if (retires && expected.rows.a !== undefined)
            await waitFor(
              () => follower(`state`),
              (state) =>
                state.statusError !== undefined || hasAppliedLaterWrite(state),
              `the remaining demand has an applied revision`,
            ).catch(() => undefined)
          await compare(async () => {
            const observed = await follower(`observe`)
            const state = await follower(`state`)
            oracleAssertion(
              `a later owner write follows the remaining demand obligations`,
              () =>
                expect(
                  {
                    row: observed.rows.a,
                    subscriber: state.publications.at(-1)?.subscriberRows.a,
                    applied: hasAppliedLaterWrite(state),
                    status: observed.status,
                  },
                  state.statusError,
                ).toEqual({
                  row: expected.rows.a,
                  subscriber: expected.rows.a,
                  applied: expected.rows.a !== undefined,
                  status: expected.status,
                }),
            )
          })
        }
        if (
          history.retiredSettlement === `resolve` ||
          history.retiredSettlement === `reject`
        ) {
          const outcome =
            history.retiredSettlement === `resolve` ? `fulfilled` : `rejected`
          const before = (await follower(`state`)).failureMessages
          await compare(() =>
            oracleAssertion(
              `retained failure is the initial health frame`,
              () => {
                expect(before).toHaveLength(1)
                expect(before[0]).toContain(`retained a failed`)
              },
            ),
          )
          await follower(`releaseRemoteResult`, `b`)
          if (outcome === `fulfilled`) await owner(`release`, `b`)
          else await owner(`reject`, `b`, `error`, `obsolete b failed`)
          const late = await waitFor(
            () => follower(`state`),
            (state) =>
              fresh(state).some(
                ({ group, outcome: actual }) =>
                  group === `b` && actual === outcome,
              ),
            `obsolete result reached the native wrapper after a retained rejection`,
          )
          await compareTrace(late)
          await compareRows(
            `after obsolete native result with a retained failure`,
            expectedReacquisition(history, { settled, noticeApplied: false }),
          )
          await compare(async () => {
            const after = (await follower(`state`)).failureMessages
            oracleAssertion(
              `obsolete native result preserves the whole failure frame`,
              () => expect(after).toEqual(before),
            )
          })
          reach(
            `late retired ${history.retiredSettlement} after retained rejection`,
            true,
          )
        }
      } else {
        const required = (await owner(`state`)).sourceRevisions
          .filter(({ group }) => group !== `b` || !history.retirement)
          .filter(
            ({ group, version }) =>
              group !== `a` || version === (history.noticeBetween ? 3 : 2),
          )
          .map(({ token }) => token)
        if (history.holdApplication) {
          const before = await waitFor(
            () => follower(`state`),
            (state) =>
              required.every((token) =>
                state.applications.some(
                  (application) =>
                    application.storageId === freshId &&
                    application.receiptKind === `promise` &&
                    application.outcome === `pending` &&
                    Object.values(application.revisions).includes(token),
                ),
              ),
            `required revisions accepted with their real applied receipts still pending`,
          )
          oracleAssertion(
            `crossing load stays pending before real receipt applies`,
            () =>
              expect(before.newLoad).toBe(
                expectedReacquisition(history, {
                  settled,
                  noticeApplied: false,
                  applicationHeld: true,
                }).newLoad,
              ),
          )
          await follower(`releaseApplication`)
        }
        const advanced = await waitFor(
          () => follower(`state`),
          (state) => followerApplicationCoverage(state.applications, required),
          `required fresh application`,
        )
        // The synchronous trace attributes subscriber callbacks directly to
        // their commit. Deferred commits can publish together when optimism
        // drops, so this lane checks the original applied receipts and the row
        // recorded at actual caller settlement.
        if (!history.holdApplication) await compareTrace(advanced)
        if (history.holdApplication) {
          const source = (await owner(`state`)).sourceRevisions
          corruptObservation?.(`head applications`, advanced)
          await compare(() =>
            oracleAssertion(
              `required source heads are correct at their applied receipts`,
              () =>
                expect(
                  followerHeadApplicationViolations(
                    source,
                    advanced.applications,
                    required,
                  ),
                ).toEqual([]),
            ),
          )
        }
        if (rejection) {
          const { originalLoad } = await waitFor(
            () => follower(`state`),
            (state) => state.originalLoad?.outcome !== `pending`,
            `the original caller settles after fresh application`,
          )
          await compare(() =>
            oracleAssertion(
              `the original caller fulfills with the fresh applied row`,
              () =>
                expect(originalLoad).toEqual({
                  outcome: `fulfilled`,
                  row: expectedReacquisition(history, 2).rows.a,
                }),
            ),
          )
        }
        await compare(() =>
          oracleAssertion(`one acquisition per fresh demand`, () =>
            expect(duplicateRequest(advanced)).toBe(false),
          ),
        )
        if (history.newDemand) {
          const completed = await waitFor(
            () => follower(`state`),
            ({ newLoad }) => newLoad !== `pending`,
            `crossing public load settled`,
          )
          corruptObservation?.(`caller settlement`, completed)
          await compare(() =>
            oracleAssertion(
              `one acquisition per fresh demand at caller settlement`,
              () => expect(duplicateRequest(completed)).toBe(false),
            ),
          )
          oracleAssertion(`crossing load fulfills with its applied row`, () => {
            expect(completed.newLoad).toBe(`fulfilled`)
            expect(completed.rowAtNewLoadSettlement).toBe(
              expectedReacquisition(history, 2).rows.c,
            )
          })
          if (history.holdApplication)
            reach(
              `crossing load settles after a deferred applied receipt`,
              true,
            )
          if (history.compiledDemand)
            reach(
              `compiled query preloads after its rotated demand applies`,
              true,
            )
          if (history.demandBeforeSourceRestart)
            reach(
              `crossing demand uses its fresh request before source restart`,
              true,
            )
        }
        if (
          !required.every(
            (token) =>
              hasNotice(advanced, token) &&
              advanced.reads.some(
                ({ storageId, revisions }) =>
                  storageId === freshId && revisions.includes(token),
              ),
          )
        )
          throw new Error(
            `Receiving premise missing: native notice and durable read provenance`,
          )
        await compareRows(
          `public rows after applied revision receipts`,
          expectedReacquisition(history, {
            settled,
            noticeApplied: history.noticeBetween,
          }),
        )
        reach(`applied revisions covered retained demand`, true)
        if (history.publicDemand)
          reach(
            `public subscription acquires and retires across rotation`,
            true,
          )
        if (history.retirement) {
          if (
            advanced.remoteReceipts.some(
              ({ storageId, group }) => storageId === freshId && group === `b`,
            )
          )
            throw new Error(
              `Receiving premise missing: retired transport still held at application`,
            )
          reach(`${history.retirement} leaves transport pending`, true)
          if (history.retiredSettlement !== `held`) {
            await follower(`releaseRemoteResult`, `b`)
            if (history.retiredSettlement === `resolve`)
              await owner(`release`, `b`)
            else await owner(`reject`, `b`, `error`)
            const late = await waitFor(
              () => follower(`state`),
              (state) =>
                fresh(state).some(
                  ({ group, outcome }) =>
                    group === `b` &&
                    outcome ===
                      (history.retiredSettlement === `resolve`
                        ? `fulfilled`
                        : `rejected`),
                ),
              `obsolete result delivered to the wrapper`,
            )
            await compareTrace(late)
            await compareRows(
              `after obsolete native result`,
              expectedReacquisition(history, {
                settled,
                noticeApplied: history.noticeBetween,
              }),
            )
            reach(`late retired ${history.retiredSettlement}`, true)
          }
        }
      }
    } catch (error) {
      failures.push(error)
    }
    await beforeCleanup?.(() => throwReceiverFailures(failures))
    throwReceiverFailures(failures)
  }, [
    async () => {
      // Release follower-owned acquisitions while both owners still answer RPCs.
      const follower = cleanups.splice(1, 1)
      await withOracleCleanup(
        () => undefined,
        [...follower, ...cleanups.reverse()],
      )
    },
  ])
}
