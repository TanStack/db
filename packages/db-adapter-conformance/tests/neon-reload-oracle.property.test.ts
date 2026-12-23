/**
 * This oracle owns the vendored Neon adapter's promise that a complete eager
 * reload result replaces the retained rows, checked on the Collection before
 * the source result enters and after it applies. It owns
 * `tests/neon/vendor/collection-options.ts`.
 *
 * ```ts
 * collection.reload() // → the previous rows stay until the new sync run delivers a complete result
 *                     // → then the rows and values of that result, with omitted keys deleted
 * ```
 *
 * Neon receives the shared complete eager-reload law through its installed
 * SDK. No persistence wrapper can supply a missing replacement declaration.
 * The shared model, grammar, fulfillment cut and checker supply all judgments.
 *
 * The shared registration in `eager-reload-oracle-suite.ts` states the full
 * law, including a persisting optimistic insert. This receiver declares that
 * Neon replaces by `truncate`.
 */
import { registerEagerReloadConformance } from './eager-reload-oracle-suite'
import { neonReloadAdapter } from './neon/neon-reload-driver'

registerEagerReloadConformance(
  `adapter.neon.eager-reload.sdk`,
  neonReloadAdapter,
  {
    owns: [`tests/neon/vendor/collection-options.ts`],
    replacement: `truncate`,
  },
)
