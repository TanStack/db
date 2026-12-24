/** Actual Electron renderer factory drives the shared Collection recorder. */
import { createElectronSQLitePersistence } from '../../../src/renderer'
import { ElectronCollectionCoordinator } from '../../../src/electron-coordinator'
import { recordSchemaFactory } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-driver'
import { recordLocalMutationSchema } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-schema-local-mutation-driver'
import { captureMetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'
import { withOracleCleanup } from '../../../../db/tests/oracle-cleanup'
import type {
  SchemaFactoryCaptureFault,
  SchemaFactoryHost,
  SchemaFactoryResult,
} from '../../../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-driver'
import type { MetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'
import type { SchemaFactoryHistory } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-oracle'
import type {
  LocalMutationHistory,
  LocalMutationResult,
} from '../../../../db-sqlite-persistence-core/tests/sync-metadata-schema-local-mutation-oracle'
import type {
  ElectronPersistenceInvoke,
  ElectronPersistenceResponseEnvelope,
} from '../../../src/protocol'

declare global {
  interface Window {
    reloadBridge: {
      invoke: (channel: string, ...args: Array<unknown>) => Promise<unknown>
      on: (channel: string, listener: (...args: Array<unknown>) => void) => void
    }
  }
}
const bridge = window.reloadBridge
const invoke: ElectronPersistenceInvoke = (channel, request) =>
  bridge.invoke(
    channel,
    request,
  ) as Promise<ElectronPersistenceResponseEnvelope>
async function run() {
  let schema: SchemaFactoryResult | undefined
  let localMutation: LocalMutationResult | undefined
  const boundaryDiagnostics: Array<MetadataDiagnosticError> = []
  try {
    const input = (await bridge.invoke(`schema-factory:history`)) as {
      history: SchemaFactoryHistory
      localMutation?: LocalMutationHistory
      fault?: SchemaFactoryCaptureFault
      setupFault?: boolean
      afterRecordingFault?: boolean
    }
    const openHost = async () => {
      const coordinator = new ElectronCollectionCoordinator({
        dbName: `metadata-schema-factory`,
      })
      const close = () => {
        coordinator.dispose()
        if (input.setupFault)
          throw new RangeError(`schema renderer disposal failed`)
      }
      try {
        const persistence = createElectronSQLitePersistence({
          invoke,
          coordinator,
          channel: `schema-factory:persistence`,
        })
        if (input.setupFault)
          throw new TypeError(`schema renderer setup failed`)
        return {
          persistence,
          catalogue: () =>
            bridge.invoke(`schema-factory:catalogue`) as ReturnType<
              SchemaFactoryHost[`catalogue`]
            >,
          close,
        }
      } catch (error) {
        return withOracleCleanup(() => {
          throw error
        }, [close])
      }
    }
    if (input.localMutation)
      localMutation = await recordLocalMutationSchema(
        input.localMutation,
        openHost,
      )
    else
      schema = await recordSchemaFactory(input.history, openHost, input.fault)
    if (input.afterRecordingFault)
      throw new TypeError(`schema result staging failed`)
  } catch (error) {
    boundaryDiagnostics.push(captureMetadataDiagnosticError(error))
  }
  await bridge.invoke(`atomic-reload:result`, {
    schema,
    localMutation,
    boundaryDiagnostics,
    cleanupErrors: [],
  })
}
void run().catch((error: unknown) => {
  console.error(captureMetadataDiagnosticError(error))
  throw error
})
