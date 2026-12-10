/**
 * Measurement-only receiver for reload around first ordered-load admission.
 *
 * A reload inside adapter code must reject. The public Collection loading
 * notification runs after that adapter returns but before subscription demand
 * activation. It is a different legal reentry boundary. This receiver records
 * constructor outcome, exact Error objects, acquisition cancellation, source
 * ownership, callback rows, and a public initial-gate witness at both cuts.
 * It supplies no expected answer or oracle verdict.
 */
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createEffect } from '../../src/query/effect.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { flushPromises } from '../utils.js'
import type { Effect } from '../../src/query/effect.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'

type Row = { id: number; rank: number; tag: string }
type PublicRow = { id: number; tag: string }
export type FirstLoadReloadHistory = {
  acquisition: `finite` | `full-source`
  reloadAt: `adapter` | `loading event` | `none`
  skipInitial: boolean
}
type Request = {
  run: number
  options: LoadSubsetOptions
  held: ReturnType<typeof createDeferred<void>>
  outcome: `pending` | `fulfilled` | `rejected`
  error?: unknown
}

export async function receiveFirstLoadReload(
  history: FirstLoadReloadHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const requests: Array<Request> = []
  const errors: Array<{ at: string; error: unknown }> = []
  const callbacks: Array<{ type: string; value: PublicRow }> = []
  const rows = new Map<number, PublicRow>()
  let sync: Parameters<SyncConfig<Row, number>[`sync`]>[0] | undefined
  let effect: Effect | undefined
  let runs = 0
  let adapterActive = false
  let reloadStarted = false
  let reloadOutcome: `absent` | `pending` | `fulfilled` | `rejected` = `absent`
  let reloadError: unknown
  let constructorError: unknown
  let healthNotices = 0
  let constructorActive = false
  let gateNoticesBefore = 0

  const source = createCollection<Row, number>({
    getKey: (value) => value.id,
    gcTime: 0,
    syncMode: `on-demand`,
    sync: {
      sync(params) {
        sync = params
        const run = ++runs
        params.markReady()
        return {
          loadSubset(options) {
            adapterActive = true
            try {
              const held = createDeferred<void>()
              const request: Request = {
                run,
                options,
                held,
                outcome: `pending`,
              }
              const abort = () =>
                held.reject(new DOMException(`old run`, `AbortError`))
              options.signal?.addEventListener(`abort`, abort, { once: true })
              void held.promise.then(
                () => {
                  request.outcome = `fulfilled`
                  options.signal?.removeEventListener(`abort`, abort)
                },
                (error: unknown) => {
                  request.outcome = `rejected`
                  request.error = error
                  options.signal?.removeEventListener(`abort`, abort)
                },
              )
              requests.push(request)
              if (history.reloadAt === `adapter` && !reloadStarted)
                requestReload(`inside adapter`)
              return held.promise
            } finally {
              adapterActive = false
            }
          },
        }
      },
    },
  })
  source.createIndex((value) => value.rank, { indexType: BTreeIndex })

  const copyRows = (values: Iterable<PublicRow>) =>
    [...values].map(({ id, tag }) => ({ id, tag })).sort((a, b) => a.id - b.id)
  const cut = () => ({
    runs,
    adapterActive,
    constructorActive,
    reloadStarted,
    reloadOutcome,
    reloadError,
    constructorError,
    sourceStatus: source.status,
    sourceReloading: source.health.reloading,
    sourceRows: copyRows(source.values()),
    sourceSubscriberCount: source.subscriberCount,
    sourceDependents: [...source.subscribers].map(({ kind, active }) => ({
      kind,
      active,
    })),
    effectCreated: effect !== undefined,
    disposed: effect?.disposed ?? null,
    callbackRows: copyRows(rows.values()),
    callbackEvents: callbacks.map((event) => ({
      ...event,
      value: { ...event.value },
    })),
    errors: [...errors],
    healthNotices,
    gateHealthNotices: healthNotices - gateNoticesBefore,
    requests: requests.map((request) => ({
      run: request.run,
      aborted: request.options.signal?.aborted,
      outcome: request.outcome,
      error: request.error,
      subscriptionStatus: request.options.subscription?.status,
      orderBy: request.options.orderBy,
      limit: request.options.limit,
      offset: request.options.offset,
      refetch: request.options.refetch,
    })),
  })
  function requestReload(at: string) {
    reloadStarted = true
    reloadOutcome = `pending`
    observe(`${at}: before reload`, cut())
    try {
      const result = source.reload()
      void result.then(
        () => {
          reloadOutcome = `fulfilled`
        },
        (error: unknown) => {
          reloadOutcome = `rejected`
          reloadError = error
        },
      )
    } catch (error) {
      reloadOutcome = `rejected`
      reloadError = error
    }
    observe(`${at}: after reload`, cut())
  }
  const unwatch = source.on(`loadingSubset:change`, (event) => {
    if (
      event.isLoadingSubset &&
      history.reloadAt === `loading event` &&
      !reloadStarted
    )
      requestReload(`loading event`)
  })
  await withHistoryCleanup(
    async () => {
      constructorActive = true
      try {
        effect = createEffect<PublicRow>({
          skipInitial: history.skipInitial,
          query: (q) => {
            const from = q.from({ row: source })
            return (
              history.acquisition === `full-source` ? from.distinct() : from
            )
              .orderBy(({ row }) => row.rank)
              .limit(1)
              .select(({ row }) => ({ id: row.id, tag: row.tag }))
          },
          onBatch(events) {
            for (const event of events) {
              const value = { id: event.value.id, tag: event.value.tag }
              callbacks.push({ type: event.type, value })
              if (event.type === `exit`) rows.delete(value.id)
              else rows.set(value.id, value)
            }
          },
          onSourceError: (error) => errors.push({ at: `source`, error }),
          onError: (error) => errors.push({ at: `handler`, error }),
          onHealthChange: () => healthNotices++,
        })
      } catch (error) {
        constructorError = error
      } finally {
        constructorActive = false
      }
      observe(`constructor returned`, cut())
      await flushPromises()
      await flushPromises()
      observe(`quiet startup`, cut())
      const currentSync = sync
      if (!currentSync) return
      gateNoticesBefore = healthNotices
      currentSync.reportError(new Error(`first-load gate witness`))
      currentSync.reportHealthy()
      observe(`public gate witness`, cut())
      currentSync.begin()
      currentSync.truncate()
      await currentSync.commit()
      await flushPromises()
      await flushPromises()
      observe(`next truncate`, cut())
      currentSync.begin()
      currentSync.write({
        type: `insert`,
        value: { id: 1, rank: 1, tag: `new run source row` },
      })
      await currentSync.commit()
      await flushPromises()
      await flushPromises()
      observe(`next source write`, cut())
    },
    () => [
      unwatch,
      () => effect?.dispose(),
      () => {
        for (const request of requests) request.held.resolve()
      },
      () => source.cleanup(),
    ],
  )
}
