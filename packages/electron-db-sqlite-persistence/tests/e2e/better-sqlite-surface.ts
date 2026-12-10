/** Test-only better-sqlite3 call surface over Electron's actual node:sqlite. */
import type { DatabaseSync } from 'node:sqlite'
import type { BetterSqlite3Database } from '../../../node-db-sqlite-persistence/src'

export function sqliteBinding(value: unknown): string | number | bigint | null {
  if (value == null) return null
  if (typeof value === `boolean`) return value ? 1 : 0
  if (
    typeof value === `string` ||
    typeof value === `number` ||
    typeof value === `bigint`
  )
    return value
  return String(value)
}
export function betterSqliteSurface(
  database: DatabaseSync,
  record: (sql: string, params: ReadonlyArray<unknown>) => void,
): BetterSqlite3Database {
  return {
    prepare: (sql: string) => {
      const statement = database.prepare(sql)
      return {
        all: (...params: Array<unknown>) => {
          record(sql, params)
          return statement
            .all(...params.map(sqliteBinding))
            .map((row) => ({ ...row }))
        },
        run: (...params: Array<unknown>) => {
          record(sql, params)
          return statement.run(...params.map(sqliteBinding))
        },
      }
    },
    exec: (sql: string) => {
      record(sql, [])
      database.exec(sql)
    },
    close: () => database.close(),
  } as unknown as BetterSqlite3Database
}
