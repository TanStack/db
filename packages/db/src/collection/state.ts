import { compareKeys } from '@tanstack/db-ivm'
import { sameRowValue } from '../utils'
import { SortedMap } from '../SortedMap'
import {
  CollectionChangedDuringSnapshotError,
  DuplicateTransactionIdError,
  SyncQueueInvariantError,
  SyncTransactionAbortedError,
} from '../errors.js'
import type { DuplicateKeySyncError } from '../errors.js'
import type {
  VirtualOrigin,
  VirtualRowProps,
  WithVirtualProps,
} from '../virtual-props.js'
import type { Transaction } from '../transactions'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type {
  ChangeMessage,
  CollectionConfig,
  OperationType,
  OptimisticChangeMessage,
  PendingMutation,
} from '../types'
import type { CollectionImpl } from './index.js'
import type { CollectionLifecycleManager } from './lifecycle'
import type { CollectionChangesManager } from './changes'
import type { CollectionIndexesManager } from './indexes'
import type { CollectionEventsManager } from './events'
import type { Deferred } from '../deferred'

/**
 * Replay order of transactions: creation time, then transaction id. A full
 * replay sorts by it (SortedMap breaks a creation-time tie by key), so the
 * incremental pick must use it too.
 */
function compareReplayOrder(
  a: Transaction<any>,
  b: Transaction<any>,
): number {
  return a.compareCreatedAt(b) || compareKeys(a.id, b.id)
}

type PendingSyncOperation<
  T extends object,
  TKey extends string | number,
> = OptimisticChangeMessage<T, TKey> & {
  /** An adapter insert or an already-judged whole-row update. */
  originalSyncType?: `insert` | `update`
  /** A partial update admitted against a row must not become an upsert. */
}

type PendingSyncedProjection<T extends object, TKey extends string | number> = {
  /** A row replaces its baseline; null deletes it; a missing key keeps it. */
  states: Map<TKey, T | null>
  truncated: boolean
  /** Keys a queued source operation writes; seeds do not count. */
  sourceKeys: Set<TKey>
}

type PendingInsertDisposition = `insert` | `update` | `duplicate`

interface PendingSyncedTransaction<
  T extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> {
  committed: boolean
  applicationStarted: boolean
  layoutChanged: boolean
  operations: Array<PendingSyncOperation<T, TKey>>
  // The transaction replaces every row: the adapter began it as a snapshot
  // or called truncate() in it.
  truncate?: boolean
  truncateMarkReady?: boolean
  rowMetadataWrites: Map<TKey, PendingMetadataWrite>
  /** The last explicit write per key, after `position` operations. */
  explicitRowMetadataWrites: Map<
    TKey,
    { position: number; write: PendingMetadataWrite }
  >
  collectionMetadataWrites: Map<string, PendingMetadataWrite>
  /** Resolves after application and rejects if canceled before application. */
  applied: Deferred<void>
  /**
   * Keys whose writes keep their hydration-seed status and fix no adapter
   * authority: a DbClient seed chunk's keys, or a wrapping sync's storage
   * read's seed rows.
   */
  preserveHydrationSeedKeys?: ReadonlySet<TKey>
  /** Per-key seed preservation for metadata when its authority differs. */
  preserveHydrationMetadata?: Map<TKey, boolean>
  /**
   * Set on a truncate that keeps `preserveHydrationSeedKeys`: a schema reset
   * on demand truncates the source's state of every other key (decision 20).
   */
  sourceTruncate?: boolean
  /** Builds the error for an open transaction whose insert a replay invalidates. */
  duplicateKeyError?: (key: TKey) => DuplicateKeySyncError
  /**
   * Set when a replay invalidates an open transaction, which happens when a
   * later transaction begun inside it commits first. Its commit rejects.
   */
  invalidationError?: Error
}

/** The parts of a wrapping sync's staged transaction that seed authority reads. */
export type StagedSyncTransaction<TKey extends string | number> = {
  truncate?: boolean
  operations: ReadonlyArray<{ key: unknown }>
  rowMetadataWrites: ReadonlyMap<TKey, unknown>
  preserveHydrationSeedKeys?: ReadonlySet<TKey>
  preserveHydrationMetadata?: ReadonlyMap<TKey, boolean>
  sourceTruncate?: boolean
}

export type SourceTruncate<TKey extends string | number> = Pick<
  StagedSyncTransaction<TKey>,
  `truncate` | `preserveHydrationSeedKeys` | `sourceTruncate`
>

/** Whether a sync transaction truncates the source's state of this key. */
export function truncatesSourceKey<TKey extends string | number>(
  transaction: SourceTruncate<TKey>,
  key: TKey,
): boolean {
  const kept = transaction.preserveHydrationSeedKeys
  return (
    transaction.truncate === true &&
    (!kept || (transaction.sourceTruncate === true && !kept.has(key)))
  )
}

export type PendingMetadataWrite =
  { type: `set`; value: unknown } | { type: `delete` }

/** The row metadata a sync operation writes unless the adapter set it explicitly. */
export function automaticRowMetadataWrite(
  operation: Pick<OptimisticChangeMessage<object>, `type` | `metadata`>,
): PendingMetadataWrite | undefined {
  if (operation.metadata !== undefined && operation.type !== `delete`) {
    return { type: `set`, value: operation.metadata }
  }
  return operation.type === `update` ? undefined : { type: `delete` }
}

type InternalChangeMessage<
  T extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> = ChangeMessage<T, TKey> & {
  __virtualProps?: {
    value?: VirtualRowProps<TKey>
    previousValue?: VirtualRowProps<TKey>
  }
}
export class CollectionStateManager<
  TOutput extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
  TSchema extends StandardSchemaV1 = StandardSchemaV1,
  TInput extends object = TOutput,
> {
  public config!: CollectionConfig<TOutput, TKey, TSchema, any>
  public collection!: CollectionImpl<TOutput, TKey, any, TSchema, TInput>
  public lifecycle!: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
  public changes!: CollectionChangesManager<TOutput, TKey, TSchema, TInput>
  public indexes!: CollectionIndexesManager<TOutput, TKey, TSchema, TInput>
  private _events!: CollectionEventsManager

  // Core state - make public for testing
  public transactions: SortedMap<string, Transaction<any>>
  // Transactions whose rows cleanup discarded. They keep their hold, but they
  // never overlay this Collection again, even after a restart.
  private discardedTransactions = new WeakSet<Transaction<any>>()
  public pendingSyncedTransactions: Array<
    PendingSyncedTransaction<TOutput, TKey>
  > = []
  private pendingSyncedProjection: PendingSyncedProjection<TOutput, TKey> = {
    states: new Map(),
    truncated: false,
    sourceKeys: new Set(),
  }
  public syncedData: SortedMap<TKey, TOutput>
  public syncedMetadata = new Map<TKey, unknown>()
  public syncedCollectionMetadata = new Map<string, unknown>()
  public hydrationSeedKeys = new Set<TKey>()
  public hydratedKeys = new Set<TKey>()
  // A bare DbClient seed can supply metadata absence even when source
  // authority prevents it from supplying the row.
  private bareHydratedMetadataKeys?: Set<TKey>
  // DbClient may receive a stale hydration chunk after adapter work. Each key
  // whose row metadata an applied adapter write fixed maps to whether that
  // write deleted the row: row metadata is a separate object, closed to later
  // seeds even when the adapter never wrote the row, and a delete also closes
  // the row. Only DbClient collections retain these until cleanup because
  // hydration has no completion boundary.
  public appliedAdapterKeys?: Map<TKey, boolean>
  public hasAppliedAdapterTruncate = false
  /** Held seeds that the applied adapter truncate kept (decision 20). */
  public adapterTruncateKeptKeys = new Set<TKey>()

  // Optimistic state tracking - make public for testing
  public optimisticUpserts = new Map<TKey, TOutput>()
  public optimisticDeletes = new Set<TKey>()
  // Highest-precedence active transaction tracked by this Collection, used to
  // apply new mutations incrementally in O(|delta|) instead of replaying all
  // active transactions and cloning the optimistic layers on every write.
  private newestActiveTransaction?: Transaction<any>
  // True only when optimisticUpserts/optimisticDeletes/size reflect all active
  // transactions and no sync commit or cross-collection settlement is in flight.
  private overlayCurrent = false

  /** Marks the incremental optimistic overlay stale so the next write recomputes. */
  public invalidateOptimisticOverlay(): void {
    this.overlayCurrent = false
  }

  // A completed transaction's optimistic row is held only while a queued sync
  // transaction touches its key, so the drop and that sync transaction
  // publish together.
  // The newest completed transaction owns a held key; no row means a delete.
  // Whether a wrapping sync, such as persistence, holds a committed sync
  // transaction for the key that it has not handed to this Collection yet.
  // Such a transaction holds settled optimistic rows like a queued one.
  private isDeferredSyncKey: (key: TKey) => boolean = () => false
  // Those committed transactions themselves, for hydration seed authority.
  public getStagedSyncTransactions: () => Array<StagedSyncTransaction<TKey>> =
    () => []
  public heldOptimisticRows = new Map<
    TKey,
    { owner: Transaction<any>; row?: TOutput }
  >()

  /**
   * Tracks Collection attribution for applied source rows. A same-key local
   * mutation can make an independent source write appear 'local'; this map
   * does not identify the source client. Optimistic rows are separately 'local'.
   * Used for the $origin virtual property.
   */
  public rowOrigins = new Map<TKey, VirtualOrigin>()

  /**
   * Tracks keys of pending or persisting local mutations for source-write attribution.
   * A same-key source write can receive 'local' even when a peer supplied it.
   */
  public pendingLocalChanges = new Set<TKey>()
  // A successful mutation attributes only the sync writes committed before its
  // optimistic state dropped: those held at its completion boundary. Active or
  // failed mutations must not add to, or erase a sibling's entry in, this set.
  public pendingLocalOrigins = new Set<TKey>()

  // Keyed by row key, not row object: adding a WeakMap entry for each
  // published row cost more than the copy it saves. Sync writes, deletes,
  // and cleanup drop a key's entry.
  private virtualPropsCache = new Map<
    TKey,
    {
      row: TOutput
      enriched: WithVirtualProps<TOutput, TKey>
    }
  >()

  // Cached size for performance
  public size = 0

  // State used for computing the change events
  // Hidden keys are captured as undefined so a later recompute cannot become
  // the baseline for a sync commit that must publish that key's change.
  public preSyncVisibleState = new Map<TKey, TOutput | undefined>()
  public preSyncVirtualState = new Map<TKey, VirtualRowProps<TKey>>()
  public recentlySyncedKeys = new Set<TKey>()
  public hasReceivedFirstCommit = false
  public isCommittingSyncTransactions = false
  private isDrainingSyncTransactions = false
  private syncRunGeneration = 0
  public isLocalOnly = false
  /**
   * Set by a local-only Collection for operation types without a user handler.
   * Their direct mutations can be written as synced rows at once.
   */
  public localOnlyDirectWrite:
    | {
        types: ReadonlySet<OperationType>
        write: (mutations: Array<PendingMutation<TOutput>>) => void
      }
    | undefined

  /**
   * Creates a new CollectionState manager
   */
  constructor(config: CollectionConfig<TOutput, TKey, TSchema, any>) {
    this.config = config
    this.transactions = new SortedMap<string, Transaction<any>>((a, b) =>
      a.compareCreatedAt(b),
    )

    // Set up data storage - always use SortedMap for deterministic iteration.
    // If a custom compare function is provided, use it; otherwise entries are sorted by key only.
    this.syncedData = new SortedMap<TKey, TOutput>(config.compare)
  }

  setDeps(deps: {
    collection: CollectionImpl<TOutput, TKey, any, TSchema, TInput>
    lifecycle: CollectionLifecycleManager<TOutput, TKey, TSchema, TInput>
    changes: CollectionChangesManager<TOutput, TKey, TSchema, TInput>
    indexes: CollectionIndexesManager<TOutput, TKey, TSchema, TInput>
    events: CollectionEventsManager
  }) {
    this.collection = deps.collection
    this.lifecycle = deps.lifecycle
    this.changes = deps.changes
    this.indexes = deps.indexes
    this._events = deps.events
  }

  /**
   * Snapshot virtual properties from the current or supplied prior state.
   * A row with an optimistic write is local and pending; otherwise it keeps
   * the source row's attribution. Local-only rows are always local without pending writes.
   *
   * This is local mutation status, not backend confirmation: `$hasPendingWrites: false` means the
   * row is not currently affected by an optimistic transaction in this
   * collection's visible state.
   */
  private getVirtualPropsSnapshotForState(
    key: TKey,
    state: {
      rowOrigins: ReadonlyMap<TKey, VirtualOrigin>
      optimisticUpserts: Pick<Map<TKey, unknown>, 'has'>
      optimisticDeletes: Pick<Set<TKey>, 'has'>
    } = this,
  ): VirtualRowProps<TKey> {
    const hasOptimisticChange =
      !this.isLocalOnly &&
      (state.optimisticUpserts.has(key) || state.optimisticDeletes.has(key))

    return {
      $hasPendingWrites: hasOptimisticChange,
      $origin:
        this.isLocalOnly || hasOptimisticChange
          ? 'local'
          : (state.rowOrigins.get(key) ?? 'remote'),
      $key: key,
      $collectionId: this.collection.id,
    }
  }

  private snapshotRowOriginsForKeys(
    keys: Iterable<TKey>,
  ): Map<TKey, VirtualOrigin> {
    const rowOrigins = new Map<TKey, VirtualOrigin>()
    if (this.rowOrigins.size === 0) return rowOrigins

    for (const key of keys) {
      const origin = this.rowOrigins.get(key)
      if (origin !== undefined) {
        rowOrigins.set(key, origin)
      }
    }

    return rowOrigins
  }

  private enrichWithVirtualPropsSnapshot(
    row: TOutput,
    virtualProps: VirtualRowProps<TKey>,
    retain = true,
  ): WithVirtualProps<TOutput, TKey> {
    const existingRow = row as Partial<WithVirtualProps<TOutput, TKey>>
    const hasPendingWrites =
      existingRow.$hasPendingWrites ?? virtualProps.$hasPendingWrites
    const origin = existingRow.$origin ?? virtualProps.$origin
    const resolvedKey = existingRow.$key ?? virtualProps.$key
    const collectionId = existingRow.$collectionId ?? virtualProps.$collectionId

    const cached = this.virtualPropsCache.get(resolvedKey)
    if (
      cached &&
      cached.row === row &&
      cached.enriched.$hasPendingWrites === hasPendingWrites &&
      cached.enriched.$origin === origin &&
      cached.enriched.$collectionId === collectionId
    ) {
      return cached.enriched
    }

    const enriched = {
      ...row,
      $hasPendingWrites: hasPendingWrites,
      $origin: origin,
      $key: resolvedKey,
      $collectionId: collectionId,
    } as WithVirtualProps<TOutput, TKey>

    if (retain) this.virtualPropsCache.set(resolvedKey, { row, enriched })

    return enriched
  }

  private clearOriginTrackingState(): void {
    this.virtualPropsCache.clear()
    this.rowOrigins.clear()
    this.pendingLocalChanges.clear()
    this.pendingLocalOrigins.clear()
  }

  /**
   * Enriches a row with virtual properties using the "add-if-missing" pattern.
   * If the row already has virtual properties (from an upstream collection),
   * they are preserved. Otherwise, new values are computed.
   */
  public enrichWithVirtualProps(
    row: TOutput,
    key: TKey,
  ): WithVirtualProps<TOutput, TKey> {
    return this.enrichWithVirtualPropsSnapshot(
      row,
      this.getVirtualPropsSnapshotForState(key),
    )
  }

  /**
   * Visits the visible entries whose stored row passes `prefilter`, enriched
   * with virtual properties. Rows that fail are never enriched.
   */
  public visitEntriesPassing(
    prefilter: (row: object) => boolean,
    visit: (key: TKey, value: WithVirtualProps<TOutput, TKey>) => void,
  ): void {
    const checkOrder = this.syncedOrderCheck()
    // Without optimistic state, the visible rows are the synced rows in order.
    const rows =
      this.optimisticUpserts.size === 0 && this.optimisticDeletes.size === 0
        ? this.syncedData
        : this
    for (const key of rows.keys()) {
      // Every key that either source yields has a row.
      const row = rows.get(key)!
      if (prefilter(row)) visit(key, this.enrichWithVirtualProps(row, key))
    }
    checkOrder()
  }

  /**
   * Returns a check for a read that iterates the synced rows. The check
   * throws when a sync write removed a key from their order after this call:
   * an open iterator then skipped the key after it. Only a callback of the
   * read, such as a comparator, can write then, which `StringCollationConfig`
   * forbids.
   */
  public syncedOrderCheck(): () => void {
    const { syncedData } = this
    const removals = syncedData.removals
    return () => {
      if (syncedData.removals !== removals)
        throw new CollectionChangedDuringSnapshotError()
    }
  }

  /**
   * Creates a change message with virtual properties.
   * Uses the "add-if-missing" pattern so that pass-through from upstream
   * collections works correctly.
   */
  public enrichChangeMessage(
    change: ChangeMessage<TOutput, TKey>,
  ): ChangeMessage<WithVirtualProps<TOutput, TKey>, TKey> {
    const { __virtualProps } = change as InternalChangeMessage<TOutput, TKey>
    // The cache holds one row per key, so the previous row goes first and
    // the published value stays the row that later reads return.
    const enrichedPreviousValue = change.previousValue
      ? this.enrichWithVirtualPropsSnapshot(
          change.previousValue,
          __virtualProps?.previousValue ??
            this.getVirtualPropsSnapshotForState(change.key),
        )
      : undefined
    const enrichedValue = this.enrichWithVirtualPropsSnapshot(
      change.value,
      __virtualProps?.value ?? this.getVirtualPropsSnapshotForState(change.key),
    )
    // A deleted key, such as a rolled-back insert, has no row to read again.
    if (change.type === `delete`) this.virtualPropsCache.delete(change.key)

    return {
      key: change.key,
      type: change.type,
      value: enrichedValue,
      previousValue: enrichedPreviousValue,
      metadata: change.metadata,
    } as ChangeMessage<WithVirtualProps<TOutput, TKey>, TKey>
  }

  /**
   * Get the current value for a key enriched with virtual properties.
   */
  public getWithVirtualProps(
    key: TKey,
  ): WithVirtualProps<TOutput, TKey> | undefined {
    const value = this.get(key)
    if (value === undefined) {
      return undefined
    }
    return this.enrichWithVirtualProps(value, key)
  }

  /**
   * Read a key from the current optimistic layer, or a supplied prior layer.
   * Both layers fall back to the current synced rows.
   */
  public get(
    key: TKey,
    optimisticUpserts = this.optimisticUpserts,
    optimisticDeletes = this.optimisticDeletes,
  ): TOutput | undefined {
    // Check if optimistically deleted
    if (optimisticDeletes.has(key)) {
      return undefined
    }

    // Rows are objects, so undefined from get means there is no upsert.
    return optimisticUpserts.get(key) ?? this.syncedData.get(key)
  }

  /**
   * Check if a key exists in the collection (virtual derived state)
   */
  public has(key: TKey): boolean {
    return this.get(key) !== undefined
  }

  /**
   * Get all keys (virtual derived state)
   */
  public *keys(): IterableIterator<TKey> {
    const { syncedData, optimisticDeletes, optimisticUpserts } = this
    // Yield keys from synced data, skipping any that are deleted.
    for (const key of syncedData.keys()) {
      if (!optimisticDeletes.has(key)) {
        yield key
      }
    }
    // Yield keys from upserts that were not already in synced data.
    for (const key of optimisticUpserts.keys()) {
      if (!syncedData.has(key)) {
        // Overlay writes keep upserts and deletes disjoint.
        yield key
      }
    }
  }

  /**
   * Get all values (virtual derived state)
   */
  public *values(): IterableIterator<TOutput> {
    for (const key of this.keys()) {
      const value = this.get(key)
      if (value !== undefined) {
        yield value
      }
    }
  }

  /**
   * Get all entries (virtual derived state)
   */
  public *entries(): IterableIterator<[TKey, TOutput]> {
    for (const key of this.keys()) {
      const value = this.get(key)
      if (value !== undefined) {
        yield [key, value]
      }
    }
  }

  /**
   * Get all entries (virtual derived state)
   */
  public [Symbol.iterator](): IterableIterator<[TKey, TOutput]> {
    return this.entries()
  }

  /**
   * Execute a callback for each entry in the collection
   */
  public forEach(
    callbackfn: (value: TOutput, key: TKey, index: number) => void,
  ): void {
    let index = 0
    for (const [key, value] of this.entries()) {
      callbackfn(value, key, index++)
    }
  }

  /**
   * Create a new array with the results of calling a function for each entry in the collection
   */
  public map<U>(
    callbackfn: (value: TOutput, key: TKey, index: number) => U,
  ): Array<U> {
    const result: Array<U> = []
    let index = 0
    for (const [key, value] of this.entries()) {
      result.push(callbackfn(value, key, index++))
    }
    return result
  }

  /**
   * Lets a wrapping sync report which keys have committed sync transactions
   * it has not handed to this Collection yet.
   */
  public setDeferredSyncKeys(
    isDeferred: (key: TKey) => boolean,
    getStaged: () => Array<StagedSyncTransaction<TKey>> = () => [],
  ): void {
    this.isDeferredSyncKey = isDeferred
    this.getStagedSyncTransactions = getStaged
  }

  /**
   * Recompute optimistic state from active transactions
   */
  public recomputeOptimisticState(
    triggeredByUserAction: boolean = false,
  ): void {
    // Skip redundant recalculations when we're in the middle of committing sync transactions
    // While the sync pipeline is replaying a large batch we still want to honour
    // fresh optimistic mutations from the UI. Only skip recompute for the
    // internal sync-driven redraws; user-triggered work (triggeredByUserAction)
    // must run so live queries stay responsive during long commits.
    if (this.isCommittingSyncTransactions && !triggeredByUserAction) {
      this.overlayCurrent = false
      return
    }

    const previousState = new Map(this.optimisticUpserts)
    const previousDeletes = new Set(this.optimisticDeletes)
    const previousRowOrigins = this.rowOrigins

    // Hold completed optimistic rows, and their local attribution, only while
    // an accepted, queued sync transaction touches them; an open one is not
    // accepted yet. That sync was committed before
    // the optimistic state dropped; a later one is remote.
    const pendingSyncKeys = new Set<TKey>()
    for (const transaction of this.pendingSyncedTransactions) {
      if (!transaction.committed) continue
      for (const operation of transaction.operations) {
        pendingSyncKeys.add(operation.key as TKey)
      }
    }
    const isPendingSync = (key: TKey) =>
      pendingSyncKeys.has(key) || this.isDeferredSyncKey(key)
    for (const transaction of this.transactions.values()) {
      if (transaction.state !== `completed`) continue
      for (const mutation of transaction.mutations) {
        if (
          mutation.collection !== this.collection ||
          !isPendingSync(mutation.key)
        )
          continue
        this.pendingLocalOrigins.add(mutation.key)
        if (!mutation.optimistic) continue
        // A completed transaction leaves `transactions` before a newer one
        // settles, so keep the newest owner's row.
        const held = this.heldOptimisticRows.get(mutation.key)
        if (held && held.owner.compareCreatedAt(transaction) > 0) continue
        this.heldOptimisticRows.set(mutation.key, {
          owner: transaction,
          row: mutation.type === `delete` ? undefined : mutation.modified,
        })
      }
    }

    // Clear current optimistic state
    this.optimisticUpserts.clear()
    this.optimisticDeletes.clear()
    this.pendingLocalChanges.clear()

    this.overlayHeldAndActive(isPendingSync)

    // Update cached size
    this.size = this.calculateSize()
    this.overlayCurrent = !this.isCommittingSyncTransactions

    // Collect events for changes
    const events: Array<InternalChangeMessage<TOutput, TKey>> = []
    this.collectOptimisticChanges(
      previousState,
      previousDeletes,
      previousRowOrigins,
      events,
    )
    this.publishOptimisticEvents(events, triggeredByUserAction)
  }

  private publishOptimisticEvents(
    events: Array<InternalChangeMessage<TOutput, TKey>>,
    triggeredByUserAction: boolean,
  ): void {
    // A user action publishes all its events. Otherwise the sync drain
    // already published the recently synced keys.
    const filteredEvents = triggeredByUserAction
      ? events
      : events.filter((event) => !this.recentlySyncedKeys.has(event.key))
    if (filteredEvents.length > 0) this.indexes.updateIndexes(filteredEvents)
    this.changes.emitEvents(filteredEvents, triggeredByUserAction)
  }

  /**
   * Apply a batch of newly merged mutations for `transaction` incrementally in
   * O(|mutations|) when `transaction` is the highest-precedence active
   * transaction and no deferred/held sync rows require a full overlay pass.
   * Falls back to `recomputeOptimisticState` for all other states.
   */
  public applyOptimisticMutationsDelta(
    transaction: Transaction<any>,
    mutations: Array<PendingMutation<TOutput>>,
    triggeredByUserAction: boolean = false,
  ): void {
    if (this.isCommittingSyncTransactions && !triggeredByUserAction) {
      this.overlayCurrent = false
      return
    }
    if (
      !this.overlayCurrent ||
      this.isCommittingSyncTransactions ||
      this.lifecycle.isCleaningUp() ||
      this.discardedTransactions.has(transaction) ||
      transaction !== this.newestActiveTransaction ||
      (transaction.state !== `pending` && transaction.state !== `persisting`) ||
      this.heldOptimisticRows.size > 0 ||
      this.pendingSyncedTransactions.length > 0 ||
      this.pendingLocalOrigins.size > 0
    ) {
      this.recomputeOptimisticState(triggeredByUserAction)
      return
    }

    const snapshots = new Map<
      TKey,
      {
        previousValue: TOutput | undefined
        previousVirtualProps: VirtualRowProps<TKey>
      }
    >()

    for (const mutation of mutations) {
      if (mutation.collection !== this.collection) continue
      const key = mutation.key as TKey
      if (!snapshots.has(key)) {
        snapshots.set(key, {
          previousValue: this.get(key),
          previousVirtualProps: this.getVirtualPropsSnapshotForState(key),
        })
      }
      this.pendingLocalChanges.add(key)
      if (!mutation.optimistic) continue
      if (mutation.type === `delete`) {
        this.optimisticUpserts.delete(key)
        this.optimisticDeletes.add(key)
      } else {
        this.optimisticUpserts.set(key, mutation.modified)
        this.optimisticDeletes.delete(key)
      }
    }

    const events: Array<InternalChangeMessage<TOutput, TKey>> = []
    for (const [key, { previousValue, previousVirtualProps }] of snapshots) {
      const currentValue = this.get(key)
      this.size +=
        (currentValue !== undefined ? 1 : 0) -
        (previousValue !== undefined ? 1 : 0)
      this.appendOptimisticChangeEvent(
        events,
        key,
        previousValue,
        currentValue,
        previousVirtualProps,
        this.getVirtualPropsSnapshotForState(key),
      )
    }

    this.publishOptimisticEvents(events, triggeredByUserAction)
  }

  /**
   * Tracks `transaction`. Returns `false` when this Collection already tracks
   * it. A different unsettled transaction with the same id is a contract
   * violation: ids are unique.
   */
  public trackTransaction(transaction: Transaction<any>): boolean {
    const tracked = this.transactions.get(transaction.id)
    if (tracked === transaction) return false
    if (tracked && tracked.state !== `completed` && tracked.state !== `failed`)
      throw new DuplicateTransactionIdError(transaction.id)
    this.transactions.set(transaction.id, transaction)
    transaction.collections.add(this.collection)
    if (
      (transaction.state === `pending` || transaction.state === `persisting`) &&
      !this.discardedTransactions.has(transaction) &&
      (!this.newestActiveTransaction ||
        compareReplayOrder(transaction, this.newestActiveTransaction) > 0)
    ) {
      this.newestActiveTransaction = transaction
    }
    return true
  }

  /**
   * Overlay held settled rows, then still-active transactions. Given which
   * keys have a committed sync transaction that has not applied, first end
   * every other hold and attribution; a deferred one can be dropped without
   * applying.
   */
  private overlayHeldAndActive(isPendingSync?: (key: TKey) => boolean): void {
    if (isPendingSync) {
      for (const key of this.heldOptimisticRows.keys()) {
        if (!isPendingSync(key)) this.heldOptimisticRows.delete(key)
      }
      for (const key of this.pendingLocalOrigins) {
        if (!isPendingSync(key)) this.pendingLocalOrigins.delete(key)
      }
    }
    for (const [key, { row }] of this.heldOptimisticRows) {
      if (row === undefined) this.optimisticDeletes.add(key)
      else this.optimisticUpserts.set(key, row)
    }
    this.overlayActiveTransactions()
  }

  /**
   * Overlay still-active optimistic mutations on the current layers and
   * record their keys as pending local changes for $origin tracking.
   *
   * A settled transaction leaves `transactions` here, by its own entry. A
   * recompute calls this after it records held rows, and a sync commit calls
   * it after it skips those recomputes.
   */
  private overlayActiveTransactions(): void {
    this.newestActiveTransaction = undefined
    for (const [id, transaction] of this.transactions) {
      if (transaction.state === `completed` || transaction.state === `failed`) {
        // Defer key-array changes until the next ordered read, so pruning the
        // current entry cannot skip the next transaction in this iteration.
        this.transactions.delete(id, true)
        continue
      }
      // Settlement can outlive cleanup. Keep pruning settled transactions,
      // but do not republish a sibling from the discarded sync run, or any
      // write that arrives while that cleanup is still running.
      if (
        this.lifecycle.isCleaningUp() ||
        this.discardedTransactions.has(transaction)
      )
        continue
      this.newestActiveTransaction = transaction
      for (const mutation of transaction.mutations) {
        if (mutation.collection !== this.collection) continue
        this.pendingLocalChanges.add(mutation.key)
        if (!mutation.optimistic) continue
        if (mutation.type === `delete`) {
          this.optimisticUpserts.delete(mutation.key)
          this.optimisticDeletes.add(mutation.key)
        } else {
          this.optimisticUpserts.set(mutation.key, mutation.modified)
          this.optimisticDeletes.delete(mutation.key)
        }
      }
    }
  }

  /**
   * Calculate the current size based on synced data and optimistic changes
   */
  private calculateSize(): number {
    let size = this.syncedData.size
    for (const key of this.optimisticDeletes) {
      if (this.syncedData.has(key)) size--
    }
    for (const key of this.optimisticUpserts.keys()) {
      if (!this.syncedData.has(key)) size++
    }
    return size
  }

  private appendOptimisticChangeEvent(
    events: Array<InternalChangeMessage<TOutput, TKey>>,
    key: TKey,
    previousValue: TOutput | undefined,
    currentValue: TOutput | undefined,
    previousVirtualProps: VirtualRowProps<TKey>,
    nextVirtualProps: VirtualRowProps<TKey>,
  ): void {
    if (previousValue === undefined || currentValue === undefined) {
      if (previousValue !== currentValue) {
        const inserted = previousValue === undefined
        events.push({
          type: inserted ? `insert` : `delete`,
          key,
          value: (currentValue ?? previousValue)!,
          __virtualProps: {
            value: inserted ? nextVirtualProps : previousVirtualProps,
          },
        })
      }
    } else if (
      !sameRowValue(previousValue, currentValue) ||
      previousVirtualProps.$origin !== nextVirtualProps.$origin ||
      previousVirtualProps.$hasPendingWrites !==
        nextVirtualProps.$hasPendingWrites
    ) {
      events.push({
        type: `update`,
        key,
        value: currentValue,
        previousValue,
        __virtualProps: {
          value: nextVirtualProps,
          previousValue: previousVirtualProps,
        },
      })
    }
  }

  /**
   * Collect events for optimistic changes
   */
  private collectOptimisticChanges(
    previousUpserts: Map<TKey, TOutput>,
    previousDeletes: Set<TKey>,
    previousRowOrigins: ReadonlyMap<TKey, VirtualOrigin>,
    events: Array<InternalChangeMessage<TOutput, TKey>>,
  ): void {
    const allKeys = new Set([
      ...previousUpserts.keys(),
      ...this.optimisticUpserts.keys(),
      ...previousDeletes,
      ...this.optimisticDeletes,
    ])

    for (const key of allKeys) {
      this.appendOptimisticChangeEvent(
        events,
        key,
        this.get(key, previousUpserts, previousDeletes),
        this.get(key),
        this.getVirtualPropsSnapshotForState(key, {
          rowOrigins: previousRowOrigins,
          optimisticUpserts: previousUpserts,
          optimisticDeletes: previousDeletes,
        }),
        this.getVirtualPropsSnapshotForState(key),
      )
    }
  }

  /** Build once per output flush; queued membership excludes optimistic edits. */
  createSyncedKeyLookup(): (key: TKey) => boolean {
    if (this.pendingSyncedTransactions.length === 0)
      return (key) => this.syncedData.has(key)
    const queued = new Map<TKey, boolean>()
    let truncated = false
    for (const transaction of this.pendingSyncedTransactions) {
      if (!transaction.committed) continue
      if (transaction.truncate) {
        queued.clear()
        truncated = true
      }
      for (const operation of transaction.operations) {
        queued.set(operation.key as TKey, operation.type !== `delete`)
      }
    }
    return (key) => queued.get(key) ?? (!truncated && this.syncedData.has(key))
  }

  enableHydrationAuthorityTracking(): void {
    this.appliedAdapterKeys ??= new Map<TKey, boolean>()
  }

  private getProjectedSyncedRow(
    projection: PendingSyncedProjection<TOutput, TKey>,
    key: TKey,
  ): TOutput | undefined {
    const state = projection.states.get(key)
    return state !== undefined
      ? (state ?? undefined)
      : projection.truncated
        ? undefined
        : this.syncedData.get(key)
  }

  /**
   * The synced row once every accepted sync transaction applies. A queued
   * transaction is accepted before it is visible, so a direct write must
   * read this rather than `syncedData`.
   */
  getAcceptedSyncedRow(key: TKey): TOutput | undefined {
    return this.getProjectedSyncedRow(this.pendingSyncedProjection, key)
  }

  /**
   * Accept a committed transaction in commit order: after every accepted
   * transaction and ahead of every open one. A transaction begun inside an
   * open one is independent, so when it commits first it also applies, and
   * the source reads it, beneath that open transaction. A seed, such as a
   * DbClient hydration chunk, is accepted the same way, so an open source
   * transaction's `commit()` still targets its own writes.
   */
  acceptSyncTransaction(
    transaction: PendingSyncedTransaction<TOutput, TKey>,
  ): void {
    const queue = this.pendingSyncedTransactions
    const index = queue.indexOf(transaction)
    if (index !== -1) queue.splice(index, 1)
    const open = queue.findIndex((pending) => !pending.committed)
    const position = open === -1 ? queue.length : open
    queue.splice(position, 0, transaction)
    if (position !== index) this.refreshPendingSyncedProjection()
    this.commitPendingTransactions()
  }

  /** A retired sync run's open transaction can never commit. */
  discardOpenSyncTransactions(): void {
    const committed = this.pendingSyncedTransactions.filter(
      (transaction) => transaction.committed,
    )
    if (committed.length === this.pendingSyncedTransactions.length) return
    this.pendingSyncedTransactions = committed
    this.refreshPendingSyncedProjection()
  }

  /** Whether the newest sync transaction is still open for writes. */
  hasOpenSyncTransaction(): boolean {
    return this.pendingSyncedTransactions.at(-1)?.committed === false
  }

  /** Remember which accepted DbClient metadata seeds supplied absence. */
  noteHydratedMetadata(key: TKey, bare: boolean): void {
    if (bare) (this.bareHydratedMetadataKeys ??= new Set()).add(key)
    else this.bareHydratedMetadataKeys?.delete(key)
  }

  hasBareHydratedMetadata(key: TKey): boolean {
    return this.bareHydratedMetadataKeys?.has(key) === true
  }

  /** Whether an accepted sync transaction is not yet visible. */
  hasHeldSyncTransaction(): boolean {
    return this.pendingSyncedTransactions.some(
      (transaction) => transaction.committed,
    )
  }

  /**
   * Every synced row once every accepted sync transaction applies: the
   * baseline a diffing adapter writes against, also during a reload. Inside
   * an open snapshot or truncate, only that transaction's writes.
   */
  *acceptedSyncedEntries(): IterableIterator<[TKey, TOutput]> {
    const { states, truncated } = this.pendingSyncedProjection
    if (!truncated) {
      for (const entry of this.syncedData.entries()) {
        if (!states.has(entry[0])) yield entry
      }
    }
    for (const [key, state] of states) {
      if (state !== null) yield [key, state]
    }
  }

  private classifyProjectedInsert(
    projection: PendingSyncedProjection<TOutput, TKey>,
    key: TKey,
    value: TOutput,
  ): PendingInsertDisposition {
    const current = this.getProjectedSyncedRow(projection, key)
    if (current === undefined) return `insert`
    // A seed is older than every source write, so an insert replaces a row
    // that only a seed supplied. Over a row the source wrote, it is judged
    // like any insert, holds and seeds notwithstanding.
    if (this.hydrationSeedKeys.has(key) && !projection.sourceKeys.has(key))
      return `insert`
    // An equal re-insert has the same row value: -0 and 0 differ (FID-1).
    if (sameRowValue(current, value)) {
      return `update`
    }
    return `duplicate`
  }

  /**
   * A partial update merges over the row before it. An insert names the
   * whole row, even as an equal re-insert, and replaces it.
   */
  private mergesOverRow(operation: PendingSyncOperation<TOutput, TKey>) {
    return (
      operation.type === `update` &&
      operation.originalSyncType === undefined &&
      (this.config.sync.rowUpdateMode || `partial`) === `partial`
    )
  }

  /** Classify an adapter insert against retained and queued source state. */
  classifyPendingSyncedInsert(
    key: TKey,
    value: TOutput,
  ): PendingInsertDisposition {
    return this.classifyProjectedInsert(
      this.pendingSyncedProjection,
      key,
      value,
    )
  }

  private applyPendingSyncOperation(
    projection: PendingSyncedProjection<TOutput, TKey>,
    operation: PendingSyncOperation<TOutput, TKey>,
  ): void {
    const key = operation.key as TKey
    if (operation.type === `delete`) {
      projection.states.set(key, null)
    } else if (this.mergesOverRow(operation)) {
      const current = this.getProjectedSyncedRow(projection, key)
      projection.states.set(key, {
        // Spread defines own fields; assignment would run a `__proto__` setter.
        ...current,
        ...operation.value,
      })
    } else {
      projection.states.set(key, operation.value)
    }
  }

  /**
   * Extend the queued projection after admitting one sync operation. A key
   * its transaction keeps as a seed's is no source write, as in the rebuild.
   */
  stagePendingSyncOperation(
    operation: PendingSyncOperation<TOutput, TKey>,
    preserved?: boolean,
  ): void {
    this.applyPendingSyncOperation(this.pendingSyncedProjection, operation)
    if (!preserved)
      this.pendingSyncedProjection.sourceKeys.add(operation.key as TKey)
  }

  private rebuildAutomaticRowMetadataWrites(
    transaction: PendingSyncedTransaction<TOutput, TKey>,
  ): void {
    // A rebuild can reclassify an operation. Last write wins: each key's
    // last explicit write holds unless a later operation writes the key.
    const explicit = transaction.explicitRowMetadataWrites
    const writes = transaction.rowMetadataWrites
    for (const operation of transaction.operations)
      writes.delete(operation.key as TKey)
    for (const [key, last] of explicit) writes.set(key, last.write)
    transaction.operations.forEach((operation, position) => {
      const key = operation.key as TKey
      if (position < (explicit.get(key)?.position ?? 0)) return
      const metadataWrite = automaticRowMetadataWrite(operation)
      if (metadataWrite) writes.set(key, metadataWrite)
    })
  }

  /**
   * Rebuild the queued projection after truncate, application, or an
   * accepted transaction changes queue history. An accepted transaction keeps
   * the operation kinds it was accepted with, even when it commits ahead of
   * an open transaction it began inside: its insert names the whole row. An
   * open transaction's inserts follow the rows before it, so it can become
   * invalid when a later transaction begun inside it commits first; it then
   * holds an invalidation error that its commit returns.
   */
  private rebuildPendingSyncedProjection(): void {
    const projection: PendingSyncedProjection<TOutput, TKey> = {
      states: new Map(),
      truncated: false,
      sourceKeys: new Set(),
    }
    // The source keys that an accepted transaction writes.
    const acceptedSourceKeys = new Set<TKey>()

    for (const transaction of this.pendingSyncedTransactions) {
      if (transaction.invalidationError !== undefined) continue
      // Only an open transaction can become invalid and need this rollback.
      const before = transaction.committed
        ? undefined
        : {
            states: new Map(projection.states),
            truncated: projection.truncated,
            sourceKeys: new Set(projection.sourceKeys),
          }
      if (transaction.truncate) {
        projection.states = new Map()
        projection.truncated = true
      }

      let invalidKey: TKey | undefined
      for (const operation of transaction.operations) {
        const key = operation.key as TKey
        // A seed beneath an open insert of a row the source also wrote can
        // change that row, but not the insert's kind: it stays what the
        // source wrote. An accepted source write makes the row the source's,
        // as its application does.
        if (
          !transaction.committed &&
          operation.originalSyncType === `insert` &&
          operation.type !== `delete` &&
          !(
            this.hydrationSeedKeys.has(key) &&
            projection.sourceKeys.has(key) &&
            !acceptedSourceKeys.has(key)
          )
        ) {
          const disposition = this.classifyProjectedInsert(
            projection,
            key,
            operation.value,
          )
          if (disposition === `duplicate`) {
            invalidKey = key
            break
          }
          operation.type = disposition
        }
        this.applyPendingSyncOperation(projection, operation)
        if (!transaction.preserveHydrationSeedKeys?.has(key)) {
          projection.sourceKeys.add(key)
          if (transaction.committed) acceptedSourceKeys.add(key)
        }
      }
      if (invalidKey !== undefined) {
        Object.assign(projection, before)
        transaction.invalidationError =
          transaction.duplicateKeyError?.(invalidKey) ??
          new SyncTransactionAbortedError()
        continue
      }
      if (!transaction.committed)
        this.rebuildAutomaticRowMetadataWrites(transaction)
    }

    this.pendingSyncedProjection = projection
  }

  /** Rebuild after truncate, application, or an accepted seed. */
  refreshPendingSyncedProjection(): void {
    this.rebuildPendingSyncedProjection()
  }

  /**
   * Attempts to commit pending synced transactions if there are no active transactions
   * This method processes operations from pending transactions and applies them to the synced data
   */
  commitPendingTransactions = () => {
    if (this.isDrainingSyncTransactions) return
    this.isDrainingSyncTransactions = true
    let failure: { error: unknown } | undefined
    try {
      let result: boolean | { error: unknown }
      do {
        result = this.commitNextPendingTransactionBatch()
        if (typeof result === `object`) failure ??= result
      } while (result)
    } finally {
      this.isDrainingSyncTransactions = false
    }
    if (failure) throw failure.error
  }

  hasPersistingTransaction(): boolean {
    for (const transaction of this.transactions.values()) {
      if (transaction.state === `persisting`) return true
    }
    return false
  }

  // A boolean reports progress without allocating on a healthy drain. An
  // error wrapper preserves a thrown undefined while the remaining queue drains.
  private commitNextPendingTransactionBatch(): boolean | { error: unknown } {
    const syncRunGeneration = this.syncRunGeneration
    const hasPersistingTransaction = this.hasPersistingTransaction()

    // pending synced transactions could be either `committed` or still open.
    // we only want to process `committed` transactions here
    const committedSyncedTransactions: Array<
      PendingSyncedTransaction<TOutput, TKey>
    > = []
    const uncommittedSyncedTransactions: Array<
      PendingSyncedTransaction<TOutput, TKey>
    > = []
    let hasTruncateSync = false
    let truncateMarksReady = false
    let layoutChanged = false
    for (const t of this.pendingSyncedTransactions) {
      if (t.committed) {
        committedSyncedTransactions.push(t)
        layoutChanged ||= t.layoutChanged
        if (t.truncate) {
          hasTruncateSync = true
          truncateMarksReady = t.truncateMarkReady !== false
        }
      } else {
        uncommittedSyncedTransactions.push(t)
      }
    }

    if (committedSyncedTransactions.length === 0) {
      return false
    }

    // A persisting transaction holds sync transactions until it settles. A
    // truncate applies at once, with every committed transaction before it,
    // so later application cannot overwrite newer state.
    if (!hasPersistingTransaction || hasTruncateSync) {
      const previousLayout = layoutChanged ? [...this.keys()] : undefined
      this.pendingSyncedTransactions = uncommittedSyncedTransactions

      // Application is now the point of no return. Event listeners run before
      // the receipts resolve, so a signal aborted from one of those listeners
      // must not cancel writes that are already becoming visible.
      const deferOrder =
        committedSyncedTransactions.reduce(
          (count, transaction) => count + transaction.operations.length,
          0,
        ) >= 512
      for (const transaction of committedSyncedTransactions) {
        transaction.applicationStarted = true
      }

      // Set flag to prevent redundant optimistic state recalculations
      this.overlayCurrent = false
      this.isCommittingSyncTransactions = true

      // First collect all keys that will be affected by sync operations
      const changedKeys = new Set<TKey>()
      const trackFirstSyncOps =
        this.size > 0 || this.preSyncVisibleState.size > 0
      const firstSyncOperations = new Map<
        TKey,
        OptimisticChangeMessage<TOutput>
      >()
      for (const transaction of committedSyncedTransactions) {
        for (const operation of transaction.operations) {
          const key = operation.key as TKey
          changedKeys.add(key)
          if (trackFirstSyncOps && !firstSyncOperations.has(key))
            firstSyncOperations.set(key, operation)
        }
        for (const [key] of transaction.rowMetadataWrites) {
          changedKeys.add(key)
        }
      }

      const previousRowOrigins = this.snapshotRowOriginsForKeys(changedKeys)
      const previousOptimisticUpserts = new Map(this.optimisticUpserts)
      const previousOptimisticDeletes = new Set(this.optimisticDeletes)

      // Use pre-captured state if available (from optimistic scenarios),
      // otherwise capture current state (for pure sync scenarios)
      let currentVisibleState = this.preSyncVisibleState
      if (currentVisibleState.size === 0) {
        // No pre-captured state, capture it now for pure sync operations
        currentVisibleState = new Map<TKey, TOutput | undefined>()
        if (this.size > 0) {
          for (const key of changedKeys) {
            const currentValue = this.get(key)
            if (currentValue !== undefined) {
              currentVisibleState.set(key, currentValue)
            }
          }
        }
      }

      const events: Array<ChangeMessage<TOutput, TKey>> = []
      let reappliedKeys: ReadonlySet<TKey> | undefined
      if (hasTruncateSync) {
        // All queued transactions publish as one batch. Its clear prefix must
        // describe the prior visible rows, not intermediate queued writes.
        // Freeze metadata before replacement writes change row attribution.
        for (const [key, value] of this.entries()) {
          events.push({
            type: `delete`,
            key,
            value: this.enrichWithVirtualProps(value, key),
          })
        }
      }
      for (const transaction of committedSyncedTransactions) {
        // Handle truncate operations first
        if (transaction.truncate) {
          // TRUNCATE PHASE
          // Clear the authoritative synced base. Subsequent server ops in this
          //    same commit will rebuild the base atomically.
          // Keep active local mutations for later source transactions on keys
          // this truncate does not write. Completed attribution is one-use.
          this.syncedData.clear()
          // A wrapping sync's storage read that keeps seed keys replaces
          // rows without truncating the source's authority over them or
          // their metadata. A schema reset on demand truncates all but its
          // kept seeds (decision 20).
          const kept = transaction.sourceTruncate
            ? transaction.preserveHydrationSeedKeys
            : undefined
          if (!transaction.preserveHydrationSeedKeys || kept) {
            // A kept seed keeps the authority a source write fixed over
            // one of its objects too.
            for (const keys of [
              this.syncedMetadata,
              this.hydrationSeedKeys,
              this.hydratedKeys,
              this.bareHydratedMetadataKeys ?? new Set<TKey>(),
              this.appliedAdapterKeys ?? new Set<TKey>(),
            ])
              for (const key of keys.keys())
                if (!kept?.has(key)) keys.delete(key)
            if (this.appliedAdapterKeys) {
              this.hasAppliedAdapterTruncate = true
              this.adapterTruncateKeptKeys = new Set(kept)
            }
          }
          this.virtualPropsCache.clear()
          this.rowOrigins.clear()
          this.pendingLocalOrigins.clear()

          // Clear currentVisibleState for truncated keys to ensure subsequent operations
          //    are compared against the post-truncate state (undefined) rather than pre-truncate state
          //    This ensures that re-inserted keys are emitted as INSERT events, not UPDATE events
          for (const key of changedKeys) {
            currentVisibleState.delete(key)
          }

          // Emit truncate event so subscriptions reset their tracking state
          // and replay their on-demand demand.
          this._events.emit(`truncate`, {
            type: `truncate`,
            collection: this.collection,
          })
          // A listener may have rolled back a local mutation here, and the
          // recompute is skipped during the sync commit. Drop attribution only
          // for keys that no live mutation writes any more. A key that a source
          // write already consumed keeps that state while its mutation is live.
          const liveKeys = new Set<TKey>()
          for (const transaction of this.transactions.values()) {
            if (
              transaction.state === `completed` ||
              transaction.state === `failed` ||
              this.discardedTransactions.has(transaction)
            )
              continue
            for (const mutation of transaction.mutations)
              if (mutation.collection === this.collection)
                liveKeys.add(mutation.key as TKey)
          }
          for (const key of this.pendingLocalChanges)
            if (!liveKeys.has(key)) this.pendingLocalChanges.delete(key)
        }

        // Attribution belongs to the whole atomic batch. A repeated write must
        // not forget the local acknowledgement consumed by its first operation.
        const localKeys = new Set<TKey>()
        for (const operation of transaction.operations) {
          const key = operation.key as TKey

          // Attribute this source write from active or held same-key mutations.
          const origin: VirtualOrigin =
            this.isLocalOnly ||
            this.pendingLocalChanges.has(key) ||
            this.pendingLocalOrigins.has(key) ||
            localKeys.has(key)
              ? 'local'
              : 'remote'
          if (origin === `local`) localKeys.add(key)

          // A sync source may reuse a live-reading row object, making an
          // enriched snapshot cached for an earlier publication stale.
          if (this.virtualPropsCache.size > 0)
            this.virtualPropsCache.delete(key)

          if (operation.type === `delete`) {
            this.syncedData.delete(key, deferOrder)
            this.syncedMetadata.delete(key)
            this.rowOrigins.delete(key)
          } else {
            this.syncedData.set(
              key,
              this.mergesOverRow(operation)
                ? { ...this.syncedData.get(key), ...operation.value }
                : operation.value,
              deferOrder,
            )
            this.rowOrigins.set(key, origin)
          }
          // Sync has confirmed the key, so local tracking for it ends. A
          // deferred transaction on the key still holds its settled row.
          this.pendingLocalChanges.delete(key)
          this.pendingLocalOrigins.delete(key)
          if (this.heldOptimisticRows.size > 0 && !this.isDeferredSyncKey(key))
            this.heldOptimisticRows.delete(key)
          if (!transaction.preserveHydrationSeedKeys?.has(key)) {
            this.hydrationSeedKeys.delete(key)
            this.hydratedKeys.delete(key)
            // A write that brings a deleted row back keeps the metadata the
            // delete cleared.
            if (operation.type === `delete`)
              this.appliedAdapterKeys?.set(key, true)
            else if (this.appliedAdapterKeys?.get(key))
              this.appliedAdapterKeys.set(key, false)
          }
        }

        for (const [key, metadataWrite] of transaction.rowMetadataWrites) {
          if (!(
            transaction.preserveHydrationMetadata?.get(key) ??
            transaction.preserveHydrationSeedKeys?.has(key)
          )) {
            this.bareHydratedMetadataKeys?.delete(key)
            if (!this.appliedAdapterKeys?.has(key))
              this.appliedAdapterKeys?.set(key, false)
          }
          if (metadataWrite.type === `delete`) {
            this.syncedMetadata.delete(key)
            continue
          }
          this.syncedMetadata.set(key, metadataWrite.value)
        }

        for (const [
          key,
          metadataWrite,
        ] of transaction.collectionMetadataWrites) {
          if (metadataWrite.type === `delete`) {
            this.syncedCollectionMetadata.delete(key)
            continue
          }
          this.syncedCollectionMetadata.set(key, metadataWrite.value)
        }
      }
      this.syncedData.restoreOrder()

      // The retained base now includes every removed committed transaction.
      // Rebuild only the projection for still-open transactions.
      this.refreshPendingSyncedProjection()

      // Maintain optimistic state appropriately
      // Clear optimistic state since sync operations will now provide the authoritative data.
      // Any still-active user transactions will be re-applied below in recompute.
      this.optimisticUpserts.clear()
      this.optimisticDeletes.clear()

      // Reset flag and recompute optimistic state for any remaining active transactions
      this.isCommittingSyncTransactions = false

      // A settled row that a deferred transaction still holds stays over the
      // new base. Truncate clears attribution with the old base, not the
      // still-live local requests, so active transactions overlay it too.
      this.overlayHeldAndActive()

      // After applying synced operations, if this commit included a truncate,
      // re-apply optimistic mutations on top of the fresh synced base. This ensures
      // the UI preserves local intent while respecting server rebuild semantics.
      // Ordering: deletes (above) -> server ops (just applied) -> optimistic upserts.
      if (hasTruncateSync) {
        // Events use the same rebuilt overlay as synchronous reads. Until
        // this point the batch holds only the truncate delete prefix, so each
        // re-applied upsert publishes as an insert after it. A key is never
        // both an optimistic upsert and an optimistic delete.
        for (const [key, value] of this.optimisticUpserts) {
          events.push({ type: `insert`, key, value })
        }

        // The changed-key loop below must not publish these keys again.
        reappliedKeys = new Set(this.optimisticUpserts.keys())
      }

      // Now check what actually changed in the final visible state
      for (const key of changedKeys) {
        // Truncate already published each re-applied upsert as an insert.
        if (reappliedKeys?.has(key)) continue
        const firstSyncOperation = firstSyncOperations.get(key)
        // A live-reading source can change a reused row before this commit
        // captures it. Later writes must not substitute an intermediate value.
        const syncPreviousValue =
          firstSyncOperation?.type === `update` &&
          currentVisibleState.get(key) === firstSyncOperation.value
            ? firstSyncOperation.previousValue
            : undefined
        const previousVisibleValue =
          !hasTruncateSync &&
          !previousOptimisticUpserts.has(key) &&
          !previousOptimisticDeletes.has(key) &&
          syncPreviousValue !== undefined
            ? syncPreviousValue
            : currentVisibleState.get(key)
        const newVisibleValue = this.get(key) // This returns the new derived state

        if (previousVisibleValue === undefined) {
          if (newVisibleValue === undefined) continue
          // Subscribers last saw this key absent, whatever a completed
          // optimistic request held. Batching composes a buffered delete with
          // this insert into an update.
          events.push({ type: `insert`, key, value: newVisibleValue })
          continue
        }
        // Only deletes and updates describe the previous row.
        const previousVirtualProps =
          this.preSyncVirtualState.get(key) ??
          this.getVirtualPropsSnapshotForState(key, {
            rowOrigins: previousRowOrigins,
            optimisticUpserts: previousOptimisticUpserts,
            optimisticDeletes: previousOptimisticDeletes,
          })
        // Previous-row events can be discarded after rollback, so their
        // snapshots must not repopulate the current-row read cache.
        const withPreviousVirtualProps = (value: TOutput) =>
          this.enrichWithVirtualPropsSnapshot(
            value,
            previousVirtualProps,
            false,
          )

        if (newVisibleValue === undefined) {
          events.push({
            type: `delete`,
            key,
            value: withPreviousVirtualProps(previousVisibleValue),
          })
          continue
        }
        const nextVirtualProps = this.getVirtualPropsSnapshotForState(key)
        if (
          previousVirtualProps.$hasPendingWrites !==
            nextVirtualProps.$hasPendingWrites ||
          previousVirtualProps.$origin !== nextVirtualProps.$origin ||
          !sameRowValue(previousVisibleValue, newVisibleValue)
        ) {
          events.push({
            type: `update`,
            key,
            value: newVisibleValue,
            previousValue: withPreviousVirtualProps(previousVisibleValue),
          })
        }
      }

      // Update cached size after synced data changes
      this.size = this.calculateSize()
      this.overlayCurrent = true

      // Update indexes for all events before emitting
      if (events.length > 0) {
        this.indexes.updateIndexes(events)
      }

      // End batching and emit all events (combines any batched events with sync events)
      // Subscribers and ready callbacks can throw. Keep the first error so
      // the applied receipts below still settle.
      let failure: { error: unknown } | undefined
      const capture = (step: () => void) => {
        try {
          step()
        } catch (error) {
          failure ??= { error }
        }
      }
      const visibleLayoutChanged =
        previousLayout !== undefined &&
        (previousLayout.length !== this.size ||
          [...this.keys()].some((key, index) => key !== previousLayout[index]))
      // markReady may skip its transition, and then the batch still emits.
      let emitted = false as boolean
      const emit = () => {
        emitted = true
        capture(() =>
          this.changes.emitEvents(events, true, visibleLayoutChanged),
        )
      }
      // A truncate that makes the Collection ready publishes its batch after
      // the status reads ready and before status listeners and ready
      // callbacks run, so their writes follow the batch they describe.
      // During a reload, that is the reload's completion.
      if (truncateMarksReady && this.lifecycle.status !== `ready`)
        capture(() => this.lifecycle.markReady(emit))
      if (!emitted) emit()
      // A replacement that applies completes a reload of a ready Collection.
      if (hasTruncateSync && this.lifecycle.status === `ready`)
        capture(() => this.lifecycle.completeReload())

      if (this.syncRunGeneration === syncRunGeneration) {
        this.preSyncVisibleState.clear()
        this.preSyncVirtualState.clear()
        Promise.resolve().then(() => {
          if (this.syncRunGeneration === syncRunGeneration) {
            this.recentlySyncedKeys.clear()
          }
        })
        this.hasReceivedFirstCommit = true
      }

      for (const transaction of committedSyncedTransactions) {
        transaction.applied.resolve()
      }
      return failure ?? true
    }

    return false
  }

  /**
   * Abandons the open last sync transaction before acceptance. Only
   * `commit(signal)` with an aborted signal reaches this, so no other
   * transaction can depend on the one canceled.
   */
  public cancelPendingSyncedTransaction(
    transaction: PendingSyncedTransaction<TOutput, TKey>,
    reason: Error = new SyncTransactionAbortedError(),
  ): void {
    if (
      transaction.committed ||
      this.pendingSyncedTransactions.at(-1) !== transaction
    )
      throw new SyncQueueInvariantError(
        `only the open last sync transaction can be canceled`,
      )
    this.pendingSyncedTransactions.pop()
    const canceledKeys = new Set<TKey>()
    for (const operation of transaction.operations) {
      canceledKeys.add(operation.key as TKey)
    }
    transaction.applied.reject(reason)
    this.rebuildPendingSyncedProjection()

    const remainingPendingKeys = new Set<TKey>()
    for (const pending of this.pendingSyncedTransactions) {
      if (pending.invalidationError !== undefined) continue
      for (const operation of pending.operations) {
        remainingPendingKeys.add(operation.key as TKey)
      }
    }
    for (const key of canceledKeys) {
      if (!remainingPendingKeys.has(key)) {
        this.recentlySyncedKeys.delete(key)
        this.preSyncVisibleState.delete(key)
        this.preSyncVirtualState.delete(key)
      }
    }

    if (this.pendingSyncedTransactions.length === 0) {
      this.preSyncVisibleState.clear()
      this.preSyncVirtualState.clear()
      this.recentlySyncedKeys.clear()
      this.changes.emitEvents([], true)
    } else {
      // Recompute after removing the canceled keys so optimistic cleanup is
      // no longer suppressed by a sync transaction that will never publish.
      this.recomputeOptimisticState(false)
    }
  }

  /**
   * Capture visible state for keys that will be affected by pending sync operations
   * This must be called BEFORE onTransactionStateChange clears optimistic state
   */
  public capturePreSyncVisibleState(): void {
    if (this.pendingSyncedTransactions.length === 0) return

    // Get all keys that will be affected by sync operations, including
    // metadata-only writes, which the drain also compares.
    const syncedKeys = new Set<TKey>()
    for (const transaction of this.pendingSyncedTransactions) {
      // An open transaction does not publish in this drain.
      if (!transaction.committed) continue
      for (const operation of transaction.operations) {
        syncedKeys.add(operation.key as TKey)
      }
      for (const key of transaction.rowMetadataWrites.keys()) {
        syncedKeys.add(key)
      }
    }

    // Only capture current visible state for keys that will be affected by sync operations
    // This is much more efficient than capturing the entire collection state
    // Only capture keys that haven't been captured yet to preserve earlier captures
    for (const key of syncedKeys) {
      // Suppress intermediate events from recomputeOptimisticState.
      this.recentlySyncedKeys.add(key)
      if (!this.preSyncVisibleState.has(key)) {
        const currentValue = this.get(key)
        this.preSyncVisibleState.set(key, currentValue)
        if (currentValue !== undefined) {
          this.preSyncVirtualState.set(
            key,
            this.getVirtualPropsSnapshotForState(key),
          )
        }
      }
    }
  }

  /**
   * Trigger a recomputation when transactions change
   * This method should be called by the Transaction class when state changes
   */
  public onTransactionStateChange(): void {
    // Batch only when the next sync drain can actually publish. A persisting
    // sibling can keep normal sync queued; it must not hide this rollback.
    const hasPersistingTransaction = this.hasPersistingTransaction()
    this.changes.shouldBatchEvents = this.pendingSyncedTransactions.some(
      (transaction) =>
        transaction.committed &&
        (!hasPersistingTransaction || transaction.truncate),
    )

    // CRITICAL: Capture visible state BEFORE clearing optimistic state
    if (this.changes.shouldBatchEvents) this.capturePreSyncVisibleState()

    this.recomputeOptimisticState(false)
  }

  /**
   * Clean up the collection by stopping sync and clearing data
   * This can be called manually or automatically by garbage collection
   */
  public cleanup(): void {
    this.syncRunGeneration++
    for (const transaction of this.transactions.values())
      this.discardedTransactions.add(transaction)
    for (const transaction of this.pendingSyncedTransactions) {
      transaction.applied.reject(new SyncTransactionAbortedError())
    }
    this.syncedData.clear()
    this.syncedMetadata.clear()
    this.syncedCollectionMetadata.clear()
    this.optimisticUpserts.clear()
    this.optimisticDeletes.clear()
    this.newestActiveTransaction = undefined
    this.heldOptimisticRows.clear()
    this.hydrationSeedKeys.clear()
    this.hydratedKeys.clear()
    this.bareHydratedMetadataKeys?.clear()
    this.appliedAdapterKeys?.clear()
    this.hasAppliedAdapterTruncate = false
    this.adapterTruncateKeptKeys.clear()
    this.clearOriginTrackingState()
    this.isLocalOnly = false
    this.localOnlyDirectWrite = undefined
    this.size = 0
    this.pendingSyncedTransactions = []
    this.refreshPendingSyncedProjection()
    this.preSyncVisibleState.clear()
    this.preSyncVirtualState.clear()
    this.recentlySyncedKeys.clear()
    this.hasReceivedFirstCommit = false
  }
}
