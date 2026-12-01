/** Control the applied receipt at the Collection boundary. PostgREST and
 * QueryObserver deliver the actual initial rows, including empty results. */
import { createCollection } from '@tanstack/db'
import { startupRows } from '../../db-adapter-conformance/tests/persisted-startup-oracle'
import { createDeferred } from '../../db/src/deferred'
import { controlledRead } from './eager-reload-receiving-driver'
import type {
  InitialReceiptHistory,
  InitialReceiptObservation,
} from '../../powersync-direct-db-collection/tests/initial-receipt-oracle'
import type { SyncConfigRes } from '@tanstack/db'

export async function observeSupabaseInitialReceipt(
  history: InitialReceiptHistory,
  detachedErrors: Array<string>,
): Promise<InitialReceiptObservation> {
  const provider = controlledRead()
  const options = provider.options(`receipt_rows`)
  const sync = options.sync.sync
  const receipt = createDeferred<void>()
  const reached = createDeferred<void>()
  let apply: (() => Promise<void>) | undefined
  let pending = false
  let applied = false
  let rejected = false
  options.sync = {
    ...options.sync,
    sync(params) {
      // The Supabase sync always returns a handle object.
      const handlers = sync({
        ...params,
        commit(signal) {
          if (apply) return params.commit(signal)
          pending = true
          apply = async () => {
            await params.commit(signal)
            applied = true
            pending = false
            receipt.resolve()
          }
          reached.resolve()
          return receipt.promise
        },
      }) as SyncConfigRes
      return {
        ...handlers,
        async cleanup() {
          await handlers.cleanup?.()
          if (pending) {
            pending = false
            rejected = true
            receipt.reject(
              new DOMException(
                `cleanup receipt ${history.reason}`,
                `AbortError`,
              ),
            )
          }
        },
      }
    },
  }
  const collection = createCollection(options)
  // Teardown failures join the observation after both teardown steps ran, so
  // they sit beside a completed observation instead of replacing it.
  const cleanupErrors: Array<string> = []
  let observation: InitialReceiptObservation | undefined
  try {
    await provider.deliver(startupRows(history.rows, 2))
    let preloadSettled: string | undefined
    const preload = collection.preload().then(
      () => {
        preloadSettled = `fulfilled`
      },
      (error: unknown) => {
        preloadSettled = `rejected: ${String(error)}`
      },
    )
    // The receipt is held at the first commit. A read that settles before any
    // commit reports why the receipt is missing instead of waiting forever.
    await Promise.race([reached.promise, preload])
    if (apply === undefined) {
      return (observation = {
        receiptCreated: false,
        receiptPendingAtCleanup: false,
        receiptAppliedBeforeCleanup: false,
        receiptRejected: false,
        finalStatus: collection.status,
        finalRows: [...collection.values()].map(({ id, value }) => ({
          id,
          value,
        })),
        detachedErrors: [...detachedErrors, `preload ${preloadSettled}`],
      })
    }
    if (history.cleanupAt === `after-application`) {
      await apply()
      await preload
    }
    const receiptPendingAtCleanup = pending
    const receiptAppliedBeforeCleanup = applied
    await collection.cleanup()
    for (let turn = 0; turn < 4; turn++)
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    return (observation = {
      receiptCreated: true,
      receiptPendingAtCleanup,
      receiptAppliedBeforeCleanup,
      receiptRejected: rejected,
      finalStatus: collection.status,
      finalRows: [...collection.values()].map(({ id, value }) => ({
        id,
        value,
      })),
      detachedErrors,
    })
  } finally {
    for (const result of await Promise.allSettled([
      collection.cleanup(),
      provider.dispose(),
    ]))
      if (result.status === `rejected`)
        cleanupErrors.push(String(result.reason))
    if (observation && cleanupErrors.length > 0)
      observation.cleanupErrors = cleanupErrors
  }
}
