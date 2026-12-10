/**
 * A fresh rotated follower trusts durable rows only after every retained demand
 * reacquires from its elected owner. Loads wait for that evidence to apply.
 * Authority: the maintainer's design in #2139 and the follower applied-settlement
 * law from #2128, recorded in oracle-coverage.md (SQLite persistence).
 * Failed reacquisitions keep the cache untrusted and report a remote failure;
 * released demands impose no obligation. Retry policy after failure and a new
 * demand after a superseding leader rotation remain contract decisions.
 *
 * This small model maps a/b/c to distinct source demands. Version 1 belongs to
 * the retired cache, 2 to fresh acquisition, 3 to a later owner update, and 4
 * to the elected owner after a second cache rotation.
 * Its state is the authored history and settled prefix, never production queues.
 * These histories withdraw the old baseline, then deliver fresh rows only by
 * active-demand restore. A retired b receives no row in that history. This does
 * not forbid a Collection from retaining a row already published before release
 * or receiving unrelated rows through another live source path. The driver must
 * honor its requested filter: sqlite-persistence.md, "On-demand Collections".
 * persisted-oracle.test.ts supplies the controlled driver; the Browser receiver
 * supplies real coordinator, SQLite and native-channel production paths.
 */
import fc from 'fast-check'

export type RotatedReacquisitionHistory = {
  order: [`a`, `b`] | [`b`, `a`]
  noticeBetween: boolean
  // Which reacquisitions fail. `released` means demand b is released
  // while it reacquires; its later ensure rejection is not a failure.
  fails: `none` | `a` | `b` | `both` | `released`
  // A new demand, c, loads while the reacquisitions are in flight.
  newDemand?: boolean
  // Receiver-only replay selection; generated histories retain the full matrix.
  receivingSchedule?: `retained-a-retired-b`
  // c may already own a request in the fresh generation when restart returns.
  demandBeforeSourceRestart?: boolean
  // How rotation starts: the source asks for scoped recovery after both
  // demands loaded, or both callers request their first loads while one
  // old-generation adapter read is held before claim loss.
  trigger?: `source` | `claim-lost-during-reads` | `initial-transport-held`
  // Error representation does not establish whether the caller retired demand.
  // Existing histories retain their default errors and replay coordinates.
  errorRepresentation?: FollowerErrorRepresentation
  retirement?: `release` | `abort`
  // Retirement and transport settlement are independent events.
  retiredSettlement?: `held` | `resolve` | `reject`
  retainedFailure?: boolean
  failedDemand?: `retain` | `release` | `abort`
  supersededResult?: `resolve` | `reject`
  retiredNewDemand?: boolean
  oldResultDuringRestart?: `resolve` | `reject`
  oldRejectionDuringIndex?: boolean
  // The restart hook's promise is a different authority boundary from an old
  // coordinator result. A superseded hook cannot terminalize its replacement.
  restartFailure?: `current` | `before-current-result` | `after-current-result`
  // Two scoped recoveries overlap before the first dispatches reacquisition.
  // The hold is at an adapter boundary, never a private mutex reservation.
  overlappingRotation?: {
    boundary: `rotation` | `index`
    rejection: `before-supersession` | `after-supersession`
    idleTurns: number
  }
  // Negative controls preserve an ordinary current-route failure, recovery
  // without managed storage IDs, and managed rotation to a local source owner.
  // Neither recovery supplies a successful current acquisition while held.
  recoveryControl?: `current-route` | `unmanaged` | `local-leader`
  recoveryControlIdleTurns?: number
}
export type VersionedRow = { id: string; group: string; v: number }
export type ReacquisitionObservation = {
  rows: Record<`a` | `b` | `c`, number | undefined>
  // The new demand's load, when the history has one.
  newLoad?: `pending` | `fulfilled` | `rejected`
  // `retrying`: ready, with a failure reason.
  status: `crashed` | `stopped` | `retrying` | `healthy`
}
export type FollowerCallerObservation = {
  outcome: `pending` | `fulfilled` | `rejected`
  visibleVersion?: number
  error?: unknown
}

// A retained caller follows the current acquisition, regardless of which
// retired transport first answers. Current failure rejects it with that error;
// current success fulfills it only once its establishing row is public.
// This projection combines caller settlement and its continuation's row read.
export function expectedRetainedFollowerCaller(
  current: ReacquisitionObservation,
  group: `a` | `b`,
  currentFailure?: { error: unknown },
): FollowerCallerObservation {
  if (currentFailure)
    return { outcome: `rejected`, error: currentFailure.error }
  const visibleVersion = current.rows[group]
  return visibleVersion === undefined
    ? { outcome: `pending` }
    : { outcome: `fulfilled`, visibleVersion }
}

// These alternatives judge only ordinary failure, unmanaged recovery and
// managed takeover by a local source owner. Ordinary and unmanaged failures
// retain their delivered error. Local takeover may reject that caller or hold
// it for its current source acquisition; fulfillment needs an applied row.
// Once that acquisition fails, the caller owes a delivered failure. This is
// not the elected-owner follower handoff law: that stricter judgment above
// requires the caller to follow the fresh follower acquisition's result.
export function expectedFollowerCallerOutcomes(
  current: ReacquisitionObservation,
  group: `a` | `b`,
  failures: ReadonlyArray<unknown>,
  replacementHeld: boolean,
): Array<FollowerCallerObservation> {
  return [
    ...(replacementHeld
      ? [expectedRetainedFollowerCaller(current, group)]
      : []),
    ...failures.map((error) =>
      expectedRetainedFollowerCaller(current, group, { error }),
    ),
  ]
}

export function followerCallerViolations(
  actual: FollowerCallerObservation | undefined,
  expected: FollowerCallerObservation,
): Array<string> {
  const failures: Array<string> = []
  if (actual?.outcome !== expected.outcome)
    failures.push(
      `caller: expected ${expected.outcome}, received ${actual?.outcome}`,
    )
  if (actual?.visibleVersion !== expected.visibleVersion)
    failures.push(
      `caller row: expected ${expected.visibleVersion}, received ${actual?.visibleVersion}`,
    )
  if (actual?.error !== expected.error)
    failures.push(`caller did not receive the current acquisition's error`)
  return failures
}
// Opaque revision tokens are authored by the receiving provider independently
// of row values. The observer forwards real Collection receipts unchanged.
// These facts split source authorship, result delivery and public application;
// they do not turn a coordinator reply into applied settlement.
export type FollowerSourceRevision = {
  token: string
  storageId: string | undefined
  group: `a` | `b` | `c`
  version: number
}
export type FollowerPublicApplication = {
  id: number
  storageId: string | undefined
  keys: Array<string>
  revisions: Record<string, string | undefined>
  truncate?: boolean
  outcome: `pending` | `visible` | `rejected`
  receiptKind?: `true` | `promise`
  observation?: ReacquisitionObservation
}
export type FollowerPublication = {
  kind: `change` | `health` | `applied`
  applicationId?: number
  storageId: string | undefined
  observation: ReacquisitionObservation
  subscriberRows: ReacquisitionObservation[`rows`]
  revisions: Record<string, string | undefined>
  deliveries: Array<{
    storageId: string
    group: string | undefined
    outcome: `fulfilled` | `rejected`
  }>
}
export function followerApplicationCoverage(
  applications: ReadonlyArray<FollowerPublicApplication>,
  requiredRevisions: ReadonlyArray<string>,
): boolean {
  return requiredRevisions.every((token) =>
    applications.some(
      (application) =>
        application.outcome === `visible` &&
        Object.values(application.revisions).includes(token),
    ),
  )
}
// Only the selected source heads are owed at these deferred receipt cuts.
// Earlier accepted commits can publish together at a newer source head; they
// need not expose their older values separately. Required tokens come from
// authored source revisions, never from choosing a token for an observed row.
export function followerHeadApplicationViolations(
  source: ReadonlyArray<FollowerSourceRevision>,
  applications: ReadonlyArray<FollowerPublicApplication>,
  requiredRevisions: ReadonlyArray<string>,
): Array<string> {
  const violations: Array<string> = []
  for (const token of requiredRevisions) {
    const revision = source.find((entry) => entry.token === token)
    if (!revision) {
      violations.push(
        `instrument: required token ${token} has no authored revision`,
      )
      continue
    }
    const head = source
      .filter(
        (entry) =>
          entry.storageId === revision.storageId &&
          entry.group === revision.group,
      )
      .at(-1)
    if (head?.token !== token) {
      violations.push(
        `instrument: required token ${token} is not its source head`,
      )
      continue
    }
    const key = `${revision.group}-row`
    const credited = applications.filter(
      (application) =>
        application.outcome === `visible` &&
        application.revisions[key] === token,
    )
    if (credited.length === 0)
      violations.push(
        `${token}: required source head has no visible application`,
      )
    for (const application of credited) {
      if (application.storageId !== revision.storageId)
        violations.push(`${token}: receipt names another cache generation`)
      if (!application.observation)
        violations.push(
          `${token}: instrument: applied receipt has no row observation`,
        )
      else if (
        application.observation.rows[revision.group] !== revision.version
      )
        violations.push(
          `${token}: applied ${revision.group} expected ${revision.version}, received ${application.observation.rows[revision.group]}`,
        )
    }
  }
  return violations
}

export const expectedReacquisition = (
  history: RotatedReacquisitionHistory,
  settled:
    | number
    | {
        settled: ReadonlyArray<`a` | `b`>
        noticeApplied: boolean
        applicationHeld?: boolean
        failedDemandRetired?: boolean
        crossingReplyHeld?: boolean
      },
): ReacquisitionObservation => {
  const fails = (group: `a` | `b`) =>
    history.fails === group ||
    history.fails === `both` ||
    (group === `a` && history.retainedFailure === true)
  const progress =
    typeof settled === `number`
      ? {
          settled: history.order.slice(0, settled),
          noticeApplied: history.noticeBetween && settled === 2,
          applicationHeld: false,
        }
      : settled
  // #2139 design 2/6: only retained demands owe fresh acquisition. The
  // glossary abort law ends that obligation even if transport never settles.
  const bRetired = history.fails === `released` || progress.failedDemandRetired
  const obligations = bRetired ? ([`a`] as const) : ([`a`, `b`] as const)
  const allSettled = obligations.every((group) =>
    progress.settled.includes(group),
  )
  const trusted = allSettled && obligations.every((group) => !fails(group))
  // A current result establishes trust. Only application exposes those rows.
  const visible = trusted && !progress.applicationHeld
  // A failed reacquisition is reported when it settles, and the next
  // remote request that succeeds clears it (maintainer decision: a coarse
  // clear). A released demand's aborted ensure is neither.
  let failed = false
  for (const group of progress.settled)
    if (fails(group)) failed = true
    else if (!(group === `b` && history.fails === `released`)) failed = false
  const acquiredVersion = history.supersededResult ? 4 : 2
  return {
    rows: visible
      ? {
          a: progress.noticeApplied ? 3 : acquiredVersion,
          // sqlite-persistence.md, "On-demand Collections": recovery withdrew
          // the baseline, so no newly restored row is owed to retired demand.
          b: bRetired ? undefined : acquiredVersion,
          c: history.newDemand ? 2 : undefined,
        }
      : { a: undefined, b: undefined, c: undefined },
    ...(history.newDemand
      ? {
          newLoad:
            progress.crossingReplyHeld ||
            !allSettled ||
            (trusted && progress.applicationHeld)
              ? (`pending` as const)
              : visible
                ? (`fulfilled` as const)
                : (`rejected` as const),
        }
      : {}),
    status: failed ? `retrying` : `healthy`,
  }
}

// Every driver uses this comparison at the held and applied settlement cuts.
// Keep undefined rows: their absence distinguishes quarantine from early trust.
export function followerReacquisitionViolations(
  actual: ReacquisitionObservation,
  expected: ReacquisitionObservation,
): Array<string> {
  const failures: Array<string> = []
  for (const group of [`a`, `b`, `c`] as const)
    if (actual.rows[group] !== expected.rows[group])
      failures.push(
        `${group}: expected ${expected.rows[group]}, received ${actual.rows[group]}`,
      )
  if (actual.newLoad !== expected.newLoad)
    failures.push(
      `load: expected ${expected.newLoad}, received ${actual.newLoad}`,
    )
  if (actual.status !== expected.status)
    failures.push(
      `status: expected ${expected.status}, received ${actual.status}`,
    )
  return failures
}

// #2139 design 1/2 does not require all retained keys in the first normal-path
// publication. Permit per-key restoration after every retained success arrives.
// Each present value must enact its source-authored revision, and an applied
// later revision cannot regress. The token frontier comes from recorded public
// commits, never from choosing a revision that matches the observed row value.
// Missing attribution is an instrument failure; a receipt with the wrong value
// is a semantic mismatch even if a later publication repairs that value.
export function followerPublicationViolations(
  history: RotatedReacquisitionHistory,
  source: ReadonlyArray<FollowerSourceRevision>,
  trace: ReadonlyArray<FollowerPublication>,
): Array<string> {
  const violations: Array<string> = []
  const frontier = new Map<string, number>()
  const retained = history.fails === `released` ? [`a`] : [`a`, `b`]
  for (const [index, event] of trace.entries()) {
    const delivered = event.deliveries.filter(
      (delivery) => delivery.storageId === event.storageId,
    )
    const trusted = retained.every((group) =>
      delivered.some(
        (delivery) =>
          delivery.group === group && delivery.outcome === `fulfilled`,
      ),
    )
    if (event.kind === `change` && event.applicationId === undefined)
      violations.push(
        `${index}: instrument: publication has no observed commit`,
      )
    if (event.observation.status === `crashed`)
      violations.push(`${index}: remote history crashed the Collection`)
    if (event.observation.status === `stopped`)
      violations.push(`${index}: remote history stopped the source`)
    if (event.kind === `health`) {
      // Retired transport decides nothing, including the coarse-clear frame.
      // Judge a health publication from the latest live remote outcome. Earlier
      // row publications need not wait for the error-report continuation.
      const latest = delivered
        .filter(
          (delivery) =>
            !(delivery.group === `b` && history.fails === `released`),
        )
        .at(-1)
      const expected = latest?.outcome === `rejected` ? `retrying` : `healthy`
      if (event.observation.status !== expected)
        violations.push(
          `${index}: health expected ${expected}, received ${event.observation.status}`,
        )
    }
    for (const group of [`a`, `b`, `c`] as const) {
      const actual = event.observation.rows[group]
      if (
        (event.kind === `change` || event.kind === `applied`) &&
        event.subscriberRows[group] !== actual
      )
        violations.push(
          `${index}: ${group} subscriber fold: expected ${actual}, received ${event.subscriberRows[group]}`,
        )
      const key = `${group}-row`
      if (actual === undefined) {
        if (frontier.has(key))
          violations.push(
            `${index}: ${group} lost an applied row without an authored removal`,
          )
        continue
      }
      if (!trusted || (group === `b` && history.fails === `released`)) {
        violations.push(
          `${index}: ${group} published without retained-demand authority`,
        )
        continue
      }
      const token = event.revisions[key]
      const rank = source.findIndex((revision) => revision.token === token)
      const revision = source[rank]
      if (!revision) {
        violations.push(
          `${index}: instrument: ${group} has no authored revision token`,
        )
        continue
      }
      if (revision.storageId !== event.storageId || revision.group !== group)
        violations.push(
          `${index}: ${group} published another generation or demand's revision`,
        )
      if (actual !== revision.version)
        violations.push(
          `${index}: ${group}: authored ${revision.version}, received ${actual}`,
        )
      if (rank < (frontier.get(key) ?? -1))
        violations.push(
          `${index}: ${group} regressed to an earlier source revision`,
        )
      frontier.set(key, Math.max(rank, frontier.get(key) ?? -1))
    }
  }
  return violations
}

// Real receivers vary reply order and a later owner update. The success lane
// certifies fresh-owner notices; a separate error lane below certifies native
// RPC normalization and the same quarantine law. The additive retirement lane
// holds the native source reply after actual caller release or signal abort.
export const followerRotationReceivingHistory: fc.Arbitrary<RotatedReacquisitionHistory> =
  fc.record({
    order: fc.oneof(
      fc.tuple(fc.constant(`a`), fc.constant(`b`)),
      fc.tuple(fc.constant(`b`), fc.constant(`a`)),
    ),
    noticeBetween: fc.boolean(),
    fails: fc.constant(`none`),
    newDemand: fc.boolean(),
  })

// A provider may use any error name for a failed retained demand. Only the
// caller's ownership/signal establishes retirement. Every generated input
// crosses all representations for active failure and actual retirement, so an
// AbortError-shaped failure is always reached without conditioning on chance.
export const followerErrorRepresentations = [
  `error`,
  `abort-error`,
  `undefined`,
] as const
export type FollowerErrorRepresentation =
  (typeof followerErrorRepresentations)[number]
export function followerReacquisitionError(
  representation: FollowerErrorRepresentation,
): unknown {
  if (representation === `undefined`) return undefined
  const error = new Error(`owner reacquisition failed`)
  if (representation === `abort-error`) error.name = `AbortError`
  return error
}
export const followerReacquisitionErrorInputs = fc.record({
  order: fc.constantFrom<[`a`, `b`] | [`b`, `a`]>([`a`, `b`], [`b`, `a`]),
  noticeBetween: fc.boolean(),
  newDemand: fc.boolean(),
  fails: fc.constantFrom<`a` | `b` | `both`>(`a`, `b`, `both`),
  trigger: fc.constantFrom<`source` | `claim-lost-during-reads`>(
    `source`,
    `claim-lost-during-reads`,
  ),
  retirement: fc.constantFrom<`release` | `abort`>(`release`, `abort`),
})
// The additive retirement grammar preserves earlier campaign coordinates. Each
// sample runs held, late-success and late-failure transports after retirement;
// the held checkpoint separates logical obligations from coordinator promises.
export const followerRetirementInputs = fc.record({
  order: fc.constantFrom<[`a`, `b`] | [`b`, `a`]>([`a`, `b`], [`b`, `a`]),
  noticeBetween: fc.boolean(),
  newDemand: fc.boolean(),
  trigger: fc.constantFrom<`source` | `claim-lost-during-reads`>(
    `source`,
    `claim-lost-during-reads`,
  ),
  // Yield zero to two additional task turns around the authored rejection.
  // Both rejection orders and adapter holds are constructed for each sample.
  overlapIdleTurns: fc.integer({ min: 0, max: 2 }),
})

// The existing exhaustive two-demand grid combines reply order, an intervening
// notice, failed or retired acquisitions, and a new demand during recovery.
export const rotatedReacquisitionHistories: Array<RotatedReacquisitionHistory> =
  (
    [
      [`a`, `b`],
      [`b`, `a`],
    ] as const
  ).flatMap((order) =>
    [false, true].flatMap((noticeBetween) =>
      ([`none`, `a`, `b`, `both`, `released`] as const).flatMap((fails) =>
        [false, true].map((newDemand) => ({
          order: [...order],
          noticeBetween,
          fails,
          newDemand,
        })),
      ),
    ),
  )
