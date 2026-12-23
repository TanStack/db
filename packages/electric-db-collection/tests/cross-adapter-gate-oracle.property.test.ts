/**
 * This oracle owns an Electric Collection's promise that a terminal initial-gate
 * failure rejects its load, checked through the real ShapeStream on a fresh
 * load and on a reload. It owns `src/electric.ts#electricCollectionOptions`.
 *
 * ```ts
 * collection.preload() // → rejects, when the shape stream gives up on its initial gate
 * collection.reload()  // → rejects and keeps the retained rows and status, when the initial gate fails terminally
 *                      // → can succeed in a new sync run after that failure
 * ```
 *
 * The shared suite `db-adapter-conformance/tests/eager-reload-oracle-suite.ts`
 * states the full law, model and check. This receiver adds the real
 * ShapeStream over a controlled HTTP service and an app `onError` that
 * returns or throws.
 *
 * Electric receives fresh and reload terminal-gate judgment through the real
 * ShapeStream. A peer's failed cached subscription does not transfer: Electric
 * Collections open independent shapes. The common model/check remain intact.
 */
import { registerEagerGateFailureConformance } from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { crossElectricGateAdapter } from './cross-adapter-gate-driver'

registerEagerGateFailureConformance(
  `adapter.electric.eager-gate-failure`,
  crossElectricGateAdapter,
  {
    owns: [`src/electric.ts#electricCollectionOptions`],
    entries: [`fresh`, `reload`],
  },
)
