/**
 * Measurement-only receiver for the ordered replay follower's final wake.
 *
 * All work enters through public Collections, adapter receipts, native abort
 * signals and createEffect. It records public results, acquisition entry and
 * subscription readiness; it does not count graph runs or supply a verdict.
 * The independent sort is diagnostic provider truth for later interpretation.
 * An initial held acquisition and an already-ready finite window distinguish
 * the initial-load wake from ordinary replay. Eager joined demand is ready
 * before root replay answers. Literal answers return the actual applied receipt;
 * the Promise profile wraps the same receipt without declaring writes visible
 * early. The next source write tests continued operation after settlement.
 */
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createEffect } from '../../src/query/effect.js'
import { eq, isUndefined, not } from '../../src/query/builder/functions.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { flushPromises } from '../utils.js'
import { rowsForLoadSubset } from './pagination-fixtures.js'
import type { Effect } from '../../src/query/effect.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'

type Row = { id: number; rank: number; tag: string }
type PublicRow = Pick<Row, `id` | `tag`>
type Marker = { id: number }
export type ReplayWakeHistory = {
  stage: `initial held` | `post ready`
  trigger: `truncate` | `reload`
  answer: `applied receipt` | `Promise receipt`
  joined: boolean
  sameRows: boolean
}
type Request = {
  options: LoadSubsetOptions
  phase: string
  run: number
  answer: `held` | `literal true` | `Promise`
  outcome: `pending` | `fulfilled` | `rejected`
  error?: unknown
}

export async function receiveReplayWake(
  history: ReplayWakeHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const width = 2
  const authored = (first: number): Array<Row> =>
    Array.from({ length: 8 }, (_, rank) => ({
      id: first + rank,
      rank,
      tag: `row:${first + rank}`,
    }))
  let provider = authored(1)
  let eligible = new Set([1, 2])
  let phase = `startup`
  let runs = 0
  let adapterActive = false
  let rootSync: Parameters<SyncConfig<Row, number>[`sync`]>[0] | undefined
  let markerSync: Parameters<SyncConfig<Marker, number>[`sync`]>[0] | undefined
  let effect: Effect | undefined
  let healthNotices = 0
  let replayOutcome = `not started`
  const installed = new Map<number, Row>()
  const requests: Array<Request> = []
  const initial = createDeferred<void>()
  const errors: Array<{ at: string; error: unknown }> = []
  const callbackRows = new Map<number, PublicRow>()
  const batches: Array<{
    phase: string
    adapterActive: boolean
    rows: Array<PublicRow>
    events: Array<{
      type: string
      value: PublicRow
      previousValue: PublicRow | null
    }>
  }> = []
  const sortedRows = (rows: Iterable<PublicRow>) =>
    [...rows].map(({ id, tag }) => ({ id, tag })).sort((a, b) => a.id - b.id)
  const expected = () =>
    provider
      .filter((value) => !history.joined || eligible.has(value.id))
      .sort((a, b) => a.rank - b.rank || a.id - b.id)
      .slice(0, width)
      .map(({ id, tag }) => ({ id, tag }))
  const source = createCollection<Row, number>({
    getKey: (value) => value.id,
    gcTime: 0,
    syncMode: `on-demand`,
    sync: {
      sync(params) {
        rootSync = params
        const run = ++runs
        let replaceOnDelivery = run > 1 && history.trigger === `reload`
        params.markReady()
        return {
          loadSubset(options) {
            adapterActive = true
            const request: Request = {
              options,
              phase,
              run,
              answer: `held`,
              outcome: `pending`,
            }
            requests.push(request)
            const record = (result: true | Promise<void>) => {
              if (result === true) request.outcome = `fulfilled`
              else
                void result.then(
                  () => {
                    request.outcome = `fulfilled`
                  },
                  (error: unknown) => {
                    request.outcome = `rejected`
                    request.error = error
                  },
                )
              return result
            }
            try {
              if (phase === `startup` && history.stage === `initial held`) {
                const abort = () =>
                  initial.reject(
                    new DOMException(
                      `initial acquisition retired`,
                      `AbortError`,
                    ),
                  )
                options.signal?.addEventListener(`abort`, abort, { once: true })
                const remove = () =>
                  options.signal?.removeEventListener(`abort`, abort)
                void initial.promise.then(remove, remove)
                return record(initial.promise)
              }
              const deliver = () => {
                if (options.signal?.aborted) return true
                params.begin()
                if (replaceOnDelivery) {
                  replaceOnDelivery = false
                  for (const value of installed.values())
                    params.write({ type: `delete`, value: { ...value } })
                  installed.clear()
                }
                for (const value of rowsForLoadSubset(provider, options)) {
                  if (installed.get(value.id) === value) continue
                  params.write({
                    type: installed.has(value.id) ? `update` : `insert`,
                    value: { ...value },
                  })
                  installed.set(value.id, value)
                }
                return params.commit(options.signal)
              }
              const result =
                history.answer === `Promise receipt` && phase !== `startup`
                  ? Promise.resolve().then(async () => {
                      await deliver()
                    })
                  : deliver()
              request.answer = result === true ? `literal true` : `Promise`
              return record(result)
            } finally {
              adapterActive = false
            }
          },
        }
      },
    },
  })
  source.createIndex((value) => value.rank, { indexType: BTreeIndex })
  const markers = createCollection<Marker, number>({
    getKey: (value) => value.id,
    gcTime: 0,
    sync: {
      sync(params) {
        markerSync = params
        params.begin()
        for (const id of eligible)
          params.write({ type: `insert`, value: { id } })
        params.commit()
        params.markReady()
      },
    },
  })
  const cut = () => ({
    history,
    phase,
    sourceStatus: source.status,
    markerStatus: history.joined ? markers.status : null,
    replayOutcome,
    runs,
    healthNotices,
    disposed: effect?.disposed ?? null,
    sourceRows: sortedRows(source.values()),
    expected: expected(),
    callbackRows: sortedRows(callbackRows.values()),
    batches: [...batches],
    errors: [...errors],
    requests: requests.map((request) => ({
      phase: request.phase,
      run: request.run,
      answer: request.answer,
      outcome: request.outcome,
      error: request.error,
      aborted: request.options.signal?.aborted,
      subscriptionStatus: request.options.subscription?.status,
      limit: request.options.limit,
      offset: request.options.offset,
      cursor: request.options.cursor !== undefined,
      refetch: request.options.refetch,
      predicate: request.options.where !== undefined,
    })),
  })
  await withHistoryCleanup(
    async () => {
      effect = createEffect<PublicRow>({
        query: (q) => {
          const from = q.from({ row: source })
          return history.joined
            ? from
                .leftJoin({ marker: markers }, ({ row, marker }) =>
                  eq(row.id, marker.id),
                )
                .where(({ marker }) => not(isUndefined(marker.id)))
                .orderBy(({ row }) => row.rank)
                .limit(width)
                .select(({ row }) => ({ id: row.id, tag: row.tag }))
            : from
                .orderBy(({ row }) => row.rank)
                .limit(width)
                .select(({ row }) => ({ id: row.id, tag: row.tag }))
        },
        onBatch(events) {
          for (const event of events) {
            if (event.type === `exit`) callbackRows.delete(event.value.id)
            else
              callbackRows.set(event.value.id, {
                id: event.value.id,
                tag: event.value.tag,
              })
          }
          batches.push({
            phase,
            adapterActive,
            rows: sortedRows(callbackRows.values()),
            events: events.map((event) => ({
              type: event.type,
              value: { id: event.value.id, tag: event.value.tag },
              previousValue:
                event.type === `update`
                  ? { id: event.previousValue.id, tag: event.previousValue.tag }
                  : null,
            })),
          })
        },
        onError: (error) => errors.push({ at: `handler`, error }),
        onSourceError: (error) => errors.push({ at: `source`, error }),
        onHealthChange: () => healthNotices++,
      })
      await flushPromises()
      await flushPromises()
      observe(`before replay`, cut())
      const current = rootSync
      if (!current) throw new Error(`root source has no sync run`)
      phase = `replay`
      if (!history.sameRows) {
        provider = authored(101)
        eligible = new Set([103, 104])
      }
      let triggerReceipt: true | Promise<void>
      if (history.trigger === `reload`) {
        const reloaded = source.reload()
        replayOutcome = `pending`
        void reloaded.then(
          () => {
            replayOutcome = `fulfilled`
          },
          (error: unknown) => {
            replayOutcome = `rejected`
            errors.push({ at: `reload`, error })
          },
        )
        triggerReceipt = reloaded
      } else {
        current.begin()
        current.truncate()
        installed.clear()
        triggerReceipt = current.commit()
        replayOutcome = `truncate committed`
      }
      // This write happens before the replay microtask enters the adapter.
      // Its eager readiness is already settled when root answers arrive.
      if (history.joined && !history.sameRows) {
        const child = markerSync
        if (!child) throw new Error(`joined source has no sync run`)
        child.begin()
        for (const id of [1, 2]) child.write({ type: `delete`, value: { id } })
        for (const id of eligible)
          child.write({ type: `insert`, value: { id } })
        await child.commit()
      }
      // A measurement must also retain a stalled receipt as evidence. Drain
      // the host queue below instead of awaiting an unbounded provider result.
      if (triggerReceipt !== true)
        void triggerReceipt.catch((error: unknown) =>
          errors.push({ at: `trigger receipt`, error }),
        )
      await flushPromises()
      await flushPromises()
      observe(`settled replay`, cut())
      const currentAfterReplay = rootSync
      if (!currentAfterReplay)
        throw new Error(`replacement source has no sync run`)
      currentAfterReplay.reportError(
        new Error(`post-replay public gate witness`),
      )
      currentAfterReplay.reportHealthy()
      observe(`public gate witness`, cut())
      phase = `next use`
      const first = expected()[0]
      if (first) {
        const value = provider.find((candidate) => candidate.id === first.id)!
        const updated = { ...value, tag: `${value.tag}:next` }
        provider = provider.map((candidate) =>
          candidate.id === updated.id ? updated : candidate,
        )
        installed.set(updated.id, updated)
        currentAfterReplay.begin()
        currentAfterReplay.write({
          type: source.has(updated.id) ? `update` : `insert`,
          value: updated,
        })
        await currentAfterReplay.commit()
        await flushPromises()
        await flushPromises()
      }
      observe(`next use`, cut())
    },
    () => [
      () => initial.resolve(),
      () => effect?.dispose(),
      () => markers.cleanup(),
      () => source.cleanup(),
    ],
  )
}
