/**
 * This oracle owns Solid's `useLiveQuery` under the shared binding laws: its
 * rows, status, retention, pooling, query identity, result shape and window
 * moves, checked at each settled Solid cut through the conformance driver. It
 * owns `src/useLiveQuery.ts#useLiveQuery`.
 *
 * ```ts
 * const result = useLiveQuery((q) => q.from({ items }).where(({ items }) => gt(items.age, minAge())))
 * result()                                                 // → its live-query Collection's rows for the current minAge(), after each settled change
 * useLiveQuery(() => null).status                          // → 'disabled', with data, state and collection undefined
 * useLiveQuery(() => ({ query, pool: pooledLiveQueries })) // → one source subscription shared with the other pooled bindings
 * useLiveQuery((q) => q.from({ items }).groupBy(team).select(...)) // → QueryCompilationError, then no rows
 * dispose()                                                // → the adapter-owned Collection, with gcTime 1, has no subscriber and retires
 * ```
 *
 * Solid receiving driver for the shared conformance oracles. Each oracle's
 * law, history grammar, model, and check live in its shared module under
 * packages/db/tests/conformance/; this file supplies Solid's conformance
 * driver and the hook those oracles judge.
 */
import { registerBindingRowsOracle } from '../../db/tests/conformance/binding-rows-oracle'
import { registerIndexingConfigOracle } from '../../db/tests/conformance/indexing-config-oracle'
import { registerPublicFieldOracle } from '../../db/tests/conformance/public-field-oracle'
import { registerRowSnapshotOracle } from '../../db/tests/conformance/row-snapshot-oracle'
import { registerBindingRetentionOracle } from '../../db/tests/conformance/binding-retention-oracle'
import { registerQueryIdentityOracle } from '../../db/tests/conformance/query-identity-oracle'
import { registerPoolingOracle } from '../../db/tests/conformance/pooling-oracle'
import { registerResultShapeOracle } from '../../db/tests/conformance/result-shape-oracle'
import { registerStatusOracle } from '../../db/tests/conformance/status-oracle'
import { registerWindowHistoryOracle } from '../../db/tests/conformance/window-history-oracle'
import { solidDriver, solidLocalOnlyDriver } from './conformance-driver'

registerBindingRetentionOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerPoolingOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerStatusOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerBindingRowsOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerIndexingConfigOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerRowSnapshotOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerPublicFieldOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerQueryIdentityOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerResultShapeOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerWindowHistoryOracle(solidDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})

// The reported source is local-only. Keep that receiving path on the same
// snapshot law and histories as the controlled sync source.
registerRowSnapshotOracle(solidLocalOnlyDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
  writes: [`sync`],
})
