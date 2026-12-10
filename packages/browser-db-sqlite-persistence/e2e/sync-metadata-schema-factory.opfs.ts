/** Actual schema-aware factory over the Chromium OPFS worker connection. */
import { createBrowserWASQLitePersistence } from '../src/browser-persistence'
import { BrowserCollectionCoordinator } from '../src/browser-coordinator'
import { openBrowserWASQLiteOPFSDatabase } from '../src/opfs-database'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import { recordSchemaFactory } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-driver'
import { recordLocalMutationSchema } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-local-mutation-driver'
import type { SchemaFactoryHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-oracle'
import type { SchemaFactoryCaptureFault } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-driver'
import type { LocalMutationHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-local-mutation-oracle'

/** One reset-policy factory over a fresh OPFS database and a real coordinator. */
async function openSchemaFactoryOPFS() {
  const releases: Array<() => unknown> = []
  try {
    const database = await openBrowserWASQLiteOPFSDatabase({
      databaseName: `metadata-schema-factory.sqlite`,
    })
    releases.unshift(() => database.close?.())
    const coordinator = new BrowserCollectionCoordinator({
      dbName: `metadata-schema-factory`,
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

async function runSchemaFactoryOPFS({
  history,
  fault,
}: {
  history: SchemaFactoryHistory
  fault?: SchemaFactoryCaptureFault
}) {
  return recordSchemaFactory(history, openSchemaFactoryOPFS, fault)
}
async function runLocalMutationSchemaOPFS(history: LocalMutationHistory) {
  return recordLocalMutationSchema(history, openSchemaFactoryOPFS)
}
declare global {
  interface Window {
    runSchemaFactoryOPFS: typeof runSchemaFactoryOPFS
    runLocalMutationSchemaOPFS: typeof runLocalMutationSchemaOPFS
  }
}
window.runSchemaFactoryOPFS = runSchemaFactoryOPFS
window.runLocalMutationSchemaOPFS = runLocalMutationSchemaOPFS
