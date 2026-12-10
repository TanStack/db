/** Actual OPFS worker receiving for held-recovery cleanup and core restart. */
import { recordMetadataCleanupLineage } from '../../db-sqlite-persistence-core/tests/sync-metadata-cleanup-lineage-driver'
import { createPageMetadataDriver } from '../../db-sqlite-persistence-core/tests/sync-metadata-session-page-driver'
import { captureMetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import { openMetadataOPFSHost } from './sync-metadata-session.opfs'
import type { MetadataCleanupLineageHistory } from '../../db-sqlite-persistence-core/tests/sync-metadata-cleanup-lineage-oracle'

async function runMetadataCleanupLineageOPFS(
  history: MetadataCleanupLineageHistory,
) {
  const host = await openMetadataOPFSHost(0)
  const result = await recordMetadataCleanupLineage(history, () =>
    createPageMetadataDriver(
      { path: `on-demand`, role: history.role },
      host.adapters,
      host.close,
      undefined,
      {
        recordLifecycle: true,
        pullSinceReloadThreshold: 0,
        fullRows: history.fullRows,
      },
    ),
  )
  try {
    await host.close()
  } catch (error) {
    result.cleanupErrors.push(captureMetadataDiagnosticError(error))
  }
  return result
}
declare global {
  interface Window {
    runMetadataCleanupLineageOPFS: typeof runMetadataCleanupLineageOPFS
  }
}
window.runMetadataCleanupLineageOPFS = runMetadataCleanupLineageOPFS
