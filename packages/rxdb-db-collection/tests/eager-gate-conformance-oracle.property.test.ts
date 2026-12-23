/**
 * This oracle owns an RxDB Collection's eager initial-gate promise when the
 * first storage query or the change stream fails terminally, checked on what
 * `preload()` and `reload()` return and on the rows and status after them.
 * It owns `src/rxdb.ts#rxdbCollectionOptions`.
 *
 * ```ts
 * createCollection(rxdbCollectionOptions({ rxCollection })).preload() // → rejects, when the first storage query or the change stream fails terminally
 * collection.reload()                                                 // → rejects and keeps the retained rows and status, when the new run's initial gate fails terminally
 *                                                                     // → a later new sync run can succeed: status 'ready' with its rows
 * ```
 *
 * `registerEagerGateFailureConformance` in
 * `db-adapter-conformance/tests/eager-reload-oracle-suite.ts` states the full
 * law and registers it. This receiver runs it in Node on the `fresh` and
 * `reload` entries, over installed RxDB memory storage whose first query or
 * change stream a controlled wrapper fails.
 *
 * Real RxDB query and change stream boundaries receive the shared gate law.
 */
import { registerEagerGateFailureConformance } from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { rxdbEagerGateAdapter } from './eager-gate-driver'

registerEagerGateFailureConformance(
  `adapter.rxdb.eager-gate`,
  rxdbEagerGateAdapter,
  {
    entries: [`fresh`, `reload`],
    owns: [`src/rxdb.ts#rxdbCollectionOptions`],
  },
)
