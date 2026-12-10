// @vitest-environment node
import { expect, it } from 'vitest'
import {
  persistedPeerGrammar,
  persistedReadSeedGrammar,
} from '../../db/tests/sync-metadata-session-oracle'
import { createSQLiteRecoveryDriver } from './sync-metadata-session-sqlite-recovery-driver'

it(`reports a failed scoped trace read without rejecting the durable commit`, async () => {
  const failure = new Error(`durable metadata trace read failed`)
  let scopedRead = false
  const driver = await createSQLiteRecoveryDriver(persistedReadSeedGrammar, {
    beforeMetadataTraceRead: (scoped) => {
      if (scoped) {
        scopedRead = true
        throw failure
      }
    },
  })
  try {
    driver.hold(false, true)
    await driver.flush()
    driver.begin()
    driver.update(1, { id: 1, v: `from the source` }, undefined)
    await driver.commit()
    await driver.release()
    expect(await driver.settle()).toEqual([])
    expect(scopedRead).toBe(true)
    expect(driver.storedRows?.()[1]).toEqual({
      id: 1,
      v: `from the source`,
      seeded: `cached`,
    })
    expect(driver.observe().receipts).toEqual([`applied`])
    expect(() => driver.storedMetadataTrace?.()).toThrow(
      expect.objectContaining({ errors: [failure] }),
    )
  } finally {
    await driver.cleanup()
  }
})

it(`reports when a held subset request settles before it reaches storage`, async () => {
  const driver = await createSQLiteRecoveryDriver(persistedPeerGrammar)
  try {
    // Eager sync has no subset reader, so this request settles immediately.
    driver.hold(false, true)
    const pending = Symbol(`flush did not settle`)
    const outcome = await Promise.race([
      driver.flush().catch((error: unknown) => error),
      new Promise((resolve) => setImmediate(() => resolve(pending))),
    ])
    expect(outcome).toEqual(
      new Error(`held subset request settled before reaching storage`),
    )
  } finally {
    await driver.cleanup()
  }
})
