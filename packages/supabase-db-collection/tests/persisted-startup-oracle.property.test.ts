/**
 * This oracle owns the persisted-startup promise of a Supabase Collection: a
 * complete PostgREST result replaces its persisted baseline, checked on the
 * Collection's rows at the first result, after it is durable, after a refresh
 * and after a reopen. It owns `src/db.ts#supabaseCollectionOptions`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...supabaseCollectionOptions(config), persistence })).preload()
 *   // → the source's complete result replaces the saved rows
 *   // → that result is durable before a later refresh, and after a reopen
 *   // → the saved snapshot until that result arrives, when the initial render is network-first
 * ```
 *
 * The shared scoped startup oracle receives Supabase's PostgREST loader. The
 * shared laws, model and cut checks live in
 * `../../db-adapter-conformance/tests/persisted-startup-oracle.ts` and its
 * registration suite; this receiver supplies the Supabase adapter driver over
 * the Query startup grammar and its fetch, disabled and pending origins.
 */
import { registerPersistedStartupConformance } from '../../db-adapter-conformance/tests/persisted-startup-oracle-suite'
import {
  queryStartupHistories,
  queryStartupHistoryArb,
} from '../../query-db-collection/tests/persisted-startup-driver'
import { supabaseStartupAdapter } from './persisted-startup-receiving-driver'

registerPersistedStartupConformance({
  property: `supabase.startup-ownership`,
  adapter: supabaseStartupAdapter,
  owns: [`src/db.ts#supabaseCollectionOptions`],
  histories: queryStartupHistories,
  arbitrary: queryStartupHistoryArb,
  origins: [
    `fetch`,
    `initial-disabled`,
    `initial-pending`,
    `cached-disabled`,
    `cached-pending`,
  ],
  origin: (history) => history.origin,
})
