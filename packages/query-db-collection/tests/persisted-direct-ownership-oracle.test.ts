/**
 * This oracle owns a persisted Query Collection's promise that a direct row
 * keeps or loses its value and source ownership by fetch and write order,
 * checked on its rows and stored rows at the first eager result. It owns
 * `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * collection.utils.writeInsert({ id: 'x', value: 1 }) // → a later complete fetch replaces the row, and its source owns it
 *                                                     // → a fetch that started earlier keeps the row, with no source owner
 *                                                     // → a later complete fetch that omits x removes it
 * collection.utils.refetch()                          // → each sync write declares insert, update or delete
 * ```
 *
 * The shared module `persisted-direct-ownership-oracle.ts` states the full
 * laws, model and limits. This receiver runs them on a controlled storage host
 * and on real Node SQLite, one law per host.
 *
 * Controlled and real SQLite receivers of the primary ownership judgment.
 */
import { describe } from 'vitest'
import { oracleProperty } from '../../db/tests/oracle-property'
import { oracleCellId } from '../../db/tests/oracle-config'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { createStartupHost } from '../../db-adapter-conformance/tests/persisted-startup-host'
import { persistedDirectOwnershipOptions } from './persisted-direct-ownership-oracle'
import { observePersistedDirectOwnership } from './persisted-direct-ownership-driver'

for (const host of ['controlled', 'node-sqlite'] as const)
  describe(host, () => {
    const options = persistedDirectOwnershipOptions(async (h, id, observe) => {
      const storage = createStartupHost(host)
      await withOracleCleanup(async () => {
        await observePersistedDirectOwnership(
          storage.persistence,
          h,
          id,
          observe,
        )
      }, [() => storage.close()])
    }, host)
    oracleProperty({
      owns: ['src/query.ts#queryCollectionOptions'],
      ...options,
      // One law per storage host, each with its own cell id.
      id: oracleCellId(options.id, host),
      check: (h, trace, expected) => options.check(h, trace, expected),
    })
  })
