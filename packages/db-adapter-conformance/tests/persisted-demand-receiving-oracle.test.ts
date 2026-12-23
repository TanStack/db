/**
 * This oracle owns the promise, for six sync adapters through SQLite
 * persistence, that an exact ordered demand which settled online with durable
 * rows can settle offline from them, checked on the live query after storage
 * closes and reopens. It owns the Query, Electric, PowerSync, TrailBase,
 * Convex and Supabase collection options entries and
 * `../db-sqlite-persistence-core/src/persisted.ts`, listed in `owns` below.
 *
 * ```ts
 * const window = createLiveQueryCollection((q) => q.from({ row: collection }).orderBy(({ row }) => row.rank, `asc`).limit(2))
 * window.preload() // → settles from its saved rows after a reopen, during its own wait or upstream failure, when it settled online before
 *                  // → does not settle from saved rows, when only an overlapping, unfinished, failed or never-requested demand came before
 * ```
 *
 * Each session opens a new file-backed SQLite connection and a fresh SDK.
 *
 * The shared registration in `persisted-demand-receiving-oracle-suite.ts`
 * states the law, grammar and check. This receiver runs each adapter's actual
 * SDK over controlled provider input with `node:sqlite` storage in a fresh
 * temporary directory; the Supabase receiver also crosses Realtime events.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSQLiteCorePersistenceAdapter } from '../../db-sqlite-persistence-core/src'
import { createSerializedNodeSqliteDriver } from '../../db-sqlite-persistence-core/tests/helpers/node-sqlite-driver'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { createQueryPersistedDemandSource } from '../../query-db-collection/tests/persisted-demand-source'
import { createElectricPersistedDemandSource } from '../../electric-db-collection/tests/persisted-demand-source'
import { nativePowerSyncPersistedDemandSource } from '../../powersync-db-collection/tests/persisted-demand-source'
import { openNativeReceivingDatabase } from '../../powersync-db-collection/tests/native-receiving-host'
import { trailBasePersistedDemandSource } from '../../trailbase-db-collection/tests/persisted-demand-source'
import { convexPersistedDemandSource } from '../../convex-db-collection/tests/persisted-demand-source'
import { supabasePersistedDemandSource } from '../../supabase-db-collection/tests/persisted-demand-source'
import { observePersistedDemandReceiving } from './persisted-demand-receiving-driver'
import { registerPersistedDemandReceiving } from './persisted-demand-receiving-oracle-suite'

const factories = {
  'adapter.supabase.persisted-demand.node-sqlite':
    supabasePersistedDemandSource,
  'adapter.query.persisted-demand.node-sqlite':
    createQueryPersistedDemandSource,
  'adapter.electric.persisted-demand.node-sqlite':
    createElectricPersistedDemandSource,
  'adapter.powersync.persisted-demand.node-sqlite':
    nativePowerSyncPersistedDemandSource(openNativeReceivingDatabase),
  'adapter.trailbase.persisted-demand.node-sqlite':
    trailBasePersistedDemandSource,
  'adapter.convex.persisted-demand.node-sqlite': convexPersistedDemandSource,
}
for (const [property, factory] of Object.entries(factories)) {
  registerPersistedDemandReceiving(
    property,
    async (history, id) => {
      const directory = await mkdtemp(join(tmpdir(), `adapter-saved-demand-`))
      return retainOracleCleanupObservation(
        () =>
          observePersistedDemandReceiving(history, id, factory, () => {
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
        `../query-db-collection/src/query.ts#queryCollectionOptions`,
        `../electric-db-collection/src/electric.ts#electricCollectionOptions`,
        `../powersync-db-collection/src/powersync.ts#powerSyncCollectionOptions`,
        `../trailbase-db-collection/src/trailbase.ts#trailBaseCollectionOptions`,
        `../convex-db-collection/src/options.ts#createConvexOptions`,
        `../supabase-db-collection/src/db.ts#supabaseCollectionOptions`,
        `../db-sqlite-persistence-core/src/persisted.ts`,
      ],
      path: `${property}: actual SDK over controlled provider input; fresh file-backed node:sqlite connections`,
      realtime: factory === supabasePersistedDemandSource,
    },
  )
}
