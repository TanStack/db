import { QueryClient } from '@tanstack/query-core'
import {
  BTreeIndex,
  createCollection,
  eq,
  liveQueryCollectionOptions,
  toArray,
} from '@tanstack/db'
import {
  getBuilderFromConfig,
  registerCollectionBuilder,
} from '../../db/src/query/live/collection-registry.js'
import { evaluateReferenceExpression } from '../../db/tests/reference-expression-oracle.js'
import { queryCollectionOptions } from '../src/query.js'
import type { CollectionSubscription } from '../../db/src/collection/subscription.js'
import type {
  ObservationCut,
  ReceiptVerdict,
  ReplayVerdictHistory,
} from './queued-answer-replay-verdict-receiving-oracle.js'

const hostTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function drainHost() {
  for (let turn = 0; turn < 3; turn++) await hostTurn()
}

/** Real Query DB requests are partitioned by subscription and authored keys.
 * The observer also records the first D2 run that returned with pending work
 * and the exact receipt it offered to the current window operation.
 */
export async function driveReplayVerdict(
  history: ReplayVerdictHistory,
  observe: (checkpoint: string, value: unknown) => void,
) {
  type Root = { id: number; rank: number; left: number; right: number }
  type Child = { id: number }
  const { shift, firstFailure, rank, priorSibling } = history
  const first: Root = {
    id: shift + 1,
    rank,
    left: shift + 11,
    right: shift + 22,
  }
  const otherAlias = firstFailure === 'left' ? 'right' : 'left'
  const freshKey = shift + 33
  const added: Root = {
    ...first,
    id: shift + 2,
    rank: rank + 2,
    [otherAlias]: freshKey,
  }
  let writeRoot!: (type: 'insert' | 'update', row: Root) => void
  const roots = createCollection<Root>({
    getKey: ({ id }) => id,
    autoIndex: 'eager',
    defaultIndexType: BTreeIndex,
    sync: {
      sync({ begin, write, commit, markReady }) {
        writeRoot = (type, value) => {
          begin()
          write({ type, value })
          commit()
        }
        writeRoot('insert', first)
        markReady()
      },
    },
  })

  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0, gcTime: Infinity },
    },
  })
  type Request = {
    key: number
    signal: AbortSignal | undefined
    finish: (error?: Error) => void
  }
  const requests: Array<Request> = []
  const owners = new Map<number, CollectionSubscription>()
  const aliasIds = new WeakMap<object, number>()
  let aliasCount = 0
  let hold = false
  const children = createCollection(
    queryCollectionOptions<Child>({
      queryClient: client,
      getKey: ({ id }) => id,
      syncMode: 'on-demand',
      autoIndex: 'eager',
      defaultIndexType: BTreeIndex,
      queryKey(options) {
        const prefix = ['queued-answer-replay-verdict']
        if (!options.subscription) return prefix
        const owner = options.subscription as CollectionSubscription
        let alias = aliasIds.get(owner)
        if (alias === undefined) aliasIds.set(owner, (alias = aliasCount++))
        const keys = [first.left, first.right, freshKey].filter(
          (id) => evaluateReferenceExpression(options.where!, { id }) === true,
        )
        for (const key of keys) owners.set(key, owner)
        return [...prefix, alias, keys]
      },
      queryFn({ queryKey, meta }) {
        if (!hold) return Promise.resolve([])
        const [key] = queryKey.at(-1) as Array<number>
        const { signal } = meta!.loadSubsetOptions as { signal?: AbortSignal }
        return new Promise<Array<Child>>((resolve, reject) => {
          requests.push({
            key: key!,
            signal,
            finish: (error) => (error ? reject(error) : resolve([])),
          })
        })
      },
    }),
  )
  let persist!: () => void
  const persistence = new Promise<void>((resolve) => (persist = resolve))
  type Result = {
    id: number
    rank: number
    left: Array<number>
    right: Array<number>
  }
  const liveOptions = liveQueryCollectionOptions({
    getKey: (row: Result) => row.id,
    onUpdate: () => persistence,
    query: (q) =>
      q
        .from({ row: roots })
        .orderBy(({ row }) => row.rank)
        .offset(0)
        .limit(2)
        .select(({ row }) => ({
          id: row.id,
          rank: row.rank,
          left: toArray(
            q
              .from({ child: children })
              .where(({ child }) => eq(child.id, row.left))
              .select(({ child }) => child.id),
          ),
          right: toArray(
            q
              .from({ child: children })
              .where(({ child }) => eq(child.id, row.right))
              .select(({ child }) => child.id),
          ),
        })),
  })
  const live = createCollection<
    Result,
    string | number,
    typeof liveOptions.utils
  >(liveOptions)
  const builder = getBuilderFromConfig(liveOptions)!
  registerCollectionBuilder(live, builder)
  const priorError = new Error('earlier alias replay failed')
  const freshError = new Error('new sibling demand failed')
  const observeReceipt = (receipt: true | Promise<unknown>) => {
    let verdict: ReceiptVerdict = 'pending'
    void Promise.resolve(receipt).then(
      () => {
        verdict = 'fulfilled'
      },
      (error: unknown) => {
        verdict =
          error === freshError
            ? 'fresh error'
            : error === priorError
              ? 'prior error'
              : 'other error'
      },
    )
    return () => verdict
  }
  const nextRequest = (key: number) =>
    requests.find((request) => request.key === key && !request.signal?.aborted)
  const publicRows = () =>
    live.toArray.map(({ id, rank: currentRank }) => ({ id, rank: currentRank }))
  const publication = { beforeRootRelease: true }
  let stopPublications: (() => void) | undefined

  try {
    await live.preload()
    const subscription = live.subscribeChanges(
      (changes) => {
        observe('root publication', {
          beforeRootRelease: publication.beforeRootRelease,
          rows: publicRows(),
          changeKeys: changes.map(({ key }) => key),
        })
      },
      { includeInitialState: false },
    )
    stopPublications = () => subscription.unsubscribe()
    const mutation = live.update(first.id, { optimistic: false }, (draft) => {
      draft.rank++
    })
    writeRoot('update', { ...first, rank: rank + 1 })
    const readWindow = observeReceipt(live.utils.setWindow({ limit: 3 }))
    await drainHost()

    hold = true
    void children.reload().catch(() => undefined)
    await drainHost()
    nextRequest(first[firstFailure])?.finish(priorError)
    const sibling = nextRequest(first[otherAlias])
    const siblingReplay = owners.get(
      first[otherAlias],
    )?.pendingTruncateReplacement
    const readSiblingReplay = siblingReplay && observeReceipt(siblingReplay)
    if (priorSibling === 'completed') sibling?.finish()
    await drainHost()

    const graph = builder.currentSyncState!.graph
    const run = graph.run
    const track = live._sync.trackLoadSubsetOperationPromise
    let paused = false
    let readGraph: (() => ReceiptVerdict) | undefined
    const isGraphPaused = () => paused && readGraph?.() === 'pending'
    graph.run = function (shouldPause) {
      run.call(this, shouldPause)
      paused ||= Boolean(shouldPause && this.pendingWork())
    }
    live._sync.trackLoadSubsetOperationPromise = function (receipt) {
      if (paused && !readGraph) readGraph = observeReceipt(receipt)
      track.call(this, receipt)
    }
    try {
      writeRoot('insert', added)
    } finally {
      graph.run = run
      live._sync.trackLoadSubsetOperationPromise = track
    }
    const newDemand = nextRequest(freshKey)
    const oldOwner = owners.get(first[firstFailure])
    const newOwner = owners.get(freshKey)
    observe('demand enters paused graph', {
      priorFailed:
        Boolean(oldOwner?.failedTruncateReplacement) &&
        live.health.error?.cause === priorError,
      failedAlias: (['left', 'right'] as const).find(
        (alias) => owners.get(first[alias])?.failedTruncateReplacement,
      ),
      siblingHeld:
        Boolean(newOwner?.pendingTruncateReplacement) &&
        Boolean(sibling && !sibling.signal?.aborted),
      siblingAcquired: sibling !== undefined,
      siblingReplayVerdict: readSiblingReplay?.() ?? 'missing',
      distinctAliases: Boolean(oldOwner && newOwner && oldOwner !== newOwner),
      liveDemand: Boolean(newDemand),
      paused: isGraphPaused(),
      acceptedRootHeld: live._state.pendingSyncedTransactions.some(
        (transaction) =>
          transaction.committed && transaction.applied.isPending(),
      ),
      windowPending: readWindow() === 'pending',
    })
    const snapshot = (checkpoint: string) => {
      const cut: ObservationCut = {
        graph: readGraph?.() ?? 'missing',
        window: readWindow(),
        windowLimit: live.utils.getWindow()?.limit,
        rows: publicRows(),
      }
      observe(checkpoint, cut)
    }
    newDemand?.finish(freshError)
    await drainHost()
    snapshot('before applying the accepted root')
    publication.beforeRootRelease = false
    persist()
    await mutation.when('settled')
    await drainHost()
    snapshot('after applying the accepted root')
    if (priorSibling === 'held') sibling?.finish()
    await drainHost()
    snapshot('after all provider verdicts')
  } finally {
    stopPublications?.()
    persist()
    for (const request of requests) request.finish()
    await live.cleanup({ dependents: true })
    await children.cleanup()
    await roots.cleanup()
    client.clear()
  }
}
