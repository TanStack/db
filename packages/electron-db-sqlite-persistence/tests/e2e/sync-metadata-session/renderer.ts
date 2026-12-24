/** Exact session model/check over two real Electron renderer/main IPC adapters. */
import { createElectronSQLitePersistence } from '../../../src/renderer'
import { ElectronCollectionCoordinator } from '../../../src/electron-coordinator'
import {
  createPageMetadataDriver,
  metadataReceivingCollectionId,
} from '../../../../db-sqlite-persistence-core/tests/sync-metadata-session-page-driver'
import { runSessionGrammarRequest } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-session-grammar-host'
import { recordMetadataCleanupLineage } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-cleanup-lineage-driver'
import { captureMetadataDiagnosticError } from '../../../../db/tests/sync-metadata-diagnostics'
import {
  metadataRecreationDiagnosticFailure,
  withMetadataRecreationDiagnosticFault,
} from '../../../../db-sqlite-persistence-core/tests/sync-metadata-recreation-faults'
import { recreationPlan } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-recreation-history-oracle'
import { recordMetadataRecreation } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-recreation-record'
import { observeMetadataFreshRuns } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-fresh-run-driver'
import { sessionGrammarPaths } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-session-paths'
import type { SessionGrammarRequest } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-session-grammar-host'
import type { MetadataCleanupLineageHistory } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-cleanup-lineage-oracle'
import type { MetadataRecreationDiagnosticFault } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-recreation-faults'
import type { MetadataRecreationHistory } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-recreation-history-oracle'
import type { RecreationFault } from '../../../../db-sqlite-persistence-core/tests/sync-metadata-recreation-record'
import type { PersistenceAdapter } from '../../../../db-sqlite-persistence-core/src'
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
const createAdapters = () =>
  [`reader`, `peer`].map((role) => {
    const persistence = createElectronSQLitePersistence({
      invoke,
      channel: `atomic-reload:${role}`,
    })
    const resolve = persistence.resolvePersistenceForCollection
    if (!resolve)
      throw new Error(
        `the Electron fixture lacks Collection persistence resolution`,
      )
    return resolve({
      collectionId: metadataReceivingCollectionId,
      mode: `sync-present`,
      schemaVersion: 1,
    }).adapter
  })
const createCoordinator = (adapter: PersistenceAdapter, dbName: string) =>
  new ElectronCollectionCoordinator({ dbName, adapter })
type RecreationRequest = MetadataRecreationHistory & {
  fault?: RecreationFault
  diagnosticFault?: MetadataRecreationDiagnosticFault
}
function isRecreation(
  history:
    RecreationRequest | MetadataCleanupLineageHistory | SessionGrammarRequest,
): history is RecreationRequest {
  return `family` in history && history.family === `recreation`
}
async function run() {
  let result: unknown
  let history:
    | RecreationRequest
    | MetadataCleanupLineageHistory
    | SessionGrammarRequest
    | undefined
  try {
    history = (await bridge.invoke(`atomic-reload:history`)) as
      RecreationRequest | MetadataCleanupLineageHistory | SessionGrammarRequest
    const adapters = createAdapters()
    if (`family` in history && history.family === `session-grammar`) {
      // One shared session grammar history (session receiving grammar R5).
      const request = history
      result = await runSessionGrammarRequest(request, () =>
        createPageMetadataDriver(
          request,
          adapters,
          () => Promise.resolve(),
          createCoordinator,
          { pullSinceReloadThreshold: request.reloadThreshold },
        ),
      )
    } else if (
      `family` in history &&
      history.family === `metadata-cleanup-lineage`
    ) {
      const request = history
      result = {
        cleanupLineage: await recordMetadataCleanupLineage(request, () =>
          createPageMetadataDriver(
            { path: `on-demand`, role: request.role },
            adapters,
            () => Promise.resolve(),
            createCoordinator,
            {
              recordLifecycle: true,
              pullSinceReloadThreshold: 0,
              fullRows: request.fullRows,
            },
          ),
        ),
        diagnostics: [],
        cleanupErrors: [],
      }
    } else if (isRecreation(history)) {
      const request = history
      const { actions, recreationStep } = recreationPlan(request)
      const recreationCommit = actions
        .slice(0, recreationStep + 1)
        .filter((action) => action.type === `commit`).length
      result = await recordMetadataRecreation(
        request,
        async () =>
          withMetadataRecreationDiagnosticFault(
            await createPageMetadataDriver(
              request,
              adapters,
              () => Promise.resolve(),
              createCoordinator,
            ),
            request.diagnosticFault,
            recreationCommit,
            request.key,
          ),
        () => {
          if (
            request.diagnosticFault === `cold restore` ||
            request.diagnosticFault === `peer-then-cold`
          )
            metadataRecreationDiagnosticFailure(`cold restore`)
          return observeMetadataFreshRuns(
            createAdapters(),
            sessionGrammarPaths[request.path].onDemand === true,
            () => Promise.resolve(),
            createCoordinator,
          )
        },
        request.fault,
      )
    } else throw new Error(`unsupported metadata renderer request`)
  } catch (error) {
    result =
      history && isRecreation(history)
        ? {
            steps: 0,
            recoveryInputs: [],
            cuts: [],
            sourceCommits: [],
            cleanupErrors: [],
            diagnostics: [
              {
                step: -1,
                checkpoint: `renderer boundary`,
                error: captureMetadataDiagnosticError(error),
              },
            ],
          }
        : {
            failedBeforeCheckpoint:
              error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error),
          }
  }
  await bridge.invoke(`atomic-reload:result`, result)
}
void run()
