/** Actual Electron coordinator/IPC, then fresh sync runs over its durable cache. */
import { afterAll, beforeAll } from 'vitest'
import { registerMetadataRecreation } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-campaign-oracle'
import { recreationVariants } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-history-oracle'
import { realHostBudget } from '../../db/tests/real-host-budget'
import { receiveElectronScenario } from './atomic-subset-reload-electron-driver'
import { createMetadataElectronFixture } from './sync-metadata-electron-fixture'
import type { MetadataRecreationResult } from '../../db-sqlite-persistence-core/tests/sync-metadata-recreation-record'

let fixture:
  Awaited<ReturnType<typeof createMetadataElectronFixture>> | undefined
beforeAll(async () => {
  fixture = await createMetadataElectronFixture()
}, 120_000)
afterAll(() => fixture?.close())
registerMetadataRecreation({
  property: `sync-metadata-session.electron-recreation`,
  realHost: realHostBudget(),
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
  ],
  variants: recreationVariants,
  receive: (history, fault) =>
    receiveElectronScenario<MetadataRecreationResult>(
      { ...history, ...(fault ? { fault } : {}) },
      fixture!.output,
    ),
})
