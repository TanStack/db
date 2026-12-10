// @vitest-environment node
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  checkInitialLoadSnapshot,
  modelInitialLoad,
} from './source-health-initial-load-oracle.js'
import { startInitialLoadChromium } from './source-health-initial-load-browser-host.js'
import type { InitialLoadHistory } from './source-health-initial-load-oracle.js'
import type { InitialLoadSnapshot } from './source-health-initial-load-driver.js'

let host: Awaited<ReturnType<typeof startInitialLoadChromium>> | undefined
beforeAll(async () => {
  host = await startInitialLoadChromium({
    evidence: process.env.TANSTACK_DB_SOURCE_HEALTH_EVIDENCE
      ? `${process.env.TANSTACK_DB_SOURCE_HEALTH_EVIDENCE}/apparatus`
      : undefined,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)

function publicState(snapshot: InitialLoadSnapshot) {
  const { fatalEntries: _entries, ...publicAndFixture } = snapshot
  return publicAndFixture
}

it(`observes the actual native fatal route without changing its public outcome`, async () => {
  const active = host!
  for (const outcome of [`reject`, `fulfill`] as const) {
    const history: InitialLoadHistory = {
      outcome,
      width: 2,
      firstId: 1,
      extraRows: 2,
      message: `native initial failure`,
      construction: `random`,
    }
    // Sequential fresh contexts prove both natural host premises and that the
    // temporary wrapper only observes native entry; it does not force it.
    const unprobed = await active.receive(history, false)
    const probed = await active.receive(history, true)
    for (const trace of [unprobed, probed]) {
      expect(
        checkInitialLoadSnapshot(
          trace.settled,
          modelInitialLoad(history),
          `native apparatus control`,
        ),
      ).toEqual({ kind: `pass` })
      expect(trace.held.loads.filter((load) => !load.aborted)).toHaveLength(1)
      expect(trace.cleanupErrors ?? []).toEqual([])
    }
    expect(unprobed.settled.fatalEntries).toEqual([])
    expect(probed.settled.fatalEntries).toEqual(
      outcome === `reject`
        ? [{ fatal: true, status: `loading`, cause: 1 }]
        : [],
    )
    expect(publicState(probed.settled)).toEqual(publicState(unprobed.settled))
  }
})
