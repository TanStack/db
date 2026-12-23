// @vitest-environment node
/**
 * This oracle owns the deferred-baseline acceptance promise of a Convex
 * Collection persisted in real Node SQLite. It owns
 * `src/options.ts#createConvexOptions` and
 * `../db-sqlite-persistence-core/src/persisted.ts`.
 *
 * ```ts
 * await whenSyncAccepted(receipt) // → SQLite holds that revision, the baseline for its successor, before application
 * collection.base.values()        // → the rows from before the revisions, while an optimistic transaction is pending
 * await tx.when('settled')        // → base rows equal the last revision
 * ```
 *
 * Installed SDK and real Node SQLite receive the shared acceptance judgment.
 * The full law, its histories and its check live in
 * `lazy-persisted-acceptance-oracle-suite.ts` and
 * `lazy-deferred-baseline-oracle.ts`. This receiver adds the host: the
 * installed Convex SDK over controlled WebSocket transitions, and an in-memory
 * `node:sqlite` database through the SQLite core persistence adapter.
 */
import { DatabaseSync } from 'node:sqlite'
import { createSQLiteCorePersistenceAdapter } from '../../db-sqlite-persistence-core/src'
import { createSerializedNodeSqliteDriver } from '../../db-sqlite-persistence-core/tests/helpers/node-sqlite-driver'
import { observePersistedAcceptance } from './lazy-persisted-acceptance-driver'
import { registerPersistedAcceptance } from './lazy-persisted-acceptance-oracle-suite'

registerPersistedAcceptance(
  `convex.lazy-persisted-acceptance.node-sqlite`,
  (history, id) =>
    observePersistedAcceptance(history, id, () => {
      const database = new DatabaseSync(`:memory:`)
      return {
        persistence: {
          adapter: createSQLiteCorePersistenceAdapter({
            driver: createSerializedNodeSqliteDriver(database),
          }),
        },
        close: () => database.close(),
      }
    }),
  {
    owns: [
      `src/options.ts#createConvexOptions`,
      `../db-sqlite-persistence-core/src/persisted.ts`,
    ],
    path: `Installed Convex SDK over controlled WebSocket transitions and Node SQLite`,
  },
)
