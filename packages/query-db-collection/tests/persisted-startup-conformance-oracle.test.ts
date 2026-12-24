/**
 * This oracle owns the Query receiver of the persisted-startup law: a complete
 * eager Query result replaces the persisted baseline, checked on the
 * Collection's rows at the first result, after it is durable, after a refresh
 * and after a reopen. It owns `src/query.ts#queryCollectionOptions`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ ...queryCollectionOptions(options), persistence })).preload() // → the fetched result replaces the saved rows, durable before a later refresh
 * queryCollectionOptions({ ...options, initialData, enabled: false })                                     // → initialData replaces the saved rows
 * queryClient.fetchQuery({ queryKey, queryFn })                                                           // → that cached result replaces the saved rows, when it settles before the Collection starts
 * ```
 *
 * The shared suite `persisted-startup-oracle-suite.ts` and its model in
 * `persisted-startup-oracle.ts` state the full laws and limits. This receiver
 * adds the Query origins: a fetch, initialData and a cached result, each with
 * a disabled or a pending Query.
 *
 * Query receives the shared persistence law, including its cache origins.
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
