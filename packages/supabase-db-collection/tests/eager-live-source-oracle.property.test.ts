/**
 * This oracle owns `supabaseCollectionOptions`'s promise as an eager live
 * source, checked on the Collection's status, rows, change events and health
 * at every delivery, failure, restart and cleanup. It owns
 * `src/db.ts#supabaseCollectionOptions` and
 * `src/realtime.ts#syncTableSubscription`.
 *
 * ```ts
 * createCollection(supabaseCollectionOptions({ supabase, tableName, keys, syncMode: 'eager' })).preload()
 *                                     // → fulfills with status 'ready' when the first PostgREST read applies; the rows equal it
 *                                     // → rejects with the failure and status 'error', when the read fails before the first ready
 * collection.subscribeChanges(listener) // → each Realtime change publishes once; the events fold to the current rows
 * collection.health                     // → a channel error after ready joins failureReason, with status and rows kept, until the next delivery
 * collection.cleanup()                  // → removes the Realtime channel, at most once
 * ```
 *
 * The shared module
 * `../../db-adapter-conformance/src/eager-live-source-oracle.ts` states the
 * full laws, the model, the history grammar and the check.
 *
 * Supabase receives the shared eager live-source laws through its PostgREST
 * read and Realtime channel boundaries. The shared model owns readiness,
 * committed row publication, failure, cleanup and restart. This receiver
 * controls delivery over the installed Supabase client with a fake HTTP
 * transport and channel. Supabase advertises per-change publication and a
 * retry policy for its Realtime channel, and no listener-before-fetch or
 * transaction evidence capability here.
 */
import { oracleProperty } from '@tanstack/oracles'
import {
  checkEagerLiveSourceObservations,
  eagerLiveSourceHistories,
  eagerLiveSourceOracle,
} from '../../db-adapter-conformance/tests/eager-live-source-property-oracle'
import { supabaseEagerDriver } from './eager-receiving-driver'

oracleProperty({
  id: `adapter-conformance.eager-live-source.supabase`,
  owns: [
    `src/db.ts#supabaseCollectionOptions`,
    `src/realtime.ts#syncTableSubscription`,
  ],
  ...eagerLiveSourceOracle(supabaseEagerDriver),
  check: checkEagerLiveSourceObservations,
  histories: {
    ...eagerLiveSourceHistories(supabaseEagerDriver),
    runs: 100,
    fixedSeeds: [2118],
  },
  timeout: 120_000,
})
