/** One actual Electron receiving/conversion path for campaigns and controls. */
import { receiveElectronScenario } from './atomic-subset-reload-electron-driver'
import type {
  SchemaFactoryCaptureFault,
  SchemaFactoryResult,
} from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-driver'
import type { SchemaFactoryHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-factory-oracle'
import type {
  LocalMutationHistory,
  LocalMutationResult,
} from '../../db-sqlite-persistence-core/tests/sync-metadata-schema-local-mutation-oracle'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'

export async function receiveElectronSchemaFactory(
  history: SchemaFactoryHistory,
  output: string,
  fault?: SchemaFactoryCaptureFault,
  fixtureFaults: {
    mainDiagnosticFault?: boolean
    setupFault?: boolean
    historyDiagnosticFault?: boolean
    afterRecordingFault?: boolean
  } = {},
): Promise<SchemaFactoryResult> {
  const result = await receiveElectronScenario<{
    schema?: SchemaFactoryResult
    boundaryDiagnostics: Array<MetadataDiagnosticError>
    mainDiagnostics: Array<MetadataDiagnosticError>
    cleanupErrors: Array<string>
  }>({ history, fault, ...fixtureFaults }, output)
  if (!result.schema)
    throw new Error(`Electron schema receiver failed before recording`, {
      cause: {
        boundaryDiagnostics: result.boundaryDiagnostics,
        mainDiagnostics: result.mainDiagnostics,
        cleanupErrors: result.cleanupErrors,
      },
    })
  return {
    ...result.schema,
    diagnostics: [
      ...result.schema.diagnostics,
      ...result.boundaryDiagnostics.map((error) => ({
        checkpoint: `renderer boundary`,
        error,
      })),
    ],
    cleanupErrors: [
      ...result.schema.cleanupErrors,
      ...result.mainDiagnostics,
      ...result.cleanupErrors.map((message) => ({ name: `Error`, message })),
    ],
  }
}

/** The same renderer records a stale local mutation; boundary errors join its diagnostics. */
export async function receiveElectronLocalMutation(
  history: LocalMutationHistory,
  output: string,
): Promise<LocalMutationResult> {
  const result = await receiveElectronScenario<{
    localMutation?: LocalMutationResult
    boundaryDiagnostics: Array<MetadataDiagnosticError>
    mainDiagnostics: Array<MetadataDiagnosticError>
    cleanupErrors: Array<string>
  }>({ localMutation: history }, output)
  const boundary = [
    ...result.boundaryDiagnostics,
    ...result.mainDiagnostics,
  ].map((error) => JSON.stringify(error))
  return {
    ...(result.localMutation ?? {}),
    diagnostics: [
      ...(result.localMutation?.diagnostics ?? []),
      ...boundary,
      ...result.cleanupErrors,
    ],
  }
}
