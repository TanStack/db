/**
 * This oracle owns how a Date-ordered window answers a loaded-subsets
 * invalidation report, checked on both consumers' public windows and on the
 * first consumer's acquisition count at the report's settled graph cut. It
 * owns `src/query/live/ordered-source-loader.ts`, which
 * `ordered-work-oracle.property.test.ts` passes as `owns` when it registers
 * these histories.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).orderBy(({ row }) => row.data.rank, direction).limit(width))
 *                    // → starts no request for the report, when its first page and current-end tie stay proven
 *                    // → revalidates and stays active, when its retained complete tie belongs to an older end
 * createEffect(...)  // → the same settled membership, liveness and source errors as a live-query consumer
 * ```
 *
 * A first ordered page and its current-end tie can prove a window even when
 * another active demand installs later rows. A loaded-subsets invalidation
 * report then starts no request for that window (ARCHITECTURE.md, Ordered
 * requests, continuation, and recovery).
 *
 * This receives that existing report-boundary law with standard Dates. Source
 * rows expose either a stored Date or a pure nested getter returning a fresh
 * Date at the same timestamp. The independent model sorts numeric timestamps;
 * the provider interprets actual Date request constants by timestamp.
 *
 * A peer installs the strict successor. A refetch adds a row between the
 * first window's end and the peer's end, while the first page and its end tie
 * stay unchanged. A wider consumer retains every original row while the
 * peer's ordered endpoint moves earlier. The source applies those answers
 * and reports the potential shift. A neighboring insertion moves main's end
 * earlier, leaving only its old-end tie authoritative and requiring repair.
 * The comparison checks both public windows and the first
 * consumer's actual acquisition count at that report's settled graph cut.
 * Main consumers are live-query Collections or Effects. The Effect comparison
 * observes settled callback membership, final liveness and source errors; it
 * does not claim intermediate callback atomicity or event-position order.
 *
 * Limits: one indexed source Collection, numeric keys, finite integer Dates,
 * one order term, first-page widths1–3 and a complete controlled provider.
 * No arbitrary getter effects, source rank changes, optimistic holds, real
 * network, framework scheduling or provider report-admission claim.
 */
import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { createEffect } from '../../src/query/effect.js'
import { createDeferred } from '../../src/deferred.js'
import { BasicIndex } from '../../src/indexes/basic-index.js'
import { oracleProperty } from '../oracle-config.js'
import { flushPromises } from '../utils.js'
import { referenceWindowRows } from './pagination-model-oracle.js'
import {
  dateRequestKey,
  evaluateDateRequest,
} from './ordered-date-accessor-oracle.js'
import type { BasicExpression } from '../../src/query/ir.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { Observation, Verdict } from '../oracle-config.js'

type Row = { id: number; data: { readonly rank: Date } }
const history = fc.record({
  milliseconds: fc.integer({ min: -1_000_000, max: 1_000_000 }),
  firstKey: fc.integer({ min: -40, max: 40 }),
  direction: fc.constantFrom('asc' as const, 'desc' as const),
  fresh: fc.boolean(),
  endChange: fc.constantFrom('unchanged' as const, 'earlier' as const),
  consumer: fc.constantFrom('collection' as const, 'effect' as const),
  width: fc.integer({ min: 1, max: 3 }),
})
type History = typeof history extends fc.Arbitrary<infer H> ? H : never
const routes = (['collection', 'effect'] as const).flatMap((consumer) =>
  (['asc', 'desc'] as const).flatMap((direction) =>
    [false, true].flatMap((fresh) =>
      [1, 2, 3].map((width) => ({ consumer, direction, fresh, width })),
    ),
  ),
)
const state = (
  h: Pick<History, 'endChange' | 'consumer' | 'direction' | 'fresh' | 'width'>,
) =>
  `${h.consumer === 'effect' ? 'Effect' : 'Collection'} ${h.endChange} end ${h.direction} width ${h.width} ${h.fresh ? 'fresh original-end Date getter' : 'stored original-end Date'} proven report`
const boundaryRoutes = routes.flatMap((route) =>
  (['unchanged', 'earlier'] as const).map((endChange) => ({
    ...route,
    endChange,
  })),
)
const constructions = boundaryRoutes.map((route) => ({
  name: state(route),
  enters: [state(route)],
  build: (base: History): History => ({ ...base, ...route }),
}))

// Timestamp rows are a model abstraction of Date-valued source rows. They
// retain ordering and key identity, but deliberately discard Date allocation.
function model(h: History) {
  const sign = h.direction === 'asc' ? 1 : -1
  const rows = Array.from({ length: h.width + 2 }, (_, index) => ({
    id: h.firstKey + index,
    rank: h.milliseconds + sign * 2 * index,
  }))
  const after = [
    ...rows,
    {
      id: h.firstKey + 100,
      rank:
        h.milliseconds +
        sign * (2 * h.width - (h.endChange === 'earlier' ? 3 : 1)),
    },
  ]
  return {
    main: referenceWindowRows(rows, h.direction, { offset: 0, limit: h.width }),
    peer: referenceWindowRows(rows, h.direction, {
      offset: 0,
      limit: h.width + 1,
    }),
    mainAfter: referenceWindowRows(after, h.direction, {
      offset: 0,
      limit: h.width,
    }),
    peerAfter: referenceWindowRows(after, h.direction, {
      offset: 0,
      limit: h.width + 1,
    }),
    // ARCHITECTURE: an unchanged current-end tie proves the first page;
    // a tie at an older, later end proves no current-end coverage.
    requiresRepair: h.endChange === 'earlier',
  }
}

// Provider request data is interpreted independently of window truth. Exact
// path segments distinguish the nested field from a dotted root field.
function evaluateDateReportRequest(
  expression: BasicExpression,
  row: Row,
): unknown {
  const validate = (value: BasicExpression): void => {
    if (value.type === 'ref') {
      if (
        (value.path.length === 1 && value.path[0] === 'id') ||
        (value.path.length === 2 &&
          value.path[0] === 'data' &&
          value.path[1] === 'rank')
      )
        return
      throw new Error(
        `Unsupported exact Date report provider path: ${JSON.stringify(value.path)}`,
      )
    }
    if (value.type === 'func')
      for (const argument of value.args) validate(argument)
  }
  validate(expression)
  return evaluateDateRequest(expression, row)
}
function dateReportPage(
  rows: ReadonlyArray<Row>,
  request: LoadSubsetOptions,
): Array<Row> {
  let result = rows.filter(
    (row) =>
      (!request.where ||
        evaluateDateReportRequest(request.where, row) === true) &&
      (!request.cursor ||
        evaluateDateReportRequest(request.cursor.whereFrom, row) === true),
  )
  const scalar = (value: unknown): number => {
    const normalized = value instanceof Date ? value.getTime() : value
    if (typeof normalized !== 'number' || !Number.isFinite(normalized))
      throw new Error('Unsupported Date report provider order value')
    return normalized
  }
  if (request.orderBy)
    result = result.slice().sort((a, b) => {
      for (const term of request.orderBy!) {
        const left = scalar(evaluateDateReportRequest(term.expression, a))
        const right = scalar(evaluateDateReportRequest(term.expression, b))
        const order = left < right ? -1 : left > right ? 1 : 0
        if (order)
          return order * (term.compareOptions.direction === 'asc' ? 1 : -1)
      }
      return a.id - b.id
    })
  const offset = request.cursor ? 0 : (request.offset ?? 0)
  return result.slice(
    offset,
    request.limit === undefined ? undefined : offset + request.limit,
  )
}

// A new unlimited Date-only scope that contains the end covers its whole tie.
// A wider exact leading prefix can prove it through an actually returned strict
// successor. Cursor suffixes and an equal-width prefix alone prove neither.
function requestCoversCurrentDateEnd(
  h: History,
  request: LoadSubsetOptions,
  rows: ReadonlyArray<Row>,
): boolean {
  if (request.cursor || (request.offset !== undefined && request.offset !== 0))
    return false
  const end = model(h).mainAfter.at(-1)!
  const sample = { id: h.firstKey + 200, data: { rank: new Date(end.rank) } }
  const readsId = (value: BasicExpression): boolean =>
    value.type === 'ref'
      ? value.path.length === 1 && value.path[0] === 'id'
      : value.type === 'func' && value.args.some(readsId)
  if (
    request.where &&
    (readsId(request.where) ||
      evaluateDateReportRequest(request.where, sample) !== true)
  )
    return false
  if (request.limit === undefined) return true
  const term = request.orderBy?.[0]
  if (
    request.orderBy?.length !== 1 ||
    !term ||
    term.expression.type !== 'ref' ||
    term.expression.path.length !== 2 ||
    term.expression.path[0] !== 'data' ||
    term.expression.path[1] !== 'rank' ||
    term.compareOptions.direction !== h.direction ||
    request.limit <= h.width
  )
    return false
  const sign = h.direction === 'asc' ? 1 : -1
  const response = dateReportPage(rows, request)
  return (
    response.some((row) => row.id === end.id) &&
    response.some((row) => sign * (row.data.rank.getTime() - end.rank) > 0)
  )
}

let sequence = 0

async function drive(
  h: History,
  observe: (cut: string, value: unknown) => void,
) {
  const sign = h.direction === 'asc' ? 1 : -1
  const makeRow = (id: number, ordinal: number): Row => {
    const milliseconds = h.milliseconds + sign * 2 * ordinal
    const data = h.fresh
      ? (Object.defineProperty({}, 'rank', {
          enumerable: true,
          get: () => new Date(milliseconds),
        }) as Row['data'])
      : { rank: new Date(milliseconds) }
    Object.freeze(data)
    return Object.freeze({ id, data })
  }
  const backend = Array.from({ length: h.width + 2 }, (_, index) =>
    makeRow(h.firstKey + index, index),
  )
  const sent = new Set<number>()
  const answers = new Map<LoadSubsetOptions, Array<number>>()
  const acquisitions: Array<LoadSubsetOptions> = []
  let firstSubscription: unknown
  let reports = 0
  const mainCountsAtReports: Array<number> = []
  let controls: Parameters<SyncConfig<Row, number>['sync']>[0] | undefined
  const requests = () =>
    acquisitions.filter((request) => request.subscription === firstSubscription)
  const answer = (request: LoadSubsetOptions): Array<Row> =>
    dateReportPage(backend, request)
  const send = (rows: ReadonlyArray<Row>) => {
    const missing = rows.filter((row) => !sent.has(row.id))
    if (!missing.length) return true as const
    controls!.begin()
    for (const row of missing) {
      controls!.write({ type: 'insert', value: row })
      sent.add(row.id)
    }
    return controls!.commit()
  }
  const source = createCollection<Row, number>({
    id: `date-proven-report-${sequence++}`,
    getKey: (row) => row.id,
    syncMode: 'on-demand',
    autoIndex: 'eager',
    defaultIndexType: BasicIndex,
    defaultStringCollation: { stringSort: 'lexical' },
    sync: {
      sync(operations) {
        controls = operations
        operations.markReady()
        return {
          loadSubset(request) {
            firstSubscription ??= request.subscription
            acquisitions.push(request)
            const rows = answer(request)
            answers.set(
              request,
              rows.map((row) => row.id),
            )
            observe('actual adapter acquisition', {
              first: request.subscription === firstSubscription,
              reportsAtEntry: reports,
              demand: dateRequestKey(request),
              refetch: request.refetch === true,
              rows: rows.map((row) => row.id),
            })
            return send(rows)
          },
          unloadSubset(request) {
            answers.delete(request)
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
    const beforeCount = own.length
    const reportsBefore = reports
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
    const pageBefore = prefix && answers.get(prefix)?.slice()
    const tieBefore = tie && answers.get(tie)?.slice()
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
    // Unchanged-end histories insert after main's end; moved-end neighbors
    // insert before it. The retainer keeps every original row in both cases.
    backend.push(
      makeRow(
        h.firstKey + 100,
        h.width - (h.endChange === 'earlier' ? 1.5 : 0.5),
      ),
    )
    const union = new Map<number, Row>()
    for (const request of answers.keys()) {
      const rows = answer(request)
      answers.set(
        request,
        rows.map((row) => row.id),
      )
      for (const row of rows) union.set(row.id, row)
    }
    const applied = send([...union.values()])
    if (applied !== true) await applied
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
        model(h).main.map((row) => row.id),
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
        isDeepStrictEqual(pageBefore, answers.get(prefix)) ===
          (h.endChange === 'unchanged'),
      tieUnchanged: !!tie && isDeepStrictEqual(tieBefore, answers.get(tie)),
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
    )
      observe('reach', state(h))
    controls!.invalidateLoadedSubsets()
    await flushPromises()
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
        'Date report history and cleanup failed',
        { cause: primary.error },
      )
    throw primary.error
  }
  if (errors.length)
    throw new AggregateError(errors, 'Date report cleanup failed')
}

// A later receiving/cleanup failure must not hide an already recorded wrong
// initial window. Missing future observations never create this early verdict.
function checkDateReportInitial(
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  for (const [checkpoint, rows] of [
    ['initial main window', expected.main],
    ['initial peer window', expected.peer],
  ] as const) {
    const actual = observations.find((entry) => entry.checkpoint === checkpoint)
    if (actual && !isDeepStrictEqual(actual.value, rows))
      return {
        kind: 'violation',
        law: 'ordered Date window',
        checkpoint,
        difference: JSON.stringify({ actual: actual.value, expected: rows }),
      }
  }
  return { kind: 'pass' }
}

function check(
  h: History,
  observations: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  const fail = (
    law: string,
    checkpoint: string,
    difference: string,
  ): Verdict => ({ kind: 'violation', law, checkpoint, difference })
  const read = (cut: string) =>
    observations.find((entry) => entry.checkpoint === cut)?.value
  const initial = checkDateReportInitial(observations, expected)
  if (initial.kind === 'violation') return initial
  for (const checkpoint of ['initial main window', 'initial peer window'])
    if (!observations.some((entry) => entry.checkpoint === checkpoint))
      return fail(
        'Date report receiving premise',
        checkpoint,
        'No completed initial window observation',
      )

  if (
    !observations.some(
      (entry) => entry.checkpoint === 'reach' && entry.value === state(h),
    )
  )
    return fail(
      'constructed reach',
      'proven Date prefix premise',
      `Missing actual ${state(h)}`,
    )
  const after = read('after proven Date report') as
    | {
        reports: number
        requestsBeforeReport: number
        requests: number
        currentEndCovered: boolean
        effectActive: boolean
        effectSourceErrors: Array<string>
        main: unknown
        peer: unknown
      }
    | undefined
  if (!after || after.reports < 1)
    return fail(
      'proven report receiving premise',
      'after proven Date report',
      JSON.stringify(after),
    )
  if (after.requestsBeforeReport !== 0)
    return fail(
      'proven report receiving premise',
      'before actual loaded-subsets report',
      `First consumer acquired ${after.requestsBeforeReport} requests before the report was delivered`,
    )
  if (!after.effectActive || after.effectSourceErrors.length)
    return fail(
      'Effect report liveness',
      'after proven Date report',
      JSON.stringify({
        active: after.effectActive,
        sourceErrors: after.effectSourceErrors,
      }),
    )
  if (
    expected.requiresRepair
      ? after.requests < 1 || !after.currentEndCovered
      : after.requests !== 0
  )
    return fail(
      'Date report boundary',
      'after proven Date report',
      expected.requiresRepair
        ? 'A moved current end requires fresh current-end coverage after the report'
        : `Expected no first-consumer acquisition; received ${after.requests}`,
    )

  if (
    !isDeepStrictEqual(after.main, expected.mainAfter) ||
    !isDeepStrictEqual(after.peer, expected.peerAfter)
  )
    return fail(
      'ordered Date window',
      'after proven Date report',
      JSON.stringify({ actual: after, expected }),
    )
  return { kind: 'pass' }
}

export function registerOrderedDateReportHistories(options: {
  owns: ReadonlyArray<string>
}) {
  oracleProperty({
    id: 'ordered-work.date-proven-report',
    law: {
      statement:
        'An ordered Date window ignores a report while its current first-page end is proven, and revalidates when its retained complete tie belongs to an older end, keeping the live consumer active.',
      authority:
        'ARCHITECTURE.md Ordered requests, continuation, and recovery: a window proven inside its own first page ignores the report; existing ordered-work.eager-proven-report.',
      limits:
        'One indexed on-demand source Collection with live-query Collection/Effect main consumers, complete controlled provider, numeric keys, one finite Date order term, width1–3, stored Date/pure fresh nested getter, both directions, an unchanged current end or earlier current end with its complete old-end tie and an installed strict successor. No arbitrary accessor side effects, source rank mutation, optimistic holds, framework, native Query or real network claim.',
    },
    owns: options.owns,
    histories: {
      arbitrary: history,
      runs: 8,
      fixedSeeds: [20261201],
      fixed: (['collection', 'effect'] as const).flatMap((consumer) =>
        (['unchanged', 'earlier'] as const).map((endChange) => ({
          name: `${consumer} ${endChange}: fresh Date report at timestamp zero`,
          history: {
            milliseconds: 0,
            firstKey: 0,
            direction: 'asc' as const,
            fresh: true,
            endChange,
            consumer,
            width: 1,
          },
        })),
      ),
      states: boundaryRoutes.map(state),
      constructed: constructions,
    },
    model,
    driver: drive,
    check,
    calibrations: [
      ...constructions.map(({ name }) => ({
        name: `rejects missing ${name}`,
        history: { constructed: name },
        law: 'constructed reach',
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(
            (entry) => entry.checkpoint !== 'reach' || entry.value !== name,
          ),
      })),
      ...(['disposed', 'source error'] as const).map((fault) => ({
        name: `rejects an Effect ${fault} after a successful report`,
        history: {
          constructed: state({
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
      {
        name: 'rejects omitted work after the Date end moved',
        history: {
          constructed: state({
            consumer: 'collection',
            endChange: 'earlier',
            direction: 'asc',
            fresh: false,
            width: 1,
          }),
        },
        law: 'Date report boundary',
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((entry) =>
            entry.checkpoint === 'after proven Date report'
              ? { ...entry, value: { ...(entry.value as object), requests: 0 } }
              : entry,
          ),
      },
      {
        name: 'rejects an acquisition for a proven report',
        history: { constructed: constructions[0]!.name },
        law: 'Date report boundary',
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.map((entry) =>
            entry.checkpoint === 'after proven Date report'
              ? { ...entry, value: { ...(entry.value as object), requests: 1 } }
              : entry,
          ),
      },
    ],
    timeout: 60_000,
  })
}

export {
  history as dateReportHistory,
  boundaryRoutes as dateReportRoutes,
  state as dateReportState,
  model as modelDateReport,
  check as checkDateReport,
  checkDateReportInitial,
  dateReportPage,
  evaluateDateReportRequest,
  requestCoversCurrentDateEnd,
}
export type { Row as DateReportRow, History as DateReportHistory }
