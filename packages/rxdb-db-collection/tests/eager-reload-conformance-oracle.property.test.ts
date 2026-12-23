/**
 * This oracle owns an RxDB Collection's promise that a complete eager result
 * replaces its retained rows on `reload()`, checked on the Collection before
 * the new sync run's result enters and after it applies. It owns
 * `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * collection.reload() // → the previous rows stay until the new sync run delivers a complete result
 *                     // → then that result's rows and values, with omitted keys deleted
 * ```
 *
 * `registerEagerReloadConformance` in
 * `db-adapter-conformance/tests/eager-reload-oracle-suite.ts` registers the
 * law, which `eager-reload-oracle.ts` states. This receiver runs it through
 * the real local RxDB SDK in `eager-reload-driver.ts`.
 *
 * RxDB receives complete eager reload replacement through its real local SDK.
 */
import { registerEagerReloadConformance } from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { rxdbEagerReloadAdapter } from './eager-reload-driver'

registerEagerReloadConformance(
  `adapter.rxdb.eager-reload`,
  rxdbEagerReloadAdapter,
  {
    owns: [`src/rxdb.ts#rxdbCollectionOptions`],
  },
)
