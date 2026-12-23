/**
 * This oracle owns Vue's `useLiveQuery` under the shared binding laws: its
 * rows, status, retention, pooling, query identity, result shape and window
 * moves, checked at each settled Vue cut through the conformance driver, with
 * the query input also carried by the hook's dependency list. It owns
 * `src/useLiveQuery.ts#useLiveQuery`.
 *
 * ```ts
 * const { data } = useLiveQuery((q) => q.from({ items }).where(({ items }) => gt(items.age, minAge.value)))
 * data.value                                         // → its live-query Collection's rows for the current minAge, after each settled change
 * useLiveQuery(() => undefined).status.value         // → 'disabled', with data, state and collection undefined
 * useLiveQuery({ query, pool: pooledLiveQueries })   // → one source subscription shared with the other pooled bindings
 * useLiveQuery((q) => q.from({ items }).groupBy(team).select(...)) // → QueryCompilationError, then no rows
 * scope.stop()                                       // → the adapter-owned Collection, with gcTime 1, has no subscriber and retires
 * ```
 *
 * Vue receiving driver for the shared conformance oracles. Each oracle's
 * law, history grammar, model, and check live in its shared module under
 * packages/db/tests/conformance/; this file supplies Vue's conformance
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
import {
  mountDependencyListControllable,
  vueDriver,
} from './conformance-driver'

registerBindingRetentionOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerPoolingOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerStatusOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerBindingRowsOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerIndexingConfigOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerRowSnapshotOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerPublicFieldOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerQueryIdentityOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerResultShapeOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerWindowHistoryOracle(vueDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})

// The query callback reads its parameter untracked, so only the hook's
// dependency list carries each change.
registerQueryIdentityOracle(
  {
    ...vueDriver,
    name: `vue (dependency list)`,
    mountControllable: mountDependencyListControllable,
  },
  { owns: [`src/useLiveQuery.ts#useLiveQuery`], changes: `dependency list` },
)
