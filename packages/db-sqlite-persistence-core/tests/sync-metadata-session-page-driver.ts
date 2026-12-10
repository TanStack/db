/** Small host adapter for the unchanged session production recorder. */
import { BrowserCollectionCoordinator } from '../../browser-db-sqlite-persistence/src/browser-coordinator'
import { sessionGrammarPaths } from './sync-metadata-session-paths'
import {
  createMetadataReceivingDriver,
  requireMetadataReceivingAdapter,
} from './sync-metadata-session-receiving-driver'
import type { PersistenceAdapter } from '../src'
import type { MetadataReceivingCoordinator } from './sync-metadata-session-receiving-driver'
import type { SessionHostChoice } from './sync-metadata-session-paths'

export const metadataReceivingCollectionId = `metadata-items`

// Receiving histories use plain records, arrays and scalar values. This
// comparison validates transport provenance only; the session model computes
// every expected metadata value independently.
function sameRecordedValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (
    typeof left !== `object` ||
    left === null ||
    typeof right !== `object` ||
    right === null
  )
    return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  const other = Object.keys(right)
  return (
    keys.length === other.length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        sameRecordedValue(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        ),
    )
  )
}
let run = 0
export async function createPageMetadataDriver(
  history: SessionHostChoice,
  adapters: ReadonlyArray<PersistenceAdapter>,
  closeHost: () => Promise<void>,
  createCoordinator = (
    adapter: PersistenceAdapter,
    dbName: string,
  ): MetadataReceivingCoordinator =>
    new BrowserCollectionCoordinator({ dbName, adapter }),
  options: {
    recordLifecycle?: boolean
    pullSinceReloadThreshold?: number
    fullRows?: boolean
  } = {},
) {
  const resources: Array<() => unknown> = [closeHost]
  const dbName = `metadata-page-${Date.now()}-${run++}`
  try {
    return await createMetadataReceivingDriver(
      {
        ...sessionGrammarPaths[history.path],
        ...(options.fullRows === undefined
          ? {}
          : { fullRows: options.fullRows }),
      },
      history.role,
      options.pullSinceReloadThreshold,
      {
        adapters: adapters.map(requireMetadataReceivingAdapter),
        collectionId: metadataReceivingCollectionId,
        dbName,
        createCoordinator: (adapter) => createCoordinator(adapter, dbName),
        drained: () =>
          Promise.all(
            adapters.map((adapter) =>
              adapter.runInRegularScope?.afterQueuedWork(),
            ),
          ).then(() => undefined),
        dispose: () => Promise.resolve(),
        close: closeHost,
        acquired: (_name, release) => resources.push(release),
        sameValue: sameRecordedValue,
        recordLifecycle: options.recordLifecycle,
      },
    )
  } catch (error) {
    const failures: Array<unknown> = [error]
    for (const release of resources.reverse()) {
      try {
        await release()
      } catch (failure) {
        failures.push(failure)
      }
    }
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        `Metadata page setup and cleanup failed`,
        { cause: error },
      )
    throw error
  }
}
