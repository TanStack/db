/**
 * This oracle owns the vendored Neon adapter's promise to keep the eager
 * live-source sync contract, checked on the Collection at every delivery,
 * wait, failure, restart and final-cleanup checkpoint. It owns
 * `tests/neon/vendor/collection-options.ts`.
 *
 * ```ts
 * collection.preload()                  // → fulfills when the first complete delivery applies; the rows equal it
 *                                       // → rejects with the provider failure and status 'error', when it fails before the first ready
 * collection.health.error.cause         // → the provider failure, with status 'ready' and the rows kept, when it fails after the first ready
 * collection.subscribeChanges(listener) // → each publication is one whole committed batch; the events fold to the current rows
 * collection.cleanup()                  // → the provider subscription is released, at most once
 * ```
 *
 * The installed Neon SDK receives the eager law at the WebSocket boundary.
 * Shared models, generated histories, reach checks and comparison own the
 * expected result. This receiver adds protocol validation and decoding to the
 * controlled raw-subscription owner; it makes no deployed-service claim.
 *
 * The full laws, READY through RENEW, stand beside the shared model in
 * `../src/eager-live-source-oracle.ts`. This file runs them once on plain
 * and once on ordered change content.
 */
import { oracleProperty } from '../../db/tests/oracle-property'
import {
  checkEagerLiveSourceObservations,
  eagerLiveSourceHistories,
  eagerLiveSourceOracle,
} from './eager-live-source-property-oracle'
import { neonSDKDriver } from './neon/neon-sdk-driver'

for (const ordered of [false, true]) {
  const driver = neonSDKDriver(ordered)
  oracleProperty({
    id: ordered
      ? `adapter-conformance.eager-live-source.neon-sdk.ordered`
      : `adapter-conformance.eager-live-source.neon-sdk`,
    owns: [`tests/neon/vendor/collection-options.ts`],
    ...eagerLiveSourceOracle(driver),
    check: checkEagerLiveSourceObservations,
    histories: {
      ...eagerLiveSourceHistories(driver),
      runs: 80,
      fixedSeeds: [2118],
    },
    timeout: 120_000,
  })
}
