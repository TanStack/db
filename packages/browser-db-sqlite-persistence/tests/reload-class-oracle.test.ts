/**
 * This oracle owns the reload promise of Browser persistence in Node, checked
 * on every statement each tab's connection runs and on the rows after the
 * history's last action settles. It owns `src/browser-coordinator.ts` and
 * `src/browser-persistence.ts`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ persistence })).preload() // → issues no setup statement, when an earlier session completed setup
 *                                                                         // → ends with every setup fact present and the lawful stored rows kept, when setup was partial
 *                                                                         // → reads each registry row once, and an eager Collection's rows once per tab
 *                                                                         // → writes no term ahead of the startup reads queued at its leader grant, unless a leader need is live
 * collection.insert(row)                                                 // → gets its Collection's term and settles, when issued during another startup read
 * ```
 *
 * Node Browser driver for the reload class oracle in
 * `packages/db-sqlite-persistence-core/tests/reload-class-oracle.ts`, which
 * owns the law, model, histories, driver loop, and comparison.
 *
 * Each tab is the real Browser persistence over its own connection to one
 * SQLite file, with a real BrowserCollectionCoordinator over Node's Web Locks
 * and BroadcastChannel. The driver records every statement each connection
 * runs and can delay each one by a task, like a worker round trip. Browser
 * connections live in separate workers and wait for a database lock without
 * blocking each other. These share one thread, so a busy statement retries on
 * the next task instead of blocking the thread on SQLite's busy timeout.
 * Raw setup damage and final inspection use a separate better-sqlite3
 * connection. Real OPFS and a real browser lock manager are the Chromium
 * driver's premises.
 */
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { reloadWriterWaitOptions } from '../../db-sqlite-persistence-core/tests/reload-writer-wait-campaign-oracle'
import { reloadReconciliationOptions } from '../../db-sqlite-persistence-core/tests/reload-reconciliation-campaign-oracle'
import {
  expectedReload,
  fixedReloadHistories,
  observeReload,
  reloadHistoryArb,
  reloadViolations,
} from '../../db-sqlite-persistence-core/tests/reload-class-oracle'
import { nodeBrowserHost } from './reload-class-native-driver'
import type { Observation, Verdict } from '../../db/tests/oracle-property'
import type {
  ReloadHistory,
  ReloadObservation,
} from '../../db-sqlite-persistence-core/tests/reload-class-oracle'

// Keep the shared independent model and the host's declared topology. The
// checker still applies every existing setup, budget, row, and ordering law.
function model(history: ReloadHistory) {
  return expectedReload(history, { adapterPerTab: true })
}

function check(
  history: ReloadHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Verdict {
  const observed = trace.find((entry) => entry.checkpoint === `reload`)
    ?.value as ReloadObservation | undefined
  if (!observed)
    return violation(
      `reload`,
      `reload observation is missing`,
      `reload work and rows`,
    )
  const violations = reloadViolations(history, observed, expected)
  if (violations.length > 0 && process.env.RELOAD_ORACLE_DEBUG) {
    console.log(JSON.stringify(violations))
  }
  return violations.length === 0
    ? pass
    : violation(`reload`, violations.join(`; `), `reload work and rows`)
}

// The full SQL recorder includes generated cache/claim IDs, table-name hashes,
// clock readings, and host statement interleavings. Their exact spelling and
// timing are not reload laws. Judge the unchanged raw record with the shared
// independent model and comparison at the same reload checkpoint, then expose
// that complete judgment to the native runner. This preserves every existing
// count, identity relation, ordering check, and bounded-settlement comparison
// without making the determinism check compare incidental host details.
async function driveReload(
  history: ReloadHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const observed = await observeReload(nodeBrowserHost(), history)
  observe(
    `reload`,
    check(history, [{ checkpoint: `reload`, value: observed }], model(history)),
  )
}

function checkRecordedReload(
  _history: ReloadHistory,
  trace: ReadonlyArray<Observation>,
  _expected: ReturnType<typeof model>,
): Verdict {
  return (
    (trace.find((entry) => entry.checkpoint === `reload`)?.value as
      Verdict | undefined) ??
    violation(`reload`, `reload observation is missing`, `reload work and rows`)
  )
}

oracleProperty({
  id: `sqlite-reload.class`,
  law: {
    statement: `A reload repairs missing setup and preserves lawful rows while performing only the setup, snapshot, registry, and election work allowed by the shared reload model.`,
    authority: `The shared reload-class contract in db-sqlite-persistence-core/tests/reload-class-oracle.ts.`,
    limits: `Node Browser receiving driver with the existing in-process host controls; no claim about real cross-process scheduling or physical OPFS.`,
  },
  owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
  histories: {
    arbitrary: reloadHistoryArb,
    runs: 12,
    fixedSeeds: [2204],
  },
  model,
  driver: driveReload,
  check: checkRecordedReload,
  timeout: 300_000,
})

// Retain the fixed host histories separately from the bounded random grammar.
oracleProperty({
  id: `sqlite-reload.class-fixed`,
  law: {
    statement: `The retained host reload histories satisfy every existing setup, row, budget, and ordering comparison.`,
    authority: `The shared reload-class contract in db-sqlite-persistence-core/tests/reload-class-oracle.ts.`,
    limits: `The named fixed histories on this existing in-process receiving driver.`,
  },
  owns: [`src/browser-coordinator.ts`, `src/browser-persistence.ts`],
  histories: fixedReloadHistories.map(([name, history]) => ({ name, history })),
  label: (entry) => entry.name,
  resolve: (entry) => entry.history,
  model,
  driver: driveReload,
  check: checkRecordedReload,
  timeout: 30_000,
})

const reconciliationOptions = reloadReconciliationOptions((history) =>
  observeReload(nodeBrowserHost(), history),
)
oracleProperty({
  ...reconciliationOptions,
  check: reconciliationOptions.check,
  id: `sqlite-reload.reconciliation.browser-node`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/browser-coordinator.ts`,
  ],
})

const writerWaitOptions = reloadWriterWaitOptions((history) =>
  observeReload(nodeBrowserHost(), history),
)
oracleProperty({
  ...writerWaitOptions,
  check: writerWaitOptions.check,
  id: `sqlite-reload.writer-wait.browser-node`,
  owns: [
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.acquireLeadership`,
    `src/browser-coordinator.ts`,
  ],
})
