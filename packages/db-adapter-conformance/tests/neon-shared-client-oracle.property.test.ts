/**
 * This oracle owns the vendored Neon adapter's promise that two exact-query
 * Collections share one reusable client independently, checked on each
 * Collection's rows and status after every answer and cleanup. It owns
 * `tests/neon/vendor/collection-options.ts`.
 *
 * ```ts
 * createCollection(realtimeCollectionOptions({ client, query }))  // → shows only its own query's latest complete answer
 * peer.cleanup()                                                  // → the survivor keeps its readiness, rows and later delivery
 *                                                                 // → the peer's subscription and callbacks are released once
 * ```
 *
 * One actual SDK client receives the exact-query shared lifetime judgment.
 *
 * The shared registration in `neon/neon-shared-client-oracle-suite.ts` states
 * the law, model and check. This receiver runs the installed Neon SDK over a
 * controlled v2 WebSocket in Node.
 */
import { registerNeonSharedClient } from './neon/neon-shared-client-oracle-suite'
import { observeNeonSharedClient } from './neon/neon-shared-client-driver'

registerNeonSharedClient(
  `adapter.neon.shared-client.sdk`,
  observeNeonSharedClient,
  { owns: [`tests/neon/vendor/collection-options.ts`] },
)
