/**
 * This oracle owns, on two Electron renderer IPC adapters over one main-process
 * SQLite host, the promise that a stale schema descriptor's local mutations
 * reject with a durability error and leave current-schema state unchanged,
 * checked on the mutation's outcome and the current-schema rows. It owns
 * `src/renderer.ts`, `src/main.ts`, `src/electron-coordinator.ts`,
 * `../node-db-sqlite-persistence/src/node-persistence.ts`,
 * `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.persistCollectionMutationsUnsafe`
 * and `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`. The law, its
 * authority and its limits are in
 * `sync-metadata-schema-local-mutation-oracle.ts`.
 *
 * ```ts
 * collection.insert(row), update or delete from a Collection whose schema a newer resolution replaced // → rejects with a durability error
 *                                                                                                     // → current-schema rows and metadata stay unchanged
 * ```
 *
 * Actual Electron renderer/main factories receive the shared local-mutation judgment.
 */
import { resolve } from 'node:path'
import { afterAll, beforeAll } from 'vitest'
import { registerLocalMutationSchema } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-local-mutation-oracle'
import { realHostBudget } from '../../db/tests/real-host-budget'
import { receiveElectronLocalMutation } from './sync-metadata-schema-factory-electron-driver'
import { createMetadataElectronFixture } from './sync-metadata-electron-fixture'

let fixture:
  Awaited<ReturnType<typeof createMetadataElectronFixture>> | undefined
beforeAll(async () => {
  fixture = await createMetadataElectronFixture({
    fixtureName: `sync-metadata-schema-factory`,
    mainAliases: {
      'better-sqlite3': resolve(
        import.meta.dirname,
        `e2e/reload-class/better-sqlite3-unavailable.cjs`,
      ),
    },
  })
}, 120_000)
afterAll(() => fixture?.close())
registerLocalMutationSchema({
  property: `sync-metadata-session.electron-schema-local-mutation`,
  realHost: realHostBudget(),
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../node-db-sqlite-persistence/src/node-persistence.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.persistCollectionMutationsUnsafe`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
  ],
  host: `Electron renderer factory with its ElectronCollectionCoordinator over the main-process Node factory`,
  receive: (history) => receiveElectronLocalMutation(history, fixture!.output),
})
