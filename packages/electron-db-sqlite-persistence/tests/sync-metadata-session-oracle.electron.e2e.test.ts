/**
 * This oracle owns, on two Electron renderer IPC adapters over one main-process
 * SQLite host, the sync metadata session receiving laws of
 * `sync-metadata-named-detail-grammar-oracle.ts`,
 * `sync-metadata-coherent-read-grammar-oracle.ts`,
 * `sync-metadata-coherent-late-journal-grammar-oracle.ts`,
 * `sync-metadata-delayed-notice-grammar-oracle.ts`,
 * `sync-metadata-peer-truncate-grammar-oracle.ts`,
 * `sync-metadata-overlap-grammar-oracle.ts`, checked on this tab's source reads
 * (`metadata.row.get`), its rows and the stored metadata after every step. It
 * owns `src/renderer.ts`, `src/main.ts`, `src/electron-coordinator.ts` and
 * `../db-sqlite-persistence-core/src/persisted.ts`. Each module states its law,
 * authority and limits.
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
 * Renderer/main receiving path for queued absent-row metadata (legacy reads).
 */
import { afterAll, beforeAll } from 'vitest'
import { registerOverlapGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-overlap-grammar-oracle'
import { registerNamedDetailGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-named-detail-grammar-oracle'
import { registerCoherentReadGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-coherent-read-grammar-oracle'
import { registerLateJournalGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-coherent-late-journal-grammar-oracle'
import { registerDelayedNoticeGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-delayed-notice-grammar-oracle'
import { registerPeerTruncateGrammar } from '../../db-sqlite-persistence-core/tests/sync-metadata-peer-truncate-grammar-oracle'
import { realHostBudget } from '../../db/tests/real-host-budget'
import { receiveElectronScenario } from './atomic-subset-reload-electron-driver'
import { createMetadataElectronFixture } from './sync-metadata-electron-fixture'
import type { SessionGrammarResult } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-grammar-host'

/** The main process adds its cleanup errors to every renderer result. */
type ElectronSessionResult = SessionGrammarResult & {
  cleanupErrors?: ReadonlyArray<string>
}

let fixture:
  Awaited<ReturnType<typeof createMetadataElectronFixture>> | undefined
beforeAll(async () => {
  fixture = await createMetadataElectronFixture()
}, 120_000)
afterAll(() => fixture?.close())
registerLateJournalGrammar({
  property: `sync-metadata-session.electron-coherent-late-journal`,
  realHost: realHostBudget(),
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  host: `Two Electron renderer IPC adapters over one main-process SQLite host`,
  receive: (request) =>
    receiveElectronScenario<ElectronSessionResult>(request, fixture!.output),
})
registerNamedDetailGrammar({
  property: `sync-metadata-session.electron-named-detail`,
  realHost: realHostBudget(),
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  host: `Two Electron renderer IPC adapters over one main-process SQLite host`,
  receive: (request) =>
    receiveElectronScenario<ElectronSessionResult>(request, fixture!.output),
})
registerCoherentReadGrammar({
  property: `sync-metadata-session.electron-coherent-read`,
  realHost: realHostBudget(),
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  host: `Two Electron renderer IPC adapters over one main-process SQLite host`,
  receive: (request) =>
    receiveElectronScenario<ElectronSessionResult>(request, fixture!.output),
})
registerPeerTruncateGrammar({
  property: `sync-metadata-session.electron-peer-source-truncate`,
  realHost: realHostBudget(),
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts`,
  ],
  host: `Two Electron renderer IPC adapters over one main-process SQLite host`,
  receive: (request) =>
    receiveElectronScenario<ElectronSessionResult>(request, fixture!.output),
})
registerOverlapGrammar({
  property: `sync-metadata-session.electron-overlap`,
  realHost: realHostBudget(),
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  host: `Two Electron renderer IPC adapters over one main-process SQLite host`,
  receive: (request) =>
    receiveElectronScenario<ElectronSessionResult>(request, fixture!.output),
})
registerDelayedNoticeGrammar({
  property: `sync-metadata-session.electron-delayed-notice-dropped-row`,
  realHost: realHostBudget(),
  variant: `dropped-row`,
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  host: `Two Electron renderer IPC adapters over one main-process SQLite host`,
  receive: (request) =>
    receiveElectronScenario<ElectronSessionResult>(request, fixture!.output),
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.electron-delayed-notice`,
  realHost: realHostBudget(),
  variant: `ordinary`,
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  host: `Two Electron renderer IPC adapters over one main-process SQLite host`,
  receive: (request) =>
    receiveElectronScenario<ElectronSessionResult>(request, fixture!.output),
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.electron-delayed-notice-informed-recovery`,
  realHost: realHostBudget(),
  variant: `informed-recovery`,
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  host: `Two Electron renderer IPC adapters over one main-process SQLite host`,
  receive: (request) =>
    receiveElectronScenario<ElectronSessionResult>(request, fixture!.output),
})

registerDelayedNoticeGrammar({
  property: `sync-metadata-session.electron-delayed-notice-unwritten-prefix`,
  realHost: realHostBudget(),
  variant: `unwritten-prefix`,
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
  ],
  host: `Two Electron renderer IPC adapters over one main-process SQLite host`,
  receive: (request) =>
    receiveElectronScenario<ElectronSessionResult>(request, fixture!.output),
})
