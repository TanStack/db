/**
 * This oracle owns the reload promise of Electron persistence with in-process
 * renderers, checked on every statement the main connection runs and on the
 * rows after the history's last action settles. It owns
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
 * Electron driver for the reload class oracle in
 * `packages/db-sqlite-persistence-core/tests/reload-class-oracle.ts`, which
 * owns the law, model, histories, driver loop, and comparison.
 *
 * Each tab is a renderer: the real renderer persistence and an
 * ElectronCollectionCoordinator over Node's Web Locks and BroadcastChannel
 * (test-only exclusive-lock polyfilling supplies Web Locks on Node 22).
 * Renderers share one main process, as windows of one app do: the real main
 * handler and Node persistence over one better-sqlite3 connection. A main
 * process starts with the first renderer of a session and closes with the
 * last, so the fill and the reload are separate app sessions. The `ipcMain`
 * double forwards each envelope in process. With latency, each IPC round trip
 * takes a task. The recorder logs every statement the main connection runs,
 * with its parameters. A real Electron process and real IPC latency are not
 * run here.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { createNodeSQLitePersistence } from '@tanstack/node-db-sqlite-persistence'
import { BetterSqlite3SQLiteDriver } from '../../node-db-sqlite-persistence/src/node-driver'
import { oracleProperty, pass, violation } from '../../db/tests/oracle-property'
import { reloadWriterWaitOptions } from '../../db-sqlite-persistence-core/tests/reload-writer-wait-campaign-oracle'
import { reloadReconciliationOptions } from '../../db-sqlite-persistence-core/tests/reload-reconciliation-campaign-oracle'
import {
  expectedReload,
  fixedReloadHistories,
  inProcessSeams,
  observeReload,
  reloadHistoryArb,
  reloadViolations,
} from '../../db-sqlite-persistence-core/tests/reload-class-oracle'
import {
  createElectronSQLitePersistence,
  exposeElectronSQLitePersistence,
} from '../src'
import { ElectronCollectionCoordinator } from '../src/electron-coordinator'
import type { Observation, Verdict } from '../../db/tests/oracle-property'
import type {
  ReloadHistory,
  ReloadHost,
  ReloadObservation,
} from '../../db-sqlite-persistence-core/tests/reload-class-oracle'
import type { BetterSqlite3Database } from '@tanstack/node-db-sqlite-persistence'
import type {
  ElectronPersistenceInvoke,
  ElectronPersistenceRequestEnvelope,
  ElectronPersistenceResponseEnvelope,
} from '../src/protocol'

type Recorder = (sql: string, params: ReadonlyArray<unknown>) => void
type IpcHandler = (
  event: unknown,
  request: ElectronPersistenceRequestEnvelope,
) => Promise<ElectronPersistenceResponseEnvelope>

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

// Records each statement the main connection runs, with its parameters.
function recordingDatabase(
  database: BetterSqlite3Database,
  record: () => Recorder | null,
): BetterSqlite3Database {
  const statement = (
    sql: string,
    prepared: ReturnType<BetterSqlite3Database[`prepare`]>,
  ) =>
    new Proxy(prepared, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown
        if (
          typeof value === `function` &&
          (property === `all` || property === `run` || property === `get`)
        ) {
          return (...params: Array<unknown>) => {
            record()?.(sql, params)
            return (value as (...args: Array<unknown>) => unknown).apply(
              target,
              params,
            )
          }
        }
        return typeof value === `function` ? value.bind(target) : value
      },
    })
  return new Proxy(database, {
    get(target, property) {
      if (property === `prepare`) {
        return (sql: string) => statement(sql, target.prepare(sql))
      }
      if (property === `exec`) {
        return (sql: string) => {
          record()?.(sql, [])
          return target.exec(sql)
        }
      }
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === `function` ? value.bind(target) : value
    },
  })
}

function openConnection(filename: string): BetterSqlite3Database {
  return new BetterSqlite3SQLiteDriver({ filename }).getDatabase()
}

function electronHost(): ReloadHost {
  const directory = mkdtempSync(join(tmpdir(), `electron-reload-class-`))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const filename = join(directory, `state.sqlite`)
  let recorder: Recorder | null = null
  let latency: 0 | 1 = 0
  let main: { invoke: ElectronPersistenceInvoke; close: () => void } | null =
    null
  let renderers = 0

  const startMain = () => {
    const database = openConnection(filename)
    let handler: IpcHandler | undefined
    const dispose = exposeElectronSQLitePersistence({
      ipcMain: {
        handle: (_channel: string, listener: IpcHandler) => {
          handler = listener
        },
        removeHandler: () => {},
      },
      persistence: createNodeSQLitePersistence({
        database: recordingDatabase(database, () => recorder),
        schemaMismatchPolicy: `reset`,
      }),
    })
    return {
      invoke: (async (_channel, request) => {
        if (latency === 1) await nextTask()
        const response = await handler!(undefined, request)
        if (latency === 1) await nextTask()
        return response
      }) satisfies ElectronPersistenceInvoke,
      close: () => {
        dispose()
        database.close()
      },
    }
  }

  const raw = <T>(use: (database: BetterSqlite3Database) => T): T => {
    const database = openConnection(filename)
    try {
      return use(database)
    } finally {
      database.close()
    }
  }

  return {
    controlsLatency: true,
    seams: inProcessSeams,
    adapterPerTab: false,
    record: (next) => {
      recorder = next
    },
    setStatementLatency: (next) => {
      latency = next
    },
    rawQuery: (sql, params = []) =>
      Promise.resolve(
        raw(
          (database) =>
            database.prepare(sql).all(...params) as Array<
              Record<string, unknown>
            >,
        ),
      ),
    rawExec: (sql) => {
      raw((database) => database.exec(sql))
      return Promise.resolve()
    },
    openTab: (dbName) => {
      main ??= startMain()
      renderers++
      const session = main
      const coordinator = new ElectronCollectionCoordinator({ dbName })
      return Promise.resolve({
        persistence: createElectronSQLitePersistence({
          coordinator,
          invoke: (channel, request) => session.invoke(channel, request),
        }),
        isLeader: (storageId) => coordinator.isLeader(storageId),
        disposeCoordinator: () => coordinator.dispose(),
        close: () => {
          coordinator.dispose()
          if (--renderers === 0) {
            session.close()
            main = null
          }
          return Promise.resolve()
        },
      })
    },
  }
}

// Keep the shared independent model and the host's declared topology. The
// checker still applies every existing setup, budget, row, and ordering law.
function model(history: ReloadHistory) {
  return expectedReload(history, { adapterPerTab: false })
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
  const observed = await observeReload(electronHost(), history)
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
  id: `sqlite-reload.class.electron`,
  law: {
    statement: `A reload repairs missing setup and preserves lawful rows while performing only the setup, snapshot, registry, and election work allowed by the shared reload model.`,
    authority: `The shared reload-class contract in db-sqlite-persistence-core/tests/reload-class-oracle.ts.`,
    limits: `Electron receiving driver with the existing in-process host controls; no claim about real cross-process scheduling or physical OPFS.`,
  },
  owns: [
    `src/main.ts#exposeElectronSQLitePersistence`,
    `src/renderer.ts#createElectronSQLitePersistence`,
    `src/electron-coordinator.ts`,
  ],
  histories: {
    arbitrary: reloadHistoryArb,
    runs: 12,
    fixedSeeds: [2205],
  },
  model,
  driver: driveReload,
  check: checkRecordedReload,
  timeout: 300_000,
})

// Retain the fixed host histories separately from the bounded random grammar.
oracleProperty({
  id: `sqlite-reload.class.electron-fixed`,
  law: {
    statement: `The retained host reload histories satisfy every existing setup, row, budget, and ordering comparison.`,
    authority: `The shared reload-class contract in db-sqlite-persistence-core/tests/reload-class-oracle.ts.`,
    limits: `The named fixed histories on this existing in-process receiving driver.`,
  },
  owns: [
    `src/main.ts#exposeElectronSQLitePersistence`,
    `src/renderer.ts#createElectronSQLitePersistence`,
    `src/electron-coordinator.ts`,
  ],
  histories: fixedReloadHistories.map(([name, history]) => ({ name, history })),
  label: (entry) => entry.name,
  resolve: (entry) => entry.history,
  model,
  driver: driveReload,
  check: checkRecordedReload,
  timeout: 30_000,
})

const reconciliationOptions = reloadReconciliationOptions((history) =>
  observeReload(electronHost(), history),
)
oracleProperty({
  ...reconciliationOptions,
  check: reconciliationOptions.check,
  id: `sqlite-reload.reconciliation.electron-node`,
  owns: [`src/electron-coordinator.ts`],
})

const writerWaitOptions = reloadWriterWaitOptions((history) =>
  observeReload(electronHost(), history),
)
oracleProperty({
  ...writerWaitOptions,
  check: writerWaitOptions.check,
  id: `sqlite-reload.writer-wait.electron-node`,
  owns: [`src/electron-coordinator.ts`],
})
