/**
 * This file owns `src/OfflineExecutor.ts` for the executor-environment
 * oracle: storage and coordination selection, diagnostics, offline admission,
 * and initialization settlement of `startOfflineExecutor(config)`.
 *
 * ```ts
 * startOfflineExecutor({ storage })    // → uses the supplied storage; otherwise available IndexedDB, then localStorage
 * executor.isOfflineEnabled            // → true only with a store and live leadership, and false after dispose()
 * executor.waitForInit()               // → fulfills, or rejects on a probe, leadership or replay failure; settles across dispose()
 * ```
 *
 * `executor-environment-oracle.ts` states the full laws, the model, the
 * history grammar and the driver. This receiver registers that campaign in
 * its own test unit and names the owned code. Keep bounded initialization
 * observations in a separate receiving unit. A different lifecycle owner's
 * missing-init wait can time out without erasing this owner's named
 * initialization-completion or unhandled-rejection verdict.
 */
import { registerExecutorEnvironment } from './executor-environment-oracle'

registerExecutorEnvironment({ owns: [`src/OfflineExecutor.ts`] })
