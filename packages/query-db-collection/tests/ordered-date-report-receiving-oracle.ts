/**
 * This oracle owns a native Query Collection's ordered Date window when a
 * refetch reports shifted loaded subsets, checked on the main consumer's rows
 * or Effect callbacks and on its new acquisitions. It owns `src/query.ts` and
 * `src/query-extensions.ts`, the `owns` list that
 * `refetch-ordered-prefix-oracle.test.ts` passes.
 *
 * ```ts
 * source.utils.refetch() // → the window starts no new acquisition, when its current first-page end is proven
 *                        // → the window revalidates, when its retained complete tie belongs to an older end
 *                        // → the live consumer stays active, with the timestamp model's window
 * ```
 *
 * This receives the core proven-Date-prefix law through a real QueryClient,
 * Query Collection adapter and built DB loading. A peer's ordered endpoint
 * moves earlier during refetch, so Query reports the potential page shift while the
 * first consumer's own first page and current-end tie remain authoritative.
 * Main consumers are live-query Collections or Effects; the latter records
 * actual callback membership through the same timestamp model and check.
 *
 * The shared timestamp window model and no-new-acquisition comparison decide
 * the result. This production driver supplies the native query key, actual
 * queryFn answers, installed Date descriptor and report event. A wider consumer
 * retains every original row through the peer's repair. Provider return
 * alone establishes no receiving premise.
 *
 * Limits: static/function Query keys, controlled complete finite provider,
 * numeric keys, Collection/Effect consumers, one standard Date order term,
 * first-page widths1–3 and pure
 * fresh nested getters or stored Dates. No persistence, real network,
 * framework scheduling, source rank mutation or optimistic hold claim.
 */
import { isDeepStrictEqual } from 'node:util'
import { QueryClient } from '@tanstack/query-core'
import {
  BasicIndex,
  createCollection,
  createEffect,
  createLiveQueryCollection,
  getLoadSubsetDemandKey,
} from '@tanstack/db'
import fc from 'fast-check'
import { queryCollectionOptions } from '../src/query'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import { createDeferred } from '../../db/src/deferred.js'
import { flushPromises } from '../../db/tests/utils.js'
import { dateRequestKey } from '../../db/tests/query/ordered-date-accessor-oracle.js'
import {
  checkDateReport,
  checkDateReportInitial,
  dateReportPage,
  dateReportState,
  evaluateDateReportRequest,
  modelDateReport,
  requestCoversCurrentDateEnd,
} from '../../db/tests/query/ordered-date-report-oracle.js'
import type { DateReportRow } from '../../db/tests/query/ordered-date-report-oracle.js'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { QueryKey } from '@tanstack/query-core'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'

const history = fc.record({
  milliseconds: fc.integer({ min: -1_000_000, max: 1_000_000 }),
  firstKey: fc.integer({ min: -40, max: 40 }),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  fresh: fc.boolean(),
  endChange: fc.constantFrom('unchanged' as const, 'earlier' as const),
  consumer: fc.constantFrom('collection' as const, 'effect' as const),
  width: fc.integer({ min: 1, max: 3 }),
  keyMode: fc.constantFrom('static' as const, 'function' as const),
})
type History = typeof history extends fc.Arbitrary<infer H> ? H : never
const routes = (['static', 'function'] as const).flatMap((keyMode) =>
  (['collection', 'effect'] as const).flatMap((consumer) =>
    (['asc', 'desc'] as const).flatMap((direction) =>
      [false, true].flatMap((fresh) =>
        [1, 2, 3].map((width) => ({
          keyMode,
          consumer,
          direction,
          fresh,
          width,
        })),
      ),
    ),
  ),
)
const state = (
  h: Pick<
    History,
    'keyMode' | 'endChange' | 'consumer' | 'direction' | 'fresh' | 'width'
  >,
) => `native ${h.keyMode} ${dateReportState(h)}`
const boundaryRoutes = routes.flatMap((route) =>
  (['unchanged', 'earlier'] as const).map((endChange) => ({
    ...route,
    endChange,
  })),
)
const constructions = boundaryRoutes.map((route) => ({
  name: state(route),
  enters: [state(route), dateReportState(route)],
  build: (base: History): History => ({ ...base, ...route }),
}))
let sequence = 0

async function drive(
  h: History,
  observe: (cut: string, value: unknown) => void,
) {
  const sign = h.direction === 'asc' ? 1 : -1
  const makeRow = (id: number, ordinal: number): DateReportRow => {
    const milliseconds = h.milliseconds + sign * 2 * ordinal
    const data = h.fresh
      ? (Object.defineProperty({}, 'rank', {
          enumerable: true,
          get: () => new Date(milliseconds),
        }) as DateReportRow['data'])
      : { rank: new Date(milliseconds) }
    Object.freeze(data)
    return Object.freeze({ id, data })
  }
  const backend = Array.from({ length: h.width + 2 }, (_, index) =>
    makeRow(h.firstKey + index, index),
  )
  const answers = new Map<string, Array<number>>()
  const acquisitions: Array<LoadSubsetOptions> = []
  const pendingAcquisitions = new Set<Promise<void>>()
  let settledAcquisitions = 0
  let rejectedAcquisitions = 0
  let firstSubscription: unknown
  let reports = 0
  const mainCountsAtReports: Array<number> = []
  let providerCalls = 0
  let functionKeyCalls = 0
  const requests = () =>
    acquisitions.filter((request) => request.subscription === firstSubscription)
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  const collectionId = `native-date-proven-report-${sequence++}`
  const options = queryCollectionOptions<
    DateReportRow,
    unknown,
    QueryKey,
    number
  >({
    id: collectionId,
    getKey: (row) => row.id,
    queryClient: client,
    queryKey:
      h.keyMode === 'function'
        ? (request) => {
            functionKeyCalls++
            const demand = getLoadSubsetDemandKey(request)
            return demand === undefined
              ? [collectionId]
              : [collectionId, demand]
          }
        : [collectionId],
    queryFn: ({ meta }) => {
      const request = meta!.loadSubsetOptions!
      providerCalls++
      const result = dateReportPage(backend, request)
      answers.set(
        dateRequestKey(request),
        result.map((row) => row.id),
      )
      return result
    },
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BasicIndex,
    defaultStringCollation: { stringSort: 'lexical' },
  })
  const start = options.sync.sync
  const source = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync(operations) {
        const result = start(operations)
        if (
          typeof result !== 'object' ||
          typeof result.loadSubset !== 'function'
        )
          throw new Error('Native Query did not install its subset adapter')
        const load = result.loadSubset
        return {
          ...result,
          loadSubset(request: LoadSubsetOptions) {
            firstSubscription ??= request.subscription
            acquisitions.push(request)
            observe('actual adapter acquisition', {
              first: request.subscription === firstSubscription,
              reportsAtEntry: reports,
              demand: dateRequestKey(request),
              refetch: request.refetch === true,
            })
            const acquisitionId = acquisitions.length - 1
            const outcome = load.call(result, request)
            if (outcome === true) {
              settledAcquisitions++
              observe('native acquisition settled', {
                acquisitionId,
                outcome: 'literal true',
              })
              return true
            }
            const pending: Promise<void> = Promise.resolve(outcome).then(
              () => {
                pendingAcquisitions.delete(pending)
                settledAcquisitions++
                observe('native acquisition settled', {
                  acquisitionId,
                  outcome: 'fulfilled',
                })
              },
              (error: unknown) => {
                pendingAcquisitions.delete(pending)
                settledAcquisitions++
                rejectedAcquisitions++
                observe('native acquisition settled', {
                  acquisitionId,
                  outcome: 'rejected',
                  error: String(error),
                })
                throw error
              },
            )
            pendingAcquisitions.add(pending)
            return pending
          },
        }
      },
    },
  })
  source.on('loadedSubsets:invalidated', () => {
    reports++
    mainCountsAtReports.push(requests().length)
    observe('actual loaded-subsets report', {
      reports,
      mainAcquisitions: requests().length,
    })
  })
  const live = (width: number) =>
    createLiveQueryCollection((q) =>
      q
        .from({ row: source })
        .orderBy(({ row }) => row.data.rank, h.direction)
        .limit(width)
        .select(({ row }) => ({ id: row.id, rank: row.data.rank })),
    )
  type PublicRow = { id: number; rank: Date }
  const effectRows = new Map<number, PublicRow>()
  const effectReady = createDeferred<void>()
  let effectBatches = 0
  const effectSourceErrors: Array<string> = []
  const main = h.consumer === 'collection' ? live(h.width) : undefined
  const effect =
    h.consumer === 'effect'
      ? createEffect<PublicRow, number>({
          query: (q) =>
            q
              .from({ row: source })
              .orderBy(({ row }) => row.data.rank, h.direction)
              .limit(h.width)
              .select(({ row }) => ({ id: row.id, rank: row.data.rank })),
          onBatch(events) {
            effectBatches++
            for (const event of events) {
              if (event.type === 'exit') effectRows.delete(event.value.id)
              else effectRows.set(event.value.id, event.value)
            }
            observe('actual main Effect callback', {
              batches: effectBatches,
              events: events.map((event) => ({
                type: event.type,
                key: event.key,
                id: event.value.id,
                rank: event.value.rank.getTime(),
              })),
              rows: [...effectRows.values()].map(({ id, rank }) => ({
                id,
                rank: rank.getTime(),
              })),
            })
            if (effectRows.size === h.width) effectReady.resolve(undefined)
          },
          onSourceError(error) {
            effectSourceErrors.push(error.message)
            observe('Effect source error', { message: error.message })
            effectReady.reject(error)
          },
        })
      : undefined
  const peer = live(h.width + 1)
  const retainer = live(h.width + 3)
  const rowsOf = (collection: typeof peer) =>
    collection.toArray.map(({ id, rank }) => ({ id, rank: rank.getTime() }))
  // Effect callbacks expose membership, not position. Order their retained
  // rows by the authored timestamp/key order without claiming callback order.
  const mainRows = () =>
    main
      ? rowsOf(main)
      : [...effectRows.values()]
          .sort(
            (a, b) =>
              sign * (a.rank.getTime() - b.rank.getTime()) || a.id - b.id,
          )
          .map(({ id, rank }) => ({ id, rank: rank.getTime() }))
  let primary: { error: unknown } | undefined
  try {
    if (main) await main.preload()
    else await effectReady.promise
    observe('initial main window', mainRows())
    await peer.preload()
    observe('initial peer window', rowsOf(peer))
    await retainer.preload()
    const own = requests()
    const prefix = own.find(
      (r) =>
        r.orderBy !== undefined &&
        r.cursor === undefined &&
        r.limit === h.width,
    )
    const tie = own.find(
      (r) =>
        r.orderBy === undefined &&
        r.limit === undefined &&
        r.where !== undefined,
    )
    const pageBefore = prefix && answers.get(dateRequestKey(prefix))?.slice()
    const tieBefore = tie && answers.get(dateRequestKey(tie))?.slice()
    const originalEnd = source.base.get(h.firstKey + h.width - 1)
    const originalDescriptor =
      originalEnd && Object.getOwnPropertyDescriptor(originalEnd.data, 'rank')
    const originalA = originalEnd?.data.rank
    const originalB = originalEnd?.data.rank
    const originalMilliseconds = h.milliseconds + sign * 2 * (h.width - 1)
    const originalFormRetained =
      originalA instanceof Date &&
      originalB instanceof Date &&
      originalA.getTime() === originalMilliseconds &&
      originalB.getTime() === originalMilliseconds &&
      !!originalDescriptor &&
      (h.fresh
        ? typeof originalDescriptor.get === 'function' &&
          originalA !== originalB
        : originalDescriptor.get === undefined && originalA === originalB)
    observe('original end Date form', {
      retained: originalFormRetained,
      fresh: originalA !== originalB,
      descriptor:
        typeof originalDescriptor?.get === 'function' ? 'getter' : 'data',
    })
    backend.push(
      makeRow(
        h.firstKey + 100,
        h.width - (h.endChange === 'earlier' ? 1.5 : 0.5),
      ),
    )
    const beforeCount = requests().length
    const reportsBefore = reports
    await source.utils.refetch()
    // A native Query repair can start another acquisition after this refetch
    // returns. Await actual forwarded load settlements, then the graph turn
    // that can start their continuation; no pending entry is called settled.
    let drainedTurns = 0
    for (;;) {
      await flushPromises()
      if (pendingAcquisitions.size === 0) break
      await Promise.all([...pendingAcquisitions])
      if (++drainedTurns > 32)
        throw new Error(
          'Date receiving checkpoint did not drain controlled acquisition work',
        )
    }
    observe('native acquisition checkpoint', {
      entered: acquisitions.length,
      settled: settledAcquisitions,
      pending: pendingAcquisitions.size,
      rejected: rejectedAcquisitions,
      drainedTurns,
    })
    const installed = source.base.get(
      h.endChange === 'earlier' ? h.firstKey + 100 : h.firstKey + h.width - 1,
    )
    const descriptor =
      installed && Object.getOwnPropertyDescriptor(installed.data, 'rank')
    const a = installed?.data.rank
    const b = installed?.data.rank
    const next = source.base.get(
      h.endChange === 'earlier' ? h.firstKey + h.width - 1 : h.firstKey + 100,
    )
    const endMilliseconds =
      h.milliseconds +
      sign * (2 * h.width - (h.endChange === 'earlier' ? 3 : 2))
    const actual = {
      ownAcquisitions: own.length,
      consumerObserved:
        h.consumer === 'effect' ? effectBatches > 0 : main !== undefined,
      exactOwnPrefix: !!prefix && own.length === 2,
      prefixContainsWindow: isDeepStrictEqual(
        pageBefore,
        modelDateReport(h).main.map((row) => row.id),
      ),
      tieContainsOnlyEnd: isDeepStrictEqual(tieBefore, [
        h.firstKey + h.width - 1,
      ]),
      completeOldEndTie:
        !!tie?.where &&
        evaluateDateReportRequest(
          tie.where,
          makeRow(h.firstKey + 200, h.width - 1),
        ) === true &&
        evaluateDateReportRequest(
          tie.where,
          makeRow(h.firstKey + 200, h.width - 1.5),
        ) === false &&
        evaluateDateReportRequest(
          tie.where,
          makeRow(h.firstKey + 200, h.width - 0.5),
        ) === false,
      ownedTieMatchesCurrentEnd:
        !!tie?.where &&
        evaluateDateReportRequest(
          tie.where,
          makeRow(
            h.firstKey + 200,
            h.width - (h.endChange === 'earlier' ? 1.5 : 1),
          ),
        ) ===
          (h.endChange === 'unchanged'),
      retainedOriginalRows: backend
        .slice(0, -1)
        .every((row) => source.base.has(row.id)),
      pageRelationship:
        !!prefix &&
        isDeepStrictEqual(pageBefore, answers.get(dateRequestKey(prefix))) ===
          (h.endChange === 'unchanged'),
      tieUnchanged:
        !!tie && isDeepStrictEqual(tieBefore, answers.get(dateRequestKey(tie))),
      sameTimestamp:
        a instanceof Date &&
        b instanceof Date &&
        a.getTime() === endMilliseconds &&
        b.getTime() === endMilliseconds,
      originalFormRetained,
      formRetained:
        h.endChange === 'earlier'
          ? a instanceof Date &&
            b instanceof Date &&
            Object.getPrototypeOf(a) === Date.prototype &&
            Object.getPrototypeOf(b) === Date.prototype
          : !!descriptor &&
            (h.fresh
              ? typeof descriptor.get === 'function' && a !== b
              : descriptor.get === undefined && a === b),
      strictSuccessor:
        !!next && sign * (next.data.rank.getTime() - endMilliseconds) > 0,
      reportAfterApplication: source.base.has(h.firstKey + 100),
    }
    observe('current end Date form', {
      fresh: a !== b,
      descriptor: typeof descriptor?.get === 'function' ? 'getter' : 'data',
      changedEnd: h.endChange === 'earlier',
    })
    observe('proven Date prefix premise', actual)
    if (
      Object.entries(actual).every(
        ([key, value]) => key === 'ownAcquisitions' || value === true,
      )
    ) {
      observe('reach', dateReportState(h))
      if (
        providerCalls > 0 &&
        (h.keyMode === 'static' ? functionKeyCalls === 0 : functionKeyCalls > 0)
      )
        observe('reach', state(h))
    }
    observe('native Date report receiver', {
      keyMode: h.keyMode,
      providerCalls,
      functionKeyCalls,
    })
    observe('after proven Date report', {
      reports: reports - reportsBefore,
      effectActive: effect === undefined || !effect.disposed,
      effectSourceErrors: effectSourceErrors.slice(),
      requestsBeforeReport:
        (mainCountsAtReports[reportsBefore] ?? requests().length) - beforeCount,
      requests: requests().length - beforeCount,
      currentEndCovered: requests()
        .slice(mainCountsAtReports[reportsBefore] ?? requests().length)
        .some((request) => requestCoversCurrentDateEnd(h, request, backend)),
      main: mainRows(),
      peer: rowsOf(peer),
    })
  } catch (error) {
    primary = { error }
  }
  const errors: Array<unknown> = []
  for (const cleanup of [
    () => main?.cleanup(),
    () => effect?.dispose(),
    () => peer.cleanup(),
    () => retainer.cleanup(),
    () => source.cleanup(),
    () => client.clear(),
  ]) {
    try {
      await cleanup()
    } catch (error) {
      errors.push(error)
    }
  }
  if (primary) {
    if (errors.length)
      throw new AggregateError(
        [primary.error, ...errors],
        'Native Date report history and cleanup failed',
        { cause: primary.error },
      )
    throw primary.error
  }
  if (errors.length)
    throw new AggregateError(errors, 'Native Date report cleanup failed')
}

function check(
  h: History,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelDateReport>,
): Verdict {
  const initial = checkDateReportInitial(observations, expected)
  if (initial.kind === 'violation') return initial
  const checkpoint = observations.find(
    (entry) => entry.checkpoint === 'native acquisition checkpoint',
  )?.value as
    | { entered: number; settled: number; pending: number; rejected: number }
    | undefined
  if (
    !checkpoint ||
    checkpoint.pending !== 0 ||
    checkpoint.entered !== checkpoint.settled ||
    checkpoint.rejected !== 0
  )
    return {
      kind: 'violation',
      law: 'native Date report receiving premise',
      checkpoint: 'native acquisition checkpoint',
      difference: JSON.stringify(checkpoint),
    }
  const primary = checkDateReport(h, observations, expected)
  if (primary.kind === 'violation') return primary
  return observations.some(
    (entry) => entry.checkpoint === 'reach' && entry.value === state(h),
  )
    ? primary
    : {
        kind: 'violation',
        law: 'constructed reach',
        checkpoint: 'native Date report receiver',
        difference: `Missing actual ${state(h)}`,
      }
}

export function registerNativeDateReportHistories(options: {
  owns: ReadonlyArray<string>
}) {
  oracleProperty({
    id: 'query-db.date-proven-report',
    law: {
      statement:
        'An ordered Date window ignores a report while its current first-page end is proven, and revalidates when its retained complete tie belongs to an older end, keeping the live consumer active.',
      authority:
        'The shared ordered-work proven-report model/check; ARCHITECTURE.md Ordered requests, continuation, and recovery.',
      limits:
        'Static/function Query keys, Collection/Effect main consumers, built DB, real QueryClient and Query Collection adapter, complete controlled provider, one finite Date order term, width1–3, numeric keys, pure fresh nested getter/stored Date, both directions. No network, persistence, framework, rank mutation or optimistic hold claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary: history,
      runs: 8,
      fixedSeeds: [20261201],
      fixed: (['static', 'function'] as const).flatMap((keyMode) =>
        (['collection', 'effect'] as const).flatMap((consumer) =>
          (['unchanged', 'earlier'] as const).map((endChange) => ({
            name: `${keyMode} ${consumer} ${endChange}: fresh Date report at timestamp zero`,
            history: {
              milliseconds: 0,
              firstKey: 0,
              direction: 'asc' as const,
              fresh: true,
              endChange,
              consumer,
              width: 1,
              keyMode,
            },
          })),
        ),
      ),
      states: [
        ...new Set(
          boundaryRoutes.flatMap((route) => [
            state(route),
            dateReportState(route),
          ]),
        ),
      ],
      constructed: constructions,
    },
    model: modelDateReport,
    driver: drive,
    check,
    calibrations: [
      ...(['static', 'function'] as const).flatMap((keyMode) =>
        (['collection', 'effect'] as const).map((consumer) => ({
          name: `keeps native ${keyMode} ${consumer} initial mismatch before a later failure`,
          history: {
            constructed: state({
              keyMode,
              consumer,
              endChange: 'unchanged',
              direction: 'asc',
              fresh: false,
              width: 1,
            }),
          },
          law: 'ordered Date window',
          difference: 'actual',
          driver: async (
            h: History,
            observe: (cut: string, value: unknown) => void,
          ) =>
            drive(h, (cut, value) => {
              if (cut === 'initial main window') {
                const rows = value as Array<{ id: number; rank: number }>
                observe(
                  cut,
                  rows.map((row, index) =>
                    index === 0 ? { ...row, id: row.id + 999 } : row,
                  ),
                )
                const later = new Error(
                  'later native fixture failure after corrupted initial window',
                )
                observe('later native receiving failure', {
                  name: later.name,
                  message: later.message,
                })
                throw later
              }
              observe(cut, value)
            }),
        })),
      ),

      ...constructions.flatMap(({ name, enters }) =>
        enters.map((entered) => ({
          name: `rejects missing ${entered} through ${name}`,
          history: { constructed: name },
          law: 'constructed reach',
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              (entry) =>
                entry.checkpoint !== 'reach' || entry.value !== entered,
            ),
        })),
      ),
      ...(['static', 'function'] as const).flatMap((keyMode) =>
        (['disposed', 'source error'] as const).map((fault) => ({
          name: `rejects native ${keyMode} Effect ${fault} after a successful report`,
          history: {
            constructed: state({
              keyMode,
              consumer: 'effect',
              endChange: 'unchanged',
              direction: 'asc',
              fresh: false,
              width: 1,
            }),
          },
          law: 'Effect report liveness',
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.map((entry) =>
              entry.checkpoint === 'after proven Date report'
                ? {
                    ...entry,
                    value: {
                      ...(entry.value as object),
                      ...(fault === 'disposed'
                        ? { effectActive: false }
                        : { effectSourceErrors: ['unexpected source error'] }),
                    },
                  }
                : entry,
            ),
        })),
      ),
    ],
    timeout: 60_000,
  })
}
