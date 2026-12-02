import {
  IR,
  createCollection,
  createLiveQueryCollection,
  createTransaction,
  eq,
  whenSyncAccepted,
} from '@tanstack/db'
import { QueryClient } from '@tanstack/query-core'
import { createDeferred } from '../../db/src/deferred.js'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup.js'
import { queryCollectionOptions } from '../src/query.js'
import {
  encodeLeaseRows,
  leaseProgram,
  leaseProviderRows,
} from './full-source-lease-history-oracle.js'
import type { LoadSubsetOptions, SyncAppliedReceipt } from '@tanstack/db'
import type {
  Lease,
  LeaseHistory,
  LeaseRow,
  Scope,
} from './full-source-lease-history-oracle.js'
import type { LeaseCut } from './full-source-lease-oracle.js'
import type {
  HeldFullFact,
  HeldFullHistory,
} from './full-source-application-oracle.js'

type RecordFact = (checkpoint: string, value: unknown) => void
type Outcome = { outcome: NonNullable<LeaseCut['outcome']>; error?: string }
type RowKeys = ReturnType<typeof encodeLeaseRows>

const filter = new IR.Func<boolean>('eq', [
  new IR.PropRef(['group']),
  new IR.Value('a'),
])
const exact: LoadSubsetOptions = { where: filter }
const forced: LoadSubsetOptions = { ...exact, refetch: true }

const createClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
    },
  })

const hostTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const errorKind = (error: unknown) =>
  error instanceof Error ? error.name : typeof error

/** A synchronous throw is captured at the acquisition boundary, separately
 * from a rejected receipt. A misrouted load can then fail the named judgment.
 */
function observeOutcome(operation: () => unknown) {
  const fact: Outcome = { outcome: 'pending' }
  const rejected = (error: unknown) => {
    fact.outcome = 'rejected'
    fact.error = errorKind(error)
  }
  let done: Promise<void>
  try {
    const result = operation()
    if (result === true) {
      fact.outcome = 'fulfilled'
      done = Promise.resolve()
    } else {
      done = Promise.resolve(result).then(() => {
        fact.outcome = 'fulfilled'
      }, rejected)
    }
  } catch (error) {
    fact.outcome = 'threw'
    fact.error = errorKind(error)
    done = Promise.resolve()
  }
  return { fact, done }
}

/** The browser-safe receiving path uses real live queries for ordinary demand
 * and the sync adapter boundary for forced loads and foreign Query listeners.
 */
export async function driveFullSourceLease(
  history: LeaseHistory,
  observe: RecordFact,
) {
  const id = 'full-source-lease'
  const client = createClient()
  const { keyMode, foreignListener, steps } = leaseProgram(history)
  const work: LeaseCut['work'] = []
  let refreshed = false
  let unsubscribeListener: (() => void) | undefined
  let listener = false
  const stopCache = foreignListener
    ? client.getQueryCache().subscribe((event) => {
        if (
          event.type !== 'observerAdded' ||
          event.query.queryKey.length !== 1 ||
          unsubscribeListener
        )
          return
        unsubscribeListener = event.observer.subscribe(() => {})
        listener = true
      })
    : undefined
  const source = createCollection(
    queryCollectionOptions<LeaseRow>({
      id,
      queryClient: client,
      queryKey:
        keyMode === 'function'
          ? (request) => (request.where ? [id, 'authored'] : [id])
          : [id],
      startSync: true,
      syncMode: 'on-demand',
      getKey: ({ id: key }) => key,
      queryFn: ({ meta, queryKey }) => {
        const request = meta?.loadSubsetOptions
        const signal = request?.signal
        signal?.throwIfAborted()
        const scope = request?.where ? 'exact' : 'full'
        work.push({
          scope,
          identity:
            queryKey.length === 1
              ? 'base'
              : queryKey[1] === 'authored'
                ? 'authored'
                : 'derived',
        })
        return Promise.resolve(
          leaseProviderRows(history.value, refreshed).filter(
            (row) => scope === 'full' || row.group === 'a',
          ),
        )
      },
    }),
  )
  const liveView = (scope: Scope) =>
    scope === 'full'
      ? createLiveQueryCollection((q) =>
          q.from({ row: source }).select(({ row }) => ({
            id: row.id,
            group: row.group,
            value: row.value,
          })),
        )
      : createLiveQueryCollection((q) =>
          q
            .from({ row: source })
            .where(({ row }) => eq(row.group, 'a'))
            .select(({ row }) => ({
              id: row.id,
              group: row.group,
              value: row.value,
            })),
        )
  const live = new Map<Lease, ReturnType<typeof liveView>>()
  const open = new Map<Lease, LoadSubsetOptions>()
  const release = async (lease: Lease) => {
    const view = live.get(lease)
    if (view) {
      await view.cleanup()
      live.delete(lease)
    } else {
      const request = open.get(lease)
      if (request) source._sync.unloadSubset(request)
    }
    open.delete(lease)
  }
  await withOracleCleanup(async () => {
    for (const [index, step] of steps.entries()) {
      let outcome: Outcome | undefined
      if (step.kind === 'acquire') {
        const request =
          step.scope === 'full' ? {} : step.refetch ? forced : exact
        const load = observeOutcome(() => {
          if (step.receiver === 'adapter')
            return source._sync.loadSubset(request)
          const view = liveView(step.scope)
          live.set(step.lease, view)
          return view.preload()
        })
        await load.done
        outcome = load.fact
        if (outcome.outcome === 'fulfilled') open.set(step.lease, request)
      }
      if (step.kind === 'release') await release(step.lease)
      if (step.kind === 'release-listener') {
        unsubscribeListener?.()
        listener = false
      }
      if (step.kind === 'refresh') {
        refreshed = true
        const load = observeOutcome(() =>
          foreignListener
            ? client.invalidateQueries({ queryKey: [id] })
            : source.utils.refetch(),
        )
        await load.done
        outcome = load.fact
      }
      const sourceRows = [...source.base.values()]
      observe('lease cut ' + (index + 1), {
        kind: step.kind,
        lease: 'lease' in step ? step.lease : undefined,
        work: work.splice(0),
        outcome: outcome?.outcome,
        ...(outcome?.error === undefined ? {} : { error: outcome.error }),
        rows:
          foreignListener && open.size === 0
            ? undefined
            : encodeLeaseRows(
                sourceRows.filter(
                  (row) => !foreignListener || row.group === 'a',
                ),
              ),
        liveQueryRows: Object.fromEntries(
          [...live].map(([lease, view]) => [
            lease,
            encodeLeaseRows(view.toArray),
          ]),
        ),
        listener: foreignListener ? listener : undefined,
      } satisfies LeaseCut)
      if (outcome?.outcome === 'threw' || outcome?.outcome === 'rejected')
        return
    }
  }, [
    () => stopCache?.(),
    () => unsubscribeListener?.(),
    async () => {
      for (const lease of new Set([...open.keys(), ...live.keys()]))
        await release(lease)
    },
    () => source.cleanup(),
    () => client.clear(),
  ])
}

export async function driveHeldFull(
  history: HeldFullHistory,
  observe: RecordFact,
) {
  const id = 'full-source-application'
  const client = createClient()
  const release = createDeferred<void>()
  const response = createDeferred<Array<LeaseRow>>()
  const fullCommitted = createDeferred<void>()
  const providerStarted = createDeferred<void>()
  const requests: Array<'full' | 'exact'> = []
  let holding = false
  const receipts: Array<{ accepted: Outcome; applied: Outcome }> = []
  const options = queryCollectionOptions<LeaseRow>({
    id,
    queryClient: client,
    queryKey: [id],
    startSync: true,
    syncMode: 'on-demand',
    getKey: ({ id: key }) => key,
    queryFn: ({ meta }) => {
      const request = meta?.loadSubsetOptions
      const scope = request?.where ? 'exact' : 'full'
      requests.push(scope)
      if (scope === 'full' && holding) {
        providerStarted.resolve()
        return response.promise
      }
      return Promise.resolve(
        leaseProviderRows(history.value, holding).filter(
          (row) => scope === 'full' || row.group === 'a',
        ),
      )
    },
  })
  const source = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync: (params) =>
        options.sync.sync({
          ...params,
          commit: (signal): SyncAppliedReceipt => {
            const receipt = params.commit(signal)
            if (holding) {
              receipts.push({
                accepted: observeOutcome(() => whenSyncAccepted(receipt)).fact,
                applied: observeOutcome(() => receipt).fact,
              })
              fullCommitted.resolve()
            }
            return receipt
          },
        }),
    },
  })
  const stop = source.subscribeChanges(() => {}, { includeInitialState: false })
  let blocker: ReturnType<typeof createTransaction> | undefined
  const sourceRows = (): RowKeys => encodeLeaseRows(source.base.values())
  await withOracleCleanup(async () => {
    if (history.priorFull) await source._sync.loadSubset({})
    blocker = createTransaction({ mutationFn: () => release.promise })
    blocker.mutate(() =>
      source.insert({ id: 'blocker', group: 'b', value: -1 }),
    )
    holding = true
    const full = observeOutcome(() =>
      history.priorFull
        ? client.invalidateQueries({ queryKey: [id], exact: true })
        : source._sync.loadSubset({}),
    )
    await providerStarted.promise
    response.resolve(leaseProviderRows(history.value, true))
    await fullCommitted.promise
    const narrow = observeOutcome(() => source._sync.loadSubset(exact))
    let settlementRows: RowKeys | undefined
    void narrow.done.then(() => {
      settlementRows = sourceRows()
    })
    await hostTurn()
    const fullReceipt = receipts[0]
    const fact = (): HeldFullFact => ({
      requests: [...requests],
      blocker: blocker?.state,
      accepted: fullReceipt?.accepted.outcome,
      applied: fullReceipt?.applied.outcome,
      narrow: narrow.fact.outcome,
      rows: sourceRows(),
      settlementRows,
    })
    observe('full answer held', fact())
    release.resolve()
    await blocker.when('settled')
    await Promise.all([full.done, narrow.done])
    observe('narrow answer settled', fact())
  }, [
    () => release.resolve(),
    () => response.resolve(leaseProviderRows(history.value, true)),
    () => blocker?.when('settled').catch(() => undefined),
    () => stop.unsubscribe(),
    () => source.cleanup(),
    () => client.clear(),
  ])
}
