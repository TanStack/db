/** Renderer/main receiving path for queued absent-row metadata (legacy reads). */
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
