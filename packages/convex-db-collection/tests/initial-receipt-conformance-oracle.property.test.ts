// @vitest-environment node
/**
 * This oracle owns a Convex Collection's promise for cleanup during its
 * initial receipt, checked on the public snapshot after `cleanup()` and on the
 * process's `unhandledRejection` events. It owns
 * `src/options.ts#createConvexOptions` and `src/subscription.ts#subscribeQuery`.
 *
 * ```ts
 * collection.cleanup() // → the sync run ends with an empty cleaned-up snapshot, when the initial receipt is held or applied
 *                      // → no detached error, when a receipt continuation rejects
 * ```
 *
 * The full law is stated and registered by
 * `registerInitialReceiptConformance` in
 * `powersync-direct-db-collection/tests/initial-receipt-oracle-suite.ts`. This
 * receiver runs it in native Node through the JavaScript, React and wrapped
 * Convex clients.
 *
 * Convex receives the same host-independent initial receipt/cleanup law as the
 * direct adapter. The native child records actual unhandledRejection events;
 * JavaScript, React and wrapped clients all decode real protocol transitions.
 * The controlled receipt is a wrapping acceptance boundary, not evidence of
 * durable storage or transport cancellation. Shared registration owns truth.
 */
import { registerInitialReceiptConformance } from '../../powersync-direct-db-collection/tests/initial-receipt-oracle-suite'
import { observeInitialReceipt } from './initial-receipt-driver'

for (const client of [`javascript`, `react`, `wrapped`] as const) {
  registerInitialReceiptConformance(
    `adapter.convex.initial-receipt.${client}`,
    (history) => observeInitialReceipt(history, client),
    {
      owns: [
        `src/options.ts#createConvexOptions`,
        `src/subscription.ts#subscribeQuery`,
      ],
      limits: `Native Node, installed Convex SDK over a controlled socket, three-key initial results and held/applied receipt cleanup. The wrapper controls receipt rejection; no persistence or browser claim.`,
      receiveFault: (history, fault) =>
        observeInitialReceipt(history, client, fault),
    },
  )
}
