/**
 * This oracle owns the vendored Neon adapter's promise that cleanup ends an
 * eager sync run whose initial applied receipt is held or has applied,
 * checked on the Collection after `cleanup()` settles. It owns
 * `tests/neon/vendor/collection-options.ts`.
 *
 * ```ts
 * collection.cleanup() // → status 'cleaned-up' with no rows, while the initial receipt is held or after it applied
 *                      // → no detached rejection after it settles, when the held receipt rejects
 * ```
 *
 * Actual SDK and native Node errors receive the shared receipt cleanup law.
 *
 * The shared registration in
 * `../../powersync-direct-db-collection/tests/initial-receipt-oracle-suite.ts`
 * states the law, model and check. This receiver runs the installed Neon SDK
 * over a controlled v2 WebSocket through the real persisted wrapper.
 */
import { registerInitialReceiptConformance } from '../../powersync-direct-db-collection/tests/initial-receipt-oracle-suite'
import { observeNeonInitialReceiptNode } from './neon/neon-initial-receipt-node-driver'

registerInitialReceiptConformance(
  `adapter.neon.initial-receipt-cleanup.sdk`,
  observeNeonInitialReceiptNode,
  {
    owns: [`tests/neon/vendor/collection-options.ts`],
    receiveFault: observeNeonInitialReceiptNode,
    limits: `Installed Neon SDK over controlled v2 WebSocket, real persisted wrapper and controlled memory storage; a genuine deferred source receipt held before admission by persisted restore, cleanup held/after application and native Node rejection events. No SQLite durability, process restart or deployed service claim.`,
  },
)
