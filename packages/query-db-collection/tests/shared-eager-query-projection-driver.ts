/**
 * Native receiving driver for the shared eager-source judgment. One Query
 * document exposes numeric and BigInt row arrays. A real on-demand peer reads
 * the numeric array; the eager Collection extracts the BigInt array. The
 * provider interprets the peer's actual finite request before returning it.
 *
 * External fetches retain or omit that peer's immutable metadata. A commit
 * receipt containing the delivery's title establishes application, followed by
 * four native timer turns. Public rows never supply the wait predicate. The
 * SQLite path uses its actual driver and managed persistence capability; the
 * ordinary path is a control. No report count is an expected result.
 */
import { QueryClient, hashKey } from '@tanstack/query-core'
import { IR, createCollection, getLoadSubsetDemandKey } from '@tanstack/db'
import { persistedCollectionOptions } from '../../db-sqlite-persistence-core/src'
import { createNodeSQLitePersistence } from '../../node-db-sqlite-persistence/src'
import { BetterSqlite3SQLiteDriver } from '../../node-db-sqlite-persistence/src/node-driver'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { queryCollectionOptions } from '../src/query'
import type { LoadSubsetOptions } from '@tanstack/db'
import type { QueryKey } from '@tanstack/query-core'
import type {
  ConformanceRow,
  EagerLiveSourceFixture,
  EagerLiveSourceHistory,
  ObservedCollection,
} from '../../db-adapter-conformance/src'

export type SharedEagerProjectionHistory = {
  storage: 'ordinary' | 'sqlite'
  metadata: 'preserved' | 'omitted'
  firstId: number
  values: Array<number>
  addend: number
  direction: 'asc' | 'desc'
  shifts: Array<number>
}
export type ProjectionFault = 'none' | 'number-projection' | 'detached-warning'
type NumericRow = Omit<ConformanceRow, 'value'> & { value: number }
type Document = {
  numericRows: Array<NumericRow>
  bigintRows: Array<ConformanceRow>
}
type Captured = {
  key: QueryKey
  options: LoadSubsetOptions
  demand: string | undefined
}
const copy = (rows: ReadonlyArray<ConformanceRow>) =>
  rows.map((row) => ({ ...row }))

export function sharedEagerProjectionSnapshots(
  h: SharedEagerProjectionHistory,
): EagerLiveSourceHistory {
  return [0, ...h.shifts].map((shift, delivery) => ({
    kind: 'snapshot' as const,
    rows: h.values.map((value, index) => ({
      id: h.firstId + index,
      title: `delivery-${delivery}-row-${index}`,
      value: BigInt(value + (index === h.values.length - 1 ? shift : 0)),
    })),
  }))
}

async function turns(count = 4) {
  for (let turn = 0; turn < count; turn++)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
}
async function until(premise: () => boolean, name: string) {
  for (let turn = 0; turn < 200; turn++) {
    if (premise()) return
    await turns(1)
  }
  throw new Error(`Shared eager receiving premise not observed: ${name}`)
}
function pending<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

// This provider grammar has only add(ref,value) with finite numeric leaves.
// Its arithmetic is number addition, independent of the production evaluator.
function numericExpression(
  expression: IR.BasicExpression,
  row: NumericRow,
): number {
  if (expression.type === 'ref' && expression.path.join('.') === 'value')
    return row.value
  if (expression.type === 'val' && typeof expression.value === 'number')
    return expression.value
  if (
    expression.type === 'func' &&
    expression.name === 'add' &&
    expression.args.length === 2
  )
    return (
      numericExpression(expression.args[0]!, row) +
      numericExpression(expression.args[1]!, row)
    )
  throw new Error('The shared-document peer supports numeric addition only')
}
function answerPeerDemand(
  rows: ReadonlyArray<NumericRow>,
  options: LoadSubsetOptions,
): Array<NumericRow> {
  if (
    options.where !== undefined ||
    options.cursor !== undefined ||
    (options.offset ?? 0) !== 0 ||
    options.orderBy?.length !== 1 ||
    options.limit !== rows.length
  )
    throw new Error(
      'The shared-document peer requires its complete finite request',
    )
  const term = options.orderBy[0]!
  return rows
    .map((row) => ({ ...row }))
    .sort((a, b) => {
      const left = numericExpression(term.expression, a)
      const right = numericExpression(term.expression, b)
      if (!Number.isFinite(left) || !Number.isFinite(right))
        throw new Error('The shared-document peer requires finite numbers')
      return term.compareOptions.direction === 'asc'
        ? left - right
        : right - left
    })
    .slice(0, options.limit)
}
function documentFor(
  rows: ReadonlyArray<ConformanceRow>,
  options: LoadSubsetOptions,
): Document {
  const numericRows = rows.map((row) => {
    if (typeof row.value !== 'bigint')
      throw new Error('The eager receiving grammar supplies BigInt values')
    return { ...row, value: Number(row.value) }
  })
  return {
    numericRows: answerPeerDemand(numericRows, options),
    bigintRows: copy(rows),
  }
}
async function captureNumericPeer(
  client: QueryClient,
  id: string,
  h: SharedEagerProjectionHistory,
  initial: ReadonlyArray<ConformanceRow>,
): Promise<Captured> {
  let captured: Captured | undefined
  let load: true | Promise<void> | undefined
  const peer = createCollection(
    queryCollectionOptions({
      id: `${id}-peer`,
      queryClient: client,
      queryKey: (options: LoadSubsetOptions): QueryKey => {
        const demand = getLoadSubsetDemandKey(options)
        return demand === undefined ? [id] : [id, demand]
      },
      syncMode: 'on-demand',
      getKey: (row: NumericRow) => row.id,
      select: (document: Document) => document.numericRows,
      queryFn: (context) => {
        const options = context.meta?.loadSubsetOptions
        if (!options)
          throw new Error('The numeric peer received no request data')
        captured = {
          key: context.queryKey,
          options,
          demand: getLoadSubsetDemandKey(options),
        }
        return Promise.resolve(documentFor(initial, options))
      },
    }),
  )
  const subscription = peer.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  const result = await withOracleCleanup(async () => {
    peer.startSyncImmediate()
    subscription.requestSnapshot({
      orderBy: [
        {
          expression: new IR.Func('add', [
            new IR.PropRef(['value']),
            new IR.Value(h.addend),
          ]),
          compareOptions: {
            direction: h.direction,
            nulls: 'last',
            stringSort: 'lexical',
          },
        },
      ],
      limit: initial.length,
      onLoadSubsetResult: (subsetResult) => {
        load = subsetResult
      },
    })
    if (load === undefined)
      throw new Error('The numeric peer did not report its snapshot result')
    await load
    if (
      captured === undefined ||
      captured.options.orderBy?.[0]?.expression.type !== 'func' ||
      captured.options.orderBy[0].expression.name !== 'add'
    )
      throw new Error('The actual numeric addition request was not captured')
    return captured
  }, [() => subscription.unsubscribe(), () => peer.cleanup()])
  // The shared eager initial gate must await the model's first delivery rather
  // than being answered by the retired peer's cached success.
  client.removeQueries({ queryKey: [id] })
  return result
}

export async function createSharedEagerProjectionFixture(
  h: SharedEagerProjectionHistory,
  id: string,
  enter: (state: string) => void,
  fault: ProjectionFault = 'none',
): Promise<EagerLiveSourceFixture> {
  const initial = sharedEagerProjectionSnapshots(h)[0]!
  if (initial.kind !== 'snapshot') throw new Error('Missing initial snapshot')
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  let database: BetterSqlite3SQLiteDriver | undefined
  let collection: ObservedCollection | undefined
  let stopCache: (() => void) | undefined
  try {
    const captured = await captureNumericPeer(client, id, h, initial.rows)
    database =
      h.storage === 'sqlite'
        ? new BetterSqlite3SQLiteDriver({ filename: ':memory:' })
        : undefined
    const persistence = database
      ? createNodeSQLitePersistence({
          database: database.getDatabase(),
        }).resolvePersistenceForCollection!({
          collectionId: id,
          mode: 'sync-present',
        })
      : undefined
    const resources: Array<{ releases: number }> = []
    const observers = new Map<object, { releases: number }>()
    const hash = hashKey(captured.key)
    stopCache = client.getQueryCache().subscribe((event) => {
      if (event.query.queryHash !== hash) return
      if (event.type === 'observerAdded' && !observers.has(event.observer)) {
        const resource = { releases: 0 }
        observers.set(event.observer, resource)
        resources.push(resource)
      }
      if (event.type === 'observerRemoved') {
        const resource = observers.get(event.observer)
        if (!resource)
          throw new Error('An unobserved Query observer was removed')
        resource.releases++
      }
    })
    const first = pending<Document>()
    const base = queryCollectionOptions({
      id,
      queryKey: captured.key,
      queryClient: client,
      syncMode: 'eager',
      getKey: (row: ConformanceRow) => row.id,
      select: (document: Document) =>
        fault === 'number-projection'
          ? document.bigintRows.map((row) => ({
              ...row,
              value: Number(row.value),
            }))
          : document.bigintRows,
      queryFn: () => first.promise,
    })
    const startSync = base.sync.sync
    const commits: Array<{ titles: Array<string>; done: Promise<void> }> = []
    let persistenceCapability = false
    const options = {
      ...base,
      sync: {
        ...base.sync,
        sync: (params: Parameters<typeof startSync>[0]) => {
          persistenceCapability = params.metadata?.persistence != null
          let titles: Array<string> = []
          return startSync({
            ...params,
            begin: (beginOptions) => {
              titles = []
              return params.begin(beginOptions)
            },
            write: (message) => {
              if ('value' in message && typeof message.value.title === 'string')
                titles.push(message.value.title)
              return params.write(message)
            },
            commit: (signal?: AbortSignal) => {
              const receipt = params.commit(signal)
              const done = Promise.resolve(
                receipt === true ? undefined : receipt,
              )
              void done.catch(() => undefined)
              commits.push({ titles: [...titles], done })
              return receipt
            },
          })
        },
      },
    }
    collection = persistence
      ? createCollection(
          persistedCollectionOptions({ ...options, persistence }),
        )
      : createCollection(options)
    let deliveries = 0
    let closed = false
    return {
      collection,
      provider: {
        releases: () => resources.map((resource) => resource.releases),
        deliverSnapshot: async (rows) => {
          const document = documentFor(rows, captured.options)
          let received: unknown
          if (deliveries++ === 0) first.resolve(document)
          else {
            await client.fetchQuery({
              queryKey: captured.key,
              staleTime: 0,
              retry: false,
              meta:
                h.metadata === 'preserved'
                  ? { loadSubsetOptions: captured.options }
                  : undefined,
              queryFn: (context) => {
                received = context.meta?.loadSubsetOptions
                return Promise.resolve(document)
              },
            })
            if (fault === 'detached-warning')
              console.warn('calibrated detached eager projection warning')
          }
          const title = rows[0]!.title
          await until(
            () => commits.some((commit) => commit.titles.includes(title)),
            'the native commit for the complete delivery',
          )
          await [...commits]
            .reverse()
            .find((commit) => commit.titles.includes(title))!.done
          await turns()
          if (deliveries > 1) {
            if (
              (h.metadata === 'preserved' && received !== captured.options) ||
              (h.metadata === 'omitted' && received !== undefined) ||
              getLoadSubsetDemandKey(captured.options) !== captured.demand ||
              persistenceCapability !== (h.storage === 'sqlite')
            )
              throw new Error('The shared eager receiving premises changed')
            enter(
              `${h.storage} eager projection with ${h.metadata} peer metadata`,
            )
          }
        },
        deliverChanges: () => {
          throw new Error(
            'Change batches are outside this complete-result grammar',
          )
        },
        fail: () => {
          throw new Error(
            'Provider failures are outside this successful grammar',
          )
        },
      },
      settle: turns,
      dispose: () => {
        if (closed) return
        closed = true
        stopCache?.()
        client.clear()
        database?.close()
      },
    }
  } catch (error) {
    return withOracleCleanup(() => {
      throw error
    }, [
      () => collection?.cleanup(),
      () => client.clear(),
      () => stopCache?.(),
      () => database?.close(),
    ])
  }
}
