/**
 * This oracle owns, for the direct PowerSync adapter on Node in eager mode,
 * the shared eager live-source laws: readiness, row fidelity, coherent
 * publications, retried-failure health and release of SDK resources. It owns
 * `powerSyncCollectionOptions`.
 *
 * ```ts
 * await collection.preload()      // → fulfills with status 'ready' once the first complete delivery applies; the rows equal it, values unchanged
 * collection.subscribeChanges(cb) // → each publication is one whole committed state; folded, the events give the current rows
 * collection.status               // → after ready, a retried connection failure keeps 'ready' and the rows; health shows it until a successor checkpoint, changed or unchanged, recovers
 * await collection.cleanup()      // → releases each SDK listener and lease exactly once; a restart is a fresh sync run
 * ```
 *
 * Node receives the shared eager judgment through the real standalone SDK.
 * `db-adapter-conformance/src/eager-live-source-oracle.ts` states the laws,
 * and `eager-live-source-oracle.ts` registers the direct adapter's receiver.
 */
import { registerDirectEagerSource } from './eager-live-source-oracle'

registerDirectEagerSource(
  `adapter-conformance.eager-live-source.powersync-direct`,
  {
    owns: [`src/index.ts#powerSyncCollectionOptions`],
  },
)
