/**
 * This oracle owns a native Query Collection's Date window move, checked on
 * the public window and the provider requests at both public cuts. It owns
 * `src/query.ts` and `src/query-extensions.ts`, the `owns` list that
 * `refetch-ordered-prefix-oracle.test.ts` passes.
 *
 * ```ts
 * live.utils.setWindow({ offset, limit }) // → the independently ordered public window, with Date order values
 *                                         // → its provider requests count the complete confirmed source prefix within the source predicate
 * ```
 *
 * Native Query Collections receive the primary Date window-move law through
 * their real QueryClient, QueryObserver application and applied subset loads.
 * The core owner supplies the history grammar, source-prefix plan, measured
 * count-fence reach and complete-prefix check. Its independent numeric row
 * model and shared window judgment decide both public cuts. This driver only
 * changes the receiving path; authored finite ranks become standard Dates.
 *
 * Static/function Query keys cross stored/fresh nested Dates, both query and
 * physical index directions, source/joined eligibility, offset/cursor provider
 * transport and optional required null/undefined heads. Query's actual load
 * result must be a Promise. This adds no literal-delivery Query premise.
 *
 * Private instrumentation obtains the named runtime symbol from the known
 * built BaseIndex prototype, then shadows that exact slot on this native
 * BTreeIndex only. No source runtime class or symbol crosses into built DB.
 * Existing descriptors and wrappers are restored. Passive count observation
 * performs no extra semantic Date getter, extractor or comparator read.
 *
 * Limits: one settled widening move over a controlled finite honest provider,
 * numeric keys and no concurrent writes. This receives public window, complete
 * source-prefix offset and both Date count fences. It makes no far-suffix Work,
 * transfer-volume, getter quota, held receipt, framework or network claim.
 */
import fc from 'fast-check'
import { onTestFinished } from 'vitest'
import { QueryClient } from '@tanstack/query-core'
import {
  BTreeIndex,
  BaseIndex,
  IR,
  createCollection,
  createLiveQueryCollection,
  eq,
  getLoadSubsetDemandKey,
  isUndefined,
  not,
} from '@tanstack/db'
import { queryCollectionOptions } from '../src/query'
import privateMemberNames from '../../db/mangle-cache.json'
import { oracleProperty } from '../../db/tests/oracle-config.js'
import { evaluateReferenceExpression } from '../../db/tests/reference-expression-oracle.js'
import { createDateMoveObservation } from '../../db/tests/query/ordered-date-move-observation.js'
import { datePrefixMoveReceiving } from '../../db/tests/query/ordered-window-move-work-oracle.js'
import {
  eagerOrder,
  expectEagerWindow,
  fillerRows,
} from '../../db/tests/query/ordered-work-model-oracle.js'
import type { QueryKey } from '@tanstack/query-core'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { IndexRuntime } from '../../db/src/indexes/index-runtime.js'
import type { Observation, Verdict } from '../../db/tests/oracle-config.js'
import type { ReferenceExpression } from '../../db/tests/reference-expression-oracle.js'
import type { Row } from '../../db/tests/query/ordered-work-support.js'
import type {
  IndexedWindowMoveHistory,
  IndexedWindowMoveObservation,
  IndexedWindowMoveRun,
} from '../../db/tests/query/ordered-window-move-work-oracle.js'

export type NativeDateMoveHistory = {
  move: IndexedWindowMoveHistory
  keyMode: `static` | `function`
}
type History = NativeDateMoveHistory
const history = fc.record({
  move: datePrefixMoveReceiving.arbitrary,
  keyMode: fc.constantFrom(`static` as const, `function` as const),
})
const state = (h: History) =>
  `native Query ${h.keyMode} ${datePrefixMoveReceiving.label(h.move)}`
const constructions = datePrefixMoveReceiving.constructions.flatMap((core) =>
  ([`static`, `function`] as const).map((keyMode) => ({
    name: `native Query ${keyMode} ${core.name}`,
    enters: [...core.enters, `native Query ${keyMode} ${core.name}`],
    build: (base: History): History => ({
      move: core.build(base.move),
      keyMode,
    }),
  })),
)
type NativeRow = Omit<Row, `rank` | `dateOrder`> & {
  rank: Date | null | undefined
  dateOrder: { readonly rank: Date | null | undefined }
}
type ReceiverFact = {
  keyMode: History[`keyMode`]
  functionKeyCalls: number
  providerCalls: number
  adapterEntries: number
  settledLoads: number
  pendingLoads: number
  rejectedLoads: number
  nativeIndexRuntime: boolean
  accessorRetained: boolean
}
let sequence = 0

// This is strict reflection on one known native class's private slot, not a
// compatibility search by runtime shape. Missing/ambiguous slots fail setup.
function nativeRuntime(index: BaseIndex<number>) {
  const symbols = Object.getOwnPropertySymbols(BaseIndex.prototype).filter(
    (symbol) => symbol.description === `tanstack_db_index_runtime`,
  )
  if (symbols.length !== 1 || !(index instanceof BTreeIndex))
    throw new Error(
      `Native Date move requires the built BaseIndex runtime slot`,
    )
  const symbol = symbols[0]!
  const descriptor = Object.getOwnPropertyDescriptor(
    BaseIndex.prototype,
    symbol,
  )
  if (typeof descriptor?.get !== `function`)
    throw new Error(`Native BaseIndex runtime slot is not its expected getter`)
  const runtime = Reflect.apply(descriptor.get, index, []) as IndexRuntime
  if (Reflect.get(index, symbol) !== runtime)
    throw new Error(`Native index does not use its own BaseIndex runtime`)
  return { symbol, runtime }
}

export async function receiveNativeDateMove(
  h: History,
  observe: (cut: string, value: unknown) => void,
) {
  const cleanups: Array<() => unknown> = []
  let primary: { error: unknown } | undefined
  try {
    const plan = datePrefixMoveReceiving.plan(h.move)
    const testCase = plan.testCase
    if (
      !testCase.dateMove ||
      testCase.dateMove.result !== `promise` ||
      testCase.history.length !== 1 ||
      testCase.history[0]?.type !== `move`
    )
      throw new Error(
        `Native Date move requires one promise-delivered prefix move`,
      )
    const modelRows = new Map<number, Row>(
      [
        ...fillerRows(
          testCase.direction,
          testCase.fillers,
          testCase.fillerKind,
        ),
        ...testCase.initial,
      ].map((row) => [row.id, { label: `row`, ...row }]),
    )
    let measuring = false
    const date = createDateMoveObservation(
      plan.dateBase!,
      testCase.dateMove.accessor,
      () => measuring,
      privateMemberNames,
    )
    cleanups.unshift(() => date.restore())
    const backend = new Map<number, NativeRow>(
      [...modelRows].map(([key, row]) => {
        const rank = row.rank as number | null | undefined
        return [
          key,
          {
            ...row,
            rank: rank == null ? rank : new Date(plan.dateBase! + rank),
            dateOrder: date.makeOrderData(rank),
          },
        ]
      }),
    )
    // Only provider request data is normalized. These structural reference
    // expressions never enter production; all authored production IR is native.
    const normalize = (
      expression: ReferenceExpression,
    ): ReferenceExpression => {
      if (
        expression.type === `ref` &&
        expression.path.join(`.`) === `dateOrder.rank`
      )
        return { type: `ref`, path: [`rank`] }
      if (expression.type === `val` && expression.value instanceof Date)
        return {
          type: `val`,
          value: expression.value.getTime() - plan.dateBase!,
        }
      if (expression.type === `func`)
        return { ...expression, args: expression.args.map(normalize) }
      return expression
    }
    const matches = (expression: ReferenceExpression, row: Row) =>
      evaluateReferenceExpression(normalize(expression), row) === true
    const page = (request: LoadSubsetOptions) => {
      let rows = [...modelRows.values()].filter(
        (row) =>
          (!request.where || matches(request.where, row)) &&
          (h.move.transport === `offset` ||
            !request.cursor ||
            matches(request.cursor.whereFrom, row)),
      )
      if (request.orderBy) {
        if (
          request.orderBy.length !== 1 ||
          request.orderBy[0]?.expression.type !== `ref` ||
          request.orderBy[0].expression.path.join(`.`) !== `dateOrder.rank`
        )
          throw new Error(`Unsupported native Date move provider order`)
        const comparison = request.orderBy[0].compareOptions
        rows = eagerOrder(new Map(rows.map((row) => [row.id, row])), {
          ...testCase,
          sourcePredicate: `none`,
          direction: comparison.direction,
          nulls: comparison.nulls,
        })
        if (h.move.transport === `offset` || !request.cursor)
          rows = rows.slice(request.offset ?? 0)
        if (request.limit !== undefined) rows = rows.slice(0, request.limit)
      }
      return rows.map((row) => backend.get(row.id)!)
    }
    let target: unknown
    let functionKeyCalls = 0
    let providerCalls = 0
    let settledLoads = 0
    let rejectedLoads = 0
    const pendingLoads = new Set<Promise<void>>()
    const journal: Array<{ request: LoadSubsetOptions; move: boolean }> = []
    const results: NonNullable<
      IndexedWindowMoveObservation[`providerResults`]
    > = []
    const delivered = new WeakMap<object, Set<string | number>>()
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      },
    })
    cleanups.unshift(() => client.clear())
    const id = `native-date-window-move-${sequence++}`
    const options = queryCollectionOptions<
      NativeRow,
      unknown,
      QueryKey,
      number
    >({
      id,
      getKey: (row) => row.id,
      queryClient: client,
      queryKey:
        h.keyMode === `function`
          ? (request) => {
              functionKeyCalls++
              const demand = getLoadSubsetDemandKey(request)
              return demand === undefined ? [id] : [id, demand]
            }
          : [id],
      queryFn: ({ meta }) => {
        providerCalls++
        return page(meta!.loadSubsetOptions!)
      },
      syncMode: `on-demand`,
      autoIndex: `eager`,
      defaultIndexType: BTreeIndex,
    })
    const start = options.sync.sync
    const source = createCollection({
      ...options,
      sync: {
        ...options.sync,
        sync(operations) {
          const adapter = start(operations)
          if (
            typeof adapter !== `object` ||
            typeof adapter.loadSubset !== `function`
          )
            throw new Error(`Native Query did not install its subset adapter`)
          const load = adapter.loadSubset
          return {
            ...adapter,
            loadSubset(request: LoadSubsetOptions) {
              journal.push({ request, move: measuring })
              const outcome = load.call(adapter, request)
              if (measuring)
                results.push({
                  target: request.subscription === target,
                  result: outcome === true ? `literal` : `promise`,
                  appliedReceipt: outcome === true ? `literal` : `promise`,
                })
              if (outcome === true) settledLoads++
              else {
                pendingLoads.add(outcome)
                void outcome.then(
                  () => {
                    pendingLoads.delete(outcome)
                    settledLoads++
                  },
                  () => {
                    pendingLoads.delete(outcome)
                    rejectedLoads++
                  },
                )
              }
              // Preserve the exact original applied-settlement result.
              return outcome
            },
          }
        },
      },
    })
    cleanups.unshift(() => source.cleanup())
    const subscribe = source.subscribeChanges.bind(source)
    source.subscribeChanges = ((callback, subscriptionOptions) => {
      const keys = new Set<string | number>()
      const subscription = subscribe((changes) => {
        for (const change of changes) {
          if (change.type === `delete`) keys.delete(change.key)
          else keys.add(change.key)
        }
        callback(changes)
      }, subscriptionOptions)
      target ??= subscription
      delivered.set(subscription, keys)
      return subscription
    }) as typeof source.subscribeChanges
    const index = source.createIndex((row) => row.dateOrder.rank, {
      indexType: BTreeIndex,
      options: {
        compareOptions: {
          direction: testCase.dateMove.physicalDirection,
          nulls: testCase.nulls ?? `first`,
          stringSort: `locale`,
        },
      },
    })
    const { symbol, runtime } = nativeRuntime(index)
    const previous = Object.getOwnPropertyDescriptor(index, symbol)
    let restored = false
    const restore = () => {
      if (restored) return
      restored = true
      date.restore()
      if (previous) Object.defineProperty(index, symbol, previous)
      else Reflect.deleteProperty(index, symbol)
    }
    cleanups.unshift(restore)
    onTestFinished(restore)
    Object.defineProperty(index, symbol, {
      configurable: true,
      value: {
        ...runtime,
        OrderedSourceLoader: date.wrap(runtime.OrderedSourceLoader),
      },
    })
    const markers = createCollection<{ id: number }, number>({
      id: `${id}-markers`,
      getKey: (row) => row.id,
      sync: {
        sync(operations) {
          operations.begin()
          for (const row of modelRows.values())
            if (row.eligible)
              operations.write({ type: `insert`, value: { id: row.id } })
          operations.commit()
          operations.markReady()
        },
      },
    })
    cleanups.unshift(() => markers.cleanup())
    const live = createLiveQueryCollection((q) => {
      const from =
        testCase.filter === `joined`
          ? q
              .from({ row: source })
              .leftJoin({ marker: markers }, ({ row, marker }) =>
                eq(row.id, marker.id),
              )
              .where(({ marker }) => not(isUndefined(marker.id)))
          : q.from({ row: source }).where(({ row }) => eq(row.eligible, true))
      return from
        .orderBy(({ row }) => row.dateOrder.rank, {
          direction: testCase.direction,
          nulls: testCase.nulls ?? `first`,
        })
        .offset(testCase.offset)
        .limit(testCase.limit)
        .select(({ row }) => ({ id: row.id }))
    })
    cleanups.unshift(() => live.cleanup())
    let excludedPeer: ReturnType<typeof source.subscribeChanges> | undefined
    const accessorRetained = () =>
      [...source.base].every(([key, row]) => {
        const expected = backend.get(key)!
        const actual = Object.getOwnPropertyDescriptor(row.dateOrder, `rank`)
        const original = Object.getOwnPropertyDescriptor(
          expected.dateOrder,
          `rank`,
        )!
        return (
          !!actual &&
          (original.get
            ? actual.get === original.get
            : actual.get === undefined && actual.value === original.value)
        )
      })
    const run: IndexedWindowMoveRun = async (
      input,
      _scan,
      dateBase,
      observeMove,
    ) => {
      if (
        input.path !== `on-demand` ||
        input.dateMove?.result !== `promise` ||
        dateBase !== plan.dateBase ||
        !observeMove
      )
        throw new Error(`Native move driver lost its shared plan`)
      await live.preload()
      observe(`native initial public window`, {
        ids: live.toArray.map((row) => row.id),
      })
      if (testCase.retainedExcludedPeer) {
        excludedPeer = source.subscribeChanges(() => {}, {
          includeInitialState: false,
        })
        cleanups.unshift(() => excludedPeer?.unsubscribe())
        let result: true | Promise<void> | undefined
        excludedPeer.requestSnapshot({
          where: eq(new IR.PropRef([`eligible`]), new IR.Value(false)),
          onLoadSubsetResult: (value) => {
            result = value
          },
        })
        if (result instanceof Promise) await result
      }
      const installed = [...source.base]
      const installedSourceKeys = installed.map(([key]) => key)
      const previouslyDeliveredSourceKeys =
        typeof target === `object` && target !== null
          ? [...(delivered.get(target) ?? [])]
          : []
      const retainedBeforeMove = accessorRetained()
      const initiallyReady = live.status === `ready`
      date.beginMove()
      measuring = true
      // The move Promise is the public cut; no later timer repairs this snapshot.
      try {
        await live.utils.setWindow(plan.requested)
      } finally {
        measuring = false
      }
      observe(`native moved public window`, {
        ids: live.toArray.map((row) => row.id),
      })
      const fact: ReceiverFact = {
        keyMode: h.keyMode,
        functionKeyCalls,
        providerCalls,
        adapterEntries: journal.length,
        settledLoads,
        pendingLoads: pendingLoads.size,
        rejectedLoads,
        nativeIndexRuntime:
          (Reflect.get(index, symbol) as IndexRuntime).OrderedSourceLoader !==
          runtime.OrderedSourceLoader,
        accessorRetained: retainedBeforeMove && accessorRetained(),
      }
      observe(`native Query move receiver`, fact)
      const before = journal.find(
        ({ request }) => request.subscription === target && request.orderBy,
      )?.request
      observeMove({
        indexed: source.indexes.size > 0,
        sourceMode: source.config.syncMode ?? `eager`,
        orderTerms: before?.orderBy?.length ?? 0,
        initiallyReady,
        requested: plan.requested,
        settled: live.utils.getWindow(),
        installedSourceKeys,
        previouslyDeliveredSourceKeys,
        installedFillerKeys: installedSourceKeys.filter((key) =>
          plan.farKeys.includes(key),
        ),
        installedNullishFillerKeys: [],
        installedNullishSourceKeys: installed
          .filter(([, row]) => row.rank == null)
          .map(([key]) => key),
        queryNullsLast: before?.orderBy?.[0]?.compareOptions.nulls === `last`,
        physicalNullsLast: index.matchesCompareOptions({
          direction: testCase.dateMove!.physicalDirection,
          nulls: `last`,
          stringSort: `locale`,
        }),
        retainedFillerPeer: false,
        retainedExcludedPeer: excludedPeer !== undefined,
        // The joined-prefix judgment does not consume far-suffix Work fields.
        // This receiver supplies no Work recorder or zero-work claim.
        iteratorKeys: [],
        getterKeys: [],
        snapshotKeys: [],
        indexRangeResults: [],
        equalityBucketReads: [],
        nativeReaderCalls: [],
        logicalReaderCalls: [],
        equalityObserverPreservesExactBucket:
          index.constructor === BTreeIndex &&
          !Object.hasOwn(index, `lookup`) &&
          !Object.hasOwn(index, `equalityLookup`),
        requests: journal
          .filter((entry) => entry.move)
          .map(({ request }) => ({
            target: request.subscription === target,
            ordered: request.orderBy !== undefined,
            cursor: request.cursor !== undefined,
            offset: request.offset,
            limit: request.limit,
            keys: [],
          })),
        dateAccessor: testCase.dateMove!.accessor,
        physicalDirection: testCase.dateMove!.physicalDirection,
        resultMode: `promise`,
        countEntries: date.snapshot(target),
        preparationWrites: [],
        providerResults: results,
        physicalOptionsMatched: index.matchesCompareOptions({
          direction: testCase.dateMove!.physicalDirection,
          nulls: testCase.nulls ?? `first`,
          stringSort: `locale`,
        }),
        physicalDirectionMatched: index.matchesDirection(
          testCase.dateMove!.physicalDirection,
        ),
      })
      if (receiving(fact)) observe(`reach`, state(h))
    }
    await datePrefixMoveReceiving.drive(h.move, observe, run)
  } catch (error) {
    // Keep arbitrary thrown values out of trace encoding and always clean up.
    primary = { error }
  }
  const errors: Array<unknown> = []
  for (const cleanup of cleanups) {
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
        `Native Date move and cleanup failed`,
        { cause: primary.error },
      )
    throw primary.error
  }
  if (errors.length)
    throw new AggregateError(errors, `Native Date move cleanup failed`)
}

function receiving(fact: ReceiverFact) {
  return (
    fact.providerCalls > 0 &&
    fact.adapterEntries > 0 &&
    fact.settledLoads > 0 &&
    fact.pendingLoads === 0 &&
    fact.rejectedLoads === 0 &&
    fact.nativeIndexRuntime &&
    fact.accessorRetained &&
    (fact.keyMode === `static`
      ? fact.functionKeyCalls === 0
      : fact.functionKeyCalls > 0)
  )
}

function check(h: History, observations: ReadonlyArray<Observation>): Verdict {
  const recorded = datePrefixMoveReceiving.model(h.move, observations)
  if (recorded.kind === `violation`) return recorded
  const plan = datePrefixMoveReceiving.plan(h.move)
  const rows = new Map<number, Row>(
    [
      ...fillerRows(
        plan.testCase.direction,
        plan.testCase.fillers,
        plan.testCase.fillerKind,
      ),
      ...plan.testCase.initial,
    ].map((row) => [row.id, { label: `row`, ...row }]),
  )
  for (const cut of [`initial`, `moved`] as const) {
    // Distinct checkpoint names preserve trace prefixes. A recorded wrong
    // earlier window outranks a later driver error; a missing later cut does
    // not, because the framework rethrows errors at unrecorded checkpoints.
    const checkpoint = `native ${cut} public window`
    const actual = observations.find((entry) => entry.checkpoint === checkpoint)
      ?.value as { ids: Array<number> } | undefined
    if (!actual)
      return {
        kind: `violation`,
        law: `constructed reach`,
        checkpoint,
        difference: `Missing ${cut} native public cut`,
      }
    try {
      expectEagerWindow(
        actual.ids,
        rows,
        cut === `initial`
          ? plan.testCase
          : { ...plan.testCase, ...plan.requested },
        `${cut} native Query Date window`,
      )
    } catch (error) {
      if (!(error instanceof Error) || error.name !== `AssertionError`)
        throw error
      return {
        kind: `violation`,
        law: `ordered public window`,
        checkpoint,
        difference: error.message,
      }
    }
  }
  const prior = datePrefixMoveReceiving.check(h.move, observations)
  if (prior.kind === `violation`) return prior
  const fact = observations.find(
    (entry) => entry.checkpoint === `native Query move receiver`,
  )?.value as ReceiverFact | undefined
  if (!fact || fact.keyMode !== h.keyMode || !receiving(fact))
    return {
      kind: `violation`,
      law: `native Query receiving premise`,
      checkpoint: `native Query move receiver`,
      difference: `Missing ${h.keyMode} applied Query/accessor/runtime premise`,
    }
  // Normal campaigns enforce construction enters. The explicit comparison
  // also lets same-check trace controls reject one removed receiving state.
  // Its exclusive diagnostic checkpoint cannot borrow an earlier reach tag
  // to displace a later raw driver error on an incomplete trace.
  const reached = new Set(
    observations
      .filter((entry) => entry.checkpoint === `reach`)
      .map((entry) => entry.value),
  )
  const missing = [
    ...datePrefixMoveReceiving.requiredStates(h.move),
    state(h),
  ].filter((required) => !reached.has(required))
  if (missing.length)
    return {
      kind: `violation`,
      law: `constructed reach`,
      checkpoint: `native Query move required reach`,
      difference: `Missing receiving states: ${missing.join(`, `)}`,
    }
  return { kind: `pass` }
}

export function registerNativeDateMoveHistories(options: {
  owns: ReadonlyArray<string>
}): void {
  const corruptMove =
    (
      change: (
        move: IndexedWindowMoveObservation,
      ) => IndexedWindowMoveObservation,
    ) =>
    (trace: ReadonlyArray<Observation>) =>
      trace.map((entry) =>
        entry.checkpoint === `window move source keys`
          ? {
              ...entry,
              value: change(entry.value as IndexedWindowMoveObservation),
            }
          : entry,
      )
  oracleProperty({
    id: `query-db.date-leading-tie-move`,
    law: {
      statement: `A native Query Date window move preserves the independently ordered public window and counts the complete confirmed source prefix within its source predicate.`,
      authority: `ARCHITECTURE.md Ordered requests, continuation, and recovery; ordered-work.leading-tie-move-offset shared model, grammar and check.`,
      limits: `Static/function keys, a finite honest controlled provider, stored/fresh nested standard Dates, both query/physical directions, source/joined eligibility, required nullish heads and real applied Promise loads. One settled widening move. No far-suffix Work, transfer-volume, concurrent-write, held-load, framework or network claim.`,
    },
    owns: options.owns,
    histories: {
      arbitrary: history,
      runs: 8,
      fixedSeeds: [20261204],
      states: [...new Set(constructions.flatMap(({ enters }) => enters))],
      constructed: constructions,
    },
    label: state,
    model: (h, observations) =>
      datePrefixMoveReceiving.model(h.move, observations),
    driver: receiveNativeDateMove,
    check,
    calibrations: [
      ...constructions.flatMap(({ name, enters }) =>
        enters.map((requiredState) => ({
          name: `rejects missing ${requiredState} in ${name}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.filter(
              (entry) =>
                entry.checkpoint !== `reach` || entry.value !== requiredState,
            ),
        })),
      ),
      ...([`loadMore`, `loadPage`] as const).map((fence) => ({
        name: `rejects missing native Query ${fence} Date count`,
        history: { constructed: constructions[0]!.name },
        law: `constructed reach`,
        corrupt: corruptMove((move) => ({
          ...move,
          countEntries: move.countEntries?.filter(
            (entry) => entry.fence !== fence,
          ),
        })),
      })),
      {
        name: `rejects output width as native Query continuation offset`,
        history: {
          constructed: constructions.find(({ name }) =>
            name.includes(` cursor joined `),
          )!.name,
        },
        law: `complete source-prefix offset`,
        corrupt: corruptMove((move) => ({
          ...move,
          requests: move.requests.map((request) =>
            request.target && request.ordered && request.cursor
              ? { ...request, offset: 1 }
              : request,
          ),
        })),
      },
      ...([`initial`, `moved`] as const).map((cut) => ({
        name: `rejects a false ${cut} native public window`,
        history: { constructed: constructions[0]!.name },
        law: `ordered public window`,
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `native ${cut} public window`
              ? { ...entry, value: { ...(entry.value as object), ids: [] } }
              : entry,
          ),
      })),
      {
        name: `rejects lost native Date accessor provenance`,
        history: { constructed: constructions[0]!.name },
        law: `native Query receiving premise`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `native Query move receiver`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReceiverFact),
                    accessorRetained: false,
                  },
                }
              : entry,
          ),
      },
      {
        name: `rejects function key labeling without a function key call`,
        history: {
          constructed: constructions.find(({ name }) =>
            name.startsWith(`native Query function `),
          )!.name,
        },
        law: `native Query receiving premise`,
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `native Query move receiver`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as ReceiverFact),
                    functionKeyCalls: 0,
                  },
                }
              : entry,
          ),
      },
    ],
    timeout: 120_000,
  })
}
