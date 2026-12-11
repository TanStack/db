/**
 * Warm Query receiving path for the primary nullish startup window law.
 * The shared owner supplies every history, fixture plan and public judgment.
 * A genuine exact limited Query fetch applies first. Its direct subscription
 * remains active, so the main live query can acquire that same Query and
 * actually receive literal true before its eager sibling writes a root row.
 *
 * Warmth is a receiving premise, not supplied cache truth: no initialData,
 * setQueryData, full-source warming or substituted load result is used. Actual
 * Query demand identity, bounded provider answers, applied load settlement,
 * installed rows and function-key calls qualify the fixture before judgment.
 * A missing premise throws a setup error; it cannot become a product RED.
 *
 * All production objects and IR come from one built @tanstack/db copy. Exact
 * native runtime reflection passively identifies the loader and its optional
 * boundary/staged data slots through the committed build-name map. It never
 * calls an extractor/getter/comparator or chooses another runtime property.
 * These slots and an empty count journal impose no count/strategy/Work law.
 * The synchronous public source change event proves the sibling write applied;
 * writeInsert's acceptance Promise is kept separately and joined in cleanup.
 *
 * Limits: actual warm+literal startup, numeric/nullish values, one native eager
 * LEFT-joined source, static/function Query keys and one completed widening
 * move. Both authored sort-term forms and finite live-key companions use the
 * same primary judgment. Cold Query Promise controls are separate ordinary
 * evidence; they do not establish page application before sibling startup.
 */
import { QueryClient } from '@tanstack/query-core'
import {
  BTreeIndex,
  BaseIndex,
  IR,
  createCollection,
  createLiveQueryCollection,
  eq,
  getLoadSubsetDemandKey,
} from '@tanstack/db'
import { queryCollectionOptions } from '../src/query'
import memberNameMap from '../../db/mangle-cache.json'
import { evaluateReferenceExpression } from '../../db/tests/reference-expression-oracle.js'
import { withHistoryCleanup } from '../../db/tests/optimistic-history-oracle.js'
import type { QueryKey } from '@tanstack/query-core'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { IndexRuntime } from '../../db/src/indexes/index-runtime.js'
import type { Row } from '../../db/tests/query/ordered-work-support.js'
import type {
  NullishStartupFacts,
  NullishStartupJudge,
  NullishStartupPlan,
} from '../../db/tests/query/ordered-nullish-startup-oracle.js'

const memberNames: Readonly<Record<string, string | undefined>> = memberNameMap
let sequence = 0
function data(object: unknown, name: string | undefined): unknown {
  if (!object || typeof object !== `object` || name === undefined)
    return undefined
  const descriptor = Object.getOwnPropertyDescriptor(object, name)
  if (descriptor && !(`value` in descriptor))
    throw new Error(`Query startup recorder requires data slot ${name}`)
  return descriptor?.value
}
function boundary(loader: unknown) {
  const value = data(loader, memberNames.settledSourceBoundary)
  const staged = data(loader, memberNames.stagedContinuation)
  return {
    boundaryPresent: value !== undefined,
    boundaryNullish: value !== undefined && data(value, `rank`) == null,
    stagedBoundary: data(staged, `kind`) === `boundary`,
    stagedFinite: data(staged, `role`) === `finite`,
  }
}

export async function receiveNativeNullishStartup(
  keyMode: `static` | `function`,
  plan: NullishStartupPlan,
  observe: (cut: string, value: unknown) => void,
  judge: NullishStartupJudge,
): Promise<void> {
  const h = plan.history
  if (h.reply !== `literal`)
    throw new Error(
      `Native warm startup requires the shared literal-reply history subset`,
    )
  const backend = new Map<number, Row>(
    plan.initialRows.map((row) => [row.id, { ...row }]),
  )
  const facts: NullishStartupFacts = {
    events: [],
    receivedOrderTerms: [],
    physicalDirectionMatched: false,
    physicalOptionsMatched: false,
    countEntries: [],
    adapterResults: [],
  }
  let eventSequence = 0
  const event = (
    kind: NullishStartupFacts[`events`][number][`kind`],
    extra: Omit<
      NullishStartupFacts[`events`][number],
      `sequence` | `kind`
    > = {},
  ) => {
    const value = { sequence: eventSequence++, kind, ...extra }
    facts.events.push(value)
    observe(`native startup event`, value)
  }
  let phase: `warm` | `startup` | `move` | `cleanup` = `warm`
  let functionKeyCalls = 0
  let warmDemand: ReturnType<typeof getLoadSubsetDemandKey>
  let targetDemand: ReturnType<typeof getLoadSubsetDemandKey>
  let warmApplied = false
  let target: unknown
  let loader: unknown
  let firstTargetResult: `literal` | `promise` | undefined
  const warmAnswers: Array<{
    demand: ReturnType<typeof getLoadSubsetDemandKey>
    keys: Array<number>
    bounded: boolean
  }> = []
  const cleanups: Array<string> = []
  const owned: Array<() => Promise<void>> = []
  const own = (name: string, action: () => unknown) =>
    owned.unshift(async () => {
      await action()
      cleanups.push(name)
    })
  const provenance = () => ({
    keyMode,
    functionKeyCalls,
    warmApplied,
    warmDemand,
    targetDemand,
    exactDemand: warmDemand !== undefined && warmDemand === targetDemand,
    firstTargetResult,
    warmAnswers: warmAnswers.map((answer) => ({
      ...answer,
      keys: [...answer.keys],
    })),
  })

  // The controlled provider interprets the full actual request and its order.
  // It neither removes already-installed rows nor uses loader state as truth.
  const answer = (request: LoadSubsetOptions): Array<Row> => {
    const rows = [...backend.values()].filter(
      (row) =>
        (!request.where ||
          evaluateReferenceExpression(request.where, row) === true) &&
        (!request.cursor ||
          evaluateReferenceExpression(request.cursor.whereFrom, row) === true),
    )
    rows.sort((left, right) => {
      for (const term of request.orderBy ?? []) {
        const a = evaluateReferenceExpression(term.expression, left)
        const b = evaluateReferenceExpression(term.expression, right)
        if (a == null || b == null) {
          if (a == null && b == null) continue
          const first = term.compareOptions.nulls === `first`
          return a == null ? (first ? -1 : 1) : first ? 1 : -1
        }
        if (
          typeof a !== `number` ||
          typeof b !== `number` ||
          !Number.isFinite(a) ||
          !Number.isFinite(b)
        )
          throw new Error(
            `Native startup provider received unsupported order values`,
          )
        const difference =
          term.compareOptions.direction === `asc` ? a - b : b - a
        if (difference) return difference
      }
      return left.id - right.id
    })
    const offset = request.cursor ? 0 : (request.offset ?? 0)
    return rows
      .slice(
        offset,
        request.limit === undefined ? undefined : offset + request.limit,
      )
      .map((row) => ({ ...row }))
  }

  try {
    await withHistoryCleanup(
      async () => {
        const client = new QueryClient({
          defaultOptions: {
            queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
          },
        })
        own(`QueryClient`, () => client.clear())
        const id = `native-warm-nullish-startup-${sequence++}`
        const options = queryCollectionOptions<Row, unknown, QueryKey, number>({
          id,
          getKey: (row) => row.id,
          queryClient: client,
          queryKey:
            keyMode === `static`
              ? [id]
              : (request) => {
                  functionKeyCalls++
                  const demand = getLoadSubsetDemandKey(request)
                  return demand === undefined ? [id] : [id, demand]
                },
          queryFn: ({ meta }) => {
            const request = meta!.loadSubsetOptions!
            const rows = answer(request)
            const demand = getLoadSubsetDemandKey(request)
            if (phase === `warm`)
              warmAnswers.push({
                demand,
                keys: rows.map((row) => row.id),
                bounded:
                  !!request.orderBy &&
                  !request.cursor &&
                  request.limit === h.initialWidth,
              })
            observe(`honest native startup answer`, {
              phase,
              demand,
              keys: rows.map((row) => row.id),
              ordered: !!request.orderBy,
              cursor: !!request.cursor,
              limit: request.limit,
              offset: request.offset,
              order: request.orderBy?.map((term) => ({
                path:
                  term.expression.type === `ref`
                    ? [...term.expression.path]
                    : term.expression.type,
                ...term.compareOptions,
              })),
              backend: [...backend.values()].map((row) => ({ ...row })),
            })
            return rows
          },
          syncMode: `on-demand`,
          autoIndex: `eager`,
          defaultIndexType: BTreeIndex,
          defaultStringCollation: { stringSort: `lexical` },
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
                throw new Error(
                  `Native warm startup has no Query subset adapter`,
                )
              const load = adapter.loadSubset
              return {
                ...adapter,
                loadSubset(request: LoadSubsetOptions) {
                  const result = load.call(adapter, request)
                  if (request.subscription === target) {
                    const order = request.orderBy?.map((term) => {
                      if (term.expression.type !== `ref`)
                        throw new Error(
                          `Native startup requires actual source order refs`,
                        )
                      return {
                        path: [...term.expression.path],
                        direction: term.compareOptions.direction,
                      }
                    })
                    if (order) facts.receivedOrderTerms.push(order)
                    facts.adapterResults.push({
                      ordered: !!request.orderBy,
                      cursor: !!request.cursor,
                      result: result === true ? `literal` : `promise`,
                    })
                    if (
                      firstTargetResult === undefined &&
                      request.orderBy &&
                      !request.cursor
                    ) {
                      firstTargetResult =
                        result === true ? `literal` : `promise`
                      targetDemand = getLoadSubsetDemandKey(request)
                    }
                  }
                  observe(`native Query startup load result`, {
                    phase,
                    target: request.subscription === target,
                    demand: getLoadSubsetDemandKey(request),
                    ordered: !!request.orderBy,
                    cursor: !!request.cursor,
                    result: result === true ? `literal` : `promise`,
                  })
                  return result
                },
              }
            },
          },
        })
        own(`native Query source`, () => source.cleanup())
        const index = source.createIndex((row) => row.rank, {
          indexType: BTreeIndex,
          options: {
            compareOptions: {
              direction: h.physicalDirection,
              nulls: `first`,
              stringSort: `lexical`,
            },
          },
        })
        facts.physicalDirectionMatched = index.matchesDirection(
          h.physicalDirection,
        )
        facts.physicalOptionsMatched = index.matchesCompareOptions({
          direction: h.physicalDirection,
          nulls: `first`,
          stringSort: `lexical`,
        })
        const symbols = Object.getOwnPropertySymbols(
          BaseIndex.prototype,
        ).filter((symbol) => symbol.description === `tanstack_db_index_runtime`)
        if (symbols.length !== 1 || index.constructor !== BTreeIndex)
          throw new Error(
            `Native startup requires the exact built BTreeIndex runtime`,
          )
        const symbol = symbols[0]!
        const descriptor = Object.getOwnPropertyDescriptor(
          BaseIndex.prototype,
          symbol,
        )
        if (typeof descriptor?.get !== `function`)
          throw new Error(
            `Native startup requires the exact BaseIndex runtime getter`,
          )
        const runtime = Reflect.apply(descriptor.get, index, []) as IndexRuntime
        if (Reflect.get(index, symbol) !== runtime)
          throw new Error(`Native startup index lost its built runtime`)
        const previous = Object.getOwnPropertyDescriptor(index, symbol)
        own(`native index runtime`, () => {
          if (previous) Object.defineProperty(index, symbol, previous)
          else Reflect.deleteProperty(index, symbol)
        })
        const ObservedLoader: IndexRuntime[`OrderedSourceLoader`] = class
          extends runtime.OrderedSourceLoader
        {
          constructor(
            ...args: ConstructorParameters<typeof runtime.OrderedSourceLoader>
          ) {
            super(...args)
            loader = this
            target = args[1]
          }
        }
        Object.defineProperty(index, symbol, {
          configurable: true,
          value: { ...runtime, OrderedSourceLoader: ObservedLoader },
        })
        const changes = source.subscribeChanges(
          (messages) => {
            if (phase !== `startup`) return
            if (
              messages.some(
                (message) =>
                  message.type !== `delete` && message.key === plan.liveRow.id,
              )
            )
              event(`live-write-applied`, { keys: [plan.liveRow.id] })
          },
          { includeInitialState: false },
        )
        own(`source application observer`, () => changes.unsubscribe())

        // Match the compiler's complete resolved comparison fields, including
        // own undefined locale fields. Omitted and zero offsets already share
        // semantic demand identity. No observed request is rewritten.
        const comparison = {
          direction: h.direction,
          nulls: `first` as const,
          stringSort: `lexical` as const,
          locale: undefined,
          localeOptions: undefined,
        }
        const orderBy = [
          { expression: new IR.PropRef([`rank`]), compareOptions: comparison },
          ...(h.terms === 2
            ? [
                {
                  expression: new IR.PropRef([`id`]),
                  compareOptions: { ...comparison, direction: `asc` as const },
                },
              ]
            : []),
        ]
        const warm = source.subscribeChanges(() => {}, {
          includeInitialState: false,
        })
        own(`warm exact subscription`, () => warm.unsubscribe())
        let warmResult: true | Promise<void> | undefined
        warm.requestSnapshot({
          orderBy,
          limit: h.initialWidth,
          onLoadSubsetResult: (result, request) => {
            warmResult = result
            warmDemand = getLoadSubsetDemandKey(request)
          },
        })
        if (warmResult === undefined)
          throw new Error(
            `Native startup warm acquisition did not report its original result`,
          )
        if (warmResult !== true) await warmResult
        const lastWarmAnswer = warmAnswers.at(-1)
        if (
          !lastWarmAnswer ||
          !warmAnswers.every(
            (value) => value.bounded && value.demand === warmDemand,
          ) ||
          lastWarmAnswer.keys.length !== h.initialWidth ||
          !lastWarmAnswer.keys.every((key) => source.base.has(key)) ||
          source.base.size !== h.initialWidth ||
          warmDemand === undefined ||
          (keyMode === `static`
            ? functionKeyCalls !== 0
            : functionKeyCalls === 0)
        )
          throw new Error(
            `Native startup did not establish its exact applied bounded Query page`,
          )
        warmApplied = true
        event(`page-applied`, { keys: [...lastWarmAnswer.keys] })
        phase = `startup`
        const siblingWrite = { applied: false }
        const sibling = createCollection<{ id: number; rowId: number }, number>(
          {
            id: `${id}-sibling`,
            getKey: (row) => row.id,
            defaultIndexType: BTreeIndex,
            sync: {
              sync(operations) {
                event(`sibling-start`)
                facts.beforeSibling = boundary(loader)
                backend.set(plan.liveRow.id, { ...plan.liveRow })
                const completion = source.utils.writeInsert({ ...plan.liveRow })
                own(`public writeInsert completion`, () => completion)
                void completion.catch(() => undefined)
                siblingWrite.applied = source.base.has(plan.liveRow.id)
                facts.afterSibling = boundary(loader)
                operations.markReady()
              },
            },
          },
        )
        own(`eager sibling`, () => sibling.cleanup())
        const live = createLiveQueryCollection((q) => {
          const leading = q
            .from({ row: source })
            .leftJoin({ sibling }, ({ row, sibling: child }) =>
              eq(row.id, child.rowId),
            )
            .orderBy(({ row }) => row.rank, {
              direction: h.direction,
              nulls: `first`,
              stringSort: `lexical`,
            })
          const ordered =
            h.terms === 2
              ? leading.orderBy(({ row }) => row.id, {
                  direction: `asc`,
                  nulls: `first`,
                  stringSort: `lexical`,
                })
              : leading
          return ordered
            .limit(h.initialWidth)
            .select(({ row }) => ({ id: row.id, rank: row.rank }))
        })
        own(`live Collection`, () => live.cleanup())
        await live.preload()
        event(`preload-fulfilled`)
        observe(`native Query startup provenance`, provenance())
        if (
          !siblingWrite.applied ||
          warmDemand !== targetDemand ||
          firstTargetResult !== `literal`
        )
          throw new Error(
            `Native startup missed its warm exact-demand literal/application premise`,
          )
        const initial = live.toArray.map((row) => row.id)
        observe(`initial public rows`, initial)
        judge(`initial public rows`, initial)
        const publication = live.subscribeChanges(() =>
          observe(
            `move publication`,
            live.toArray.map((row) => row.id),
          ),
        )
        own(`move publication observer`, () => publication.unsubscribe())
        phase = `move`
        event(`move-entered`)
        await live.utils.setWindow({ offset: 0, limit: plan.movedCase.limit })
        event(`move-fulfilled`)
        const moved = live.toArray.map((row) => row.id)
        observe(`completed public rows`, moved)
        judge(`completed public rows`, moved)
      },
      () => {
        phase = `cleanup`
        return owned
      },
    )
  } finally {
    observe(`native Query startup provenance`, provenance())
    observe(`nullish startup receiving facts`, facts)
    observe(`startup named cleanup completions`, cleanups)
  }
}
