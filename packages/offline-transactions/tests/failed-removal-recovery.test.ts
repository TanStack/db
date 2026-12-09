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
