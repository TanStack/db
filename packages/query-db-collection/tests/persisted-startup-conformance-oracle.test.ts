/** Query receives the shared persistence law, including its cache origins.
 * Already-available initial/cache results cannot be delivered after restore;
 * fetched answers exercise both schedules. Pending origins hold queryFn until
 * after the startup durable comparison, so refetch cannot conceal the defect.
 */
import { describe } from 'vitest'
import { registerPersistedStartupConformance } from '../../db-adapter-conformance/tests/persisted-startup-oracle-suite'
import {
  queryStartupAdapter,
  queryStartupHistories,
  queryStartupHistoryArb,
} from './persisted-startup-driver'

// Keep registration visible to Vitest's static typecheck collector as well
// as its runtime collector; the shared suite registers the actual law checks.
describe(`persisted startup conformance: Query`, () => {
  registerPersistedStartupConformance({
    property: `query.startup-ownership`,
    adapter: queryStartupAdapter,
    // The receiving path judges persisted startup through this adapter entry.
    // The shared model owns replacement; this list lets the gap CLI credit it.
    owns: [`src/query.ts#queryCollectionOptions`],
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
})
