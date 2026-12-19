// @vitest-environment node
/**
 * Real Chromium receives the primary source-health initial-load projection.
 * The static host proves the executed runtime guard and natural process
 * absence. The browser records facts; the shared Node model/check judges them.
 */
import { afterAll, beforeAll } from 'vitest'
import { registerInitialLoadOracle } from './source-health-initial-load-oracle.js'
import {
  readInitialLoadOverlay,
  startInitialLoadChromium,
} from './source-health-initial-load-browser-host.js'

let host: Awaited<ReturnType<typeof startInitialLoadChromium>> | undefined
beforeAll(async () => {
  const path = process.env.TANSTACK_DB_SOURCE_HEALTH_OVERLAY
  host = await startInitialLoadChromium({
    overlay: path ? await readInitialLoadOverlay(path) : undefined,
    evidence: process.env.TANSTACK_DB_SOURCE_HEALTH_EVIDENCE
      ? `${process.env.TANSTACK_DB_SOURCE_HEALTH_EVIDENCE}/oracle`
      : undefined,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)

registerInitialLoadOracle({
  id: `source-health.initial-load.chromium`,
  browser: true,
  owns: [
    `src/query/live/collection-config-builder.ts#CollectionConfigBuilder.recordSubsetError`,
    `src/query/live/collection-subscriber.ts#CollectionSubscriber.subscribeToChanges`,
    `src/collection/sync.ts#CollectionSyncManager.preload`,
  ],
  receive: async (history) => {
    if (!host) throw new Error(`The initial-load Chromium host did not start`)
    return host.receive(history)
  },
})
