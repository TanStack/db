import { sameRowValue } from '../utils'
import { SortedMap } from '../SortedMap'
import { enrichRowWithVirtualProps } from '../virtual-props.js'
import { withPublicationContext } from '../scheduler.js'
import { reportUncaught } from '../utils/callbacks.js'
import { areSameValueZeroEqual } from '../utils/comparison.js'
import {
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
  SyncPublicationIdentity,
} from '../types'
import type { CollectionImpl } from './index.js'
import type { CollectionLifecycleManager } from './lifecycle'
import type { CollectionChangesManager } from './changes'
import type { CollectionIndexesManager, PreparedIndexUpdates } from './indexes'
import type { CollectionEventsManager } from './events'
import type { Deferred } from '../deferred'

type PendingSyncOperation<
  T extends object,
  TKey extends string | number,
> = OptimisticChangeMessage<T, TKey> & {
  /** An adapter insert or an already-judged whole-row update. */
  originalSyncType?: `insert` | `update`
  /** A partial update admitted against a row must not become an upsert. */
}

type PendingSyncedKeyState<T extends object> = {
  exists: boolean
  value: T | undefined
}

type PendingSyncedProjection<T extends object, TKey extends string | number> = {
  states: Map<TKey, PendingSyncedKeyState<T>>
  truncated: boolean
  /** Keys a queued source operation writes; seeds do not count. */
  sourceKeys: Set<TKey>
}

type PendingInsertDisposition = `insert` | `update` | `duplicate`

export type SyncApplicationPublication = {
  refresh: () => boolean
  install: () => void
  ready: () => void
  publish: () => void
  rollback: () => void
}

type SyncApplicationPreparation = ((
  canApply?: () => boolean,
) => SyncApplicationPublication | undefined) & {
  isBlocked?: () => boolean
  accept?: () => void
  discard?: () => void
}

type PreparedSyncApplication<
  TKey extends string | number,
  TOutput extends object,
> = {
  isCurrent: () => boolean
  installIndexes: (events: Array<ChangeMessage<TOutput, TKey>>) => void
  usesLegacyIndexes: () => boolean
  orderedRows?: SortedMap<TKey, TOutput>
}

type SyncBatchKeys<TKey, TOutput extends object> = {
  keys: Set<TKey>
  firstSyncOperations: Map<TKey, OptimisticChangeMessage<TOutput>>
  reinsertsKey: boolean
}

function sameIndexRow(
  previous: object | undefined,
  next: object | undefined,
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  const keys = Reflect.ownKeys(previous)
  if (keys.length !== Reflect.ownKeys(next).length) return false
  return keys.every(
    (key) =>
      Object.hasOwn(next, key) &&
      Object.is(Reflect.get(previous, key), Reflect.get(next, key)),
  )
}
export type StageSyncApplication = (
  deferred: boolean,
  resume: () => void,
  canApply: () => boolean,
) => SyncApplicationPreparation

/** Keep the prior entries of an indexed batch until index installation succeeds. */
function rememberMap<TKey, TValue>(
  map: Iterable<[TKey, TValue]> & {
    has: (key: TKey) => boolean
    get: (key: TKey) => TValue | undefined
    set: (key: TKey, value: TValue) => unknown
    delete: (key: TKey) => unknown
    clear: () => void
  },
  keys?: ReadonlySet<TKey>,
): () => void {
  if (!keys) {
    const prior = [...map]
    return () => {
      map.clear()
      for (const [key, value] of prior) map.set(key, value)
    }
  }
  const prior = new Map<TKey, TValue>()
  for (const key of keys) if (map.has(key)) prior.set(key, map.get(key)!)
  return () => {
    for (const key of keys) {
      if (prior.has(key)) map.set(key, prior.get(key)!)
      else map.delete(key)
    }
  }
}

function rememberSet<TKey>(
  set: Set<TKey>,
  keys?: ReadonlySet<TKey>,
): () => void {
  const prior = new Set(keys ? [...keys].filter((key) => set.has(key)) : set)
  return () => {
    if (keys) for (const key of keys) set.delete(key)
    else set.clear()
    for (const key of prior) set.add(key)
  }
}

function rollbackSyncPublications(
  publications?: Array<SyncApplicationPublication>,
): void {
  if (!publications) return
  for (let index = publications.length - 1; index >= 0; index--) {
    try {
      publications[index]!.rollback()
    } catch {
      // The earlier fault owns the root and receipt cause. Continue undoing
      // other prepared publications even if a collaborator cannot restore.
    }
  }
}

interface PendingSyncedTransaction<
  T extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> {
  committed: boolean
  applicationStarted: boolean
  appliedSuccessfully: boolean
  layoutChanged: boolean
  /** The offered publication can be taken only when this transaction commits. */
  publication?: SyncPublicationIdentity
  /** Install state that shares this batch's publication cut. */
  prepareApplication?: SyncApplicationPreparation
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
      hasPendingWrites: boolean
      origin: VirtualOrigin
      collectionId: string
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
  public hasReceivedFirstCommit = false
  public isCommittingSyncTransactions = false
  private isDrainingSyncTransactions = false
  private stagedRelatedTransaction?: PendingSyncedTransaction<TOutput, TKey>
  private optimisticRevision = 0
  private preparedSyncIndexes = new WeakMap<
    object,
    {
      transactions: Array<PendingSyncedTransaction<TOutput, TKey>>
      plan: PreparedSyncApplication<TKey, TOutput>
      events?: Array<ChangeMessage<TOutput, TKey>>
      indexes?: PreparedIndexUpdates<TKey>
    }
  >()
  private syncApplicationWaiters?: Set<() => void>
  private truncateReplayStarts?: Array<() => void>
  private rowsBeforeRawTruncate?: SortedMap<TKey, TOutput>
  private subsetAcquisitionRevisions?: WeakMap<AbortSignal, number>
  private subsetAcquisitionRevision = 0
  private truncateAnswers?: {
    acquisitionRevision: number
    receipts?: Array<Deferred<void>>
    applyingTransactions?: Array<PendingSyncedTransaction<TOutput, TKey>>
  }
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
      cached.hasPendingWrites === hasPendingWrites &&
      cached.origin === origin &&
      cached.collectionId === collectionId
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

    this.virtualPropsCache.set(resolvedKey, {
      row,
      hasPendingWrites,
      origin,
      collectionId,
      enriched,
    })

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
   * Visible entries whose stored row passes `prefilter`, enriched with virtual
   * properties. Rows that fail are never enriched.
   */
  public *entriesPassing(
    prefilter: (row: object) => boolean,
  ): IterableIterator<[TKey, WithVirtualProps<TOutput, TKey>]> {
    // Without optimistic state, the visible rows are the synced rows in order.
    const rows =
      this.optimisticUpserts.size === 0 && this.optimisticDeletes.size === 0
        ? this.syncedData
        : this.entries()
    for (const [key, row] of rows) {
      if (prefilter(row)) yield [key, this.enrichWithVirtualProps(row, key)]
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
    const { optimisticDeletes, optimisticUpserts, syncedData } = this
    // Check if optimistically deleted
    if (optimisticDeletes.has(key)) {
      return false
    }

    return optimisticUpserts.has(key) || syncedData.has(key)
  }

  /**
   * Get all keys (virtual derived state)
   */
  public *keys(syncedData = this.syncedData): IterableIterator<TKey> {
    const { optimisticDeletes, optimisticUpserts } = this
    // Yield keys from synced data, skipping any that are deleted.
    for (const key of syncedData.keys()) {
      if (!optimisticDeletes.has(key)) {
        yield key
      }
    }
    // Yield keys from upserts that were not already in synced data.
    for (const key of optimisticUpserts.keys()) {
      if (!syncedData.has(key) && !optimisticDeletes.has(key)) {
        // The optimisticDeletes check is technically redundant if inserts/updates always remove from deletes,
        // but it's safer to keep it.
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
  public *entries(usePublishedRows = false): IterableIterator<[TKey, TOutput]> {
    const syncedData =
      (usePublishedRows && this.rowsBeforeRawTruncate) || this.syncedData
    for (const key of this.keys(syncedData)) {
      const value = this.optimisticUpserts.get(key) ?? syncedData.get(key)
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
  public recomputeOptimisticState(triggeredByUserAction?: boolean): void {
    // Skip redundant recalculations when we're in the middle of committing sync transactions
    // While the sync pipeline is replaying a large batch we still want to honour
    // fresh optimistic mutations from the UI. Only skip recompute for the
    // internal sync-driven redraws; user-triggered work (triggeredByUserAction)
    // must run so live queries stay responsive during long commits.
    if (this.isCommittingSyncTransactions && !triggeredByUserAction) {
      return
    }
    this.optimisticRevision++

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

    // Collect events for changes
    const events: Array<InternalChangeMessage<TOutput, TKey>> = []
    this.collectOptimisticChanges(
      previousState,
      previousDeletes,
      previousRowOrigins,
      events,
    )

    // A queued source publication owns its captured keys until that batch
    // applies. Reentrant rollback after publication has started must publish
    // normally; an earlier source key is not a later suppression window.
    const eventsToPublish =
      !triggeredByUserAction && this.changes.shouldBatchEvents
        ? events.filter((event) => !this.preSyncVisibleState.has(event.key))
        : events

    // Every published change advances a waiting source write's before-image,
    // including rollback while an index comparator establishes a fresh hold.
    for (const event of eventsToPublish) {
      if (!this.preSyncVisibleState.has(event.key)) continue
      this.preSyncVisibleState.set(event.key, this.get(event.key))
      this.preSyncVirtualState.set(
        event.key,
        this.getVirtualPropsSnapshotForState(event.key),
      )
    }
    const wasDrainingSync = this.isDrainingSyncTransactions
    if (eventsToPublish.length > 0) {
      // An index callback can accept more source work. Finish every ordinary
      // index write before that work prepares or publishes its source batch.
      this.isDrainingSyncTransactions = true
      try {
        this.indexes.updateIndexes(eventsToPublish)
      } catch (error) {
        this.lifecycle.crash(error)
        throw error
      } finally {
        this.isDrainingSyncTransactions = wasDrainingSync
      }
    }
    this.changes.emitEvents(eventsToPublish, triggeredByUserAction)
    // Its finally also wakes related roots when this facade has no own queue.
    if (!wasDrainingSync) this.commitPendingTransactions()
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
    return true
  }

  /**
   * Overlay held settled rows, then still-active transactions. Given which
   * keys have a committed sync transaction that has not applied, first end
   * every other hold and attribution; a deferred one can be dropped without
   * applying.
   */
  private overlayHeldAndActive(
    isPendingSync?: (key: TKey) => boolean,
    preparing = false,
  ): void {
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
    this.overlayActiveTransactions(preparing)
  }

  /**
   * Overlay still-active optimistic mutations on the current layers and
   * record their keys as pending local changes for $origin tracking.
   *
   * A settled transaction leaves `transactions` here, by its own entry. A
   * recompute calls this after it records held rows, and a sync commit calls
   * it after it skips those recomputes.
   */
  private overlayActiveTransactions(preparing: boolean): void {
    for (const [id, transaction] of this.transactions) {
      if (transaction.state === `completed` || transaction.state === `failed`) {
        // Defer key-array changes until the next ordered read, so pruning the
        // current entry cannot skip the next transaction in this iteration.
        if (!preparing) this.transactions.delete(id, true)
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
      if (this.syncedData.has(key) && !this.optimisticUpserts.has(key)) size--
    }
    for (const key of this.optimisticUpserts.keys()) {
      if (!this.syncedData.has(key)) size++
    }
    return size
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
      const currentValue = this.get(key)
      const previousValue = this.get(key, previousUpserts, previousDeletes)
      const previousVirtualProps = this.getVirtualPropsSnapshotForState(key, {
        rowOrigins: previousRowOrigins,
        optimisticUpserts: previousUpserts,
        optimisticDeletes: previousDeletes,
      })
      const nextVirtualProps = this.getVirtualPropsSnapshotForState(key)

      if (previousValue !== undefined && currentValue === undefined) {
        events.push({
          type: `delete`,
          key,
          value: previousValue,
          __virtualProps: {
            value: previousVirtualProps,
          },
        })
      } else if (previousValue === undefined && currentValue !== undefined) {
        events.push({
          type: `insert`,
          key,
          value: currentValue,
          __virtualProps: {
            value: nextVirtualProps,
          },
        })
      } else if (
        previousValue !== undefined &&
        currentValue !== undefined &&
        (!sameRowValue(previousValue, currentValue) ||
          previousVirtualProps.$origin !== nextVirtualProps.$origin ||
          previousVirtualProps.$hasPendingWrites !==
            nextVirtualProps.$hasPendingWrites)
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

  private getProjectedSyncedKeyState(
    projection: PendingSyncedProjection<TOutput, TKey>,
    key: TKey,
  ): PendingSyncedKeyState<TOutput> {
    const state = projection.states.get(key)
    if (state !== undefined) return state
    if (projection.truncated) return { exists: false, value: undefined }
    return {
      exists: this.syncedData.has(key),
      value: this.syncedData.get(key),
    }
  }

  /**
   * The synced row once every accepted sync transaction applies. A queued
   * transaction is accepted before it is visible, so a direct write must
   * read this rather than `syncedData`.
   */
  getAcceptedSyncedRow(key: TKey): TOutput | undefined {
    return this.getProjectedSyncedKeyState(this.pendingSyncedProjection, key)
      .value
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
    transaction.prepareApplication?.accept?.()
    this.commitPendingTransactions()
  }

  /** Project the applying prefix before the queue during a raw truncate. */
  getPendingSyncTransactions(): ReadonlyArray<
    PendingSyncedTransaction<TOutput, TKey>
  > {
    const applying = this.truncateAnswers?.applyingTransactions
    return applying
      ? [...applying, ...this.pendingSyncedTransactions]
      : this.pendingSyncedTransactions
  }

  /** Close the raw registration view when the adapter's sync callbacks retire. */
  retireRawTruncateRegistration(): void {
    this.rowsBeforeRawTruncate = undefined
  }

  /** A retired sync run's open transaction can never commit. */
  discardOpenSyncTransactions(): void {
    this.rejectTruncateAnswers()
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

  /** An ordinary commit joins the pending batch instead of applying now. */
  willDeferSyncApplication(): boolean {
    return this.isDrainingSyncTransactions || this.hasPersistingTransaction()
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
      if (state.exists) yield [key, state.value!]
    }
  }

  private classifyProjectedInsert(
    projection: PendingSyncedProjection<TOutput, TKey>,
    key: TKey,
    value: TOutput,
  ): PendingInsertDisposition {
    const current = this.getProjectedSyncedKeyState(projection, key)
    if (!current.exists) return `insert`
    // A seed is older than every source write, so an insert replaces a row
    // that only a seed supplied. Over a row the source wrote, it is judged
    // like any insert, holds and seeds notwithstanding.
    if (this.hydrationSeedKeys.has(key) && !projection.sourceKeys.has(key))
      return `insert`
    // An equal re-insert has the same row value: -0 and 0 differ (FID-1).
    if (current.value !== undefined && sameRowValue(current.value, value)) {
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
      projection.states.set(key, { exists: false, value: undefined })
    } else if (this.mergesOverRow(operation)) {
      const current = this.getProjectedSyncedKeyState(projection, key)
      projection.states.set(key, {
        exists: true,
        // Spread defines own fields; assignment would run a `__proto__` setter.
        value: { ...current.value, ...operation.value },
      })
    } else {
      projection.states.set(key, { exists: true, value: operation.value })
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

    for (const transaction of this.getPendingSyncTransactions()) {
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

  /** Watch a Collection that currently holds a related application. */
  onSyncApplicationReady(notify: () => void): () => void {
    const waiters = (this.syncApplicationWaiters ??= new Set())
    waiters.add(notify)
    return () => waiters.delete(notify)
  }

  private notifySyncApplicationReady(): void {
    const waiters = this.syncApplicationWaiters
    if (!waiters?.size || this.willDeferSyncApplication()) return
    this.syncApplicationWaiters = undefined
    for (const notify of waiters) notify()
  }

  /** Register replay during the truncate event for delivery after index installation. */
  public afterTruncateApplies(start: () => void): void {
    this.truncateReplayStarts!.push(start)
  }

  /** Record the signal before the adapter can submit an answer reentrantly. */
  public recordSubsetAcquisition(signal: AbortSignal): void {
    const revisions = (this.subsetAcquisitionRevisions ??= new WeakMap())
    revisions.set(signal, ++this.subsetAcquisitionRevision)
  }

  /** At the raw truncate, an older acquisition's answer awaits the verdict. */
  public holdTruncateAnswer(
    signal: AbortSignal,
    transaction: PendingSyncedTransaction<TOutput, TKey>,
  ): boolean {
    const truncate = this.truncateAnswers
    if (!truncate) return false
    const revision = this.subsetAcquisitionRevisions?.get(signal)
    if (revision === undefined || revision > truncate.acquisitionRevision)
      return false

    this.removeOpenSyncTransaction(transaction)
    ;(truncate.receipts ??= []).push(transaction.applied)
    this.refreshPendingSyncedProjection()
    return true
  }

  private rejectTruncateAnswers(failure?: { error: unknown }): void {
    const truncate = this.truncateAnswers
    this.truncateAnswers = undefined
    if (!truncate?.receipts) return
    const reason = failure ? failure.error : new SyncTransactionAbortedError()
    for (const receipt of truncate.receipts) receipt.reject(reason)
  }

  resumeSyncApplication = (): void => {
    try {
      this.commitPendingTransactions()
    } catch (error) {
      // A failed preparation already rejected the application and crashed
      // its root. Only a post-publication callback needs uncaught delivery.
      if (this.lifecycle.status !== `crashed`) reportUncaught(error)
    }
  }

  /** Apply accepted sync transactions in commit order when their queues allow it. */
  commitPendingTransactions = () => {
    if (this.isDrainingSyncTransactions || this.stagedRelatedTransaction) return
    this.isDrainingSyncTransactions = true
    let failed = false
    let firstError: unknown
    try {
      let result: { processed: boolean; failure?: { error: unknown } }
      do {
        result = this.commitNextPendingTransactionBatch()
        if (result.failure && !failed) {
          failed = true
          firstError = result.failure.error
        }
      } while (result.processed)
    } finally {
      this.isDrainingSyncTransactions = false
      this.notifySyncApplicationReady()
    }
    if (failed) throw firstError
  }

  hasPersistingTransaction(): boolean {
    for (const transaction of this.transactions.values()) {
      if (transaction.state === `persisting`) return true
    }
    return false
  }

  /** An index failure cannot turn an unapplied batch into the public base. */
  private rememberIndexedSyncBatch(
    changedKeys: ReadonlySet<TKey>,
    transactions: Array<PendingSyncedTransaction<TOutput, TKey>>,
    truncate: boolean,
  ): () => void {
    const keys = truncate ? undefined : changedKeys
    let metadataKeys: Set<string> | undefined
    for (const transaction of transactions)
      for (const key of transaction.collectionMetadataWrites.keys())
        (metadataKeys ??= new Set()).add(key)
    const restore = [
      rememberMap(this.syncedData, keys),
      rememberMap(this.rowOrigins, keys),
    ]
    if (
      this.syncedMetadata.size ||
      transactions.some((transaction) => transaction.rowMetadataWrites.size)
    )
      restore.push(rememberMap(this.syncedMetadata, keys))
    if (metadataKeys)
      restore.push(rememberMap(this.syncedCollectionMetadata, metadataKeys))
    if (this.hydrationSeedKeys.size)
      restore.push(rememberSet(this.hydrationSeedKeys, keys))
    if (this.hydratedKeys.size)
      restore.push(rememberSet(this.hydratedKeys, keys))
    if (this.bareHydratedMetadataKeys?.size)
      restore.push(rememberSet(this.bareHydratedMetadataKeys, keys))
    if (this.appliedAdapterKeys)
      restore.push(rememberMap(this.appliedAdapterKeys, keys))
    const appliedTruncate = this.hasAppliedAdapterTruncate
    const keptByTruncate = this.adapterTruncateKeptKeys
    return () => {
      for (const table of restore) table()
      this.hasAppliedAdapterTruncate = appliedTruncate
      this.adapterTruncateKeptKeys = keptByTruncate
      this.virtualPropsCache.clear()
      this.preSyncVisibleState.clear()
      this.preSyncVirtualState.clear()
      this.refreshPendingSyncedProjection()
      this.size = this.calculateSize()
    }
  }

  private syncBatchKeys(
    transactions: Array<PendingSyncedTransaction<TOutput, TKey>>,
  ): SyncBatchKeys<TKey, TOutput> {
    // First collect all keys that will be affected by sync operations
    const keys = new Set<TKey>()
    const firstSyncOperations = new Map<
      TKey,
      OptimisticChangeMessage<TOutput>
    >()
    let reinsertsKey = false
    for (const transaction of transactions) {
      for (const operation of transaction.operations) {
        const key = operation.key as TKey
        keys.add(key)
        if (!firstSyncOperations.has(key))
          firstSyncOperations.set(key, operation)
        else if (operation.type === `insert`) reinsertsKey = true
      }
      for (const [key] of transaction.rowMetadataWrites) {
        keys.add(key)
      }
    }
    return { keys, firstSyncOperations, reinsertsKey }
  }

  private writeSyncedRow(
    rows: SortedMap<TKey, TOutput>,
    operation: PendingSyncOperation<TOutput, TKey>,
    deferOrder: boolean,
  ): void {
    const key = operation.key as TKey
    if (operation.type === `delete`) {
      rows.delete(key, deferOrder)
    } else {
      rows.set(
        key,
        this.mergesOverRow(operation)
          ? { ...rows.get(key), ...operation.value }
          : operation.value,
        deferOrder,
      )
    }
  }

  private prepareSyncIndexes(
    transactions: Array<PendingSyncedTransaction<TOutput, TKey>>,
    truncate: boolean,
    batchKeys: SyncBatchKeys<TKey, TOutput>,
    preparation = transactions[0] as object,
    ordinary = false,
  ): PreparedSyncApplication<TKey, TOutput> {
    const cached = this.preparedSyncIndexes.get(preparation)
    if (
      cached?.transactions.length === transactions.length &&
      cached.transactions.every(
        (transaction, index) => transaction === transactions[index],
      ) &&
      cached.plan.isCurrent()
    )
      return cached.plan

    const generation = this.syncRunGeneration
    const revision = this.optimisticRevision
    const stateRevision = this.changes.stateRevision
    const indexes = this.indexes.indexes.size
    const prepareOrder = this.config.compare !== undefined
    let prepared: PreparedIndexUpdates<TKey> | undefined
    let preview: Array<ChangeMessage<TOutput, TKey>> | undefined
    let orderedRows: SortedMap<TKey, TOutput> | undefined
    if (!indexes && prepareOrder) {
      // The comparator needs the authoritative rows. Only indexes need the
      // optimistic overlay and visible changes from the full row transition.
      orderedRows = this.syncedData.fork()
      for (const transaction of transactions) {
        if (transaction.truncate) orderedRows.clear()
        for (const operation of transaction.operations)
          this.writeSyncedRow(orderedRows, operation, true)
      }
      orderedRows.restoreOrder()
    } else if (indexes) {
      const { keys } = batchKeys
      const operation =
        transactions.length === 1 && transactions[0]!.operations.length === 1
          ? transactions[0]!.operations[0]
          : undefined
      const operationKey = operation?.key as TKey
      if (
        ordinary &&
        !truncate &&
        !prepareOrder &&
        operation?.type === `insert` &&
        keys.size === 1 &&
        this.transactions.size === 0 &&
        this.heldOptimisticRows.size === 0 &&
        this.optimisticUpserts.size === 0 &&
        this.optimisticDeletes.size === 0 &&
        !this.syncedData.has(operationKey) &&
        this.preSyncVisibleState.get(operationKey) === undefined
      ) {
        // The authored row is the only visible change when its key was absent.
        preview = [
          { type: `insert`, key: operationKey, value: operation.value },
        ]
      } else {
        const copyRows = <T>(values: ReadonlyMap<TKey, T>): Map<TKey, T> => {
          if (truncate) return new Map(values)
          const selected = new Map<TKey, T>()
          for (const key of keys)
            if (values.has(key)) selected.set(key, values.get(key)!)
          return selected
        }
        const copyKeys = (values: ReadonlySet<TKey>): Set<TKey> =>
          truncate
            ? new Set(values)
            : new Set([...keys].filter((key) => values.has(key)))
        const syncedData =
          truncate || prepareOrder
            ? this.syncedData.fork()
            : new SortedMap<TKey, TOutput>()
        if (!truncate && !prepareOrder)
          for (const key of keys) {
            const row = this.syncedData.get(key)
            if (row !== undefined) syncedData.set(key, row)
          }
        // A replacement compares every prior row. Other batches compare only
        // their written keys. The index preview writes only its row projection.
        // Sync metadata and hydration authority belong to application.
        const draft = Object.assign(Object.create(this), {
          syncedData,
          rowOrigins: copyRows(this.rowOrigins),
          pendingLocalChanges: copyKeys(this.pendingLocalChanges),
          pendingLocalOrigins: copyKeys(this.pendingLocalOrigins),
          optimisticUpserts: copyRows(this.optimisticUpserts),
          optimisticDeletes: copyKeys(this.optimisticDeletes),
          heldOptimisticRows: copyRows(this.heldOptimisticRows),
          preSyncVisibleState: new Map(this.preSyncVisibleState),
          virtualPropsCache: new Map(),
        }) as this
        preview = draft.applySyncRows(
          transactions,
          truncate,
          batchKeys,
          `preview`,
        )
        if (prepareOrder) {
          syncedData.restoreOrder()
          orderedRows = syncedData
        }
      }
      const events = preview
      if (events.length) {
        // A hold can invalidate the row projection without changing what a
        // particular index has to prepare. Its callback already ran.
        const prior = cached?.events
        const unchanged =
          prior?.length === events.length &&
          events.every((event, position) => {
            const old = prior[position]!
            return (
              old.key === event.key &&
              old.type === event.type &&
              sameIndexRow(old.value, event.value) &&
              sameIndexRow(old.previousValue, event.previousValue)
            )
          })
        prepared = this.indexes.prepareUpdates(
          events,
          unchanged ? cached?.indexes : undefined,
          ordinary,
        )
      }
    }
    const usesLegacyIndexes = () =>
      ordinary &&
      prepared !== undefined &&
      prepared.plans.size !== this.indexes.indexes.size
    const plan = {
      isCurrent: () =>
        generation === this.syncRunGeneration &&
        revision === this.optimisticRevision &&
        stateRevision === this.changes.stateRevision &&
        (prepared?.isCurrent() ??
          (preview !== undefined || this.indexes.indexes.size === 0)),
      installIndexes: (events: Array<ChangeMessage<TOutput, TKey>>) => {
        if (usesLegacyIndexes())
          this.indexes.applySyncIndexes(events, prepared!.plans)
        else prepared?.install()
      },
      usesLegacyIndexes,
      orderedRows,
    }
    this.preparedSyncIndexes.set(preparation, {
      transactions,
      plan,
      events: preview,
      indexes: prepared,
    })
    return plan
  }

  /** Stage a facade's internal sync write without draining its queue. */
  stageRelatedSyncApplication(commit: () => unknown, preparation: object) {
    const transaction = this.pendingSyncedTransactions.at(-1)!
    const generation = this.syncRunGeneration
    this.stagedRelatedTransaction = transaction
    commit()

    let plan: PreparedSyncApplication<TKey, TOutput> | undefined
    const transactions = [transaction]
    const batchKeys = this.syncBatchKeys(transactions)
    return {
      refresh: () => {
        if (
          generation !== this.syncRunGeneration ||
          this.willDeferSyncApplication()
        )
          return false
        plan = this.prepareSyncIndexes(
          transactions,
          false,
          batchKeys,
          preparation,
        )
        return (
          generation === this.syncRunGeneration &&
          !this.willDeferSyncApplication()
        )
      },
      isCurrent: () => plan?.isCurrent() === true,
      install: () => {
        this.preparedSyncIndexes.delete(preparation)
        this.stagedRelatedTransaction = undefined
        const { failure } = this.commitNextPendingTransactionBatch(
          plan,
          transactions,
        )
        if (failure) throw failure.error
      },
      discard: (error: unknown = new SyncTransactionAbortedError()) => {
        if (this.stagedRelatedTransaction === transaction)
          this.stagedRelatedTransaction = undefined
        const index = this.pendingSyncedTransactions.indexOf(transaction)
        if (index < 0) return
        this.pendingSyncedTransactions.splice(index, 1)
        this.refreshPendingSyncedProjection()
        transaction.applied.reject(error)
      },
    }
  }

  private applySyncRows(
    committedSyncedTransactions: Array<PendingSyncedTransaction<TOutput, TKey>>,
    hasTruncateSync: boolean,
    { keys: changedKeys, firstSyncOperations }: SyncBatchKeys<TKey, TOutput>,
    mode: `preview` | `apply`,
    orderedRows?: SortedMap<TKey, TOutput>,
  ) {
    const preparing = mode === `preview`
    const deferOrder =
      preparing ||
      committedSyncedTransactions.reduce(
        (count, transaction) => count + transaction.operations.length,
        0,
      ) >= 512
    this.isCommittingSyncTransactions = true

    const previousRowOrigins = this.snapshotRowOriginsForKeys(changedKeys)
    const previousOptimisticUpserts = new Map(this.optimisticUpserts)
    const previousOptimisticDeletes = new Set(this.optimisticDeletes)

    // A reentrant commit can add a key after another key was captured.
    // Preserve those captured rows and complete the batch's before-image.
    const currentVisibleState = new Map(this.preSyncVisibleState)
    for (const key of changedKeys)
      if (!currentVisibleState.has(key))
        currentVisibleState.set(key, this.get(key))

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
          value: this.enrichWithVirtualPropsSnapshot(
            value,
            this.getVirtualPropsSnapshotForState(key),
          ),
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
        if (!orderedRows) this.syncedData.clear()
        if (!preparing) {
          // A wrapping sync's storage read that keeps seed keys replaces
          // rows without truncating the source's authority over them or
          // their metadata. A schema reset on demand truncates all but its
          // kept seeds (decision 20).
          const kept = this.clearTruncatedMetadata(
            this.syncedMetadata,
            transaction,
          )
          if (!transaction.preserveHydrationSeedKeys || kept) {
            for (const keys of [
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
        this.virtualPropsCache.delete(key)

        if (!orderedRows)
          this.writeSyncedRow(this.syncedData, operation, deferOrder)
        if (operation.type === `delete`) {
          if (!preparing) this.syncedMetadata.delete(key)
          this.rowOrigins.delete(key)
        } else {
          this.rowOrigins.set(key, origin)
        }
        // Sync has confirmed the key, so local tracking for it ends. A
        // deferred transaction on the key still holds its settled row.
        this.pendingLocalChanges.delete(key)
        this.pendingLocalOrigins.delete(key)
        if (!this.isDeferredSyncKey(key)) this.heldOptimisticRows.delete(key)
        if (!preparing && !transaction.preserveHydrationSeedKeys?.has(key)) {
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

      if (!preparing) this.applySyncMetadataWrites(transaction, true)
    }
    if (orderedRows)
      this.syncedData.installPrepared(orderedRows, hasTruncateSync)
    else if (!preparing) this.syncedData.restoreOrder()

    // The retained base now includes every removed committed transaction.
    // Rebuild only the projection for still-open transactions.
    if (!preparing) this.refreshPendingSyncedProjection()

    // Maintain optimistic state appropriately
    // Clear optimistic state since sync operations will now provide the authoritative data.
    // Any still-active user transactions will be re-applied below in recompute.
    this.optimisticUpserts.clear()
    this.optimisticDeletes.clear()
    this.pendingLocalChanges.clear()

    // Reset flag and recompute optimistic state for any remaining active transactions
    this.isCommittingSyncTransactions = false

    // A settled row that a deferred transaction still holds stays over the
    // new base. Truncate clears attribution with the old base, not the
    // still-live local requests, so active transactions overlay it too.
    this.overlayHeldAndActive(undefined, preparing)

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
      const withPreviousVirtualProps = (value: TOutput) =>
        enrichRowWithVirtualProps(
          value,
          key,
          this.collection.id,
          () => previousVirtualProps.$hasPendingWrites,
          () => previousVirtualProps.$origin,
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
    if (!preparing) this.size = this.calculateSize()

    return events
  }

  private emitTruncate(
    replay: Array<() => void>,
    applyingTransactions?: Array<PendingSyncedTransaction<TOutput, TKey>>,
  ): void {
    if (this.subsetAcquisitionRevisions || applyingTransactions) {
      const answers = (this.truncateAnswers ??= {
        acquisitionRevision: 0,
      })
      answers.acquisitionRevision = this.subsetAcquisitionRevision
      // Raw listeners see the clear. Queue admission still sees the complete
      // replacement that the drain took out of the queue.
      answers.applyingTransactions = applyingTransactions
    }
    this.truncateReplayStarts = replay
    try {
      this._events.emit(`truncate`, {
        type: `truncate`,
        collection: this.collection,
      })
    } finally {
      this.truncateReplayStarts = undefined
    }
  }

  private clearTruncatedMetadata(
    metadata: Map<TKey, unknown>,
    transaction: PendingSyncedTransaction<TOutput, TKey>,
  ): ReadonlySet<TKey> | undefined {
    const kept = transaction.sourceTruncate
      ? transaction.preserveHydrationSeedKeys
      : undefined
    if (!transaction.preserveHydrationSeedKeys || kept)
      for (const key of metadata.keys())
        if (!kept?.has(key)) metadata.delete(key)
    return kept
  }

  private applySyncMetadataWrites(
    transaction: PendingSyncedTransaction<TOutput, TKey>,
    applied = false,
  ): void {
    for (const [key, metadataWrite] of transaction.rowMetadataWrites) {
      if (
        applied &&
        !(
          transaction.preserveHydrationMetadata?.get(key) ??
          transaction.preserveHydrationSeedKeys?.has(key)
        )
      ) {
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

    for (const [key, metadataWrite] of transaction.collectionMetadataWrites) {
      if (metadataWrite.type === `delete`) {
        this.syncedCollectionMetadata.delete(key)
        continue
      }
      this.syncedCollectionMetadata.set(key, metadataWrite.value)
    }
  }

  private announceOrdinaryTruncates(
    transactions: Array<PendingSyncedTransaction<TOutput, TKey>>,
    generation: number,
    replay: Array<() => void>,
  ): void {
    if (!this._events.hasTruncateListeners()) {
      this.emitTruncate(replay)
      return
    }
    const publishedRows = this.syncedData.swapRows()
    this.rowsBeforeRawTruncate = publishedRows
    const rowMetadata = this.syncedMetadata
    const collectionMetadata = this.syncedCollectionMetadata
    this.syncedMetadata = new Map(rowMetadata)
    this.syncedCollectionMetadata = new Map(collectionMetadata)
    // Core still projects these accepted writes for admission. The raw
    // listener reads applied metadata up to the clear, before replacement.
    this.pendingSyncedTransactions.splice(0, transactions.length)
    this.isCommittingSyncTransactions = true
    for (const transaction of transactions)
      transaction.applicationStarted = true
    try {
      for (const transaction of transactions) {
        if (transaction.truncate) {
          this.clearTruncatedMetadata(this.syncedMetadata, transaction)
          this.emitTruncate(replay, transactions)
          if (this.syncRunGeneration !== generation) break
        }
        for (const operation of transaction.operations)
          if (operation.type === `delete`)
            this.syncedMetadata.delete(operation.key as TKey)
        this.applySyncMetadataWrites(transaction)
      }
    } finally {
      this.isCommittingSyncTransactions = false
      this.rowsBeforeRawTruncate = undefined
      if (this.syncRunGeneration === generation) {
        this.syncedData.swapRows(publishedRows)
        this.syncedMetadata = rowMetadata
        this.syncedCollectionMetadata = collectionMetadata
        this.pendingSyncedTransactions = [
          ...transactions,
          ...this.pendingSyncedTransactions,
        ]
        if (this.truncateAnswers)
          this.truncateAnswers.applyingTransactions = undefined
      } else {
        const aborted = new SyncTransactionAbortedError()
        for (const transaction of transactions)
          transaction.applied.reject(aborted)
      }
    }
  }

  private commitNextPendingTransactionBatch(
    prepared?: PreparedSyncApplication<TKey, TOutput>,
    staged?: Array<PendingSyncedTransaction<TOutput, TKey>>,
  ): {
    processed: boolean
    failure?: { error: unknown }
  } {
    const syncRunGeneration = this.syncRunGeneration
    const hasPersistingTransaction = this.hasPersistingTransaction()

    // Accepted transactions precede every open transaction.
    const committedSyncedTransactions: Array<
      PendingSyncedTransaction<TOutput, TKey>
    > = []
    let hasTruncateSync = false
    let truncateMarksReady = false
    let layoutChanged = false
    let related = false
    for (const t of staged ?? this.pendingSyncedTransactions) {
      if (!t.committed) break
      committedSyncedTransactions.push(t)
      layoutChanged ||= t.layoutChanged
      related ||= t.prepareApplication !== undefined
      if (t.truncate) {
        hasTruncateSync = true
        truncateMarksReady = t.truncateMarkReady !== false
      }
    }

    if (committedSyncedTransactions.length === 0) {
      return { processed: false }
    }

    // A persisting transaction holds sync transactions until it settles. A
    // truncate applies at once, with every committed transaction before it,
    // so later application cannot overwrite newer state.
    const bypassHold = hasTruncateSync && !related
    if (!hasPersistingTransaction || bypassHold) {
      const canApply = () => bypassHold || !this.hasPersistingTransaction()
      if (
        committedSyncedTransactions.some((t) =>
          t.prepareApplication?.isBlocked?.(),
        )
      )
        return { processed: false }
      const batchKeys = this.syncBatchKeys(committedSyncedTransactions)
      let relatedPublications: Array<SyncApplicationPublication> | undefined
      try {
        for (const transaction of committedSyncedTransactions) {
          const prepare = transaction.prepareApplication
          const publication = prepare?.(canApply)
          // Cleanup from a facade callback already retired the queued batch.
          if (this.syncRunGeneration !== syncRunGeneration)
            return { processed: true }
          if (
            prepare &&
            !publication &&
            (!canApply() || prepare.isBlocked?.())
          ) {
            rollbackSyncPublications(relatedPublications)
            return { processed: false }
          }
          if (publication) (relatedPublications ??= []).push(publication)
        }
        const publications = relatedPublications
        if (publications) {
          const refresh = () =>
            publications.every((publication) => publication.refresh())
          do {
            prepared = this.prepareSyncIndexes(
              committedSyncedTransactions,
              hasTruncateSync,
              batchKeys,
            )
            if (this.syncRunGeneration !== syncRunGeneration) {
              rollbackSyncPublications(relatedPublications)
              return { processed: true }
            }
            if (!canApply() || !refresh() || !canApply()) {
              rollbackSyncPublications(relatedPublications)
              return { processed: false }
            }
          } while (!prepared.isCurrent())
          // Facade events stay deferred. If an installer fails, the root
          // must still hold its prior rows when the group crashes.
          for (const publication of publications) publication.install()
        }
      } catch (error) {
        if (this.syncRunGeneration !== syncRunGeneration)
          return { processed: true }
        // Acceptance already succeeded. No root writes have applied and the
        // required related state cannot publish successfully in this run.
        rollbackSyncPublications(relatedPublications)
        const failed = this.pendingSyncedTransactions
        this.pendingSyncedTransactions = []
        this.refreshPendingSyncedProjection()
        for (const transaction of failed) transaction.applied.reject(error)
        this.lifecycle.crash(error)
        throw error
      }
      let rawTruncateReplayStarts: Array<() => void> | undefined
      if (!prepared) {
        try {
          if (hasTruncateSync) {
            rawTruncateReplayStarts = []
            this.announceOrdinaryTruncates(
              committedSyncedTransactions,
              syncRunGeneration,
              rawTruncateReplayStarts,
            )
            if (this.syncRunGeneration !== syncRunGeneration)
              return { processed: true }
          }
          // A raw listener can register a Collection's first built-in index.
          if (this.indexes.hasPrivateSyncIndexes()) {
            do {
              prepared = this.prepareSyncIndexes(
                committedSyncedTransactions,
                hasTruncateSync,
                batchKeys,
                undefined,
                true,
              )
              if (this.syncRunGeneration !== syncRunGeneration)
                return { processed: true }
              // A comparator can start a mutation on the prior public snapshot.
              if (!canApply()) return { processed: false }
            } while (!prepared.isCurrent())
          }
        } catch (error) {
          if (this.syncRunGeneration !== syncRunGeneration)
            return { processed: true }
          this.pendingSyncedTransactions.splice(
            0,
            committedSyncedTransactions.length,
          )
          if (rawTruncateReplayStarts) this.rejectTruncateAnswers({ error })
          this.refreshPendingSyncedProjection()
          this.preSyncVisibleState.clear()
          this.preSyncVirtualState.clear()
          return this.failSyncBatch(committedSyncedTransactions, error)
        }
      }
      // Separate offers can remove and reinsert a key without changing its
      // final row value. Compare order even when neither offer flags a move.
      const checkLayout =
        layoutChanged ||
        (committedSyncedTransactions.length > 1 &&
          batchKeys.reinsertsKey &&
          this.config.compare !== undefined)
      const previousLayout = checkLayout ? [...this.keys()] : undefined
      // Related preparation can accept a later root transaction. Remove
      // only this batch so that the next drain still sees it.
      this.pendingSyncedTransactions.splice(
        0,
        committedSyncedTransactions.length,
      )

      // A receiving adapter can reenter during publication. Once application
      // starts, it must retain the ownership changes attached to this write.
      for (const transaction of committedSyncedTransactions) {
        transaction.applicationStarted = true
      }

      // A truncate listener can register an index before the new rows arrive.
      const restoreIndexedBatch =
        (prepared?.usesLegacyIndexes() ??
        (hasTruncateSync || this.indexes.indexes.size))
          ? this.rememberIndexedSyncBatch(
              batchKeys.keys,
              committedSyncedTransactions,
              hasTruncateSync,
            )
          : undefined

      let events: Array<ChangeMessage<TOutput, TKey>>
      try {
        events = this.applySyncRows(
          committedSyncedTransactions,
          hasTruncateSync,
          batchKeys,
          `apply`,
          prepared?.orderedRows,
        )
      } catch (error) {
        if (hasTruncateSync && (!prepared || rawTruncateReplayStarts))
          this.rejectTruncateAnswers({ error })
        throw error
      }
      const truncateReplayStarts =
        rawTruncateReplayStarts ?? (hasTruncateSync ? [] : undefined)

      let indexFailure: { error: unknown } | undefined
      try {
        if (prepared) prepared.installIndexes(events)
        else if (events.length > 0) this.indexes.applySyncIndexes(events)
      } catch (error) {
        indexFailure = { error }
      }
      if (hasTruncateSync && (!prepared || rawTruncateReplayStarts))
        this.rejectTruncateAnswers(indexFailure)
      // Index callbacks can run cleanup before subscribers see this batch.
      // The in-flight transactions are already outside the cleanup queue.
      if (this.syncRunGeneration !== syncRunGeneration) {
        const aborted = new SyncTransactionAbortedError()
        for (const transaction of committedSyncedTransactions)
          transaction.applied.reject(aborted)
        return { processed: true }
      }
      if (indexFailure) {
        try {
          restoreIndexedBatch?.()
        } catch {
          // A separate restoration fault cannot replace this index error
          // or prevent the related Collections from rolling back.
        }
        rollbackSyncPublications(relatedPublications)
        return this.failSyncBatch(
          committedSyncedTransactions,
          indexFailure.error,
          syncRunGeneration,
        )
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
          [...this.keys()].some(
            (key, index) => !areSameValueZeroEqual(key, previousLayout[index]),
          ))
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
      const publish = () => {
        if (relatedPublications)
          for (const publication of relatedPublications)
            capture(publication.ready)
        if (prepared && truncateReplayStarts && !rawTruncateReplayStarts) {
          for (const transaction of committedSyncedTransactions)
            if (transaction.truncate)
              capture(() => this.emitTruncate(truncateReplayStarts))
          this.rejectTruncateAnswers()
        }
        if (truncateReplayStarts) {
          for (const start of truncateReplayStarts) {
            if (this.syncRunGeneration !== syncRunGeneration) break
            capture(start)
          }
        }
        if (truncateMarksReady && this.lifecycle.status !== `ready`)
          capture(() => this.lifecycle.markReady(emit))
        if (!emitted) emit()
        if (relatedPublications)
          for (const publication of relatedPublications)
            capture(publication.publish)
        // A replacement that applies completes a reload of a ready Collection.
        if (hasTruncateSync && this.lifecycle.status === `ready`)
          capture(() => this.lifecycle.completeReload())
      }
      if (relatedPublications) capture(() => withPublicationContext(publish))
      else publish()

      if (this.syncRunGeneration === syncRunGeneration) {
        this.preSyncVisibleState.clear()
        this.preSyncVirtualState.clear()
        this.hasReceivedFirstCommit = true
      }

      for (const transaction of committedSyncedTransactions) {
        transaction.appliedSuccessfully = true
        transaction.applied.resolve()
      }
      return { processed: true, failure }
    }

    return { processed: false }
  }

  private failSyncBatch(
    transactions: Array<PendingSyncedTransaction<TOutput, TKey>>,
    error: unknown,
    generation = this.syncRunGeneration,
  ): { processed: true; failure: { error: unknown } } {
    for (const transaction of transactions) transaction.applied.reject(error)
    if (this.syncRunGeneration === generation) {
      try {
        this.lifecycle.crash(error)
      } catch {
        // Crash observers cannot replace the originating failure.
      }
    }
    return { processed: true, failure: { error } }
  }

  /**
   * Abandons the open last sync transaction before acceptance. No other
   * transaction can depend on the one canceled.
   */
  public cancelPendingSyncedTransaction(
    transaction: PendingSyncedTransaction<TOutput, TKey>,
    reason: unknown = new SyncTransactionAbortedError(),
  ): void {
    this.removeOpenSyncTransaction(transaction)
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
        this.preSyncVisibleState.delete(key)
        this.preSyncVirtualState.delete(key)
      }
    }

    if (this.pendingSyncedTransactions.length === 0) {
      this.preSyncVisibleState.clear()
      this.preSyncVirtualState.clear()
      this.changes.emitEvents([], true)
    } else {
      // Recompute after removing the canceled keys so optimistic cleanup is
      // no longer suppressed by a sync transaction that will never publish.
      this.recomputeOptimisticState(false)
    }
  }

  private removeOpenSyncTransaction(
    transaction: PendingSyncedTransaction<TOutput, TKey>,
  ): void {
    if (
      transaction.committed ||
      this.pendingSyncedTransactions.at(-1) !== transaction
    )
      throw new SyncQueueInvariantError(
        `only the open last sync transaction can be canceled`,
      )
    this.pendingSyncedTransactions.pop()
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
    let canBatch = false
    if (!this.stagedRelatedTransaction) {
      for (const transaction of this.pendingSyncedTransactions) {
        if (!transaction.committed) break
        const related = transaction.prepareApplication
        if ((hasPersistingTransaction && related) || related?.isBlocked?.()) {
          canBatch = false
          break
        }
        canBatch ||= !hasPersistingTransaction || transaction.truncate === true
      }
    }
    this.changes.shouldBatchEvents = canBatch

    // CRITICAL: Capture visible state BEFORE clearing optimistic state
    if (this.changes.shouldBatchEvents) this.capturePreSyncVisibleState()

    this.recomputeOptimisticState(false)
    this.notifySyncApplicationReady()
  }

  /**
   * Clean up the collection by stopping sync and clearing data
   * This can be called manually or automatically by garbage collection
   */
  public cleanup(): void {
    this.syncRunGeneration++
    this.rejectTruncateAnswers()
    this.syncApplicationWaiters = undefined
    this.stagedRelatedTransaction = undefined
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
    this.hasReceivedFirstCommit = false
  }
}
