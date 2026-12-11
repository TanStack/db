import { QueryClient } from '@tanstack/query-core'
import { createCollection } from '@tanstack/db'
import { expect, test, vi } from 'vitest'
import { queryCollectionOptions } from '../src/index'

test(`starts persisted eager transport and accepts on-demand writes while the runtime loads`, async () => {
  let releaseRuntime!: () => void
  const loaded = new Promise<void>((resolve) => {
    releaseRuntime = resolve
  })
  let signalImportStarted!: () => void
  const importStarted = new Promise<void>((resolve) => {
    signalImportStarted = resolve
  })
  vi.doMock('../src/query-sync', async (importOriginal) => {
    signalImportStarted()
    await loaded
    return importOriginal()
  })
  const client = new QueryClient()
  const queryFn = vi.fn(() => Promise.resolve([{ id: 1 }]))
  const eagerOptions = queryCollectionOptions({
    queryClient: client,
    queryKey: [`eager`],
    queryFn,
    getKey: (row) => row.id,
  })
  const eager = createCollection({
    ...eagerOptions,
    sync: {
      sync: (params: Parameters<typeof eagerOptions.sync.sync>[0]) =>
        eagerOptions.sync.sync({
          ...params,
          metadata: {
            ...params.metadata!,
            persistence: {
              protocol: `@tanstack/db/sync-persistence`,
              version: 1,
              hydrateBaseline: async () => {},
              reserveCommitTurn: () => {},
              scanPersistedRows: () => Promise.resolve([]),
              resumeSnapshot: {
                certify: async () => {},
                getKeySetEvidence: () => ({ status: `consistent` }),
                expectCurrentCommit: () => {},
              },
            },
          },
        }),
    },
  })
  const fetchSubset = vi.fn(() => Promise.resolve([{ id: 1 }]))
  const onDemand = createCollection(
    queryCollectionOptions({
      queryClient: client,
      queryKey: [`on-demand`],
      queryFn: fetchSubset,
      syncMode: `on-demand`,
      getKey: (row) => row.id,
    }),
  )

  try {
    eager.startSyncImmediate()
    expect(queryFn).toHaveBeenCalledOnce()
    client.setQueryData([`on-demand`], [{ id: 1 }])
    const written = onDemand.utils.writeInsert({ id: 2 })
    expect(onDemand.has(2)).toBe(true)
    expect(client.getQueryData([`on-demand`])).toBeUndefined()
    const request = {}
    const load = onDemand._sync.loadSubset(request)
    onDemand._sync.unloadSubset(request)
    const cancelled = expect(load).rejects.toMatchObject({ name: `AbortError` })
    await importStarted
    expect(eager.status).toBe(`loading`)
    releaseRuntime()
    await cancelled
    expect(fetchSubset).not.toHaveBeenCalled()
    await written
    await Promise.all([eager.preload(), onDemand.preload()])
    expect([...eager.keys()]).toEqual([1])
    expect([...onDemand.keys()]).toEqual([2])
  } finally {
    releaseRuntime()
    await Promise.all([eager.cleanup(), onDemand.cleanup()])
    client.clear()
    vi.doUnmock('../src/query-sync')
  }
})

test('a failed speculative import leaves unused options able to start later', async () => {
  vi.resetModules()
  const { queryCollectionOptions: coldOptions } = await import('../src/query')
  const { createCollection: makeCollection } = await import('@tanstack/db')
  let started!: () => void
  const requested = new Promise<void>((resolve) => {
    started = resolve
  })
  let deliver!: (ok: boolean) => void
  const delivery = new Promise<boolean>((resolve) => {
    deliver = resolve
  })
  vi.doMock('../src/query-sync', async (original) => {
    started()
    if (!(await delivery)) throw new Error('speculative import failed')
    return original()
  })
  const client = new QueryClient()
  const queryFn = vi.fn(() => Promise.resolve([{ id: 1 }]))
  const options = coldOptions({
    queryClient: client,
    queryKey: ['prepared-but-idle'],
    queryFn,
    getKey: (row) => row.id,
    syncMode: 'on-demand',
  })
  try {
    await requested
    deliver(false)
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(queryFn).not.toHaveBeenCalled()
    vi.doUnmock('../src/query-sync')
    const collection = makeCollection(options)
    try {
      await collection.preload()
      await collection._sync.loadSubset({})
      expect([...collection.keys()]).toEqual([1])
      expect(queryFn).toHaveBeenCalledOnce()
    } finally {
      await collection.cleanup()
    }
  } finally {
    deliver(true)
    vi.doUnmock('../src/query-sync')
    client.clear()
  }
})
