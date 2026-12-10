import { describe, expect, it } from 'vitest'
import { createCollection } from '../src/collection'
import { createDeferred } from '../src/deferred'
import { BasicIndex } from '../src/indexes/basic-index'
import { createLiveQueryCollection, eq } from '../src/query'
import { PropRef } from '../src/query/ir'
import { evaluateReferenceExpression } from './reference-expression-oracle'
import { withHistoryCleanup } from './optimistic-history-oracle'
import { flushPromises } from './utils'
import type { Deferred } from '../src/deferred'
import type { ChangeMessage, LoadSubsetOptions, SyncConfig } from '../src/types'

type Row = { id: number; version: number }
type Ops = Parameters<SyncConfig<Row, number>[`sync`]>[0]
type Batch = Array<[string, string | number, number]>

type ReplayResources = {
  consumers: Array<() => unknown>
  sources: Array<() => unknown>
  gates: Array<() => unknown>
  pending: Array<Promise<unknown>>
}

async function withReplayResources(
  body: (resources: ReplayResources) => Promise<void>,
) {
  const resources: ReplayResources = {
    consumers: [],
    sources: [],
    gates: [],
    pending: [],
  }
  return withHistoryCleanup(
    () => body(resources),
    () => [
      ...resources.consumers.reverse(),
      ...resources.gates,
      ...resources.sources.reverse(),
      ...resources.pending.map((promise) => () => promise),
    ],
  )
}

function expectDelegatedStorageAbsent(
  states: Array<{ delegated: boolean; privateRows: number | null }>,
) {
  const delegated = states.filter((replayState) => replayState.delegated)
  expect(delegated, `delegated replay reached`).toHaveLength(1)
  for (const replayState of delegated) {
    expect(
      replayState.privateRows === null || replayState.privateRows === 0,
      `delegated replay does not copy replacement rows`,
    ).toBe(true)
  }
}

const idRef = () => new PropRef<number>([`id`])
const shape = (changes: Array<ChangeMessage<Row, string | number>>): Batch =>
  changes.map((c) => [c.type, c.key, c.value.version])

/** Retention witness: private replacement rows held per subscription. */
function replayStates(collection: unknown) {
  const internals = collection as {
    _changes: {
      changeSubscriptions: Iterable<{
        options: { truncateReplayPublication?: unknown }
        truncateReplayState?: { privateRows?: ReadonlyMap<unknown, unknown> }
      }>
    }
  }
  return [...internals._changes.changeSubscriptions].flatMap((s) =>
    s.truncateReplayState
      ? [
          {
            delegated: Boolean(s.options.truncateReplayPublication),
            privateRows: s.truncateReplayState.privateRows?.size ?? null,
          },
        ]
      : [],
  )
}

function makeSource(id: string) {
  let version = 1
  let hold: Deferred<void> | undefined
  let sync!: Ops
  const loads: Array<LoadSubsetOptions> = []
  const source = createCollection<Row, number>({
    id,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BasicIndex,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: (options) => {
            loads.push(options)
            const ids = [1, 2, 3].filter(
              (rowId) =>
                !options.where ||
                evaluateReferenceExpression(options.where, {
                  id: rowId,
                  version,
                }),
            )
            operations.begin()
            for (const rowId of ids) {
              operations.write({
                type: source.has(rowId) ? `update` : `insert`,
                value: { id: rowId, version },
              })
            }
            operations.commit()
            return hold ? hold.promise : true
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  return {
    source,
    loads,
    get sync() {
      return sync
    },
    setVersion: (next: number) => {
      version = next
    },
    setHold: (next: Deferred<void> | undefined) => {
      hold = next
    },
    truncate: () => {
      sync.begin()
      sync.truncate()
      sync.commit()
    },
  }
}

describe(`Replay publication storage`, () => {
  it.each([null, 0])(
    `accepts delegated empty storage %s but rejects a copied row`,
    (privateRows) => {
      const direct = { delegated: false, privateRows: 3 }
      expectDelegatedStorageAbsent([direct, { delegated: true, privateRows }])
      expect(() =>
        expectDelegatedStorageAbsent([
          direct,
          { delegated: true, privateRows: 1 },
        ]),
      ).toThrow(/delegated replay does not copy replacement rows/)
    },
  )

  it(`settles owned provider work and disposes its consumer after a raw assertion failure`, async () => {
    const disposed: Array<string> = []
    const cleanupError = new Error(`source cleanup failed after disposal`)
    const gate = createDeferred<void>()
    let source: ReturnType<typeof makeSource> | undefined
    const result = await withReplayResources((resources) => {
      const s = makeSource(`failed-replay-storage-history`)
      source = s
      resources.sources.push(async () => {
        await s.source.cleanup()
        disposed.push(`source`)
        throw cleanupError
      })
      const sub = s.source.subscribeChanges(() => {}, {
        includeInitialState: false,
      })
      resources.consumers.push(() => {
        sub.unsubscribe()
        disposed.push(`consumer`)
      })
      resources.gates.push(() => {
        gate.resolve()
        disposed.push(`gate`)
      })
      resources.pending.push(
        gate.promise.then(() => {
          disposed.push(`pending`)
        }),
      )
      s.setHold(gate)
      sub.requestSnapshot({ where: eq(idRef(), 1), optimizedOnly: false })
      expect(s.loads, `real provider reached`).toHaveLength(1)
      throw undefined
    }).then(
      () => ({ status: `fulfilled` as const }),
      (reason: unknown) => ({ status: `rejected` as const, reason }),
    )
    expect(result.status).toBe(`rejected`)
    if (result.status !== `rejected`)
      throw new Error(`cleanup failure was lost`)
    expect(result.reason).toBeInstanceOf(AggregateError)
    expect((result.reason as AggregateError).errors).toStrictEqual([
      undefined,
      cleanupError,
    ])
    expect(source?.source.status).toBe(`cleaned-up`)
    expect(disposed.sort()).toStrictEqual([
      `consumer`,
      `gate`,
      `pending`,
      `source`,
    ])
  })

  it(`publishes raw replay transactions while the query peer retains its complete result`, async () => {
    return withReplayResources(async (resources) => {
      const s = makeSource(`probe-direct`)
      resources.sources.push(() => s.source.cleanup())
      const batches: Array<Batch> = []
      const sub = s.source.subscribeChanges(
        (changes) => changes.length && batches.push(shape(changes)),
        { includeInitialState: false },
      )
      resources.consumers.push(() => sub.unsubscribe())
      sub.requestSnapshot({ where: eq(idRef(), 1), optimizedOnly: false })
      sub.requestSnapshot({ where: eq(idRef(), 2), optimizedOnly: false })
      // A demand-free peer sees every source delta immediately.
      const peerBatches: Array<Batch> = []
      const peer = s.source.subscribeChanges(
        (changes) => changes.length && peerBatches.push(shape(changes)),
        { includeInitialState: false },
      )
      resources.consumers.push(() => peer.unsubscribe())
      // A query peer over the same source uses the delegated publication path.
      const peerLive = createLiveQueryCollection((q) =>
        q.from({ row: s.source }).where(({ row }) => eq(row.id, 2)),
      )
      resources.consumers.push(() => peerLive.cleanup())
      await peerLive.preload()
      expect(batches.flat()).toEqual([
        [`insert`, 1, 1],
        [`insert`, 2, 1],
      ])
      expect(peerLive.get(2)?.version).toBe(1)
      batches.length = 0
      peerBatches.length = 0

      s.setVersion(2)
      const hold = createDeferred<void>()
      resources.gates.push(() => hold.resolve())
      s.setHold(hold)
      s.truncate()
      const completion = sub.pendingTruncateReplacement
      const observedCompletion = Promise.resolve(completion)
      void observedCompletion.catch(() => {})
      resources.pending.push(observedCompletion)
      expect(completion).toBeInstanceOf(Promise)
      await flushPromises()
      expect(sub.status).toBe(`loadingSubset`)
      expect(batches[0]).toEqual([
        [`delete`, 1, 1],
        [`delete`, 2, 1],
      ])
      // Each load authored one source transaction. Acquisition order may
      // vary, but merging the two callbacks would erase an applied boundary.
      const byFirstKey = (left: Batch, right: Batch) =>
        Number(left[0]?.[1]) - Number(right[0]?.[1])
      expect(batches.slice(1).sort(byFirstKey)).toEqual([
        [[`insert`, 1, 2]],
        [[`insert`, 2, 2]],
      ])
      // The query peer keeps its last complete result behind its own barrier.
      expect(peerLive.get(2)?.version).toBe(1)
      // The demand-free peer saw the truncate deletes and the reloads.
      expect(peerBatches[0]).toEqual([
        [`delete`, 1, 1],
        [`delete`, 2, 1],
      ])
      expect(peerBatches.slice(1).sort(byFirstKey)).toEqual([
        [[`insert`, 1, 2]],
        [[`insert`, 2, 2]],
      ])

      // A request made during replay still has its own applied transaction.
      sub.requestSnapshot({ where: eq(idRef(), 3), optimizedOnly: false })
      expect(batches.at(-1)).toEqual([[`insert`, 3, 2]])
      const beforeCompletion = [...batches]
      const retention = replayStates(s.source)
      expect(retention).toContainEqual({ delegated: false, privateRows: null })
      expectDelegatedStorageAbsent(retention)

      hold.resolve()
      await flushPromises()
      await completion
      expect(sub.status).toBe(`ready`)
      expect(batches).toEqual(beforeCompletion)
      expect(peerLive.get(2)?.version).toBe(2)
      expect(replayStates(s.source)).toEqual([])

      // A later plain delta publishes normally.
      s.sync.begin()
      s.sync.write({ type: `update`, value: { id: 3, version: 5 } })
      s.sync.commit()
      expect(batches.at(-1)).toEqual([[`update`, 3, 5]])
    })
  })

  it(`retires the last demand without republishing its applied rows and allows reacquisition`, async () => {
    return withReplayResources(async (resources) => {
      const s = makeSource(`probe-release`)
      resources.sources.push(() => s.source.cleanup())
      const visible = new Map<string | number, number>()
      const batches: Array<Batch> = []
      const sub = s.source.subscribeChanges(
        (changes) => {
          changes.length && batches.push(shape(changes))
          for (const c of changes) {
            if (c.type === `delete`) visible.delete(c.key)
            else visible.set(c.key, c.value.version)
          }
        },
        { includeInitialState: false },
      )
      resources.consumers.push(() => sub.unsubscribe())
      const where = eq(idRef(), 1)
      sub.requestSnapshot({ where, optimizedOnly: false })
      expect(visible.get(1)).toBe(1)

      s.setVersion(2)
      const hold = createDeferred<void>()
      resources.gates.push(() => hold.resolve())
      s.setHold(hold)
      s.truncate()
      const settled = Promise.allSettled([sub.pendingTruncateReplacement])
      resources.pending.push(settled)
      await flushPromises()
      expect(sub.status).toBe(`loadingSubset`)
      expect(s.source.get(1)?.version).toBe(2)
      expect(visible.get(1)).toBe(2)
      expect(batches.at(-1)).toEqual([[`insert`, 1, 2]])
      const beforeRelease = [...batches]

      sub.releaseSnapshot(where)
      const [outcome] = await settled
      expect(outcome.status).toBe(`fulfilled`)
      expect(sub.status).toBe(`ready`)
      expect(sub.hasPendingTruncateReplacement).toBe(false)
      expect(visible.get(1)).toBe(2)
      expect(batches).toEqual(beforeRelease)
      expect(replayStates(s.source)).toEqual([])

      // Late settlement of the released transport changes nothing.
      hold.resolve()
      await flushPromises()
      expect(visible.get(1)).toBe(2)
      expect(sub.status).toBe(`ready`)
      expect(batches).toEqual(beforeRelease)

      // Re-acquiring reconciles the row against the source.
      s.setHold(undefined)
      s.setVersion(3)
      sub.requestSnapshot({ where, optimizedOnly: false })
      await flushPromises()
      expect(visible.get(1)).toBe(3)
      expect(batches.at(-1)).toEqual([[`update`, 1, 3]])
      expect(sub.status).toBe(`ready`)
    })
  })

  it(`direct: on-demand restart reacquires demand behind one private batch`, async () => {
    return withReplayResources(async (resources) => {
      let loadCount = 0
      let ops!: Ops
      const batches: Array<Batch> = []
      const source = createCollection<Row, number>({
        id: `probe-restart-on-demand`,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        sync: {
          sync: (operations) => {
            ops = operations
            operations.markReady()
            return {
              loadSubset: () => {
                loadCount++
                ops.begin()
                ops.write({
                  type: `insert`,
                  value: { id: 1, version: loadCount },
                })
                ops.commit()
                return true
              },
              unloadSubset: () => {},
            }
          },
        },
      })
      resources.sources.push(() => source.cleanup())
      const sub = source.subscribeChanges(
        (changes) => changes.length && batches.push(shape(changes)),
        { includeInitialState: false },
      )
      resources.consumers.push(() => sub.unsubscribe())
      sub.requestSnapshot()
      expect(batches).toEqual([[[`insert`, 1, 1]]])

      await source.cleanup()
      source.startSyncImmediate()
      expect(sub.status).toBe(`loadingSubset`)
      await flushPromises()
      expect(loadCount).toBe(2)
      expect(sub.status).toBe(`ready`)
      expect(batches).toEqual([[[`insert`, 1, 1]], [[`update`, 1, 2]]])
    })
  })

  it(`direct: eager restart reconciles retained rows on the next ready batch`, async () => {
    return withReplayResources(async (resources) => {
      let session = 0
      const batches: Array<Batch> = []
      const source = createCollection<Row, number>({
        id: `probe-restart-eager`,
        getKey: (row) => row.id,
        sync: {
          sync: (operations) => {
            session++
            operations.begin()
            const rows =
              session === 1
                ? [
                    { id: 1, version: 1 },
                    { id: 2, version: 1 },
                  ]
                : [{ id: 1, version: 2 }]
            for (const value of rows)
              operations.write({ type: `insert`, value })
            operations.commit()
            operations.markReady()
          },
        },
      })
      resources.sources.push(() => source.cleanup())
      const sub = source.subscribeChanges(
        (changes) => changes.length && batches.push(shape(changes)),
        { includeInitialState: true },
      )
      resources.consumers.push(() => sub.unsubscribe())
      expect(batches.flat().sort()).toEqual([
        [`insert`, 1, 1],
        [`insert`, 2, 1],
      ])
      batches.length = 0

      await source.cleanup()
      source.startSyncImmediate()
      await flushPromises()
      expect(batches).toHaveLength(1)
      expect(batches[0]!.sort()).toEqual([
        [`delete`, 2, 1],
        [`update`, 1, 2],
      ])
      expect(sub.status).toBe(`ready`)
    })
  })
})
