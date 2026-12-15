import type { Collection } from '@tanstack/db'
import type {
  ControlledSourceHandle,
  ControlledSourceOptions,
} from './contract'

/**
 * Builds the controlled source the status oracle plays, from the adapter's
 * own `createCollection`, so the Collection lives in the adapter's realm.
 * Every step goes through a public route of the sync contract:
 *
 * - `start`: the first sync run marks the Collection ready after writing its
 *   rows (`ready`), leaves it loading (`loading`), calls `fail()` at once (a
 *   failed first load at startup, `fails`), or throws (a crash at startup,
 *   `crashes`, which `startSyncImmediate` rethrows).
 * - `fail(error)` is the run's `fail()`: before Collection readiness a failed
 *   first load, after it the node's `error`.
 * - `crash(error)` calls `reload()`, whose new run throws: a throwing sync
 *   function crashes the Collection from any active status.
 * - `settle()` resolves every pending on-demand subset request.
 * - `reportError`, `reportHealthy` are the run's reports.
 */
export function makeControlledSource<T extends { id: string }>(
  createCollection: (options: any) => Collection<any, any, any>,
  id: string,
  { rows, start, syncMode }: ControlledSourceOptions<T>,
): ControlledSourceHandle<T> {
  let controls:
    | {
        begin: () => void
        write: (message: { type: string; value: T }) => void
        commit: () => void
        markReady: () => void
        fail: (error: unknown) => void
        reportError: (error: unknown) => void
        reportHealthy: (error?: unknown) => void
      }
    | undefined
  const startupError = new Error(`conformance: failed at startup`)
  let throwOnStart: unknown = start === `crashes` ? startupError : undefined
  const pendingLoads: Array<() => void> = []
  const collection = createCollection({
    id,
    getKey: (row: T) => row.id,
    syncMode,
    startSync: false,
    sync: {
      sync: (params: any) => {
        if (throwOnStart !== undefined) throw throwOnStart
        controls = params
        // An on-demand sync function always returns its loader.
        const loader =
          syncMode === `on-demand`
            ? {
                loadSubset: () =>
                  new Promise<void>((resolve) => pendingLoads.push(resolve)),
              }
            : undefined
        if (start === `fails`) {
          params.fail(startupError)
          return loader
        }
        params.begin()
        rows.forEach((value) => params.write({ type: `insert`, value }))
        params.commit()
        if (start === `ready`) params.markReady()
        return loader
      },
    },
  })
  let startup: ControlledSourceHandle<T>[`startup`] = { returned: true }
  try {
    collection.startSyncImmediate()
  } catch (error) {
    startup = { returned: false, error }
  }
  const writeRow = (type: string, row: T) => {
    controls!.begin()
    controls!.write({ type, value: row })
    controls!.commit()
  }
  return {
    collection,
    startup,
    startupError,
    insert: (row) => writeRow(`insert`, row),
    update: (row) => writeRow(`update`, row),
    remove: (row) => writeRow(`delete`, row),
    markReady: () => controls!.markReady(),
    settle: () => pendingLoads.splice(0).forEach((resolve) => resolve()),
    loadsPending: () => pendingLoads.length,
    fail: (error) => controls!.fail(error),
    crash: async (error) => {
      throwOnStart = error
      await collection.reload().catch(() => {})
    },
    reportError: (error) => controls!.reportError(error),
    reportHealthy: (...error) => controls!.reportHealthy(...error),
  }
}
