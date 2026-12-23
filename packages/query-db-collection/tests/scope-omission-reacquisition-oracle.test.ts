// @vitest-environment jsdom
/**
 * This oracle owns a persisted on-demand Query Collection's promise that a
 * complete scoped omission ends a direct row's lifetime while a distinct
 * retained Query stays usable, checked on the Collection's rows after each
 * scope loads. It owns `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * collection.utils.writeUpsert({ id: 'x', value: 1, category })  // → removed when a later complete response for scope A omits x
 * createLiveQueryCollection(scopeBQuery).preload()                // → the Collection projects B's retained response, x included when it holds x
 * ```
 *
 * The shared module `scope-omission-reacquisition-oracle.ts` states the law,
 * its authority, model and limits. This receiver runs it on a controlled
 * storage host and on real Node SQLite, one law per host.
 */
import { describe } from 'vitest'
import { oracleProperty } from '../../db/tests/oracle-property'
import { oracleCellId } from '../../db/tests/oracle-config'
import { createStartupHost } from '../../db-adapter-conformance/tests/persisted-startup-host'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { observeScope, options } from './scope-omission-reacquisition-oracle'

for (const host of ['controlled', 'node-sqlite'] as const)
  describe(host, () => {
    const receive: Parameters<typeof options>[0] = async (h, id, observe) => {
      const storage = createStartupHost(host)
      await withOracleCleanup(
        () => observeScope(storage.persistence, h, id, observe),
        [() => storage.close()],
      )
    }
    const property = options(receive, host)
    oracleProperty({
      owns: ['src/query.ts#queryCollectionOptions'],
      ...property,
      // One law per storage host, each with its own cell id.
      id: oracleCellId(property.id, host),
      check: (h, trace, expected) => property.check(h, trace, expected),
    })
  })
