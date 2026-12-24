/**
 * This oracle owns, on two Electron renderer IPC adapters over one main-process
 * SQLite host, the promise that a Collection keeps its originating schema-bound
 * adapter after another Collection resolves the same logical ID, and its stale
 * durable operations cannot change current-schema data, checked on the
 * current-schema rows and on each operation's outcome. It owns
 * `src/renderer.ts`, `src/main.ts`, `src/electron-coordinator.ts`,
 * `../node-db-sqlite-persistence/src/node-persistence.ts`,
 * `../db-sqlite-persistence-core/src/persisted.ts` and
 * `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`. The law, its
 * authority and its limits are in
 * `sync-metadata-schema-factory-campaign-oracle.ts`.
 *
 * ```ts
 * a stale Collection reads, writes directly or applies source work after a newer schema resolution // → rejects without changing current-schema data
 * same-schema source work                                                                          // → becomes completely durable, or rejects with the named durability failure and admits no suffix
 * ```
 *
 * Actual Electron renderer/main factories receive the shared schema judgment.
 */
import { resolve } from 'node:path'
import { afterAll, beforeAll } from 'vitest'
import { registerSchemaFactory } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-campaign-oracle'
import { realHostBudget } from '../../db/tests/real-host-budget'
import { receiveElectronSchemaFactory } from './sync-metadata-schema-factory-electron-driver'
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
registerSchemaFactory({
  property: `sync-metadata-session.electron-schema-factory`,
  realHost: realHostBudget(),
  owns: [
    `src/renderer.ts`,
    `src/main.ts`,
    `src/electron-coordinator.ts`,
    `../node-db-sqlite-persistence/src/node-persistence.ts`,
    `../db-sqlite-persistence-core/src/persisted.ts`,
    `../db-sqlite-persistence-core/src/sqlite-core-adapter.ts`,
  ],
  receive: (history, fault) =>
    receiveElectronSchemaFactory(history, fixture!.output, fault),
})
