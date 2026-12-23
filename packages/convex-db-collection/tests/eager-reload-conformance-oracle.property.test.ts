/**
 * This oracle owns a Convex Collection's eager reload promise: a complete
 * query result replaces the retained rows, checked before source entry and on
 * `reload()`'s fulfillment. It owns `src/options.ts#createConvexOptions` and
 * `src/subscription.ts#subscribeQuery`.
 *
 * ```ts
 * collection.reload()    // → the previous public rows remain, before the new run's source entry
 *                        // → exactly the new complete result's rows and values, including an empty one
 * collection.insert(row) // → follows the accepted-versus-applied sync contract until it settles, when it persists during the reload
 * ```
 *
 * The full law is stated and registered by `registerEagerReloadConformance`
 * in `db-adapter-conformance/tests/eager-reload-oracle-suite.ts`, with its
 * model in `eager-reload-oracle.ts`. This receiver runs it through both Convex
 * SDK clients and an `onUpdate`-only wrapper.
 *
 * Convex's query is complete within its authored arguments. Its fresh and
 * reloaded results therefore receive the shared complete-result judgment,
 * including empty replacement and an optimistic mutation held at acceptance.
 * No complete-table union or stream ownership rule is inferred. The shared
 * registration owns the model, grammar, reach and corrupted-observation checks.
 */
import { registerEagerReloadConformance } from '../../db-adapter-conformance/tests/eager-reload-oracle-suite'
import { convexEagerReloadAdapter } from './eager-reload-driver'

for (const client of [`javascript`, `react`, `wrapped`] as const) {
  registerEagerReloadConformance(
    `adapter.convex.eager-reload.${client}`,
    convexEagerReloadAdapter(client),
    {
      owns: [
        `src/options.ts#createConvexOptions`,
        `src/subscription.ts#subscribeQuery`,
      ],
      replacement: `truncate`,
    },
  )
}
