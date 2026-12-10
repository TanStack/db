/** Native SQLite receiving support shared by reload properties and recorder controls. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import BetterSqlite3 from 'better-sqlite3'
import { onTestFinished } from 'vitest'
import { inProcessSeams } from '../../db-sqlite-persistence-core/tests/reload-class-oracle'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { createBrowserWASQLitePersistence } from '../src'
import { createWASQLiteTestDatabase } from './helpers/wa-sqlite-test-db'
import type { ReloadHost } from '../../db-sqlite-persistence-core/tests/reload-class-oracle'

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

export function nodeBrowserHost(): ReloadHost {
  const directory = mkdtempSync(join(tmpdir(), `reload-class-`))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const filename = join(directory, `state.sqlite`)
  let recorder: ((sql: string, params: ReadonlyArray<unknown>) => void) | null =
    null
  let latency: 0 | 1 = 0
  const raw = <T>(use: (database: BetterSqlite3.Database) => T): T => {
    const database = new BetterSqlite3(filename)
    try {
      return use(database)
    } finally {
      database.close()
    }
  }
  return {
    controlsLatency: true,
    seams: inProcessSeams,
    adapterPerTab: true,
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
      const database = createWASQLiteTestDatabase({ filename, timeout: 0 })
      const execute = database.execute.bind(database)
      database.execute = async <TRow>(
        sql: string,
        params: ReadonlyArray<unknown> = [],
      ) => {
        if (latency === 1) await nextTask()
        recorder?.(sql, params)
        for (;;) {
          try {
            return await execute<TRow>(sql, params)
          } catch (error) {
            if ((error as { code?: string }).code !== `SQLITE_BUSY`) throw error
            await nextTask()
          }
        }
      }
      const coordinator = new BrowserCollectionCoordinator({ dbName })
      return Promise.resolve({
        persistence: createBrowserWASQLitePersistence({
          database,
          coordinator,
          schemaMismatchPolicy: `reset`,
        }),
        isLeader: (storageId) => coordinator.isLeader(storageId),
        disposeCoordinator: () => coordinator.dispose(),
        close: async () => {
          coordinator.dispose()
          await database.close?.()
        },
      })
    },
  }
}
