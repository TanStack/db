// Query DB reports an autonomous ordered reanswer after its establishing
// source transaction applies. The declaration observes the actual adapter call
// and the exposed authoritative base at that boundary.
import { BTreeIndex, whenSyncAccepted } from '@tanstack/db'
import { startRun } from './refetch-ordered-prefix-driver-oracle'
import { settle } from './refetch-ordered-prefix-support'
import type {
  Case,
  RefetchReportControls,
} from './refetch-ordered-prefix-driver-oracle'
import type { Observation, Verdict } from '../../db/tests/oracle-property'

export const orderedReportApplicationLaw =
  'Query DB reports a changed ordered answer only after its establishing source rows apply'
export const orderedReportApplicationState =
  'an accepted ordered reanswer holds a loaded deletion behind optimism'

export const rejectedReportApplicationState =
  'the held ordered answer rejects with the source index comparison fault'
export const callbackThrewAfterReportApplicationState =
  'the held ordered answer applies even though its change callback throws'

export type ReportApplicationFault = 'index comparison' | 'change callback'
export type OrderedReportApplicationCase = Case & {
  publicationFault?: ReportApplicationFault
}

type Observe = (checkpoint: string, value: unknown) => void
type Report = { base: ReadonlyArray<number> }
type HeldAnswer = { accepted: boolean; held: boolean; baseHasKey: boolean }
type ApplicationOutcome =
  'pending' | 'fulfilled' | 'original rejection' | 'other rejection'
type ReleasedAnswer = {
  baseHasKey: boolean
  outcome: ApplicationOutcome
  injectedFaults: number
}

function deletedKey(history: OrderedReportApplicationCase): number {
  const deletion = [...history.history]
    .reverse()
    .find(({ type }) => type === 'delete')
  if (deletion?.type !== 'delete')
    throw new Error('expected a last deletion in the first reanswer')
  return deletion.id
}

// The controlled first reanswer deletes the authored key. An index comparison
// can reject that answer's receipt. A change callback runs only after the
// installation and cannot turn the applied receipt into a rejection.
export function modelOrderedReportApplication(
  history: OrderedReportApplicationCase,
) {
  return {
    key: deletedKey(history),
    rejects: history.publicationFault === 'index comparison',
    injectsFault: history.publicationFault !== undefined,
  }
}

export async function driveOrderedReportApplication(
  history: OrderedReportApplicationCase,
  observe: Observe,
): Promise<void> {
  const key = deletedKey(history)
  const fault = history.publicationFault
  const cause = new Error(`ordered answer ${fault} fault`)
  let armed = false
  let injectedFaults = 0
  const inject = () => {
    injectedFaults++
    throw cause
  }
  let heldRefetch = false
  let activeCase = false
  let outcome: ApplicationOutcome = 'pending'
  const run = await startRun(history, {
    observeSource: (source) => {
      if (fault === 'index comparison') {
        const deletedRank = source.base.get(key)!.rank
        source.createIndex((row) => row.rank, {
          name: 'faulting source order',
          indexType: BTreeIndex,
          options: {
            compareFn: (left: number, right: number) => {
              if (armed && left === deletedRank && right === deletedRank)
                inject()
              return left - right
            },
          },
        })
      } else if (fault === 'change callback') {
        source.subscribeChanges(
          (changes) => {
            if (
              armed &&
              changes.some(
                (change) => change.type === 'delete' && change.key === key,
              )
            )
              inject()
          },
          { includeInitialState: true },
        )
      }
    },
    observeCommit: (deletes, receipt) => {
      // The first establishing receipt is distinct from any later bounded
      // repair for the same key.
      if (!heldRefetch || !deletes.includes(key)) return
      heldRefetch = false
      observe('held answer', {
        accepted: whenSyncAccepted(receipt) === true,
        held: receipt !== true,
        baseHasKey: run.exposedBaseHas(key),
      } satisfies HeldAnswer)
      if (receipt === true) outcome = 'fulfilled'
      else
        void receipt.then(
          () => {
            outcome = 'fulfilled'
          },
          (error) => {
            outcome = error === cause ? 'original rejection' : 'other rejection'
          },
        )
    },
    routeReport: (deliver, base) => {
      if (activeCase) observe('report', { base } satisfies Report)
      // Inspect the actual adapter call without starting repair acquisitions
      // that could remove the controlled key after its defining receipt fails.
      if (!fault) deliver()
    },
  })
  let primary: { error: unknown } | undefined
  try {
    for (const action of history.history) {
      // Backend deletes are private before this hold. There is no earlier
      // reanswer whose unrelated already-applied report could reach this cut.
      if (action.type === 'hold') activeCase = true
      heldRefetch = action.type === 'refetch' && run.holding()
      if (action.type === 'release') armed = true
      await run.apply(action)
      if (action.type === 'release') {
        armed = false
        observe('released answer', {
          baseHasKey: run.exposedBaseHas(key),
          outcome,
          injectedFaults,
        } satisfies ReleasedAnswer)
      }
    }
  } catch (error) {
    primary = { error }
  } finally {
    armed = false
  }
  await finishReportDriver(run, primary)
}

export function reachedOrderedReportApplication(
  observations: ReadonlyArray<Observation>,
): ReadonlyArray<string> {
  const heldAnswer = observations.find(
    ({ checkpoint }) => checkpoint === 'held answer',
  )?.value as HeldAnswer | undefined
  if (!heldAnswer?.accepted || !heldAnswer.held || !heldAnswer.baseHasKey)
    return []
  const released = observations.find(
    ({ checkpoint }) => checkpoint === 'released answer',
  )?.value as ReleasedAnswer | undefined
  if (
    released?.injectedFaults &&
    released.outcome === 'original rejection' &&
    released.baseHasKey
  )
    return [orderedReportApplicationState, rejectedReportApplicationState]
  if (
    released?.injectedFaults &&
    released.outcome === 'fulfilled' &&
    !released.baseHasKey
  )
    return [
      orderedReportApplicationState,
      callbackThrewAfterReportApplicationState,
    ]
  return [orderedReportApplicationState]
}

export function checkOrderedReportApplication(
  _history: OrderedReportApplicationCase,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelOrderedReportApplication>,
): Verdict {
  if (!reachedOrderedReportApplication(observations).length) {
    return {
      kind: 'violation',
      checkpoint: 'held answer',
      difference: 'ordered answer did not reach accepted, unapplied deletion',
    }
  }
  const released = observations.find(
    ({ checkpoint }) => checkpoint === 'released answer',
  )?.value as ReleasedAnswer | undefined
  if (
    released?.baseHasKey !== expected.rejects ||
    released.outcome !==
      (expected.rejects ? 'original rejection' : 'fulfilled') ||
    released.injectedFaults > 0 !== expected.injectsFault
  ) {
    return {
      kind: 'violation',
      checkpoint: 'released answer',
      difference: `the released answer observed ${JSON.stringify(released)} for deletion ${expected.key}`,
    }
  }
  for (const { checkpoint, value } of observations) {
    if (
      checkpoint === 'report' &&
      (expected.rejects || (value as Report).base.includes(expected.key))
    ) {
      return {
        kind: 'violation',
        law: orderedReportApplicationLaw,
        checkpoint,
        difference: expected.rejects
          ? `ordered report announced for rejected deletion ${expected.key}`
          : `ordered report announced while its authoritatively deleted key ${expected.key} was still in the exposed base`,
      }
    }
  }
  return { kind: 'pass' }
}

export type HeldReportGuardCase = {
  firstId: number
  firstRank: number
  functionKey: boolean
  holdLaterWrite: boolean
}

export const heldReportGuardLaw =
  'An eligible ordered report starts bounded repair when a later accepted source write is held'
export const heldReportGuardState =
  'applied answer report with an independent accepted source write held'
export const unheldReportGuardState =
  'applied answer report with no independent held source write'

type GuardObservation = {
  appliedAnswer: boolean
  reportCount: number
  laterWrite: {
    started: boolean
    accepted: boolean
    pendingApplication: boolean
  }
  beforeReportAcquisitions: number
  acquisitions: Array<{
    ordered: boolean
    finite: boolean
    cursor: boolean
    refetch: boolean
  }>
}

function guardInput(history: HeldReportGuardCase): Case {
  return {
    scenario: {
      encoding: 'cursor',
      functionKey: history.functionKey,
      terms: 1,
      orderKey: 'rank',
      pageCap: undefined,
      limit: 1,
      offset: 0,
    },
    initial: Array.from({ length: 4 }, (_, offset) => ({
      id: history.firstId + offset,
      rank: history.firstRank,
      marked: true,
    })),
    history: [],
  }
}

// After A's source deletion applies, the controlled adapter sends one permitted
// invalidation at the public sync boundary. Any automatic Query reports are
// suppressed for this fixture. The held and unheld cases deliver the same
// input to core, independently of Query's choice to maintain or report a prefix.
export async function driveHeldReportGuard(
  history: HeldReportGuardCase,
  observe: Observe,
): Promise<void> {
  const first = history.firstId
  const previous = first + 3
  const replacement = first + 4
  let measuringAnswer = false
  const deletion = { applied: false }
  const controls: RefetchReportControls = {
    observeCommit: (deletedKeys, applied) => {
      if (!measuringAnswer || !deletedKeys.includes(previous)) return
      if (applied === true) deletion.applied = true
      else
        void applied.then(
          () => {
            deletion.applied = true
          },
          () => {},
        )
    },
    routeReport: () => {},
  }
  const run = await startRun(guardInput(history), controls)
  let primary: { error: unknown } | undefined
  try {
    await run.apply({ type: 'observe', id: first })
    await run.apply({ type: 'observe', id: first + 1 })
    await run.apply({ type: 'flip', id: replacement })
    measuringAnswer = true
    await run.apply({ type: 'delete', id: previous })
    await run.apply({
      type: 'upsert',
      id: replacement,
      rank: history.firstRank + 1,
    })
    await run.apply({ type: 'refetch' })
    measuringAnswer = false
    const afterAnswer = run.acquisitions.length
    const laterWrite = history.holdLaterWrite
      ? controls.holdSourceUpdate!(first)
      : undefined
    let pendingApplication =
      laterWrite !== undefined && laterWrite.applied !== true
    if (laterWrite && laterWrite.applied !== true) {
      const settled = () => {
        pendingApplication = false
      }
      void laterWrite.applied.then(settled, settled)
    }
    await settle()
    const beforeReport = run.acquisitions.length
    const appliedAnswer =
      deletion.applied &&
      run.exposedBaseHas(replacement) &&
      !run.exposedBaseHas(previous) &&
      run.windowIds().join() === String(replacement)
    const writeAtDelivery = {
      started: laterWrite !== undefined,
      accepted: laterWrite?.accepted === true,
      pendingApplication,
    }
    const reportCountBefore = run.reports()
    controls.invalidateSource!()
    await settle()
    observe('applied answer report', {
      appliedAnswer,
      reportCount: run.reports() - reportCountBefore,
      laterWrite: writeAtDelivery,
      beforeReportAcquisitions: beforeReport - afterAnswer,
      acquisitions: run.acquisitions.slice(beforeReport).map((request) => ({
        ordered: request.orderBy !== undefined,
        finite: request.limit !== undefined,
        cursor: request.cursor !== undefined,
        refetch: request.refetch === true,
      })),
    } satisfies GuardObservation)
    await run.apply({ type: 'release' })
    if (laterWrite?.applied !== true) await laterWrite?.applied
  } catch (error) {
    primary = { error }
  }
  await finishReportDriver(run, primary)
}

async function finishReportDriver(
  run: Awaited<ReturnType<typeof startRun>>,
  primary: { error: unknown } | undefined,
): Promise<void> {
  const failures = await run.cleanup()
  if (primary && failures.length) {
    throw new AggregateError(
      [primary.error, ...failures],
      'report driver and cleanup failed',
      { cause: primary.error },
    )
  }
  if (primary) throw primary.error
  if (failures.length)
    throw new AggregateError(failures, 'report driver cleanup failed')
}

export function modelHeldReportGuard(history: HeldReportGuardCase): 0 | 1 {
  return history.holdLaterWrite ? 1 : 0
}

export function reachedHeldReportGuard(
  observations: ReadonlyArray<Observation>,
): ReadonlyArray<string> {
  const report = observations.find(
    ({ checkpoint }) => checkpoint === 'applied answer report',
  )?.value as GuardObservation | undefined
  if (
    !report?.appliedAnswer ||
    report.reportCount !== 1 ||
    report.beforeReportAcquisitions !== 0
  )
    return []
  if (!report.laterWrite.started) return [unheldReportGuardState]
  return report.laterWrite.accepted && report.laterWrite.pendingApplication
    ? [heldReportGuardState]
    : []
}

export function checkHeldReportGuard(
  _history: HeldReportGuardCase,
  observations: ReadonlyArray<Observation>,
  expected: 0 | 1,
): Verdict {
  const checkpoint = 'applied answer report'
  const report = observations.find((entry) => entry.checkpoint === checkpoint)
    ?.value as GuardObservation | undefined
  const state = expected === 1 ? heldReportGuardState : unheldReportGuardState
  if (!report || !reachedHeldReportGuard(observations).includes(state)) {
    return {
      kind: 'violation',
      checkpoint,
      difference:
        'the applied answer and controlled source-write state did not reach report delivery',
    }
  }
  const actual = report.acquisitions
  if (
    actual.length === expected &&
    actual.every(
      ({ ordered, finite, cursor, refetch }) =>
        ordered && finite && !cursor && refetch,
    )
  ) {
    return { kind: 'pass' }
  }
  return {
    kind: 'violation',
    law: heldReportGuardLaw,
    checkpoint,
    difference: `report started ${JSON.stringify(actual)}; expected ${expected} bounded first-page acquisitions`,
  }
}
