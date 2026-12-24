/** File-backed actual Node and Browser factory receivers for the shared law. */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import BetterSqlite3 from 'better-sqlite3'
import { createNodeSQLitePersistence } from '../../node-db-sqlite-persistence/src/node-persistence'
import { createBrowserWASQLitePersistence } from '../src/browser-persistence'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { recordSchemaFactory } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-driver'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { createWASQLiteTestDatabase } from './helpers/wa-sqlite-test-db'
import type { SchemaFactoryHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-oracle'
import type { SchemaFactoryCaptureFault } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-driver'

/** One real Node or Browser factory over a fresh file-backed database. */
export async function createNativeSchemaFactoryHost(
  factory: `node` | `browser`,
) {
  const directory = mkdtempSync(join(tmpdir(), `metadata-schema-factory-`))
  const filename = join(directory, `state.sqlite`)
  const releases: Array<() => unknown> = [
    () => rmSync(directory, { recursive: true, force: true }),
  ]
  try {
    if (factory === `node`) {
      const database = new BetterSqlite3(filename)
      releases.unshift(() => database.close())
      return {
        persistence: createNodeSQLitePersistence({
          database,
          schemaMismatchPolicy: `reset`,
        }),
        catalogue: () =>
          Promise.resolve({
            registry: database
              .prepare(
                `SELECT * FROM collection_registry ORDER BY collection_id`,
              )
              .all() as Array<Record<string, unknown>>,
            committed: database
              .prepare(`SELECT * FROM applied_tx ORDER BY collection_id, tx_id`)
              .all() as Array<Record<string, unknown>>,
          }),
        close: () => withOracleCleanup(() => undefined, releases),
      }
    }
    const database = createWASQLiteTestDatabase({ filename })
    releases.unshift(() => database.close?.())
    const coordinator = new BrowserCollectionCoordinator({
      dbName: `metadata-schema-factory:${directory}`,
    })
    releases.unshift(() => coordinator.dispose())
    return {
      persistence: createBrowserWASQLitePersistence({
        database,
        coordinator,
        schemaMismatchPolicy: `reset`,
      }),
      catalogue: async () => ({
        registry: await database.execute<Record<string, unknown>>(
          `SELECT * FROM collection_registry ORDER BY collection_id`,
        ),
        committed: await database.execute<Record<string, unknown>>(
          `SELECT * FROM applied_tx ORDER BY collection_id, tx_id`,
        ),
      }),
      close: () => withOracleCleanup(() => undefined, releases),
    }
  } catch (error) {
    return withOracleCleanup(() => {
      throw error
    }, releases)
  }
}

export function receiveNativeSchemaFactory(
  history: SchemaFactoryHistory,
  factory: `node` | `browser`,
  fault?: SchemaFactoryCaptureFault,
) {
  return recordSchemaFactory(
    history,
    () => createNativeSchemaFactoryHost(factory),
    fault,
  )
}
