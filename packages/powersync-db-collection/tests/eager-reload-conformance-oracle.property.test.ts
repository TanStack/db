/**
 * This oracle owns PowerSync's promise that a complete eager result replaces
 * its retained rows, checked on the Collection before the source result enters
 * and after it applies, over real local SQLite. It owns
 * `src/powersync.ts#powerSyncCollectionOptions`.
 *
 * ```ts
 * collection.reload() // → the previous rows stay until the new sync run delivers a complete result
 *                     // → then that result's rows and values, with omitted keys deleted
 * ```
 *
 * The law, its model and its check live in
 * `db-adapter-conformance/tests/eager-reload-oracle.ts` and its suite.
 *
 * PowerSync receives complete eager reload replacement through local SQLite.
 */
import { registerEagerReloadConformance } from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { powerSyncEagerReloadAdapter } from './eager-reload-driver'

registerEagerReloadConformance(
  `adapter.powersync.eager-reload`,
  powerSyncEagerReloadAdapter,
  {
    owns: [`src/powersync.ts#powerSyncCollectionOptions`],
  },
)
