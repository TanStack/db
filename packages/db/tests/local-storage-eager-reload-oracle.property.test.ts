/**
 * This receiver owns `localStorageCollectionOptions` over the documented
 * custom Storage API, for the shared eager-reload law, checked on the rows a
 * fresh load or a reload shows. It owns
 * `src/local-storage.ts#localStorageCollectionOptions`.
 *
 * ```ts
 * collection.preload() // → exactly the complete stored snapshot's rows and values
 * collection.reload()
 *   // → before the new sync run enters, the previous public rows
 *   // → after it, the complete new snapshot, with deleted keys gone
 * ```
 *
 * The full law lives in
 * `packages/db-adapter-conformance/tests/eager-reload-oracle.ts`; this file
 * adds the Node host and an in-memory Storage.
 *
 * Fresh and reloaded complete LocalStorage snapshots receive the shared eager
 * reload judgment. The shared owner supplies all expected rows, generated
 * histories, reach obligations and hostile replacement controls. This Node
 * receiver exercises the documented custom Storage API; native Storage has a
 * separate receiving registration using the same owner and driver.
 */
import { registerEagerReloadConformance } from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { localStorageEagerReloadAdapter } from './local-storage-eager-reload-driver'

registerEagerReloadConformance(
  `adapter.local-storage.eager-reload.node`,
  localStorageEagerReloadAdapter(),
  { owns: [`src/local-storage.ts#localStorageCollectionOptions`] },
)
