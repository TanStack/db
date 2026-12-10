// @vitest-environment node
import { expect, it } from 'vitest'
import { persistedPeerOnDemandGrammar } from '../../db/tests/sync-metadata-session-oracle'
import { createSQLiteDriver } from './sync-metadata-session-sqlite-driver'

// This fault occurs after the first Collection enters sync and before the
// fixture can return cleanup. Rescue teardown happens after the assertion,
// so the diagnostic fails without leaving live fixture resources behind.
it(`releases partial SQLite fixture setup when leadership rejects`, async () => {
  const resources: Array<{ name: string; release: () => unknown }> = []
  const released: Array<string> = []
  const failure = new Error(`leader setup rejected`)
  let entered = false
  try {
    await expect(
      createSQLiteDriver(persistedPeerOnDemandGrammar, 0, undefined, {
        acquired: (name, release) => resources.push({ name, release }),
        released: (name) => released.push(name),
        ensureLeadership: async () => {
          entered = true
          throw failure
        },
      }),
    ).rejects.toBe(failure)
    expect(entered).toBe(true)
    expect(resources.some(({ name }) => name === `collection 0`)).toBe(true)
    expect([...released].sort()).toEqual(
      resources.map(({ name }) => name).sort(),
    )
  } finally {
    const failures: Array<unknown> = []
    for (const { name, release } of [...resources].reverse()) {
      if (released.includes(name)) continue
      try {
        await release()
      } catch (error) {
        failures.push(error)
      }
    }
    // Rescue diagnostics stay distinguishable and cannot replace the failed
    // ownership comparison that is the intended diagnostic RED.
    if (failures.length)
      console.warn(`SQLite fixture rescue diagnostics`, failures)
  }
}, 30_000)
