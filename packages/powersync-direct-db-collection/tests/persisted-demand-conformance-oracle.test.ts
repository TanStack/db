/**
 * This oracle owns, for the direct PowerSync adapter on Node over disk-backed
 * `node:sqlite`, the promise that only an exact on-demand load that applied
 * and saved its rows can become ready on them after SQLite close and reopen.
 * It owns `powerSyncCollectionOptions`, `createSubsetHandlers` and the core
 * `persisted.ts`.
 *
 * ```ts
 * createLiveQueryCollection((q) => q.from({ row }).where(({ row }) => eq(row.group, 'a'))).preload()
 *   // → after reopen, ready on the saved rows when its own wait passes or its upstream fails, if this exact load reached applied settlement and saved its rows
 *   // → gets no such coverage from rows of an incomplete, failed, overlapping or never-loaded demand
 *   // → a source delete, or a replaced row of a limited window, ends that coverage
 *   // → coverage ends when the first successful nonempty stream load replaces the saved cache; a fresh SDK's empty listener, a failed load or an empty subscription mapper cannot replace it
 * ```
 *
 * Disk-backed node:sqlite receiving path; every session opens a fresh connection.
 * `persisted-demand-oracle-suite.ts` states the law and its limits.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSQLiteCorePersistenceAdapter } from '../../db-sqlite-persistence-core/src'
import { createSerializedNodeSqliteDriver } from '../../db-sqlite-persistence-core/tests/helpers/node-sqlite-driver'
import {
  observeDirectPersistedDemand,
  retainDirectDemandCleanup,
} from './persisted-demand-driver'
import { registerDirectPersistedDemand } from './persisted-demand-oracle-suite'

registerDirectPersistedDemand(
  `adapter.powersync-direct.persisted-demand.node-sqlite`,
  async (history, id) => {
    const directory = await mkdtemp(join(tmpdir(), `ps-direct-demand-`))
    return retainDirectDemandCleanup(
      () =>
        observeDirectPersistedDemand(history, id, () => {
          const database = new DatabaseSync(join(directory, `saved.sqlite`))
          return {
            persistence: {
              adapter: createSQLiteCorePersistenceAdapter({
                driver: createSerializedNodeSqliteDriver(database),
              }),
            },
            close: () => database.close(),
          }
        }),
      [() => rm(directory, { recursive: true, force: true })],
    )
  },
  {
    owns: [
      `src/index.ts#powerSyncCollectionOptions`,
      `src/subsets.ts#createSubsetHandlers`,
      `../db-sqlite-persistence-core/src/persisted.ts`,
    ],
    receivingPath: `Installed PowerSync standalone SDK over controlled HTTP and real disk-backed node:sqlite connections on Node 22 with the package's test-only Map shims. Consumer compatibility still needs the separate SDK release.`,
  },
)
