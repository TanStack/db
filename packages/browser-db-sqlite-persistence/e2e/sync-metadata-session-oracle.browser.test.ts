// @vitest-environment node
/** Real OPFS and Browser coordinator receiver of the existing session judgment. */
import { afterAll, beforeAll } from 'vitest'
import { registerOverlapGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-overlap-grammar-oracle'
import { registerNamedDetailGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-named-detail-grammar-oracle'
import { registerCoherentReadGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-coherent-read-grammar-oracle'
import { registerLateJournalGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-coherent-late-journal-grammar-oracle'
import { registerDelayedNoticeGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-delayed-notice-grammar-oracle'
import { registerPeerTruncateGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-peer-truncate-grammar-oracle'
import { registerGuardedOrderGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-guarded-order-grammar-oracle'
import { registerGuardedCancellation } from '../../db-sqlite-persistence-core/tests/sync-metadata-guarded-cancellation-campaign-oracle'
import { startAdapterChromium } from '../tests/adapter-chromium-host'
import type {} from './sync-metadata-session.opfs'
import { realHostBases } from '../../db/tests/real-host-budget'

let host: Awaited<ReturnType<typeof startAdapterChromium>> | undefined
beforeAll(async () => {
  host = await startAdapterChromium({
    entry: `/packages/browser-db-sqlite-persistence/e2e/sync-metadata-session.opfs.html`,
    ready: `runSessionGrammarOPFS`,
    prebuilt: process.env.TANSTACK_DB_CHROMIUM_DEV_PAGES !== `1`,
  })
}, 120_000)
afterAll(async () => {
  await host?.close()
}, 120_000)
registerLateJournalGrammar({
  property: `sync-metadata-session.opfs-coherent-late-journal`,
  bases: realHostBases(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})
registerNamedDetailGrammar({
  property: `sync-metadata-session.opfs-named-detail`,
  bases: realHostBases(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})
registerCoherentReadGrammar({
  property: `sync-metadata-session.opfs-coherent-read`,
  bases: realHostBases(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})
registerGuardedOrderGrammar({
  property: `sync-metadata-session.opfs-guarded-order`,
  bases: realHostBases(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})
registerGuardedCancellation({
  property: `sync-metadata-session.opfs-guarded-cancellation`,
  bases: realHostBases(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.applyBufferedSyncTransactionUnsafe`,
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.recordDurableSourceCommit`,
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.noteRunWrites`,
  ],
  receive: async (history) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate(
          (input) => window.runGuardedCancellationOPFS(input),
          history,
        ),
    )
    return {
      ...result,
      cleanupErrors: [...result.cleanupErrors, ...browserErrors],
    }
  },
})
registerPeerTruncateGrammar({
  property: `sync-metadata-session.opfs-peer-source-truncate`,
  bases: realHostBases(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})
registerOverlapGrammar({
  property: `sync-metadata-session.opfs-overlap`,
  bases: realHostBases(),
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})
registerDelayedNoticeGrammar({
  property: `sync-metadata-session.opfs-delayed-notice-dropped-row`,
  bases: realHostBases(),
  variant: `dropped-row`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.opfs-delayed-notice`,
  bases: realHostBases(),
  variant: `ordinary`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.opfs-delayed-notice-informed-recovery`,
  bases: realHostBases(),
  variant: `informed-recovery`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.opfs-delayed-notice-unwritten-prefix`,
  bases: realHostBases(),
  variant: `unwritten-prefix`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `src/browser-coordinator.ts`,
  ],
  host: `Real OPFS worker adapters in Chromium`,
  receive: async (request) => {
    if (!host) throw new Error(`Metadata OPFS host did not start`)
    const { browserErrors, ...result } = await host.captureFreshHistory(
      (page) =>
        page.evaluate((input) => window.runSessionGrammarOPFS(input), request),
    )
    const errors = [...(result.cleanupErrors ?? []), ...browserErrors]
    if (errors.length > 0)
      throw new Error(`OPFS session grammar host errors: ${errors.join(`; `)}`)
    return result
  },
})
