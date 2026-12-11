import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { eq, gte } from '../../src/query/builder/functions.js'
import { createEffect } from '../../src/query/effect.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { flushPromises } from '../utils.js'
import { recordSourceEventResources } from './source-event-resource-support.js'
import type { InitialQueryBuilder } from '../../src/query/builder/index.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'

type Row = { id: number; rank: number }
type Marker = { id: number; rowId: number }
type Sync = Parameters<SyncConfig<Row, number>[`sync`]>[0]

export type InvalidatedJoinedHistory = {
  receiver: `collection` | `effect`
  indexed: boolean
  holdRepair: boolean
  limit: 1 | 2
  initial: ReadonlyArray<Row>
  replacement: ReadonlyArray<Row>
  eligible: ReadonlyArray<number>
  hiddenId: number
}

type Cut = { rows: Array<Row>; publications: Array<Array<Row>> }
export type InvalidatedJoinedTrace = {
  initial: Cut
  beforeReport: Cut
  held: Cut
  settled: Cut
  initialPaged: boolean
  refetchChanged: boolean
  hiddenUnserved: boolean
  reports: number
  repairStarted: boolean
  repairHeld: boolean
  repairRequests: Array<{
    refetch: boolean
    ordered: boolean
    cursor: boolean
    limit: number | undefined
    unbounded: boolean
  }>
  errors: Array<unknown>
  retirement: {
    registered: Array<string>
    retained: Array<string>
    errors: Array<unknown>
  }
}

function snapshot(rows: Iterable<Row>): Array<Row> {
  return Array.from(rows, ({ id, rank }) => ({ id, rank })).sort(
    (left, right) => left.rank - right.rank,
  )
}

/**
 * The provider retains rows that earlier requests installed. Request predicates
 * control acquisition, not row ownership (ARCHITECTURE.md, Demand grouping and
 * ownership). A background refetch independently repeats each retained request,
 * awaits its applied rows, and then reports possible gaps between its pages.
 * No delete or rank update supplies the missing invalidation for the receiver.
 * The hidden row is absent from every refetched page; only a fresh acquisition
 * can reveal it. The oracle owner compares public rows and every publication.
 */
export async function receiveInvalidatedJoinedWindow(
  history: InvalidatedJoinedHistory,
): Promise<InvalidatedJoinedTrace> {
  let operations!: Sync
  let providerRows = history.initial
  const installed = new Map<number, Row>()
  const activeRequests = new Set<LoadSubsetOptions>()
  const repair = createDeferred<void>()
  let phase: `initial` | `refetch` | `repair` = `initial`
  let pendingRepair = 0
  let reports = 0
  const repairRequests: InvalidatedJoinedTrace[`repairRequests`] = []
  const page = (options: LoadSubsetOptions) => {
    const offset = options.cursor ? 0 : (options.offset ?? 0)
    return providerRows
      .filter(
        (row) =>
          (options.where === undefined ||
            evaluateReferenceExpression(options.where, row) === true) &&
          (options.cursor === undefined ||
            evaluateReferenceExpression(options.cursor.whereFrom, row) ===
              true),
      )
      .sort((left, right) => left.rank - right.rank)
      .slice(
        offset,
        options.limit === undefined ? undefined : offset + options.limit,
      )
  }
  const deliver = (options: LoadSubsetOptions) => {
    if (options.signal?.aborted) return true
    const changed = page(options).filter((row) => installed.get(row.id) !== row)
    if (changed.length === 0) return true
    operations.begin()
    for (const value of changed) {
      operations.write({
        type: installed.has(value.id) ? `update` : `insert`,
        value: { ...value },
      })
      installed.set(value.id, value)
    }
    return operations.commit(options.signal)
  }
  const source = createCollection<Row, number>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: history.indexed ? `eager` : `off`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (sync) => {
        operations = sync
        sync.markReady()
        return {
          loadSubset: (options) => {
            activeRequests.add(options)
            if (phase !== `repair`) return deliver(options)
            repairRequests.push({
              refetch: options.refetch === true,
              ordered: options.orderBy !== undefined,
              cursor: options.cursor !== undefined,
              limit: options.limit,
              unbounded:
                options.orderBy === undefined &&
                options.cursor === undefined &&
                options.where === undefined &&
                options.limit === undefined,
            })
            if (!history.holdRepair) return deliver(options)
            return (async () => {
              pendingRepair++
              await repair.promise
              pendingRepair--
              await deliver(options)
            })()
          },
          unloadSubset: (options) => {
            activeRequests.delete(options)
          },
        }
      },
    },
  })
  const markers = createCollection<Marker, number>({
    getKey: (marker) => marker.id,
    sync: {
      sync: (sync) => {
        sync.begin()
        for (const id of history.eligible)
          sync.write({ type: `insert`, value: { id, rowId: id } })
        sync.commit()
        sync.markReady()
      },
    },
  })
  const query = (q: InitialQueryBuilder) =>
    q
      .from({ row: source })
      .leftJoin({ marker: markers }, ({ row, marker }) =>
        eq(row.id, marker.rowId),
      )
      .where(({ marker }) => gte(marker.rowId, 0))
      .orderBy(({ row }) => row.rank)
      .limit(history.limit)
      .select(({ row }) => ({ id: row.id, rank: row.rank }))
  const effectRows = new Map<number, Row>()
  const errors: Array<unknown> = []
  const publications: Array<Array<Row>> = []
  const makeLive = () => createLiveQueryCollection(query)
  let live: ReturnType<typeof makeLive> | undefined
  let subscription:
    ReturnType<ReturnType<typeof makeLive>[`subscribeChanges`]> | undefined
  let effect: ReturnType<typeof createEffect> | undefined
  let resources: ReturnType<typeof recordSourceEventResources> | undefined
  let stopReportObserver: (() => void) | undefined
  const visible = () =>
    live ? snapshot(live.values()) : snapshot(effectRows.values())
  const cut = (): Cut => ({ rows: visible(), publications: [...publications] })

  return withHistoryCleanup(
    async () => {
      stopReportObserver = source.on(`loadedSubsets:invalidated`, () => {
        reports++
      })
      // The provider installs no Collection event handler, and our report
      // observer predates capture. These two kinds are direct per-receiver
      // registrations in both current production entry points. This lifetime
      // witness defines no policy for a source-owned shared dispatcher.
      resources = recordSourceEventResources(source, [
        `truncate`,
        `loadedSubsets:invalidated`,
      ])
      if (history.receiver === `collection`) {
        live = makeLive()
        subscription = live.subscribeChanges(() => {
          publications.push(visible())
        })
      } else {
        effect = createEffect<Row, number>({
          query,
          onBatch(events) {
            for (const event of events) {
              if (event.type === `exit`) effectRows.delete(event.key)
              else effectRows.set(event.key, event.value)
            }
            publications.push(visible())
          },
          onSourceError: (error) => errors.push(error),
        })
      }
      resources.stopCapture()
      await live?.preload()
      await flushPromises()
      const initial = cut()
      const initialPaged = [...activeRequests].some(
        (request) => request.cursor !== undefined,
      )
      publications.length = 0
      phase = `refetch`
      providerRows = history.replacement
      const before = installed.size
      for (const request of [...activeRequests]) await deliver(request)
      // Drain jobs from those ordinary source inserts before reporting. The
      // report must itself wake repair; an earlier graph job cannot do so.
      await flushPromises()
      const beforeReport = cut()
      const hiddenUnserved = !installed.has(history.hiddenId)
      const refetchChanged = installed.size > before
      phase = `repair`
      operations.invalidateLoadedSubsets()
      await flushPromises()
      const held = cut()
      const repairHeld = pendingRepair > 0
      repair.resolve()
      await flushPromises()
      const settled = cut()
      const registered = resources.retained()
      const retirementErrors: Array<unknown> = []
      // Observe release before source cleanup can erase the registrations.
      // Record a broken disposal separately so it cannot replace an earlier
      // repair/publication mismatch with an unrelated cleanup exception.
      for (const retire of [
        () => subscription?.unsubscribe(),
        () => effect?.dispose(),
        () => live?.cleanup(),
      ]) {
        try {
          await retire()
        } catch (error) {
          retirementErrors.push(error)
        }
      }
      return {
        initial,
        beforeReport,
        held,
        settled,
        initialPaged,
        refetchChanged,
        hiddenUnserved,
        reports,
        repairStarted: repairRequests.length > 0,
        repairHeld,
        repairRequests,
        errors,
        retirement: {
          registered,
          retained: resources.retained(),
          errors: retirementErrors,
        },
      }
    },
    () => {
      repair.resolve()
      return [
        () => subscription?.unsubscribe(),
        () => effect?.dispose(),
        () => live?.cleanup(),
        () => resources?.releaseRemaining(),
        () => resources?.restore(),
        () => stopReportObserver?.(),
        () => markers.cleanup(),
        () => source.cleanup(),
      ]
    },
  )
}
