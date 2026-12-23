/**
 * This oracle owns Svelte's `useLiveQuery` under the shared binding laws: its
 * rows, status, retention, pooling, query identity, result shape and window
 * moves, checked after `flushSync()` inside `$effect.root`, also through a
 * `DbClient` and the hook's dependency list. It owns
 * `src/useLiveQuery.svelte.ts#useLiveQuery`.
 *
 * ```ts
 * const query = useLiveQuery((q) => q.from({ items }).where(({ items }) => gt(items.age, minAge)), [() => minAge])
 * query.data                                         // → its live-query Collection's rows for the current minAge, after each settled change
 * useLiveQuery(() => null).status                    // → 'disabled', with data, state and collection undefined
 * useLiveQuery({ query, pool: pooledLiveQueries })   // → one source subscription shared with the other pooled bindings
 * useLiveQuery((q) => q.from({ items }).groupBy(team).select(...)) // → QueryCompilationError, then no rows
 * dispose()                                          // → the adapter-owned Collection, with gcTime 1, has no subscriber and retires
 * ```
 *
 * Svelte receiving driver for the shared conformance oracles. Each oracle's
 * law, history grammar, model, and check live in its shared module under
 * packages/db/tests/conformance/; this file supplies Svelte's conformance
 * driver (real runes inside `$effect.root`, read after `flushSync()`) and the
 * hook those oracles judge. The client-backed window history runs a second
 * time through a `DbClient`, where Svelte compares query identity.
 */
import { DbClient } from '@tanstack/db'
import { afterAll } from 'vitest'
import { registerBindingRowsOracle } from '../../db/tests/conformance/binding-rows-oracle'
import { registerIndexingConfigOracle } from '../../db/tests/conformance/indexing-config-oracle'
import { registerPublicFieldOracle } from '../../db/tests/conformance/public-field-oracle'
import { registerRowSnapshotOracle } from '../../db/tests/conformance/row-snapshot-oracle'
import { registerBindingRetentionOracle } from '../../db/tests/conformance/binding-retention-oracle'
import {
  registerQueryIdentityOracle,
  throughClient,
} from '../../db/tests/conformance/query-identity-oracle'
import { registerPoolingOracle } from '../../db/tests/conformance/pooling-oracle'
import { registerResultShapeOracle } from '../../db/tests/conformance/result-shape-oracle'
import { registerStatusOracle } from '../../db/tests/conformance/status-oracle'
import { registerWindowHistoryOracle } from '../../db/tests/conformance/window-history-oracle'
import {
  mountControllableWith,
  mountKeyedControllableWith,
  svelteDriver,
} from './conformance-driver.svelte'

const pageClient = new DbClient()
afterAll(() => pageClient.cleanup())

registerBindingRetentionOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerPoolingOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerStatusOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerBindingRowsOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerIndexingConfigOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerRowSnapshotOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerPublicFieldOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerQueryIdentityOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerResultShapeOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerWindowHistoryOracle(svelteDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
// Over a DbClient, Svelte compares query identity (contract.ts).
const clientDriver = {
  ...svelteDriver,
  name: `svelte (DbClient)`,
  comparesQueryIdentity: true,
  mountControllable: mountControllableWith(pageClient),
  mountKeyedControllable: mountKeyedControllableWith(pageClient),
}
registerWindowHistoryOracle(clientDriver, {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})
registerQueryIdentityOracle(throughClient(clientDriver), {
  owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
})

// The query callback reads its parameter untracked, so only the hook's
// dependency list carries each change.
registerQueryIdentityOracle(
  {
    ...svelteDriver,
    name: `svelte (dependency list)`,
    mountControllable: mountControllableWith(false, `dependency list`),
  },
  {
    owns: [`src/useLiveQuery.svelte.ts#useLiveQuery`],
    changes: `dependency list`,
  },
)
