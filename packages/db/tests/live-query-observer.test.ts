import { describe, expect, it, vi } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { DbClient, collectionOptions } from '../src/client.js'
import { createLiveQueryCollection } from '../src/query/index.js'
import { createLiveQueryObserver } from '../src/live-query-observer.js'
import {
  mockSyncCollectionOptions,
  mockSyncCollectionOptionsNoInitialState,
} from './utils.js'
import type { ChangeMessage, SyncConfig } from '../src/types.js'

interface Row {
  id: string
  name: string
}

const SEED: Array<Row> = [
  { id: `1`, name: `A` },
  { id: `2`, name: `B` },
]

let seq = 0

// Clocks are a Collection invariant, not a compatibility extension point.
// Reject a contradictory collaborator before binding the client or starting
// any Collection resource (AGENTS.md: fail before mutation).
describe(`observer Collection revision invariant`, () => {
  for (const clock of [`_stateRevision`, `_layoutRevision`] as const) {
    it.each([undefined, null, `0`, NaN, Infinity])(
      `rejects ${clock}=%s before acquiring resources`,
      (invalid) => {
        const collection = createCollection<Row, string>({
          getKey: (row) => row.id,
          startSync: false,
          sync: { sync: () => {} },
        })
        vi.spyOn(collection, clock, `get`).mockReturnValue(invalid as number)
        const entries = vi.spyOn(collection, `entries`)
        const subscribe = vi.spyOn(collection, `subscribeChanges`)
        const start = vi.spyOn(collection, `startSyncImmediate`)
        const client = new DbClient()
        const bind = vi.spyOn(client, `_bindLiveQueryObserver`)
        expect(() => createLiveQueryObserver(collection, { client })).toThrow(
          /revision clocks/,
        )
        expect(bind).not.toHaveBeenCalled()
        expect(entries).not.toHaveBeenCalled()
        expect(subscribe).not.toHaveBeenCalled()
        expect(start).not.toHaveBeenCalled()
        expect(collection.status).toBe(`idle`)
      },
    )
  }
})

function makeSource(data: Array<Row> = SEED) {
  return createCollection(
    mockSyncCollectionOptions<Row>({
      id: `observer-test-${seq++}`,
      getKey: (r) => r.id,
      initialData: data,
    }),
  )
}

/** A collection that is syncing but not yet ready, with a manual `markReady`. */
function makeLoadingSource() {
  const collection = createCollection(
    mockSyncCollectionOptionsNoInitialState<Row>({
      id: `observer-loading-${seq++}`,
      getKey: (r) => r.id,
    }),
  )
  collection.startSyncImmediate()
  return collection
}

/** An on-demand collection whose sync exposes a loadSubset spy. */
function makeLoadSubsetSource() {
  const loadSubsetCalls: Array<unknown> = []
  let writeRow: (type: `insert` | `delete`, row: Row) => void
  const collection = createCollection<Row, string>({
    id: `observer-loadsubset-${seq++}`,
    getKey: (r) => r.id,
    startSync: false,
    syncMode: `on-demand`,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        begin()
        for (const row of SEED) write({ type: `insert`, value: row })
        commit()
        markReady()
        writeRow = (type, row) => {
          begin()
          write({ type, value: row })
          commit()
        }
        return {
          loadSubset: (options: unknown) => {
            loadSubsetCalls.push(options)
            return true as const
          },
        }
      },
    },
  })
  return {
    collection,
    loadSubsetCalls,
    writeRow: (type: `insert` | `delete`, row: Row) => writeRow(type, row),
  }
}

function makeControlledTruncateSource() {
  let begin!: () => void
  let write!: (message: { type: `insert`; value: Row }) => void
  let commit!: () => void
  let truncate!: () => void
  let resolveLoad!: () => void
  let loadCalls = 0

  const collection = createCollection<Row, string>({
    id: `observer-truncate-${seq++}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (ops) => {
        begin = ops.begin
        write = ops.write
        commit = ops.commit
        truncate = ops.truncate
        ops.markReady()

        return {
          loadSubset: () => {
            loadCalls++
            return new Promise<void>((resolve) => {
              resolveLoad = () => {
                begin()
                write({ type: `insert`, value: SEED[0]! })
                commit()
                resolve()
              }
            })
          },
        }
      },
    },
  })

  return {
    collection,
    syncOps: {
      begin: () => begin(),
      truncate: () => truncate(),
      commit: () => commit(),
    },
    resolveLoad: () => resolveLoad(),
    loadCount: () => loadCalls,
  }
}

describe(`createLiveQueryObserver`, () => {
  it.each(
    ([`granular`, `wholesale`] as const).flatMap((mode) =>
      ([`ordinary`, `reentrant`, `dispose`] as const).flatMap((scenario) =>
        [false, true].map((throwUndefined) => ({
          mode,
          scenario,
          throwUndefined,
        })),
      ),
    ),
  )(
    `delivers peer publications before reporting a listener failure: %j`,
    async ({ mode, scenario, throwUndefined }) => {
      const source = makeSource()
      const observer = createLiveQueryObserver(source, { mode })
      const firstError = throwUndefined
        ? undefined
        : new Error(`First listener failed`)
      const secondError = new Error(`Peer listener failed`)
      const peerRows = new Map<string | number, Row>()
      const publications: Array<Array<string | number>> = []
      let armed = false
      observer.subscribe(() => {
        if (!armed) return
        armed = false
        if (scenario === `reentrant`) {
          source.utils.begin()
          source.utils.write({ type: `insert`, value: { id: `4`, name: `D` } })
          source.utils.commit()
        }
        if (scenario === `dispose`) observer.dispose()
        throw firstError
      })
      observer.subscribe((changes) => {
        if (mode === `wholesale`) {
          peerRows.clear()
          for (const [key, row] of observer.getSnapshot().state ?? [])
            peerRows.set(key, row)
        } else {
          for (const change of changes ?? []) {
            if (change.type === `delete`) peerRows.delete(change.key)
            else peerRows.set(change.key, change.value)
          }
        }
        publications.push([...peerRows.keys()].sort())
        if (peerRows.has(`3`)) throw secondError
      })
      publications.length = 0
      armed = true
      try {
        source.utils.begin()
        source.utils.write({ type: `insert`, value: { id: `3`, name: `C` } })
        let caught: { error: unknown } | undefined
        try {
          source.utils.commit()
        } catch (error) {
          caught = { error }
        }
        expect(caught).toEqual({ error: firstError })
        expect(publications).toEqual(
          scenario === `dispose`
            ? []
            : scenario === `reentrant`
              ? [
                  [`1`, `2`, `3`],
                  [`1`, `2`, `3`, `4`],
                ]
              : [[`1`, `2`, `3`]],
        )
      } finally {
        observer.dispose()
        await source.cleanup()
      }
    },
  )

  it(`registers SSR live-query resources for client-owned cleanup`, async () => {
    const errorSpy = vi.spyOn(console, `error`).mockImplementation(() => {})
    const client = new DbClient()
    const source = client.collection(
      collectionOptions({
        id: `observer-client-cleanup-source`,
        getKey: (row: Row) => row.id,
        sync: {
          sync: ({ begin, write, commit, markReady }) => {
            begin()
            write({ type: `insert`, value: SEED[0]! })
            commit()
            markReady()
          },
        },
      }),
    )
    const liveQuery = createLiveQueryCollection((q) => q.from({ source }))
    client._setSsrServerCleanupEnabled(true)
    const sourceObserver = createLiveQueryObserver(source, {
      client,
      queryHash: `observer-source-cleanup`,
    })
    const liveQueryObserver = createLiveQueryObserver(liveQuery, {
      client,
      queryHash: `observer-client-cleanup`,
    })
    sourceObserver.getServerSnapshot()
    liveQueryObserver.getServerSnapshot()
    liveQuery.startSyncImmediate()

    try {
      await client.cleanup()

      expect(errorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining(`was manually cleaned up while live query`),
      )
    } finally {
      errorSpy.mockRestore()
    }
  })

  it(`publishes a live error instead of pinning a hydration seed as ready`, () => {
    const collection = makeLoadingSource()
    const client = new DbClient()
    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `seeded-error`,
          dehydratedAt: 1,
          snapshot: {
            rows: [{ key: `1`, value: { id: `1`, name: `server` } }],
          },
        },
      ],
    })
    const observer = createLiveQueryObserver(collection, {
      client,
      queryHash: `seeded-error`,
      mode: `wholesale`,
    })
    const listener = vi.fn()
    observer.subscribe(listener)

    collection._lifecycle.setStatus(`error`)

    expect(listener).toHaveBeenCalled()
    expect(observer.getSnapshot().status).toBe(`error`)
    observer.dispose()
  })

  it(`exposes a streamed query error while a hydration seed is active`, async () => {
    const collection = makeLoadingSource()
    const client = new DbClient()
    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `seeded-stream-error`,
          dehydratedAt: 1,
          snapshot: {
            rows: [{ key: `1`, value: { id: `1`, name: `server` } }],
          },
        },
      ],
    })
    const observer = createLiveQueryObserver(collection, {
      client,
      queryHash: `seeded-stream-error`,
      mode: `wholesale`,
    })
    observer.subscribe(() => {})
    const failure = new Error(`stream failed`)

    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `seeded-stream-error`,
          dehydratedAt: 2,
          promise: Promise.reject(failure),
        },
      ],
    })
    await Promise.resolve()

    expect(observer.getError()).toBe(failure)
    observer.dispose()
  })

  it(`retries preload after settlement and replaces cached error records`, async () => {
    const collection = makeSource()
    const preload = vi.spyOn(collection, `preload`).mockResolvedValue(undefined)
    const client = new DbClient()
    const failure = new Error(`first preload failed`)
    await expect(
      client._registerLiveQuery(`retry-preload`, Promise.reject(failure)),
    ).rejects.toBe(failure)
    const observer = createLiveQueryObserver(collection, {
      client,
      queryHash: `retry-preload`,
    })

    await expect(observer.preload()).resolves.toBeUndefined()
    await expect(observer.preload()).resolves.toBeUndefined()

    expect(preload).toHaveBeenCalledTimes(2)
    observer.dispose()
  })

  it(`shows a hydrated result until the live collection is authoritative`, async () => {
    const collection = makeLoadingSource()
    const client = new DbClient()
    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `people`,
          dehydratedAt: 1,
          snapshot: {
            rows: [{ key: `1`, value: { id: `1`, name: `From server` } }],
          },
        },
      ],
    })
    const observer = createLiveQueryObserver<Row, string>(collection as any, {
      client,
      queryHash: `people`,
      mode: `wholesale`,
    })

    expect(observer.getSnapshot()).toMatchObject({
      status: `ready`,
      data: [{ id: `1`, name: `From server` }],
    })

    const visibleSnapshots: Array<ReadonlyArray<Row>> = []
    observer.subscribe(() => {
      visibleSnapshots.push(observer.getSnapshot().data as ReadonlyArray<Row>)
    })
    collection.utils.begin()
    collection.utils.write({
      type: `insert`,
      value: { id: `2`, name: `From live sync` },
    })
    collection.utils.commit()

    expect(observer.getSnapshot().data).toEqual([
      { id: `1`, name: `From server` },
    ])
    expect(visibleSnapshots).toEqual([])

    collection.utils.markReady()
    await Promise.resolve()

    expect(observer.getSnapshot().data).toEqual([
      expect.objectContaining({ id: `2`, name: `From live sync` }),
    ])
    expect(visibleSnapshots).toHaveLength(1)
    expect(visibleSnapshots[0]).toEqual([
      expect.objectContaining({ id: `2`, name: `From live sync` }),
    ])
    observer.dispose()
  })

  // Initial-query readiness, not source readiness, makes the live result
  // authoritative. An on-demand source whose Collection readiness lags its
  // settled subset, as a progressive source's does, hands off at settlement.
  it(`hands a hydration seed off when an on-demand source's subset settles`, async () => {
    let settle: (() => void) | undefined
    let sync: Parameters<SyncConfig<Row, string>[`sync`]>[0] | undefined
    const source = createCollection<Row, string>({
      id: `observer-lagging-${seq++}`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync: (params) => {
          sync = params
          return {
            loadSubset: () =>
              new Promise<void>((resolve) => {
                settle = resolve
              }),
          }
        },
      },
    })
    const live = createLiveQueryCollection((q) => q.from({ row: source }))
    const client = new DbClient()
    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `lagging`,
          dehydratedAt: 1,
          snapshot: {
            rows: [{ key: `1`, value: { id: `1`, name: `From server` } }],
          },
        },
      ],
    })
    const observer = createLiveQueryObserver(live, {
      client,
      queryHash: `lagging`,
      mode: `wholesale`,
    })
    const unsubscribe = observer.subscribe(() => {})
    await vi.waitFor(() => expect(settle).toBeDefined())

    sync!.begin()
    sync!.write({ type: `insert`, value: { id: `1`, name: `From live sync` } })
    sync!.commit()
    expect(observer.getSnapshot().data).toEqual([
      { id: `1`, name: `From server` },
    ])

    settle!()
    await vi.waitFor(() =>
      expect(observer.getSnapshot().data).toEqual([
        expect.objectContaining({ id: `1`, name: `From live sync` }),
      ]),
    )
    expect(source.status).toBe(`loading`)
    unsubscribe()
    observer.dispose()
  })

  it(`delivers an atomic hydrated-to-live diff to granular consumers`, async () => {
    const collection = makeLoadingSource()
    const client = new DbClient()
    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `people`,
          dehydratedAt: 1,
          snapshot: {
            rows: [{ key: `1`, value: { id: `1`, name: `From server` } }],
          },
        },
      ],
    })
    const observer = createLiveQueryObserver<Row, string>(collection as any, {
      client,
      queryHash: `people`,
    })
    const changes: Array<ChangeMessage<Row, string>> = []
    observer.subscribe((batch) => changes.push(...(batch ?? [])))

    expect(changes).toEqual([
      {
        type: `insert`,
        key: `1`,
        value: { id: `1`, name: `From server` },
      },
    ])
    changes.length = 0

    collection.utils.begin()
    collection.utils.write({
      type: `insert`,
      value: { id: `2`, name: `From live sync` },
    })
    collection.utils.commit()
    expect(changes).toEqual([])

    collection.utils.markReady()
    await Promise.resolve()
    expect(changes).toEqual([
      {
        type: `delete`,
        key: `1`,
        value: { id: `1`, name: `From server` },
      },
      {
        type: `insert`,
        key: `2`,
        value: expect.objectContaining({ id: `2`, name: `From live sync` }),
      },
    ])
    observer.dispose()
  })

  it(`does not replay a consumed server snapshot to a later observer`, async () => {
    const collection = makeLoadingSource()
    const client = new DbClient()
    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `people`,
          dehydratedAt: 1,
          snapshot: {
            rows: [{ key: `1`, value: { id: `1`, name: `From server` } }],
          },
        },
      ],
    })
    const observer = createLiveQueryObserver<Row, string>(collection as any, {
      client,
      queryHash: `people`,
      mode: `wholesale`,
    })
    observer.subscribe(() => {})

    collection.utils.begin()
    collection.utils.write({
      type: `insert`,
      value: { id: `2`, name: `From live sync` },
    })
    collection.utils.commit()
    collection.utils.markReady()
    await Promise.resolve()

    const laterObserver = createLiveQueryObserver<Row, string>(
      collection as any,
      { client, queryHash: `people`, mode: `wholesale` },
    )
    expect(laterObserver.getSnapshot().data).toEqual([
      expect.objectContaining({ id: `2`, name: `From live sync` }),
    ])
    expect(client._getLiveQuery(`people`)).toBeUndefined()
    observer.dispose()
    laterObserver.dispose()
  })

  it(`does not consume a shared hydration result during an abandoned render read`, () => {
    const collection = makeLoadingSource()
    const client = new DbClient()
    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `shared-render-result`,
          dehydratedAt: 1,
          snapshot: {
            rows: [{ key: `1`, value: { id: `1`, name: `From server` } }],
          },
        },
      ],
    })
    const abandoned = createLiveQueryObserver(collection, {
      client,
      queryHash: `shared-render-result`,
      mode: `wholesale`,
    })

    expect(abandoned.getSnapshot().data).toEqual([
      { id: `1`, name: `From server` },
    ])
    abandoned.dispose()

    const sibling = createLiveQueryObserver(collection, {
      client,
      queryHash: `shared-render-result`,
      mode: `wholesale`,
    })
    expect(sibling.getSnapshot().data).toEqual([
      { id: `1`, name: `From server` },
    ])
    expect(client._getLiveQuery(`shared-render-result`)).toBeDefined()
    sibling.dispose()
  })

  it(`ignores a server snapshot that arrives after browser sync is ready`, () => {
    const collection = makeSource()
    const client = new DbClient()
    const observer = createLiveQueryObserver<Row, string>(collection as any, {
      client,
      queryHash: `people`,
      mode: `wholesale`,
    })
    observer.subscribe(() => {})

    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `people`,
          dehydratedAt: 1,
          snapshot: {
            rows: [{ key: `server`, value: { id: `server`, name: `Stale` } }],
          },
        },
      ],
    })

    expect(observer.getSnapshot().data).toEqual([
      expect.objectContaining({ id: `1`, name: `A` }),
      expect.objectContaining({ id: `2`, name: `B` }),
    ])
    expect(client._getLiveQuery(`people`)).toBeUndefined()
    observer.dispose()
  })

  it(`ignores a server failure that arrives after browser sync is ready`, async () => {
    const collection = makeSource()
    const client = new DbClient()
    const observer = createLiveQueryObserver<Row, string>(collection as any, {
      client,
      queryHash: `people`,
      mode: `wholesale`,
    })
    observer.subscribe(() => {})
    let rejectServerResult!: (error: Error) => void
    const serverResult = new Promise<{ rows: [] }>((_resolve, reject) => {
      rejectServerResult = reject
    })

    client.hydrate({
      collections: [],
      liveQueries: [
        {
          queryHash: `people`,
          dehydratedAt: 1,
          promise: serverResult,
        },
      ],
    })
    rejectServerResult(new Error(`Stale server failure`))
    await Promise.resolve()

    expect(observer.getError()).toBeUndefined()
    expect(observer.getSnapshot().data).toEqual([
      expect.objectContaining({ id: `1`, name: `A` }),
      expect.objectContaining({ id: `2`, name: `B` }),
    ])
    expect(client._getLiveQuery(`people`)).toBeUndefined()
    observer.dispose()
  })

  it(`exposes a stable snapshot of a ready collection (wholesale path)`, () => {
    const observer = createLiveQueryObserver<Row, string>(makeSource() as any)

    const snap = observer.getSnapshot()
    expect(snap.isEnabled).toBe(true)
    expect(snap.isReady).toBe(true)
    expect(snap.status).toBe(`ready`)
    expect(snap.data).toHaveLength(2)
    expect(snap.state?.get(`1`)).toMatchObject({ name: `A` })
    // Same identity when nothing changed.
    expect(observer.getSnapshot()).toBe(snap)
    observer.dispose()
  })

  it(`separates value publications from layout revisions`, async () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any, {
      mode: `wholesale`,
    })
    let notifications = 0
    const unsubscribe = observer.subscribe(() => notifications++)

    try {
      const before = observer.getSnapshot()
      source.utils.begin()
      source.utils.write({
        type: `update`,
        value: { id: `1`, name: `Updated` },
      })
      source.utils.commit()
      const afterValue = observer.getSnapshot()

      expect(notifications).toBe(1)
      expect(afterValue).not.toBe(before)
      expect(afterValue.layoutRevision).toBe(before.layoutRevision)
      expect(afterValue.state?.get(`1`)?.name).toBe(`Updated`)
      expect(before.state?.get(`1`)?.name).toBe(`A`)

      source.utils.begin()
      source.utils.write({ type: `delete`, value: SEED[1]! })
      source.utils.write({
        type: `insert`,
        value: { id: `3`, name: `C` },
      })
      source.utils.commit()
      const afterLayout = observer.getSnapshot()

      expect(notifications).toBe(2)
      expect(afterLayout.layoutRevision).toBeGreaterThan(
        afterValue.layoutRevision,
      )
      expect([...afterLayout.state!.keys()]).toEqual([`1`, `3`])
      expect([...afterValue.state!.keys()]).toEqual([`1`, `2`])
    } finally {
      unsubscribe()
      observer.dispose()
      await source.cleanup()
    }
  })

  it(`delivers initial state then change deltas to subscribers (granular path)`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    const deltas: Array<ChangeMessage<Row, string>> = []
    const unsub = observer.subscribe((changes) => {
      if (changes) deltas.push(...changes)
    })
    // Initial rows arrive synchronously as inserts (includeInitialState).
    expect(
      deltas
        .filter((c) => c.type === `insert`)
        .map((c) => c.key)
        .sort(),
    ).toEqual([`1`, `2`])

    const before = observer.getSnapshot()
    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `3`, name: `C` } })
    source.utils.commit()

    // Subsequent deltas keep flowing synchronously...
    expect(deltas.some((c) => c.type === `insert` && c.key === `3`)).toBe(true)
    // ...and wholesale consumers see a fresh, updated snapshot.
    const after = observer.getSnapshot()
    expect(after).not.toBe(before)
    expect(after.data).toHaveLength(3)

    unsub()
    observer.dispose()
  })

  it(`stops notifying after unsubscribe / dispose`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    let count = 0
    const unsub = observer.subscribe(() => {
      count++
    })
    unsub()
    const countAfterUnsub = count // initial-state notify may have fired

    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `9`, name: `Z` } })
    source.utils.commit()

    // No further notifications after unsubscribe.
    expect(count).toBe(countAfterUnsub)
    observer.dispose()
  })

  it(`represents a disabled query (null collection)`, () => {
    const observer = createLiveQueryObserver<Row, string>(null)
    const snap = observer.getSnapshot()
    expect(snap.isEnabled).toBe(false)
    expect(snap.status).toBe(`disabled`)
    expect(snap.data).toBeUndefined()
    expect(snap.state).toBeUndefined()
    observer.dispose()
  })

  it(`delivers nothing synchronously during a wholesale subscribe`, () => {
    const observer = createLiveQueryObserver<Row, string>(makeSource() as any, {
      mode: `wholesale`,
    })
    let notified = false
    observer.subscribe(() => {
      notified = true
    })
    // No bootstrap replay in wholesale mode: useSyncExternalStore-style
    // consumers are never notified inside their own subscribe call.
    expect(notified).toBe(false)
    expect(observer.getSnapshot().data).toHaveLength(2)
    observer.dispose()
  })

  it(`delivers events in commit order — no notify can overtake an older one`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    const order: Array<string> = []
    observer.subscribe((changes) => {
      for (const c of changes ?? []) order.push(`${c.type}:${c.key}`)
    })
    order.length = 0 // drop the bootstrap

    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `v1`, name: `V1` } })
    source.utils.commit()
    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `v2`, name: `V2` } })
    source.utils.commit()

    expect(order).toEqual([`insert:v1`, `insert:v2`])
    observer.dispose()
  })

  it(`fires the ready notify once after unsubscribe-before-ready then resubscribe`, () => {
    const collection = makeLoadingSource()
    const observer = createLiveQueryObserver<Row, string>(collection as any)

    // Subscribe then unsubscribe while still loading — this registers an
    // onFirstReady callback that detach() can't remove.
    observer.subscribe(() => {})()

    let readyNotifications = 0
    observer.subscribe((changes) => {
      if (changes === undefined) readyNotifications++
    })

    collection.utils.markReady()

    // Only the current subscription's ready callback should fire, not the
    // stale one left behind by the first (already unsubscribed) attach.
    expect(readyNotifications).toBe(1)
    observer.dispose()
  })

  it(`a resubscribe before a microtask cannot leak a stale bootstrap`, async () => {
    const observer = createLiveQueryObserver<Row, string>(makeSource() as any)

    // Subscribe then unsubscribe immediately, then resubscribe. All delivery
    // is synchronous now, so nothing deferred can flush later.
    observer.subscribe(() => {})()

    let notifications = 0
    observer.subscribe(() => {
      notifications++
    })
    expect(notifications).toBe(1) // the synchronous bootstrap replay
    await Promise.resolve()
    expect(notifications).toBe(1) // and nothing else afterwards
    observer.dispose()
  })

  it(`dispatches nested publications FIFO, never reentrantly`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    // Listener A reacts to the insert of row 3 by synchronously deleting it —
    // a nested publication while the insert is still being delivered.
    observer.subscribe((changes) => {
      if (changes?.some((c) => c.type === `insert` && c.key === `3`)) {
        source.utils.begin()
        source.utils.write({ type: `delete`, value: { id: `3`, name: `C` } })
        source.utils.commit()
      }
    })

    const listenerBEvents: Array<string> = []
    observer.subscribe((changes) => {
      for (const c of changes ?? []) {
        if (c.key === `3`) listenerBEvents.push(c.type)
      }
    })

    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `3`, name: `C` } })
    source.utils.commit()

    // B must observe the insert before the (nested) delete.
    expect(listenerBEvents).toEqual([`insert`, `delete`])
    observer.dispose()
  })

  it(`does not deliver an in-flight publication to a listener added during dispatch`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    let lateListenerRow4Deliveries = 0
    observer.subscribe((changes) => {
      // Add the late listener only while the row-4 delta is being dispatched.
      if (changes?.some((c) => c.key === `4`)) {
        observer.subscribe((lateChanges) => {
          if (lateChanges?.some((c) => c.key === `4`)) {
            lateListenerRow4Deliveries++
          }
        })
      }
    })

    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `4`, name: `D` } })
    source.utils.commit()

    // The late subscriber receives row 4 exactly once — via its seed of the
    // already-committed state, NOT additionally via the in-flight publication.
    expect(lateListenerRow4Deliveries).toBe(1)
    observer.dispose()
  })

  it(`still delivers the in-flight publication to a listener removed during dispatch`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    let row5Deliveries = 0
    let unsubB: (() => void) | null = null
    observer.subscribe(() => {
      unsubB?.()
      unsubB = null
    })
    unsubB = observer.subscribe((changes) => {
      if (changes?.some((c) => c.key === `5`)) row5Deliveries++
    })

    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `5`, name: `E` } })
    source.utils.commit()

    // A removed B while the publication was in flight; B still receives it.
    expect(row5Deliveries).toBe(1)
    observer.dispose()
  })

  it(`treats two subscriptions with the same callback as independent`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    let calls = 0
    const shared = () => {
      calls++
    }
    const unsubFirst = observer.subscribe(shared)
    const unsubSecond = observer.subscribe(shared)

    unsubFirst()
    calls = 0
    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `6`, name: `F` } })
    source.utils.commit()

    // The second subscription survives the first one's teardown.
    expect(calls).toBe(1)
    unsubSecond()

    calls = 0
    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `7`, name: `G` } })
    source.utils.commit()
    expect(calls).toBe(0)
    observer.dispose()
  })

  it(`releases the collection subscription when a listener disposes during initial replay`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    // The initial-state replay is delivered synchronously inside subscribe();
    // disposing from the listener must not leak the collection subscription.
    observer.subscribe(() => observer.dispose())

    expect(source.subscriberCount).toBe(0)
  })

  it(`seeds a second concurrent subscriber with the current rows`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    observer.subscribe(() => {})

    // The attach (and its initial-state replay) already happened; a late
    // subscriber must still receive the current rows as inserts.
    const secondSubscriberKeys: Array<string> = []
    observer.subscribe((changes) => {
      for (const c of changes ?? []) {
        if (c.type === `insert`) secondSubscriberKeys.push(c.key)
      }
    })

    expect(secondSubscriberKeys.sort()).toEqual([`1`, `2`])
    observer.dispose()
  })

  it(`throws when subscribing after dispose`, () => {
    const observer = createLiveQueryObserver<Row, string>(makeSource() as any)
    observer.dispose()
    expect(() => observer.subscribe(() => {})).toThrow(
      /disposed LiveQueryObserver/,
    )
  })

  it(`preserves snapshot identity across subscribe/unsubscribe cycles`, () => {
    const observer = createLiveQueryObserver<Row, string>(makeSource() as any)

    const before = observer.getSnapshot()
    observer.subscribe(() => {})()
    observer.subscribe(() => {})()

    // Bootstrap replay is per-subscriber delivery, not a semantic revision:
    // nothing observable changed, so the snapshot identity must not change.
    expect(observer.getSnapshot()).toBe(before)
    observer.dispose()
  })

  it(`emits exactly one post-bootstrap notification for a readiness transition`, () => {
    const collection = makeLoadingSource()
    const observer = createLiveQueryObserver<Row, string>(collection as any)

    const events: Array<unknown> = []
    observer.subscribe((changes) => events.push(changes))

    collection.utils.markReady()

    // Not the old [[], undefined, []]: empty batches carry no semantic change,
    // so one readiness transition publishes exactly once.
    expect(events).toEqual([undefined])
    observer.dispose()
  })

  it(`serves a fresh snapshot for rows changed while detached`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    const unsubscribe = observer.subscribe(() => {})
    const before = observer.getSnapshot()
    unsubscribe()

    // Mutate while nothing is attached; the status does not change.
    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `8`, name: `H` } })
    source.utils.commit()

    const after = observer.getSnapshot()
    expect(after).not.toBe(before)
    expect(after.state?.has(`8`)).toBe(true)
    expect(after.data).toHaveLength(3)
    observer.dispose()
  })

  it(`wholesale mode does not request an initial snapshot (no unfiltered loadSubset)`, () => {
    const { collection, loadSubsetCalls, writeRow } = makeLoadSubsetSource()
    const observer = createLiveQueryObserver<Row, string>(collection as any, {
      mode: `wholesale`,
    })

    const notifies: Array<unknown> = []
    observer.subscribe((changes) => notifies.push(changes))

    // No initial-state request, so no loadSubset({ where: undefined }) — the
    // pre-observer React/Angular loading policy.
    expect(loadSubsetCalls).toHaveLength(0)
    // No bootstrap replay either (only status wake-ups, which carry no
    // changes); wholesale consumers read getSnapshot().
    expect(notifies.filter((n) => n !== undefined)).toHaveLength(0)
    expect(observer.getSnapshot().data).toHaveLength(2)

    // Deltas — including deletes — still wake the consumer.
    const deltasBefore = notifies.filter(
      (changes) => changes !== undefined,
    ).length
    writeRow(`delete`, { id: `1`, name: `A` })

    expect(notifies.filter((changes) => changes !== undefined)).toHaveLength(
      deltasBefore + 1,
    )
    expect(observer.getSnapshot().data).toHaveLength(1)
    observer.dispose()
  })

  it(`granular mode still seeds from an initial snapshot`, () => {
    const { collection, loadSubsetCalls } = makeLoadSubsetSource()
    const observer = createLiveQueryObserver<Row, string>(collection as any)
    const before = observer.getSnapshot()

    const inserted: Array<string> = []
    observer.subscribe((changes) => {
      for (const c of changes ?? []) {
        if (c.type === `insert`) inserted.push(c.key)
      }
    })

    expect(inserted.sort()).toEqual([`1`, `2`])
    expect(loadSubsetCalls).toHaveLength(1)
    expect(observer.getSnapshot()).not.toBe(before)
    expect(observer.getSnapshot().data).toHaveLength(2)
    observer.dispose()
  })

  it(`reuses captured entries for a status-only snapshot change`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    const entriesSpy = vi.spyOn(source, `entries`)
    expect(observer.getSnapshot().data).toHaveLength(2)
    expect(entriesSpy).toHaveBeenCalledTimes(1)

    source._lifecycle.setStatus(`crashed`)

    expect(observer.getSnapshot().status).toBe(`crashed`)
    expect(observer.getSnapshot().state?.size).toBe(2)
    // Status-only changes reuse the immutable row capture.
    expect(entriesSpy).toHaveBeenCalledTimes(1)
    observer.dispose()
  })

  it(`does not activate sync at construction — only on first subscribe`, () => {
    const collection = createCollection(
      mockSyncCollectionOptionsNoInitialState<Row>({
        id: `observer-idle-${seq++}`,
        getKey: (r) => r.id,
      }),
    )
    const observer = createLiveQueryObserver<Row, string>(collection as any)

    // Construction (e.g. in an abandoned React render) is inert.
    expect(collection.status).toBe(`idle`)
    expect(observer.getSnapshot().status).toBe(`idle`)

    const unsubscribe = observer.subscribe(() => {})
    expect(collection.status).not.toBe(`idle`)
    unsubscribe()
    observer.dispose()
  })

  it(`wakes consumers on status-only transitions (error, cleaned-up)`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)

    const statuses: Array<string> = []
    observer.subscribe(() => {
      statuses.push(observer.getSnapshot().status)
    })

    // Status transitions carry no row changes; the observer must publish
    // them through the same canonical path as data changes.
    source._lifecycle.setStatus(`crashed`)
    source._lifecycle.setStatus(`cleaned-up`)

    expect(statuses).toContain(`crashed`)
    expect(statuses).toContain(`cleaned-up`)
    observer.dispose()
  })

  it(`refreshes the snapshot when status changes without a version bump`, () => {
    // A status-only loading→ready transition with no active subscription: the
    // cached snapshot must not stay stale (covers the preload() case too).
    const collection = makeLoadingSource()
    const observer = createLiveQueryObserver<Row, string>(collection as any)

    expect(observer.getSnapshot().isReady).toBe(false)
    expect(observer.getSnapshot().status).toBe(`loading`)

    collection.utils.markReady()

    expect(observer.getSnapshot().isReady).toBe(true)
    expect(observer.getSnapshot().status).toBe(`ready`)
    observer.dispose()
  })

  it(`bumps layoutRevision on a membership change that a joined key signature would collide on`, () => {
    // Two keys "a","b" vs a single key "a\u0000b" join to the same string under
    // any separator that can appear in a key. The revision compares the key
    // sequence directly, so it must still register the membership change.
    const source = makeSource([
      { id: `a`, name: `A` },
      { id: `b`, name: `B` },
    ])
    const observer = createLiveQueryObserver<Row, string>(source as any)
    observer.subscribe(() => {})

    const revBefore = observer.getSnapshot().layoutRevision

    source.utils.begin()
    source.utils.write({ type: `delete`, value: { id: `a`, name: `A` } })
    source.utils.write({ type: `delete`, value: { id: `b`, name: `B` } })
    source.utils.write({
      type: `insert`,
      value: { id: `a\u0000b`, name: `AB` },
    })
    source.utils.commit()

    expect(observer.getSnapshot().layoutRevision).not.toBe(revBefore)
    observer.dispose()
  })

  it(`keeps an unread snapshot pinned to the revision when it was created`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any, {
      mode: `wholesale`,
    })
    const before = observer.getSnapshot()

    source.utils.begin()
    source.utils.write({ type: `insert`, value: { id: `3`, name: `C` } })
    source.utils.commit()

    expect(before.data).toHaveLength(2)
    expect(before.state?.has(`3`)).toBe(false)
    observer.dispose()
  })

  it(`does not notify synchronously when wholesale subscribe activates an idle source`, () => {
    const { collection } = makeLoadSubsetSource()
    const observer = createLiveQueryObserver<Row, string>(collection as any, {
      mode: `wholesale`,
    })
    const before = observer.getSnapshot()
    let insideSubscribe = true
    let calledSynchronously = false

    const unsubscribe = observer.subscribe(() => {
      if (insideSubscribe) calledSynchronously = true
    })
    insideSubscribe = false

    expect(calledSynchronously).toBe(false)
    expect(observer.getSnapshot()).not.toBe(before)
    expect(observer.getSnapshot().status).toBe(`ready`)
    expect(observer.getSnapshot().data).toHaveLength(2)
    unsubscribe()
    observer.dispose()
  })

  it(`does not reenter a late subscriber while delivering its seed`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)
    observer.subscribe(() => {})
    let callbackDepth = 0
    let wasReentrant = false
    let wrote = false

    observer.subscribe(() => {
      callbackDepth++
      if (callbackDepth > 1) wasReentrant = true
      if (!wrote) {
        wrote = true
        source.utils.begin()
        source.utils.write({ type: `insert`, value: { id: `3`, name: `C` } })
        source.utils.commit()
      }
      callbackDepth--
    })

    expect(wasReentrant).toBe(false)
    observer.dispose()
  })

  it(`keeps waking consumers after collection cleanup clears event listeners`, () => {
    const source = makeSource()
    const observer = createLiveQueryObserver<Row, string>(source as any)
    const statuses: Array<string> = []
    observer.subscribe(() => statuses.push(observer.getSnapshot().status))

    void source.cleanup()
    source._lifecycle.setStatus(`error`)

    expect(statuses).toContain(`cleaned-up`)
    expect(statuses).toContain(`error`)
    observer.dispose()
  })

  it(`invalidates snapshots after committed Collection writes`, async () => {
    const { collection, writeRow } = makeLoadSubsetSource()
    const observer = createLiveQueryObserver(collection, { mode: `wholesale` })
    observer.subscribe(() => {})
    try {
      const before = observer.getSnapshot()
      writeRow(`insert`, { id: `3`, name: `C` })
      const after = observer.getSnapshot()
      expect(after).not.toBe(before)
      expect(after.data).toHaveLength(3)
      expect(before.data).toHaveLength(2)
    } finally {
      observer.dispose()
      await collection.cleanup()
    }
  })

  it(`observes a raw Collection truncate while its refetch is pending`, async () => {
    const { collection, syncOps, resolveLoad, loadCount } =
      makeControlledTruncateSource()
    await collection.stateWhenReady()

    const observer = createLiveQueryObserver<Row, string>(collection as any)
    observer.subscribe(() => {})

    resolveLoad()
    await vi.waitFor(() => expect(observer.getSnapshot().data).toHaveLength(1))
    const before = observer.getSnapshot()

    syncOps.begin()
    syncOps.truncate()
    syncOps.commit()
    await vi.waitFor(() => expect(loadCount()).toBe(2))

    expect(observer.getSnapshot()).not.toBe(before)
    expect(observer.getSnapshot().data).toEqual([])
    expect(before.data).toHaveLength(1)
    observer.dispose()
  })
})
