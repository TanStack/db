/**
 * This oracle owns TrailBase's promise under the shared eager initial-gate
 * law through the installed `trailbase` SDK, checked on the Collection when
 * the load settles. It owns `src/trailbase.ts#trailBaseCollectionOptions`.
 *
 * ```ts
 * collection.preload() // → rejects, when the initial list or subscription fails terminally
 * collection.reload()  // → rejects and keeps the retained rows and status, when the initial gate fails terminally
 *                      // → can succeed in a new sync run after that failure
 * ```
 *
 * `eager-reload-oracle-suite.ts` in `packages/db-adapter-conformance` states
 * the law above `registerEagerGateFailureConformance`.
 *
 * Installed SDK list/subscription failures receive the shared initial gate law.
 */
import { registerEagerGateFailureConformance } from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { trailBaseSdkGateAdapter } from './sdk-eager-reload-driver'

registerEagerGateFailureConformance(
  `adapter.trailbase.eager-gate.sdk`,
  trailBaseSdkGateAdapter,
  {
    owns: [`src/trailbase.ts#trailBaseCollectionOptions`],
  },
)
