/**
 * Installed-SDK receiver of the shared guarded-admission judgment. Controlled
 * HTTP supplies the declared messages; two real Browser coordinators and two
 * SQLite connections supply the writer race. The hold precedes the actual
 * coordinator call, so a peer can change the durable predecessor meanwhile.
 * This receiver does not claim PostgreSQL emits an unknown-key update.
 */
import { createCollection, whenSyncAccepted } from '@tanstack/db'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { electricCollectionOptions } from '../../electric-db-collection/src/electric'
import {
  atCheckpoint,
  atSetupCheckpoint,
} from '../../electric-db-collection/tests/electric-oracle-lifecycle'
import {
  controlledHttp,
  deferred,
} from '../../electric-db-collection/tests/sdk-http'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { createBrowserWASQLitePersistence } from '../src/browser-persistence'
import { persistedCollectionOptions } from '../src/index'
import { recordElectricErrorFrame } from './electric-guarded-admission-observations'
import type { RecordedSourceCause } from './electric-guarded-admission-observations'
import type { Request as ElectricHttpRequest } from '../../electric-db-collection/tests/sdk-http'
import type { BrowserWASQLiteDatabase } from '../src/browser-persistence'
import type {
  ElectricAdmissionCompletionEvent,
  ElectricAdmissionPlan,
  ElectricAdmissionRow,
  ElectricGuardedAdmissionCut,
  ElectricGuardedAdmissionRecording,
  ElectricGuardedAdmissionTrace,
} from '../../electric-db-collection/tests/electric-guarded-admission-oracle'

const rows = (values: Iterable<ElectricAdmissionRow>) =>
  Array.from(values, ({ id, label, extra }) => ({
    id,
    label,
    ...(extra === undefined ? {} : { extra }),
  })).sort((a, b) => a.id - b.id)
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
export type ElectricGuardedCleanupResource =
  `database` | `coordinator` | `provider` | `collection`

export async function recordElectricGuardedAdmissionSDK(
  plan: ElectricAdmissionPlan,
  openDatabase: () => Promise<BrowserWASQLiteDatabase>,
  databaseId: string,
  diagnostic: (checkpoint: string, value: unknown) => void = (
    checkpoint,
    value,
  ) => console.info(`Electric SDK receiving boundary`, checkpoint, value),
  afterCleanup?: (resource: ElectricGuardedCleanupResource) => void,
): Promise<ElectricGuardedAdmissionRecording> {
  const cleanup: Array<() => unknown> = []
  const release = (
    resource: ElectricGuardedCleanupResource,
    close: () => unknown,
  ) =>
    cleanup.unshift(async () => {
      await close()
      afterCleanup?.(resource)
    })
  return retainOracleCleanupObservation(async () => {
    const handle = `guarded-shape`
    // HTTP cache freshness and source position are different protocol facts.
    // A repeated peer cursor tells the SDK this response is cached replay.
    let responseCursor = 0
    const responseHeaders = (position: number, complete = true) => ({
      'electric-schema': JSON.stringify({
        id: { type: `int4` },
        label: { type: `text` },
        extra: { type: `text` },
      }),
      'electric-handle': handle,
      'electric-offset': `${position}_0`,
      'electric-cursor': String(++responseCursor),
      ...(complete ? { 'electric-up-to-date': `true` } : {}),
    })
    const upToDate = (position: number) => ({
      headers: {
        control: `up-to-date`,
        global_last_seen_lsn: String(position),
      },
    })
    const change = (
      operation: `insert` | `update`,
      row: ElectricAdmissionRow,
    ) => ({
      key: String(row.id),
      value: row,
      headers: {
        operation,
        ...(row.label === plan.candidate.label ? { txids: [plan.txid] } : {}),
      },
    })
    const reply = (
      request: ElectricHttpRequest,
      changes: Array<unknown>,
      position: number,
      complete = true,
    ) =>
      request.respond(
        Response.json([...changes, ...(complete ? [upToDate(position)] : [])], {
          headers: responseHeaders(position, complete),
        }),
      )
    const open = async () => {
      const database = await openDatabase()
      release(`database`, () => database.close?.())
      const coordinator = new BrowserCollectionCoordinator({
        dbName: databaseId,
      })
      release(`coordinator`, () => coordinator.dispose())
      const persistence = createBrowserWASQLitePersistence({
        database,
        coordinator,
      })
      const http = controlledHttp()
      release(`provider`, () => http.close())
      const controller = new AbortController()
      let requestSignal: AbortSignal | null | undefined
      const requests: Array<{ offset: string | null; handle: string | null }> =
        []
      const events: Array<{ event: string; error?: string; writes?: number }> =
        []
      const applications: Array<Promise<unknown>> = []
      const completionEvents: Array<ElectricAdmissionCompletionEvent> = []
      let sourceWrites = 0
      let reportedCause: RecordedSourceCause | undefined
      let failedCause: RecordedSourceCause | undefined
      let acceptanceFailure: RecordedSourceCause | undefined
      let preloadRejection: RecordedSourceCause | undefined
      const baselineComplete = deferred<
        { kind: `complete` } | { kind: `failed`; error: unknown }
      >()
      let sourceBoundary = 0
      const sourceWaiters = new Set<() => void>()
      const noteSourceBoundary = () => {
        sourceBoundary++
        for (const done of sourceWaiters) done()
      }
      const afterSourceBoundary = async (prior: number, label: string) => {
        if (sourceBoundary > prior) return
        const reached = deferred<void>()
        const done = () => reached.resolve()
        sourceWaiters.add(done)
        try {
          await atCheckpoint(reached.promise, label)
        } finally {
          sourceWaiters.delete(done)
        }
      }
      const source = electricCollectionOptions<ElectricAdmissionRow>({
        id: `items`,
        syncMode: `eager`,
        getKey: ({ id }) => id,
        shapeOptions: {
          url: `http://electric.test/v1/shape`,
          params: {
            table: databaseId,
            ...(plan.full ? { replica: `full` as const } : {}),
          },
          signal: controller.signal,
          liveSse: false,
          backoffOptions: { initialDelay: 1, maxDelay: 2, multiplier: 1 },
          fetchClient: (input, init) => {
            requestSignal = init?.signal
            const url = new URL(
              typeof input === `string` || input instanceof URL
                ? input
                : input.url,
            )
            requests.push({
              offset: url.searchParams.get(`offset`),
              handle: url.searchParams.get(`handle`),
            })
            return http.fetchClient(input, init)
          },
        },
      })
      const collection = createCollection(
        persistedCollectionOptions({
          ...source,
          sync: {
            ...source.sync,
            sync: (controls) => {
              const capability = controls.metadata?.persistence
              const hydrateBaseline = capability?.hydrateBaseline
              const metadata =
                controls.metadata && capability && hydrateBaseline
                  ? {
                      ...controls.metadata,
                      persistence: {
                        ...capability,
                        hydrateBaseline: () => {
                          events.push({ event: `baseline restore entered` })
                          const restoring = hydrateBaseline.call(capability)
                          void Promise.resolve(restoring).then(
                            () => {
                              events.push({ event: `baseline restore applied` })
                              baselineComplete.resolve({ kind: `complete` })
                            },
                            (error: unknown) =>
                              baselineComplete.resolve({
                                kind: `failed`,
                                error,
                              }),
                          )
                          return restoring
                        },
                      },
                    }
                  : controls.metadata
              return source.sync.sync({
                ...controls,
                metadata,
                begin: (...args) => {
                  events.push({ event: `begin` })
                  return controls.begin(...args)
                },
                write: (...args) => {
                  sourceWrites++
                  return controls.write(...args)
                },
                markReady: () => {
                  events.push({ event: `mark ready` })
                  const result = controls.markReady()
                  completionEvents.push({ event: `mark ready` })
                  noteSourceBoundary()
                  return result
                },
                fail: (...args) => {
                  failedCause ??= { value: args[0] }
                  const result = controls.fail(...args)
                  events.push({ event: `source failed` })
                  completionEvents.push({ event: `source failed` })
                  noteSourceBoundary()
                  return result
                },
                reportError: (...args) => {
                  reportedCause ??= { value: args[0] }
                  return controls.reportError(...args)
                },
                commit: (...args) => {
                  const writes = sourceWrites
                  sourceWrites = 0
                  events.push({ event: `commit`, writes })
                  const receipt = controls.commit(...args)
                  void Promise.resolve(whenSyncAccepted(receipt)).then(
                    () => {
                      events.push({ event: `accepted` })
                    },
                    (error: unknown) => {
                      if (writes > 0) acceptanceFailure = { value: error }
                      events.push({
                        event: `acceptance rejected`,
                        error: String(error),
                      })
                    },
                  )
                  const applied = Promise.resolve(receipt)
                  applications.push(applied)
                  void applied.then(
                    () => {
                      events.push({ event: `applied` })
                      completionEvents.push({ event: `applied`, writes })
                      // A paged response reserves an empty transaction. Resume
                      // recovery can apply that reservation before processing
                      // the completed response. Only source writes, markReady,
                      // or fail establish its delivery boundary.
                      if (writes > 0) noteSourceBoundary()
                    },
                    (error: unknown) => {
                      events.push({
                        event: `application rejected`,
                        error: String(error),
                      })
                      completionEvents.push({ event: `rejected`, writes })
                      if (writes > 0) noteSourceBoundary()
                    },
                  )
                  return receipt
                },
              })
            },
          },
          persistence,
        }),
      )
      release(`collection`, () => collection.cleanup())
      let preload: ElectricGuardedAdmissionCut[`preload`] = `pending`
      let preloadCode: string | undefined
      let preloadFailure: string | undefined
      const loading = collection.preload().then(
        () => {
          preload = `fulfilled`
        },
        (error: unknown) => {
          preloadRejection = { value: error }
          preload = `rejected`
          preloadFailure = String(error)
          preloadCode =
            error && typeof error === `object` && `code` in error
              ? String(error.code)
              : undefined
        },
      )
      const settleApplications = async () => {
        await atCheckpoint(
          Promise.allSettled(applications),
          `SDK applied receipts`,
        )
        // The persisted wrapper forwards public health after receipt settlement.
        await nextTask()
      }
      const read = async () => {
        const snapshot = await persistence.adapter.loadResumeSnapshot({
          kind: `eager`,
          collectionId: `items`,
        })
        return rows(
          snapshot.rows.map(({ value }) => value as ElectricAdmissionRow),
        )
      }
      return {
        database,
        coordinator,
        collection,
        http,
        controller,
        loading,
        settleApplications,
        read,
        sourceBoundary: () => sourceBoundary,
        afterSourceBoundary,
        awaitBaseline: async () => {
          const outcome = await atCheckpoint(
            baselineComplete.promise,
            `actual SDK baseline restore applied`,
          )
          if (outcome.kind === `failed`) throw outcome.error
        },
        requestSignal: () => requestSignal,
        requests,
        events,
        completionEvents,
        errorEvidence: () => ({
          errorFrame: recordElectricErrorFrame(
            collection.health.error,
            failedCause,
          ),
          outageFrame: recordElectricErrorFrame(
            collection.health.failureReason,
            reportedCause,
          ),
          preloadMatchesAcceptance:
            acceptanceFailure !== undefined &&
            preloadRejection !== undefined &&
            preloadRejection.value === acceptanceFailure.value,
          healthErrorMatchesPreload:
            preloadRejection !== undefined &&
            collection.health.error != null &&
            collection.health.error.cause === preloadRejection.value,
        }),
        preload: () => ({ preload, preloadCode }),
        startup: () => ({
          status: collection.status,
          preload,
          preloadCode,
          preloadFailure,
          error: collection.health.error,
          events,
          requests,
        }),
      }
    }
    const capture = (
      checkpoint: string,
      tab: Awaited<ReturnType<typeof open>>,
    ) =>
      diagnostic(checkpoint, {
        rows: rows(tab.collection.base.values()),
        status: tab.collection.status,
        preload: tab.preload(),
        events: [...tab.events],
        requests: [...tab.requests],
      })
    const peer = await open()
    const first = await atSetupCheckpoint(
      peer.http.take(),
      `peer SDK baseline request`,
    ).catch((error: unknown) => {
      throw new Error(
        `Peer SDK startup did not request its baseline: ${JSON.stringify(peer.startup())}`,
        { cause: error },
      )
    })
    await peer.coordinator.ensureLeadership(`items`)
    reply(first, [change(`insert`, plan.initial)], 10)
    await atCheckpoint(peer.loading, `peer SDK baseline ready`)
    await peer.settleApplications()
    let peerRequest = await atCheckpoint(
      peer.http.take(),
      `peer SDK live request`,
    )
    const candidate = await open()
    let request = await atCheckpoint(
      candidate.http.take(),
      `candidate SDK persisted request`,
    )
    const replica =
      request.url.searchParams.get(`replica`) === `full` ? `full` : `default`
    capture(`candidate request before actual baseline completion`, candidate)
    await candidate.awaitBaseline()
    capture(`candidate actual baseline completed`, candidate)
    if (!plan.first) {
      reply(request, [], 10)
      try {
        await atCheckpoint(candidate.loading, `candidate own source ready`)
      } catch (error) {
        throw new Error(
          `candidate bootstrap did not settle: ${JSON.stringify({
            requests: candidate.requests,
            events: candidate.events,
            firstRequest: request.url.href,
            status: candidate.collection.status,
            rows: rows(candidate.collection.base.values()),
            preload: candidate.preload(),
            health: candidate.collection.health,
          })}`,
          { cause: error },
        )
      }
      console.info(`Electric SDK resumed bootstrap settled`, {
        firstRequest: request.url.href,
        requests: candidate.requests,
        events: candidate.events,
        status: candidate.collection.status,
        preload: candidate.preload(),
      })
      request = await atCheckpoint(
        candidate.http.take(),
        `candidate SDK live request`,
      )
    }
    await candidate.settleApplications()
    let publications: ElectricGuardedAdmissionCut[`publications`] = []
    const subscription = candidate.collection.subscribeChanges(
      () => {
        publications.push(rows(candidate.collection.base.values()))
      },
      { includeInitialState: false },
    )
    cleanup.unshift(() => subscription.unsubscribe())
    let txid: ElectricGuardedAdmissionCut[`txid`] = `pending`
    let match: ElectricGuardedAdmissionCut[`match`] = `pending`
    void candidate.collection.utils.awaitTxId(plan.txid, 10_000).then(
      () => {
        txid = `fulfilled`
      },
      () => {
        txid = `rejected`
      },
    )
    void candidate.collection.utils
      .awaitMatch(
        (message) =>
          `value` in message && message.value.label === plan.candidate.label,
        10_000,
      )
      .then(
        () => {
          match = `fulfilled`
        },
        () => {
          match = `rejected`
        },
      )
    const trace: ElectricGuardedAdmissionTrace = []
    const attempts: Array<number> = []
    let pages = 0
    let sourceCompletionStart = 0
    const sample = async (
      checkpoint: ElectricGuardedAdmissionCut[`checkpoint`],
      guardResult?: string,
    ) => {
      // Capture the receiving premise now. The real SQLite read below can let
      // unfinished provider processing catch up and must not supply this fact.
      const sourceCompletion =
        checkpoint === `settled`
          ? candidate.completionEvents.slice(sourceCompletionStart)
          : []
      const durableRows = await candidate.read()
      const health = candidate.collection.health
      trace.push({
        checkpoint,
        rows: rows(candidate.collection.base.values()),
        durableRows,
        status: candidate.collection.status,
        ...candidate.preload(),
        errorName: health.error?.name,
        errorMessage: health.error?.message,
        ...candidate.errorEvidence(),
        failureStatus: (
          health.failureReason?.cause as { status?: number } | undefined
        )?.status,
        replica,
        pages,
        attempts: [...attempts],
        sourceAborted: candidate.requestSignal()?.aborted === true,
        guardResult,
        txid,
        match,
        publications,
        sourceCompletion,
      })
      publications = []
    }
    await sample(`initial`)
    for (const status of plan.attemptStatuses) {
      attempts.push(status)
      request.respond(
        new Response(null, {
          status,
          headers: {
            ...(status === 204 ? responseHeaders(10) : {}),
            'x-oracle-attempt': `attempt:${plan.history.key}:${attempts.length}`,
          },
        }),
      )
      request = await atCheckpoint(
        candidate.http.take(),
        `SDK consumes authored HTTP attempt`,
      )
    }
    if (plan.attemptStatuses.length) {
      await candidate.settleApplications()
      await sample(`outage`)
    }
    const entered = deferred<void>()
    const released = deferred<void>()
    const decided = deferred<string>()
    cleanup.unshift(() => released.resolve())
    const apply = candidate.coordinator.requestApplyCommittedTx.bind(
      candidate.coordinator,
    )
    let holdGuard = !plan.unseen
    candidate.coordinator.requestApplyCommittedTx = async (...args) => {
      const held = holdGuard && args[1].sourceProgress?.guard
      if (held) {
        holdGuard = false
        entered.resolve()
        await released.promise
      }
      const result = await apply(...args)
      if (held)
        decided.resolve(
          result.ok
            ? `accepted`
            : String(
                (`sourceCode` in result ? result.sourceCode : undefined) ??
                  result.code,
              ),
        )
      return result
    }
    const completingBoundary = candidate.sourceBoundary()
    sourceCompletionStart = candidate.completionEvents.length
    const updates = [
      change(`update`, plan.peer),
      change(`update`, plan.candidate),
    ]
    if (plan.history.paged) {
      reply(request, updates.slice(0, -1), 20, false)
      pages++
      request = await atCheckpoint(
        candidate.http.take(),
        `SDK non-completing page consumed`,
      )
      reply(request, updates.slice(-1), 30)
      pages++
    } else {
      reply(request, updates, 30)
      pages++
    }
    if (!plan.unseen) {
      await atCheckpoint(
        entered.promise,
        `real coordinator guarded call entered`,
      )
      if (plan.aborted) candidate.controller.abort()
      await sample(`held`, `pending`)
      if (plan.conflict) {
        const peerBoundary = peer.sourceBoundary()
        reply(peerRequest, [change(`update`, plan.peer)], 20)
        peerRequest = await atCheckpoint(
          peer.http.take(),
          `peer SDK advances while guard held`,
        )
        capture(`peer next fetch before application barrier`, peer)
        await peer.afterSourceBoundary(
          peerBoundary,
          `peer source applied or failed`,
        )
        await peer.settleApplications()
        capture(`peer actual application completed before guard release`, peer)
      }
      released.resolve()
      const result = await atCheckpoint(
        decided.promise,
        `real writer guard outcome`,
      )
      await candidate.settleApplications()
      await sample(`admission`, result)
      if (plan.conflict && !plan.aborted) {
        let recovery = await atCheckpoint(
          candidate.http.take(),
          `SDK recovery request`,
        )
        // A live poll already at the authored head has no next row to return.
        // Hold such prefetches while the source may retire or reanchor them.
        while (
          recovery.url.searchParams.get(`offset`) === `30_0` &&
          recovery.url.searchParams.has(`live`)
        ) {
          diagnostic(`at-head live poll held during recovery`, {
            url: recovery.url.href,
          })
          recovery = await atCheckpoint(
            candidate.http.take(),
            `SDK source continuation request`,
          )
        }
        const offset = recovery.url.searchParams.get(`offset`)
        const resumedHandle = recovery.url.searchParams.get(`handle`)
        if (offset !== `-1` && resumedHandle !== handle)
          throw new Error(`SDK recovery requested a foreign provider handle`)
        const suffix =
          offset === `-1`
            ? [change(`insert`, plan.candidate)]
            : offset === `10_0`
              ? [change(`update`, plan.peer), change(`update`, plan.candidate)]
              : offset === `20_0`
                ? [change(`update`, plan.candidate)]
                : offset === `30_0`
                  ? []
                  : undefined
        if (!suffix)
          throw new Error(
            `SDK recovery requested an unknown provider position ${offset}`,
          )
        const recoveryBoundary = candidate.sourceBoundary()
        sourceCompletionStart = candidate.completionEvents.length
        reply(recovery, suffix, 30)
        await candidate.afterSourceBoundary(
          recoveryBoundary,
          `SDK recovery applied or failed`,
        )
        await atCheckpoint(
          candidate.http.take(),
          `SDK recovery response consumed`,
        )
      }
    } else {
      // Retain the original next-fetch timing as separate premise evidence;
      // it does not settle the source application obligation below.
      void candidate.http.take().then(
        () =>
          capture(`candidate next fetch before application barrier`, candidate),
        () => undefined,
      )
      // A prefetched request does not show that the adapter consumed the
      // prior response. Wait for its actual application or source failure.
      await candidate.afterSourceBoundary(
        completingBoundary,
        `SDK unseen delivery applied or failed`,
      )
    }
    await candidate.settleApplications()
    capture(`candidate actual delivery boundary settled`, candidate)
    await sample(`settled`)
    return { trace, cleanupErrors: [] as Array<string> }
  }, cleanup)
}
