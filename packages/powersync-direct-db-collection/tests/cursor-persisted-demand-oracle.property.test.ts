/**
 * This oracle owns, for the direct PowerSync adapter on Node over disk-backed
 * `node:sqlite`, the promise that only an exact cursor demand that applied and
 * was durably saved can settle offline after reopen. It owns
 * `powerSyncCollectionOptions`, `createSubsetHandlers` and the core
 * `persisted.ts`.
 *
 * ```ts
 * subscription.requestLimitedSnapshot({ orderBy, limit: 2, minValues })
 *   // → after storage reopen, settles offline when this exact cursor demand applied and was durably saved
 *   // → with a changed cursor, gets no coverage from those rows, even when they match
 *   // → after a first confirmed source checkpoint replaced the cache, follows its failed upstream
 *   // → a fresh SDK's initial empty listener does not replace the cache
 * ```
 *
 * Disk-backed Node receiving path for the primary exact cursor coverage law.
 * `cursor-persisted-demand-oracle-suite.ts` states the law and its limits.
 * This receiver adds the installed SDK on Node over controlled HTTP with
 * closed and reopened disk-backed `node:sqlite` connections.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSQLiteCorePersistenceAdapter } from '../../db-sqlite-persistence-core/src'
import { createSerializedNodeSqliteDriver } from '../../db-sqlite-persistence-core/tests/helpers/node-sqlite-driver'
import {
  observeCursorPersistedDemand,
  retainCursorDemandCleanup,
} from './cursor-persisted-demand-driver'
import { registerCursorPersistedDemand } from './cursor-persisted-demand-oracle-suite'

registerCursorPersistedDemand(
  `adapter.powersync-direct.persisted-cursor.node-sqlite`,
  async (history, id) => {
    const directory = await mkdtemp(join(tmpdir(), `ps-direct-cursor-`))
    return retainCursorDemandCleanup(
      () =>
        observeCursorPersistedDemand(history, id, () => {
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
    receivingPath: `Installed SDK on Node 26 over controlled HTTP and closed/reopened disk-backed node:sqlite connections.`,
  },
)
