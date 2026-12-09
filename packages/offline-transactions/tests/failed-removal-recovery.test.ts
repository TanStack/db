import { afterEach, expect, it, vi } from 'vitest'
import { FakeStorageAdapter, createTestOfflineEnvironment } from './harness'

afterEach(() => {
  vi.restoreAllMocks()
})

class FlakyDeleteStorage extends FakeStorageAdapter {
  failDeletes = false

  override async delete(key: string): Promise<void> {
    if (this.failDeletes) {
      throw new DOMException(
        `The quota has been exceeded.`,
        `QuotaExceededError`,
      )
    }
    await super.delete(key)
  }
}

const commitItem = async (
  env: ReturnType<typeof createTestOfflineEnvironment>,
  id: string,
) => {
  const tx = env.executor.createOfflineTransaction({
    mutationFnName: env.mutationFnName,
    autoCommit: false,
  })
  tx.mutate(() =>
    env.collection.insert({
      id,
      value: id,
      completed: false,
      updatedAt: new Date(),
    }),
  )
  return tx.commit()
}

it(`recovers after a failed outbox removal once storage works again`, async () => {
  vi.spyOn(console, `warn`).mockImplementation(() => {})
  vi.spyOn(console, `error`).mockImplementation(() => {})
  const storage = new FlakyDeleteStorage()
  const env = createTestOfflineEnvironment({ storage })
  await env.waitForLeader()

  // The mutation function succeeds, then the outbox delete fails.
  storage.failDeletes = true
  await expect(commitItem(env, `a`)).rejects.toThrow(/QuotaExceededError/)
  expect(env.mutationCalls).toHaveLength(1)

  // Storage works again: later transactions are accepted and sent.
  storage.failDeletes = false
  await commitItem(env, `b`)
  await commitItem(env, `c`)

  // `a` is not sent a second time, and the outbox drains.
  const sentIds = env.mutationCalls.map(
    (call) => call.transaction.mutations[0].key,
  )
  expect(sentIds).toEqual([`a`, `b`, `c`])
  expect(await storage.keys()).toEqual([])
  env.executor.dispose()
})

it(`keeps rejecting new transactions while the removal still fails`, async () => {
  vi.spyOn(console, `warn`).mockImplementation(() => {})
  vi.spyOn(console, `error`).mockImplementation(() => {})
  const storage = new FlakyDeleteStorage()
  const env = createTestOfflineEnvironment({ storage })
  await env.waitForLeader()

  storage.failDeletes = true
  await expect(commitItem(env, `a`)).rejects.toThrow(/QuotaExceededError/)
  await expect(commitItem(env, `b`)).rejects.toThrow(/QuotaExceededError/)
  expect(env.mutationCalls).toHaveLength(1)
  env.executor.dispose()
})

class FlakyStorage extends FakeStorageAdapter {
  failDeletes = false
  failSetsFor: string | undefined
  holdSetsFor: string | undefined
  failMarkerWrites = false
  holdMarkerWrites = false
  releaseHeldSet: (() => void) | undefined
  deleteCalls: Array<string> = []

  override async delete(key: string): Promise<void> {
    this.deleteCalls.push(key)
    if (this.failDeletes) {
      throw new DOMException(
        `The quota has been exceeded.`,
        `QuotaExceededError`,
      )
    }
    await super.delete(key)
  }

  override async set(key: string, value: string): Promise<void> {
    if (value.includes(`"deletion-pending"`)) {
      if (this.failMarkerWrites) {
        throw new DOMException(
          `The quota has been exceeded.`,
          `QuotaExceededError`,
        )
      }
      if (this.holdMarkerWrites) {
        await new Promise<void>((resolve) => {
          this.releaseHeldSet = resolve
        })
      }
    }
    if (this.holdSetsFor && key.endsWith(this.holdSetsFor)) {
      await new Promise<void>((resolve) => {
        this.releaseHeldSet = resolve
      })
    }
    if (this.failSetsFor && key.endsWith(this.failSetsFor)) {
      throw new DOMException(
        `The quota has been exceeded.`,
        `QuotaExceededError`,
      )
    }
    await super.set(key, value)
  }
}

it(`shares one recovery between concurrent commits`, async () => {
  vi.spyOn(console, `warn`).mockImplementation(() => {})
  vi.spyOn(console, `error`).mockImplementation(() => {})
  const storage = new FlakyStorage()
  const env = createTestOfflineEnvironment({ storage })
  await env.waitForLeader()

  storage.failDeletes = true
  await expect(commitItem(env, `a`)).rejects.toThrow(/QuotaExceededError/)
  storage.failDeletes = false
  storage.deleteCalls = []

  await Promise.all([commitItem(env, `b`), commitItem(env, `c`)])

  const staleKey = storage.deleteCalls.filter((key) => key.includes(`tx:`))
  const sentIds = env.mutationCalls.map(
    (call) => call.transaction.mutations[0].key,
  )
  expect([...sentIds].sort()).toEqual([`a`, `b`, `c`])
  // The failed row is removed once, not once per concurrent commit.
  const aId = env.mutationCalls[0]!.transaction.id
  expect(staleKey.filter((key) => key.endsWith(aId))).toHaveLength(1)
  expect(await storage.keys()).toEqual([])
  env.executor.dispose()
})

it(`resumes queued work when recovery succeeds but the new commit cannot be stored`, async () => {
  vi.spyOn(console, `warn`).mockImplementation(() => {})
  vi.spyOn(console, `error`).mockImplementation(() => {})
  const storage = new FlakyStorage()
  const env = createTestOfflineEnvironment({ storage })
  await env.waitForLeader()

  // `b` is admitted behind `a`, then held when `a`'s removal fails.
  storage.failDeletes = true
  const first = commitItem(env, `a`)
  const second = commitItem(env, `b`)
  await expect(first).rejects.toThrow(/QuotaExceededError/)
  expect(env.mutationCalls).toHaveLength(1)

  // Storage works again, except for the new transaction's own write.
  storage.failDeletes = false
  const tx = env.executor.createOfflineTransaction({
    mutationFnName: env.mutationFnName,
    autoCommit: false,
  })
  storage.failSetsFor = tx.id
  tx.mutate(() =>
    env.collection.insert({
      id: `c`,
      value: `c`,
      completed: false,
      updatedAt: new Date(),
    }),
  )
  await expect(tx.commit()).rejects.toThrow(/QuotaExceededError/)

  // Recovery succeeded, so the held `b` must run without another commit.
  await second
  await vi.waitFor(() => {
    expect(
      env.mutationCalls.map((call) => call.transaction.mutations[0].key),
    ).toEqual([`a`, `b`])
  })
  env.executor.dispose()
})

it(`runs a row admitted while another removal failed once the executor recovers`, async () => {
  vi.spyOn(console, `warn`).mockImplementation(() => {})
  vi.spyOn(console, `error`).mockImplementation(() => {})
  const storage = new FlakyStorage()
  const env = createTestOfflineEnvironment({ storage })
  await env.waitForLeader()

  // `x` passes the health check, then waits on its own outbox write.
  const x = env.executor.createOfflineTransaction({
    mutationFnName: env.mutationFnName,
    autoCommit: false,
  })
  storage.holdSetsFor = x.id
  x.mutate(() =>
    env.collection.insert({
      id: `x`,
      value: `x`,
      completed: false,
      updatedAt: new Date(),
    }),
  )
  const xCommit = x.commit()
  await vi.waitFor(() => expect(storage.releaseHeldSet).toBeDefined())

  // Meanwhile `a` settles and its removal fails, which stops the executor.
  storage.failDeletes = true
  await expect(commitItem(env, `a`)).rejects.toThrow(/QuotaExceededError/)

  // `x` is now stored, but the stopped executor refuses to run it.
  storage.holdSetsFor = undefined
  storage.releaseHeldSet?.()
  storage.failDeletes = false

  // The next commit recovers the executor, which must also run `x`.
  await commitItem(env, `c`)
  await xCommit
  expect(
    env.mutationCalls.map((call) => call.transaction.mutations[0].key).sort(),
  ).toEqual([`a`, `c`, `x`])
  expect(await storage.keys()).toEqual([])
  env.executor.dispose()
})

it(`does not touch the outbox when leadership is lost during a recovery`, async () => {
  vi.spyOn(console, `warn`).mockImplementation(() => {})
  vi.spyOn(console, `error`).mockImplementation(() => {})
  const storage = new FlakyStorage()
  const env = createTestOfflineEnvironment({ storage })
  await env.waitForLeader()

  // The provider acknowledges `a`, but the deletion-pending marker write fails.
  storage.failMarkerWrites = true
  await expect(commitItem(env, `a`)).rejects.toThrow(/QuotaExceededError/)
  const aId = env.mutationCalls[0]!.transaction.id
  storage.failMarkerWrites = false
  storage.deleteCalls = []

  // A later commit starts recovery, and its marker write is still pending
  // when another tab becomes the leader.
  storage.holdMarkerWrites = true
  const c = commitItem(env, `c`).catch((error: unknown) => error)
  await vi.waitFor(() => expect(storage.releaseHeldSet).toBeDefined())
  env.leader.releaseLeadership()
  storage.holdMarkerWrites = false
  storage.releaseHeldSet?.()
  await c

  // The old leader must not delete the row that the new leader now owns.
  expect(storage.deleteCalls.filter((key) => key.endsWith(aId))).toEqual([])
  expect(await storage.keys()).toContain(`tx:${aId}`)
  env.executor.dispose()
})
