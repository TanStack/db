// Native receiving support for the primary ordered-work startup histories.
// This file predicts no public rows. Its callback applies the family's shared
// independent judgment. Runtime/setup/cleanup errors retain their identities.
import { createCollection } from '../../src/collection/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { INDEX_RUNTIME } from '../../src/indexes/index-runtime.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { eq } from '../../src/query/builder/functions.js'
import { evaluateReferenceExpression } from '../reference-expression-oracle.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { createPrimitivePrefixObservation } from './ordered-primitive-prefix-observation.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'
import type { IndexRuntime } from '../../src/indexes/index-runtime.js'
import type { Row } from './ordered-work-support.js'
import type {
  NullishStartupFacts,
  NullishStartupJudge,
  NullishStartupPlan,
} from './ordered-nullish-startup-oracle.js'

let sequence = 0
function data(object: unknown, name: string): unknown {
  if (!object || typeof object !== `object`) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(object, name)
  if (descriptor && !(`value` in descriptor))
    throw new Error(`Startup recorder requires data slot ${name}`)
  return descriptor?.value
}
function pendingBoundary(loader: unknown) {
  const boundary = data(loader, `settledSourceBoundary`)
  const staged = data(loader, `stagedContinuation`)
  return {
    boundaryPresent: boundary !== undefined,
    boundaryNullish: boundary !== undefined && data(boundary, `rank`) == null,
    stagedBoundary: data(staged, `kind`) === `boundary`,
    stagedFinite: data(staged, `role`) === `finite`,
  }
}

export async function receiveNullishStartup(
  plan: NullishStartupPlan,
  observe: (cut: string, value: unknown) => void,
  judge: NullishStartupJudge,
): Promise<void> {
  const h = plan.history
  const id = `nullish-startup-${sequence++}`
  const backend = new Map<number, Row>(
    plan.initialRows.map((row) => [row.id, { ...row }]),
  )
  const installed = new Set<number>()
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
    value: Omit<
      NullishStartupFacts[`events`][number],
      `sequence` | `kind`
    > = {},
  ) => {
    const entry = { sequence: eventSequence++, kind, ...value }
    facts.events.push(entry)
    observe(`native startup event`, entry)
  }
  let target: unknown
  let loader: unknown
  let rootSync: Parameters<SyncConfig<Row, number>[`sync`]>[0] | undefined
  const primitive = createPrimitivePrefixObservation({
    target: () => target,
    count: (entry, phase) => observe(`native startup count`, { entry, phase }),
    write: (entry) => observe(`native startup write`, entry),
    starting: (entry) => observe(`native startup write entry`, entry),
  })

  // This provider evaluates the actual request IR and the complete actual
  // order. It never removes previously sent rows before applying a limit.
  // Null/undefined form one leading group; ordinary finite numeric terms
  // use their supplied direction. Ascending source keys resolve full ties.
  const select = (options: LoadSubsetOptions) => {
    const rows = [...backend.values()].filter(
      (row) =>
        (!options.where ||
          evaluateReferenceExpression(options.where, row) === true) &&
        (!options.cursor ||
          evaluateReferenceExpression(options.cursor.whereFrom, row) === true),
    )
    rows.sort((left, right) => {
      for (const clause of options.orderBy ?? []) {
        const a = evaluateReferenceExpression(clause.expression, left)
        const b = evaluateReferenceExpression(clause.expression, right)
        if (a == null || b == null) {
          if (a == null && b == null) continue
          const first = clause.compareOptions.nulls === `first`
          return a == null ? (first ? -1 : 1) : first ? 1 : -1
        }
        if (
          typeof a !== `number` ||
          typeof b !== `number` ||
          !Number.isFinite(a) ||
          !Number.isFinite(b)
        )
          throw new Error(
            `Startup provider received an unsupported order domain`,
          )
        const difference =
          clause.compareOptions.direction === `asc` ? a - b : b - a
        if (difference) return difference
      }
      return left.id - right.id
    })
    const offset = options.cursor ? 0 : (options.offset ?? 0)
    return rows.slice(
      offset,
      options.limit === undefined ? undefined : offset + options.limit,
    )
  }
  const cleanups: Array<string> = []
  const owned: Array<() => Promise<void>> = []
  const own = (name: string, action: () => unknown) =>
    owned.unshift(async () => {
      await action()
      cleanups.push(name)
    })
  own(`observer`, () => primitive.restore())
  try {
    await withHistoryCleanup(
      async () => {
        const source = createCollection<Row, number>({
          id: `${id}-root`,
          getKey: ({ id: key }) => key,
          syncMode: `on-demand`,
          defaultIndexType: BTreeIndex,
          sync: {
            sync(operations) {
              rootSync = operations
              operations.markReady()
              return {
                loadSubset(options) {
                  target ??= options.subscription
                  if (options.signal?.aborted)
                    throw new DOMException(
                      `Startup request aborted`,
                      `AbortError`,
                    )
                  const answer = select(options)
                  const order = options.orderBy?.map(
                    ({ expression, compareOptions }) => {
                      if (expression.type !== `ref`)
                        throw new Error(
                          `Startup provider requires source order refs`,
                        )
                      return {
                        path: [...expression.path],
                        direction: compareOptions.direction,
                      }
                    },
                  )
                  if (order) facts.receivedOrderTerms.push(order)
                  observe(`honest startup answer`, {
                    ordered: options.orderBy !== undefined,
                    cursor: options.cursor !== undefined,
                    limit: options.limit,
                    offset: options.offset,
                    order,
                    keys: answer.map((row) => row.id),
                    backend: [...backend.values()].map((row) => ({ ...row })),
                  })
                  const additions = answer.filter(
                    (row) => !installed.has(row.id),
                  )
                  let receipt: true | Promise<void> = true
                  if (additions.length) {
                    operations.begin()
                    for (const row of additions) {
                      installed.add(row.id)
                      operations.write({ type: `insert`, value: { ...row } })
                    }
                    receipt = operations.commit()
                  }
                  const applied = () => {
                    if (options.orderBy && !options.cursor)
                      event(`page-applied`, {
                        keys: answer.map((row) => row.id),
                        receipt: receipt === true ? `literal` : `promise`,
                      })
                    if (options.signal?.aborted)
                      throw new DOMException(
                        `Startup request aborted after application`,
                        `AbortError`,
                      )
                  }
                  let result: true | Promise<void>
                  if (receipt === true) {
                    applied()
                    result = h.reply === `literal` ? true : Promise.resolve()
                  } else result = receipt.then(applied)
                  facts.adapterResults.push({
                    ordered: options.orderBy !== undefined,
                    cursor: options.cursor !== undefined,
                    result: result === true ? `literal` : `promise`,
                  })
                  return result
                },
                unloadSubset() {},
              }
            },
          },
        })
        own(`root Collection`, () => source.cleanup())
        const index = source.createIndex((row) => row.rank, {
          indexType: BTreeIndex,
          options: {
            compareOptions: {
              direction: h.physicalDirection,
              nulls: `first`,
              stringSort: `locale`,
            },
          },
        })
        facts.physicalDirectionMatched = index.matchesDirection(
          h.physicalDirection,
        )
        facts.physicalOptionsMatched = index.matchesCompareOptions({
          direction: h.physicalDirection,
          nulls: `first`,
          stringSort: `locale`,
        })
        const runtimeDescriptor = Object.getOwnPropertyDescriptor(
          index,
          INDEX_RUNTIME,
        )
        const runtime = index[INDEX_RUNTIME]
        const range = index.rangeQuery
        const reversedRange = index.rangeQueryReversed
        own(`native runtime and ranges`, () => {
          index.rangeQuery = range
          index.rangeQueryReversed = reversedRange
          if (runtimeDescriptor)
            Object.defineProperty(index, INDEX_RUNTIME, runtimeDescriptor)
          else Reflect.deleteProperty(index, INDEX_RUNTIME)
        })
        const PrimitiveLoader = primitive.wrap(runtime.OrderedSourceLoader)
        const ObservedLoader: IndexRuntime[`OrderedSourceLoader`] = class extends PrimitiveLoader {
          constructor(...args: ConstructorParameters<typeof PrimitiveLoader>) {
            super(...args)
            loader = this
          }
        }
        Object.defineProperty(index, INDEX_RUNTIME, {
          configurable: true,
          value: { ...runtime, OrderedSourceLoader: ObservedLoader },
        })
        index.rangeQuery = function (options) {
          primitive.range(options)
          return range.call(this, options)
        }
        index.rangeQueryReversed = function (options) {
          primitive.range(options)
          return reversedRange.call(this, options)
        }
        const sibling = createCollection<{ id: number; rowId: number }, number>(
          {
            id: `${id}-sibling`,
            getKey: (row) => row.id,
            defaultIndexType: BTreeIndex,
            sync: {
              sync(operations) {
                event(`sibling-start`)
                facts.beforeSibling = pendingBoundary(loader)
                if (!rootSync)
                  throw new Error(
                    `Startup receiving setup has no root sync controls`,
                  )
                backend.set(plan.liveRow.id, { ...plan.liveRow })
                rootSync.begin()
                rootSync.write({ type: `insert`, value: { ...plan.liveRow } })
                installed.add(plan.liveRow.id)
                const receipt = rootSync.commit()
                const applied = () => {
                  facts.afterSibling = pendingBoundary(loader)
                  event(`live-write-applied`, {
                    keys: [plan.liveRow.id],
                    receipt: receipt === true ? `literal` : `promise`,
                  })
                }
                if (receipt === true) applied()
                else {
                  // Keep the original application Promise in named cleanup.
                  // A rejected receipt must remain an error, not turn into a
                  // missing receiving fact or move the compared public cut.
                  const application = receipt.then(applied)
                  own(`live write application`, () => application)
                  // Cleanup rethrows the original rejection. This handler
                  // prevents an earlier unhandled rejection without sending
                  // an arbitrary error object through the data recorder.
                  void application.catch(() => undefined)
                }
                operations.markReady()
              },
            },
          },
        )
        own(`sibling Collection`, () => sibling.cleanup())
        const live = createLiveQueryCollection((q) => {
          const leading = q
            .from({ row: source })
            .leftJoin({ sibling }, ({ row, sibling: child }) =>
              eq(row.id, child.rowId),
            )
            .orderBy(({ row }) => row.rank, {
              direction: h.direction,
              nulls: `first`,
            })
          const ordered =
            h.terms === 2
              ? leading.orderBy(({ row }) => row.id, `asc`)
              : leading
          return ordered
            .limit(h.initialWidth)
            .select(({ row }) => ({ id: row.id, rank: row.rank }))
        })
        own(`live Collection`, () => live.cleanup())
        primitive.step(0, `preload`)
        await live.preload()
        event(`preload-fulfilled`)
        const initial = [...live.values()].map((row) => row.id)
        observe(`initial public rows`, initial)
        judge(`initial public rows`, initial)
        const subscription = live.subscribeChanges(() =>
          observe(
            `move publication`,
            [...live.values()].map((row) => row.id),
          ),
        )
        own(`subscription`, () => subscription.unsubscribe())
        primitive.step(1, `setWindow`)
        event(`move-entered`)
        await live.utils.setWindow({ offset: 0, limit: plan.movedCase.limit })
        event(`move-fulfilled`)
        const moved = [...live.values()].map((row) => row.id)
        observe(`completed public rows`, moved)
        judge(`completed public rows`, moved)
      },
      () => owned,
    )
  } finally {
    facts.countEntries = primitive.snapshot(target).entries
    observe(`nullish startup receiving facts`, facts)
    observe(`startup named cleanup completions`, cleanups)
  }
}
