/**
 * This receiver owns the reload promise in one real Electron app, checked on
 * the violations the app publishes for every fixed reload history. It owns
 * `src/main.ts#exposeElectronSQLitePersistence`,
 * `src/renderer.ts#createElectronSQLitePersistence` and
 * `src/electron-coordinator.ts`.
 *
 * ```ts
 * createCollection(persistedCollectionOptions({ persistence })).preload() // → issues no setup statement, when an earlier session completed setup
 *                                                                         // → ends with every setup fact present and the lawful stored rows kept, when setup was partial
 *                                                                         // → reads each registry row once, and an eager Collection's rows once per tab
 *                                                                         // → writes no term ahead of the startup reads queued at its leader grant, unless a leader need is live
 * collection.insert(row)                                                 // → gets its Collection's term and settles, when issued during another startup read
 * ```
 *
 * Real Electron checkpoint for the reload class oracle in
 * `packages/db-sqlite-persistence-core/tests/reload-class-oracle.ts`. It
 * bundles the app driver in `tests/e2e/reload-class/`, starts one real
 * Electron app, and reads the published result: every fixed history's
 * violations from the oracle's own comparison. A failure before a history's
 * checkpoint stays distinct from a law violation.
 */
import { expect } from 'vitest'
import { oracleProperty } from '../../db/tests/oracle-property.js'
import { reloadWriterWaitOptions } from '../../db-sqlite-persistence-core/tests/reload-writer-wait-campaign-oracle'
import { reloadReconciliationOptions } from '../../db-sqlite-persistence-core/tests/reload-reconciliation-campaign-oracle'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter.js'
import { realHostBudget, withRealHost } from '../../db/tests/real-host-budget'
import {
  receiveReloadApp,
  receiveReloadObservation,
} from './reload-class-electron-driver'
import type { ReloadAppResult } from './reload-class-electron-driver'

// The app's comparison of each fixed reload history with the oracle: every
// expected history reports, and none reports a violation.
function expectReloadClassLawsHold(result: ReloadAppResult): void {
  expect(result.expected.length).toBeGreaterThan(0)
  expect(result.results.map(({ name }) => name)).toEqual(result.expected)
  expect(
    result.results.filter(
      (entry) =>
        entry.failedBeforeCheckpoint !== undefined ||
        (entry.violations?.length ?? 0) > 0,
    ),
  ).toEqual([])
}

// The real-Electron checkpoint: bundle the app, run every fixed reload history
// in one app, and apply the app's comparison to the published result.
async function runRealElectronReload(): Promise<void> {
  const result = await receiveReloadApp()
  if (process.env.RELOAD_ORACLE_DEBUG) console.log(JSON.stringify(result))
  expectReloadClassLawsHold(result)
}

// One fixed history: the app's run of every fixed reload history. The adapter
// transports the judgment of expectReloadClassLawsHold.
const realElectronReloadLaw = `real Electron reload class`
oracleProperty({
  id: `sqlite-reload.class.electron-app`,
  law: {
    statement: `A real Electron app reload does no avoidable work ahead of its reads: every fixed reload history reports, and none fails before its checkpoint or reports a violation of the reload class oracle.`,
    authority: `The reload class law in packages/db-sqlite-persistence-core/tests/reload-class-oracle.ts.`,
    limits: `The fixed reload histories, run once in one real Electron app; the generated campaign belongs to reload-class-oracle.test.ts.`,
  },
  owns: [
    `src/main.ts#exposeElectronSQLitePersistence`,
    `src/renderer.ts#createElectronSQLitePersistence`,
    `src/electron-coordinator.ts`,
  ],
  histories: [
    {
      name: `real Electron reload is free of avoidable work ahead of its reads`,
    },
  ],
  label: ({ name }) => name,
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(realElectronReloadLaw, plan, observe, () =>
      runRealElectronReload(),
    ),
  check: forwardAssertionJudgment,
  timeout: 600_000,
})

// A generated receiving history selects one real-app run. The retained
// all-fixed app property above keeps its original histories and budget.
const receiveReload = receiveReloadObservation
const reconciliationOptions = reloadReconciliationOptions(receiveReload)
withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  ...reconciliationOptions,
  check: reconciliationOptions.check,
  id: `sqlite-reload.reconciliation.electron-app`,
  owns: [
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.processCommittedTxUnsafe`,
    `../db-sqlite-persistence-core/src/persisted.ts#PersistedCollectionRuntime.reloadActiveSubsetsUnsafe`,
    `src/main.ts#exposeElectronSQLitePersistence`,
    `src/renderer.ts#createElectronSQLitePersistence`,
  ],
  timeout: 180_000,
})

const writerWaitOptions = reloadWriterWaitOptions(receiveReload)
withRealHost(
  realHostBudget(),
  oracleProperty,
)({
  ...writerWaitOptions,
  check: writerWaitOptions.check,
  id: `sqlite-reload.writer-wait.electron-app`,
  owns: [
    `../db-sqlite-persistence-core/src/broadcast-coordinator.ts#BroadcastCollectionCoordinator.acquireLeadership`,
    `src/electron-coordinator.ts`,
    `src/main.ts#exposeElectronSQLitePersistence`,
    `src/renderer.ts#createElectronSQLitePersistence`,
  ],
  timeout: 180_000,
})
