/**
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
