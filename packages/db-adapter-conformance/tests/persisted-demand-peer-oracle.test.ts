/**
 * This oracle owns the Convex and Supabase adapters' promise, through SQLite
 * persistence, that a finite provider prefix cannot erase saved rows beyond
 * it, checked on two live queries and on reopened file-backed storage. It
 * owns `../convex-db-collection/src/options.ts#createConvexOptions`,
 * `../supabase-db-collection/src/db.ts#supabaseCollectionOptions` and
 * `../db-sqlite-persistence-core/src/persisted.ts`.
 *
 * ```ts
 * const window = (n) => createLiveQueryCollection((q) => q.from({ row: collection }).orderBy(({ row }) => row.rank, `asc`).limit(n))
 * window(2).preload() // → the provider's finite prefix; durable rows beyond that prefix stay saved
 * window(5).preload() // → settles offline from its saved rows after that prefix, when it settled online before
 * ```
 *
 * Actual Convex SDK and fresh file-backed SQLite connections in each sync run.
 *
 * The shared registration in `persisted-demand-peer-oracle-suite.ts` states
 * the law, grammar and check. This receiver runs each adapter's actual SDK
 * over controlled provider delivery, with `node:sqlite` storage closed and
 * reopened in a fresh temporary directory.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSQLiteCorePersistenceAdapter } from '../../db-sqlite-persistence-core/src'
import { createSerializedNodeSqliteDriver } from '../../db-sqlite-persistence-core/tests/helpers/node-sqlite-driver'
import { convexPersistedDemandSource } from '../../convex-db-collection/tests/persisted-demand-source'
import { supabasePersistedDemandSource } from '../../supabase-db-collection/tests/persisted-demand-source'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { observePersistedDemandPeer } from './persisted-demand-peer-driver'
import { registerPersistedDemandPeer } from './persisted-demand-peer-oracle-suite'

const sources = {
  'adapter.convex.persisted-demand-peer.node-sqlite':
    convexPersistedDemandSource,
  'adapter.supabase.persisted-demand-peer.node-sqlite':
    supabasePersistedDemandSource,
}
for (const [property, source] of Object.entries(sources))
  registerPersistedDemandPeer(
    property,
    async (history, id) => {
      const directory = await mkdtemp(join(tmpdir(), `adapter-saved-peer-`))
      return retainOracleCleanupObservation(
        () =>
          observePersistedDemandPeer(
            history,
            id,
            source,
            () => {
              const database = new DatabaseSync(join(directory, `saved.sqlite`))
              return {
                persistence: {
                  adapter: createSQLiteCorePersistenceAdapter({
                    driver: createSerializedNodeSqliteDriver(database),
                  }),
                },
                close: () => database.close(),
              }
            },
            source === supabasePersistedDemandSource ? 2 : 4,
          ),
        [() => rm(directory, { recursive: true, force: true })],
      )
    },
    {
      owns: [
        `../convex-db-collection/src/options.ts#createConvexOptions`,
        `../supabase-db-collection/src/db.ts#supabaseCollectionOptions`,
        `../db-sqlite-persistence-core/src/persisted.ts`,
      ],
      path: `Actual adapter SDK over controlled provider delivery and closed/reopened file-backed node:sqlite`,
    },
  )
