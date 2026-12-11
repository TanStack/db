/**
 * The retirement-progress comparison of
 * `ordered-source-loader-state-oracle.test.ts`, moved unchanged so that its
 * checker calibration in `ordered-source-loader-state-model.test.ts` can read
 * it. That oracle file states the law and its authority. This module
 * registers no tests.
 */
import { rejectAt } from './ordered-comparison-oracle.js'

/**
 * Request-ledger projection shared with the real subscription receiver.
 * `index` is observed issue order within one source plan and ordering/sync-run
 * epoch. The production driver supplies applied receipt and returned-result
 * facts. It excludes cleanup, cancellation and replay from this quiet cut.
 * A finite prefix is a from-start ordered request, not a tie or cursor suffix.
 */
export type PrefixAcquisitionScope = {
  index: number
  prefixLimit: number | undefined
  fullSource: boolean
  applied: boolean
  fulfilled: boolean
}

// ARCHITECTURE.md, Ordered requests: a later successful covering read may
// retire a prefix. Its own identity and an unfinished read prove no coverage.
// Equal-width replacement is permitted here; the existing positive retirement
// obligation continues to require only strictly smaller prefixes to retire.
export function prefixHasLaterAppliedCoverage(
  member: PrefixAcquisitionScope,
  candidates: ReadonlyArray<PrefixAcquisitionScope>,
): boolean {
  if (member.prefixLimit === undefined) return false
  return candidates.some(
    (covering) =>
      covering.index > member.index &&
      covering.applied &&
      covering.fulfilled &&
      (covering.fullSource ||
        (covering.prefixLimit !== undefined &&
          covering.prefixLimit >= member.prefixLimit!)),
  )
}

// ARCHITECTURE's ordered repair and publication laws: a read started before
// an invalidation cannot pay it, and a later read must start before replacement
// publication. Event order comes only from observed source callbacks and
// adapter requests on one clock; a read that starts after the invalidation is
// in its epoch. Dispatch may be deferred while the public gate holds.
export function checkRetirementProgress(
  invalidationAt: number | undefined,
  startedAt: Array<number>,
  publicationAt = Number.POSITIVE_INFINITY,
): void {
  if (
    invalidationAt !== undefined &&
    !startedAt.some((at) => at > invalidationAt && at < publicationAt)
  ) {
    rejectAt(
      `ordered-source-loader-state-oracle.test.ts:550`,
      new Error(
        `retirement invalidation: no authoritative read followed the adapter invalidation before publication`,
      ),
    )
  }
}

/**
 * Demand retirement can finish native replay inside a boundary read. This
 * receiving state is separate from the original listener-order state: replay
 * need not remain pending after the provider result's whole turn. The driver
 * records only public native calls/results and its own G release. The model
 * never reads work.kind, chain metadata or the loader's acquisition map.
 *
 * All causal facts precede the outer completion's late guard, so an invariant
 * error after read exit cannot erase receiving admission. The existing
 * fulfillment/invariant judgment then owns that error without a new law.
 */
export type NativeReadTurnoverHistory = { width: 1 | 2 }
export type NativeReadTurnoverObservation = NativeReplayListenerObservation & {
  turnover: {
    gateReleaseCaptured: boolean
    repairRequestUnfiltered: boolean
    gateReplayReturnedHeldPromise: boolean
    replayHeldAtRead: boolean
    readEnteredAt?: number
    gateReleaseAt?: number
    gateUnloadAt?: number
    replaySucceededAt?: number
    ordinaryRequestAt?: number
    ordinaryLiteralAt?: number
    ordinaryLimit?: number
    ordinaryHasCursor?: boolean
    ordinaryHasPredicate?: boolean
    ordinaryRefetch?: boolean
    repairUnloadAt?: number
    readExitedAt?: number
  }
}
export function enteredNativeReadTurnover(
  history: NativeReadTurnoverHistory,
  observation: NativeReadTurnoverObservation,
): boolean {
  const t = observation.turnover
  return (
    observation.receivedOriginalPromise &&
    observation.providerReturnedOriginalPromise &&
    observation.requestStartedDuringReplay &&
    observation.targetParticipants === 1 &&
    observation.replaySuccesses === 1 &&
    t.gateReleaseCaptured &&
    t.repairRequestUnfiltered &&
    t.gateReplayReturnedHeldPromise &&
    t.replayHeldAtRead &&
    t.readEnteredAt !== undefined &&
    t.gateReleaseAt !== undefined &&
    t.gateUnloadAt !== undefined &&
    t.replaySucceededAt !== undefined &&
    t.ordinaryRequestAt !== undefined &&
    t.ordinaryLiteralAt !== undefined &&
    t.repairUnloadAt !== undefined &&
    t.readExitedAt !== undefined &&
    t.readEnteredAt < t.gateReleaseAt &&
    t.gateReleaseAt < t.gateUnloadAt &&
    t.gateUnloadAt < t.replaySucceededAt &&
    t.replaySucceededAt < t.ordinaryRequestAt &&
    t.ordinaryRequestAt < t.ordinaryLiteralAt &&
    t.ordinaryLiteralAt < t.repairUnloadAt &&
    t.repairUnloadAt < t.readExitedAt &&
    t.ordinaryLimit === history.width * 2 &&
    t.ordinaryHasCursor === false &&
    t.ordinaryHasPredicate === false &&
    t.ordinaryRefetch === false
  )
}

// This receiving grammar varies only which fulfilled provider result settles
// first. Both requests describe the same exhausted empty source. The existing
// request-authority success/invariant law therefore predicts fulfillment and
// no escaped error in either schedule. Native listener order is a receiving
// premise, not a new product promise about how Subscription must be built.
export type NativeReplayListenerHistory = {
  first: `replay gate` | `current request`
  width: 1 | 2
}

export type NativeReplayListenerObservation = {
  events: Array<{
    kind: `native replay success` | `loader boundary read`
    at: number
  }>
  receivedOriginalPromise: boolean
  providerReturnedOriginalPromise: boolean
  requestStartedDuringReplay: boolean
  replayPendingAfterFirstSettlement: boolean
  replaySuccesses: number
  targetParticipants: number
  fulfilledParticipants: number
  participantErrors: Array<unknown>
  uncaughtErrors: Array<unknown>
}

export function nativeReplayListenerState(
  history: NativeReplayListenerHistory,
): string {
  return `${history.first} first: original result crosses native replay`
}

// The classifier reads actual native success and loader read callbacks plus
// exact Promise identity. A selected history label cannot establish its state.
export function enteredNativeReplayListenerState(
  history: NativeReplayListenerHistory,
  observation: NativeReplayListenerObservation,
): boolean {
  const replay = observation.events.find(
    ({ kind }) => kind === `native replay success`,
  )
  const read = observation.events.find(
    ({ kind }) => kind === `loader boundary read`,
  )
  return (
    observation.receivedOriginalPromise &&
    observation.providerReturnedOriginalPromise &&
    observation.requestStartedDuringReplay &&
    observation.replayPendingAfterFirstSettlement &&
    observation.targetParticipants > 0 &&
    observation.replaySuccesses === 1 &&
    replay !== undefined &&
    read !== undefined &&
    (history.first === `replay gate`
      ? replay.at < read.at
      : read.at < replay.at)
  )
}

export function checkNativeReplayListenerFulfillment(
  observation: NativeReplayListenerObservation,
): void {
  // No reported participant is a receiving-reach failure, not evidence that
  // a successfully acquired request rejected. The state's check reports it.
  if (observation.targetParticipants === 0) return
  const errors = [
    ...observation.participantErrors,
    ...observation.uncaughtErrors,
  ]
  if (
    observation.fulfilledParticipants !== observation.targetParticipants ||
    errors.length > 0
  ) {
    rejectAt(
      `after native replay and current request settle`,
      new Error(
        `A fulfilled current request did not keep its successful participant outcome across replay.`,
        { cause: errors[0] },
      ),
      `request authority fulfillment and invariant`,
    )
  }
}
