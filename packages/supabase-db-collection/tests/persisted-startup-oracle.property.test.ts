/** The shared scoped startup oracle receives Supabase's PostgREST loader. */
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
