import {
  CollectionConfigurationError,
  CollectionIsInErrorStateError,
  CollectionPreloadAbortedError,
  CollectionReloadCrashedError,
  CollectionReloadDuringSyncEntryError,
  DuplicateKeySyncError,
  LoadSubsetOperationAbortedError,
  NoPendingSyncTransactionCommitError,
  NoPendingSyncTransactionWriteError,
  SyncCleanupError,
  SyncRowReusedWithoutPreviousValueError,
  SyncTransactionAbortedError,
  SyncTransactionAlreadyCommittedError,
  SyncTransactionAlreadyCommittedWriteError,
} from '../errors'
import { createDeferred } from '../deferred'
import { codedMessage, devBuild } from '../error-message'
import { withAcceptedReceipt } from '../sync-receipt'
import { assertCollectionKey } from '../utils'
import { isPromiseLike } from '../utils/type-guards'
import { reportUncaught } from '../utils/callbacks'
import { LIVE_QUERY_INTERNAL } from '../query/live/internal.js'
import { isFailedStatus } from '../live-query-primitives.js'
import { automaticRowMetadataWrite, truncatesSourceKey } from './state'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type {
  ChangeMessageOrDeleteKeyMessage,
  CleanupFn,
  CollectionConfig,
  LoadSubsetFn,
  LoadSubsetOptions,
  LoadSubsetRequestResult,
  OptimisticChangeMessage,
  SyncBeginOptions,
  SyncConfigRes,
  SyncMetadataApi,
  SyncPublicationIdentity,
} from '../types'
import type { CollectionImpl } from './index.js'
import type {
  CollectionStateManager,
  PendingMetadataWrite,
  StageSyncApplication,
} from './state'
import type { CollectionLifecycleManager } from './lifecycle'
import type { CollectionEventsManager } from './events.js'
import type { LiveQueryCollectionUtils } from '../query/live/collection-config-builder.js'
import type { Deferred } from '../deferred'

/**
 * Internal marker for a whole-row update the wrapping sync has already judged.
 * @internal
 */
export const syncWriteNamesWholeRow: unique symbol = Symbol()

type SyncApplication = {
  layoutChanged?: boolean
  stage?: StageSyncApplication
}

type DeferredLoadSubset = {
  options: LoadSubsetOptions
  deferred: Deferred<void>
}

type LoadSubsetOperation = {
  pending: Set<Promise<unknown>>
  waiting: boolean
  completed: boolean
  hasError: boolean
  error?: unknown
  deferred?: Deferred<void>
}

function shallowEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): boolean {
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.is(left[key], right[key]))
  )
}

export class CollectionSyncManager<
  TOutput extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
  TSchema extends StandardSchemaV1 = StandardSchemaV1,
  TInput extends object = TOutput,
> {
  private collection!: CollectionImpl<TOutput, TKey, any, TSchema, TInput>
  private state!: CollectionStateManager<TOutput, TKey, TSchema, TInput>
  private lifecycle!: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
  private _events!: CollectionEventsManager
  private config!: CollectionConfig<TOutput, TKey, TSchema, any>
  private id: string
  private syncMode: `eager` | `on-demand`
  private applications?: WeakMap<SyncPublicationIdentity, SyncApplication>
  // Development only: each written row object's fields when it was written.
  private writtenRows: WeakMap<object, Record<string, unknown>> | undefined

  public preloadPromise: Promise<void> | null = null
  private rejectPreload?: (error: unknown) => void
  public syncCleanupFn: CleanupFn | null = null
  public syncLoadSubsetFn: LoadSubsetFn | null = null
  public syncUnloadSubsetFn: ((options: LoadSubsetOptions) => void) | null =
    null

  private pendingLoadSubsetPromises: Set<Promise<unknown>> = new Set()
  private activeLoadSubsetOperation: LoadSubsetOperation | undefined
  private loadSubsetOperations = new Set<LoadSubsetOperation>()
  private syncStartDeferred = false
  private syncStartRequested = false
  private deferredLoadSubsets: Array<DeferredLoadSubset> = []
  // Fences callbacks retained across reentrant sync entry and cleanup. This
  // changes at both boundaries; syncRunGeneration changes at cleanup and when
  // a reload retires a run.
  private syncCallbackEpoch = 0
  private syncRunGeneration = 0
  private syncEntryActive = false
  // A loadSubset call of the adapter is running; a reload from it would
  // retire the run under the call.
  private loadSubsetDepth = 0
  // A reload's new sync run has not begun its first transaction yet.
  private pendingSyncEntryCleanup:
    | {
        tasks: Array<Promise<void>>
        failure?: { error: unknown }
        onSettled?: (failure?: { error: unknown }) => void
        completion?: Deferred<void>
      }
    | undefined

  /**
   * Creates a new CollectionSyncManager instance
   */
  constructor(
    config: CollectionConfig<TOutput, TKey, TSchema, any>,
    id: string,
  ) {
    this.config = config
    this.id = id
    this.syncMode = config.syncMode ?? `eager`
  }

  setDeps(deps: {
    collection: CollectionImpl<TOutput, TKey, any, TSchema, TInput>
    state: CollectionStateManager<TOutput, TKey, TSchema, TInput>
    lifecycle: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
    events: CollectionEventsManager
  }) {
    this.collection = deps.collection
    this.state = deps.state
    this.lifecycle = deps.lifecycle
    this._events = deps.events
  }

  /**
   * Core keeps the object a source writes as the stored row. A source that
   * changes that object in place and writes it again has already
   * overwritten the previous value core would publish, unless it passes
   * `previousValue`. Rewriting an unchanged object stays valid.
   */
  private checkReusedRow(
    key: TKey,
    type: string,
    message: { value: TOutput; previousValue?: TOutput },
  ): void {
    const value = message.value as Record<string, unknown>
    const writtenRows = (this.writtenRows ??= new WeakMap())
    try {
      const written = writtenRows.get(value)
      if (
        written &&
        type === `update` &&
        // A write that names its previous value declares the reuse.
        !(`previousValue` in message) &&
        !shallowEqual(written, value)
      ) {
        throw new SyncRowReusedWithoutPreviousValueError(key)
      }
      writtenRows.set(value, { ...value })
    } catch (error) {
      if (error instanceof SyncRowReusedWithoutPreviousValueError) throw error
      // A row that cannot be read reports its failure where it is applied.
      writtenRows.delete(value)
    }
  }

  private createDuplicateKeyError(key: TKey): DuplicateKeySyncError {
    const utils = this.config.utils as
      Partial<LiveQueryCollectionUtils> | undefined
    const internal = utils?.[LIVE_QUERY_INTERNAL]
    return new DuplicateKeySyncError(key, this.id, {
      hasCustomGetKey: internal?.hasCustomGetKey ?? false,
      hasJoins: internal?.hasJoins ?? false,
      hasDistinct: internal?.hasDistinct ?? false,
    })
  }

  /** Mark the active sync transaction as changing collection layout. */
  public markLayoutChange(): void {
    this.getActivePendingSyncTransaction().layoutChanged = true
  }

  /** Give one sync transaction ownership of this graph publication. */
  public createPublicationIdentity(
    application: SyncApplication,
  ): SyncPublicationIdentity {
    const identity = {} as SyncPublicationIdentity
    const applications = (this.applications ??= new WeakMap())
    applications.set(identity, application)
    return identity
  }

  /**
   * Start the sync process for this collection
   * This is called when the collection is first accessed or preloaded
   */
  public startSync(): void {
    this.lifecycle.assertCanStartSync()
    if (
      this.lifecycle.status !== `idle` &&
      this.lifecycle.status !== `cleaned-up`
    ) {
      return // Already started or in progress
    }

    if (this.syncStartDeferred) {
      this.syncStartRequested = true
      return
    }

    const syncCallbackEpoch = this.invalidateSyncCallbacks()
    this.lifecycle.setStatus(`loading`)
    if (syncCallbackEpoch !== this.syncCallbackEpoch) return
    const readyFailure = this.enterSync(syncCallbackEpoch)
    if (readyFailure) throw readyFailure.error
  }

  /**
   * Start a new sync run while everything visible stays: the rows, the
   * status, and the node's problems. The new run replaces the rows only with
   * a snapshot or its own truncate, and every other write applies on the
   * kept rows. The reload completes when a replacement applies, or at the
   * run's `markReady()`. A reload in flight returns its promise; a crashed
   * Collection cannot reload.
   */
  public reload(): Promise<void> {
    const status = this.lifecycle.status
    if (status === `crashed`) {
      return Promise.reject(new CollectionReloadCrashedError(this.id))
    }
    try {
      this.lifecycle.assertCanStartSync()
    } catch (error) {
      return Promise.reject(error)
    }
    if (this.lifecycle.reloading) return this.lifecycle.beginReload()
    if (status === `idle` || status === `cleaned-up`) return this.preload()
    if (this.syncEntryActive || this.loadSubsetDepth > 0) {
      return Promise.reject(new CollectionReloadDuringSyncEntryError(this.id))
    }
    // Listeners run while the reload announces itself, retires the run, and
    // detaches subscription demand. A cleanup one of them runs ends the
    // reload with its run, so the epoch is set before any of them, and it is
    // checked once they have all run.
    const syncCallbackEpoch = this.invalidateSyncCallbacks()
    const reload = this.lifecycle.beginReload()
    // A retired run whose cleanup fails broke the adapter contract.
    void this.retireSyncRun().catch((error: unknown) =>
      this.lifecycle.crash(error),
    )
    // Subscriptions detach demand from the retired run and replay on-demand
    // demand through the new run's loader.
    this.lifecycle.retireSubscriptionDemand()
    if (syncCallbackEpoch !== this.syncCallbackEpoch) return reload
    try {
      // A ready callback that throws reaches no caller: the reload settles
      // with the status, which stays ready, so the throw is reported.
      const readyFailure = this.enterSync(syncCallbackEpoch)
      if (readyFailure) reportUncaught(readyFailure.error)
    } catch (error) {
      this.lifecycle.abandonReload(error)
    }
    return reload
  }

  private invalidateSyncCallbacks(): number {
    this.state.retireRawTruncateRegistration()
    return ++this.syncCallbackEpoch
  }

  /**
   * Run the sync function. A sync function that throws crashes the run and
   * rethrows; a ready callback that throws while it runs is returned.
   */
  private enterSync(syncCallbackEpoch: number): { error: unknown } | undefined {
    const isCurrentSync = () => syncCallbackEpoch === this.syncCallbackEpoch
    let loadedSubsetsInvalidationQueued = false
    const finishReadyFailures = this.lifecycle.deferReadyFailures()
    let readyFailure: { error: unknown } | undefined

    this.syncEntryActive = true
    try {
      const syncRes = normalizeSyncFnResult(
        this.config.sync.sync({
          collection: this.collection,
          begin: (options?: SyncBeginOptions) => {
            if (!isCurrentSync()) return
            const applied = createDeferred<void>()
            // A source may ignore a stream receipt. Keep cancellation from
            // becoming an unhandled rejection while preserving the original
            // promise's rejection for callers that do await it.
            void applied.promise.catch(() => undefined)
            // A snapshot carries every row, so its commit replaces them, as a
            // truncate that does not mark ready.
            const snapshot = options?.snapshot === true
            this.state.pendingSyncedTransactions.push({
              committed: false,
              applicationStarted: false,
              appliedSuccessfully: false,
              layoutChanged: false,
              publication: options?.publication,
              operations: [],
              rowMetadataWrites: new Map(),
              explicitRowMetadataWrites: new Map(),
              collectionMetadataWrites: new Map(),
              applied,
              duplicateKeyError: (key) => this.createDuplicateKeyError(key),
              truncate: snapshot,
              truncateMarkReady: false,
            })
            if (snapshot) this.state.refreshPendingSyncedProjection()
          },
          write: (
            messageWithOptionalKey: ChangeMessageOrDeleteKeyMessage<
              TOutput,
              TKey
            >,
          ) => {
            if (!isCurrentSync()) return
            const pendingTransaction = this.getWritableSyncTransaction()
            if (!pendingTransaction) return

            const key =
              `key` in messageWithOptionalKey
                ? messageWithOptionalKey.key
                : this.config.getKey(messageWithOptionalKey.value)
            // Ordered Collection state needs keys of the declared key type.
            assertCollectionKey(key, messageWithOptionalKey)

            let messageType = messageWithOptionalKey.type

            // Check if an item with this key already exists when inserting.
            // During a reload, as at any time, the rows the Collection holds
            // are the baseline: an insert of one throws.
            if (messageWithOptionalKey.type === `insert`) {
              const disposition = this.state.classifyPendingSyncedInsert(
                key,
                messageWithOptionalKey.value,
              )
              if (disposition === `duplicate`)
                throw this.createDuplicateKeyError(key)
              messageType = disposition
            }

            if (`value` in messageWithOptionalKey && devBuild()) {
              this.checkReusedRow(key, messageType, messageWithOptionalKey)
            }

            // An insert names the whole row, so it replaces the row even as
            // an update. A wrapping sync can also name the whole row without
            // asking core to judge it as an insert during a projection rebuild.
            const message = {
              ...messageWithOptionalKey,
              type: messageType,
              key,
              originalSyncType:
                messageWithOptionalKey.type === `insert`
                  ? (`insert` as const)
                  : (
                        messageWithOptionalKey as {
                          [syncWriteNamesWholeRow]?: true
                        }
                      )[syncWriteNamesWholeRow]
                    ? (`update` as const)
                    : undefined,
            } as OptimisticChangeMessage<TOutput, TKey> & {
              originalSyncType?: `insert` | `update`
            }
            pendingTransaction.operations.push(message)
            this.state.stagePendingSyncOperation(
              message,
              pendingTransaction.preserveHydrationSeedKeys?.has(key),
            )

            const metadataWrite = automaticRowMetadataWrite(message)
            if (metadataWrite) {
              pendingTransaction.rowMetadataWrites.set(key, metadataWrite)
            }
          },
          commit: (signal?: AbortSignal) => {
            if (!isCurrentSync()) return true
            const pendingTransaction =
              this.state.pendingSyncedTransactions.at(-1)
            if (!pendingTransaction) {
              throw new NoPendingSyncTransactionCommitError()
            }
            if (pendingTransaction.committed) {
              throw new SyncTransactionAlreadyCommittedError()
            }

            const publication = pendingTransaction.publication
            const application =
              publication && this.applications?.get(publication)
            if (publication && application)
              this.applications?.delete(publication)
            pendingTransaction.publication = undefined

            const initialInvalidation = pendingTransaction.invalidationError
            if (signal?.aborted || initialInvalidation !== undefined) {
              this.state.cancelPendingSyncedTransaction(
                pendingTransaction,
                signal?.aborted ? undefined : initialInvalidation,
              )
              return pendingTransaction.applied.promise
            }
            if (
              signal &&
              this.state.holdTruncateAnswer(signal, pendingTransaction)
            )
              return pendingTransaction.applied.promise

            pendingTransaction.layoutChanged ||=
              application?.layoutChanged ?? false
            const stage = application?.stage
            if (stage) {
              try {
                // A wrapping sync can forward a younger graph offer after
                // the root crashed while applying an older one.
                if (this.lifecycle.status === `crashed`)
                  throw this.lifecycle.getSyncError()
                pendingTransaction.prepareApplication = stage(
                  this.state.willDeferSyncApplication() ||
                    this.state.hasHeldSyncTransaction(),
                  this.state.resumeSyncApplication,
                  () => !this.state.hasPersistingTransaction(),
                )
              } catch (error) {
                if (isCurrentSync()) {
                  this.state.cancelPendingSyncedTransaction(
                    pendingTransaction,
                    error,
                  )
                  throw error
                }
              }
              // A facade can retire this run from its index callback before
              // the root has accepted the transaction.
              if (!isCurrentSync()) {
                pendingTransaction.prepareApplication?.discard?.()
                pendingTransaction.applied.reject(
                  new SyncTransactionAbortedError(),
                )
                return pendingTransaction.applied.promise
              }
              // Preparation can run index code. It can abort this signal or
              // accept a competing transaction that invalidates the open write.
              if (
                signal?.aborted ||
                pendingTransaction.invalidationError !== undefined
              ) {
                try {
                  pendingTransaction.prepareApplication?.discard?.()
                } finally {
                  this.state.cancelPendingSyncedTransaction(
                    pendingTransaction,
                    signal?.aborted
                      ? undefined
                      : pendingTransaction.invalidationError,
                  )
                }
                return pendingTransaction.applied.promise
              }
            }
            pendingTransaction.committed = true
            // Core accepts the transaction now. The receipt resolves when it
            // applies in commit order. One
            // held by a persisting optimistic transaction becomes visible when
            // that transaction settles.
            this.state.acceptSyncTransaction(pendingTransaction)
            // A publication callback can retire this run after it applied.
            if (pendingTransaction.appliedSuccessfully) return true
            return withAcceptedReceipt(pendingTransaction.applied.promise, true)
          },
          markReady: () => {
            // Readiness counts accepted rows. Rows a persisting optimistic
            // transaction holds still publish with the drop of its state.
            if (isCurrentSync()) this.lifecycle.markReady()
          },
          fail: (error: unknown) => {
            if (isCurrentSync()) this.lifecycle.fail(error)
          },
          reportError: (error: unknown) => {
            if (isCurrentSync()) this.lifecycle.reportError(error)
          },
          reportHealthy: (error?: unknown) => {
            if (isCurrentSync()) this.lifecycle.reportHealthy(error)
          },
          truncate: (options) => {
            if (!isCurrentSync()) return
            const pendingTransaction = this.getWritableSyncTransaction()
            if (!pendingTransaction) return

            // Clear all operations from the current transaction
            pendingTransaction.operations = []
            pendingTransaction.rowMetadataWrites.clear()
            pendingTransaction.explicitRowMetadataWrites.clear()
            // Intentionally preserve collectionMetadataWrites across truncate.
            // Collection-scoped metadata (for example persisted resume/reset
            // state) can be staged before truncate and should commit atomically
            // with the truncate transaction.

            // Mark the transaction as a truncate operation. During commit, this triggers:
            // - Delete events for all previously synced keys (excluding optimistic-deleted keys)
            // - Clearing of syncedData/syncedMetadata
            // - Subsequent synced ops applied on the fresh base
            // - Finally, optimistic mutations re-applied on top (single batch)
            pendingTransaction.truncate = true
            pendingTransaction.truncateMarkReady = options?.markReady ?? true
            this.state.refreshPendingSyncedProjection()
          },
          invalidateLoadedSubsets: () => {
            if (!isCurrentSync() || loadedSubsetsInvalidationQueued) return
            // One revalidation per turn, after the refetch's rows apply.
            loadedSubsetsInvalidationQueued = true
            queueMicrotask(() => {
              loadedSubsetsInvalidationQueued = false
              if (!isCurrentSync()) return
              this._events.emit(`loadedSubsets:invalidated`, {
                type: `loadedSubsets:invalidated`,
                collection: this.collection,
              })
            })
          },
          metadata: this.createSyncMetadataApi(isCurrentSync),
        }),
      )
      this.syncEntryActive = false
      readyFailure = finishReadyFailures()

      if (!isCurrentSync()) {
        if (syncRes?.cleanup) {
          this.registerPendingSyncEntryCleanup(syncRes.cleanup)
        }
        this.completePendingSyncEntryCleanup()
        return readyFailure
      }

      // Store cleanup function if provided
      this.syncCleanupFn = syncRes?.cleanup ?? null

      // Store loadSubset function if provided
      this.syncLoadSubsetFn = syncRes?.loadSubset ?? null

      // Store unloadSubset function if provided
      this.syncUnloadSubsetFn = syncRes?.unloadSubset ?? null

      // Validate: on-demand mode requires a loadSubset function
      if (this.syncMode === `on-demand` && !this.syncLoadSubsetFn) {
        throw new CollectionConfigurationError(
          devBuild() && process.env.NODE_ENV !== `production`
            ? `Collection "${this.id}" is configured with syncMode "on-demand" but the sync function did not return a loadSubset handler. ` +
                `Either provide a loadSubset handler or use syncMode "eager".`
            : codedMessage(210, { id: this.id }),
        )
      }

      // Every route into sync passes through here, so it is the one place
      // that sees sync start ahead of the subscriber that would justify it.
      // `addSubscriber` counts itself in before calling us, so a subscription
      // starting sync leaves the timer alone.
      this.lifecycle.startGCTimerIfUnsubscribed()
    } catch (error) {
      this.syncEntryActive = false
      this.completePendingSyncEntryCleanup()
      finishReadyFailures()
      // A throwing sync function is a programming error, even after ready.
      // A run that already called fail() reported its error. Status cannot
      // tell: during a reload it still shows the previous run's.
      if (isCurrentSync() && !this.lifecycle.stoppedThisRun)
        this.lifecycle.crash(error)
      throw error
    }
    return readyFailure
  }

  public deferStart(): boolean {
    if (
      this.lifecycle.status !== `idle` &&
      this.lifecycle.status !== `cleaned-up`
    ) {
      return false
    }

    this.syncStartDeferred = true
    return true
  }

  public resumeStart(): void {
    if (!this.syncStartDeferred) {
      return
    }

    this.syncStartDeferred = false
    const shouldStart =
      this.syncStartRequested || this.deferredLoadSubsets.length > 0
    this.syncStartRequested = false
    const deferredLoadSubsets = this.deferredLoadSubsets
    this.deferredLoadSubsets = []
    const syncRunGeneration = this.syncRunGeneration

    try {
      if (shouldStart) {
        this.startSync()
      }
    } catch (error) {
      for (const { deferred } of deferredLoadSubsets) {
        deferred.reject(error)
      }
      throw error
    }

    for (const { options, deferred } of deferredLoadSubsets) {
      const loadSubset = this.syncLoadSubsetFn
      try {
        if (
          syncRunGeneration !== this.syncRunGeneration ||
          options.signal?.aborted
        ) {
          throw new LoadSubsetOperationAbortedError()
        }
        const result = loadSubset
          ? this.callLoadSubset(loadSubset, options)
          : true
        if (result instanceof Promise) {
          void result.then(
            (sourceResult) => deferred.resolve(sourceResult),
            (error: unknown) => deferred.reject(error),
          )
        } else {
          deferred.resolve(undefined)
        }
      } catch (error) {
        deferred.reject(error)
      }
    }
  }

  private getActivePendingSyncTransaction() {
    const pendingTransaction = this.state.pendingSyncedTransactions.at(-1)

    if (!pendingTransaction) {
      throw new NoPendingSyncTransactionWriteError()
    }
    if (pendingTransaction.committed) {
      throw new SyncTransactionAlreadyCommittedWriteError()
    }

    return pendingTransaction
  }

  /**
   * The open transaction that takes a row write or truncate. A replay can
   * invalidate an open transaction between writes. Its commit receipt owns
   * that failure; later writes, a truncate included, cannot revive it, so
   * they are ignored. Its metadata writes need no check: no read includes an
   * invalid transaction, and it never applies.
   */
  private getWritableSyncTransaction() {
    const pendingTransaction = this.getActivePendingSyncTransaction()
    return pendingTransaction.invalidationError === undefined
      ? pendingTransaction
      : undefined
  }

  /** Record an explicit row metadata write and its place among the operations. */
  private writeExplicitRowMetadata(
    key: TKey,
    write: PendingMetadataWrite,
  ): void {
    const pendingTransaction = this.getActivePendingSyncTransaction()
    pendingTransaction.explicitRowMetadataWrites.set(key, {
      position: pendingTransaction.operations.length,
      write,
    })
    pendingTransaction.rowMetadataWrites.set(key, write)
  }

  /** Bind recovered metadata to the transaction the persistence wrapper opened. */
  public captureBaselineRowMetadata():
    ((key: TKey, value: unknown, preserveSeed: boolean) => void) | undefined {
    const transaction = this.state.pendingSyncedTransactions.at(-1)
    if (!transaction || transaction.committed) return
    return (key, value, preserveSeed) => {
      if (
        this.state.pendingSyncedTransactions.at(-1) !== transaction ||
        transaction.committed ||
        transaction.invalidationError !== undefined ||
        transaction.rowMetadataWrites.has(key)
      )
        return
      this.writeExplicitRowMetadata(
        key,
        value === undefined ? { type: `delete` } : { type: `set`, value },
      )
      if (preserveSeed)
        (transaction.preserveHydrationMetadata ??= new Map()).set(key, true)
    }
  }

  private createSyncMetadataApi(
    isCurrentSync: () => boolean,
  ): SyncMetadataApi<TKey> {
    return {
      persistence: null,
      row: {
        get: (key) => {
          if (!isCurrentSync()) return undefined
          // A source reads its own session: every accepted or open sync
          // transaction that no invalidation ended, newest first, then
          // applied state. A truncate hides older row metadata, except a
          // wrapping sync's storage read, which keeps it, and a schema reset's
          // kept seeds (decision 20). The wrapper reads its own open reset.
          const pending = this.state.pendingSyncedTransactions
          for (let index = pending.length - 1; index >= 0; index--) {
            const transaction = pending[index]!
            if (transaction.invalidationError !== undefined) continue
            const write = transaction.rowMetadataWrites.get(key)
            if (write) return write.type === `delete` ? undefined : write.value
            if (truncatesSourceKey(transaction, key)) return undefined
          }
          return this.state.syncedMetadata.get(key)
        },
        set: (key, metadata) => {
          if (isCurrentSync())
            this.writeExplicitRowMetadata(key, { type: `set`, value: metadata })
        },
        delete: (key) => {
          if (isCurrentSync())
            this.writeExplicitRowMetadata(key, { type: `delete` })
        },
      },
      collection: {
        get: (key) => {
          if (!isCurrentSync()) return undefined
          // Newest first, like row metadata. A truncate keeps collection
          // metadata.
          const pending = this.state.pendingSyncedTransactions
          for (let index = pending.length - 1; index >= 0; index--) {
            const transaction = pending[index]!
            if (transaction.invalidationError !== undefined) continue
            const write = transaction.collectionMetadataWrites.get(key)
            if (write) return write.type === `delete` ? undefined : write.value
          }
          return this.state.syncedCollectionMetadata.get(key)
        },
        set: (key, value) => {
          if (!isCurrentSync()) return
          this.getActivePendingSyncTransaction().collectionMetadataWrites.set(
            key,
            { type: `set`, value },
          )
        },
        delete: (key) => {
          if (!isCurrentSync()) return
          this.getActivePendingSyncTransaction().collectionMetadataWrites.set(
            key,
            { type: `delete` },
          )
        },
        list: (prefix) => {
          if (!isCurrentSync()) return []
          // Every pending transaction applies over applied state, oldest
          // first, so the newest write for each key wins.
          const merged = new Map(this.state.syncedCollectionMetadata)
          for (const transaction of this.state.pendingSyncedTransactions) {
            if (transaction.invalidationError !== undefined) continue
            for (const [key, write] of transaction.collectionMetadataWrites) {
              if (write.type === `delete`) merged.delete(key)
              else merged.set(key, write.value)
            }
          }

          return Array.from(merged.entries())
            .filter(([key]) => (prefix ? key.startsWith(prefix) : true))
            .map(([key, value]) => ({
              key,
              value,
            }))
        },
      },
    }
  }

  /** Whether a caller is still waiting for the initial sync to finish. */
  public get hasPendingPreload(): boolean {
    return this.rejectPreload !== undefined
  }

  /**
   * Preload the collection data by starting sync if not already started
   * Multiple concurrent calls will share the same promise
   */
  public preload(): Promise<void> {
    try {
      this.lifecycle.assertCanStartSync()
      // A direct reader owns this demand even if an earlier render left a
      // sync start deferred. Its preload must be able to start the source.
      if (this.syncStartDeferred) this.resumeStart()
    } catch (error) {
      return Promise.reject(error)
    }
    // Warm preloads need the same handoff time as a load that just finished,
    // including when the previous GC deadline already queued idle cleanup.
    if (this.lifecycle.status === `ready`) {
      this.lifecycle.cancelGCTimer()
      this.lifecycle.startGCTimerIfUnsubscribed()
    }
    if (this.preloadPromise) {
      return this.preloadPromise
    }

    // Warn when calling preload on an on-demand collection
    if (
      devBuild() &&
      process.env.NODE_ENV !== `production` &&
      this.syncMode === `on-demand`
    ) {
      console.warn(
        `${this.id ? `[${this.id}] ` : ``}Calling .preload() on a collection with syncMode "on-demand" is a no-op. ` +
          `In on-demand mode, data is only loaded when queries request it. ` +
          `Instead, create a live query and call .preload() on that to load the specific data you need. ` +
          `See https://tanstack.com/blog/tanstack-db-0.5-query-driven-sync for more details.`,
      )
    }

    const attempt = new Promise<void>((resolve, reject) => {
      if (this.lifecycle.status === `ready`) {
        resolve()
        return
      }

      if (isFailedStatus(this.lifecycle.status)) {
        reject(this.getPreloadError())
        return
      }

      let settled = false
      const syncStartState = { active: false, ready: false }
      let unsubscribeError = () => {}
      let unsubscribeReady = () => {}
      const finishPreload = () => {
        settled = true
        unsubscribeError()
        unsubscribeReady()
        if (this.rejectPreload === rejectError) this.rejectPreload = undefined
        this.lifecycle.startGCTimerIfUnsubscribed()
      }
      const resolveReady = () => {
        if (syncStartState.active) {
          syncStartState.ready = true
          return
        }
        if (settled) return
        finishPreload()
        resolve()
      }
      const rejectError = (error: unknown) => {
        if (settled) return
        finishPreload()
        reject(error)
      }

      // Register callback BEFORE starting sync to avoid race condition
      this.rejectPreload = rejectError
      // An awaited preload owns this sync run until it settles, including
      // when GC has already queued the destructive idle callback.
      this.lifecycle.cancelGCTimer()
      unsubscribeReady = this.lifecycle.onFirstReady(resolveReady)
      const onFailure = () => {
        if (syncStartState.active) {
          return
        }
        rejectError(this.getPreloadError())
      }
      const unsubscribeFailed = this.collection.on(`status:error`, onFailure)
      const unsubscribeCrashed = this.collection.on(`status:crashed`, onFailure)
      unsubscribeError = () => {
        unsubscribeFailed()
        unsubscribeCrashed()
      }

      // Start sync if collection hasn't started yet or was cleaned up
      if (
        this.lifecycle.status === `idle` ||
        this.lifecycle.status === `cleaned-up`
      ) {
        syncStartState.active = true
        let startFailure: { error: unknown } | undefined
        try {
          this.startSync()
        } catch (error) {
          startFailure = { error }
        } finally {
          syncStartState.active = false
        }
        if (isFailedStatus(this.collection.status)) {
          rejectError(this.getPreloadError())
        } else if (syncStartState.ready) {
          // A first-ready listener can throw after readiness is established.
          // That failure still escapes direct startSync(). Preload follows the
          // final collection state after synchronous adapter entry, so it
          // reports the throw, which reaches no caller (the Collection stays
          // ready).
          if (startFailure) reportUncaught(startFailure.error)
          resolveReady()
        } else if (startFailure) {
          rejectError(startFailure.error)
        }
      }
    })

    this.preloadPromise = attempt
    void attempt.then(undefined, () => {
      if (this.preloadPromise === attempt) {
        this.preloadPromise = null
      }
    })
    return attempt
  }

  private getPreloadError(): unknown {
    const syncError = this.lifecycle.getSyncError()
    return syncError === undefined
      ? new CollectionIsInErrorStateError()
      : syncError
  }

  /**
   * Gets whether the collection is currently loading more data
   */
  public get isLoadingSubset(): boolean {
    return this.pendingLoadSubsetPromises.size > 0
  }

  /** @internal Observe subset requests caused by one imperative operation. */
  public beginLoadSubsetOperation(): {
    wait: () => true | Promise<void>
    cancel: () => void
  } {
    const previousOperation = this.activeLoadSubsetOperation
    const operation: LoadSubsetOperation = {
      pending: new Set(),
      waiting: false,
      completed: false,
      hasError: false,
    }
    // A new imperative operation owns future requests. Older operations keep
    // waiting for the promises they already acquired, but cannot absorb work
    // caused by a superseding physical window.
    this.activeLoadSubsetOperation = operation
    this.loadSubsetOperations.add(operation)
    // Older accepted writes can still gate the window's publication even if
    // this move produces no root changes. Their existing receipts own that wait.
    for (const transaction of this.state.pendingSyncedTransactions) {
      if (transaction.committed)
        this.trackLoadSubsetOperationPromise(transaction.applied.promise)
    }
    return {
      wait: () => this.waitForLoadSubsetOperation(operation),
      cancel: () => {
        operation.completed = true
        this.loadSubsetOperations.delete(operation)
        if (this.activeLoadSubsetOperation === operation) {
          this.activeLoadSubsetOperation = previousOperation?.completed
            ? undefined
            : previousOperation
        }
      },
    }
  }

  private waitForLoadSubsetOperation(
    operation: LoadSubsetOperation,
  ): true | Promise<void> {
    operation.waiting = true
    if (operation.pending.size === 0) {
      this.completeLoadSubsetOperation(operation)
      return operation.hasError ? Promise.reject(operation.error) : true
    }
    operation.deferred = createDeferred<void>()
    return operation.deferred.promise
  }

  private settleLoadSubsetOperation(
    operation: LoadSubsetOperation,
    promise: Promise<unknown>,
    outcome: { ok: true } | { ok: false; error: unknown },
  ): void {
    if (operation.completed) return
    operation.pending.delete(promise)
    if (!outcome.ok && !operation.hasError) {
      operation.hasError = true
      operation.error = outcome.error
    }
    if (!operation.waiting || operation.pending.size > 0) return

    // A resolved request can synchronously publish source rows that register
    // follow-up loads. Let those registrations join this operation before it
    // is considered complete.
    queueMicrotask(() => {
      if (operation.completed || operation.pending.size > 0) return
      this.completeLoadSubsetOperation(operation)
      if (operation.hasError) {
        operation.deferred!.reject(operation.error)
      } else {
        operation.deferred!.resolve()
      }
    })
  }

  private completeLoadSubsetOperation(operation: LoadSubsetOperation): void {
    operation.completed = true
    this.loadSubsetOperations.delete(operation)
    if (this.activeLoadSubsetOperation === operation) {
      this.activeLoadSubsetOperation = undefined
    }
  }

  private emitLoadingSubsetChange(isLoadingSubset: boolean): void {
    this._events.emit(`loadingSubset:change`, {
      type: `loadingSubset:change`,
      collection: this.collection,
      isLoadingSubset,
      previousIsLoadingSubset: !isLoadingSubset,
      loadingSubsetTransition: isLoadingSubset ? `start` : `end`,
    })
  }

  /** @internal Attach a relevant existing request to the active operation. */
  public trackLoadSubsetOperationPromise(promise: Promise<unknown>): void {
    const operation = this.activeLoadSubsetOperation
    if (!operation || operation.pending.has(promise)) return

    operation.pending.add(promise)
    void promise.then(
      () => this.settleLoadSubsetOperation(operation, promise, { ok: true }),
      (error) =>
        this.settleLoadSubsetOperation(operation, promise, {
          ok: false,
          error,
        }),
    )
  }

  /**
   * Tracks a load promise for isLoadingSubset state.
   * @internal This is for internal coordination (e.g., live-query glue code), not for general use.
   */
  public trackLoadPromise(promise: Promise<unknown>): void {
    const syncRunGeneration = this.syncRunGeneration
    const loadingStarting = !this.isLoadingSubset
    this.pendingLoadSubsetPromises.add(promise)
    this.trackLoadSubsetOperationPromise(promise)

    if (loadingStarting) {
      this.emitLoadingSubsetChange(true)
    }

    const finish = () => {
      if (syncRunGeneration !== this.syncRunGeneration) return

      const loadingEnding =
        this.pendingLoadSubsetPromises.size === 1 &&
        this.pendingLoadSubsetPromises.has(promise)
      this.pendingLoadSubsetPromises.delete(promise)

      if (loadingEnding) {
        this.emitLoadingSubsetChange(false)
      }
    }
    void promise.then(finish, finish)
  }

  /** @internal Authority fence for retained sync callbacks. */
  public getSyncCallbackEpoch(): number {
    return this.syncCallbackEpoch
  }

  /** @internal Generation fence for subscription-owned async work. */
  public getSyncRunGeneration(): number {
    return this.syncRunGeneration
  }

  /**
   * Requests the sync layer to load more data.
   * @param options Options to control what data is being loaded
   * @returns If data loading is asynchronous, this method returns a promise that resolves when the data is loaded.
   *          Returns true if no sync function is configured, if syncMode is 'eager', or if there is no work to do.
   */
  public loadSubset(options: LoadSubsetOptions): LoadSubsetRequestResult {
    if (options.signal?.aborted) {
      return Promise.reject(new LoadSubsetOperationAbortedError())
    }

    // Bypass loadSubset when syncMode is 'eager'
    if (this.syncMode === `eager`) {
      return true
    }

    if (this.syncStartDeferred) {
      this.syncStartRequested = true
      const deferred = createDeferred<void>()
      this.deferredLoadSubsets.push({ options, deferred })
      this.trackLoadPromise(deferred.promise)
      return deferred.promise
    }

    if (this.syncLoadSubsetFn) {
      const result = this.callLoadSubset(this.syncLoadSubsetFn, options)
      // If the result is a promise, track it
      if (result instanceof Promise) {
        this.trackLoadPromise(result)
        return result
      }
    }

    return true
  }

  /**
   * Run the adapter's loadSubset; a reload from inside it rejects. A
   * synchronous throw is a rejection: the load failed.
   */
  private callLoadSubset(
    loadSubset: NonNullable<typeof this.syncLoadSubsetFn>,
    options: LoadSubsetOptions,
  ): LoadSubsetRequestResult {
    if (options.signal) this.state.recordSubsetAcquisition(options.signal)
    this.loadSubsetDepth++
    try {
      return loadSubset(options)
    } catch (error) {
      return Promise.reject(error)
    } finally {
      this.loadSubsetDepth--
    }
  }

  /**
   * Notifies the sync layer that a subset is no longer needed.
   * @param options Options that identify what data is being unloaded
   */
  public unloadSubset(options: LoadSubsetOptions): void {
    // Eager loading bypasses subset acquisition, so there is no lease to release.
    if (this.syncMode === `eager`) return

    if (this.syncStartDeferred) {
      this.deferredLoadSubsets = this.deferredLoadSubsets.filter((request) => {
        if (request.options !== options) {
          return true
        }

        request.deferred.reject(new LoadSubsetOperationAbortedError())
        return false
      })
      return
    }

    if (this.syncUnloadSubsetFn) {
      this.syncUnloadSubsetFn(options)
    }
  }

  private wrapCleanupError(error: unknown): SyncCleanupError {
    const wrappedError = new SyncCleanupError(this.id, error as Error | string)
    wrappedError.cause = error
    if (error instanceof Error) wrappedError.stack = error.stack
    return wrappedError
  }

  private invokeCleanup(cleanup: CleanupFn | null): true | Promise<void> {
    if (!cleanup) return true

    try {
      const result = cleanup()
      if (!isPromiseLike(result)) return true
      return Promise.resolve(result).then(
        () => undefined,
        (error: unknown) => {
          throw this.wrapCleanupError(error)
        },
      )
    } catch (error) {
      throw this.wrapCleanupError(error)
    }
  }

  private registerPendingSyncEntryCleanup(cleanup: CleanupFn): void {
    const pending = this.pendingSyncEntryCleanup
    if (!pending) return

    try {
      const result = this.invokeCleanup(cleanup)
      if (result !== true) {
        pending.tasks.push(result)
        void result.catch(() => undefined)
      }
    } catch (error) {
      pending.failure ??= { error }
    }
  }

  private completePendingSyncEntryCleanup(): void {
    const pending = this.pendingSyncEntryCleanup
    if (!pending) return
    this.pendingSyncEntryCleanup = undefined

    const settle = (failure?: { error: unknown }) => {
      const outcome = pending.failure ?? failure
      pending.onSettled?.(outcome)
      if (outcome) pending.completion?.reject(outcome.error)
      else pending.completion?.resolve()
    }

    if (pending.tasks.length === 0) {
      settle()
      return
    }

    void Promise.allSettled(pending.tasks).then((outcomes) => {
      const rejected = outcomes.find(
        (outcome): outcome is PromiseRejectedResult =>
          outcome.status === `rejected`,
      )
      settle(rejected ? { error: rejected.reason } : undefined)
    })
  }

  /**
   * Retire the current adapter run for a reload: its callbacks, loaders, and
   * resources, but not the visible state, the status, or a waiting preload.
   */
  private retireSyncRun(): Promise<void> {
    this.syncRunGeneration++
    this.applications = undefined
    this.state.discardOpenSyncTransactions()
    const cleanup = this.syncCleanupFn
    this.syncCleanupFn = null
    this.syncLoadSubsetFn = null
    this.syncUnloadSubsetFn = null
    this.abortLoadSubsetWork()
    try {
      const result = this.invokeCleanup(cleanup)
      return result === true ? Promise.resolve() : result
    } catch (error) {
      return Promise.reject(error)
    }
  }

  private abortLoadSubsetWork(): void {
    const wasLoadingSubset = this.pendingLoadSubsetPromises.size > 0
    this.pendingLoadSubsetPromises.clear()
    if (wasLoadingSubset) {
      this.emitLoadingSubsetChange(false)
    }
    this.rejectLoadSubsetOperations(() => new LoadSubsetOperationAbortedError())
    const deferredLoadSubsets = this.deferredLoadSubsets
    this.deferredLoadSubsets = []
    for (const request of deferredLoadSubsets) {
      request.deferred.reject(new LoadSubsetOperationAbortedError())
    }
  }

  /** Reject unfinished operations without interrupting accepted sync writes. */
  public rejectLoadSubsetOperations(failure: () => unknown): void {
    this.activeLoadSubsetOperation = undefined
    for (const operation of this.loadSubsetOperations) {
      if (!operation.completed) {
        operation.completed = true
        operation.pending.clear()
        operation.hasError = true
        operation.error = failure()
        operation.deferred?.reject(operation.error)
      }
    }
    this.loadSubsetOperations.clear()
  }

  public cleanup(): true | Promise<void>
  public cleanup(onSettled: (failure?: { error: unknown }) => void): boolean
  public cleanup(
    onSettled?: (failure?: { error: unknown }) => void,
  ): boolean | Promise<void> {
    // Invalidate callbacks retained by asynchronous work from this sync run
    // before invoking adapter cleanup or allowing a new sync run to start.
    this.invalidateSyncCallbacks()
    this.syncRunGeneration++
    this.applications = undefined
    this.rejectPreload?.(new CollectionPreloadAbortedError())
    const cleanup = this.syncCleanupFn
    this.syncCleanupFn = null
    this.syncLoadSubsetFn = null
    this.syncUnloadSubsetFn = null

    let cleanupResult: true | Promise<void> = true
    let cleanupFailure: { error: unknown } | undefined
    try {
      cleanupResult = this.invokeCleanup(cleanup)
    } catch (error) {
      cleanupFailure = { error }
    }

    this.preloadPromise = null
    this.syncStartDeferred = false
    this.syncStartRequested = false
    this.abortLoadSubsetWork()

    if (this.syncEntryActive) {
      const completion = onSettled ? undefined : createDeferred<void>()
      const pending = {
        tasks: [] as Array<Promise<void>>,
        failure: cleanupFailure,
        onSettled,
        completion,
      }
      if (cleanupResult !== true) {
        pending.tasks.push(cleanupResult)
        void cleanupResult.catch(() => undefined)
      }
      this.pendingSyncEntryCleanup = pending
      return onSettled ? false : completion!.promise
    }

    if (cleanupFailure) throw cleanupFailure.error
    if (cleanupResult === true) return true

    if (!onSettled) return cleanupResult
    void cleanupResult.then(
      () => onSettled(),
      (error: unknown) => onSettled({ error }),
    )
    return false
  }
}

function normalizeSyncFnResult(result: void | CleanupFn | SyncConfigRes) {
  if (typeof result === `function`) {
    return { cleanup: result }
  }

  if (typeof result === `object`) {
    return result
  }

  return undefined
}
