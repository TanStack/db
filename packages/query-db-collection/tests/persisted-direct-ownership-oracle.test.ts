/** Controlled and real SQLite receivers of the primary ownership judgment. */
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
