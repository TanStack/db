/**
 * The independent model for the Electric retry-decision law. It is shared by
 * the retry-decision oracle in `electric-oracle.property.test.ts`, which
 * drives a controlled ShapeStream, and by the installed-client receiving path in
 * `electric-sdk-delivery-oracle.property.test.ts`. It reads no production
 * state. The law and its history grammar are documented beside the
 * retry-decision oracle.
 */
// `full-log` and `progressive` demands wait on the established snapshot.
// `eager` and `changes-only` sources have no such wait, so their histories
// observe only status, readiness, and row visibility.
export type RetryWait = `full-log` | `progressive` | `eager` | `changes-only`
export type RetryDecision =
  `sync-retry` | `sync-give-up` | `throw` | `async-retry` | `async-give-up`
export type RetryStep =
  | { kind: `demand` }
  | { kind: `error`; decision: RetryDecision }
  | { kind: `decide` }
  | { kind: `up-to-date` }
  | { kind: `client-give-up` }
  | { kind: `abort` }
  | { kind: `hold` }
  | { kind: `release` }
  // The next up-to-date commit is accepted later, as a persistence wrapper
  // accepts after its durable step; `accept` settles that acceptance.
  | { kind: `hold-acceptance` }
  | { kind: `accept` }
  // The held acceptance rejects: the persistence step failed.
  | { kind: `accept-fails` }
export type RetryHistory = {
  wait: RetryWait
  hasOnError: boolean
  // The stream's external signal is already aborted when sync starts.
  abortedAtStart?: boolean
  // A `status:change` listener cleans the Collection up when it enters
  // `error`, inside the failure's own notification.
  cleanupOnError?: boolean
  steps: Array<RetryStep>
}
export type RetrySettlement = `pending` | `fulfilled` | `rejected:${string}`
export type RetryObservation = {
  status: string
  demands: Array<RetrySettlement>
  rowVisible: boolean
  // A readiness wait started with the history. It rejects with the same
  // cause as every waiting demand. Not compared after cleanup.
  preload?: RetrySettlement
  // An `awaitTxId` and an `awaitMatch` that no evidence satisfies, started
  // with the history: both `pending`, or both `rejected`.
  waits?: `pending` | `rejected`
  // The same pair started at this checkpoint, after the step. Not compared
  // after cleanup, when a later run could still supply the evidence.
  lateWaits?: `pending` | `rejected`
  // While `ready`, whether the source node shows an `error`.
  health?: `error` | `none`
}

export type RetryModel = {
  truncates: boolean
  waits: boolean
  rows: boolean
  cleanupOnError: boolean
  cleanedUp: boolean
  // The first up-to-date is committed and its acceptance is pending.
  acceptanceArmed: boolean
  committed: boolean
  // The source stopped after its first snapshot was committed.
  stopped: boolean
  // The source gave up after the Collection became ready, or while its
  // first snapshot's acceptance was pending and that acceptance succeeded.
  gaveUpAfterReady: boolean
  ready: boolean
  visible: boolean
  held: boolean
  failed: string | undefined
  aborted: boolean
  deciding: { decision: RetryDecision; cause: string } | undefined
  demands: Array<RetrySettlement>
}

// Each error, throw, and abort has a tag, so a rejection's cause can be
// compared by identity without reading production state.
export function retryModelFail(model: RetryModel, cause: string): void {
  // Once the first snapshot is committed, a final failure is a post-ready
  // failure: the Collection still becomes ready when that snapshot is
  // accepted, and the demands it covers settle with its rows.
  if (model.committed && !model.ready) {
    model.stopped = true
    return
  }
  // HEALTH-1: a give-up after ready is the source node's error.
  if (model.ready) {
    model.gaveUpAfterReady = true
    return
  }
  if (model.failed !== undefined) return
  model.failed = cause
  model.demands = model.demands.map((settlement): RetrySettlement =>
    settlement === `pending` ? `rejected:${cause}` : settlement,
  )
  // The failure is decided before any cleanup it triggers, so a demand it
  // rejected stays rejected with its cause.
  if (model.cleanupOnError) model.cleanedUp = true
}

export function retryStepIsLegal(model: RetryModel, step: RetryStep): boolean {
  if (model.cleanedUp) return false
  if (step.kind === `accept` || step.kind === `accept-fails`)
    return model.committed && !model.ready && model.failed === undefined
  if (step.kind === `hold-acceptance`)
    return !model.acceptanceArmed && !model.ready && !model.committed
  if (step.kind === `decide`) return model.deciding !== undefined
  // Only a held optimistic transaction can be released, whether or not the
  // stream has stopped.
  if (step.kind === `release`) return model.held
  // A stopped stream delivers nothing more. A second up-to-date while the
  // first snapshot's acceptance is pending is outside this grammar.
  if (model.stopped) return step.kind === `demand` && !model.aborted
  // A failed or aborted Collection refuses new optimistic writes.
  if (model.failed !== undefined || model.aborted) return false
  if (step.kind === `hold`) return !model.held && !model.ready
  switch (step.kind) {
    case `demand`:
      return model.waits
    case `error`:
    case `client-give-up`:
      return model.deciding === undefined
    case `up-to-date`:
      return !model.ready && !model.committed && model.deciding === undefined
    case `abort`:
      return true
  }
}

// The ready snapshot's rows become visible; every waiting demand settles.
export function retryModelApply(model: RetryModel): void {
  model.visible = model.rows
  model.demands = model.demands.map((settlement): RetrySettlement =>
    settlement === `pending` ? `fulfilled` : settlement,
  )
}

// The model: what a source that still tries, or has given up, promises.
export function applyRetryModel(
  model: RetryModel,
  step: RetryStep,
  hasOnError: boolean,
  tag: string,
): void {
  switch (step.kind) {
    case `demand`:
      model.demands.push(
        model.visible
          ? `fulfilled`
          : model.failed !== undefined
            ? `rejected:${model.failed}`
            : `pending`,
      )
      return
    case `error`:
      if (!hasOnError || step.decision === `sync-give-up`) {
        retryModelFail(model, tag)
      } else if (step.decision === `throw`) {
        retryModelFail(model, `thrown-${tag}`)
      } else if (
        step.decision === `async-retry` ||
        step.decision === `async-give-up`
      ) {
        model.deciding = { decision: step.decision, cause: tag }
      }
      return
    case `decide`: {
      const deciding = model.deciding!
      model.deciding = undefined
      if (deciding.decision === `async-give-up` && !model.aborted) {
        retryModelFail(model, deciding.cause)
      }
      return
    }
    case `up-to-date`:
      // Core marks a Collection ready when a commit carries a truncate, as a
      // progressive history's first up-to-date does, whatever its acceptance.
      if (model.acceptanceArmed && !model.truncates) {
        model.acceptanceArmed = false
        model.committed = true
      } else model.ready = true
      if (!model.held || model.truncates) retryModelApply(model)
      return
    case `hold-acceptance`:
      model.acceptanceArmed = true
      return
    case `accept`:
      // The committed snapshot is usable: the Collection is ready, whatever
      // errors, retries, or give-ups arrived while it waited. READY-9: a
      // give-up or an external abort while it waited is then a post-ready
      // failure (HEALTH-1).
      model.ready = true
      if (model.stopped) model.gaveUpAfterReady = true
      return
    case `accept-fails`: {
      // The snapshot never became usable, so this is an initial failure with
      // the acceptance failure's cause.
      const cause = `accept-failed-${tag}`
      model.failed = cause
      model.demands = model.demands.map((settlement): RetrySettlement =>
        settlement === `pending` ? `rejected:${cause}` : settlement,
      )
      if (model.cleanupOnError) model.cleanedUp = true
      return
    }
    case `hold`:
      model.held = true
      return
    case `release`:
      model.held = false
      if (model.ready || model.committed) retryModelApply(model)
      return
    case `client-give-up`:
      retryModelFail(model, tag)
      return
    case `abort`:
      // An external abort is a provider failure. Before the first ready it
      // fails the initial sync. After it, the snapshot has already arrived,
      // so a waiting demand still settles when its rows apply, and the
      // source no longer syncs: the node's error (HEALTH-1; maintainer
      // decision 2026-11-02, deliberate or not, an aborted stream is not
      // syncing).
      retryModelFail(model, `StreamAbortedError`)
      model.aborted = true
      if (model.committed) model.stopped = true
      return
  }
}

export function expectedRetryObservation(
  model: RetryModel,
  cleanupRequested: boolean,
): RetryObservation {
  const cleanedUp = cleanupRequested || model.cleanedUp
  const stopped =
    model.failed !== undefined || model.gaveUpAfterReady || model.aborted
  return {
    preload: cleanedUp
      ? undefined
      : model.failed !== undefined
        ? `rejected:${model.failed}`
        : model.ready
          ? `fulfilled`
          : `pending`,
    status: cleanedUp
      ? `cleaned-up`
      : model.failed !== undefined
        ? `error`
        : model.ready
          ? `ready`
          : `loading`,
    // Cleanup ends a waiting demand quietly, unless an earlier external
    // abort already failed the provider: then rows that never became
    // visible cannot fulfill it.
    demands: model.demands.map((settlement): RetrySettlement =>
      cleanedUp && settlement === `pending`
        ? model.aborted
          ? `rejected:AbortError`
          : `fulfilled`
        : settlement,
    ),
    rowVisible: !cleanedUp && model.visible,
    // EVID-2: a sync run retires when it fails or is cleaned up, and its
    // pending waits reject then (maintainer decision 2026-10-30). A wait
    // started after the failure rejects as well: no evidence can arrive.
    waits: cleanedUp || stopped ? `rejected` : `pending`,
    lateWaits: cleanedUp ? undefined : stopped ? `rejected` : `pending`,
    health:
      !cleanedUp && model.ready && model.failed === undefined
        ? model.gaveUpAfterReady
          ? `error`
          : `none`
        : undefined,
  }
}

export function createRetryModel(
  wait: RetryWait | boolean,
  cleanupOnError = false,
): RetryModel {
  // The boolean form is the installed-client path's full-log wait (`false`)
  // or a progressive wait (`true`).
  const resolved: RetryWait =
    typeof wait === `boolean` ? (wait ? `progressive` : `full-log`) : wait
  return {
    // A progressive history starts with a must-refetch, so its first
    // up-to-date commits a truncate, which core applies at once.
    truncates: resolved === `progressive`,
    waits: resolved === `full-log` || resolved === `progressive`,
    // A changes-only source delivers no snapshot rows.
    rows: resolved !== `changes-only`,
    cleanupOnError,
    cleanedUp: false,
    acceptanceArmed: false,
    committed: false,
    stopped: false,
    gaveUpAfterReady: false,
    ready: false,
    visible: false,
    held: false,
    failed: undefined,
    aborted: false,
    deciding: undefined,
    demands: [],
  }
}
