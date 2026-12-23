// @vitest-environment node
/**
 * This oracle owns, on real OPFS worker adapters in Chromium, the sync metadata
 * session receiving laws of `sync-metadata-named-detail-grammar-oracle.ts`,
 * `sync-metadata-coherent-read-grammar-oracle.ts`,
 * `sync-metadata-coherent-late-journal-grammar-oracle.ts`,
 * `sync-metadata-delayed-notice-grammar-oracle.ts`,
 * `sync-metadata-peer-truncate-grammar-oracle.ts`,
 * `sync-metadata-overlap-grammar-oracle.ts`,
 * `sync-metadata-guarded-order-grammar-oracle.ts`,
 * `sync-metadata-guarded-cancellation-campaign-oracle.ts`, checked on this
 * tab's source reads (`metadata.row.get`), its rows and the stored metadata
 * after every step. It owns `../db-sqlite-persistence-core/src/persisted.ts`,
 * `../db-sqlite-persistence-core/src/broadcast-coordinator.ts` and
 * `src/browser-coordinator.ts`. Each module states its law, authority and
 * limits.
 *
 * ```ts
 * peer deletes row 1 in X with its notice withheld; this tab reconciles through X     // → a held seed keeps row 1; the read infers only X's durable delete
 * X's notice arrives after a local update N of row 1                                  // → N keeps the kind and merged row it was issued with
 * N writes no metadata                                                                // → row 1 keeps its metadata
 * a later unknown read                                                                // → judges only the stored objects that changed (D15)
 * peer writes M after this tab's recovery response, before the recovery reads storage // → the metadata the read infers wins over M
 * a read that finds only metadata this tab already knows                              // → supplies no authority against M
 * ```
 *
 * Real OPFS and Browser coordinator receiver of the existing session judgment.
 */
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
import { realHostBudget } from '../../db/tests/real-host-budget'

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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
  realHost: realHostBudget(),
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
