/**
 * Browser-safe recorder for the primary demand model's covered-replay
 * projection. The adapter controls load outcomes; this driver records public
 * rows, health and every subsequent adapter call. It computes no verdict.
 */
import { createCollection } from '../src/collection/index.js'
import { DbClient, collectionOptions } from '../src/client.js'
import { Query } from '../src/query/builder/index.js'
import { eq, isUndefined, not } from '../src/query/builder/functions.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import {
  createLiveQueryCollection,
  liveQueryCollectionOptions,
} from '../src/query/live-query-collection.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import { retainOracleCleanupObservation } from './oracle-cleanup.js'
import type {
  CoveredDemandHistory,
  DemandAcquisitionEvent,
  FailedChurnTrace,
  HeldSourceReportCut,
  HeldSourceReportInput,
  HeldSourceReportTrace,
  RecoveryPendingCut,
  RecoveryPendingTrace,
  SourceReportPresentation,
  SourceReportProblem,
} from './source-health-covered-demand-oracle.js'
import type { LoadSubsetOptions, SyncConfig } from '../src/types.js'

type Row = { id: number; parentId: number; tag?: number }
type SyncParams = Parameters<SyncConfig<Row, number>[`sync`]>[0]
export type CoveredDemandSnapshot = {
  status: string
  hasError: boolean
  originalCause: boolean
  rows: Array<Array<number | null>>
  pending: number
  requests: Array<Array<number>>
}
export type CoveredDemandTrace = {
  failed: CoveredDemandSnapshot
  covered: CoveredDemandSnapshot
  updates: Array<CoveredDemandSnapshot>
  recovery?: { callbacks: number; snapshot?: CoveredDemandSnapshot }
  replays?: Array<{ succeeded: boolean; snapshot: CoveredDemandSnapshot }>
  failedReplayRetry?: {
    start: CoveredDemandSnapshot
    before: CoveredDemandSnapshot
    after: CoveredDemandSnapshot
  }
  churn?: FailedChurnTrace
  recoveryPending?: RecoveryPendingTrace
  cleanupErrors?: ReadonlyArray<string>
  nativeErrors?: ReadonlyArray<string>
}
const task = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

export function receiveCoveredDemand(
  history: CoveredDemandHistory,
): Promise<CoveredDemandTrace>
export function receiveCoveredDemand(
  history: HeldSourceReportInput,
): Promise<HeldSourceReportTrace>
export function receiveCoveredDemand(
  history: CoveredDemandHistory | HeldSourceReportInput,
): Promise<CoveredDemandTrace | HeldSourceReportTrace>
export async function receiveCoveredDemand(
  history: CoveredDemandHistory | HeldSourceReportInput,
): Promise<CoveredDemandTrace | HeldSourceReportTrace> {
  if (`kind` in history) return receiveHeldSourceReport(history)
  const cause = new Error(`controlled child acquisition failed`)
  const truth = [
    1,
    2,
    3,
    ...(history.churnAction || history.recoveryPending ? [4] : []),
  ].map((key) => ({
    id: key * 10,
    parentId: key,
  }))
  let parentSync!: SyncParams
  let childSync!: SyncParams
  let throwNext = false
  let syncNext = false
  const requests: Array<Array<number>> = []
  const events: Array<DemandAcquisitionEvent> = []
  const tokens = new WeakMap<AbortSignal, number>()
  let serial = 0
  const pending = new Set<{
    resolve: () => void
    reject: (error: unknown) => void
    result: Promise<void>
    keys: Array<number>
  }>()
  let stopRecovery = () => {}
  let stopWindowObservation = () => {}
  const parents = createCollection<Row, number>({
    getKey: (row) => row.id,
    gcTime: 0,
    sync: {
      sync: (sync) => {
        parentSync = sync
        sync.begin()
        sync.write({ type: `insert`, value: { id: 1, parentId: 1 } })
        sync.commit()
        sync.markReady()
      },
    },
  })
  if (history.recoveryPending)
    parents.createIndex((row) => row.id, { indexType: BTreeIndex })
  const children = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    gcTime: 0,
    sync: {
      sync: (sync) => {
        childSync = sync
        sync.markReady()
        return {
          // Reload retires the run's resources through this callback, without
          // per-demand unloads. Keep that boundary in the acquisition trace.
          cleanup: () => {
            events.push({ kind: `cleanup`, token: null, keys: [] })
          },
          loadSubset: (request: LoadSubsetOptions) => {
            const rows = truth.filter(
              (row) =>
                !request.where ||
                evaluateReferenceExpression(request.where, row) === true,
            )
            requests.push(rows.map((row) => row.parentId))
            const token = ++serial
            if (request.signal) tokens.set(request.signal, token)
            events.push({
              kind: `load`,
              token,
              keys: rows.map((row) => row.parentId),
            })
            if (throwNext) {
              throwNext = false
              throw cause
            }
            const write = () => {
              sync.begin()
              for (const row of rows)
                sync.write({
                  type: children.base.has(row.id) ? `update` : `insert`,
                  value: row,
                })
              return sync.commit()
            }
            if (syncNext) {
              syncNext = false
              return write()
            }
            let resolve!: () => void
            let reject!: (error: unknown) => void
            const supplied = new Promise<void>((yes, no) => {
              resolve = yes
              reject = no
            })
            const load = {
              keys: rows.map((row) => row.parentId),
              resolve,
              reject,
              result: supplied.then(() =>
                Promise.resolve(write()).then(() => {}),
              ),
            }
            pending.add(load)
            request.signal?.addEventListener(
              `abort`,
              () => {
                pending.delete(load)
                reject(new DOMException(`aborted`, `AbortError`))
              },
              { once: true },
            )
            // Observe without replacing the result the real subscription receives.
            void load.result.then(
              () => pending.delete(load),
              () => pending.delete(load),
            )
            return load.result
          },
          unloadSubset: (request: LoadSubsetOptions) => {
            events.push({
              kind: `unload`,
              token: request.signal
                ? (tokens.get(request.signal) ?? null)
                : null,
              keys: truth
                .filter(
                  (row) =>
                    !request.where ||
                    evaluateReferenceExpression(request.where, row) === true,
                )
                .map((row) => row.parentId),
            })
          },
        }
      },
    },
  })
  const joined = new Query()
    .from({ parent: parents })
    .leftJoin({ child: children }, ({ parent, child }) =>
      eq(parent.id, child.parentId),
    )
  const definition = history.recoveryPending
    ? joined
        .where(({ child }) => not(isUndefined(child.id)))
        .orderBy(({ parent }) => parent.id, history.key === 2 ? `desc` : `asc`)
        .limit(1)
    : history.receiver === `windowed`
      ? joined.orderBy(({ parent }) => parent.id).limit(2)
      : joined
  const id = `covered-demand-${Math.random().toString(36).slice(2)}`
  const options = liveQueryCollectionOptions({ id, query: definition })
  const query =
    history.construction === `standalone`
      ? createLiveQueryCollection({ id, query: definition })
      : history.construction === `client`
        ? new DbClient().collection(collectionOptions(id, () => options))
        : history.construction === `replaced-utils`
          ? createCollection({
              ...options,
              // This projection calls public window helpers. Keep them when
              // adding a caller utility; the health-only path still replaces
              // every utility and owes no dropped helper.
              utils: history.recoveryPending
                ? { ...options.utils, replaced: (): true => true }
                : { replaced: (): true => true },
            })
          : createCollection(options)
  const capture = (since = requests.length): CoveredDemandSnapshot => ({
    status: query.status,
    hasError: query.health.error !== null,
    originalCause: query.health.error?.cause === cause,
    rows: query.toArray
      .map(({ parent, child }) => [
        parent.id,
        child?.id ?? null,
        parent.tag ?? 0,
      ])
      .sort((a, b) => a[0]! - b[0]!),
    pending: pending.size,
    requests: requests.slice(since).map((keys) => [...keys]),
  })
  const settle = async (succeeded: boolean, holdNewLoads = false) => {
    // Each turn awaits the actual promises returned to production, including
    // their applied receipts. The bound detects apparatus non-quiescence; it
    // is not a sleep intended to imply request completion.
    for (let turn = 0; turn < 8; turn++) {
      const loads = [...pending]
      for (const load of loads)
        if (succeeded) load.resolve()
        else load.reject(cause)
      await Promise.allSettled(loads.map((load) => load.result))
      await task()
      if (holdNewLoads) return
      if (pending.size === 0) return
    }
    throw new Error(`The covered-demand adapter did not quiesce`)
  }
  const settleOne = async (age: `first` | `last`, succeeded: boolean) => {
    const loads = [...pending]
    const load = age === `first` ? loads[0] : loads.at(-1)
    if (load) {
      if (succeeded) load.resolve()
      else load.reject(cause)
      await Promise.allSettled([load.result])
    }
    await task()
  }
  return retainOracleCleanupObservation<CoveredDemandTrace>(async () => {
    if (history.receiver === `deferred` && !children._deferSyncStart())
      throw new Error(`The receiving child sync start did not defer`)
    const preload = query.preload()
    void preload.catch(() => {})
    await task()
    await settle(true)
    await preload
    const retryPreparation = history.retryFailedReplay
      ? history.retryPreparation
      : undefined
    const pendingBeforeReplay =
      history.retryFailedReplay &&
      (retryPreparation === `churn` ||
        (!retryPreparation && history.pendingBeforeReplay))
    throwNext =
      !history.churnAction &&
      history.failure === `throw` &&
      !pendingBeforeReplay
    parentSync.begin()
    parentSync.write({
      type: `insert`,
      value: { id: history.key, parentId: history.key },
    })
    parentSync.commit()
    await task()
    let replacementSince = requests.length
    if (history.churnAction) {
      await settle(true)
      replacementSince = requests.length
      throwNext = history.failure === `throw`
      const peer = history.key === 2 ? 3 : 2
      parentSync.begin()
      parentSync.write({ type: `delete`, value: { id: 1, parentId: 1 } })
      parentSync.write({ type: `insert`, value: { id: peer, parentId: peer } })
      parentSync.commit()
      await task()
    }
    const replacementRequests = requests
      .slice(replacementSince)
      .map((keys) => [...keys].sort((a, b) => a - b))
    if (!pendingBeforeReplay) await settle(false)
    const failed = capture()
    const replay = async () => {
      if (history.replay === `truncate`) {
        childSync.begin()
        childSync.truncate({ markReady: false })
        childSync.commit()
      } else void children.reload().catch(() => {})
      await task()
    }
    let failedReplayRetry: CoveredDemandTrace[`failedReplayRetry`]
    if (history.retryFailedReplay) {
      // The failed replay is an additional prefix before the original replay
      // attempts. Record retry demand before any later success can repair it.
      const removeParent = async (key: number) => {
        parentSync.begin()
        parentSync.write({ type: `delete`, value: { id: key, parentId: key } })
        parentSync.commit()
        await task()
      }
      if (retryPreparation === `contraction`) await removeParent(1)
      if (retryPreparation === `churn`) {
        const peer = history.key === 2 ? 3 : 2
        parentSync.begin()
        parentSync.write({
          type: `insert`,
          value: { id: peer, parentId: peer },
        })
        parentSync.commit()
        await task()
      }
      const start = capture()
      await replay()
      let retrySince: number | undefined
      if (retryPreparation === `churn`) {
        // Replay the discovered churn history without an apparatus retry or
        // drain between its individually controlled acquisition outcomes.
        await settleOne(`last`, false)
        await settleOne(`last`, false)
        await settleOne(`last`, false)
        await removeParent(history.key === 2 ? 3 : 2)
        await settleOne(`last`, false)
        await settleOne(`first`, true)
        retrySince = requests.length
        await removeParent(1)
      } else await settle(false)
      const before = capture(retrySince)
      const since = requests.length
      const key =
        retryPreparation || history.updateFailedParent ? history.key : 1
      parentSync.begin()
      parentSync.write({
        type: `update`,
        value: { id: key, parentId: key, tag: 1 },
      })
      parentSync.commit()
      await task()
      failedReplayRetry = { start, before, after: capture(since) }
      await settle(false)
    }
    const replays: NonNullable<CoveredDemandTrace[`replays`]> = []
    let recoveryArmed = false
    const recovery: NonNullable<CoveredDemandTrace[`recovery`]> = {
      callbacks: 0,
    }
    // The callback runs on the real query's public recovery event. It records
    // requests before yielding; later adapter settlement cannot erase them.
    if (history.recoveryAction)
      stopRecovery = query.on(`health:change`, () => {
        if (!recoveryArmed || query.health.error !== null) return
        recoveryArmed = false
        recovery.callbacks++
        const since = requests.length
        const key =
          history.recoveryAction === `parent`
            ? history.key === 2
              ? 3
              : 2
            : history.updateFailedParent
              ? history.key
              : 1
        parentSync.begin()
        parentSync.write({
          type: history.recoveryAction === `parent` ? `insert` : `update`,
          value: { id: key, parentId: key, tag: 1 },
        })
        parentSync.commit()
        recovery.snapshot = capture(since)
      })
    for (let attempt = 1; attempt <= history.replayAttempts; attempt++) {
      await replay()
      recoveryArmed =
        history.recoveryAction !== undefined &&
        attempt === history.replayAttempts
      await settle(
        attempt === history.replayAttempts,
        !!history.recoveryPending && attempt === history.replayAttempts,
      )
      replays.push({
        succeeded: attempt === history.replayAttempts,
        snapshot: capture(),
      })
    }
    stopRecovery()
    const covered = capture()
    if (history.recoveryPending) {
      const windowUtilities = query.utils
      if (
        !(`getWindow` in windowUtilities) ||
        typeof windowUtilities.getWindow !== `function` ||
        !(`setWindow` in windowUtilities) ||
        typeof windowUtilities.setWindow !== `function`
      )
        throw new Error(`Recovery window fixture omitted its public utilities`)
      // The replay callback's new load remains controlled. A later literal
      // success must not erase it from the subsequent public window move.
      syncNext = true
      parentSync.begin()
      parentSync.write({ type: `insert`, value: { id: 4, parentId: 4 } })
      parentSync.commit()
      await task()
      const heldKey = history.key === 2 ? 3 : 2
      if (history.recoveryPending.continuation === `settled`) await settle(true)
      else if (history.recoveryPending.continuation === `retired`) {
        parentSync.begin()
        parentSync.write({
          type: `delete`,
          value: { id: heldKey, parentId: heldKey },
        })
        parentSync.commit()
        await task()
        // Retirement may acquire a new union. That independent replacement
        // must finish before this no-pending-work control enters the move.
        await settle(true)
      }
      let outcome: RecoveryPendingCut[`outcome`] = `pending`
      let rowsAtFulfillment: Array<number> | undefined
      let windowAtFulfillment: RecoveryPendingCut[`window`]
      const publications: Array<Array<number>> = []
      const observer = query.subscribeChanges(() =>
        publications.push(query.toArray.map(({ parent }) => parent.id)),
      )
      stopWindowObservation = () => observer.unsubscribe()
      const snapshot = (): RecoveryPendingCut => ({
        status: query.status,
        hasError: query.health.error !== null,
        rows: query.toArray.map(({ parent }) => parent.id),
        window: windowUtilities.getWindow(),
        pendingKeys: [...pending].flatMap((load) => load.keys),
        outcome,
        ...(rowsAtFulfillment
          ? { rowsAtFulfillment: [...rowsAtFulfillment] }
          : {}),
        ...(windowAtFulfillment
          ? { windowAtFulfillment: { ...windowAtFulfillment } }
          : {}),
        publications: publications.map((rows) => [...rows]),
      })
      const entry = snapshot()
      const fulfilled = () => {
        outcome = `fulfilled`
        rowsAtFulfillment = query.toArray.map(({ parent }) => parent.id)
        windowAtFulfillment = windowUtilities.getWindow()
      }
      const move = windowUtilities.setWindow({ offset: 0, limit: 2 })
      if (move === true) fulfilled()
      else
        void move.then(fulfilled, () => {
          outcome = `rejected`
        })
      await task()
      const held = snapshot()
      await settle(true)
      await task()
      return {
        failed,
        covered,
        updates: [],
        recovery,
        replays,
        recoveryPending: {
          callbacks: recovery.callbacks,
          entry,
          held,
          settled: snapshot(),
        },
      }
    }
    let churn: FailedChurnTrace | undefined
    if (history.churnAction) {
      const replayEvents = events.map((event) => ({
        ...event,
        keys: [...event.keys].sort((a, b) => a - b),
      }))
      const since = requests.length
      if (history.churnAction === `replay`) {
        if (history.replay === `truncate`) {
          childSync.begin()
          childSync.truncate({ markReady: false })
          childSync.commit()
        } else void children.reload().catch(() => {})
      } else {
        const key =
          history.churnAction === `growth` ? history.growthKey! : history.key
        parentSync.begin()
        parentSync.write({
          type: history.churnAction === `growth` ? `insert` : `update`,
          value: {
            id: key,
            parentId: key,
            ...(history.churnAction === `parent-update` ? { tag: 1 } : {}),
          },
        })
        parentSync.commit()
      }
      await task()
      await settle(true)
      churn = {
        replacementRequests,
        failed,
        covered,
        continued: capture(),
        continuationRequests: requests
          .slice(since)
          .map((keys) => [...keys].sort((a, b) => a - b)),
        replayEvents,
      }
    }
    const updates: Array<CoveredDemandSnapshot> = []
    for (
      let index = 0;
      !history.recoveryAction &&
      !history.churnAction &&
      index < history.updates;
      index++
    ) {
      const since = requests.length
      const key =
        retryPreparation || history.updateFailedParent ? history.key : 1
      parentSync.begin()
      parentSync.write({
        type: `update`,
        value: {
          id: key,
          parentId: key,
          tag: index + 1 + (history.retryFailedReplay ? 1 : 0),
        },
      })
      parentSync.commit()
      await task()
      // Any unexpected acquisition stays held at the promised cut.
      updates.push(capture(since))
    }
    return {
      failed,
      covered,
      updates,
      replays,
      ...(failedReplayRetry ? { failedReplayRetry } : {}),
      ...(churn ? { churn } : {}),
      ...(history.recoveryAction ? { recovery } : {}),
    }
  }, [
    () => stopWindowObservation(),
    () => stopRecovery(),
    () => query.cleanup(),
    () => parents.cleanup(),
    () => children.cleanup({ dependents: true }),
  ])
}

/**
 * Actual Collection/compiled-query recorder for the primary report projection.
 * Each callback copies cause identities and public facts before the adapter
 * returns. It neither consults the model nor computes the expected frame.
 */
async function receiveHeldSourceReport(
  history: HeldSourceReportInput,
): Promise<HeldSourceReportTrace> {
  let sync!: SyncParams
  const serials = new WeakMap<object, number>()
  const cause = (message: string, serial: number) => {
    const error = new Error(message)
    serials.set(error, serial)
    return error
  }
  const prior = [cause(`A problem`, 1), cause(`A problem`, 2)]
  const stopped = cause(`A gave up`, 3)
  const reports = Array.from({ length: 3 }, (_, index) =>
    cause(`A problem`, 10 + index),
  )
  const ended = cause(`A gave up`, 30)
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    gcTime: 0,
    startSync: false,
    sync: {
      sync: (next) => {
        sync = next
      },
    },
  })
  const definition = new Query().from({ a: source })
  const id = `held-report-${Math.random().toString(36).slice(2)}`
  const options = liveQueryCollectionOptions({ id, query: definition })
  const query =
    history.receiver === `source`
      ? undefined
      : history.construction === `standalone`
        ? createLiveQueryCollection({ id, query: definition })
        : history.construction === `client`
          ? new DbClient().collection(collectionOptions(id, () => options))
          : history.construction === `replaced-utils`
            ? createCollection({ ...options, utils: { replaced: () => true } })
            : createCollection(options)
  const receiver = query ?? source
  const problem = (info: typeof source.health.error): SourceReportProblem => {
    if (!info) return null
    const newest = info.errors.at(-1)
    const newestMatches =
      newest &&
      newest.message === info.message &&
      newest.cause === info.cause &&
      newest.at === info.at &&
      info.errors.every(
        (entry, index) => index === 0 || info.errors[index - 1]!.at <= entry.at,
      )
    return {
      message: newestMatches
        ? info.message
        : `the problem does not show its newest failure`,
      errors: info.errors.map((entry) => ({
        message: entry.message,
        cause:
          typeof entry.cause === `object` && entry.cause !== null
            ? serials.get(entry.cause)
            : undefined,
      })),
    }
  }
  const project = (node: typeof source.health): SourceReportPresentation => ({
    status: node.status,
    reloading: node.reloading,
    hasErrors: node.hasErrors,
    error: problem(node.error),
    failureReason: problem(node.failureReason),
  })
  let cleaned = false
  const snapshot = () => ({
    source: project(source.health),
    received:
      cleaned && query
        ? null
        : project(query ? query.health.sources[0]! : source.health),
    rows: source.toArray.map((row): [number, number] => [row.id, row.tag ?? 0]),
    receivedRows: query
      ? query.toArray.map((row): [number, number] => [row.id, row.tag ?? 0])
      : source.toArray.map((row): [number, number] => [row.id, row.tag ?? 0]),
    receiverStatus: receiver.status,
  })
  let stop = () => {}
  return retainOracleCleanupObservation<HeldSourceReportTrace>(async () => {
    let initialFailure: HeldSourceReportTrace[`initialFailure`]
    if (history.failedFirstLoad) {
      source.startSyncImmediate()
      sync.fail(cause(`first load stopped`, 90))
      let reportAccepted = true
      try {
        sync.reportError(cause(`report after first-load failure`, 91))
      } catch {
        reportAccepted = false
      }
      sync.markReady()
      initialFailure = { reportAccepted, statusAfterReady: source.status }
      await source.cleanup()
    }
    const preload = receiver.preload()
    void preload.catch(() => {})
    await task()
    sync.begin()
    sync.write({ type: `insert`, value: { id: 1, parentId: 1, tag: 7 } })
    await sync.commit()
    sync.markReady()
    await preload
    if (history.prior !== `healthy`) {
      sync.reportError(prior[0]!)
      sync.reportError(prior[1]!)
    }
    if (history.prior === `stopped`) sync.fail(stopped)
    let previous = source.health
    const cuts: Array<HeldSourceReportCut> = []
    const capture = (
      label: string,
      announcements: HeldSourceReportCut[`announcements`] = [],
    ) => {
      const node = source.health
      cuts.push({
        label,
        ...snapshot(),
        announcements,
        sameNode: node === previous,
        stableRead: node === source.health,
      })
      previous = node
    }
    capture(`prior`)
    const retired = sync
    const reload = source.reload()
    void reload.catch(() => {})
    await task()
    capture(`held`)
    let reportAccepted = false
    for (const [index, action] of history.actions.entries()) {
      const announcements: HeldSourceReportCut[`announcements`] = []
      stop = receiver.on(`health:change`, () => announcements.push(snapshot()))
      if (action.kind === `report`) {
        sync.reportError(reports[action.cause]!)
        reportAccepted = true
      } else if (action.kind === `healthy`) {
        if (action.cause === undefined) sync.reportHealthy()
        else sync.reportHealthy(reports[action.cause]!)
      } else {
        // The first run's callbacks are stale after reload. A late report,
        // healthy or ready call must neither change this run nor announce it.
        retired.reportError(cause(`retired problem`, 99))
        retired.reportHealthy()
        retired.markReady()
      }
      stop()
      capture(`${index}:${action.kind}`, announcements)
    }
    if (history.ending === `ready`) sync.markReady()
    else if (history.ending === `fail`) sync.fail(ended)
    else {
      await query?.cleanup()
      await source.cleanup()
      cleaned = true
    }
    await Promise.allSettled([reload])
    await task()
    capture(`ended:${history.ending}`)
    return {
      cuts,
      reportAccepted,
      ...(initialFailure ? { initialFailure } : {}),
    }
  }, [
    () => stop(),
    () => query?.cleanup(),
    () => source.cleanup({ dependents: true }),
  ])
}
