// @vitest-environment node
/**
 * This receiver owns the live query's first-load promise over a held subset
 * load as real Chromium runs it, checked on the status, `preload()` promise,
 * health and rows that the browser records. It owns
 * `CollectionConfigBuilder.recordSubsetError`,
 * `CollectionSubscriber.subscribeToChanges` and
 * `CollectionSyncManager.preload`.
 *
 * ```ts
 * query.preload() // → rejects with the load's cause, when the held subset load rejects before readiness
 * query.status    // → 'error' with no rows; the source stays 'ready' and healthy
 * query.preload() // → fulfills with the first ordered rows, when the held subset load fulfills
 * ```
 *
 * `source-health-initial-load-oracle.ts` states the full laws, model and
 * check. This receiver adds the browser host and its production path.
 *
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
