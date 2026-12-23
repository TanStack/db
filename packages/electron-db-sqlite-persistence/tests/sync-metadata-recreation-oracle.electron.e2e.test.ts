/**
 * This oracle owns, on two Electron renderer IPC adapters over one main-process
 * SQLite host, the promise that a metadata write that applies after its row's
 * delete is dropped, and a metadata-free recreation does not revive it, checked
 * at each committed action in every receiving sync run and in durable storage.
 * It owns `src/renderer.ts`, `src/main.ts`, `src/electron-coordinator.ts` and
 * `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`.
 * The law, its authority and its limits are in
 * `sync-metadata-recreation-campaign-oracle.ts`.
 *
 * ```ts
 * begin(); write({ type: 'delete', key }); metadata.row.set(key, m); commit() // → the set is dropped (decision 23)
 * a later metadata-free update that recreates the row                         // → revives no metadata, in any sync run or in storage
 * a later metadata write, delete, truncate or reset                           // → decides the row's metadata
 * ```
 *
 * Actual Electron coordinator/IPC, then fresh sync runs over its durable cache.
 */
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
