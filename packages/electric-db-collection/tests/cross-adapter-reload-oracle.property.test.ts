/**
 * This oracle owns an Electric Collection's promise that a complete eager
 * result replaces its retained rows, checked through the installed Electric
 * SDK before the result enters and when the reload settles. It owns
 * `src/electric.ts#electricCollectionOptions`.
 *
 * ```ts
 * collection.reload() // → the previous rows stay until the new sync run delivers a complete result
 *                     // → then that result's rows and values, with omitted keys deleted
 * ```
 *
 * The shared suite `db-adapter-conformance/tests/eager-reload-oracle-suite.ts`
 * states the full law, model and check. This receiver adds the real
 * ShapeStream and HTTP protocol, and its calibration omits the truncate that
 * replaces the retained rows.
 *
 * Installed Electric SDK receives the existing complete-result judgment.
 */
import { registerEagerReloadConformance } from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { crossElectricReloadAdapter } from './cross-adapter-reload-driver'

registerEagerReloadConformance(
  `adapter.electric.eager-reload`,
  crossElectricReloadAdapter,
  {
    owns: [`src/electric.ts#electricCollectionOptions`],
    replacement: `truncate`,
  },
)
