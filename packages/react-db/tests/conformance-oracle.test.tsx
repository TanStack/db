/**
 * This file owns React's receiving drivers for the shared conformance oracles,
 * checked on `useLiveQuery` and `useLiveSuspenseQuery` results at each driver
 * flush cut. Its registrations own `src/useLiveQuery.ts#useLiveQuery` and
 * `src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`.
 *
 * ```ts
 * useLiveQuery((q) => q.from({ row: source }))  // → the rows, order, status and result shape the shared contract states after each step
 * useLiveQuery(pageQuery)                       // → moves the window and keeps its live-query Collection, when only the outer limit or offset changes
 * useLiveSuspenseQuery(pageQuery)               // → the same page law, with or without a DbClient
 * ```
 *
 * React receiving drivers for the shared conformance oracles. Each oracle's
 * law, history grammar, model, and check live in its shared module under
 * packages/db/tests/conformance/; this file supplies React's conformance
 * drivers and the hooks those oracles judge. The window histories also run
 * through DbClient and Suspense, the receiving modes of the shared page law.
 * The registration named `react (dependency list)` keeps its historical
 * property ids; it calls the same derived-identity API, so it does not
 * establish a second production path.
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
  reactDependencyListDriver,
  reactDriver,
} from './conformance-driver'

// Binding retention, pooling, status, binding rows, indexing, row snapshots
// and public fields have no historical dependency-list ids to keep, so each
// runs once, through the hook's one production path.
registerBindingRetentionOracle(reactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerPoolingOracle(reactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerStatusOracle(reactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerBindingRowsOracle(reactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerIndexingConfigOracle(reactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerRowSnapshotOracle(reactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
registerPublicFieldOracle(reactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
// The query identity oracle has no historical dependency-list ids to keep,
// so it runs once, through the hook's one production path.
registerQueryIdentityOracle(reactDriver, {
  owns: [`src/useLiveQuery.ts#useLiveQuery`],
})
for (const driver of [reactDriver, reactDependencyListDriver]) {
  registerResultShapeOracle(driver, {
    owns: [`src/useLiveQuery.ts#useLiveQuery`],
  })
  registerWindowHistoryOracle(driver, {
    owns: [`src/useLiveQuery.ts#useLiveQuery`],
  })
}

// DbClient and Suspense are receiving modes of the shared page law; each
// registration gets its own DbClient. The hook a mode mounts is what it owns.
for (const client of [false, true])
  for (const suspense of [false, true]) {
    if (!client && !suspense) continue // registered with reactDriver above
    const scope = client ? new DbClient() : false
    if (scope) afterAll(() => scope.cleanup())
    const driver = {
      ...reactDriver,
      name: `react${suspense ? ` Suspense` : ``}${client ? ` (DbClient)` : ``}`,
      features: { ...reactDriver.features, suspendsUntilReady: suspense },
      mountControllable: mountControllableWith(scope, suspense),
      mountKeyedControllable: mountKeyedControllableWith(scope, suspense),
    }
    // A DbClient matches queries by identity hash, so its binding follows
    // the comparing identity law (contract.ts).
    if (client && !suspense)
      registerQueryIdentityOracle(throughClient(driver), {
        owns: [`src/useLiveQuery.ts#useLiveQuery`],
      })
    if (suspense)
      registerWindowHistoryOracle(driver, {
        owns: [`src/useLiveSuspenseQuery.ts#useLiveSuspenseQuery`],
      })
    else
      registerWindowHistoryOracle(driver, {
        owns: [`src/useLiveQuery.ts#useLiveQuery`],
      })
  }
