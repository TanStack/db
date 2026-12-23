/** Real public receivers for the pagination owner's numeric law. No expected
 * values are computed here: authored clauses, graph outputs, public windows,
 * provider options and controller restoration are recorded for its comparison.
 */
import { D2, MultiSet, output } from '@tanstack/db-ivm'
import { BTreeIndex } from '../../src/index.js'
import {
  LimitOffsetRequireOrderByError,
  SetWindowFindOneLimitError,
  SetWindowRequiresOrderByError,
} from '../../src/errors.js'
import { createCollection } from '../../src/collection/index.js'
import { createTransaction } from '../../src/transactions.js'
import {
  BaseQueryBuilder,
  Query,
  getQueryIR,
} from '../../src/query/builder/index.js'
import { compileQuery } from '../../src/query/compiler/public-compiler.js'
import { eq, gt } from '../../src/query/builder/functions.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { createLiveQueryWindowController } from '../../src/live-query-window-controller.js'
import { flushPromises } from '../utils.js'
import { rethrowOracleFailure } from '../oracle-assertion-adapter.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { rowsForLoadSubset } from './pagination-fixtures.js'
import type { CompilationResult } from '../../src/query/compiler/index.js'
import type { ExtractContext } from '../../src/query/builder/index.js'
import type { QueryIR } from '../../src/query/ir.js'
import type { OrderByOptimizationInfo } from '../../src/query/compiler/order-by.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type {
  NumericWindowHistory,
  NumericWindowReceiver,
} from './pagination-model-oracle.js'

type Row = { id: number; rank: number }
type Observe = (checkpoint: string, value: unknown) => void

function outcome(error: unknown) {
  return {
    threw: true,
    error:
      error instanceof SetWindowFindOneLimitError
        ? `SetWindowFindOneLimitError`
        : error instanceof SetWindowRequiresOrderByError
          ? `SetWindowRequiresOrderByError`
          : error instanceof LimitOffsetRequireOrderByError
            ? `LimitOffsetRequireOrderByError`
            : error instanceof RangeError
              ? `RangeError`
              : error instanceof Error
                ? `other:${error.name}`
                : typeof error,
  }
}

// A controlled provider answers immediately. This diagnostic bound only stops
// a broken core from hanging the test; it adds no deadline to query semantics.
async function settle(
  operation: unknown,
  observe: Observe,
  checkpoint: string,
) {
  let state: { status: string; error?: string } = { status: `pending` }
  const receipt =
    operation === true
      ? `true`
      : operation !== null &&
          typeof operation === `object` &&
          `then` in operation &&
          typeof operation.then === `function`
        ? `promise`
        : operation === null
          ? `null`
          : typeof operation
  observe(`${checkpoint} receipt`, { kind: receipt })
  if (receipt !== `true` && receipt !== `promise`) {
    observe(checkpoint, { status: `invalid receipt` })
    return
  }
  const done =
    operation === true ? Promise.resolve() : (operation as Promise<unknown>)
  const completion = done.then(
    () => {
      state = { status: `fulfilled` }
    },
    (error) => {
      rethrowOracleFailure(error)
      state = {
        status: `rejected`,
        error: error instanceof Error ? error.name : typeof error,
      }
    },
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      completion,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 1000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  observe(checkpoint, { ...state })
}

export async function runNumericWindowHistory(
  history: NumericWindowHistory,
  receiver: NumericWindowReceiver,
  observe: Observe,
): Promise<void> {
  const unordered =
    receiver === `unordered findOne` ||
    receiver === `unordered zero findOne` ||
    receiver === `unordered live query`
  const rows = history.ranks.map((rank, index) => ({ id: index + 1, rank }))
  const requests: Array<LoadSubsetOptions> = []
  const delivered = new Set<number>()
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const partialReady = receiver === `ready` && history.readyDemandReset === true
  const onDemand =
    partialReady ||
    receiver === `scan` ||
    receiver === `authored builder` ||
    receiver === `authored findOne` ||
    receiver === `indexed` ||
    receiver === `raw IR` ||
    unordered
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    startSync: true,
    syncMode: onDemand ? `on-demand` : `eager`,
    autoIndex: receiver === `indexed` ? `eager` : `off`,
    defaultIndexType: BTreeIndex,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.begin()
        if (!onDemand)
          for (const row of rows)
            operations.write({ type: `insert`, value: { ...row } })
        operations.commit()
        operations.markReady()
        return {
          loadSubset: (options: LoadSubsetOptions) => {
            requests.push(options)
            const ordered = [...rows].sort(
              (a, b) => a.rank - b.rank || a.id - b.id,
            )
            operations.begin()
            for (const row of rowsForLoadSubset(ordered, options)) {
              if (delivered.has(row.id)) continue
              delivered.add(row.id)
              operations.write({ type: `insert`, value: { ...row } })
            }
            return operations.commit(options.signal)
          },
        }
      },
    },
  })
  const unorderedBase = new Query()
    .from({ row: source })
    .select(({ row }) => ({ id: row.id, rank: row.rank }))
  let base = new Query()
    .from({ row: source })
    .orderBy(({ row }) => row.rank)
    .orderBy(({ row }) => row.id)
    .select(({ row }) => ({ id: row.id, rank: row.rank }))
    .offset(history.initialOffset)
  if (history.initialLimit !== null) base = base.limit(history.initialLimit)
  const applyClauses = () => {
    let query = base
    for (const field of [`offset`, `limit`] as const) {
      const value = history.bounds[field]
      if (value !== undefined) {
        query = query[field](value)
      }
    }
    return query
  }
  const providerTrace = () =>
    requests.map(({ limit, offset, cursor, orderBy }) => ({
      limit,
      offset,
      cursor: Boolean(cursor),
      ordered: Boolean(orderBy?.length),
    }))
  let authoredIR: QueryIR | undefined
  let authoredFrom: QueryIR[`from`] | undefined
  let live: ReturnType<typeof createLiveQueryCollection> | undefined
  let unsubscribe = () => {}
  let controller:
    | ReturnType<typeof createLiveQueryWindowController<Row, string | number>>
    | undefined
  let primaryFailure: { error: unknown } | undefined
  let moveAdmitted = false
  let initialRequestCount = 0
  const demandTrace = (from = 0) =>
    requests.slice(from).map(({ limit, offset, cursor, orderBy, where }) => ({
      limit,
      offset,
      cursor: Boolean(cursor),
      ordered: Boolean(orderBy?.length),
      filtered: Boolean(where),
    }))
  const snapshot = () => ({
    window: live!.utils.getWindow(),
    rows: Array.from(live!.values(), (row) => ({
      id: row.id,
      rank: row.rank,
    })),
  })
  try {
    if (receiver === `builder`) {
      try {
        const query = getQueryIR(applyClauses())
        observe(`admission`, { threw: false })
        observe(`IR`, { offset: query.offset, limit: query.limit })
      } catch (error) {
        rethrowOracleFailure(error)
        observe(`admission`, outcome(error))
      }
      return
    }
    if (receiver === `raw IR`) {
      const child = { ...getQueryIR(base), ...history.bounds }
      const nested = getQueryIR(
        new Query()
          .from({ row: base })
          .orderBy(({ row }) => row.rank)
          .orderBy(({ row }) => row.id)
          .select(({ row }) => ({ id: row.id, rank: row.rank })),
      )
      if (nested.from.type !== `queryRef`)
        throw new Error(`Missing nested source`)
      nested.from.query = child
      const cases: Array<[string, QueryIR]> = [
        [``, child],
        [
          `unordered null `,
          {
            ...getQueryIR(base),
            orderBy: undefined,
            offset: undefined,
            limit: null,
          },
        ],
        [
          `unordered singleton null `,
          {
            ...getQueryIR(base),
            orderBy: undefined,
            offset: undefined,
            limit: null,
            singleResult: true,
          },
        ],
        [
          `unordered singleton zero `,
          {
            ...getQueryIR(base),
            orderBy: undefined,
            offset: undefined,
            limit: 0.25,
            singleResult: true,
          },
        ],
        [
          `builder singleton zero `,
          getQueryIR(
            new Query()
              .from({ row: source })
              .select(({ row }) => ({ id: row.id, rank: row.rank }))
              .limit(0.25)
              .findOne(),
          ),
        ],
        [
          `unordered offset null `,
          {
            ...getQueryIR(base),
            orderBy: undefined,
            offset: null,
            limit: undefined,
          },
        ],
        [`nested `, nested],
      ]
      for (const [prefix, raw] of cases) {
        const graph = new D2()
        const input = graph.newInput<[number, Row]>()
        const plans: Record<string, OrderByOptimizationInfo> = {}
        const retained = new Map<
          number,
          { row: Row; index: string; weight: number }
        >()
        const before = { limit: raw.limit, offset: raw.offset, from: raw.from }
        try {
          const cache = new WeakMap()
          const args = [
            raw,
            { row: input },
            { [source.id]: source },
            {},
            {},
            new Set(),
            plans,
            () => {},
            cache,
          ] as const
          const compilation = Reflect.apply(
            compileQuery,
            undefined,
            args,
          ) as CompilationResult
          observe(
            `${prefix}cache`,
            Reflect.apply(compileQuery, undefined, args) === compilation,
          )
          observe(`${prefix}authored`, {
            limit: raw.limit,
            offset: raw.offset,
            sameSource: raw.from === before.from,
          })
          observe(`${prefix}authored before`, {
            limit: before.limit,
            offset: before.offset,
            sameSource: true,
          })
          compilation.pipeline.pipe(
            output((message) => {
              for (const [[key, [row, index]], weight] of message.getInner()) {
                const old = retained.get(key as number)
                retained.set(key as number, {
                  row: row as Row,
                  index: index ?? ``,
                  weight: (old?.weight ?? 0) + weight,
                })
              }
            }),
          )
          graph.finalize()
          input.sendData(
            new MultiSet(rows.map((row) => [[row.id, { ...row }], 1])),
          )
          graph.run()
          observe(`${prefix}admission`, { threw: false })
          observe(
            `${prefix}rows`,
            [...retained.values()]
              .filter((entry) => entry.weight !== 0)
              .sort((a, b) =>
                a.index < b.index ? -1 : a.index > b.index ? 1 : 0,
              )
              .map((entry) => ({ row: entry.row, weight: entry.weight })),
          )
        } catch (error) {
          rethrowOracleFailure(error)
          observe(`${prefix}admission`, outcome(error))
        }
        observe(
          `${prefix}planner`,
          Object.values(plans).map(({ offset, limit }) => ({ offset, limit })),
        )
      }
      // A mapping records optimizer lineage; only a semantically unchanged
      // child may reuse an earlier compilation. Share one authored child and
      // cache across a plain join and a join whose predicate can push inward.
      const rawResults: Array<() => void> = []
      const sharedBuilder = new Query()
        .from({ row: source })
        .select(({ row }) => ({ id: row.id, rank: row.rank }))
      const shared = getQueryIR(sharedBuilder)
      const joined = new Query()
        .from({ row: sharedBuilder })
        .innerJoin({ other: source }, ({ row, other }) => eq(row.id, other.id))
        .select(({ row }) => ({ id: row.id, rank: row.rank }))
      const graph = new D2()
      const input = graph.newInput<[number, Row]>()
      const cache = new WeakMap()
      const mapping = new WeakMap()
      for (const [prefix, query] of [
        [`cached plain`, joined],
        [`cached filtered`, joined.where(({ row }) => gt(row.rank, 0))],
      ] as const) {
        const raw = getQueryIR(query)
        if (raw.from.type !== `queryRef`)
          throw new Error(`Missing shared source`)
        raw.from.query = shared
        const retained = new Map<number, { row: Row; weight: number }>()
        const compilation = compileQuery(
          raw,
          { row: input, other: input },
          { [source.id]: source },
          {},
          {},
          new Set(),
          {},
          () => {},
          cache,
          mapping,
        )
        compilation.pipeline.pipe(
          output((message) => {
            for (const [[key, [row]], weight] of message.getInner()) {
              const old = retained.get(key as number)
              retained.set(key as number, {
                row: row as Row,
                weight: (old?.weight ?? 0) + weight,
              })
            }
          }),
        )
        // Record only after the common graph input has crossed both roots.
        rawResults.push(() =>
          observe(
            prefix,
            [...retained.values()]
              .filter((entry) => entry.weight !== 0)
              .sort((a, b) => a.row.id - b.row.id),
          ),
        )
      }
      graph.finalize()
      input.sendData(new MultiSet(rows.map((row) => [[row.id, { ...row }], 1])))
      graph.run()
      for (const record of rawResults) record()
      return
    }
    const construct =
      receiver === `scan` ||
      receiver === `authored builder` ||
      receiver === `authored findOne` ||
      receiver === `indexed`
    if (construct) {
      const beforeRequests = providerTrace()
      try {
        // Exported authored builders can carry QueryIR clauses directly. This
        // receiving path keeps their numeric spelling until core admission;
        // the existing scan/indexed paths still call the fluent methods.
        const query =
          receiver === `authored builder` || receiver === `authored findOne`
            ? new BaseQueryBuilder<ExtractContext<typeof base>>({
                ...getQueryIR(base),
                ...history.bounds,
                singleResult:
                  receiver === `authored findOne` ? true : undefined,
              })
            : applyClauses()
        if (
          receiver === `authored builder` ||
          receiver === `authored findOne`
        ) {
          authoredIR = getQueryIR(query)
          authoredFrom = authoredIR.from
          // Copy primitive and source-identity facts before core admission;
          // retaining the mutable IR object here could hide a mutation.
          observe(`authored input`, {
            offset: authoredIR.offset,
            limit: authoredIR.limit,
            sameSource: true,
          })
        }
        live = createLiveQueryCollection({ query })
        observe(`admission`, { threw: false })
        if (authoredIR)
          observe(`authored initial window`, live.utils.getWindow())
      } catch (error) {
        rethrowOracleFailure(error)
        observe(`admission`, outcome(error))
        observe(`admission requests`, {
          before: beforeRequests,
          after: providerTrace(),
        })
        return
      }
    } else {
      // These are live-query Collections with the real imperative setter.
      // An unordered singleton still has its compiled top-K; an ordinary
      // unordered query has no movable window. Neither borrows the ordered base.
      const query =
        receiver === `unordered live query`
          ? unorderedBase
          : receiver === `unordered zero findOne`
            ? unorderedBase.limit(0.25).findOne()
            : receiver === `unordered findOne`
              ? unorderedBase.findOne()
              : receiver === `findOne`
                ? base.findOne()
                : base
      live = createLiveQueryCollection({ query })
      if (receiver !== `unstarted`)
        await settle(live.preload(), observe, `initial settlement`)
      if (partialReady) {
        initialRequestCount = requests.length
        observe(`ready on-demand initial`, {
          ...snapshot(),
          installedKeys: [...delivered].sort((a, b) => a - b),
          requests: demandTrace(),
        })
        if (
          delivered.size > 0 &&
          delivered.size < rows.length &&
          requests.some(
            ({ where }) => where?.type === `func` && where.name === `eq`,
          )
        )
          observe(`reach`, `ready on-demand partial prefix and tie`)
      }
      const beforeRequests = providerTrace()
      if (unordered) {
        observe(`before admission`, snapshot())
        observe(`reach`, `unordered imperative setWindow`)
      }
      try {
        const operation = live.utils.setWindow(history.bounds)
        moveAdmitted = true
        observe(`admission`, { threw: false })
        await settle(operation, observe, `move settlement`)
      } catch (error) {
        rethrowOracleFailure(error)
        observe(`admission`, outcome(error))
      }
      observe(`admission requests`, {
        before: beforeRequests,
        after: providerTrace(),
      })
      if (unordered) observe(`after admission`, snapshot())
    }
    const subscription = live.subscribeChanges(() => {})
    unsubscribe = () => subscription.unsubscribe()
    await settle(live.preload(), observe, `result settlement`)
    observe(`result`, snapshot())
    observe(`requests`, providerTrace())
    if (receiver === `scan` || receiver === `indexed`) {
      // An optimistic delete of a row that the source delivered departs the
      // live query's sent rows. The window is valid, so the delete returns;
      // rollback then restores the result. The departure reads the local
      // ordered prefix up to offset + limit, which can pass 2^63; the driver
      // records the limit of each ordered read of the source while the
      // delete is pending, so the overflow state counts only when the
      // departure read the source without a limit.
      const departed = rows.find((row) => delivered.has(row.id))
      if (departed) {
        const transaction = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        const readLimits: Array<number | undefined> = []
        const read = source.currentStateAsChanges.bind(source)
        source.currentStateAsChanges = (options) => {
          if (options?.orderBy) readLimits.push(options.limit)
          return read(options)
        }
        // The rollback runs even when an observation fails, and an
        // observation's failure is never recorded as the delete's outcome.
        try {
          const shown = snapshot().rows.some((row) => row.id === departed.id)
          let departure: unknown = { threw: false }
          try {
            transaction.mutate(() => source.delete(departed.id))
          } catch (error) {
            rethrowOracleFailure(error)
            departure = outcome(error)
          }
          observe(`optimistic departure`, departure)
          // While the delete is pending, the live query no longer shows
          // the departed row; the snapshot after rollback alone cannot
          // tell a delete that took effect from one that did nothing.
          observe(`departure pending`, {
            present: snapshot().rows.some((row) => row.id === departed.id),
          })
          if (shown) observe(`reach`, `optimistic departure from the window`)
        } finally {
          Reflect.deleteProperty(source, `currentStateAsChanges`)
          transaction.rollback()
        }
        await flushPromises()
        observe(`departure restored`, snapshot())
        const window = live.utils.getWindow()!
        if (
          window.offset + window.limit >= 2 ** 63 &&
          readLimits.includes(undefined)
        )
          observe(`reach`, `optimistic departure past bigint`)
      }
    }
    if (partialReady) {
      const resetRequests = demandTrace(initialRequestCount)
      observe(`ready reset requests`, resetRequests)
      if (
        resetRequests.some(
          (request) =>
            request.limit === undefined &&
            request.offset === undefined &&
            !request.cursor &&
            !request.ordered &&
            !request.filtered,
        )
      )
        observe(`reach`, `ready null reset acquires full source`)
    }
    if (!construct) {
      const updated = { ...rows[0]!, rank: -100 }
      rows[0] = updated
      sync.begin()
      sync.write({
        type: onDemand && !delivered.has(updated.id) ? `insert` : `update`,
        value: { ...updated },
      })
      delivered.add(updated.id)
      sync.commit()
      await flushPromises()
      observe(`next use`, snapshot())
      if (partialReady && moveAdmitted && history.bounds.limit === null) {
        // The next authored call omits LIMIT. Source truth still comes from
        // the same finite rows; the oracle judges inherited unlimited state.
        try {
          const operation = live.utils.setWindow({
            offset: history.initialOffset + 1,
          })
          observe(`ready offset-only admission`, { threw: false })
          await settle(operation, observe, `ready offset-only settlement`)
        } catch (error) {
          rethrowOracleFailure(error)
          observe(`ready offset-only admission`, outcome(error))
        }
        observe(`ready offset-only result`, snapshot())
        observe(`reach`, `ready offset-only next use after null reset`)
      }
      if (receiver === `controller`) {
        controller = createLiveQueryWindowController<Row, string | number>(
          live,
          history.controllerOptions ?? { pageSize: 2 },
        )
        const release = controller.subscribe(() => {})
        const controllerSnapshot = () => {
          const current = controller!.getSnapshot()
          return {
            data: current.data.map(({ id, rank }) => ({ id, rank })),
            pages: current.pages.map((page) =>
              page.map(({ id, rank }) => ({ id, rank })),
            ),
            pageParams: [...current.pageParams],
            hasNextPage: current.hasNextPage,
          }
        }
        await settle(controller.preload(), observe, `controller settlement`)
        observe(`controller initial`, controllerSnapshot())
        observe(`controller initial lease`, snapshot())
        await settle(
          controller.fetchNextPage(),
          observe,
          `controller expanded settlement`,
        )
        observe(`controller expanded`, controllerSnapshot())
        observe(`lease`, snapshot())
        release()
        await flushPromises()
        observe(`restored`, snapshot())
      }
    }
  } catch (error) {
    try {
      rethrowOracleFailure(error)
      observe(`driver error`, outcome(error))
    } catch (failure) {
      primaryFailure = { error: failure }
    }
  } finally {
    // Keep framework failures outside product observations. Sequential cleanup
    // preserves the primary and still attempts every resource after a failure.
    await withHistoryCleanup(
      () =>
        primaryFailure
          ? Promise.reject(primaryFailure.error)
          : Promise.resolve(),
      () => [
        () => {
          if (authoredIR)
            observe(`authored retained`, {
              offset: authoredIR.offset,
              limit: authoredIR.limit,
              sameSource: authoredIR.from === authoredFrom,
            })
        },
        ...[
          () => controller?.dispose(),
          unsubscribe,
          () => live?.cleanup(),
          () => source.cleanup(),
        ].map((release) => async () => {
          try {
            await release()
          } catch (error) {
            rethrowOracleFailure(error)
            observe(`cleanup error`, outcome(error))
          }
        }),
      ],
    )
  }
}
