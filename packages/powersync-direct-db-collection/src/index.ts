import { createSubsetHandlers } from './subsets'
import type { GetSubscriptions } from './subsets'
import type {
  CollectionConfig,
  SyncAppliedReceipt,
  SyncConfig,
} from '@tanstack/db'
import type {
  ConfirmWritesOptions,
  PowerSyncClient,
  StreamError,
  StreamLease,
  StreamSubscription,
  TableChanges,
} from '@powersync/standalone-client'

export type { GetSubscriptions } from './subsets'
export type { LoadSubsetOptions } from '@tanstack/db'
export {
  PowerSyncClient,
  StreamError,
  UnexpectedResponseError,
  type ConfirmWritesOptions,
  type PowerSyncClientOptions,
  type StreamLease,
  type StreamLeaseOptions,
  type StreamSubscription,
  type SyncStatus,
  type TableChanges,
  type TableListener,
} from '@powersync/standalone-client'

/**
 * The collection key: the type of the parsed row's `id`. It is a string unless
 * `parse` converts `id` to a number.
 */
export type PowerSyncKey<T> = T extends { id: infer TId }
  ? TId extends number
    ? number
    : string
  : string

interface BaseCollectionOptions<
  T extends { id: string | number },
  TKey extends string | number = PowerSyncKey<T>,
> {
  id?: string
  client: PowerSyncClient
  /**
   * The table to include in this collection.
   *
   * Typically, one uses a single collection per table (with subsets determining the Sync Streams and parameters to
   * subscribe to).
   *
   * When multiple collections on the same client use the same table, all synced rows of that table are included.
   */
  table: string
  /**
   * Decode and validate PowerSync's JSON values into application values.
   *
   * The returned `id` must be the row's PowerSync id. With `numericIds`, it is
   * the number whose decimal text is that id, for example `5` for `'5'`.
   */
  parse: (row: Record<string, unknown>) => T
  onInsert?: CollectionConfig<
    T,
    TKey,
    never,
    PowerSyncCollectionUtils
  >['onInsert']
  onUpdate?: CollectionConfig<
    T,
    TKey,
    never,
    PowerSyncCollectionUtils
  >['onUpdate']
  onDelete?: CollectionConfig<
    T,
    TKey,
    never,
    PowerSyncCollectionUtils
  >['onDelete']
}

/**
 * PowerSync sends every row `id` as text. Set `numericIds: true` when `parse`
 * converts `id` to a number, as for a backend with integer primary keys. The
 * collection key is then the number. The option is required exactly when the
 * parsed `id` is a number.
 */
type NumericIdsOption<TKey extends string | number> = TKey extends number
  ? { numericIds: true }
  : { numericIds?: false }

type SyncModeOptions =
  | {
      /** Query-driven subscriptions; this is the default when getSubscriptions is provided. */
      syncMode?: 'on-demand'
      getSubscriptions: GetSubscriptions
      streams?: never
    }
  | {
      /**
       * Streams to request while the collection is syncing, with all query filtering performed locally. May be
       * empty when rows for this table are synced through other collections or default streams.
       */
      syncMode?: 'eager'
      streams?: ReadonlyArray<StreamSubscription>
      /**
       * Whether to also request Sync Streams marked as `auto_subscribe: true` in the Sync Config.
       *
       * Defaults to false.
       */
      includeDefaultStreams?: boolean
      getSubscriptions?: never
    }

type CollectionOptionsWithKey<
  T extends { id: string | number },
  TKey extends string | number,
> = BaseCollectionOptions<T, TKey> & NumericIdsOption<TKey> & SyncModeOptions

export type PowerSyncCollectionOptions<T extends { id: string | number }> =
  CollectionOptionsWithKey<T, PowerSyncKey<T>>

export type PowerSyncCollectionUtils = {
  /**
   * Call after the app's backend write commits.
   *
   * This requests a checkpoint from the PowerSync service. As this happens _after_ the write has made it into the
   * source database, PowerSync can determine when data including the write has synced back down.
   *
   * This waits for the checkpoint to be requested _and_ to have been downloaded, validated and applied locally.
   * Awaiting this in an `onInsert`, `onUpdate` or `onDelete` callback ensures the optimistic state is replaced with
   * confirmed data without flickering.
   */
  confirmWrites: (options?: ConfirmWritesOptions) => Promise<void>
}

type PowerSyncConfig<
  T extends { id: string | number },
  TKey extends string | number = PowerSyncKey<T>,
> = CollectionConfig<T, TKey, never, PowerSyncCollectionUtils> & {
  utils: PowerSyncCollectionUtils
}

export function powerSyncCollectionOptions<T extends { id: string }>(
  options: CollectionOptionsWithKey<T, string>,
): PowerSyncConfig<T, string>
export function powerSyncCollectionOptions<T extends { id: number }>(
  options: CollectionOptionsWithKey<T, number>,
): PowerSyncConfig<T, number>
export function powerSyncCollectionOptions<
  T extends { id: string | number },
  Key extends string | number,
>(options: CollectionOptionsWithKey<T, Key>): PowerSyncConfig<T, Key> {
  const { client } = options
  const numericIds = options.numericIds === true
  const onDemand = options.getSubscriptions !== undefined
  // The key of the row with PowerSync id `id`, or undefined when no parsed row
  // can have that id: with numericIds, only canonical integer text round-trips.
  const keyOf = (id: string): Key | undefined => {
    if (!numericIds) return id as Key
    const key = Number(id)
    return Number.isSafeInteger(key) && String(key) === id
      ? (key as Key)
      : undefined
  }
  const sync: SyncConfig<T, Key> = {
    rowUpdateMode: 'full',
    sync: ({
      begin,
      write,
      commit,
      markReady,
      reportError,
      reportHealthy,
      fail,
      truncate,
      collection,
    }) => {
      const controller = new AbortController()
      let replacePending = true
      // An eager run waits for its lease before showing cached rows from an
      // earlier run. An empty lease settles without remote input. On-demand
      // readiness instead belongs to each loadSubset promise.
      let synced = onDemand
      let active = true
      let lastApplied: SyncAppliedReceipt = true
      let unlisten = () => {}
      let unsubscribeStatus = () => {}
      let lease: StreamLease | undefined
      let subsets: ReturnType<typeof createSubsetHandlers> | undefined
      // The connection keeps its first failure. Every distinct stream failure
      // stays open until its lease recovers or releases its final claim.
      let connectionError: Error | undefined
      const streamErrors = new Map<
        StreamLease,
        { errors: Set<StreamError>; signal: AbortSignal }
      >()

      const cleanup = () => {
        if (!active) return
        active = false
        controller.abort()
        unsubscribeStatus()
        subsets?.cleanup()
        lease?.release()
        unlisten()
      }
      const stop = (cause: unknown) => {
        if (!active) return
        cleanup()
        fail(cause)
      }
      // The client retries failed connections: before the first ready the
      // collection keeps loading, and after it the outage is reported.
      const onConnectionError = (error: Error) => {
        if (!active || collection.status !== 'ready' || connectionError) return
        connectionError = error
        reportError(error)
      }
      // A stream error lasts until a reconnect with other parameters, so it
      // fails the first load. After it, the rows stay and it is reported.
      const onStreamError = (
        source: StreamLease,
        error: StreamError,
        signal = controller.signal,
      ) => {
        if (!active) return
        if (collection.status !== 'ready') return stop(error)
        streamErrors.set(source, {
          errors: new Set([...(streamErrors.get(source)?.errors ?? []), error]),
          signal,
        })
        reportError(error)
      }
      const clearStreamError = (source: StreamLease) => {
        const previous = streamErrors.get(source)
        if (!active || !previous) return
        streamErrors.delete(source)
        for (const error of previous.errors) {
          if (
            [...streamErrors.values()].every(
              (other) => !other.errors.has(error),
            )
          )
            reportHealthy(error)
        }
      }
      // The client enters `ready` when a full checkpoint is applied after
      // (re)connecting. An earlier status listener can change requested streams
      // before this callback runs, so each wait inherits its lease/run signal.
      // A full checkpoint heals the connection independently of stream errors.
      const onCheckpointApplied = () => {
        if (!active || client.status.state !== 'ready') return
        if (connectionError) {
          const recovered = connectionError
          connectionError = undefined
          reportHealthy(recovered)
        }
        const sources = new Set(streamErrors.keys())
        if (lease) sources.add(lease)
        Promise.all(
          [...sources].map((source) => {
            const previous = streamErrors.get(source)
            return source
              .waitForSync(previous?.signal ?? controller.signal)
              .then(() => {
                if (streamErrors.get(source) === previous)
                  clearStreamError(source)
              })
          }),
        ).catch(() => {})
      }
      const onChanges = (changes: TableChanges) => {
        if (!active || !synced) return
        // Changes are only delivered once, so rows that cannot be applied
        // leave the collection out of sync for good.
        try {
          applyChanges(changes)
        } catch (error) {
          stop(error)
        }
      }
      const applyChanges = (
        changes: TableChanges,
        replace = replacePending && !onDemand,
      ) => {
        const writes: Array<
          { type: 'delete'; key: Key } | { type: 'update'; value: T }
        > = []
        for (const [id, row] of changes) {
          if (row == null) {
            const key = keyOf(id)
            // No parsed row can have a non-canonical id, so none is deleted.
            if (key !== undefined) writes.push({ type: 'delete', key })
            continue
          }
          const value = options.parse({ ...row, id })
          if (value.id !== keyOf(id))
            throw new Error(
              numericIds
                ? 'With numericIds, parse must return the PowerSync row id as the safe integer it spells'
                : 'parse must preserve the PowerSync row id',
            )
          writes.push({ type: 'update', value })
        }
        if (!replace && !writes.length) return
        if (replace) replacePending = false
        begin()
        // A confirmed table replaces earlier rows; readiness stays separate.
        if (replace) truncate({ markReady: false })
        for (const operation of writes) write(operation)
        const applied = commit(controller.signal)
        lastApplied = applied
        // Never block ingestion on application: TanStack can hold this receipt
        // behind a mutation handler which is itself waiting for confirmWrites().
        if (applied !== true) {
          applied.then(undefined, stop)
        }
      }

      if (onDemand) {
        subsets = createSubsetHandlers(
          client,
          options.getSubscriptions,
          (streams) => {
            if (active && replacePending && streams?.length) {
              try {
                applyChanges(client.tableSnapshot(options.table), true)
              } catch (error) {
                stop(error)
                throw error
              }
            }
            return lastApplied
          },
          { onError: onStreamError, onRelease: clearStreamError },
        )
      }
      // Handler ownership exists before listen can synchronously refuse a
      // cached row. Even a failed startup returns valid on-demand handlers.
      const handlers = subsets
        ? {
            loadSubset: subsets.loadSubset,
            unloadSubset: subsets.unloadSubset,
            cleanup,
          }
        : cleanup

      try {
        // Delivers the current rows synchronously, so a parse error may already
        // have stopped the run when this returns.
        unlisten = client.listen(options.table, {
          onChanges,
          onError: onConnectionError,
        })
        if (controller.signal.aborted) {
          unlisten()
          return handlers
        }
        unsubscribeStatus = client.subscribeStatus(onCheckpointApplied)
        if (!onDemand) {
          const eager = client.acquireStreams(options.streams ?? [], {
            onError: (error) => onStreamError(eager, error),
            includeDefaultStreams: options.includeDefaultStreams ?? false,
          })
          lease = eager
        }

        if (lease) {
          lease
            .waitForSync(controller.signal)
            .then(async () => {
              if (controller.signal.aborted) return
              synced = true
              // The changes until now were skipped, so read the whole table.
              onChanges(client.tableSnapshot(options.table))
              await lastApplied
              if (active) markReady()
            })
            .catch(stop)
        } else {
          // Readiness for on-demand data is tracked by each loadSubset promise.
          // Starting the collection itself requires no remote table snapshot.
          markReady()
        }

        return handlers
      } catch (error) {
        cleanup()
        throw error
      }
    },
  }

  return {
    id: options.id,
    syncMode: onDemand ? 'on-demand' : 'eager',
    getKey: (row) => {
      const { id } = row
      if (numericIds ? !Number.isSafeInteger(id) : typeof id !== 'string')
        throw new Error(
          numericIds
            ? 'With numericIds, a row id must be a safe integer'
            : 'Row must have a string id; set numericIds for number ids',
        )
      return id as Key
    },
    onInsert: options.onInsert,
    onUpdate: options.onUpdate,
    onDelete: options.onDelete,
    utils: { confirmWrites: client.confirmWrites.bind(client) },
    sync,
  }
}
