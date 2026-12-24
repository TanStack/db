import {
  NoPendingSyncTransactionCommitError,
  NoPendingSyncTransactionWriteError,
  SYNC_PERSISTENCE_PROTOCOL,
  SYNC_PERSISTENCE_VERSION,
  SYNC_SOURCE_POSITION_CHANGED,
  SyncTransactionAbortedError,
  collectionOptionsClaim,
  compileSingleRowExpression,
  deepEquals,
  equalPersistedSnapshotValues,
  getLoadSubsetDemandKey,
  loadSubsetsAfterTruncate,
  reportUncaught,
  safeRandomUUID,
  syncWriteNamesWholeRow,
  toBooleanPredicate,
  whenSyncAccepted,
  withAcceptedReceipt,
  withCollectionConfigFactory,
} from '@tanstack/db'
import {
  DuplicateRemoteSubsetOwnerError,
  IndeterminateCommitError,
  InvalidPersistedCollectionConfigError,
  InvalidPersistedCollectionCoordinatorError,
  InvalidPersistedStorageKeyEncodingError,
  InvalidPersistedStorageKeyError,
  InvalidPersistenceAdapterError,
  InvalidSyncConfigError,
  PersistedCollectionDurabilityError,
  toPersistedCollectionDurabilityError,
} from './errors'
import { serializeSQLiteBigInt, serializeSQLiteTemporal } from './sqlite-value'
import {
  toProcessLocalLoadSubsetOptions,
  toTransportedLoadSubsetOptions,
  validateRemoteSubsetOptions,
} from './remote-subset-wire'
import {
  reportRemoteSubsetOwnerError,
  unloadRemoteSubsetOwner,
} from './remote-subset-owner'
import type { TransportedLoadSubsetOptions } from './remote-subset-wire'
import type { RemoteSubsetOwner } from './remote-subset-owner'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import type {
  ChangeMessageOrDeleteKeyMessage,
  Collection,
  CollectionConfig,
  CollectionIndexMetadata,
  DeleteMutationFnParams,
  InferSchemaOutput,
  InsertMutationFnParams,
  LoadSubsetFn,
  LoadSubsetOptions,
  PendingMutation,
  SyncAppliedReceipt,
  SyncConfig,
  SyncConfigRes,
  SyncMetadataApi,
  SyncPersistenceCapabilityV1,
  SyncPersistenceKeySetEvidence,
  SyncPersistenceScanOptions,
  SyncPersistenceSourcePrefix,
  UpdateMutationFnParams,
  UtilsRecord,
} from '@tanstack/db'

export type PersistedMutationEnvelope =
  | {
      mutationId: string
      type: `insert`
      key: string | number
      value: Record<string, unknown>
      /** Persisted row metadata, not optimistic-transaction metadata. */
      metadata?: unknown
      /** Whether this envelope replaces or deletes the persisted row metadata. */
      metadataChanged?: boolean
    }
  | {
      mutationId: string
      type: `update`
      key: string | number
      value: Record<string, unknown>
      /** Persisted row metadata, not optimistic-transaction metadata. */
      metadata?: unknown
      /** Whether this envelope replaces or deletes the persisted row metadata. */
      metadataChanged?: boolean
    }
  | {
      mutationId: string
      type: `delete`
      key: string | number
      value: Record<string, unknown>
    }

export type ProtocolEnvelope<TPayload> = {
  v: 1
  dbName: string
  collectionId: string
  senderId: string
  ts: number
  payload: TPayload
}

export type LeaderHeartbeat = {
  type: `leader:heartbeat`
  term: number
  leaderId: string
  latestSeq: number
  latestRowVersion: number
}

type FullReloadInvalidation = {
  requiresFullReload: true
  reconciliationReload?: true
}

type TargetedTxInvalidation = {
  changedRows: Array<{
    key: string | number
    value: Record<string, unknown>
  }>
  deletedKeys: Array<string | number>
  rowMetadataMutations?: Array<PersistedRowMetadataMutation>
  collectionMetadataMutations?: Array<PersistedCollectionMetadataMutation>
}

export type TxCommitted = {
  type: `tx:committed`
  term: number
  seq: number
  txId: string
  latestRowVersion: number
} & (
  | FullReloadInvalidation
  | (TargetedTxInvalidation & { requiresFullReload: false })
)

export type EnsureRemoteSubsetRequest = {
  type: `rpc:ensureRemoteSubset:req`
  rpcId: string
  acquisitionId: string
  options: TransportedLoadSubsetOptions
}

export type EnsureRemoteSubsetResponse =
  | {
      type: `rpc:ensureRemoteSubset:res`
      rpcId: string
      ok: true
      leaderId: string
    }
  | {
      type: `rpc:ensureRemoteSubset:res`
      rpcId: string
      ok: false
      error: string
      retryable?: true
    }

export type ReleaseRemoteSubsetRequest = {
  type: `rpc:releaseRemoteSubset:req`
  rpcId: string
  acquisitionId: string
}

export type ReleaseRemoteSubsetResponse =
  | {
      type: `rpc:releaseRemoteSubset:res`
      rpcId: string
      ok: true
    }
  | {
      type: `rpc:releaseRemoteSubset:res`
      rpcId: string
      ok: false
      error: string
    }

export type ApplyLocalMutationsRequest = {
  type: `rpc:applyLocalMutations:req`
  rpcId: string
  envelopeId: string
  mutations: Array<PersistedMutationEnvelope>
}

export type ApplyLocalMutationsResponse =
  | {
      type: `rpc:applyLocalMutations:res`
      rpcId: string
      ok: true
      term: number
      seq: number
      latestRowVersion: number
      acceptedMutationIds: Array<string>
    }
  | {
      type: `rpc:applyLocalMutations:res`
      rpcId: string
      ok: false
      code: `NOT_LEADER` | `VALIDATION_ERROR` | `CONFLICT` | `TIMEOUT`
      error: string
    }
  | {
      type: `rpc:applyLocalMutations:res`
      rpcId: string
      ok: false
      code: `PERSISTENCE_ERROR`
      error: string
      sourceCode?: string | number
      path?: string | ReadonlyArray<string | number>
    }

export type ApplyCommittedTxRequest = {
  type: `rpc:applyCommittedTx:req`
  rpcId: string
  envelopeId: string
  tx: PersistedTx
}

export type ApplyCommittedTxResponse =
  | {
      type: `rpc:applyCommittedTx:res`
      rpcId: string
      ok: true
      term: number
      seq: number
      latestRowVersion: number
    }
  | {
      type: `rpc:applyCommittedTx:res`
      rpcId: string
      ok: false
      code: `NOT_LEADER` | `CONFLICT` | `TIMEOUT`
      error: string
    }
  | {
      type: `rpc:applyCommittedTx:res`
      rpcId: string
      ok: false
      code: `PERSISTENCE_ERROR`
      error: string
      sourceCode?: string | number
      path?: string | ReadonlyArray<string | number>
    }

/** The durable version read before a source transaction enters coordination. */
export type CommittedTxAnchor = {
  latestRowVersion: number
  resetEpoch: number
}

export type ReconcileCommittedTxResponse =
  | {
      type: `rpc:reconcileCommittedTx:res`
      rpcId: string
      ok: true
      alreadyApplied: boolean
      committed: { term: number; seq: number; rowVersion: number }
    }
  | {
      type: `rpc:reconcileCommittedTx:res`
      rpcId: string
      ok: false
      code: `NOT_LEADER` | `UNDETERMINED` | `PERSISTENCE_ERROR`
      error: string
      sourceCode?: string | number
      path?: string | ReadonlyArray<string | number>
    }

export type ReconciledCommittedTx =
  | {
      kind: `already-applied` | `applied-now`
      committed: { term: number; seq: number; rowVersion: number }
      latestRowVersion: number
    }
  | { kind: `unknown` }

export type PullSinceRequest = {
  type: `rpc:pullSince:req`
  rpcId: string
  fromRowVersion: number
}

export type PullSinceResponse =
  | {
      type: `rpc:pullSince:res`
      rpcId: string
      ok: true
      latestTerm: number
      latestSeq: number
      latestRowVersion: number
      requiresFullReload: true
    }
  | {
      type: `rpc:pullSince:res`
      rpcId: string
      ok: true
      latestTerm: number
      latestSeq: number
      latestRowVersion: number
      requiresFullReload: false
      changedKeys: Array<string | number>
      deletedKeys: Array<string | number>
      deltas?: Array<
        ReplayableTxDelta<Record<string, unknown>, string | number>
      >
    }
  | {
      type: `rpc:pullSince:res`
      rpcId: string
      ok: false
      error: string
    }

export type CollectionReset = {
  type: `collection:reset`
  schemaVersion: number
  resetEpoch: number
}

export interface PersistedIndexSpec {
  readonly expressionSql: ReadonlyArray<string>
  readonly whereSql?: string
  readonly metadata?: Readonly<Record<string, unknown>>
}

export type PersistedRowMetadataMutation<
  TKey extends string | number = string | number,
> = { type: `set`; key: TKey; value: unknown } | { type: `delete`; key: TKey }

export type PersistedCollectionMetadataMutation =
  { type: `set`; key: string; value: unknown } | { type: `delete`; key: string }

export type ReplayableTxDelta<
  T extends Record<string, unknown> = Record<string, unknown>,
  TKey extends string | number = string | number,
> = {
  txId: string
  latestRowVersion: number
  sourceProgress?: PersistedTx[`sourceProgress`]
  changedRows: Array<{ key: TKey; value: T }>
  deletedKeys: Array<TKey>
  rowMetadataMutations: Array<PersistedRowMetadataMutation<TKey>>
  collectionMetadataMutations: Array<PersistedCollectionMetadataMutation>
}

export type PersistedScannedRow<
  T extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> = {
  key: TKey
  value: T
  metadata?: unknown
}

export type PersistedRowScanOptions = SyncPersistenceScanOptions

export type PersistedKeySetEvidence = SyncPersistenceKeySetEvidence

export type PersistedCacheGenerationClaim = {
  storageCollectionId: string
  claimId: string
  /** Present when the adapter expires dormant claims. */
  expiresAtMs?: number
}

/** An eager Collection name or a claim-bound persisted cache generation. */
export type PersistedStorageTarget =
  | { kind: `eager`; collectionId: string }
  | {
      kind: `managed`
      storageCollectionId: string
      claimId: string
    }

export function eagerStorageTarget(
  collectionId: string,
): PersistedStorageTarget {
  return { kind: `eager`, collectionId }
}

export function managedStorageTarget(
  storageCollectionId: string,
  claimId: string,
): PersistedStorageTarget {
  return { kind: `managed`, storageCollectionId, claimId }
}

export function resolvePersistedStorageTarget(
  target: PersistedStorageTarget,
  legacyClaimId?: string,
): { collectionId: string; claimId?: string } {
  const input: unknown = target
  if (typeof input !== `object` || input === null) {
    throw new InvalidPersistedCollectionConfigError(
      `SQLite persistence requires an explicit eager or managed storage target`,
    )
  }
  const fields = input as Record<string, unknown>
  if (fields.kind === `eager`) {
    if (
      typeof fields.collectionId !== `string` ||
      fields.collectionId.trim().length === 0
    ) {
      throw new InvalidPersistedCollectionConfigError(
        `An eager storage target requires a nonempty collectionId`,
      )
    }
    if (
      legacyClaimId !== undefined ||
      `claimId` in fields ||
      `storageCollectionId` in fields
    ) {
      throw new InvalidPersistedCollectionConfigError(
        `An eager storage target cannot carry a persisted cache claim`,
      )
    }
    return { collectionId: fields.collectionId }
  }
  if (fields.kind !== `managed`) {
    throw new InvalidPersistedCollectionConfigError(
      `Unknown SQLite persistence storage target kind`,
    )
  }
  if (
    typeof fields.storageCollectionId !== `string` ||
    fields.storageCollectionId.trim().length === 0 ||
    typeof fields.claimId !== `string` ||
    fields.claimId.trim().length === 0
  ) {
    throw new InvalidPersistedCollectionConfigError(
      `A managed storage target requires a storageCollectionId and persisted cache claim`,
    )
  }
  if (`collectionId` in fields) {
    throw new InvalidPersistedCollectionConfigError(
      `A managed storage target cannot carry an eager collectionId`,
    )
  }
  if (legacyClaimId !== undefined && legacyClaimId !== fields.claimId) {
    throw new InvalidPersistedCollectionConfigError(
      `The persisted cache claim does not match its storage target`,
    )
  }
  return {
    collectionId: fields.storageCollectionId,
    claimId: fields.claimId,
  }
}

type PersistedResumeGeneration = {
  latestTerm: number
  latestSeq: number
  latestRowVersion: number
  resetEpoch: number
}

export type PersistencePullSinceResult =
  | {
      latestRowVersion: number
      requiresFullReload: true
    }
  | {
      latestRowVersion: number
      requiresFullReload: false
      changedKeys: Array<string | number>
      deletedKeys: Array<string | number>
      deltas?: Array<
        ReplayableTxDelta<Record<string, unknown>, string | number>
      >
    }

export type PersistedTx<
  T extends object = Record<string, unknown>,
  TKey extends string | number = string | number,
> = {
  txId: string
  term: number
  seq: number
  rowVersion: number
  /** Claim authorizing this transaction's persisted cache generation. */
  cacheGenerationClaimId?: string
  /**
   * The schema of the originating Collection's adapter. The writing adapter
   * refuses it when storage holds another schema, so a stale descriptor
   * cannot write through a newer schema's adapter.
   */
  schemaVersion?: number
  truncate?: boolean
  sourceProgress?: {
    key: string
    previous: string | undefined
    guard?: boolean
    /**
     * A stored row merges a `DbClient` seed's fields that the source did not
     * write (decision 17), so this position cannot certify the provider's
     * complete materialization.
     */
    seedMerged?: true
  }
  mutations: Array<
    | {
        type: `insert`
        key: TKey
        value: T
        metadata?: unknown
        metadataChanged?: boolean
      }
    | {
        type: `update`
        key: TKey
        value: T
        metadata?: unknown
        metadataChanged?: boolean
      }
    | { type: `delete`; key: TKey; value: T }
  >
  rowMetadataMutations?: Array<PersistedRowMetadataMutation<TKey>>
  collectionMetadataMutations?: Array<PersistedCollectionMetadataMutation>
}

/**
 * Opaque identity shared by every adapter over the same physical SQLite driver.
 * The core adapter uses it to serialize non-preemptible logical operations
 * while alternating one regular operation between queued hydrations.
 *
 * Delegating drivers must forward this property before they are passed to a
 * SQLite persistence adapter. A driver may also brand each returned Promise
 * with the same key for late capability discovery, but a wrapper must return
 * that exact Promise: discovering the key after a call cannot retroactively
 * schedule the wrapper's first logical operation.
 */
export const SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY = Symbol.for(
  `tanstack-db.sqlite-driver-supports-shared-logical-scheduling`,
)

export interface PersistenceAdapter {
  /** The schema this adapter's descriptor writes; see PersistedTx.schemaVersion. */
  readonly schemaVersion?: number
  /** A row as storage returns it after storing it, without reading it. */
  readonly durableRowShape?: <TRow>(row: TRow) => TRow
  /** Implements PersistedTx.sourceProgress under the durable writer lock. */
  readonly supportsSourceProgress?: boolean
  readonly supportsSourceProgressAdmission?: boolean
  hasAppliedSourcePrefix?: (
    target: PersistedStorageTarget,
    prefix: SyncPersistenceSourcePrefix,
  ) => Promise<boolean>
  loadSubset: (
    target: PersistedStorageTarget,
    options: LoadSubsetOptions,
    ctx?: {
      requiredIndexSignatures?: ReadonlyArray<string>
      cacheGenerationClaimId?: string
    },
  ) => Promise<
    Array<{
      key: string | number
      value: Record<string, unknown>
      metadata?: unknown
    }>
  >
  loadResumeSnapshot: (
    target: PersistedStorageTarget,
    ctx?: {
      requiredIndexSignatures?: ReadonlyArray<string>
      includeRows?: boolean
      /** Optional materialization hint; adapters may return additional rows. */
      rowKeys?: ReadonlyArray<string | number>
      cacheGenerationClaimId?: string
    },
  ) => Promise<{
    rows: Array<{
      key: string | number
      value: Record<string, unknown>
      metadata?: unknown
    }>
    keySet?: PersistedKeySetEvidence
    sourceProgressCompatible?: boolean
    collectionMetadata: Array<{ key: string; value: unknown }>
    latestTerm: number
    latestSeq: number
    latestRowVersion: number
    resetEpoch: number
  }>
  /** Read demanded subsets and retained keys at one durable position. */
  loadSubsetsSnapshot?: (
    target: PersistedStorageTarget,
    options: {
      subsets: ReadonlyArray<LoadSubsetOptions>
      rowKeys: ReadonlyArray<string | number>
      requiredIndexSignatures?: ReadonlyArray<string>
      cacheGenerationClaimId?: string
    },
  ) => ReturnType<HydrationPersistenceAdapter[`loadResumeSnapshot`]>
  applyCommittedTx: (
    target: PersistedStorageTarget,
    tx: PersistedTx,
  ) => Promise<void>
  claimCacheGeneration?: (
    collectionId: string,
  ) => Promise<PersistedCacheGenerationClaim>
  rotateCacheGeneration?: (
    collectionId: string,
    claimId: string,
    resetMetadata?: { key: string; value: unknown },
    expectedStorageCollectionId?: string,
  ) => Promise<PersistedCacheGenerationClaim>
  releaseCacheGenerationClaim?: (claimId: string) => Promise<void>
  renewCacheGenerationClaim?: (
    storageCollectionId: string,
    claimId: string,
  ) => Promise<number | undefined>
  getCacheGenerationNow?: () => number
  /** Atomically certify or apply one source transaction after a lost response. */
  reconcileCommittedTx?: (
    target: PersistedStorageTarget,
    tx: PersistedTx,
    anchor: CommittedTxAnchor,
  ) => Promise<ReconciledCommittedTx>
  loadCollectionMetadata?: (
    target: PersistedStorageTarget,
    ctx?: { cacheGenerationClaimId?: string },
  ) => Promise<Array<{ key: string; value: unknown }>>
  scanRows?: (
    target: PersistedStorageTarget,
    options?: PersistedRowScanOptions,
    ctx?: { cacheGenerationClaimId?: string },
  ) => Promise<Array<PersistedScannedRow>>
  ensureIndex: (
    target: PersistedStorageTarget,
    signature: string,
    spec: PersistedIndexSpec,
    ctx?: { cacheGenerationClaimId?: string },
  ) => Promise<void>
  markIndexRemoved?: (
    target: PersistedStorageTarget,
    signature: string,
    ctx?: { cacheGenerationClaimId?: string },
  ) => Promise<void>
  getStreamPosition?: (
    target: PersistedStorageTarget,
    ctx?: { cacheGenerationClaimId?: string },
  ) => Promise<{
    latestTerm: number
    latestSeq: number
    latestRowVersion: number
  }>
  /** Reserve a new durable election term before announcing Browser leadership. */
  reserveLeadershipTerm?: (
    target: PersistedStorageTarget,
    observedTerm: number,
    ctx?: { cacheGenerationClaimId?: string },
  ) => Promise<{
    latestTerm: number
    latestSeq: number
    latestRowVersion: number
  }>
  /**
   * Runs one complete logical hydrate as a non-preemptible scheduler unit.
   * The callback must use the supplied unscheduled adapter for all nested
   * persistence work and must not retain it after the callback settles.
   */
  runInHydrationScope?: <T>(
    task: (adapter: HydrationPersistenceAdapter) => Promise<T>,
  ) => Promise<T>
  /** Schedule one regular operation before it acquires external writer locks. */
  runInRegularScope?: RegularScope
  /** Whether hydration scopes currently enter a shared driver scheduler. */
  isHydrationScopeScheduled?: () => boolean
}

/**
 * Regular work on a shared driver scheduler. A scheduler that admits regular
 * work also orders it against hydrates, so the barrier is part of the same
 * capability rather than a separate optional member.
 */
export type RegularScope = (<T>(
  task: (adapter: HydrationPersistenceAdapter) => Promise<T>,
) => Promise<T>) & {
  /**
   * Resolves after every operation, in either lane, queued or running at the
   * call settles. It never rejects, takes no scheduler turn, and does not
   * count as a lane completion.
   */
  afterQueuedWork: () => Promise<void>
}

export type HydrationPersistenceAdapter = PersistenceAdapter & {
  pullSince?: (
    target: PersistedStorageTarget,
    fromRowVersion: number,
    ctx?: { cacheGenerationClaimId?: string },
  ) => Promise<PersistencePullSinceResult>
}

export type { RemoteSubsetOwner } from './remote-subset-owner'

type SingleProcessRemoteSubsetAcquisition = {
  owner: RemoteSubsetOwner
  options: TransportedLoadSubsetOptions
  load: Promise<void>
}

export interface SQLiteDriver {
  readonly [SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY]?: object
  /** Host-specific limit on bound parameters in one query, when lower than SQLite's. */
  readonly maxBoundParameters?: number
  exec: (sql: string) => Promise<void>
  query: <T>(
    sql: string,
    params?: ReadonlyArray<unknown>,
  ) => Promise<ReadonlyArray<T>>
  run: (sql: string, params?: ReadonlyArray<unknown>) => Promise<void>
  transaction: <T>(
    fn: (transactionDriver: SQLiteDriver) => Promise<T>,
  ) => Promise<T>
  transactionWithDriver?: <T>(
    fn: (transactionDriver: SQLiteDriver) => Promise<T>,
  ) => Promise<T>
}

/**
 * Forwards a driver's shared logical scheduling identity to a transparent
 * delegating driver before the wrapper is used by a persistence adapter.
 */
export function forwardSQLiteDriverSharedLogicalScheduling<
  TDriver extends SQLiteDriver,
>(source: SQLiteDriver, wrapper: TDriver): TDriver {
  const key = source[SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY]
  if (key) {
    Object.defineProperty(
      wrapper,
      SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY,
      { value: key },
    )
  }
  return wrapper
}

export interface PersistedCollectionCoordinator {
  getNodeId: () => string
  setAdapterForCollection?: (
    collectionId: string,
    adapter: PersistenceAdapter,
    cacheGenerationClaimId?: string,
  ) => void
  subscribe: (
    collectionId: string,
    onMessage: (message: ProtocolEnvelope<unknown>) => void,
  ) => () => void
  publish: (collectionId: string, message: ProtocolEnvelope<unknown>) => void
  isLeader: (collectionId: string) => boolean
  ensureLeadership: (collectionId: string) => Promise<void>
  requestEnsureRemoteSubset: (
    collectionId: string,
    options: LoadSubsetOptions,
  ) => Promise<void>
  requestReleaseRemoteSubset: (
    collectionId: string,
    options: LoadSubsetOptions,
  ) => Promise<void>
  registerRemoteSubsetOwner: (
    collectionId: string,
    owner: RemoteSubsetOwner,
  ) => () => void
  /**
   * Requests leader-side index creation. The scoped adapter is leader-local
   * and is never serialized to a follower. `localEnsureCompleted` lets the
   * built-in leader avoid repeating successful local work.
   */
  requestEnsurePersistedIndex: (
    collectionId: string,
    signature: string,
    spec: PersistedIndexSpec,
    scopedAdapter?: HydrationPersistenceAdapter,
    localEnsureCompleted?: boolean,
    cacheGenerationClaimId?: string,
  ) => Promise<void>
  /**
   * `schemaVersion` names the originating Collection's adapter schema; the
   * writer refuses the mutations when storage holds another schema.
   */
  requestApplyLocalMutations?: (
    collectionId: string,
    mutations: Array<PersistedMutationEnvelope>,
    cacheGenerationClaimId?: string,
    schemaVersion?: number,
  ) => Promise<ApplyLocalMutationsResponse>
  /**
   * Applies a committed transaction through the supplied adapter when present.
   * Wrappers must forward this leader-local loan: scheduling it again can wait
   * on the hydration that is awaiting this call. Never serialize or retain the
   * loan after the call; ordinary work uses the registered collection adapter.
   */
  requestApplyCommittedTx: (
    collectionId: string,
    tx: PersistedTx,
    scopedAdapter?: HydrationPersistenceAdapter,
  ) => Promise<ApplyCommittedTxResponse>
  /** Available only when the elected adapter can certify the durable outcome. */
  reconcileCommittedTx?: (
    collectionId: string,
    tx: PersistedTx,
    anchor: CommittedTxAnchor,
    scopedAdapter?: HydrationPersistenceAdapter,
  ) => Promise<ReconcileCommittedTxResponse>
  /** The scoped adapter is leader-local and is never serialized to a follower. */
  pullSince?: (
    collectionId: string,
    fromRowVersion: number,
    scopedAdapter?: HydrationPersistenceAdapter,
    cacheGenerationClaimId?: string,
  ) => Promise<PullSinceResponse>
}

export interface PersistedCollectionPersistence {
  adapter: PersistenceAdapter
  coordinator?: PersistedCollectionCoordinator
  resolvePersistenceForCollection?: (options: {
    collectionId: string
    mode: PersistedCollectionMode
    schemaVersion?: number
  }) => PersistedCollectionPersistence
  resolvePersistenceForMode?: (
    mode: PersistedCollectionMode,
  ) => PersistedCollectionPersistence
}

type PersistedResolvedPersistence = PersistedCollectionPersistence & {
  coordinator: PersistedCollectionCoordinator
}

export type PersistedCollectionLeadershipState = {
  nodeId: string
  isLeader: boolean
}

/** Local persistence owns these names; caller utility collisions throw. */
export interface PersistedCollectionUtils extends UtilsRecord {
  acceptMutations: (transaction: {
    mutations: Array<PendingMutation<Record<string, unknown>>>
  }) => Promise<void> | void
  getLeadershipState?: () => PersistedCollectionLeadershipState
  /** Hydrate once without acquiring a new ongoing subset lease. */
  forceReloadSubset?: (options: LoadSubsetOptions) => Promise<void> | void
}

/** The local-restore boundary of one persisted Collection's sync run. */
type PersistedReadinessSnapshot =
  | { status: `loading`; error?: never }
  | { status: `ready`; error?: never }
  | { status: `error`; error: unknown }

/**
 * Tracks the local restore for network-first initial rendering. The
 * wrapper's sync function reads it to open the Collection from restored rows.
 */
class PersistedReadinessTracker {
  private snapshot: PersistedReadinessSnapshot = { status: `loading` }
  private readonly listeners = new Set<() => void>()

  constructor(
    readonly networkTimeoutMs: number,
    readonly onDemand: boolean,
  ) {}

  getSnapshot = (): PersistedReadinessSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  set(snapshot: PersistedReadinessSnapshot): void {
    if (
      this.snapshot.status === snapshot.status &&
      this.snapshot.error === snapshot.error
    ) {
      return
    }
    this.snapshot = snapshot
    for (const listener of this.listeners) listener()
  }
}

export type PersistedInitialRenderOptions = {
  strategy: `network-first`
  /** Time to prefer network before restored rows may render; defaults to 3s. */
  networkTimeoutMs?: number
}

const DEFAULT_NETWORK_TIMEOUT_MS = 3_000
// Persisted demand coverage: a load of this exact demand key reached applied
// settlement with its rows durably committed in this cache generation.
const DEMAND_COVERAGE_PREFIX = `persisted:coverage:`
const demandCoverageKey = (options: LoadSubsetOptions): string =>
  `${DEMAND_COVERAGE_PREFIX}${getLoadSubsetDemandKey(options)}`
// A window covers exactly the rows it held (maintainer decision,
// 2026-10-26), so its coverage also records their keys, in any order.
const windowKeys = (
  options: LoadSubsetOptions,
  rows: ReadonlyArray<{ key: string | number }>,
): string | undefined =>
  options.limit === undefined
    ? undefined
    : JSON.stringify(rows.map(({ key }) => key).sort())
const CACHE_CLAIM_RENEW_WINDOW_MS = 60_000
const MAX_TIMER_TIMEOUT_MS = 2_147_483_647

function getNetworkTimeoutMs(
  initialRender: PersistedInitialRenderOptions | undefined,
): number | undefined {
  if (initialRender === undefined) return undefined
  const strategy = (initialRender as { strategy: unknown }).strategy
  if (strategy !== `network-first`) {
    throw new InvalidPersistedCollectionConfigError(
      `initialRender.strategy must be "network-first"`,
    )
  }
  const timeoutMs = initialRender.networkTimeoutMs ?? DEFAULT_NETWORK_TIMEOUT_MS
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs < 0 ||
    timeoutMs > MAX_TIMER_TIMEOUT_MS
  ) {
    throw new InvalidPersistedCollectionConfigError(
      `initialRender.networkTimeoutMs must be between 0 and ${MAX_TIMER_TIMEOUT_MS}`,
    )
  }
  return timeoutMs
}

export type PersistedSyncWrappedOptions<
  T extends object,
  TKey extends string | number,
  TSchema extends StandardSchemaV1 = never,
  TUtils extends UtilsRecord = UtilsRecord,
> = CollectionConfig<T, TKey, TSchema, TUtils> & {
  sync: SyncConfig<T, TKey>
  persistence: PersistedCollectionPersistence
  schemaVersion?: number
  /** Opt into network-first rendering with a persisted fallback. */
  initialRender?: PersistedInitialRenderOptions
}

export type PersistedLocalOnlyOptions<
  T extends object,
  TKey extends string | number,
  TSchema extends StandardSchemaV1 = never,
  TUtils extends UtilsRecord = UtilsRecord,
> = Omit<CollectionConfig<T, TKey, TSchema, TUtils>, `sync`> & {
  persistence: PersistedCollectionPersistence
  schemaVersion?: number
  /** Opt into network-first rendering with a persisted fallback. */
  initialRender?: PersistedInitialRenderOptions
}

type PersistedSyncOptionsResult<
  T extends object,
  TKey extends string | number,
  TSchema extends StandardSchemaV1,
  TUtils extends UtilsRecord,
> = CollectionConfig<T, TKey, TSchema, TUtils> & {
  persistence: PersistedResolvedPersistence
}

type PersistedLocalOnlyOptionsResult<
  T extends object,
  TKey extends string | number,
  TSchema extends StandardSchemaV1,
  TUtils extends UtilsRecord,
> = CollectionConfig<T, TKey, TSchema, TUtils & PersistedCollectionUtils> & {
  id: string
  persistence: PersistedResolvedPersistence
  utils: TUtils & PersistedCollectionUtils
}

const REQUIRED_COORDINATOR_METHODS: ReadonlyArray<
  keyof Pick<
    PersistedCollectionCoordinator,
    | `getNodeId`
    | `subscribe`
    | `publish`
    | `isLeader`
    | `ensureLeadership`
    | `requestEnsureRemoteSubset`
    | `requestReleaseRemoteSubset`
    | `registerRemoteSubsetOwner`
    | `requestEnsurePersistedIndex`
    | `requestApplyCommittedTx`
  >
> = [
  `getNodeId`,
  `subscribe`,
  `publish`,
  `isLeader`,
  `ensureLeadership`,
  `requestEnsureRemoteSubset`,
  `requestReleaseRemoteSubset`,
  `registerRemoteSubsetOwner`,
  `requestEnsurePersistedIndex`,
  `requestApplyCommittedTx`,
]

const REQUIRED_ADAPTER_METHODS: ReadonlyArray<
  keyof Pick<
    PersistenceAdapter,
    `loadSubset` | `loadResumeSnapshot` | `applyCommittedTx` | `ensureIndex`
  >
> = [`loadSubset`, `loadResumeSnapshot`, `applyCommittedTx`, `ensureIndex`]

const TARGETED_INVALIDATION_KEY_LIMIT = 128
const DEFAULT_DB_NAME = `tanstack-db`
const REMOTE_ENSURE_RETRY_DELAY_MS = 50

// A remote subset request failure that no sync run can carry.
const warnRemoteFailure = (error: unknown): void =>
  console.warn(`Persisted remote subset request failed:`, error)

type SyncControlFns<T extends object, TKey extends string | number> = {
  begin: (() => void) | null
  write:
    | ((
        message:
          | { type: `insert`; value: T; metadata?: Record<string, unknown> }
          | { type: `update`; value: T; metadata?: Record<string, unknown> }
          | { type: `delete`; key: TKey },
      ) => void)
    | null
  commit: ((signal?: AbortSignal) => SyncAppliedReceipt) | null
  // A runtime truncate replaces rows from durable state. It never changes
  // Collection status: only the Collection's own source does.
  truncate: (() => void) | null
  metadata: SyncMetadataApi<TKey> | null
  fail: ((error: unknown) => void) | null
}

/**
 * Phase-0 coordinator implementation for single-process runtimes.
 * It satisfies the coordinator contract without cross-process transport.
 */
export class SingleProcessCoordinator implements PersistedCollectionCoordinator {
  private readonly nodeId: string
  private readonly collectionAdapters = new Map<string, PersistenceAdapter>()
  private readonly remoteSubsetOwners = new Map<string, RemoteSubsetOwner>()
  private readonly remoteSubsetAcquisitions = new Map<
    string,
    Map<LoadSubsetOptions, SingleProcessRemoteSubsetAcquisition>
  >()

  constructor(nodeId: string = safeRandomUUID()) {
    this.nodeId = nodeId
  }

  public getNodeId(): string {
    return this.nodeId
  }

  public subscribe(): () => void {
    return () => {}
  }

  public publish(): void {}

  public isLeader(): boolean {
    return true
  }

  public async ensureLeadership(): Promise<void> {}

  public async requestEnsureRemoteSubset(
    collectionId: string,
    options: LoadSubsetOptions,
  ): Promise<void> {
    const transported = toTransportedLoadSubsetOptions(options)
    const localOptions = toProcessLocalLoadSubsetOptions(options, transported)
    const owner = this.remoteSubsetOwners.get(collectionId)
    if (!owner) {
      throw new InvalidPersistedCollectionConfigError(
        `SingleProcessCoordinator has no remote subset owner configured for collection "${collectionId}"`,
      )
    }
    let acquisitions = this.remoteSubsetAcquisitions.get(collectionId)
    if (!acquisitions) {
      acquisitions = new Map()
      this.remoteSubsetAcquisitions.set(collectionId, acquisitions)
    }
    const existing = acquisitions.get(options)
    if (existing) {
      await existing.load
      return
    }

    let resolveLoad!: () => void
    let rejectLoad!: (error: unknown) => void
    const load = new Promise<void>((resolve, reject) => {
      resolveLoad = resolve
      rejectLoad = reject
    })
    acquisitions.set(options, { owner, options: localOptions, load })
    try {
      const ownerLoad = owner(localOptions)
      void Promise.resolve(ownerLoad).then(resolveLoad, (error) => {
        reportRemoteSubsetOwnerError(owner, error)
        rejectLoad(error)
      })
    } catch (error) {
      reportRemoteSubsetOwnerError(owner, error)
      rejectLoad(error)
    }
    await load
  }

  public async requestReleaseRemoteSubset(
    collectionId: string,
    options: LoadSubsetOptions,
  ): Promise<void> {
    const acquisitions = this.remoteSubsetAcquisitions.get(collectionId)
    const acquisition = acquisitions?.get(options)
    if (!acquisition) return
    acquisitions!.delete(options)
    if (acquisitions!.size === 0) {
      this.remoteSubsetAcquisitions.delete(collectionId)
    }
    // The owner may need unload to settle its load. The call itself already
    // transferred the lease, so waiting for load here can deadlock recovery.
    await unloadRemoteSubsetOwner(acquisition.owner, acquisition.options)
  }

  public registerRemoteSubsetOwner(
    collectionId: string,
    owner: RemoteSubsetOwner,
  ): () => void {
    if (this.remoteSubsetOwners.has(collectionId)) {
      throw new DuplicateRemoteSubsetOwnerError(collectionId)
    }
    this.remoteSubsetOwners.set(collectionId, owner)
    return () => {
      if (this.remoteSubsetOwners.get(collectionId) !== owner) return
      const acquisitions = this.remoteSubsetAcquisitions.get(collectionId)
      this.remoteSubsetAcquisitions.delete(collectionId)
      this.remoteSubsetOwners.delete(collectionId)
      for (const acquisition of acquisitions?.values() ?? []) {
        void unloadRemoteSubsetOwner(owner, acquisition.options).catch(
          () => undefined,
        )
      }
    }
  }

  public async requestEnsurePersistedIndex(): Promise<void> {}

  public setAdapterForCollection(
    collectionId: string,
    adapter: PersistenceAdapter,
  ): void {
    this.collectionAdapters.set(collectionId, adapter)
  }

  public async requestApplyCommittedTx(
    collectionId: string,
    tx: PersistedTx,
    scopedAdapter?: HydrationPersistenceAdapter,
  ): Promise<ApplyCommittedTxResponse> {
    const adapter = scopedAdapter ?? this.collectionAdapters.get(collectionId)
    if (!adapter) {
      throw new InvalidPersistedCollectionConfigError(
        `SingleProcessCoordinator has no persistence adapter configured for collection "${collectionId}"`,
      )
    }

    try {
      await adapter.applyCommittedTx(
        tx.cacheGenerationClaimId
          ? managedStorageTarget(collectionId, tx.cacheGenerationClaimId)
          : eagerStorageTarget(collectionId),
        tx,
      )
    } catch (error) {
      throw toPersistedCollectionDurabilityError(collectionId, error)
    }
    return {
      type: `rpc:applyCommittedTx:res`,
      rpcId: safeRandomUUID(),
      ok: true,
      term: tx.term,
      seq: tx.seq,
      latestRowVersion: tx.rowVersion,
    }
  }

  public pullSince(): Promise<PullSinceResponse> {
    return Promise.resolve({
      type: `rpc:pullSince:res`,
      rpcId: safeRandomUUID(),
      ok: true,
      latestTerm: 1,
      latestSeq: 0,
      latestRowVersion: 0,
      requiresFullReload: false,
      changedKeys: [],
      deletedKeys: [],
      deltas: [],
    })
  }
}

export function validatePersistedCollectionCoordinator(
  coordinator: PersistedCollectionCoordinator,
): void {
  for (const method of REQUIRED_COORDINATOR_METHODS) {
    if (typeof coordinator[method] !== `function`) {
      throw new InvalidPersistedCollectionCoordinatorError(method)
    }
  }
}

function validatePersistenceAdapter(adapter: PersistenceAdapter): void {
  for (const method of REQUIRED_ADAPTER_METHODS) {
    if (typeof adapter[method] !== `function`) {
      throw new InvalidPersistenceAdapterError(method)
    }
  }
}

function resolvePersistence(
  persistence: PersistedCollectionPersistence,
  collectionId: string,
): PersistedResolvedPersistence {
  validatePersistenceAdapter(persistence.adapter)

  const coordinator = persistence.coordinator ?? new SingleProcessCoordinator()
  if (coordinator instanceof SingleProcessCoordinator) {
    coordinator.setAdapterForCollection(collectionId, persistence.adapter)
  }
  validatePersistedCollectionCoordinator(coordinator)

  return {
    ...persistence,
    coordinator,
  }
}

function resolvePersistenceForMode(
  persistence: PersistedCollectionPersistence,
  mode: PersistedCollectionMode,
  collectionId: string,
): PersistedResolvedPersistence {
  const modeSpecificPersistence = persistence.resolvePersistenceForMode?.(mode)
  return resolvePersistence(
    modeSpecificPersistence ?? persistence,
    collectionId,
  )
}

function resolvePersistenceForCollection(
  persistence: PersistedCollectionPersistence,
  options: {
    collectionId: string
    mode: PersistedCollectionMode
    schemaVersion?: number
  },
): PersistedResolvedPersistence {
  const collectionSpecificPersistence =
    persistence.resolvePersistenceForCollection?.(options)
  if (collectionSpecificPersistence) {
    return resolvePersistence(
      collectionSpecificPersistence,
      options.collectionId,
    )
  }

  return resolvePersistenceForMode(
    persistence,
    options.mode,
    options.collectionId,
  )
}

function hasOwnSyncKey(options: object): options is { sync: unknown } {
  return Object.prototype.hasOwnProperty.call(options, `sync`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === `object` && value !== null
}

function isValidSyncConfig(value: unknown): value is SyncConfig<object> {
  if (!isRecord(value)) {
    return false
  }

  return typeof value.sync === `function`
}

export type PersistedCollectionMode = `sync-present` | `sync-absent`
type PersistedMode = PersistedCollectionMode

type NormalizedSyncOperation<T extends object, TKey extends string | number> =
  | {
      type: `update`
      key: TKey
      value: T
      metadata?: Record<string, unknown>
    }
  | {
      type: `delete`
      key: TKey
      value: T
    }

// A row metadata set keeps the clear it replaced in its transaction: a set
// that lands on a missing row never happened (decision 23), so that clear
// still stands.
type MetadataWrite =
  | { type: `set`; value: unknown; beneath?: { type: `delete` } }
  | { type: `delete` }

function dropRowMetadataSet<K>(
  writes: Map<K, MetadataWrite>,
  key: K,
  set: MetadataWrite,
): void {
  if (set.type === `set` && set.beneath) writes.set(key, set.beneath)
  else writes.delete(key)
}

function applyMetadataWrite<K>(
  target:
    | { set: (key: K, value: unknown) => unknown; delete: (key: K) => unknown }
    | undefined,
  key: K,
  write: MetadataWrite,
): void {
  if (write.type === `delete`) target?.delete(key)
  else target?.set(key, write.value)
}

/**
 * Row metadata lives with its row (decision 23): a set for a row the
 * Collection lacks never happens.
 */
function applyRowMetadataWrite<K>(
  target: Parameters<typeof applyMetadataWrite<K>>[0],
  holdsRow: (key: K) => boolean,
  key: K,
  write: MetadataWrite,
): void {
  if (write.type === `delete` || holdsRow(key))
    applyMetadataWrite(target, key, write)
}

function toMetadataMutations<K>(
  writes: Map<K, MetadataWrite>,
): Array<{ type: `set`; key: K; value: unknown } | { type: `delete`; key: K }> {
  return Array.from(writes, ([key, write]) =>
    write.type === `delete`
      ? { type: `delete`, key }
      : { type: `set`, key, value: write.value },
  )
}

type BufferedSyncTransaction<T extends object, TKey extends string | number> = {
  operations: Array<NormalizedSyncOperation<T, TKey>>
  partialUpdateOperationIndexes: Set<number>
  rowMetadataWrites: Map<TKey, MetadataWrite>
  /**
   * Sets on rows that neither this transaction leaves nor this tab holds.
   * They land only where storage holds the row; core never receives them,
   * so a row that a seed or peer supplies later does not take them
   * (2026-12-11 and maintainer decision 2026-12-17).
   */
  storedRowMetadataWrites?: Map<TKey, MetadataWrite>
  collectionMetadataWrites: Map<string, MetadataWrite>
  hydrationSequence?: number
  truncate: boolean
  /**
   * For each key whose row a DbClient seed held when the transaction reached
   * the Collection, that row. Storage lacks it (decision 17).
   */
  seedBases?: Map<TKey, T | undefined>
  /**
   * Cached row metadata recovered from storage beneath a buffered partial
   * update on a failed local read. Applied as a seed rather than a source
   * metadata write so persistence emits no rowMetadataMutations and later
   * DbClient seeds still win (D4/D9/D18).
   */
  baselineMetadata?: Map<TKey, unknown>
  lifecycleGeneration: number
  admittedStorageCollectionId?: string
  expectedResumeGenerationOwner?: symbol
  sourceProgress?: PersistedTx[`sourceProgress`]
  signal?: AbortSignal
  prependHydrationRows: (
    rows: Array<{ key: TKey; value: T; metadata?: unknown }>,
  ) => void
  captureSeedBases?: () => void
  applyToCollection: () => SyncAppliedReceipt
  shouldFailStopOnAbort?: () => true | undefined
  resolveApplied?: () => void
  rejectApplied?: (error: unknown) => void
}

// A transaction's row for one key: a whole row, or the merged fields of
// partial updates to apply over the row before the transaction.
type StagedRow<T> = { present: boolean; value?: T; partial: boolean }

type StoredRow<T, TKey> = { key: TKey; value: T; metadata?: unknown }
type StorageReadTransaction<TKey> = {
  preserveHydrationSeedKeys: ReadonlySet<TKey>
  preserveHydrationMetadata?: Map<TKey, boolean>
}

type ReadPeerMetadata<TKey extends string | number = string | number> =
  PersistedRowMetadataMutation<TKey> & { confirmedByReplay?: true }

type StoredRowEdit<T, TKey> = {
  row: StoredRow<T, TKey>
  writeRow: boolean
  claimsSourceRow: boolean
  preserveRow?: `seed` | `kept`
  metadata?: `seed` | `source`
}

type OpenSyncTransaction<T extends object, TKey extends string | number> = Omit<
  BufferedSyncTransaction<T, TKey>,
  `applyToCollection` | `prependHydrationRows` | `shouldFailStopOnAbort`
> & {
  signal?: AbortSignal
  applicationReceipt?: SyncAppliedReceipt
  operationKeys: Set<TKey>
  // An insert names the whole row even when it hands a judged update to core.
  insertOperations: Set<NormalizedSyncOperation<T, TKey>>
  queuedBecauseHydrating?: boolean
  // Set by `reserveCommitTurn`: every hydration waits for this commit.
  reservesCommitTurn?: boolean
  // Settles once the reservation ends; every wait shares it.
  reservationEnded?: Promise<void>
  hasDependentSuccessor?: true
  // Every outcome of the transaction releases its admission waiters.
  publicationAdmissionWaiters?: Set<() => void>
  terminalFailure?: { error: unknown }
  // Each key's row as this transaction leaves it: a whole row, or the merged
  // fields of partial updates to apply over the row before the transaction.
  stagedRows: Map<TKey, StagedRow<T>>
  // Each key's inserts without metadata since the last write that named its
  // metadata, and that write. Their kinds, and so whether they clear, can
  // change when an inner transaction commits first.
  implicitMetadata: Map<
    TKey,
    {
      // Each insert's value and the transaction's row just before it.
      inserts: Array<{ value: T; before?: StagedRow<T> }>
      previous?: MetadataWrite
    }
  >
  // Each key whose last explicit metadata set named a row that this
  // transaction had not written, with that set. Metadata lives with its row
  // (decision 23), so an inner commit that deletes the row beneath drops it.
  metadataOverRowBeneath: Map<TKey, MetadataWrite>
  // Set just before the transaction is handed to the Collection; from then
  // on core holds its keys itself.
  handedToCollection?: boolean
  // The source's own begin and truncate options, forwarded to core as given:
  // only the source declares a transaction that replaces every synced row.
  beginOptions?: { snapshot?: boolean }
  truncateOptions?: { markReady?: boolean }
}

type SyncWriteNormalization<T extends object, TKey extends string | number> = {
  operation: NormalizedSyncOperation<T, TKey>
}

/**
 * Returns undefined when no reserved sync transaction (`reserveCommitTurn`)
 * is open. Otherwise returns a promise that settles when it commits or ends.
 * No hydration may start while one is open: a new hydration cycle would make
 * its commit fail.
 */
type WaitForReservedCommit = () => Promise<void> | undefined

/**
 * Thrown where a hydration would start while a reserved sync transaction is
 * open, before the hydration changes any state. Its apply-mutex turn ends,
 * waits for the commit outside the mutex, and retries: the commit's own
 * durable write needs the mutex.
 */
class ReservedCommitPending extends Error {}
// One instance signals every deferral; callers compare it by identity.
const reservedCommitPending = new ReservedCommitPending()

class ApplyMutex {
  private queue: Promise<void> = Promise.resolve()
  private pending = 0

  reserve(): {
    run: <T>(task: () => Promise<T> | T) => Promise<T>
  } {
    const runImmediately = this.pending === 0
    const predecessor = this.queue
    this.pending++

    let releaseReservation!: () => void
    const reservation = new Promise<void>((resolve) => {
      releaseReservation = resolve
    })
    this.queue = runImmediately
      ? reservation
      : predecessor.then(() => reservation)

    let used = false
    return {
      run: <T>(task: () => Promise<T> | T): Promise<T> => {
        if (used) {
          return Promise.reject(
            new Error(`an apply-mutex reservation can only run once`),
          )
        }
        used = true

        let taskPromise: Promise<T>
        if (runImmediately) {
          try {
            taskPromise = Promise.resolve(task())
          } catch (error) {
            taskPromise = Promise.reject(error)
          }
        } else {
          taskPromise = predecessor.then(() => task())
        }
        const markComplete = () => {
          this.pending--
          releaseReservation()
        }
        void taskPromise.then(markComplete, markComplete)
        return taskPromise
      },
    }
  }

  run<T>(task: () => Promise<T> | T): Promise<T> {
    return this.reserve().run(task)
  }
}

function matchesAnySubset(
  value: object,
  evaluators: ReadonlyArray<ReturnType<
    typeof compileSingleRowExpression
  > | null>,
): boolean {
  return evaluators.some(
    (evaluator) =>
      !evaluator ||
      toBooleanPredicate(
        evaluator(value as Record<string, unknown>) as boolean | null,
      ),
  )
}

function toStableSerializable(value: unknown): unknown {
  if (value == null) {
    return value
  }

  switch (typeof value) {
    case `string`:
    case `number`:
    case `boolean`:
      return value
    case `bigint`:
      return serializeSQLiteBigInt(value)
    case `function`:
    case `symbol`:
    case `undefined`:
      return undefined
  }

  const temporal = serializeSQLiteTemporal(value)
  if (temporal) return temporal

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (Array.isArray(value)) {
    return value
      .map((entry) => toStableSerializable(entry))
      .filter((entry) => entry !== undefined)
  }

  if (value instanceof Set) {
    return Array.from(value)
      .map((entry) => toStableSerializable(entry))
      .filter((entry) => entry !== undefined)
      .sort((left, right) => {
        const leftSerialized = JSON.stringify(left)
        const rightSerialized = JSON.stringify(right)
        return leftSerialized < rightSerialized
          ? -1
          : leftSerialized > rightSerialized
            ? 1
            : 0
      })
  }

  if (value instanceof Map) {
    return Array.from(value.entries())
      .map(([key, mapValue]) => ({
        key: toStableSerializable(key),
        value: toStableSerializable(mapValue),
      }))
      .filter((entry) => entry.key !== undefined && entry.value !== undefined)
      .sort((left, right) => {
        const leftSerialized = JSON.stringify(left.key)
        const rightSerialized = JSON.stringify(right.key)
        return leftSerialized < rightSerialized
          ? -1
          : leftSerialized > rightSerialized
            ? 1
            : 0
      })
  }

  const record = value as Record<string, unknown>
  const orderedKeys = Object.keys(record).sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  )
  const serializableRecord: Record<string, unknown> = {}
  for (const key of orderedKeys) {
    const serializableValue = toStableSerializable(record[key])
    if (serializableValue !== undefined) {
      serializableRecord[key] = serializableValue
    }
  }
  return serializableRecord
}

function stableSerialize(value: unknown): string {
  return JSON.stringify(toStableSerializable(value) ?? null)
}

function normalizeSyncFnResult(result: void | (() => void) | SyncConfigRes) {
  if (typeof result === `function`) {
    return { cleanup: result } satisfies SyncConfigRes
  }

  if (result === undefined) {
    return {} satisfies SyncConfigRes
  }

  return result
}

function isTxCommittedPayload(payload: unknown): payload is TxCommitted {
  if (!isRecord(payload) || payload.type !== `tx:committed`) {
    return false
  }

  if (
    typeof payload.term !== `number` ||
    typeof payload.seq !== `number` ||
    typeof payload.txId !== `string` ||
    typeof payload.latestRowVersion !== `number` ||
    typeof payload.requiresFullReload !== `boolean`
  ) {
    return false
  }

  if (payload.requiresFullReload) {
    return (
      payload.reconciliationReload === undefined ||
      payload.reconciliationReload === true
    )
  }

  return (
    Array.isArray(payload.changedRows) &&
    Array.isArray(payload.deletedKeys) &&
    (payload.rowMetadataMutations === undefined ||
      Array.isArray(payload.rowMetadataMutations)) &&
    (payload.collectionMetadataMutations === undefined ||
      Array.isArray(payload.collectionMetadataMutations))
  )
}

function isCollectionResetPayload(
  payload: unknown,
): payload is CollectionReset {
  return (
    isRecord(payload) &&
    payload.type === `collection:reset` &&
    typeof payload.schemaVersion === `number` &&
    typeof payload.resetEpoch === `number`
  )
}

function toPersistedMutationEnvelope(
  mutation: PendingMutation<Record<string, unknown>>,
): PersistedMutationEnvelope {
  const key = mutation.key as string | number
  const value =
    mutation.type === `delete`
      ? (mutation.original as Record<string, unknown>)
      : mutation.modified

  // PendingMutation.metadata belongs to the optimistic transaction and is
  // consumed by mutation handlers. It must not overwrite persisted row metadata.
  return {
    mutationId: mutation.mutationId,
    type: mutation.type,
    key,
    value,
  }
}

class PersistedCollectionRuntime<
  T extends object,
  TKey extends string | number,
> {
  private readonly applyMutex = new ApplyMutex()
  private readonly activeSubsets = new Map<string, LoadSubsetOptions>()
  private activeHydrationContext: object | undefined
  private hydrationSequence = 0
  private waitForReservedCommit: WaitForReservedCommit | undefined
  private abandonReservedCommit: (() => void) | undefined
  private reservedCommitFlush: Promise<void> | undefined
  // An unscheduled startup read may finish after a coordinator reset publishes.
  private resetSequence = 0
  private readonly pendingRemoteSubsetEnsures = new Map<
    string,
    LoadSubsetOptions
  >()
  private readonly scopedRefreshes = new Map<LoadSubsetOptions, string>()
  /** A retained demand may use fresh physical request data after rotation. */
  private readonly remoteSubsetLoadWaits = new WeakMap<
    LoadSubsetOptions,
    { storageId: string; supersede: () => void }
  >()
  private readonly rotatedAcquisitions = new Map<
    LoadSubsetOptions,
    LoadSubsetOptions
  >()
  /** An in-flight load waits for the recovery acquisition of its demand. */
  private readonly rotatedEnsures = new WeakMap<
    LoadSubsetOptions,
    Promise<void>
  >()
  private readonly queuedHydrationTransactions: Array<
    BufferedSyncTransaction<T, TKey>
  > = []
  // Peer commits and resets, in arrival order.
  private readonly queuedTxCommitted: Array<{
    notice: TxCommitted | CollectionReset
    lifecycleGeneration: number
    storageCollectionId: string
    // Set when the notice met an open reservation; it retries after that ends.
    waitsForReservedCommit?: boolean
  }> = []
  private readonly requestIds = new WeakMap<LoadSubsetOptions, string>()
  private readonly hydratedDemands = new Set<string | undefined>()

  private collection: Collection<T, TKey, PersistedCollectionUtils> | null =
    null
  // Cleanup ends the active sync run, but cannot transfer this runtime's owner.
  private boundCollection: Collection<
    T,
    TKey,
    PersistedCollectionUtils
  > | null = null
  private syncControls: SyncControlFns<T, TKey> = {
    begin: null,
    write: null,
    commit: null,
    truncate: null,
    metadata: null,
    fail: null,
  }
  private startupMetadataPromise: Promise<void> | null = null
  private startPromise: Promise<void> | null = null
  private hasAttemptedStartup = false
  private resumeBaselinePromise: Promise<void> | null = null
  private resumeCertificationPromise: Promise<void> | null = null
  private persistedKeySetEvidence: PersistedKeySetEvidence | undefined
  private sourceProgressCompatible: boolean | undefined
  private persistedResumeGeneration: PersistedResumeGeneration | undefined
  private resumeGenerationOwner = Symbol(`persisted resume generation owner`)
  private lifecycleGeneration = 0
  private internalApplyDepth = 0
  // Keys a source wrote in this sync run: this tab's, as the wrapper hands
  // its transactions to the Collection, and peers', from their committed
  // notices. A stored row with such a key is a source row, not a previous
  // run's cache (decisions 9 and 11). A source truncate names no keys, so
  // after one every stored row may be this run's. A notice that requires a
  // full reload names none either, so every stored row may be a peer's write
  // until this tab's source writes the key; a storage read records each row
  // it finds changed as a source's write.
  private runWrittenKeys = new Set<TKey>()
  // Row metadata is a separate object (D5). Its latest writer distinguishes
  // this tab's retained metadata, which a storage read keeps (D18), from a
  // peer's named replacement that a storage read must receive (D11).
  private runMetadataWriters = new Map<TKey, `retained` | `peer`>()
  /**
   * The durable position at which this tab learned each key's latest row or
   * metadata write in this run. A named notice older than it is superseded.
   */
  private rowKnownAt = new Map<TKey, number>()
  private metadataKnownAt = new Map<TKey, number>()
  private runWritesUnknown = false
  private peerWritesUnknown = false
  private keysKnownSincePeerWrites = new Map<TKey, `metadata` | `both`>()
  // Judges the open source transactions' inserts again after an internal
  // write lands rows ahead of them, on the keys it wrote (every key after a
  // truncate, as undefined, except the seeds a reset's truncate keeps).
  private internalApplyListener:
    | ((keys: Iterable<TKey> | undefined, kept?: ReadonlySet<TKey>) => void)
    | undefined
  private internalApplyKeys: Set<TKey> | undefined
  private internalApplyKeptKeys: ReadonlySet<TKey> | undefined
  private appliedReceiptSequence = 0
  private peerNoticeReceipt:
    { sequence: number; receipt: Promise<void> } | undefined
  private syncErrorReported = false
  private reportedSyncError: unknown
  // The failures reported for remote requests, until one succeeds.
  private remoteErrors: Array<unknown> = []
  private readonly pendingAppliedReceipts = new Map<number, Promise<void>>()
  private hydratingGeneration: number | null = null
  private terminalFailure:
    { lifecycleGeneration: number; error: unknown } | undefined
  private coordinatorUnsubscribe: (() => void) | null = null
  private remoteSubsetOwnerUnsubscribe: (() => void) | null = null
  private indexAddedUnsubscribe: (() => void) | null = null
  private indexRemovedUnsubscribe: (() => void) | null = null
  private remoteEnsureRetryTimer: ReturnType<typeof setTimeout> | null = null
  private cacheClaimRenewTimer: ReturnType<typeof setTimeout> | null = null
  private cacheClaimRecovery: Promise<void> | null = null
  private nextRequestId = 0
  private startupSettled = false
  private sourceTruncateGeneration = 0
  /** Durable rows cannot replace source rows during scoped recovery. */
  private scopedRecovery = false
  // Notices wait until this recovery decides whether the fresh follower
  // generation has authority. Superseding recovery releases the old waiters.
  private reacquisition:
    | {
        done: Promise<void>
        failure?: { error: unknown; demand?: LoadSubsetOptions }
        finish: (failure?: {
          error: unknown
          demand?: LoadSubsetOptions
        }) => void
        retire?: (options: LoadSubsetOptions) => void
        disposeRetirement?: () => void
        rotatedStorageId?: string
      }
    | undefined
  private scopedRecoveryPending = false
  private scopedRecoverySequence = 0
  private recoverQueuedAfterLocalLoadFailure = false
  private cacheGenerationClaim: PersistedCacheGenerationClaim | undefined
  private startupCacheGenerationRotated = false
  private remoteSubsetOwner: RemoteSubsetOwner | undefined
  // Undefined before source assignment; null means the source cannot restart.
  private restartSourceAfterScopedRecovery:
    ((cacheRotated: Promise<void>) => void | Promise<void>) | null | undefined

  private latestTerm = 0
  private latestSeq = 0
  private latestRowVersion = 0
  // A metadata-only resume snapshot can advance latestRowVersion without
  // publishing rows. Gap checks must use the last publicly applied version.
  // The startup read is the exception: the run holds no stored rows yet, and
  // every row it publishes comes from a later read.
  private publicRowVersion = 0
  // Local commits beyond a gap can already be accepted here when their
  // journal entries return through the coordinator.
  private readonly sourceCommitsBeyondGap = new Map<string, number>()
  // A reset does not label later tx notifications with their reset epoch.
  // Old-term payloads must be checked against durable rows even after a new term.
  private resetTermFence: number | undefined
  private localTerm = 1
  private localSeq = 0
  private localRowVersion = 0
  private sourceTxIdPrefix: string | undefined

  constructor(
    private readonly mode: PersistedMode,
    private readonly collectionId: string,
    private readonly persistence: PersistedResolvedPersistence,
    private readonly syncMode: `eager` | `on-demand`,
    private readonly dbName: string,
    private readonly persistedReadiness?: PersistedReadinessTracker,
    private readonly optionsClaim?: () => void | (() => void),
  ) {}

  private get storageCollectionId(): string {
    return this.cacheGenerationClaim?.storageCollectionId ?? this.collectionId
  }

  private storageTargetFor(
    storageCollectionId: string = this.storageCollectionId,
    claimId: string | undefined = this.cacheGenerationClaim?.claimId,
  ): PersistedStorageTarget {
    if (
      this.mode === `sync-present` &&
      this.syncMode === `on-demand` &&
      this.persistence.adapter.claimCacheGeneration
    ) {
      if (!claimId) {
        throw new InvalidPersistedCollectionConfigError(
          `A managed on-demand cache operation requires a persisted cache claim`,
        )
      }
      return { kind: `managed`, storageCollectionId, claimId }
    }
    return { kind: `eager`, collectionId: storageCollectionId }
  }

  private cacheGenerationNow(): number {
    return this.persistence.adapter.getCacheGenerationNow?.() ?? Date.now()
  }

  private hasExpiredCacheClaim(): boolean {
    const expiresAtMs = this.cacheGenerationClaim?.expiresAtMs
    return expiresAtMs !== undefined && this.cacheGenerationNow() >= expiresAtMs
  }

  private async claimCacheGeneration(
    lifecycleGeneration: number,
  ): Promise<void> {
    if (this.mode !== `sync-present` || this.syncMode !== `on-demand`) return
    const adapter = this.persistence.adapter
    const capabilities = [
      adapter.claimCacheGeneration,
      adapter.rotateCacheGeneration,
      adapter.renewCacheGenerationClaim,
      adapter.releaseCacheGenerationClaim,
    ]
    if (capabilities.some(Boolean) && !capabilities.every(Boolean)) {
      throw new InvalidPersistedCollectionConfigError(
        `An on-demand managed cache generation adapter must implement claimCacheGeneration, rotateCacheGeneration, renewCacheGenerationClaim, and releaseCacheGenerationClaim together`,
      )
    }
    if (!adapter.claimCacheGeneration) return
    const claim = await adapter.claimCacheGeneration(this.collectionId)
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      await adapter.releaseCacheGenerationClaim?.(claim.claimId)
      return
    }
    this.cacheGenerationClaim = claim
    this.scheduleCacheClaimRenewal(claim)
    this.attachCoordinatorSubscription()
  }

  private clearCacheClaimRenewal(): void {
    if (this.cacheClaimRenewTimer !== null) {
      clearTimeout(this.cacheClaimRenewTimer)
      this.cacheClaimRenewTimer = null
    }
  }

  private scheduleCacheClaimRenewal(
    claim: PersistedCacheGenerationClaim,
  ): void {
    this.clearCacheClaimRenewal()
    if (
      claim.expiresAtMs === undefined ||
      !this.persistence.adapter.renewCacheGenerationClaim
    ) {
      return
    }
    const remaining = claim.expiresAtMs - this.cacheGenerationNow()
    const delay =
      remaining <= 0
        ? 1_000
        : Math.max(
            1,
            Math.min(CACHE_CLAIM_RENEW_WINDOW_MS, Math.floor(remaining / 2)),
          )
    const lifecycleGeneration = this.lifecycleGeneration
    this.cacheClaimRenewTimer = setTimeout(() => {
      this.cacheClaimRenewTimer = null
      void this.ensureCacheClaimActive().catch(() => {
        // A failed renewal does not establish claim loss. Adapter reads and
        // writes still check the claim; retry the background check without
        // turning one transient storage error into a permanent Collection
        // failure. An expired claim retries at a bounded pace.
        if (
          lifecycleGeneration === this.lifecycleGeneration &&
          this.cacheGenerationClaim === claim
        ) {
          this.scheduleCacheClaimRenewal(claim)
        }
      })
    }, delay)
  }

  private async ensureCacheClaimActive(): Promise<void> {
    if (this.cacheClaimRecovery) {
      await this.cacheClaimRecovery
      return
    }
    if (await this.renewCacheClaim(this.persistence.adapter)) return
    // Another caller may have started recovery while renewal was awaited.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!this.cacheClaimRecovery) {
      const recovery =
        this.restartSourceAfterScopedRecovery === undefined
          ? this.reclaimStartupCacheGeneration()
          : this.startScopedRecovery()
      this.cacheClaimRecovery = recovery
      void recovery
        .finally(() => {
          if (this.cacheClaimRecovery === recovery) {
            this.cacheClaimRecovery = null
          }
        })
        .catch(() => undefined)
    }
    await this.cacheClaimRecovery
  }

  private scheduleCacheClaimRecovery(lifecycleGeneration: number): void {
    // Recovery may need the apply mutex held by the caller. Let that caller
    // release its turn before checking the claim and rotating the cache.
    queueMicrotask(() => {
      if (lifecycleGeneration !== this.lifecycleGeneration) return
      void this.ensureCacheClaimActive()
        .then(() =>
          this.applyMutex.run(() => this.flushQueuedTxCommittedUnsafe()),
        )
        .catch((error) => {
          this.markTerminalFailure(error, lifecycleGeneration)
        })
    })
  }

  private async reclaimStartupCacheGeneration(): Promise<void> {
    const lifecycleGeneration = this.lifecycleGeneration
    const previous = this.cacheGenerationClaim
    if (!previous) return
    if (!this.persistence.adapter.rotateCacheGeneration) {
      throw new InvalidPersistedCollectionConfigError(
        `A managed on-demand cache adapter must rotate expired startup claims`,
      )
    }
    this.clearCacheClaimRenewal()
    this.coordinatorUnsubscribe?.()
    this.coordinatorUnsubscribe = null
    const rotated = await this.persistence.adapter.rotateCacheGeneration(
      this.collectionId,
      previous.claimId,
      undefined,
      previous.storageCollectionId,
    )
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      await this.persistence.adapter.releaseCacheGenerationClaim?.(
        rotated.claimId,
      )
      return
    }
    this.cacheGenerationClaim = rotated
    this.startupCacheGenerationRotated = true
    this.resetSequence++
    this.latestTerm = 0
    this.latestSeq = 0
    this.latestRowVersion = 0
    this.localTerm = 1
    this.localSeq = 0
    this.localRowVersion = 0
    this.persistedResumeGeneration = undefined
    this.persistedKeySetEvidence = { status: `incompatible` }
    this.scheduleCacheClaimRenewal(rotated)
    this.attachCoordinatorSubscription()
  }

  private async renewCacheClaim(
    adapter: HydrationPersistenceAdapter,
  ): Promise<boolean> {
    const claim = this.cacheGenerationClaim
    if (
      !claim ||
      !adapter.renewCacheGenerationClaim ||
      this.scopedRecoveryPending
    )
      return true
    if (
      claim.expiresAtMs !== undefined &&
      claim.expiresAtMs - this.cacheGenerationNow() >
        CACHE_CLAIM_RENEW_WINDOW_MS
    ) {
      // Durable operations check their claim at the adapter boundary. Keep
      // the background timer armed without writing the same live claim for
      // every foreground operation.
      if (this.cacheClaimRenewTimer === null) {
        this.scheduleCacheClaimRenewal(claim)
      }
      return true
    }
    const lifecycleGeneration = this.lifecycleGeneration
    const expiresAtMs = await adapter.renewCacheGenerationClaim(
      claim.storageCollectionId,
      claim.claimId,
    )
    if (
      lifecycleGeneration !== this.lifecycleGeneration ||
      this.cacheGenerationClaim?.claimId !== claim.claimId ||
      this.cacheGenerationClaim.storageCollectionId !==
        claim.storageCollectionId
    ) {
      return true
    }
    if (expiresAtMs === undefined) {
      return false
    }
    this.cacheGenerationClaim = { ...claim, expiresAtMs }
    this.scheduleCacheClaimRenewal(this.cacheGenerationClaim)
    return true
  }

  setSyncControls(syncControls: SyncControlFns<T, TKey>): void {
    this.advanceLifecycle()
    this.syncErrorReported = false
    this.reportedSyncError = undefined

    const commit = syncControls.commit
    this.syncControls = {
      ...syncControls,
      commit: commit
        ? (signal) => {
            const transaction =
              this.collection?._state.pendingSyncedTransactions.at(-1)
            if (transaction?.truncate) {
              this.internalApplyKeys = undefined
              // A reset's truncate keeps the seeds this tab holds, rows
              // included (decision 20), so an insert over one keeps the kind
              // it had: a later seed alone does not change it (decision 10).
              if (transaction.sourceTruncate)
                this.internalApplyKeptKeys =
                  transaction.preserveHydrationSeedKeys
            } else
              for (const operation of transaction?.operations ?? [])
                this.internalApplyKeys?.add(operation.key as TKey)
            return this.trackAppliedReceipt(commit(signal))
          }
        : null,
    }
  }

  setSourceRestartAfterScopedRecovery(
    restart:
      ((cacheRotated: Promise<void>) => void | Promise<void>) | undefined,
  ): void {
    this.restartSourceAfterScopedRecovery = restart ?? null
  }

  setReservedCommitControls(
    wait: WaitForReservedCommit,
    abandon: () => void,
  ): void {
    this.waitForReservedCommit = wait
    this.abandonReservedCommit = abandon
  }

  // Every hydration start calls this before it changes state. The check runs
  // inside the hydration's own scope, because a shared scheduler can hold the
  // scope long after its apply-mutex turn began.
  // A hydration cycle begins: it waits for an open reservation, then moves
  // the sequence that open sync transactions are bound to.
  private beginHydrationCycle(): void {
    this.throwIfReservedCommitOpen()
    this.hydrationSequence++
  }

  private throwIfReservedCommitOpen(): void {
    if (this.waitForReservedCommit?.()) throw reservedCommitPending
  }

  /** Runs a hydration turn, retrying it after a reserved commit it met. */
  private async runHydrationTurn<TResult>(
    turn: () => Promise<TResult>,
  ): Promise<TResult> {
    for (;;) {
      try {
        return await this.applyMutex.run(turn)
      } catch (error) {
        if (error !== reservedCommitPending) throw error
        await this.waitForReservedCommit?.()
      }
    }
  }

  // A deferred notice stays at the head of the queue, so later notices still
  // apply in arrival order once the reserved transaction commits.
  private flushAfterReservedCommit(): void {
    const lifecycleGeneration = this.lifecycleGeneration
    const ended = this.waitForReservedCommit?.()
    // One deferred flush per reservation drains every notice behind it.
    if (ended && ended === this.reservedCommitFlush) return
    this.reservedCommitFlush = ended
    void Promise.resolve(ended)
      .then(() => {
        if (lifecycleGeneration !== this.lifecycleGeneration) return
        return this.applyMutex.run(() => this.flushQueuedTxCommittedUnsafe())
      })
      .catch((error) => {
        this.markTerminalFailure(error, lifecycleGeneration)
      })
  }

  clearSourceRestartAfterScopedRecovery(): void {
    this.restartSourceAfterScopedRecovery = undefined
  }

  /**
   * Reports one failure to the sync run that made the failed request; a
   * reload's retired run reaches no run. The wrapped sync adapter's own
   * fail() keeps core's meaning: a failed first load before Collection
   * readiness, a stopped sync with the rows kept after it. A failure raised
   * by local persistence means the Collection can no longer serve reads or
   * admit writes, so it crashes. A remote request of the wrapper's own (a
   * coordinator acquisition or release) is a network failure while the
   * source keeps syncing: a ready Collection's failure reason. Before the
   * first ready it reaches no run: core forbids the report, the first load
   * does not wait on it, and a load that did wait received its rejection.
   */
  reportSyncError(
    error: unknown,
    origin: `persistence` | `sync adapter` | `remote` = `persistence`,
    lifecycleGeneration = this.lifecycleGeneration,
  ): unknown {
    const fail = this.syncControls.fail
    const ready = this.collection?.status === `ready`
    if (lifecycleGeneration !== this.lifecycleGeneration) return error
    if (this.syncErrorReported) return this.reportedSyncError
    if (!fail) return error
    if (origin === `remote` && !ready) {
      warnRemoteFailure(error)
      return error
    }

    // After readiness the sync adapter's fail() keeps the rows and the run
    // continues, so only a failure that ends the run latches.
    if (origin === `persistence` || (origin === `sync adapter` && !ready)) {
      this.syncErrorReported = true
      this.reportedSyncError = error
    }
    try {
      if (origin === `remote`) {
        this.remoteErrors.push(error)
        this.collection?._lifecycle.reportError(error)
      } else if (origin === `sync adapter`) fail(error)
      else this.collection?._lifecycle.crash(error)
    } catch {
      // Reporting must not replace the original asynchronous failure. A
      // sync adapter that already stopped takes no further report.
    }
    return error
  }

  /**
   * Acquires a remote subset. A success shows the remote works again, so
   * every failure reported for the run's remote requests ends.
   */
  private ensureRemoteSubset(
    options: LoadSubsetOptions,
    storageId = this.storageCollectionId,
    isDemandRetained?: () => boolean,
  ): Promise<void> {
    // This sequence advances on both scoped recovery and lifecycle replacement.
    const recoverySequence = this.scopedRecoverySequence
    return this.persistence.coordinator
      .requestEnsureRemoteSubset(storageId, options)
      .then(() => {
        if (
          recoverySequence !== this.scopedRecoverySequence ||
          isDemandRetained?.() === false
        )
          return
        try {
          for (const error of this.remoteErrors.splice(0))
            this.collection?._lifecycle.reportHealthy(error)
        } catch {
          // A sync adapter that already stopped takes no further report.
        }
      })
  }

  // A load can reach the rotated route before recovery dispatches its
  // retained demands. Share that exact generation's ensure in both paths.
  private ensureRotatedRemoteSubset(
    options: LoadSubsetOptions,
    ownerOptions: LoadSubsetOptions,
  ): Promise<void> {
    let ensure = this.rotatedEnsures.get(options)
    if (!ensure) {
      ensure = this.ensureRemoteSubset(
        options,
        this.storageCollectionId,
        () => !this.isAbandonedDemand(ownerOptions),
      )
      this.rotatedEnsures.set(options, ensure)
    }
    return ensure
  }

  // The caller retains its demand across a rotation. Its transport may
  // remain pending after a fresh elected owner takes over that demand.
  private async waitForRemoteSubset(
    options: LoadSubsetOptions,
    request: () => Promise<void>,
  ): Promise<void> {
    let supersede!: () => void
    const superseded = new Promise<void>((resolve) => {
      supersede = resolve
    })
    const wait = { storageId: this.storageCollectionId, supersede }
    this.remoteSubsetLoadWaits.set(options, wait)
    try {
      const result = request().catch(async (error: unknown) => {
        // Follow the current owner's applied result before replacing an old
        // error. Recovery that keeps this route or makes it local still owes
        // the caller its error; the outer wait retains its original receipt cut.
        if (
          this.reacquisition &&
          (this.scopedRecoveryPending ||
            wait.storageId !== this.storageCollectionId) &&
          !options.signal?.aborted &&
          this.activeSubsets.get(this.getSubsetKey(options)) === options
        ) {
          await this.applyLeaderCommitsBeforeReply(
            options,
            this.appliedReceiptSequence,
          )
          if (
            wait.storageId !== this.storageCollectionId &&
            !this.persistence.coordinator.isLeader(this.storageCollectionId)
          )
            return
        }
        throw error
      })
      await Promise.race([result, superseded])
    } finally {
      if (this.remoteSubsetLoadWaits.get(options) === wait)
        this.remoteSubsetLoadWaits.delete(options)
    }
  }

  registerRemoteSubsetOwner(owner: RemoteSubsetOwner): void {
    this.remoteSubsetOwnerUnsubscribe?.()
    this.remoteSubsetOwner = owner
    this.remoteSubsetOwnerUnsubscribe =
      this.persistence.coordinator.registerRemoteSubsetOwner(
        this.storageCollectionId,
        owner,
      )
  }

  private trackAppliedReceipt(receipt: SyncAppliedReceipt): SyncAppliedReceipt {
    const sequence = ++this.appliedReceiptSequence
    if (receipt === true) {
      return true
    }
    this.pendingAppliedReceipts.set(sequence, receipt)
    const removeReceipt = () => this.pendingAppliedReceipts.delete(sequence)
    void receipt.then(removeReceipt, removeReceipt)
    return receipt
  }

  // Startup waits for acceptance: a local mutation's handler can wait for
  // startup, and the rows publish when that mutation settles. Readiness waits
  // for them in core. A subset load waits for visibility.
  private async waitForAppliedReceiptsAfter(
    cursor: number,
    until: `accepted` | `visible` = `visible`,
  ): Promise<void> {
    await Promise.all(
      Array.from(this.pendingAppliedReceipts, ([sequence, receipt]) =>
        sequence <= cursor
          ? undefined
          : until === `accepted`
            ? whenSyncAccepted(receipt)
            : receipt,
      ),
    )
  }

  // An ensure reply settles a follower's load (law 7). A source's loadSubset
  // must await every commit receipt that establishes its result, so the
  // leader broadcasts those commits before it replies on the same channel.
  // A notice can be accepted while optimism still holds its rows. Capture
  // the peer receipt at the end of the flush, then wait outside the mutex.
  private async applyLeaderCommitsBeforeReply(
    options: LoadSubsetOptions,
    appliedCursor: number,
  ): Promise<void> {
    const flush = () =>
      this.applyMutex.run(async () => {
        await this.flushQueuedTxCommittedUnsafe()
        return this.peerNoticeReceipt
      })
    try {
      for (;;) {
        // Claim recovery can itself start reacquisition. Check its completion
        // after renewal, including when this reply first discovers claim loss.
        if (this.hasExpiredCacheClaim() || this.cacheClaimRecovery) {
          await this.ensureCacheClaimActive()
        }
        const reacquisition = this.reacquisition
        if (reacquisition) {
          await reacquisition.done
          const failure = reacquisition.failure
          if (
            this.reacquisition === reacquisition &&
            this.scopedRecovery &&
            failure
          ) {
            if (!failure.demand || !this.isAbandonedDemand(failure.demand))
              throw failure.error
            // Retirement already queued reconsideration. Wait for it before
            // trusting the cache or reporting another retained failure.
            await this.applyMutex.run(() => {})
          }
          continue
        }
        let application = await flush()
        // A broadcast whose reload waits for a reserved commit has not applied
        // yet, so the load waits with it, including when the reservation ends
        // before this check. Notices behind a head that does not wait arrived
        // after this flush and are not the owner's.
        for (;;) {
          const head = this.queuedTxCommitted[0]
          if (!head?.waitsForReservedCommit) break
          const reservation = this.waitForReservedCommit?.()
          await reservation
          application = await flush()
          // With no reservation left, a head still queued is held by other work,
          // such as a claim recovery, which flushes it.
          if (
            this.queuedTxCommitted[0] === head &&
            !this.waitForReservedCommit?.()
          )
            break
        }
        // The claim can expire while the apply turn waits. Admit it here,
        // then flush again against the renewed or replaced storage route.
        if (this.hasExpiredCacheClaim() || this.cacheClaimRecovery) {
          await this.ensureCacheClaimActive()
          continue
        }
        if (!this.reacquisition) {
          const recoverySequence = this.scopedRecoverySequence
          if (application && application.sequence > appliedCursor)
            await application.receipt
          if (recoverySequence === this.scopedRecoverySequence) break
        }
      }
      // A broadcast that failed to apply made the runtime terminal; its rows
      // are not visible, so the load must not settle successfully.
      this.throwIfTerminal()
    } catch (error) {
      // A terminal runtime releases the acquisition the owner granted the
      // load. Otherwise, as after a failed ensure, the demand retries.
      if (this.getCurrentTerminalFailure()) this.unloadSubset(options)
      else if (!this.reacquisition?.failure)
        this.queueRemoteSubsetEnsure(options)
      throw error
    }
  }

  private clearSyncControls(): void {
    this.syncControls = {
      begin: null,
      write: null,
      commit: null,
      truncate: null,
      metadata: null,
      fail: null,
    }
  }

  isHydratingNow(): boolean {
    return this.hydratingGeneration === this.lifecycleGeneration
  }

  getHydrationSequence(): number {
    return this.hydrationSequence
  }

  getCurrentTerminalFailure(): { error: unknown } | undefined {
    const failure = this.terminalFailure
    return failure?.lifecycleGeneration === this.lifecycleGeneration
      ? failure
      : undefined
  }

  // A reset or a new lifecycle makes an in-flight load obsolete (law 6 in
  // `ARCHITECTURE.md`), so its settlement cannot record coverage.
  captureResetEpoch(): () => boolean {
    const { lifecycleGeneration, resetSequence, sourceTruncateGeneration } =
      this
    return () =>
      lifecycleGeneration === this.lifecycleGeneration &&
      resetSequence === this.resetSequence &&
      sourceTruncateGeneration === this.sourceTruncateGeneration
  }

  getLifecycleGeneration(): number {
    return this.lifecycleGeneration
  }

  private throwIfLifecycleReplaced(lifecycleGeneration: number): void {
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      throw new SyncTransactionAbortedError()
    }
  }

  private throwIfTerminal(): void {
    const failure = this.getCurrentTerminalFailure()
    if (failure) throw failure.error
  }

  private markTerminalFailure(
    error: unknown,
    lifecycleGeneration = this.lifecycleGeneration,
  ): unknown {
    if (lifecycleGeneration !== this.lifecycleGeneration) {
      return error
    }

    const existing = this.getCurrentTerminalFailure()
    if (existing) {
      return existing.error
    }

    this.terminalFailure = { lifecycleGeneration, error }
    this.persistedReadiness?.set({ status: `error`, error })
    this.pendingRemoteSubsetEnsures.clear()
    this.queuedTxCommitted.length = 0
    if (this.remoteEnsureRetryTimer !== null) {
      clearTimeout(this.remoteEnsureRetryTimer)
      this.remoteEnsureRetryTimer = null
    }
    this.rejectQueuedHydrationTransactions(error)
    this.reportSyncError(error)
    return error
  }

  isScopedRecoveryPending(): boolean {
    return this.scopedRecoveryPending
  }

  hasBoundCollection(): boolean {
    return this.boundCollection !== null
  }

  setCollection(
    collection: Collection<T, TKey, PersistedCollectionUtils>,
    syncControls: SyncControlFns<T, TKey>,
  ): void {
    if (
      (
        collection.config as typeof collection.config & {
          [collectionOptionsClaim]?: unknown
        }
      )[collectionOptionsClaim] !== this.optionsClaim
    ) {
      throw new InvalidPersistedCollectionConfigError(
        `Persisted sync belongs to its options Collection`,
      )
    }
    if (this.boundCollection && this.boundCollection !== collection) {
      throw new InvalidPersistedCollectionConfigError(
        `Persisted options cannot own more than one Collection`,
      )
    }

    const previousCollection = this.collection
    const previousControls = this.syncControls
    this.setSyncControls(syncControls)
    this.runWrittenKeys.clear()
    this.runMetadataWriters.clear()
    this.rowKnownAt.clear()
    this.metadataKnownAt.clear()
    this.runWritesUnknown = false
    this.peerWritesUnknown = false
    this.keysKnownSincePeerWrites.clear()
    if (this.collection === collection) {
      this.boundCollection ??= collection
      return
    }
    this.collection = collection
    try {
      if (
        !this.persistence.adapter.claimCacheGeneration ||
        this.mode !== `sync-present` ||
        this.syncMode !== `on-demand`
      ) {
        this.attachCoordinatorSubscription()
      }
    } catch (error) {
      this.collection = previousCollection
      this.syncControls = previousControls
      throw error
    }
    this.boundCollection ??= collection
  }

  getLeadershipState(): PersistedCollectionLeadershipState {
    return {
      nodeId: this.persistence.coordinator.getNodeId(),
      isLeader: this.persistence.coordinator.isLeader(this.storageCollectionId),
    }
  }

  private runInHydrationScope<TResult>(
    task: (adapter: HydrationPersistenceAdapter) => Promise<TResult>,
    adapter: HydrationPersistenceAdapter = this.persistence.adapter,
  ): Promise<TResult> {
    if (adapter.runInHydrationScope) {
      return adapter.runInHydrationScope(task)
    }
    return Promise.resolve().then(() => task(adapter))
  }

  async ensureStarted(): Promise<void> {
    this.throwIfTerminal()
    if (this.startPromise) {
      return this.startPromise
    }

    const lifecycleGeneration = this.lifecycleGeneration
    this.startupCacheGenerationRotated = false
    const isRestart = this.hasAttemptedStartup
    this.hasAttemptedStartup = true
    let resolveStartupMetadata!: () => void
    let rejectStartupMetadata!: (error: unknown) => void
    this.startupMetadataPromise = new Promise<void>((resolve, reject) => {
      resolveStartupMetadata = resolve
      rejectStartupMetadata = reject
    })
    void this.startupMetadataPromise.catch(() => undefined)

    this.startPromise = (async () => {
      await this.claimCacheGeneration(lifecycleGeneration)
      if (lifecycleGeneration !== this.lifecycleGeneration) {
        resolveStartupMetadata()
        return
      }
      let metadataExpired = false
      const loadStartupMetadata = async (
        adapter: HydrationPersistenceAdapter,
      ) => {
        if (lifecycleGeneration !== this.lifecycleGeneration) {
          resolveStartupMetadata()
          return false
        }

        try {
          if (
            !(await this.loadStartupMetadataInternal(
              lifecycleGeneration,
              adapter,
            ))
          ) {
            metadataExpired = true
            return false
          }
          return lifecycleGeneration === this.lifecycleGeneration
        } catch (error) {
          // SQLite can reject its second claim check after a startup read
          // entered with a live claim. That old cache cannot authorize source
          // entry; rotate it after the hydration scope releases its scheduler.
          if (this.cacheGenerationClaim && this.hasExpiredCacheClaim()) {
            metadataExpired = true
            return false
          }
          rejectStartupMetadata(error)
          throw error
        }
      }

      let startup:
        | {
            appliedCursor: number | undefined
            indexBootstrapSnapshot: Array<CollectionIndexMetadata>
            completedLocalIndexSignatures: Set<string>
          }
        | undefined
      const scheduleStartupAsOneHydrate =
        this.persistence.adapter.runInHydrationScope !== undefined &&
        (!isRestart ||
          (this.persistence.adapter.isHydrationScopeScheduled?.() ?? true))
      for (;;) {
        metadataExpired = false
        const storageAtAttempt = this.storageCollectionId
        if (scheduleStartupAsOneHydrate) {
          startup = await this.applyMutex.run(async () => {
            const result = await this.runInHydrationScope(async (adapter) => {
              if (!(await loadStartupMetadata(adapter))) return undefined
              return this.startInternal(
                lifecycleGeneration,
                adapter,
                resolveStartupMetadata,
              )
            })
            if (lifecycleGeneration === this.lifecycleGeneration) {
              await this.flushQueuedTxCommittedUnsafe()
            }
            return result
          })
        } else if (this.persistence.adapter.runInHydrationScope) {
          // Preserve the existing unscheduled-adapter lifecycle contract: a
          // replacement upstream may start while stale hydration is settling,
          // so this restart takes no mutex and waits for no scheduler. One
          // scope still marks both startup reads as queued work, which an
          // election term must not run ahead of.
          startup = await this.runInHydrationScope(async (adapter) =>
            (await loadStartupMetadata(adapter))
              ? this.startInternal(
                  lifecycleGeneration,
                  adapter,
                  resolveStartupMetadata,
                )
              : undefined,
          )
          if (startup && lifecycleGeneration === this.lifecycleGeneration) {
            await this.flushQueuedTxCommittedUnsafe()
          }
        } else if (await loadStartupMetadata(this.persistence.adapter)) {
          // An adapter without a hydration scope reads directly.
          startup = await this.startInternal(
            lifecycleGeneration,
            this.persistence.adapter,
            resolveStartupMetadata,
          )
          if (lifecycleGeneration === this.lifecycleGeneration) {
            await this.flushQueuedTxCommittedUnsafe()
          }
        }
        if (
          this.cacheGenerationClaim &&
          this.syncMode === `on-demand` &&
          // Hydration may have changed this through loadStartupMetadata().
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          !metadataExpired
        ) {
          // Source entry must wait until any private rotation started during
          // index bootstrap has settled. The source has no restart capability
          // until its sync callback returns.
          await this.ensureCacheClaimActive()
          metadataExpired = storageAtAttempt !== this.storageCollectionId
        }
        if (!metadataExpired) break
        // A startup read cannot reacquire the claim inside its hydration
        // scope: claim acquisition uses the regular scheduler lane.
        await this.ensureCacheClaimActive()
        if (lifecycleGeneration !== this.lifecycleGeneration) {
          resolveStartupMetadata()
          return
        }
      }
      if (
        this.cacheGenerationClaim &&
        this.syncMode === `on-demand` &&
        lifecycleGeneration === this.lifecycleGeneration
      ) {
        resolveStartupMetadata()
      }
      if (
        startup !== undefined &&
        lifecycleGeneration === this.lifecycleGeneration
      ) {
        await this.requestCoordinatorPersistedIndexes(
          startup.indexBootstrapSnapshot,
          startup.completedLocalIndexSignatures,
        )
        if (
          startup.appliedCursor !== undefined &&
          lifecycleGeneration === this.lifecycleGeneration
        ) {
          await this.waitForAppliedReceiptsAfter(
            startup.appliedCursor,
            `accepted`,
          )
        }
      }
      if (lifecycleGeneration === this.lifecycleGeneration) {
        this.startupSettled = true
        this.persistedReadiness?.set({ status: `ready` })
      }
      resolveStartupMetadata()
    })().catch((error) => {
      rejectStartupMetadata(error)
      throw this.markTerminalFailure(error, lifecycleGeneration)
    })
    void this.startPromise.catch(() => undefined)
    return this.startPromise
  }

  ensureResumeBaselineHydrated(): Promise<void> {
    this.throwIfTerminal()
    if (this.resumeBaselinePromise) {
      return this.resumeBaselinePromise
    }

    const lifecycleGeneration = this.lifecycleGeneration
    this.resumeBaselinePromise = (async () => {
      await this.ensureStarted()
      if (lifecycleGeneration !== this.lifecycleGeneration) return
      if (this.syncMode !== `on-demand`) return
      if (this.scopedRecovery) return

      const appliedCursor = await this.runHydrationTurn(async () => {
        const result = await this.runInHydrationScope((adapter) =>
          this.hydrateBaseline(lifecycleGeneration, adapter),
        )
        if (lifecycleGeneration === this.lifecycleGeneration) {
          await this.flushQueuedTxCommittedUnsafe()
        }
        return result
      })
      if (appliedCursor === false) {
        // Rotation needs the apply mutex, so recover only after releasing it.
        await this.ensureCacheClaimActive()
        return
      }
      if (
        appliedCursor !== undefined &&
        lifecycleGeneration === this.lifecycleGeneration
      ) {
        await this.waitForAppliedReceiptsAfter(appliedCursor, `accepted`)
      }
    })().catch((error) => {
      throw this.markTerminalFailure(error, lifecycleGeneration)
    })
    return this.resumeBaselinePromise
  }

  ensureResumeBaselineCertified(): Promise<void> {
    if (this.resumeCertificationPromise) {
      return this.resumeCertificationPromise
    }

    const lifecycleGeneration = this.lifecycleGeneration
    this.resumeCertificationPromise = (async () => {
      await this.ensureStarted()
      if (lifecycleGeneration !== this.lifecycleGeneration) return
      if (this.scopedRecovery) return

      const storageCollectionId = this.storageCollectionId
      const claimId = this.cacheGenerationClaim?.claimId
      const certificationIsCurrent = () =>
        lifecycleGeneration === this.lifecycleGeneration &&
        !this.scopedRecovery &&
        storageCollectionId === this.storageCollectionId &&
        claimId === this.cacheGenerationClaim?.claimId
      let snapshot: Awaited<
        ReturnType<PersistenceAdapter[`loadResumeSnapshot`]>
      >
      try {
        snapshot = await this.persistence.adapter.loadResumeSnapshot(
          this.storageTargetFor(storageCollectionId, claimId),
          {
            requiredIndexSignatures: this.getRequiredIndexSignatures(),
            includeRows: false,
            cacheGenerationClaimId: claimId,
          },
        )
      } catch (error) {
        if (!certificationIsCurrent()) return
        if (!claimId || !this.hasExpiredCacheClaim()) throw error
        await this.ensureCacheClaimActive()
        return
      }
      if (!certificationIsCurrent()) return
      if (claimId && !(await this.renewCacheClaim(this.persistence.adapter))) {
        await this.ensureCacheClaimActive()
        return
      }
      if (!certificationIsCurrent()) return
      this.bindResumeSnapshotEvidence(snapshot)
    })()
    return this.resumeCertificationPromise
  }

  getKeySetEvidence(): PersistedKeySetEvidence | undefined {
    return this.persistedKeySetEvidence
  }

  supportsSourceProgress(): boolean {
    return this.persistence.adapter.supportsSourceProgress === true
  }

  supportsSourceProgressAdmission(): boolean {
    return this.persistence.adapter.supportsSourceProgressAdmission === true
  }

  async readSourceProgress(key: string, restore?: boolean) {
    const read = (adapter: HydrationPersistenceAdapter) =>
      adapter.loadResumeSnapshot(this.storageTargetFor(), {
        includeRows: restore === true,
      })
    const generation = this.lifecycleGeneration
    const snapshot = restore
      ? await this.runHydrationTurn(() =>
          this.runInHydrationScope(async (adapter) => {
            this.beginHydrationCycle()
            const baseline = await read(adapter)
            if (generation !== this.lifecycleGeneration) return baseline
            // A continuation can skip every change before its token. Restore
            // the rows from the same SQLite read that returned that token.
            const rows = baseline.rows as Array<{
              key: TKey
              value: T
              metadata?: unknown
            }>
            this.peerWritesUnknown = true
            this.keysKnownSincePeerWrites.clear()
            const byKey = new Map(rows.map((row) => [row.key, row]))
            // Rows that storage itself reports as physically lost cannot
            // replace the established public result; the read returns an
            // incompatible token, so the source takes a fresh snapshot.
            if (
              baseline.keySet?.status !== `incompatible` &&
              !this.matchesCollectionSnapshot(
                byKey,
                baseline.collectionMetadata,
              )
            )
              await this.acceptPeerNoticeReceipt(
                this.replaceCollectionSnapshot(
                  rows,
                  baseline.collectionMetadata,
                  false,
                ),
              )
            if (generation === this.lifecycleGeneration) {
              this.observeStreamPosition(
                baseline.latestTerm,
                baseline.latestSeq,
                baseline.latestRowVersion,
              )
              this.advancePublicRowVersion(baseline.latestRowVersion)
            }
            return baseline
          }),
        )
      : await read(this.persistence.adapter)
    const token = snapshot.collectionMetadata.find(
      (entry) => entry.key === key,
    )?.value
    return {
      token: typeof token === `string` ? token : undefined,
      compatible:
        snapshot.sourceProgressCompatible === true &&
        snapshot.keySet?.status === `consistent`,
    }
  }

  hasAppliedSourcePrefix(prefix: SyncPersistenceSourcePrefix<TKey>) {
    return (
      this.persistence.adapter.hasAppliedSourcePrefix?.(
        this.storageTargetFor(),
        prefix,
      ) ?? Promise.resolve(false)
    )
  }

  getSourceProgressCompatible(): boolean | undefined {
    return this.sourceProgressCompatible
  }

  hasManagedCacheGeneration(): boolean {
    return this.cacheGenerationClaim !== undefined
  }

  hasRotatedStartupCacheGeneration(): boolean {
    return this.startupCacheGenerationRotated
  }

  private openReacquisition(): NonNullable<typeof this.reacquisition> {
    const previous = this.reacquisition
    let resolve!: () => void
    const reacquisition: NonNullable<typeof this.reacquisition> = {
      done: new Promise<void>((done) => {
        resolve = done
      }),
      finish: (failure) => {
        if (failure && this.reacquisition !== reacquisition) return
        reacquisition.failure = failure
        if (!failure) {
          if (this.reacquisition === reacquisition)
            this.reacquisition = undefined
          reacquisition.disposeRetirement?.()
        }
        resolve()
      },
    }
    this.reacquisition = reacquisition
    previous?.finish()
    return reacquisition
  }

  private isAbandonedDemand(options: LoadSubsetOptions): boolean {
    return (
      options.signal?.aborted === true || !this.rotatedAcquisitions.has(options)
    )
  }

  async startScopedRecovery(resetMetadata?: {
    key: string
    value: unknown
  }): Promise<void> {
    this.throwIfTerminal()
    this.clearCacheClaimRenewal()
    const lifecycleGeneration = this.lifecycleGeneration
    const restartSource = this.restartSourceAfterScopedRecovery
    // Invalidate an in-flight old-cache read before yielding to the mutex.
    this.scopedRecovery = true
    this.scopedRecoveryPending = true
    const recoverySequence = ++this.scopedRecoverySequence
    const reacquisition = this.openReacquisition()
    this.hydratedDemands.clear()
    this.resetSequence++
    let resolveCacheRotated: (() => void) | undefined
    let rejectCacheRotated: ((error: unknown) => void) | undefined
    let sourceRestart: Promise<void> | undefined
    try {
      if (restartSource) {
        const cacheRotated = new Promise<void>((resolve, reject) => {
          resolveCacheRotated = resolve
          rejectCacheRotated = reject
        })
        void cacheRotated.catch(() => undefined)
        // The source must retire old callbacks before this call returns.
        sourceRestart = Promise.resolve(restartSource(cacheRotated))
        void sourceRestart.catch(() => undefined)
      }
      const rotatedGeneration = await this.applyMutex.run(async () => {
        let generationRotated = false
        this.throwIfLifecycleReplaced(lifecycleGeneration)
        const claim = this.cacheGenerationClaim
        if (claim && this.persistence.adapter.rotateCacheGeneration) {
          const previousStorageId = claim.storageCollectionId
          const rotated = await this.persistence.adapter.rotateCacheGeneration(
            this.collectionId,
            claim.claimId,
            resetMetadata,
            previousStorageId,
          )
          if (lifecycleGeneration !== this.lifecycleGeneration) {
            // Cleanup released the old claim while rotation was in flight.
            // The returned claim belongs to this abandoned recovery too.
            await this.persistence.adapter.releaseCacheGenerationClaim?.(
              rotated.claimId,
            )
            throw new SyncTransactionAbortedError()
          }
          for (const options of this.activeSubsets.values()) {
            // The retired generation has a separate coordinator route. A
            // paused old leader cannot hold up the new cache's demands.
            void this.persistence.coordinator
              .requestReleaseRemoteSubset(
                previousStorageId,
                this.rotatedAcquisitions.get(options) ?? options,
              )
              .catch(() => undefined)
            if (options.signal?.aborted) {
              this.rotatedAcquisitions.delete(options)
              continue
            }
            this.rotatedAcquisitions.set(options, {
              ...options,
              refetch: true,
            })
          }
          this.remoteSubsetOwnerUnsubscribe?.()
          this.remoteSubsetOwnerUnsubscribe = null
          this.coordinatorUnsubscribe?.()
          this.coordinatorUnsubscribe = null
          this.cacheGenerationClaim = rotated
          reacquisition.rotatedStorageId = rotated.storageCollectionId
          generationRotated = true
          this.latestTerm = 0
          this.latestSeq = 0
          this.latestRowVersion = 0
          this.publicRowVersion = 0
          this.sourceCommitsBeyondGap.clear()
          this.resetTermFence = undefined
          this.localTerm = 1
          this.localSeq = 0
          this.localRowVersion = 0
          this.queuedTxCommitted.length = 0
          this.peerNoticeReceipt = undefined
          this.persistedResumeGeneration = undefined
          this.persistedKeySetEvidence = { status: `incompatible` }
          this.resumeCertificationPromise = null
          this.resumeGenerationOwner = Symbol(
            `persisted resume generation owner`,
          )
          this.attachCoordinatorSubscription()
          if (this.remoteSubsetOwner) {
            this.registerRemoteSubsetOwner(this.remoteSubsetOwner)
          }
        }
        if (this.syncControls.begin && this.syncControls.commit) {
          const applied = this.withInternalApply(() => {
            this.syncControls.begin?.()
            this.syncControls.truncate?.()
            if (resetMetadata) {
              this.syncControls.metadata?.collection.set(
                resetMetadata.key,
                resetMetadata.value,
              )
            }
            return this.syncControls.commit?.() ?? true
          })
          await whenSyncAccepted(applied)
          if (
            !this.cacheGenerationClaim &&
            recoverySequence === this.scopedRecoverySequence
          ) {
            this.scopedRecoveryPending = false
          }
          await this.runInHydrationScope(async (adapter) => {
            if (this.recoverQueuedAfterLocalLoadFailure) {
              this.recoverQueuedAfterLocalLoadFailure = false
              await this.applyBufferedTransactionsWithBaselineUnsafe(
                lifecycleGeneration,
                adapter,
              )
            } else {
              await this.flushQueuedHydrationTransactionsUnsafe(adapter)
            }
          })
          await this.flushQueuedTxCommittedUnsafe()
        }
        if (recoverySequence === this.scopedRecoverySequence) {
          // Older overlapping rotations leave quarantine in place. The final
          // rotation rebuilds the current index registry before releasing the
          // mutex; later index events can then target only its storage ID.
          this.scopedRecoveryPending = false
          if (this.cacheGenerationClaim) {
            const currentIndexes = this.collection?.getIndexMetadata() ?? []
            const completedIndexes = await this.bootstrapPersistedIndexes(
              currentIndexes,
              this.persistence.adapter,
            )
            await this.requestCoordinatorPersistedIndexes(
              currentIndexes,
              completedIndexes,
            )
          }
          if (
            generationRotated &&
            recoverySequence === this.scopedRecoverySequence &&
            this.canRouteRemoteDemandThroughCoordinator() &&
            !this.persistence.coordinator.isLeader(this.storageCollectionId)
          ) {
            for (const options of this.activeSubsets.values()) {
              const waiting = this.remoteSubsetLoadWaits.get(options)
              if (
                waiting &&
                !this.isAbandonedDemand(options) &&
                waiting.storageId !== this.storageCollectionId
              )
                waiting.supersede()
            }
          }
        }
        return generationRotated
      })
      this.throwIfLifecycleReplaced(lifecycleGeneration)
      resolveCacheRotated?.()
      await sourceRestart
      if (
        recoverySequence === this.scopedRecoverySequence &&
        this.cacheGenerationClaim
      ) {
        this.scheduleCacheClaimRenewal(this.cacheGenerationClaim)
      }
      // A newer rotation owns reacquisition of the active demands. Dispatching
      // them from this older recovery would fetch against its pending cache.
      if (recoverySequence !== this.scopedRecoverySequence) return
      // Only a fresh follower generation contains exclusively the elected
      // owner's evidence. Old caches and leader recoveries remain quarantined.
      const followsLeader =
        rotatedGeneration &&
        this.canRouteRemoteDemandThroughCoordinator() &&
        !this.persistence.coordinator.isLeader(this.storageCollectionId)
      const reacquiring: Array<{
        options: LoadSubsetOptions
        ensure: Promise<void>
      }> = []
      for (const options of this.activeSubsets.values()) {
        if (options.signal?.aborted) continue
        const rotatedOptions = this.rotatedAcquisitions.get(options)
        if (rotatedOptions) {
          const ensure = this.ensureRotatedRemoteSubset(rotatedOptions, options)
          reacquiring.push({ options, ensure })
          const waiting = this.remoteSubsetLoadWaits.get(options)
          if (
            followsLeader &&
            waiting &&
            waiting.storageId !== this.storageCollectionId
          )
            waiting.supersede()
          void ensure.catch((error) => {
            if (
              recoverySequence === this.scopedRecoverySequence &&
              !this.isAbandonedDemand(options)
            )
              this.reportSyncError(error, `remote`, lifecycleGeneration)
          })
        } else if (!followsLeader) {
          this.refreshScopedSubsets()
          break
        }
        // Demand admitted after a fresh cache bound starts on that route.
        // Its own load awaits application. It has no old acquisition to replace.
      }
      // A released demand owes no result even if its coordinator promise
      // ignores cancellation. Retire that obligation independently of transport.
      // A rejection keeps quarantine only while its demand is retained.
      // Keep the retirement listeners until the generation earns trust or
      // retires, even after its original caller received the rejection.
      const retirements = new Map<LoadSubsetOptions, () => void>()
      let outcomes: Array<PromiseSettledResult<void>> | undefined
      const reconsider = (results: Array<PromiseSettledResult<void>>) =>
        this.applyMutex
          .run(async () => {
            if (this.reacquisition !== reacquisition) return
            const failedIndex = results.findIndex(
              (result, index) =>
                result.status === `rejected` &&
                !this.isAbandonedDemand(reacquiring[index]!.options),
            )
            const rejected = results[failedIndex]
            const failure =
              rejected?.status === `rejected`
                ? {
                    error: rejected.reason,
                    demand: reacquiring[failedIndex]!.options,
                  }
                : undefined
            if (followsLeader && !failure) this.scopedRecovery = false
            reacquisition.finish(failure)
            await this.flushQueuedTxCommittedUnsafe()
          })
          .catch((error) =>
            this.markTerminalFailure(error, lifecycleGeneration),
          )
      const retire = (options: LoadSubsetOptions) => {
        const end = retirements.get(options)
        if (!end) return
        retirements.delete(options)
        end()
        const key = this.getSubsetKey(options)
        if (options.signal?.aborted && this.activeSubsets.get(key) === options)
          this.activeSubsets.delete(key)
        if (outcomes) void reconsider(outcomes)
      }
      reacquisition.retire = retire
      reacquisition.disposeRetirement = () => {
        for (const end of retirements.values()) end()
        retirements.clear()
      }
      const settled = followsLeader
        ? Promise.allSettled(
            reacquiring.map(({ options, ensure }) => {
              let release!: () => void
              const retirement = new Promise<void>((resolve) => {
                release = resolve
              })
              const abort = () => retire(options)
              retirements.set(options, () => {
                options.signal?.removeEventListener(`abort`, abort)
                release()
              })
              options.signal?.addEventListener(`abort`, abort, { once: true })
              if (this.isAbandonedDemand(options)) retire(options)
              return Promise.race([ensure, retirement])
            }),
          )
        : Promise.resolve([])
      void settled.then((results) => {
        outcomes = results
        return reconsider(results)
      })
    } catch (error) {
      rejectCacheRotated?.(error)
      reacquisition.finish({ error })
      // The retired recovery still rejects its caller, but no longer owns
      // the current runtime's terminal state.
      throw recoverySequence === this.scopedRecoverySequence
        ? this.markTerminalFailure(error, lifecycleGeneration)
        : error
    }
  }

  getResumeGenerationOwner(): symbol {
    return this.resumeGenerationOwner
  }

  private async hydrateBaseline(
    lifecycleGeneration: number,
    adapter: HydrationPersistenceAdapter,
  ): Promise<number | undefined | false> {
    if (lifecycleGeneration !== this.lifecycleGeneration) return undefined

    // The baseline shares the unconstrained demand key. Its lease is never
    // released, and every reload rereads it, so that coverage stays valid.
    const baseline = {}
    this.activeSubsets.set(this.getSubsetKey(baseline), baseline)
    const appliedCursor = this.appliedReceiptSequence
    const hydrated = await this.hydrateSubsetUnsafe(
      baseline,
      {
        lifecycleGeneration,
        bindKeySetEvidence: true,
      },
      adapter,
    )
    if (!hydrated) return false
    return lifecycleGeneration === this.lifecycleGeneration
      ? appliedCursor
      : undefined
  }

  async ensureStartupMetadataLoaded(): Promise<void> {
    this.throwIfTerminal()
    if (this.startupMetadataPromise) {
      return this.startupMetadataPromise
    }

    void this.ensureStarted()
    return this.startupMetadataPromise!
  }

  private async startInternal(
    lifecycleGeneration: number,
    adapter: HydrationPersistenceAdapter,
    onStartupMetadataLoaded: () => void,
  ): Promise<
    | {
        appliedCursor: number | undefined
        indexBootstrapSnapshot: Array<CollectionIndexMetadata>
        completedLocalIndexSignatures: Set<string>
      }
    | undefined
  > {
    if (lifecycleGeneration !== this.lifecycleGeneration) return undefined

    const indexBootstrapSnapshot = this.collection?.getIndexMetadata() ?? []
    this.attachIndexLifecycleListeners()
    const completedLocalIndexSignatures = await this.bootstrapPersistedIndexes(
      indexBootstrapSnapshot,
      adapter,
    )
    if (lifecycleGeneration !== this.lifecycleGeneration) return undefined

    // Eager and unmanaged sources start at the hydrate boundary so their first
    // transaction binds to its sequence. A managed on-demand source waits
    // until the scope exits and any concurrent private rotation settles.
    if (!this.cacheGenerationClaim || this.syncMode !== `on-demand`) {
      onStartupMetadataLoaded()
    }
    const appliedCursor =
      this.syncMode !== `on-demand`
        ? await this.hydrateBaseline(lifecycleGeneration, adapter)
        : undefined
    return lifecycleGeneration === this.lifecycleGeneration
      ? {
          appliedCursor: appliedCursor === false ? undefined : appliedCursor,
          indexBootstrapSnapshot,
          completedLocalIndexSignatures,
        }
      : undefined
  }

  private async loadStartupMetadataInternal(
    lifecycleGeneration: number,
    adapter: HydrationPersistenceAdapter,
  ): Promise<boolean> {
    const claimId = this.cacheGenerationClaim?.claimId
    const storageCollectionId = this.storageCollectionId
    const resetSequence = this.resetSequence
    const snapshotIsCurrent = () =>
      lifecycleGeneration === this.lifecycleGeneration &&
      claimId === this.cacheGenerationClaim?.claimId &&
      storageCollectionId === this.storageCollectionId &&
      resetSequence === this.resetSequence
    const snapshot = await adapter.loadResumeSnapshot(
      this.storageTargetFor(storageCollectionId, claimId),
      { includeRows: false },
    )
    // Both the read and the renewal can outlive this epoch.
    const admitted =
      snapshotIsCurrent() &&
      (!claimId ||
        ((await this.renewCacheClaim(adapter)) && snapshotIsCurrent()))
    if (admitted) {
      this.persistedResumeGeneration =
        this.getResumeSnapshotGeneration(snapshot)
      this.advancePublicRowVersion(snapshot.latestRowVersion)
      this.persistedKeySetEvidence = snapshot.keySet
      this.sourceProgressCompatible = snapshot.sourceProgressCompatible
      this.observeStreamPosition(
        snapshot.latestTerm,
        snapshot.latestSeq,
        snapshot.latestRowVersion,
      )
      await whenSyncAccepted(
        this.replaceCollectionMetadataSnapshot(snapshot.collectionMetadata),
      )
    }
    return admitted
  }

  private replaceCollectionMetadataSnapshot(
    collectionMetadata: Array<{ key: string; value: unknown }>,
  ): SyncAppliedReceipt {
    if (
      !this.syncControls.begin ||
      !this.syncControls.commit ||
      !this.syncControls.metadata
    ) {
      return true
    }

    return this.withInternalApply(() => {
      this.syncControls.begin?.()
      this.applyCollectionMetadataSnapshot(collectionMetadata)
      return this.syncControls.commit?.() ?? true
    })
  }

  private applyCollectionMetadataSnapshot(
    collectionMetadata: Array<{ key: string; value: unknown }>,
  ): void {
    const metadata = this.syncControls.metadata
    if (!metadata) return
    const next = new Map(
      collectionMetadata.map(({ key, value }) => [key, value]),
    )
    for (const { key } of metadata.collection.list()) {
      if (!next.has(key)) metadata.collection.delete(key)
    }
    for (const [key, value] of next) metadata.collection.set(key, value)
  }

  async loadSubset(
    options: LoadSubsetOptions,
    upstreamLoadSubset?: LoadSubsetFn,
    onHydrationStarted?: () => void,
    isDemandRetained?: () => boolean,
  ): Promise<void> {
    const startedAt = Date.now()
    this.throwIfTerminal()
    await this.ensureCacheClaimActive()
    // The caller can retire demand while claim renewal or rotation is awaited.
    // No acquisition may start after that retirement.
    if (options.signal?.aborted || (isDemandRetained && !isDemandRetained()))
      return
    const lifecycleGeneration = this.lifecycleGeneration
    const subsetKey = this.getSubsetKey(options)
    const truncateGeneration = this.sourceTruncateGeneration
    const routeRemoteDemandDuringHydration =
      this.canRouteRemoteDemandThroughCoordinator()
    // Wire admission failures are permanent input errors, not transport retries.
    if (routeRemoteDemandDuringHydration) validateRemoteSubsetOptions(options)
    this.activeSubsets.set(subsetKey, options)
    // Core replaced this retained subscription's physical acquisition when
    // the rotation truncated its rows. Count that replacement in the same
    // elected-owner recovery, and let its caller share the acquisition.
    if (
      loadSubsetsAfterTruncate.has(options) &&
      this.reacquisition?.rotatedStorageId === this.storageCollectionId &&
      !this.persistence.coordinator.isLeader(this.storageCollectionId)
    )
      this.rotatedAcquisitions.set(options, { ...options, refetch: true })
    // An aborted demand is not active, even while it waits for its turn.
    const retireAbortedDemand = () => {
      if (this.activeSubsets.get(subsetKey) === options) {
        this.activeSubsets.delete(subsetKey)
      }
    }
    options.signal?.addEventListener(`abort`, retireAbortedDemand, {
      once: true,
    })
    const appliedCursor = this.appliedReceiptSequence
    try {
      const hydrated = await this.runHydrationTurn(
        async (): Promise<boolean | `aborted`> => {
          // The turn may start long after admission, behind other work or a
          // reserved commit; demand retired or cleaned up meanwhile reads
          // nothing.
          if (
            options.signal?.aborted ||
            (isDemandRetained !== undefined && !isDemandRetained())
          ) {
            return `aborted`
          }
          try {
            return await this.runInHydrationScope<boolean | `aborted`>(
              (adapter) => {
                if (options.signal?.aborted) {
                  return Promise.resolve(`aborted`)
                }
                // Until the reserved commit lands, the load can still abort.
                this.throwIfReservedCommitOpen()
                onHydrationStarted?.()
                return this.hydrateSubsetUnsafe(
                  options,
                  {
                    lifecycleGeneration,
                    requestLocalLoadFailure: true,
                    rejectBufferedReplayFailure: true,
                  },
                  adapter,
                )
              },
            )
          } finally {
            if (
              lifecycleGeneration === this.lifecycleGeneration &&
              !this.getCurrentTerminalFailure()
            ) {
              await this.flushQueuedTxCommittedUnsafe()
            }
          }
        },
      )
      if (hydrated === `aborted`) {
        if (this.activeSubsets.get(subsetKey) === options) {
          this.activeSubsets.delete(subsetKey)
        }
        return
      }
      if (!hydrated) {
        // The old cache read is discarded. Recovery reacquires this retained
        // demand under the new storage ID, so await that acquisition rather
        // than starting another source request with old request data.
        await this.ensureCacheClaimActive()
        const rotatedOptions = this.rotatedAcquisitions.get(options)
        if (
          rotatedOptions &&
          this.activeSubsets.get(subsetKey) === options &&
          !options.signal?.aborted
        ) {
          await this.waitForRemoteSubset(options, () =>
            this.ensureRotatedRemoteSubset(rotatedOptions, options),
          )
          if (lifecycleGeneration === this.lifecycleGeneration)
            await this.applyLeaderCommitsBeforeReply(options, appliedCursor)
        }
        return
      }
      if (lifecycleGeneration !== this.lifecycleGeneration) return
      await this.waitForAppliedReceiptsAfter(appliedCursor)
      // Leadership can change while hydration waits. Validate newly remote
      // demand inside the admission cleanup boundary, before retry can own it.
      if (
        !routeRemoteDemandDuringHydration &&
        this.canRouteRemoteDemandThroughCoordinator()
      ) {
        validateRemoteSubsetOptions(options)
      }
    } catch (error) {
      if (this.activeSubsets.get(subsetKey) === options) {
        this.activeSubsets.delete(subsetKey)
      }
      throw error
    } finally {
      options.signal?.removeEventListener(`abort`, retireAbortedDemand)
    }

    if (
      options.signal?.aborted ||
      this.activeSubsets.get(this.getSubsetKey(options)) !== options
    ) {
      if (
        options.signal?.aborted &&
        this.activeSubsets.get(subsetKey) === options
      ) {
        this.activeSubsets.delete(subsetKey)
      }
      return
    }

    if (this.canRouteRemoteDemandThroughCoordinator()) {
      try {
        const rotatedOptions = this.rotatedAcquisitions.get(options)
        await this.waitForRemoteSubset(options, () =>
          rotatedOptions && this.reacquisition
            ? this.ensureRotatedRemoteSubset(rotatedOptions, options)
            : this.ensureRemoteSubset(
                rotatedOptions ?? options,
                this.storageCollectionId,
                () =>
                  !options.signal?.aborted &&
                  this.activeSubsets.get(subsetKey) === options &&
                  isDemandRetained?.() !== false,
              ),
        )
      } catch (error) {
        if (
          options.signal?.aborted ||
          (typeof error === `object` &&
            error !== null &&
            `name` in error &&
            error.name === `AbortError`)
        ) {
          this.pendingRemoteSubsetEnsures.delete(this.getSubsetKey(options))
          throw error
        }
        if (!this.reacquisition) this.queueRemoteSubsetEnsure(options)
        throw error
      }
      if (lifecycleGeneration === this.lifecycleGeneration)
        await this.applyLeaderCommitsBeforeReply(options, appliedCursor)
      return
    }

    if (
      truncateGeneration === this.sourceTruncateGeneration &&
      this.activeSubsets.get(subsetKey) === options
    ) {
      this.hydratedDemands.add(getLoadSubsetDemandKey(options))
    }

    if (upstreamLoadSubset) {
      const upstream = (async () => {
        try {
          await upstreamLoadSubset(options)
        } catch (error) {
          this.noteUpstreamLoadFailure(options, error)
          throw error
        }
      })()
      await this.settleCoveredDemand(options, upstream, startedAt)
    }
  }

  // The persisted subset restore of this demand is visible. A covered demand
  // of an opted-in on-demand Collection settles once the wait since the load
  // started has passed or its upstream load has failed. The upstream load
  // keeps running; its rows are ordinary source writes, and a later failure
  // is reported but leaves the demand settled.
  //
  // A refetch starts a new acquisition that waits for its own rows
  // (`ARCHITECTURE.md`, "Demand grouping and ownership"), so coverage never
  // settles it.
  private async settleCoveredDemand(
    options: LoadSubsetOptions,
    upstream: Promise<void>,
    startedAt: number,
  ): Promise<void> {
    // The coverage read below can outlast a fast upstream failure.
    void upstream.catch(() => undefined)
    if (
      !this.persistedReadiness?.onDemand ||
      options.refetch === true ||
      !(await this.isDemandCovered(options))
    ) {
      return upstream
    }
    // A released load owns no wait, even if its source ignores the abort.
    if (options.signal?.aborted) return
    const deadlineAt = startedAt + this.persistedReadiness.networkTimeoutMs
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, deadlineAt - Date.now()))
      const settle = () => {
        clearTimeout(timer)
        resolve()
      }
      options.signal?.addEventListener(`abort`, settle, { once: true })
      void upstream.catch(() => undefined).then(settle)
    })
  }

  // Coverage belongs to one persisted cache generation. A rotation changes
  // the storage ID, so a record that memory still holds from the previous
  // generation does not count.
  private currentCoverageRecord(
    options: LoadSubsetOptions,
  ): { rows: number; keys?: string } | undefined {
    const record = this.syncControls.metadata?.collection.get(
      demandCoverageKey(options),
    ) as { generation?: unknown; rows?: unknown; keys?: string } | undefined
    return record?.generation === this.storageCollectionId &&
      typeof record.rows === `number`
      ? { rows: record.rows, keys: record.keys }
      : undefined
  }

  // The rows that this demand reads from SQLite in the current generation.
  // The read waits behind every source transaction already committed, so it
  // sees their rows durably. Coverage is bookkeeping: a failed read proves
  // nothing and returns undefined, and the load keeps its own outcome. A
  // read under an expired cache claim also starts claim recovery. Scoped
  // recovery leaves the rest of its sync run uncertified, and its persisted
  // subset restore publishes no rows, so no read proves coverage then.
  private async readDemandRows(
    options: LoadSubsetOptions,
  ): Promise<Array<{ key: string | number }> | undefined> {
    if (this.scopedRecovery) return undefined
    try {
      return await this.applyMutex.run(() =>
        this.persistence.adapter.loadSubset(this.storageTargetFor(), options, {
          requiredIndexSignatures: this.getRequiredIndexSignatures(),
          cacheGenerationClaimId: this.cacheGenerationClaim?.claimId,
        }),
      )
    } catch {
      if (this.hasExpiredCacheClaim()) {
        this.scheduleCacheClaimRecovery(this.lifecycleGeneration)
      }
      return undefined
    }
  }

  // A row deleted after the covered load settled, by the source or by
  // retention, leaves fewer rows than coverage recorded, so it no longer
  // proves the demand complete (maintainer decision, 2026-10-26). A window
  // must also hold the same rows.
  private async isDemandCovered(options: LoadSubsetOptions): Promise<boolean> {
    const record = this.currentCoverageRecord(options)
    if (record === undefined) return false
    const rows = await this.readDemandRows(options)
    return (
      rows !== undefined &&
      rows.length >= record.rows &&
      windowKeys(options, rows) === record.keys
    )
  }

  // The coverage record for a load that just settled, or undefined when the
  // current record already says the same.
  async nextCoverageRecord(options: LoadSubsetOptions): Promise<
    | {
        settledAt: number
        generation: string
        rows: number
        keys?: string
      }
    | undefined
  > {
    const rows = await this.readDemandRows(options)
    if (rows === undefined) return undefined
    const keys = windowKeys(options, rows)
    const current = this.currentCoverageRecord(options)
    if (current?.rows === rows.length && current.keys === keys) return undefined
    return {
      settledAt: Date.now(),
      generation: this.storageCollectionId,
      rows: rows.length,
      keys,
    }
  }

  loadHydratedSubset(
    options: LoadSubsetOptions,
    upstreamLoadSubset?: LoadSubsetFn,
  ): true | Promise<void> | undefined {
    const failure = this.getCurrentTerminalFailure()
    if (failure) return Promise.reject(failure.error)
    if (
      this.hasExpiredCacheClaim() ||
      !this.startupSettled ||
      this.isHydratingNow() ||
      this.canRouteRemoteDemandThroughCoordinator() ||
      options.refetch === true ||
      !this.hydratedDemands.has(getLoadSubsetDemandKey(options))
    ) {
      return
    }

    this.activeSubsets.set(this.getSubsetKey(options), options)
    let result: true | Promise<void>
    try {
      result = upstreamLoadSubset?.(options) ?? true
    } catch (error) {
      this.noteUpstreamLoadFailure(options, error)
      return Promise.reject(error)
    }
    if (result === true) {
      return true
    }

    return this.settleCoveredDemand(
      options,
      result.then(
        () => {
          this.queueRemoteSubsetEnsure(options)
        },
        (error: unknown) => {
          this.noteUpstreamLoadFailure(options, error)
          throw error
        },
      ),
      Date.now(),
    )
  }

  private noteUpstreamLoadFailure(
    options: LoadSubsetOptions,
    error: unknown,
  ): void {
    if (
      options.signal?.aborted ||
      (typeof error === `object` &&
        error !== null &&
        `name` in error &&
        error.name === `AbortError`)
    ) {
      this.pendingRemoteSubsetEnsures.delete(this.getSubsetKey(options))
      return
    }
    console.warn(`Failed to trigger remote subset load:`, error)
    this.queueRemoteSubsetEnsure(options)
  }

  noteSourceTruncate(): void {
    this.sourceTruncateGeneration++
    this.hydratedDemands.clear()
  }

  unloadSubset(
    options: LoadSubsetOptions,
    upstreamUnloadSubset?: (options: LoadSubsetOptions) => void,
  ): void {
    const subsetKey = this.getSubsetKey(options)
    this.activeSubsets.delete(subsetKey)
    this.pendingRemoteSubsetEnsures.delete(subsetKey)
    this.remoteSubsetLoadWaits.delete(options)
    const remoteOptions = this.rotatedAcquisitions.get(options) ?? options
    this.rotatedAcquisitions.delete(options)
    this.reacquisition?.retire?.(options)
    const demandKey = getLoadSubsetDemandKey(options)
    const stillActive = Array.from(this.activeSubsets.values()).some(
      (active) => getLoadSubsetDemandKey(active) === demandKey,
    )
    if (!stillActive) this.hydratedDemands.delete(demandKey)
    if (this.mode === `sync-present`) {
      const lifecycleGeneration = this.lifecycleGeneration
      void this.persistence.coordinator
        .requestReleaseRemoteSubset(this.storageCollectionId, remoteOptions)
        .catch((error) => {
          this.reportSyncError(error, `remote`, lifecycleGeneration)
        })
    }
    // The adapter's own unloadSubset, called as core calls it: a throw
    // reaches core, which reports the contract breach uncaught. A returned
    // rejection is the same breach.
    void Promise.resolve(
      (
        upstreamUnloadSubset as
          ((options: LoadSubsetOptions) => unknown) | undefined
      )?.(options),
    ).catch(reportUncaught)
  }

  async forceReloadSubset(options: LoadSubsetOptions): Promise<void> {
    this.throwIfTerminal()
    await this.ensureCacheClaimActive()
    const lifecycleGeneration = this.lifecycleGeneration
    // A one-shot refresh does not acquire an enduring subscription lease.
    // Only a sync-absent Collection exposes it, so no reservation can be open.
    const hydrated = await this.applyMutex.run(async () => {
      const result = await this.runInHydrationScope((adapter) =>
        this.hydrateSubsetUnsafe(
          options,
          {
            lifecycleGeneration,
            rejectBufferedReplayFailure: true,
          },
          adapter,
        ),
      )
      if (lifecycleGeneration === this.lifecycleGeneration) {
        await this.flushQueuedTxCommittedUnsafe()
      }
      return result
    })
    if (!hydrated) await this.ensureCacheClaimActive()
  }

  queueHydrationBufferedTransaction(
    transaction: BufferedSyncTransaction<T, TKey>,
  ): void {
    const failure = this.getCurrentTerminalFailure()
    if (failure) {
      transaction.rejectApplied?.(failure.error)
      return
    }
    transaction.admittedStorageCollectionId = this.storageCollectionId
    this.queuedHydrationTransactions.push(transaction)
  }

  applyHydrationBufferedTransaction(
    transaction: BufferedSyncTransaction<T, TKey>,
  ): Promise<void> {
    const failure = this.getCurrentTerminalFailure()
    if (failure) return Promise.reject(failure.error)
    transaction.admittedStorageCollectionId = this.storageCollectionId
    return this.applyMutex.run(async () => {
      if (transaction.hydrationSequence === undefined) {
        await this.applyBufferedSyncTransactionUnsafe(transaction)
      } else {
        // The read may have failed before installing the partial update's
        // baseline. Reconstruct it at this transaction's actual FIFO turn,
        // after every older source write, using the existing replay rule.
        try {
          this.throwIfTerminal()
          await this.runInHydrationScope((adapter) =>
            this.applyBufferedTransactionsWithBaselineUnsafe(
              transaction.lifecycleGeneration,
              adapter,
              [transaction],
            ),
          )
        } catch (error) {
          throw this.classifyBufferedTransactionFailure(transaction, error)
        }
      }
    })
  }

  normalizeSyncWriteMessage(
    message: ChangeMessageOrDeleteKeyMessage<T, TKey>,
  ): SyncWriteNormalization<T, TKey> {
    if (!this.collection) {
      throw new InvalidPersistedCollectionConfigError(
        `collection must be attached before sync writes are processed`,
      )
    }

    if (`key` in message) {
      const key = message.key
      const previousValue = this.collection.get(key) ?? ({} as T)

      return {
        operation: {
          type: `delete`,
          key,
          value: previousValue,
        },
      }
    }

    // Handle delete messages that include the full value instead of just a key
    // (e.g. from queryCollectionOptions which sends { type: 'delete', value: oldItem })
    if (message.type === `delete`) {
      const key = this.collection.getKeyFromItem(message.value)
      const previousValue = this.collection.get(key) ?? message.value

      return {
        operation: {
          type: `delete`,
          key,
          value: previousValue,
        },
      }
    }

    const key = this.collection.getKeyFromItem(message.value)
    return {
      operation: {
        type: `update`,
        key,
        value: message.value,
        metadata: message.metadata,
      },
    }
  }

  async persistAndConfirmCollectionMutations(
    mutations: Array<PendingMutation<T>>,
    lifecycleGeneration = this.lifecycleGeneration,
  ): Promise<void> {
    this.throwIfTerminal()
    this.throwIfLifecycleReplaced(lifecycleGeneration)
    if (mutations.length === 0) {
      return
    }

    try {
      await this.applyMutex.run(async () => {
        // Startup metadata establishes the durable term/sequence boundary. A
        // mutation admitted before it resolves must wait rather than allocate a
        // default position that can collide with an already-applied transaction.
        await this.ensureStartupMetadataLoaded()
        this.throwIfLifecycleReplaced(lifecycleGeneration)
        const acceptedMutationIds = await this.persistCollectionMutationsUnsafe(
          mutations,
          lifecycleGeneration,
        )
        this.throwIfLifecycleReplaced(lifecycleGeneration)
        const acceptedMutationIdSet = new Set(acceptedMutationIds)
        const acceptedMutations = mutations.filter((mutation) =>
          acceptedMutationIdSet.has(mutation.mutationId),
        )

        if (acceptedMutations.length !== mutations.length) {
          throw new Error(
            `persistence coordinator accepted ${acceptedMutations.length} of ${mutations.length} mutations; partial acceptance is not supported`,
          )
        }

        try {
          await this.confirmMutationsSyncUnsafe(acceptedMutations)
        } catch (error) {
          throw this.markTerminalFailure(error, lifecycleGeneration)
        }
      })
    } catch (error) {
      if (error instanceof PersistedCollectionDurabilityError) {
        throw this.markTerminalFailure(error, lifecycleGeneration)
      }
      throw error
    }
  }

  async acceptTransactionMutations(transaction: {
    mutations: Array<PendingMutation<Record<string, unknown>>>
  }): Promise<void> {
    this.throwIfTerminal()
    const collectionMutations = this.filterMutationsForCollection(
      transaction.mutations,
    )

    if (collectionMutations.length === 0) {
      return
    }

    await this.persistAndConfirmCollectionMutations(collectionMutations)
  }

  cleanup(): Promise<void> {
    this.advanceLifecycle()
    const remoteReleases: Array<Promise<void>> = []
    const failures: Array<unknown> = []
    const attempt = (callback: () => void): void => {
      try {
        callback()
      } catch (error) {
        failures.push(error)
      }
    }

    if (this.mode === `sync-present`) {
      for (const options of this.activeSubsets.values()) {
        attempt(() => {
          remoteReleases.push(
            this.persistence.coordinator
              .requestReleaseRemoteSubset(
                this.storageCollectionId,
                this.rotatedAcquisitions.get(options) ?? options,
              )
              // The retired run's release reaches no run, and a remote
              // failure must not fail the cleanup: a reload crashes a
              // Collection whose retired run's cleanup rejects.
              .catch(warnRemoteFailure),
          )
        })
      }
    }

    attempt(() => this.coordinatorUnsubscribe?.())
    this.coordinatorUnsubscribe = null

    attempt(() => this.remoteSubsetOwnerUnsubscribe?.())
    this.remoteSubsetOwnerUnsubscribe = null
    this.remoteSubsetOwner = undefined

    attempt(() => this.indexAddedUnsubscribe?.())
    this.indexAddedUnsubscribe = null

    attempt(() => this.indexRemovedUnsubscribe?.())
    this.indexRemovedUnsubscribe = null

    if (this.remoteEnsureRetryTimer !== null) {
      clearTimeout(this.remoteEnsureRetryTimer)
      this.remoteEnsureRetryTimer = null
    }

    this.pendingRemoteSubsetEnsures.clear()
    this.rotatedAcquisitions.clear()
    for (const [options, storageId] of this.scopedRefreshes) {
      remoteReleases.push(
        this.persistence.coordinator
          .requestReleaseRemoteSubset(storageId, options)
          .catch(warnRemoteFailure),
      )
    }
    this.scopedRefreshes.clear()
    this.activeSubsets.clear()
    this.hydratedDemands.clear()
    for (const transaction of this.queuedHydrationTransactions) {
      transaction.rejectApplied?.(new SyncTransactionAbortedError())
    }
    this.queuedHydrationTransactions.length = 0
    this.queuedTxCommitted.length = 0
    this.clearSyncControls()
    this.collection = null
    const claim = this.cacheGenerationClaim
    this.cacheGenerationClaim = undefined
    this.clearCacheClaimRenewal()
    this.cacheClaimRecovery = null
    if (claim && this.persistence.adapter.releaseCacheGenerationClaim) {
      remoteReleases.push(
        this.persistence.adapter.releaseCacheGenerationClaim(claim.claimId),
      )
    }
    return Promise.all(remoteReleases).then(() => {
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) {
        throw new AggregateError(failures, `Persistence cleanup failed`, {
          cause: failures[0],
        })
      }
    })
  }

  private advanceLifecycle(): void {
    this.lifecycleGeneration++
    this.clearCacheClaimRenewal()
    this.cacheClaimRecovery = null
    this.scopedRecovery = false
    this.scopedRecoveryPending = false
    this.scopedRecoverySequence++
    this.reacquisition?.disposeRetirement?.()
    this.reacquisition?.finish({ error: new SyncTransactionAbortedError() })
    this.reacquisition = undefined
    this.peerNoticeReceipt = undefined
    this.recoverQueuedAfterLocalLoadFailure = false
    this.persistedReadiness?.set({ status: `loading` })
    this.startupSettled = false
    this.publicRowVersion = 0
    this.sourceCommitsBeyondGap.clear()
    this.resetTermFence = undefined
    this.hydratedDemands.clear()
    this.startupMetadataPromise = null
    this.startPromise = null
    this.resumeBaselinePromise = null
    this.terminalFailure = undefined
    this.resumeCertificationPromise = null
    this.persistedKeySetEvidence = undefined
    this.sourceProgressCompatible = undefined
    this.persistedResumeGeneration = undefined
    this.resumeGenerationOwner = Symbol(`persisted resume generation owner`)
  }

  /**
   * Whether this run may have put the key's row in this tab's view or taken
   * it out: a source or named peer write, or a truncate. A row none touched
   * is unloaded, and storage may still hold it (2026-12-11).
   */
  hasRunTouchedRow(key: TKey): boolean {
    return this.runWritesUnknown || this.runWrittenKeys.has(key)
  }

  /** Whether a source may have written this key in this sync run. */
  isRunWritten(key: TKey): boolean {
    return this.writesUnknown(key) || this.runWrittenKeys.has(key)
  }

  /** Whether a source may have written this key without naming it. */
  private writesUnknown(key: TKey): boolean {
    return this.runWritesUnknown || this.hasUnobservedPeerWrites(key)
  }

  private hasUnobservedPeerWrites(
    key: TKey,
    object: `row` | `metadata` = `row`,
  ): boolean {
    return (
      this.peerWritesUnknown &&
      (object === `metadata`
        ? !this.keysKnownSincePeerWrites.has(key)
        : this.keysKnownSincePeerWrites.get(key) !== `both`)
    )
  }

  /** Records keys whose rows and metadata this tab's source wrote. */
  noteRunWrites(
    keys: Iterable<TKey>,
    metadataKeys: Iterable<TKey>,
    truncated: boolean,
  ): void {
    if (truncated) this.runWritesUnknown = true
    // Its durable position follows every position this tab has observed.
    const position = this.latestRowVersion + 1
    for (const key of keys) {
      this.runWrittenKeys.add(key)
      this.keysKnownSincePeerWrites.set(key, `both`)
      this.learn(this.rowKnownAt, key, position)
    }
    for (const key of metadataKeys) {
      this.runMetadataWriters.set(key, `retained`)
      this.keysKnownSincePeerWrites.set(key, `both`)
      this.learn(this.metadataKnownAt, key, position)
    }
  }

  private learn(knownAt: Map<TKey, number>, key: TKey, position: number) {
    if (!((knownAt.get(key) ?? -1) >= position)) knownAt.set(key, position)
  }

  /**
   * The effects of a named notice or journal entry that this tab has not
   * yet learned at or after its position; this tab's own commits and effects
   * a later write superseded are learned. A delete's notice names its
   * metadata delete too, because metadata lives with its row (decision 23).
   */
  private unlearnedEffects(
    notice: Extract<TxCommitted, { requiresFullReload: false }>,
    late: boolean,
  ): Extract<TxCommitted, { requiresFullReload: false }> | undefined {
    const position = notice.latestRowVersion
    const state = this.collection?._state
    // A late effect refines only a row this tab holds; demand reads any other
    // key from storage, and the covering read took collection metadata. A
    // late effect equal to what this tab shows teaches it nothing, unless it
    // lands on a held seed, a cached row included (D9), which a named write
    // replaces (D11). A journal entry is an ordinary named notice, so each of
    // its effects applies.
    // A named effect equal to the seed this tab shows still replaces that
    // seed (D11), even at a position a storage read already reached: it
    // changes no value, only the row's authority.
    const replacesSeed = (
      key: string | number,
      shown: unknown,
      named: unknown,
    ) =>
      shown !== undefined &&
      state?.hydrationSeedKeys.has(key as TKey) === true &&
      equalPersistedSnapshotValues(shown, named)
    const unlearned = (
      knownAt: Map<TKey, number>,
      key: string | number,
      shown: unknown,
      named: unknown,
    ) =>
      ((knownAt.get(key as TKey) ?? -1) < position &&
        (!late ||
          (state?.getAcceptedSyncedRow(key as TKey) !== undefined &&
            (state.hydrationSeedKeys.has(key as TKey) ||
              !equalPersistedSnapshotValues(shown, named))))) ||
      replacesSeed(key, shown, named)
    const rowMetadata = this.syncControls.metadata?.row
    const changedRows = notice.changedRows.filter(({ key, value }) =>
      unlearned(
        this.rowKnownAt,
        key,
        state?.getAcceptedSyncedRow(key as TKey),
        value,
      ),
    )
    const deletedKeys = notice.deletedKeys.filter((key) =>
      unlearned(
        this.rowKnownAt,
        key,
        state?.getAcceptedSyncedRow(key as TKey),
        undefined,
      ),
    )
    const rowMetadataMutations = (notice.rowMetadataMutations ?? []).filter(
      (mutation) =>
        unlearned(
          this.metadataKnownAt,
          mutation.key,
          rowMetadata?.get(mutation.key as TKey),
          mutation.type === `set` ? mutation.value : undefined,
        ),
    )
    const collectionMetadataMutations = late
      ? []
      : (notice.collectionMetadataMutations ?? [])
    return changedRows.length ||
      deletedKeys.length ||
      rowMetadataMutations.length ||
      collectionMetadataMutations.length
      ? {
          ...notice,
          changedRows,
          deletedKeys,
          rowMetadataMutations,
          collectionMetadataMutations,
        }
      : undefined
  }

  /**
   * A covering storage read passed this notice's position without naming its
   * writes. The late notice still names them at their original position
   * (D6/D11), so it applies what this tab has not learned since.
   */
  private async applyLateNoticeUnsafe(txCommitted: TxCommitted): Promise<void> {
    // This tab's own commits, published or abandoned, are not notices: a
    // late echo names nothing this tab has to learn (D21).
    if (txCommitted.requiresFullReload || this.isSourceEcho(txCommitted.txId))
      return
    const unlearned = this.unlearnedEffects(txCommitted, true)
    if (unlearned)
      await this.invalidateFromCommittedTxUnsafe(
        unlearned,
        this.persistence.adapter,
      )
  }

  private isSourceEcho(txId: string): boolean {
    return (
      this.sourceTxIdPrefix !== undefined &&
      txId.startsWith(this.sourceTxIdPrefix)
    )
  }

  setInternalApplyListener(
    listener:
      | ((keys: Iterable<TKey> | undefined, kept?: ReadonlySet<TKey>) => void)
      | undefined,
  ): void {
    this.internalApplyListener = listener
  }

  /**
   * A failed read can recover metadata that this run has not observed.
   * Stage it with the source transaction so it applies only if core accepts
   * the row. If an unnamed peer notice left this key unresolved, newer
   * stored metadata can supersede earlier values or clears (D15/D18).
   */
  seedBaselineMetadata(
    entries: ReadonlyMap<TKey, unknown>,
    rowMetadata: SyncMetadataApi<TKey>[`row`],
    writeBaseline: (
      key: TKey,
      metadata: unknown,
      preserveSeed: boolean,
    ) => void,
  ): void {
    const collection = this.collection
    if (!collection) return

    for (const [key, metadata] of entries) {
      const previous = rowMetadata.get(key)
      if (
        (!this.hasUnobservedPeerWrites(key, `metadata`) &&
          (collection._hasBareHydratedMetadata(key) ||
            this.runMetadataWriters.has(key) ||
            previous !== undefined)) ||
        equalPersistedSnapshotValues(previous, metadata)
      )
        continue
      writeBaseline(key, metadata, !this.writesUnknown(key))
    }
  }

  /**
   * Whether a DbClient seed holds this key against stored rows. A source
   * write in this run supersedes the seed (decision 11).
   */
  holdsHydrationSeed(key: TKey): boolean {
    return (
      this.collection?._hasHydratedKey(key) === true &&
      !this.runWrittenKeys.has(key)
    )
  }

  /**
   * Decide row and metadata authority independently. A named row write
   * supersedes a seed even when the values agree (D11). An unnamed read
   * can promote changed metadata while leaving the row a seed (D15/D18).
   * Replacement rewrites the physical rows, including rows that keep their
   * existing authority. A reset supplies source rows after its truncate.
   */
  private resolveStoredRow(
    state: Collection<T, TKey, PersistedCollectionUtils>[`_state`],
    row: StoredRow<T, TKey>,
    current: T | undefined,
    read: `subset` | `replacement` | `reset`,
  ): StoredRowEdit<T, TKey> {
    const seeded = state.hydrationSeedKeys.has(row.key)
    const written = this.runWrittenKeys.has(row.key)
    const peerUnknown = this.hasUnobservedPeerWrites(row.key)
    const unknown = this.runWritesUnknown || peerUnknown
    const reset = read === `reset`
    const replace = read === `replacement`
    const changed =
      !reset &&
      (!equalPersistedSnapshotValues(current, row.value) || (seeded && written))
    const applied = state.syncedData.has(row.key)

    let preserveRow: StoredRowEdit<T, TKey>[`preserveRow`]
    if (!reset) {
      if (!changed) preserveRow = seeded ? `seed` : `kept`
      else if (!unknown && !written && (seeded || !applied))
        preserveRow = `seed`
    }
    const writeRow = reset || replace || changed
    // A local source value or replay-confirmed run-only set may be absent
    // from storage (D16). Only an unresolved peer write can displace it.
    const writer = this.runMetadataWriters.get(row.key)
    const sourceMetadata =
      writer === `retained` ? peerUnknown : writer === `peer` || unknown
    const held = !reset && (current !== undefined || (replace && applied))
    const metadata = sourceMetadata
      ? `source`
      : writeRow && !held
        ? `seed`
        : undefined
    return {
      row,
      writeRow,
      claimsSourceRow: changed && unknown,
      preserveRow,
      metadata,
    }
  }

  /**
   * Opens a storage read's transaction. Core keeps the status of each key it
   * lists, a seed's included, so a later seed can still replace a seed, and
   * records adapter authority for every other write. A `begin` that
   * opens no transaction, as in a retired sync run, marks nothing.
   */
  private beginStorageRead(
    controls: SyncControlFns<T, TKey>,
    statuses: ReadonlyMap<TKey, `seed` | `kept`>,
    sourceTruncate = false,
  ): StorageReadTransaction<TKey> | undefined {
    const state = this.collection?._state
    if (!state || controls !== this.syncControls) return
    const queued = state.pendingSyncedTransactions.length
    controls.begin?.()
    if (controls !== this.syncControls) return
    const pending =
      state.pendingSyncedTransactions.length > queued
        ? state.pendingSyncedTransactions.at(-1)
        : undefined
    if (!pending) return
    pending.sourceTruncate = sourceTruncate
    for (const [key, status] of statuses)
      if (status === `seed`) state.hydrationSeedKeys.add(key)
    return Object.assign(pending, {
      preserveHydrationSeedKeys: new Set(statuses.keys()),
    })
  }

  private writeStorageRow(value: T, controls: SyncControlFns<T, TKey>): void {
    controls.write?.({
      type: `update`,
      value,
      [syncWriteNamesWholeRow]: true,
    } as { type: `update`; value: T })
  }

  private applyStoredRow(
    edit: StoredRowEdit<T, TKey>,
    controls: SyncControlFns<T, TKey>,
    transaction: StorageReadTransaction<TKey>,
    unreadPeerMetadata?: Map<TKey, ReadPeerMetadata<TKey>>,
  ): void {
    if (controls !== this.syncControls) return
    const { row, writeRow, claimsSourceRow, metadata } = edit
    // A covered row supplies the durable value: metadata lives with its row
    // (decision 23), so a named set the stored row lacks revives nothing.
    const metadataWasNamed = unreadPeerMetadata?.delete(row.key)
    // A read that finds the row this tab shows supplies no new authority.
    if (
      writeRow &&
      !equalPersistedSnapshotValues(
        this.collection?._state.getAcceptedSyncedRow(row.key),
        row.value,
      )
    )
      this.learn(this.rowKnownAt, row.key, this.latestRowVersion)
    if (writeRow) this.writeStorageRow(row.value, controls)
    // getKey can synchronously reload the Collection during write().
    if (controls !== this.syncControls) return
    if (claimsSourceRow) this.runWrittenKeys.add(row.key)
    if (metadata === undefined) return
    const { key } = row
    // A completed comparison settles the earlier unknown observation even
    // when the metadata agrees. Compare after any truncate in this read.
    if (this.peerWritesUnknown) this.keysKnownSincePeerWrites.set(key, `both`)
    const rowMetadata = controls.metadata?.row
    const value = row.metadata
    if (
      !rowMetadata ||
      (!metadataWasNamed &&
        equalPersistedSnapshotValues(rowMetadata.get(key), value))
    )
      return
    if (metadata === `source` && transaction.preserveHydrationSeedKeys.has(key))
      (transaction.preserveHydrationMetadata ??= new Map()).set(key, false)
    if (!equalPersistedSnapshotValues(rowMetadata.get(key), value))
      this.learn(this.metadataKnownAt, key, this.latestRowVersion)
    if (value === undefined) rowMetadata.delete(key)
    else rowMetadata.set(key, value)
  }

  private withInternalApply<TResult>(task: () => TResult): TResult {
    if (this.internalApplyDepth++ === 0) {
      this.internalApplyKeys = new Set()
      this.internalApplyKeptKeys = undefined
    }
    try {
      return task()
    } finally {
      this.internalApplyDepth--
      if (this.internalApplyDepth === 0)
        this.internalApplyListener?.(
          this.internalApplyKeys,
          this.internalApplyKeptKeys,
        )
    }
  }

  private getRequiredIndexSignatures(): ReadonlyArray<string> {
    if (!this.collection) {
      return []
    }

    return this.collection
      .getIndexMetadata()
      .map((metadata) => metadata.signature)
  }

  private loadSubsetRowsUnsafe(
    options: LoadSubsetOptions,
    adapter: HydrationPersistenceAdapter,
    target?: PersistedStorageTarget,
  ): Promise<Array<{ key: TKey; value: T; metadata?: unknown }>> {
    if (this.scopedRecovery) return Promise.resolve([])
    const storageTarget = target ?? this.storageTargetFor()
    return adapter.loadSubset(storageTarget, options, {
      requiredIndexSignatures: this.getRequiredIndexSignatures(),
      cacheGenerationClaimId:
        storageTarget.kind === `managed` ? storageTarget.claimId : undefined,
    }) as Promise<Array<{ key: TKey; value: T; metadata?: unknown }>>
  }

  private async scanPersistedRowsUnsafe(
    options?: PersistedRowScanOptions,
  ): Promise<Array<PersistedScannedRow<T, TKey>>> {
    if (!this.persistence.adapter.scanRows) {
      return []
    }

    return this.persistence.adapter.scanRows(this.storageTargetFor(), options, {
      cacheGenerationClaimId: this.cacheGenerationClaim?.claimId,
    }) as Promise<Array<PersistedScannedRow<T, TKey>>>
  }

  async scanPersistedRows(
    options?: PersistedRowScanOptions,
  ): Promise<Array<PersistedScannedRow<T, TKey>>> {
    for (;;) {
      this.throwIfTerminal()
      await this.ensureCacheClaimActive()
      const claimId = this.cacheGenerationClaim?.claimId
      const storageCollectionId = this.storageCollectionId
      const rows = await this.applyMutex.run(() =>
        this.scanPersistedRowsUnsafe(options),
      )
      if (this.scopedRecoveryPending) {
        throw new SyncTransactionAbortedError()
      }
      if (
        claimId !== this.cacheGenerationClaim?.claimId ||
        storageCollectionId !== this.storageCollectionId
      ) {
        continue
      }
      if (claimId && !(await this.renewCacheClaim(this.persistence.adapter))) {
        continue
      }
      return rows
    }
  }

  private async hydrateSubsetUnsafe(
    options: LoadSubsetOptions,
    config: {
      lifecycleGeneration: number
      bindKeySetEvidence?: boolean
      requestLocalLoadFailure?: boolean
      rejectBufferedReplayFailure?: boolean
    },
    adapter: HydrationPersistenceAdapter,
  ): Promise<boolean> {
    this.beginHydrationCycle()
    let rowsLoaded = false
    let boundRowVersion: number | undefined
    let replayFailure: { reason: unknown } | undefined
    const resetSequence = this.resetSequence
    const hydrationContext = {}
    this.activeHydrationContext = hydrationContext
    try {
      this.throwIfTerminal()
      this.hydratingGeneration = config.lifecycleGeneration
      try {
        let rows: Array<{ key: TKey; value: T; metadata?: unknown }>
        let bindResumeSnapshot: (() => void) | undefined
        if (config.bindKeySetEvidence && !this.scopedRecovery) {
          const snapshot = await adapter.loadResumeSnapshot(
            this.storageTargetFor(),
            {
              requiredIndexSignatures: this.getRequiredIndexSignatures(),
              includeRows: true,
              cacheGenerationClaimId: this.cacheGenerationClaim?.claimId,
            },
          )
          rows = snapshot.rows as Array<{
            key: TKey
            value: T
            metadata?: unknown
          }>
          if (config.lifecycleGeneration !== this.lifecycleGeneration)
            return true
          if (resetSequence !== this.resetSequence) return true
          bindResumeSnapshot = () => this.bindResumeSnapshotEvidence(snapshot)
          boundRowVersion = snapshot.latestRowVersion
        } else {
          rows = await this.loadSubsetRowsUnsafe(options, adapter)
        }
        const complete =
          this.syncMode === `on-demand` &&
          !this.scopedRecovery &&
          options.where === undefined &&
          options.limit === undefined &&
          options.offset === undefined &&
          options.cursor === undefined
        const validationRows = complete ? rows : undefined
        rowsLoaded = true
        if (config.lifecycleGeneration !== this.lifecycleGeneration) return true
        if (resetSequence !== this.resetSequence) return true

        // SQLite validated the claim at read admission. A paused sync run
        // can resume after expiry before its renewal timer runs, so cached
        // rows need fresh authority before they enter the public Collection.
        if (
          this.cacheGenerationClaim &&
          !(await this.renewCacheClaim(adapter))
        ) {
          return false
        }
        if (config.lifecycleGeneration !== this.lifecycleGeneration) return true
        if (resetSequence !== this.resetSequence) return true
        bindResumeSnapshot?.()

        if (
          !config.bindKeySetEvidence ||
          this.persistedKeySetEvidence?.status !== `incompatible`
        ) {
          const applied = this.applyRowsToCollection(rows, validationRows)
          await whenSyncAccepted(applied)
          if (boundRowVersion !== undefined) {
            this.advancePublicRowVersion(boundRowVersion)
          }
        }
      } finally {
        if (
          this.activeHydrationContext === hydrationContext &&
          this.hydratingGeneration === config.lifecycleGeneration
        ) {
          this.hydratingGeneration = null
        }
      }

      if (config.lifecycleGeneration !== this.lifecycleGeneration) return true
      if (!this.scopedRecoveryPending) {
        replayFailure =
          await this.flushQueuedHydrationTransactionsUnsafe(adapter)
      }
      if (config.lifecycleGeneration !== this.lifecycleGeneration) return true
    } catch (error) {
      // A read admitted under a live claim may fail at the adapter's later
      // claim check after this run wakes from expiry. Its old cache has no
      // authority; the retained demand must reacquire under a new generation.
      if (
        config.requestLocalLoadFailure &&
        !rowsLoaded &&
        this.cacheGenerationClaim &&
        this.hasExpiredCacheClaim()
      ) {
        return false
      }
      if (config.requestLocalLoadFailure && !rowsLoaded) {
        if (this.scopedRecoveryPending) {
          this.recoverQueuedAfterLocalLoadFailure = true
          throw error
        }
        // Keep admitting source work to the hydration queue while recovery
        // reconstructs any persisted baseline required by partial updates.
        // The failed subset itself owns no rows, so recovery must evaluate
        // each queued transaction against the durable snapshot at its exact
        // FIFO cut instead of treating the snapshot as a successful load.
        this.hydratingGeneration = config.lifecycleGeneration
        try {
          await this.applyBufferedTransactionsWithBaselineUnsafe(
            config.lifecycleGeneration,
            adapter,
          )
        } catch (baselineError) {
          const terminalError = this.markTerminalFailure(
            baselineError,
            config.lifecycleGeneration,
          )
          throw terminalError
        } finally {
          if (this.hydratingGeneration === config.lifecycleGeneration) {
            this.hydratingGeneration = null
          }
        }
        throw error
      }
      throw this.markTerminalFailure(error, config.lifecycleGeneration)
    } finally {
      if (this.activeHydrationContext === hydrationContext) {
        this.activeHydrationContext = undefined
      }
    }
    if (replayFailure && config.rejectBufferedReplayFailure) {
      throw replayFailure.reason
    }
    return true
  }

  private async applyBufferedTransactionsWithBaselineUnsafe(
    lifecycleGeneration: number,
    adapter: HydrationPersistenceAdapter,
    transactions = this.queuedHydrationTransactions,
  ): Promise<void> {
    type RecoveryPresence = `present` | `absent` | `unknown`
    const recoveredPresence = new Map<TKey, RecoveryPresence>()
    let snapshotInvalidatedByTruncate = false

    // Taking the next queue item also admits work appended during an await.
    for (
      let transaction = transactions.shift();
      transaction;
      transaction = transactions.shift()
    ) {
      // Recovery can receive another transaction during an awaited read. Each
      // transaction reads its own complete key projection at its FIFO turn.
      let snapshotRows:
        Map<TKey, { key: TKey; value: T; metadata?: unknown }> | undefined

      try {
        this.throwIfTerminal()
        this.throwIfLifecycleReplaced(lifecycleGeneration)
        const baselineRows = new Map<
          TKey,
          { key: TKey; value: T; metadata?: unknown }
        >()
        const transactionPresence = new Map<TKey, RecoveryPresence>()
        const transactionStartsWithTruncate = transaction.truncate
        const getPresence = (key: TKey): RecoveryPresence => {
          const known = transactionPresence.get(key)
          if (known !== undefined) return known
          if (transactionStartsWithTruncate) {
            transactionPresence.set(key, `absent`)
            return `absent`
          }
          const recovered = recoveredPresence.get(key)
          if (recovered !== undefined) {
            transactionPresence.set(key, recovered)
            return recovered
          }
          const present = this.holdsHydrationSeed(key)
            ? `present`
            : snapshotInvalidatedByTruncate
              ? `absent`
              : `unknown`
          transactionPresence.set(key, present)
          return present
        }

        if (!transaction.signal?.aborted) {
          for (const [index, operation] of transaction.operations.entries()) {
            const key = operation.key
            if (
              operation.type === `update` &&
              transaction.partialUpdateOperationIndexes.has(index) &&
              getPresence(key) === `unknown`
            ) {
              if (snapshotRows === undefined) {
                const snapshot = this.scopedRecovery
                  ? undefined
                  : await adapter.loadResumeSnapshot(this.storageTargetFor(), {
                      requiredIndexSignatures:
                        this.getRequiredIndexSignatures(),
                      includeRows: true,
                      rowKeys: Array.from(
                        transaction.partialUpdateOperationIndexes,
                        (operationIndex) =>
                          transaction.operations[operationIndex]!.key,
                      ),
                      cacheGenerationClaimId:
                        this.cacheGenerationClaim?.claimId,
                    })
                this.throwIfLifecycleReplaced(lifecycleGeneration)
                if (transaction.signal?.aborted) break
                const rows =
                  snapshot && !this.scopedRecovery
                    ? (snapshot.rows as Array<{
                        key: TKey
                        value: T
                        metadata?: unknown
                      }>)
                    : []
                snapshotRows = new Map(rows.map((row) => [row.key, row]))
              }
              const baseline = snapshotRows.get(key)
              if (baseline === undefined) {
                transactionPresence.set(key, `absent`)
              } else {
                baselineRows.set(key, baseline)
                transactionPresence.set(key, `present`)
              }
            }

            transactionPresence.set(
              key,
              operation.type === `delete` ? `absent` : `present`,
            )
          }

          if (baselineRows.size > 0) {
            // Fold the durable baseline into the dependent reservation. It
            // must never become a separately observable publication: the
            // partial source value and its unseen fields are one atomic row.
            if (!transaction.signal?.aborted) {
              transaction.prependHydrationRows([...baselineRows.values()])
            }
          }
        }

        const transactionOutcome =
          await this.applyBufferedSyncTransactionUnsafe(transaction, adapter)
        if (transactionOutcome.applied) {
          if (transaction.truncate) {
            snapshotInvalidatedByTruncate = true
            recoveredPresence.clear()
          }
          for (const operation of transaction.operations) {
            recoveredPresence.set(
              operation.key,
              operation.type === `delete` ? `absent` : `present`,
            )
          }
        }
      } catch (error) {
        // A baseline read may reach SQLite after its initially live claim
        // expires. Established loss aborts this old commit and schedules the
        // same private recovery as ordinary admission. A live-claim I/O error
        // still follows the durability failure policy.
        if (
          this.hasExpiredCacheClaim() &&
          !this.isBufferedSyncTransactionCurrent(transaction)
        )
          continue
        transaction.rejectApplied?.(error)
        for (const abandoned of transactions) {
          abandoned.rejectApplied?.(error)
        }
        transactions.length = 0
        throw error
      }
    }
  }

  private rejectQueuedHydrationTransactions(error: unknown): void {
    for (const transaction of this.queuedHydrationTransactions) {
      transaction.rejectApplied?.(error)
    }
    this.queuedHydrationTransactions.length = 0
  }

  private applyRowsToCollection(
    rows: Array<StoredRow<T, TKey>>,
    validationRows?: Array<StoredRow<T, TKey>>,
    collectionMetadata?: Array<{ key: string; value: unknown }>,
    unreadPeerMetadata?: Map<TKey, ReadPeerMetadata<TKey>>,
    // The accepted keys the validation read asked for; all when omitted.
    validatedKeys?: ReadonlySet<TKey>,
  ): SyncAppliedReceipt {
    const state = this.collection?._state
    if (!state) return true
    const controls = this.syncControls

    const validation =
      validationRows && new Map(validationRows.map((row) => [row.key, row]))
    const edits: Array<StoredRowEdit<T, TKey> | { deleteKey: TKey }> = []
    const statuses = new Map<TKey, `seed` | `kept`>()
    const planRow = (row: StoredRow<T, TKey>, accepted: T | undefined) => {
      const edit = this.resolveStoredRow(state, row, accepted, `subset`)
      if (edit.preserveRow) statuses.set(row.key, edit.preserveRow)
      edits.push(edit)
    }
    // Complete reads validate accepted keys, including held rows. A cached
    // row keeps its seed status when a validation read supplies no source write.
    if (validation) {
      for (const [key, currentValue] of Array.from(
        state.acceptedSyncedEntries(),
      )) {
        // A row accepted during the read is outside it: a read without that
        // row is no evidence of its absence.
        if (this.holdsHydrationSeed(key) || validatedKeys?.has(key) === false)
          continue
        const durable = validation.get(key)
        if (durable) planRow(durable, currentValue)
        else edits.push({ deleteKey: key })
      }
    }
    for (const row of rows) {
      // An accepted row a hold keeps from consumers is this tab's too.
      const accepted = state.getAcceptedSyncedRow(row.key)
      if (
        (validation && accepted !== undefined) ||
        this.holdsHydrationSeed(row.key)
      )
        continue
      planRow(row, accepted)
    }

    return this.withInternalApply(() => {
      const transaction = this.beginStorageRead(controls, statuses)
      if (!transaction) return true
      for (const edit of edits) {
        if (`deleteKey` in edit)
          controls.write?.({ type: `delete`, key: edit.deleteKey })
        else
          this.applyStoredRow(edit, controls, transaction, unreadPeerMetadata)
      }
      if (controls !== this.syncControls) return true
      this.applyUnreadPeerMetadata(unreadPeerMetadata)
      if (collectionMetadata)
        this.applyCollectionMetadataSnapshot(collectionMetadata)
      return controls.commit?.() ?? true
    })
  }

  private getResumeSnapshotGeneration(snapshot: {
    latestTerm: number
    latestSeq: number
    latestRowVersion: number
    resetEpoch: number
  }): PersistedResumeGeneration {
    return {
      latestTerm: snapshot.latestTerm,
      latestSeq: snapshot.latestSeq,
      latestRowVersion: snapshot.latestRowVersion,
      resetEpoch: snapshot.resetEpoch,
    }
  }

  private isExpectedResumeGeneration(
    generation: PersistedResumeGeneration,
  ): boolean {
    const expected = this.persistedResumeGeneration
    return (
      expected !== undefined &&
      expected.latestRowVersion === generation.latestRowVersion &&
      expected.resetEpoch === generation.resetEpoch &&
      ((expected.latestTerm === generation.latestTerm &&
        expected.latestSeq === generation.latestSeq) ||
        // A no-write election reserves a new term at sequence zero. It does
        // not change the persisted rows or the source resume cursor.
        (generation.latestTerm > expected.latestTerm &&
          generation.latestSeq === 0))
    )
  }

  private bindResumeSnapshotEvidence(snapshot: {
    keySet?: PersistedKeySetEvidence
    latestTerm: number
    latestSeq: number
    latestRowVersion: number
    resetEpoch: number
  }): void {
    const generation = this.getResumeSnapshotGeneration(snapshot)
    const previousEvidenceStatus = this.persistedKeySetEvidence?.status
    // An uncertified sync baseline never authorized a persisted resume cursor,
    // so a later atomic snapshot may replace its evidence while the source
    // performs the already-required fresh snapshot. Local-only collections
    // have no remote cursor to fence; a managed write may advance a still-
    // consistent SQLite baseline during startup. Incompatible evidence remains
    // fail-closed in both modes.
    const mayAcceptUnownedGeneration =
      (this.mode === `sync-present` &&
        previousEvidenceStatus !== `consistent` &&
        previousEvidenceStatus !== `incompatible`) ||
      (this.mode === `sync-absent` &&
        previousEvidenceStatus === `consistent` &&
        snapshot.keySet?.status === `consistent`)
    this.observeStreamPosition(
      snapshot.latestTerm,
      snapshot.latestSeq,
      snapshot.latestRowVersion,
    )
    this.persistedKeySetEvidence =
      this.isExpectedResumeGeneration(generation) || mayAcceptUnownedGeneration
        ? snapshot.keySet
        : { status: `incompatible` }
  }

  private replaceCollectionSnapshot(
    rows: Array<StoredRow<T, TKey>>,
    collectionMetadata: Array<{ key: string; value: unknown }>,
    replayDemand: boolean,
    unreadPeerMetadata?: Map<TKey, ReadPeerMetadata<TKey>>,
  ): SyncAppliedReceipt {
    const state = this.collection?._state
    if (!state) return true
    const controls = this.syncControls

    // A seed accepted during a hold holds its row before it is public.
    const hydratedKeys = new Set(
      Array.from(state.hydratedKeys).filter((key) =>
        this.holdsHydrationSeed(key),
      ),
    )
    const rowKeys = new Set(rows.map((row) => row.key))
    // A truncate replays the Collection's demand and publishes each durable
    // row's exact shape. A follower routes that demand to its leader, whose
    // source loads and commits again, so a follower replaces its rows in
    // place, except after a reset, which owes the replay. A reset's truncate
    // keeps the seeds this tab holds (decision 20).
    const followsLeader =
      this.canRouteRemoteDemandThroughCoordinator() &&
      !this.persistence.coordinator.isLeader(this.storageCollectionId)
    const truncate = replayDemand || (hydratedKeys.size === 0 && !followsLeader)

    // Each accepted row that storage lacks is a source's delete, a row a
    // hold keeps from consumers included.
    const dropped = Array.from(
      state.acceptedSyncedEntries(),
      ([key]) => key,
    ).filter((key) => !hydratedKeys.has(key) && !rowKeys.has(key))
    // A reset's truncate clears a kept seed's row, which it writes back.
    const seedRows = replayDemand
      ? Array.from(hydratedKeys, (key) => state.getAcceptedSyncedRow(key))
      : []
    // A reset truncated everything before it, so what storage holds after it
    // a source wrote in this run.
    if (replayDemand) {
      const restored = rows
        .filter((row) => !hydratedKeys.has(row.key))
        .map((row) => row.key)
      this.noteRunWrites(restored, restored, false)
    }

    const statuses = new Map<TKey, `seed` | `kept`>()
    if (replayDemand) for (const key of hydratedKeys) statuses.set(key, `seed`)
    const edits: Array<StoredRowEdit<T, TKey>> = []
    for (const row of rows) {
      if (hydratedKeys.has(row.key)) continue
      const edit = this.resolveStoredRow(
        state,
        row,
        state.getAcceptedSyncedRow(row.key),
        replayDemand ? `reset` : `replacement`,
      )
      if (edit.preserveRow) statuses.set(row.key, edit.preserveRow)
      edits.push(edit)
    }

    return this.withInternalApply(() => {
      // A reload's truncate replaces rows and keeps source authority and the
      // metadata of the rows it keeps (D9/D11/D15); a row that storage lacks
      // loses its metadata with it (decision 23). A reset truncates source
      // authority too, except for the seeds this tab holds.
      const transaction = this.beginStorageRead(
        controls,
        statuses,
        replayDemand,
      )
      if (!transaction) return true
      if (truncate) controls.truncate?.()
      for (const key of dropped) controls.write?.({ type: `delete`, key })
      for (const value of seedRows)
        if (value !== undefined) this.writeStorageRow(value, controls)
      for (const edit of edits)
        this.applyStoredRow(edit, controls, transaction, unreadPeerMetadata)
      if (controls !== this.syncControls) return true
      this.applyUnreadPeerMetadata(unreadPeerMetadata)

      this.applyCollectionMetadataSnapshot(collectionMetadata)
      return controls.commit?.() ?? true
    })
  }

  private matchesCollectionSnapshot(
    rows: Map<TKey, { value: T; metadata?: unknown }>,
    collectionMetadata: Array<{ key: string; value: unknown }>,
  ): boolean {
    if (!this.collection || !this.syncControls.metadata) return false
    const base = this.collection.base
    if (base.size !== rows.size) return false
    for (const [key, row] of rows) {
      if (
        !base.has(key) ||
        !equalPersistedSnapshotValues(base.get(key), row.value) ||
        !equalPersistedSnapshotValues(
          this.syncControls.metadata.row.get(key),
          row.metadata,
        )
      ) {
        return false
      }
    }
    const currentMetadata = this.syncControls.metadata.collection.list()
    if (currentMetadata.length !== collectionMetadata.length) return false
    const expectedMetadata = new Map(
      collectionMetadata.map(({ key, value }) => [key, value]),
    )
    return currentMetadata.every(
      ({ key, value }) =>
        expectedMetadata.has(key) &&
        equalPersistedSnapshotValues(expectedMetadata.get(key), value),
    )
  }

  private async flushQueuedHydrationTransactionsUnsafe(
    adapter: HydrationPersistenceAdapter,
  ): Promise<{ reason: unknown } | undefined> {
    let operationFailure: { reason: unknown } | undefined
    while (this.queuedHydrationTransactions.length > 0) {
      const transaction = this.queuedHydrationTransactions.shift()
      if (!transaction) {
        continue
      }
      try {
        const outcome = await this.applyBufferedSyncTransactionUnsafe(
          transaction,
          adapter,
        )
        operationFailure ??= outcome.hydrationFailure
      } catch (error) {
        transaction.rejectApplied?.(error)
        for (const abandoned of this.queuedHydrationTransactions) {
          abandoned.rejectApplied?.(error)
        }
        this.queuedHydrationTransactions.length = 0
        throw error
      }
    }
    return operationFailure
  }

  private rejectBufferedSyncTransaction(
    transaction: BufferedSyncTransaction<T, TKey>,
    recover: boolean,
  ): void {
    if (recover) {
      // Recovery needs this apply mutex. Start it after the abandoned turn;
      // the old transaction must never replay into the new cache generation.
      queueMicrotask(() => {
        if (transaction.lifecycleGeneration !== this.lifecycleGeneration) return
        if (this.scopedRecoveryPending) return
        void this.startScopedRecovery().catch((failure) => {
          this.markTerminalFailure(failure, transaction.lifecycleGeneration)
        })
      })
    }
    const error = new SyncTransactionAbortedError()
    if (!transaction.rejectApplied) throw error
    transaction.rejectApplied(error)
  }

  // Check synchronously at the application boundary: renewal may return
  // before a paused run's continuation observes expiry or scoped recovery.
  private isBufferedSyncTransactionCurrent(
    transaction: BufferedSyncTransaction<T, TKey>,
  ): true | undefined {
    // A replacement run owns its own failure. Retired work still aborts.
    this.throwIfLifecycleReplaced(transaction.lifecycleGeneration)
    this.throwIfTerminal()
    const expired = this.hasExpiredCacheClaim()
    if (
      transaction.admittedStorageCollectionId !== this.storageCollectionId ||
      this.scopedRecoveryPending ||
      expired
    ) {
      this.rejectBufferedSyncTransaction(transaction, expired)
      return
    }
    return true
  }

  private async admitBufferedSyncTransactionUnsafe(
    transaction: BufferedSyncTransaction<T, TKey>,
    scopedAdapter?: HydrationPersistenceAdapter,
  ): Promise<true | undefined> {
    if (!this.isBufferedSyncTransactionCurrent(transaction)) return
    const adapter = scopedAdapter ?? this.persistence.adapter
    if (
      adapter.renewCacheGenerationClaim &&
      !(await this.renewCacheClaim(adapter))
    ) {
      this.rejectBufferedSyncTransaction(transaction, true)
      return
    }
    return true
  }

  private async applyBufferedSyncTransactionUnsafe(
    transaction: BufferedSyncTransaction<T, TKey>,
    scopedAdapter?: HydrationPersistenceAdapter,
  ): Promise<{
    applied: boolean
    hydrationFailure?: { reason: unknown }
  }> {
    // An idle source without a cache claim enters core in this turn. Only a
    // managed claim can require asynchronous renewal before application.
    if (
      (this.cacheGenerationClaim &&
        !(await this.admitBufferedSyncTransactionUnsafe(
          transaction,
          scopedAdapter,
        ))) ||
      !this.isBufferedSyncTransactionCurrent(transaction)
    )
      return { applied: false }
    const abortedBeforeApplication = transaction.signal?.aborted === true
    const guarded = transaction.sourceProgress?.guard === true
    let abortedDuringApplication = false
    let applicationReturned = false

    try {
      if (guarded && !abortedBeforeApplication) {
        transaction.captureSeedBases?.()
        await this.persistAndBroadcastExternalSyncTransactionUnsafe(
          transaction,
          scopedAdapter,
        )
        this.throwIfLifecycleReplaced(transaction.lifecycleGeneration)
      }
      const applied = transaction.applyToCollection()
      applicationReturned = true
      abortedDuringApplication = transaction.signal?.aborted === true
      // Persist once the source transaction is visible. An optimistic
      // handler can await its acceptance before releasing its publication.
      if (applied !== true) {
        const receipt = this.collection?._state.hasPersistingTransaction()
          ? whenSyncAccepted(applied)
          : applied
        if (receipt !== true) await receipt
      }
      this.throwIfLifecycleReplaced(transaction.lifecycleGeneration)

      if (!guarded) {
        await this.persistAndBroadcastExternalSyncTransactionUnsafe(
          transaction,
          scopedAdapter,
        )
      }
      transaction.resolveApplied?.()
      return { applied: true }
    } catch (error) {
      if (
        error instanceof PersistedCollectionDurabilityError &&
        error.code === SYNC_SOURCE_POSITION_CHANGED
      ) {
        if (!transaction.rejectApplied) throw error
        transaction.rejectApplied(error)
        return { applied: false }
      }
      if (!applicationReturned) {
        abortedDuringApplication = transaction.signal?.aborted === true
      }
      const aborted =
        transaction.signal?.aborted ||
        error instanceof SyncTransactionAbortedError
      const shouldFailStop =
        aborted && transaction.shouldFailStopOnAbort?.() === true
      const terminalError = this.classifyBufferedTransactionFailure(
        transaction,
        error,
      )
      transaction.rejectApplied?.(terminalError)
      if (aborted && !shouldFailStop && transaction.rejectApplied) {
        return {
          applied: false,
          hydrationFailure:
            !abortedBeforeApplication && abortedDuringApplication
              ? { reason: terminalError }
              : undefined,
        }
      }
      throw terminalError
    }
  }

  private classifyBufferedTransactionFailure(
    transaction: BufferedSyncTransaction<T, TKey>,
    error: unknown,
  ): unknown {
    if (error instanceof PersistedCollectionDurabilityError) {
      return this.markTerminalFailure(error, transaction.lifecycleGeneration)
    }
    const aborted =
      transaction.signal?.aborted ||
      error instanceof SyncTransactionAbortedError
    if (aborted && transaction.shouldFailStopOnAbort?.() !== true) {
      return error
    }
    return this.markTerminalFailure(error, transaction.lifecycleGeneration)
  }

  private async persistAndBroadcastExternalSyncTransactionUnsafe(
    transaction: BufferedSyncTransaction<T, TKey>,
    scopedAdapter?: HydrationPersistenceAdapter,
  ): Promise<void> {
    this.throwIfLifecycleReplaced(transaction.lifecycleGeneration)
    if (
      !transaction.truncate &&
      transaction.operations.length === 0 &&
      transaction.rowMetadataWrites.size === 0 &&
      !transaction.storedRowMetadataWrites?.size &&
      transaction.collectionMetadataWrites.size === 0
    ) {
      return
    }

    const anchor = this.persistedResumeGeneration && {
      latestRowVersion: this.latestRowVersion,
      resetEpoch: this.persistedResumeGeneration.resetEpoch,
    }
    const streamPosition = this.nextLocalStreamPosition()
    const tx = this.createPersistedTxFromOperations(transaction, streamPosition)
    const storageCollectionId = this.storageCollectionId
    let response: ApplyCommittedTxResponse
    try {
      response = await this.persistence.coordinator.requestApplyCommittedTx(
        storageCollectionId,
        tx,
        // A hydration-scoped adapter is already inside the shared scheduler.
        // Ordinary source commits enter it before taking the writer lock.
        scopedAdapter,
      )
    } catch (error) {
      if (
        !(error instanceof IndeterminateCommitError) ||
        !anchor ||
        !this.persistence.coordinator.reconcileCommittedTx
      ) {
        throw error
      }
      let reconciled: ReconcileCommittedTxResponse
      try {
        reconciled = await this.persistence.coordinator.reconcileCommittedTx(
          storageCollectionId,
          tx,
          anchor,
          scopedAdapter,
        )
      } catch (reconcileError) {
        if (reconcileError instanceof PersistedCollectionDurabilityError) {
          throw reconcileError
        }
        throw error
      }
      if (!reconciled.ok) {
        if (reconciled.code === `PERSISTENCE_ERROR`) {
          throw new PersistedCollectionDurabilityError(
            `Failed to reconcile collection "${this.collectionId}": ${reconciled.error}`,
            {
              cause: reconciled,
              code: reconciled.sourceCode ?? reconciled.code,
              path: reconciled.path,
            },
          )
        }
        throw error
      }
      this.recordDurableSourceCommit(transaction, tx.txId, reconciled.committed)
      return
    }
    if (!response.ok) {
      if (response.code === `PERSISTENCE_ERROR`) {
        const error = new PersistedCollectionDurabilityError(
          `Failed to durably persist collection "${this.collectionId}": ${response.error}`,
          {
            cause: response,
            code: response.sourceCode ?? response.code,
            path: response.path,
          },
        )
        throw error
      }
      throw new Error(
        `failed to apply external sync transaction through coordinator: ${response.error}`,
      )
    }
    this.recordDurableSourceCommit(transaction, tx.txId, {
      term: response.term,
      seq: response.seq,
      rowVersion: response.latestRowVersion,
    })
  }

  private recordDurableSourceCommit(
    transaction: BufferedSyncTransaction<T, TKey>,
    txId: string,
    position: { term: number; seq: number; rowVersion: number },
  ): void {
    if (transaction.lifecycleGeneration !== this.lifecycleGeneration) return
    this.observeStreamPosition(position.term, position.seq, position.rowVersion)
    for (const { key } of transaction.operations)
      this.learn(this.rowKnownAt, key, position.rowVersion)
    for (const key of transaction.rowMetadataWrites.keys())
      this.learn(this.metadataKnownAt, key, position.rowVersion)
    if (position.rowVersion === this.publicRowVersion + 1)
      this.advancePublicRowVersion(position.rowVersion)
    else if (position.rowVersion > this.publicRowVersion)
      this.sourceCommitsBeyondGap.set(txId, position.rowVersion)
    if (
      transaction.expectedResumeGenerationOwner ===
        this.resumeGenerationOwner &&
      this.persistedResumeGeneration !== undefined
    ) {
      this.persistedResumeGeneration = {
        ...this.persistedResumeGeneration,
        latestTerm: position.term,
        latestSeq: position.seq,
        latestRowVersion: position.rowVersion,
      }
    }
  }

  private advancePublicRowVersion(rowVersion: number): void {
    if (rowVersion <= this.publicRowVersion) return
    this.publicRowVersion = rowVersion
    for (const [txId, version] of this.sourceCommitsBeyondGap)
      if (version <= rowVersion) this.sourceCommitsBeyondGap.delete(txId)
  }

  private async applyCommittedTx(
    tx: PersistedTx,
    lifecycleGeneration: number,
  ): Promise<void> {
    this.throwIfTerminal()
    this.throwIfLifecycleReplaced(lifecycleGeneration)
    try {
      await this.persistence.adapter.applyCommittedTx(
        this.storageTargetFor(),
        tx,
      )
    } catch (error) {
      throw this.markTerminalFailure(
        toPersistedCollectionDurabilityError(this.collectionId, error),
        lifecycleGeneration,
      )
    }
    this.throwIfLifecycleReplaced(lifecycleGeneration)
  }

  private createPersistedTxFromOperations(
    transaction: BufferedSyncTransaction<T, TKey>,
    streamPosition: { term: number; seq: number; rowVersion: number },
  ): PersistedTx {
    // Only a partial update merges into its row; every other write replaces
    // it. Storage lacks a DbClient seed's row, so a partial update that merges
    // over it stores the row this tab shows (decision 17). The seed's metadata
    // stays a seed's (decision 18).
    const written = new Set<TKey>()
    let seedMerged = false as boolean
    const mutations = transaction.operations.map((operation, index) => {
      const key = operation.key
      const partial = transaction.partialUpdateOperationIndexes.has(index)
      const seedBase =
        partial && !written.has(key)
          ? transaction.seedBases?.get(key)
          : undefined
      written.add(key)
      if (seedBase !== undefined) seedMerged = true
      return operation.type === `update`
        ? {
            type:
              partial && seedBase === undefined
                ? (`update` as const)
                : (`insert` as const),
            key: operation.key,
            value: (seedBase === undefined
              ? operation.value
              : { ...seedBase, ...operation.value }) as Record<string, unknown>,
          }
        : {
            type: `delete` as const,
            key: operation.key,
            value: operation.value as Record<string, unknown>,
          }
    })
    // A leader can forward this transaction after a gap. Its ID still
    // identifies this source when the message sender is another node.
    const prefix = (this.sourceTxIdPrefix ??= `${safeRandomUUID()}:`)
    return {
      txId: `${prefix}${safeRandomUUID()}`,
      term: streamPosition.term,
      seq: streamPosition.seq,
      rowVersion: streamPosition.rowVersion,
      cacheGenerationClaimId: this.cacheGenerationClaim?.claimId,
      schemaVersion: this.persistence.adapter.schemaVersion,
      truncate: transaction.truncate,
      sourceProgress:
        transaction.sourceProgress && seedMerged
          ? { ...transaction.sourceProgress, seedMerged: true }
          : transaction.sourceProgress,
      mutations,
      rowMetadataMutations: toMetadataMutations(
        new Map([
          ...(transaction.storedRowMetadataWrites ?? []),
          ...transaction.rowMetadataWrites,
        ]),
      ),
      collectionMetadataMutations: toMetadataMutations(
        transaction.collectionMetadataWrites,
      ),
    }
  }

  private createPersistedTxFromMutations(
    mutations: Array<PendingMutation<T>>,
    streamPosition: { term: number; seq: number; rowVersion: number },
  ): PersistedTx {
    return {
      txId: safeRandomUUID(),
      term: streamPosition.term,
      seq: streamPosition.seq,
      rowVersion: streamPosition.rowVersion,
      cacheGenerationClaimId: this.cacheGenerationClaim?.claimId,
      mutations: mutations.map((mutation) => {
        if (mutation.type === `delete`) {
          return {
            type: `delete` as const,
            key: mutation.key as string | number,
            value: mutation.original as Record<string, unknown>,
          }
        }

        if (mutation.type === `insert`) {
          return {
            type: `insert` as const,
            key: mutation.key as string | number,
            value: mutation.modified as Record<string, unknown>,
          }
        }

        return {
          type: `update` as const,
          key: mutation.key as string | number,
          value: mutation.modified as Record<string, unknown>,
        }
      }),
    }
  }

  private async confirmMutationsSyncUnsafe(
    mutations: Array<PendingMutation<T>>,
  ): Promise<void> {
    if (
      !this.syncControls.begin ||
      !this.syncControls.write ||
      !this.syncControls.commit
    ) {
      return
    }

    const applied = this.withInternalApply(() => {
      this.syncControls.begin?.()

      for (const mutation of mutations) {
        if (mutation.type === `delete`) {
          this.syncControls.write?.({
            type: `delete`,
            key: mutation.key as TKey,
          })
        } else {
          this.syncControls.write?.({
            type: `update`,
            value: mutation.modified,
          })
        }
      }

      return this.syncControls.commit?.() ?? true
    })

    // The mutation handler awaits this confirmation, so wait only for
    // acceptance: the rows become visible when the mutation settles.
    const accepted = whenSyncAccepted(applied)
    if (accepted !== true) await accepted
  }

  private filterMutationsForCollection(
    mutations: Array<PendingMutation<Record<string, unknown>>>,
  ): Array<PendingMutation<T>> {
    const collection = this.collection
    return mutations.filter((mutation) => {
      if (collection) {
        return mutation.collection === collection
      }
      return mutation.collection.id === this.collectionId
    }) as Array<PendingMutation<T>>
  }

  private async persistCollectionMutationsUnsafe(
    mutations: Array<PendingMutation<T>>,
    lifecycleGeneration: number,
  ): Promise<Array<string>> {
    this.throwIfLifecycleReplaced(lifecycleGeneration)
    // When a coordinator with requestApplyLocalMutations is available, always
    // route through it — even on the leader tab. This ensures the coordinator's
    // seq/rowVersion counters stay in sync with actual writes. Without this,
    // the leader's direct-path writes would increment the runtime's localSeq
    // but leave the coordinator's state.latestSeq stale, causing seq collisions
    // when follower RPCs later arrive.
    if (this.persistence.coordinator.requestApplyLocalMutations) {
      const target = this.storageTargetFor()
      const envelopeMutations = mutations.map((mutation) =>
        toPersistedMutationEnvelope(
          mutation as unknown as PendingMutation<Record<string, unknown>>,
        ),
      )

      const response =
        await this.persistence.coordinator.requestApplyLocalMutations(
          this.storageCollectionId,
          envelopeMutations,
          target.kind === `managed` ? target.claimId : undefined,
          this.persistence.adapter.schemaVersion,
        )

      this.throwIfLifecycleReplaced(lifecycleGeneration)

      if (!response.ok) {
        if (response.code === `PERSISTENCE_ERROR`) {
          const error = new PersistedCollectionDurabilityError(
            `Failed to durably persist collection "${this.collectionId}": ${response.error}`,
            {
              cause: response,
              code: response.sourceCode ?? response.code,
              path: response.path,
            },
          )
          throw error
        }
        throw new Error(
          `failed to apply local mutations through coordinator: ${response.error}`,
        )
      }

      // The commit's own tx:committed notice advances the observed position.
      // Observing it here first would make that notice look like a gap.
      const uniqueAcceptedMutationIds = Array.from(
        new Set(response.acceptedMutationIds),
      )
      const submittedMutationIds = new Set(
        mutations.map((mutation) => mutation.mutationId),
      )
      const hasUnknownAcceptedMutationId = uniqueAcceptedMutationIds.some(
        (mutationId) => !submittedMutationIds.has(mutationId),
      )

      if (hasUnknownAcceptedMutationId) {
        throw new Error(
          `persistence coordinator returned unknown mutation ids in applyLocalMutations response`,
        )
      }

      return uniqueAcceptedMutationIds
    }

    // Fallback: no coordinator with requestApplyLocalMutations (e.g.
    // SingleProcessCoordinator). Apply directly and broadcast.
    const streamPosition = this.nextLocalStreamPosition()
    const tx = this.createPersistedTxFromMutations(mutations, streamPosition)
    await this.applyCommittedTx(tx, lifecycleGeneration)

    this.throwIfLifecycleReplaced(lifecycleGeneration)

    this.publishTxCommittedEvent(
      this.createTxCommittedPayload({
        term: tx.term,
        seq: tx.seq,
        txId: tx.txId,
        latestRowVersion: tx.rowVersion,
        changedRows: mutations
          .filter((mutation) => mutation.type !== `delete`)
          .map((mutation) => ({
            key: mutation.key as string | number,
            value: mutation.modified as Record<string, unknown>,
          })),
        deletedKeys: mutations
          .filter((mutation) => mutation.type === `delete`)
          .map((mutation) => mutation.key as string | number),
        rowMetadataMutations: tx.rowMetadataMutations,
        collectionMetadataMutations: tx.collectionMetadataMutations,
      }),
    )

    return mutations.map((mutation) => mutation.mutationId)
  }

  private createTxCommittedPayload(args: {
    term: number
    seq: number
    txId: string
    latestRowVersion: number
    changedRows: Array<{ key: string | number; value: Record<string, unknown> }>
    deletedKeys: Array<string | number>
    rowMetadataMutations?: Array<PersistedRowMetadataMutation>
    collectionMetadataMutations?: Array<PersistedCollectionMetadataMutation>
    hasMetadataChanges?: boolean
    requiresFullReload?: boolean
  }): TxCommitted {
    const rowMetadataMutations = args.rowMetadataMutations ?? []
    const collectionMetadataMutations = args.collectionMetadataMutations ?? []
    const requiresFullReload =
      args.requiresFullReload === true ||
      args.changedRows.length +
        args.deletedKeys.length +
        rowMetadataMutations.length +
        collectionMetadataMutations.length >
        TARGETED_INVALIDATION_KEY_LIMIT

    if (requiresFullReload) {
      return {
        type: `tx:committed`,
        term: args.term,
        seq: args.seq,
        txId: args.txId,
        latestRowVersion: args.latestRowVersion,
        requiresFullReload: true,
      }
    }

    return {
      type: `tx:committed`,
      term: args.term,
      seq: args.seq,
      txId: args.txId,
      latestRowVersion: args.latestRowVersion,
      requiresFullReload: false,
      changedRows: args.changedRows,
      deletedKeys: args.deletedKeys,
      rowMetadataMutations,
      collectionMetadataMutations,
    }
  }

  private publishTxCommittedEvent(txCommitted: TxCommitted): void {
    this.observeStreamPosition(
      txCommitted.term,
      txCommitted.seq,
      txCommitted.latestRowVersion,
    )

    const envelope: ProtocolEnvelope<TxCommitted> = {
      v: 1,
      dbName: this.dbName,
      collectionId: this.storageCollectionId,
      senderId: this.persistence.coordinator.getNodeId(),
      ts: Date.now(),
      payload: txCommitted,
    }
    this.persistence.coordinator.publish(this.storageCollectionId, envelope)
  }

  private observeStreamPosition(
    term: number,
    seq: number,
    rowVersion: number,
  ): void {
    if (
      term > this.latestTerm ||
      (term === this.latestTerm && seq > this.latestSeq)
    ) {
      this.latestTerm = term
      this.latestSeq = seq
    }
    if (rowVersion > this.latestRowVersion) {
      this.latestRowVersion = rowVersion
    }

    if (term > this.localTerm) {
      this.localTerm = term
      this.localSeq = seq
    } else if (term === this.localTerm && seq > this.localSeq) {
      this.localSeq = seq
    }
    if (rowVersion > this.localRowVersion) {
      this.localRowVersion = rowVersion
    }
  }

  private nextLocalStreamPosition(): {
    term: number
    seq: number
    rowVersion: number
  } {
    this.localTerm = Math.max(this.localTerm, this.latestTerm || 1)
    this.localSeq = Math.max(this.localSeq, this.latestSeq) + 1
    this.localRowVersion =
      Math.max(this.localRowVersion, this.latestRowVersion) + 1

    return {
      term: this.localTerm,
      seq: this.localSeq,
      rowVersion: this.localRowVersion,
    }
  }

  private getSubsetKey(options: LoadSubsetOptions): string {
    // A subscription can own several independent acquisitions, including
    // identical requests. Only releasing this options object ends its lease.
    let id = this.requestIds.get(options)
    if (id === undefined) {
      id = `request:${++this.nextRequestId}`
      this.requestIds.set(options, id)
    }
    return id
  }

  private canRouteRemoteDemandThroughCoordinator(): boolean {
    if (
      this.getCurrentTerminalFailure() ||
      this.mode !== `sync-present` ||
      this.persistence.coordinator instanceof SingleProcessCoordinator
    ) {
      return false
    }

    // A follower routes demand to the elected owner even when its own source
    // cannot own acquisitions. Only an elected node needs a local owner.
    return (
      !this.persistence.coordinator.isLeader(this.storageCollectionId) ||
      this.remoteSubsetOwnerUnsubscribe !== null
    )
  }

  private queueRemoteSubsetEnsure(options: LoadSubsetOptions): void {
    if (
      options.signal?.aborted ||
      !this.canRouteRemoteDemandThroughCoordinator() ||
      this.activeSubsets.get(this.getSubsetKey(options)) !== options
    ) {
      return
    }

    const subsetKey = this.getSubsetKey(options)
    if (this.activeSubsets.get(subsetKey) !== options) return

    // A previously local acquisition can become remote after an ownership
    // change. Recovery must reject permanent wire errors before retry owns it.
    validateRemoteSubsetOptions(options)
    this.pendingRemoteSubsetEnsures.set(subsetKey, options)
    void this.flushPendingRemoteSubsetEnsures()
  }

  private scheduleRemoteEnsureRetry(): void {
    if (
      this.getCurrentTerminalFailure() ||
      this.mode !== `sync-present` ||
      this.persistence.coordinator instanceof SingleProcessCoordinator
    ) {
      return
    }

    if (
      this.pendingRemoteSubsetEnsures.size === 0 ||
      this.remoteEnsureRetryTimer !== null
    ) {
      return
    }

    this.remoteEnsureRetryTimer = setTimeout(() => {
      this.remoteEnsureRetryTimer = null
      void this.flushPendingRemoteSubsetEnsures()
    }, REMOTE_ENSURE_RETRY_DELAY_MS)
  }

  private async flushPendingRemoteSubsetEnsures(): Promise<void> {
    if (
      this.getCurrentTerminalFailure() ||
      this.mode !== `sync-present` ||
      this.persistence.coordinator instanceof SingleProcessCoordinator
    ) {
      return
    }

    if (this.remoteEnsureRetryTimer !== null) {
      clearTimeout(this.remoteEnsureRetryTimer)
      this.remoteEnsureRetryTimer = null
    }

    for (const [subsetKey, options] of this.pendingRemoteSubsetEnsures) {
      if (
        options.signal?.aborted ||
        this.activeSubsets.get(subsetKey) !== options
      ) {
        this.pendingRemoteSubsetEnsures.delete(subsetKey)
        continue
      }
      try {
        await this.ensureRemoteSubset(
          this.rotatedAcquisitions.get(options) ?? options,
        )
        this.pendingRemoteSubsetEnsures.delete(subsetKey)
      } catch (error) {
        if (
          options.signal?.aborted ||
          this.activeSubsets.get(subsetKey) !== options
        ) {
          this.pendingRemoteSubsetEnsures.delete(subsetKey)
        } else {
          console.warn(`Failed to ensure remote subset:`, error)
        }
      }
    }

    this.scheduleRemoteEnsureRetry()
  }

  private attachCoordinatorSubscription(): void {
    if (this.coordinatorUnsubscribe) {
      return
    }

    this.persistence.coordinator.setAdapterForCollection?.(
      this.storageCollectionId,
      this.persistence.adapter,
      this.cacheGenerationClaim?.claimId,
    )
    const lifecycleGeneration = this.lifecycleGeneration
    // A synchronous provider can deliver before subscribe returns. Start
    // processing only after successful setup, in that same delivery order.
    const pending: Array<ProtocolEnvelope<unknown>> = []
    let unsubscribe: (() => void) | undefined
    let deliver = (message: ProtocolEnvelope<unknown>): void => {
      pending.push(message)
    }
    try {
      unsubscribe = this.persistence.coordinator.subscribe(
        this.storageCollectionId,
        (message) => deliver(message),
      )
    } finally {
      deliver = (message) => {
        if (unsubscribe && lifecycleGeneration === this.lifecycleGeneration)
          this.onCoordinatorMessage(message)
      }
    }
    this.coordinatorUnsubscribe = unsubscribe
    pending.forEach(deliver)
  }

  private onCoordinatorMessage(message: ProtocolEnvelope<unknown>): void {
    if (message.collectionId !== this.storageCollectionId) {
      return
    }
    if (this.getCurrentTerminalFailure()) {
      return
    }
    const { payload } = message
    const lifecycleGeneration = this.lifecycleGeneration
    const isSelf = message.senderId === this.persistence.coordinator.getNodeId()
    const claimExpired = this.hasExpiredCacheClaim()
    if (claimExpired && !isTxCommittedPayload(payload)) {
      this.scheduleCacheClaimRecovery(lifecycleGeneration)
      return
    }

    // Allow tx:committed from self — the coordinator produces these on behalf
    // of both local and remote mutations. The seq dedup in
    // processCommittedTxUnsafe prevents double-processing of our own writes.
    if (isTxCommittedPayload(payload)) {
      // Commits apply in arrival order through the queue. While the claim is
      // expired, keep them until renewal or rotation decides this generation;
      // a renewed generation still owes its rows. A hydration flushes the
      // queue when it ends.
      this.queuedTxCommitted.push({
        notice: payload,
        lifecycleGeneration,
        storageCollectionId: message.collectionId,
      })
      if (claimExpired) {
        this.scheduleCacheClaimRecovery(lifecycleGeneration)
      } else if (!this.isHydratingNow() && !this.reacquisition) {
        void this.applyMutex
          .run(() => this.flushQueuedTxCommittedUnsafe())
          .catch((error) => {
            this.markTerminalFailure(error, lifecycleGeneration)
          })
      }
      return
    }

    // Skip remaining message types from self (e.g. heartbeats, resets)
    if (isSelf) {
      return
    }

    if (isCollectionResetPayload(payload)) {
      // A reservation built before the reset cannot commit into it
      // (maintainer decision on PR #2265).
      this.abandonReservedCommit?.()
      // A reset queues with peer commits, so a commit that arrived after it
      // applies after it, behind its term fence.
      this.queuedTxCommitted.push({
        notice: payload,
        lifecycleGeneration,
        storageCollectionId: message.collectionId,
      })
      if (!this.isHydratingNow() && !this.reacquisition) {
        void this.applyMutex
          .run(() => this.flushQueuedTxCommittedUnsafe())
          .catch((error) => {
            this.markTerminalFailure(error, lifecycleGeneration)
          })
      }
    }
  }

  private async applyCollectionResetUnsafe(
    lifecycleGeneration: number,
  ): Promise<void> {
    await this.runInHydrationScope(async (adapter) => {
      await this.truncateAndReloadUnsafe(adapter, lifecycleGeneration)
      await this.rebaseDurableStreamFromSnapshotUnsafe(
        adapter,
        lifecycleGeneration,
      )
      if (lifecycleGeneration === this.lifecycleGeneration) {
        // Reloaded rows and the later position-only read are separate
        // cuts. Zero is the conservative public version in the new epoch.
        this.publicRowVersion = 0
        this.sourceCommitsBeyondGap.clear()
        this.resetTermFence = this.latestTerm
      }
    })
  }

  private async flushQueuedTxCommittedUnsafe(): Promise<void> {
    while (this.queuedTxCommitted.length > 0) {
      if (this.reacquisition) return
      // Claim recovery flushes the queue once the generation is decided.
      if (this.hasExpiredCacheClaim()) {
        this.scheduleCacheClaimRecovery(this.lifecycleGeneration)
        return
      }
      // A notice that waited retries only after the reservation ends, so
      // notices that arrive meanwhile neither retry it nor overtake it.
      if (
        this.queuedTxCommitted[0]!.waitsForReservedCommit &&
        this.waitForReservedCommit?.()
      ) {
        this.flushAfterReservedCommit()
        return
      }
      const queued = this.queuedTxCommitted.shift()!
      if (queued.storageCollectionId !== this.storageCollectionId) continue
      try {
        if (isCollectionResetPayload(queued.notice)) {
          await this.applyCollectionResetUnsafe(queued.lifecycleGeneration)
        } else {
          await this.processCommittedTxUnsafe(
            queued.notice,
            queued.lifecycleGeneration,
          )
        }
      } catch (error) {
        if (error === reservedCommitPending) {
          // Only a notice that reaches a hydration waits; later notices stay
          // queued behind it. The reserved commit lands first and takes the
          // next stream position, so the retry may run as gap recovery, which
          // rereads durable rows (maintainer decision on #2226).
          queued.waitsForReservedCommit = true
          this.queuedTxCommitted.unshift(queued)
          this.flushAfterReservedCommit()
          return
        }
        // A queued commit has left the queue, so a failure must be terminal,
        // as it is for a commit applied when it arrives.
        throw this.markTerminalFailure(error, queued.lifecycleGeneration)
      }
    }
  }

  private async processCommittedTxUnsafe(
    txCommitted: TxCommitted,
    lifecycleGeneration = this.lifecycleGeneration,
  ): Promise<void> {
    if (lifecycleGeneration !== this.lifecycleGeneration) return
    if (this.resetTermFence !== undefined) {
      if (txCommitted.term <= this.resetTermFence) {
        // This payload could have been committed before the schema reset.
        // The current durable snapshot is the only safe row authority.
        await this.runInHydrationScope((adapter) =>
          this.reloadUnknownWritesUnsafe(adapter, lifecycleGeneration),
        )
        return
      }
    }
    // An exact-ID reconciliation can discover a commit whose original
    // notification was lost. A peer may already be at this stream position
    // without having loaded that commit's rows.
    if (txCommitted.requiresFullReload && txCommitted.reconciliationReload) {
      // The reload lets a tab load a reconciled position it has not
      // published. This tab already published through it, so it shows its
      // rows as storage holds them without rereading them (reload law (e)).
      const { durableRowShape } = this.persistence.adapter
      if (
        txCommitted.latestRowVersion > this.publicRowVersion ||
        !durableRowShape
      )
        await this.invalidateFromCommittedTxUnsafe(
          txCommitted,
          this.persistence.adapter,
        )
      else
        await this.acceptPeerNoticeReceipt(
          this.applyRowsToCollection(
            Array.from(
              this.collection?._state.acceptedSyncedEntries() ?? [],
              ([key, value]) => ({
                key,
                value: durableRowShape(value),
                metadata: this.syncControls.metadata?.row.get(key),
              }),
            ),
          ),
        )
      if (lifecycleGeneration === this.lifecycleGeneration) {
        this.observeStreamPosition(
          txCommitted.term,
          txCommitted.seq,
          txCommitted.latestRowVersion,
        )
        this.advancePublicRowVersion(txCommitted.latestRowVersion)
        await this.flushQueuedTxCommittedUnsafe()
      }
      return
    }
    if (txCommitted.latestRowVersion <= this.publicRowVersion)
      return this.applyLateNoticeUnsafe(txCommitted)
    const observedButUnpublished =
      txCommitted.term < this.latestTerm ||
      (txCommitted.term === this.latestTerm &&
        txCommitted.seq <= this.latestSeq)
    const hasGapInCurrentTerm =
      txCommitted.term === this.latestTerm &&
      txCommitted.seq > this.latestSeq + 1
    const hasGapAcrossTerms =
      txCommitted.term > this.latestTerm && txCommitted.seq > 1
    const hasGap =
      observedButUnpublished ||
      txCommitted.latestRowVersion > this.publicRowVersion + 1 ||
      hasGapInCurrentTerm ||
      hasGapAcrossTerms

    if (hasGap) {
      if (
        !(await this.recoverFromSeqGapUnsafe(lifecycleGeneration, txCommitted))
      )
        return
      if (lifecycleGeneration !== this.lifecycleGeneration) return
    }

    // The stream reaches this notice even when its recovery has already
    // published its rows. A fallback reload sets no stream position, so a
    // position left behind would make each later notice in the term a gap,
    // and each gap recovery reacquires every active demand.
    this.observeStreamPosition(
      txCommitted.term,
      txCommitted.seq,
      txCommitted.latestRowVersion,
    )
    if (txCommitted.latestRowVersion <= this.publicRowVersion)
      return this.applyLateNoticeUnsafe(txCommitted)

    await this.invalidateFromCommittedTxUnsafe(
      txCommitted,
      this.persistence.adapter,
    )
    if (lifecycleGeneration === this.lifecycleGeneration) {
      this.advancePublicRowVersion(txCommitted.latestRowVersion)
      await this.flushQueuedTxCommittedUnsafe()
    }
  }

  private async rebaseDurableStreamFromSnapshotUnsafe(
    adapter: HydrationPersistenceAdapter,
    lifecycleGeneration: number,
  ): Promise<void> {
    if (lifecycleGeneration !== this.lifecycleGeneration) return
    const snapshot = await adapter.loadResumeSnapshot(this.storageTargetFor(), {
      includeRows: false,
      cacheGenerationClaimId: this.cacheGenerationClaim?.claimId,
    })
    if (lifecycleGeneration !== this.lifecycleGeneration) return
    // The reset epoch can restart row versions at zero. Keep the term/seq
    // watermark to fence old notifications, but rebase version counters.
    this.latestRowVersion = snapshot.latestRowVersion
    this.localRowVersion = snapshot.latestRowVersion
    this.observeStreamPosition(
      snapshot.latestTerm,
      snapshot.latestSeq,
      snapshot.latestRowVersion,
    )
  }

  private async recoverFromSeqGapUnsafe(
    lifecycleGeneration: number,
    trigger: TxCommitted,
  ): Promise<true | undefined> {
    // Gap recovery waits for a reserved commit before it asks the leader. It
    // is a hydration cycle only from the point where it will change rows
    // (maintainer decision on PR #2265): after pullSince answers, and before
    // it moves the stream position. A sync transaction that begins later
    // straddles it; one that ends before then never crosses it.
    this.throwIfReservedCommitOpen()
    // Every reload in this recovery continues its hydration cycle, under
    // unknown writes: the missed notices named no keys.
    if (this.persistence.coordinator.pullSince && this.latestRowVersion >= 0) {
      let pullResponse: PullSinceResponse | undefined
      try {
        pullResponse = await this.persistence.coordinator.pullSince(
          this.storageCollectionId,
          this.publicRowVersion,
          undefined,
          this.cacheGenerationClaim?.claimId,
        )
      } catch (error) {
        console.warn(`Failed pullSince recovery attempt:`, error)
      }

      // The replay read may have started under a live claim and returned
      // after expiry. Recovery needs the apply mutex held by this callback,
      // so schedule it after discarding the old response.
      if (
        lifecycleGeneration !== this.lifecycleGeneration ||
        this.scopedRecoveryPending
      )
        return
      if (
        this.cacheGenerationClaim &&
        !(await this.renewCacheClaim(this.persistence.adapter))
      ) {
        this.scheduleCacheClaimRecovery(lifecycleGeneration)
        return
      }

      if (lifecycleGeneration !== this.lifecycleGeneration) return
      if (pullResponse?.ok) {
        this.beginHydrationCycle()
        this.observeStreamPosition(
          pullResponse.latestTerm,
          pullResponse.latestSeq,
          pullResponse.latestRowVersion,
        )
        const deltas = pullResponse.requiresFullReload
          ? undefined
          : pullResponse.deltas
        if (!deltas) {
          // Once the pull covers the trigger, carry its named writes into
          // the read. Replay can distinguish later writes to those keys.
          const namedTrigger =
            !trigger.requiresFullReload &&
            !this.isSourceEcho(trigger.txId) &&
            trigger.latestRowVersion <= pullResponse.latestRowVersion
              ? trigger
              : undefined
          await this.runInHydrationScope((adapter) =>
            this.reloadUnknownWritesUnsafe(
              adapter,
              lifecycleGeneration,
              false,
              true,
              namedTrigger,
            ),
          )
        } else {
          await this.runInHydrationScope(async (adapter) => {
            // Each journal entry is a named notice at its own position; its
            // effects this tab already learned teach nothing (D6/D11). This
            // tab's own commits, published or abandoned, are not notices.
            for (const delta of deltas) {
              if (lifecycleGeneration !== this.lifecycleGeneration) return
              if (this.sourceCommitsBeyondGap.has(delta.txId)) continue
              const unlearned = this.unlearnedEffects(
                {
                  type: `tx:committed`,
                  term: pullResponse.latestTerm,
                  seq: pullResponse.latestSeq,
                  txId: delta.txId,
                  latestRowVersion: delta.latestRowVersion,
                  requiresFullReload: false,
                  changedRows: delta.changedRows,
                  deletedKeys: delta.deletedKeys,
                  rowMetadataMutations: delta.rowMetadataMutations,
                  collectionMetadataMutations:
                    delta.collectionMetadataMutations,
                },
                false,
              )
              if (unlearned)
                await this.invalidateFromTargetedTxUnsafe(
                  unlearned,
                  adapter,
                  true,
                )
            }
          })
        }
        if (lifecycleGeneration !== this.lifecycleGeneration) return
        this.advancePublicRowVersion(pullResponse.latestRowVersion)
        return true
      }
    }

    // A gap is not a schema reset. Replace the durable snapshot in one
    // publication so readers never see an empty intermediate Collection.
    // The missed notices named no keys, so every stored row may be this
    // run's.
    await this.runInHydrationScope((adapter) =>
      this.reloadUnknownWritesUnsafe(adapter, lifecycleGeneration),
    )
    if (lifecycleGeneration !== this.lifecycleGeneration) return
    this.advancePublicRowVersion(this.latestRowVersion)

    for (const options of this.activeSubsets.values()) {
      this.queueRemoteSubsetEnsure(options)
    }
    return true
  }

  private refreshScopedSubsets(): void {
    if (!this.remoteSubsetOwner) return
    const lifecycleGeneration = this.lifecycleGeneration
    const storageId = this.storageCollectionId
    for (const [subsetKey, options] of this.activeSubsets) {
      if (options.signal?.aborted) continue
      this.hydratedDemands.delete(getLoadSubsetDemandKey(options))
      // A scoped cache cannot answer the invalidation. This one-shot
      // acquisition requests source evidence while the original demand keeps
      // its lease; releasing it after settlement preserves exact ownership.
      const refreshOptions: LoadSubsetOptions = { ...options, refetch: true }
      this.scopedRefreshes.set(refreshOptions, storageId)
      void Promise.resolve()
        .then(() => {
          if (
            lifecycleGeneration !== this.lifecycleGeneration ||
            this.activeSubsets.get(subsetKey) !== options
          ) {
            return
          }
          return this.ensureRemoteSubset(refreshOptions, storageId)
        })
        .catch((error: unknown) => {
          if (!options.signal?.aborted)
            this.reportSyncError(error, `remote`, lifecycleGeneration)
        })
        .finally(() => {
          if (!this.scopedRefreshes.delete(refreshOptions)) return
          void this.persistence.coordinator
            .requestReleaseRemoteSubset(storageId, refreshOptions)
            .catch((error: unknown) =>
              this.reportSyncError(error, `remote`, lifecycleGeneration),
            )
        })
    }
  }

  private acceptPeerNoticeReceipt(
    receipt: SyncAppliedReceipt,
  ): SyncAppliedReceipt {
    // Core publishes accepted transactions in order. The latest pending peer
    // receipt covers the earlier notices in the same flush; local source
    // receipts do not become dependencies of the owner reply.
    if (receipt !== true) {
      this.peerNoticeReceipt = {
        sequence: this.appliedReceiptSequence,
        receipt,
      }
    }
    return whenSyncAccepted(receipt)
  }

  private async truncateAndReloadUnsafe(
    adapter: HydrationPersistenceAdapter,
    lifecycleGeneration = this.lifecycleGeneration,
  ): Promise<void> {
    if (lifecycleGeneration !== this.lifecycleGeneration) return
    if (this.scopedRecovery) {
      this.refreshScopedSubsets()
      return
    }
    // The reset is one hydration cycle from here, before its eager truncate
    // publishes. It abandons a reservation that opened before it, instead of
    // waiting for it; a sync transaction that begins during the reset
    // straddles it, so readers never wait on a truncated Collection.
    this.abandonReservedCommit?.()
    this.hydrationSequence++
    this.hydratingGeneration = lifecycleGeneration
    try {
      await this.truncateThenReloadUnsafe(adapter, lifecycleGeneration)
    } finally {
      // The reload ends the cycle; this covers an early return before it.
      if (
        this.hydratingGeneration === lifecycleGeneration &&
        this.activeHydrationContext === undefined
      ) {
        this.hydratingGeneration = null
      }
    }
  }

  private async truncateThenReloadUnsafe(
    adapter: HydrationPersistenceAdapter,
    lifecycleGeneration: number,
  ): Promise<void> {
    // A subscriber may reacquire reentrantly from the truncate commit.
    this.hydratedDemands.clear()
    this.resetSequence++
    // On-demand reset keeps previously public rows and hydration seeds until
    // the new durable snapshot can replace them in one publication. Active
    // demand may add rows; retired demand may only validate visible keys.
    if (
      this.syncMode === `eager` &&
      this.syncControls.begin &&
      this.syncControls.commit
    ) {
      const applied = this.withInternalApply(() => {
        this.syncControls.begin?.()
        this.syncControls.truncate?.()
        return this.syncControls.commit?.() ?? true
      })
      await this.acceptPeerNoticeReceipt(applied)
    }

    if (lifecycleGeneration !== this.lifecycleGeneration) return
    // A reset replays demand: the owner's reset rows return only when the
    // follower requests its demand again.
    await this.reloadActiveSubsetsUnsafe(
      adapter,
      lifecycleGeneration,
      /* skipUnchangedReplace */ false,
      /* restoreResetBaseline */ this.syncMode === `eager`,
      /* replayDemand */ true,
      /* continuesHydrationCycle */ true,
    )
  }

  /**
   * Records a named notice's writes at its durable position. A peer's row
   * names its metadata only when the notice carries no metadata list, as a
   * legacy notice does; a delete clears metadata with its row (decision 23).
   */
  private noteNamedPeerWrites(
    notice: TargetedTxInvalidation & Pick<TxCommitted, `latestRowVersion`>,
  ): void {
    const position = notice.latestRowVersion
    const namesMetadata = (key: TKey) => {
      this.runMetadataWriters.set(key, `peer`)
      this.learn(this.metadataKnownAt, key, position)
    }
    for (const row of notice.changedRows) {
      const key = row.key as TKey
      this.runWrittenKeys.add(key)
      this.learn(this.rowKnownAt, key, position)
      // Legacy notices omit rowMetadataMutations and name both objects.
      if (notice.rowMetadataMutations === undefined) namesMetadata(key)
    }
    for (const deletedKey of notice.deletedKeys) {
      const key = deletedKey as TKey
      this.runWrittenKeys.add(key)
      this.learn(this.rowKnownAt, key, position)
      namesMetadata(key)
    }
    for (const { key } of notice.rowMetadataMutations ?? [])
      namesMetadata(key as TKey)
  }
  private async invalidateFromCommittedTxUnsafe(
    txCommitted: TxCommitted,
    adapter: HydrationPersistenceAdapter,
  ): Promise<void> {
    if (!txCommitted.requiresFullReload) {
      await this.invalidateFromTargetedTxUnsafe(txCommitted, adapter)
      return
    }
    const lifecycleGeneration = this.lifecycleGeneration
    if (this.scopedRecovery) {
      this.refreshScopedSubsets()
      return
    }
    await this.runInHydrationScope(
      (scopedAdapter) =>
        this.reloadUnknownWritesUnsafe(
          scopedAdapter,
          lifecycleGeneration,
          txCommitted.reconciliationReload,
        ),
      adapter,
    )
  }

  private async invalidateFromTargetedTxUnsafe(
    txCommitted: TargetedTxInvalidation & Pick<TxCommitted, `latestRowVersion`>,
    adapter: HydrationPersistenceAdapter,
    continuesHydrationCycle = false,
  ): Promise<void> {
    const lifecycleGeneration = this.lifecycleGeneration
    const readsStorage = this.targetedNoticeReadsStorage(txCommitted)
    // A storage read is a hydration cycle, so it waits for a reserved commit.
    // Wait before learning the notice's writes: the retry replays the
    // journal, which skips effects this tab has already learned.
    if (readsStorage && !continuesHydrationCycle && !this.scopedRecovery)
      this.throwIfReservedCommitOpen()
    this.noteNamedPeerWrites(txCommitted)
    if (this.scopedRecovery) {
      this.refreshScopedSubsets()
      return
    }
    if (!readsStorage) {
      await this.applyTargetedInvalidationUnsafe(txCommitted)
      return
    }
    await this.runInHydrationScope(
      (scopedAdapter) =>
        this.reloadActiveSubsetsUnsafe(
          scopedAdapter,
          lifecycleGeneration,
          /* skipUnchangedReplace */ false,
          /* restoreResetBaseline */ false,
          /* replayDemand */ false,
          continuesHydrationCycle,
          txCommitted.rowMetadataMutations?.length
            ? { mutations: txCommitted.rowMetadataMutations }
            : undefined,
        ),
      adapter,
    )
  }

  /**
   * Whether a targeted notice needs the durable result of its rows. A
   * targeted envelope separates changed rows from deleted keys and omits
   * insert/update identity. A same-key insert replaces the durable row,
   * while an update merges omitted fields. The public row cannot decide
   * which operation produced a changed value. A previously unseen key also
   * has no public baseline with which to complete a source patch. Read the
   * durable result whenever that ambiguity affects a public row or demand,
   * when the notice names too many keys, or when a paginated subset is
   * active (targeted invalidation for paginated subsets is deferred).
   */
  private targetedNoticeReadsStorage(
    txCommitted: TargetedTxInvalidation,
  ): boolean {
    // The notice and each replay delta were admitted for a bound Collection.
    const collection = this.collection!
    const changedKeyCount =
      txCommitted.changedRows.length + txCommitted.deletedKeys.length
    if (changedKeyCount > TARGETED_INVALIDATION_KEY_LIMIT) return true
    const changedKeys = new Set(txCommitted.changedRows.map((row) => row.key))
    if (
      changedKeys.size !== txCommitted.changedRows.length ||
      txCommitted.deletedKeys.some((key) => changedKeys.has(key))
    )
      return true
    // Active on-demand queries need the durable result of every changed
    // row. Otherwise only previously seen or differing held rows need it.
    if (
      (this.syncMode === `on-demand` &&
        this.activeSubsets.size > 0 &&
        txCommitted.changedRows.length > 0) ||
      txCommitted.changedRows.some(({ key, value }) => {
        if (collection.base.has(key as TKey)) return true
        const held = collection._state.getAcceptedSyncedRow(key as TKey)
        return held !== undefined && !equalPersistedSnapshotValues(held, value)
      })
    )
      return true
    return (
      changedKeyCount > 0 &&
      Array.from(this.activeSubsets.values()).some(
        (opt) => opt.limit != null || opt.offset != null || opt.cursor != null,
      )
    )
  }

  /**
   * Applies a notice that names its keys. Its keys are this run's source
   * writes, over any seed they land on (decision 11).
   */
  private async applyTargetedInvalidationUnsafe(
    txCommitted: TargetedTxInvalidation,
  ): Promise<void> {
    const subsetEvaluators = Array.from(this.activeSubsets.values()).map(
      (opt) => (opt.where ? compileSingleRowExpression(opt.where) : null),
    )

    const applied = this.withInternalApply(() => {
      this.syncControls.begin?.()

      for (const {
        key: changedKey,
        value: newValue,
      } of txCommitted.changedRows) {
        const key = changedKey as TKey
        const previous = this.collection?.base.get(key)
        if (previous === undefined && this.activeSubsets.size === 0) continue
        const completeValue = {
          ...(previous as object | undefined),
          ...newValue,
        } as T
        const currentlyDemanded = matchesAnySubset(
          completeValue,
          subsetEvaluators,
        )
        const previouslyOutsideDemand =
          previous !== undefined &&
          !matchesAnySubset(previous, subsetEvaluators)

        if (currentlyDemanded || previouslyOutsideDemand) {
          this.syncControls.write?.({ type: `update`, value: completeValue })
        } else if (previous !== undefined) {
          this.syncControls.write?.({ type: `delete`, key })
        }
      }

      for (const deletedKey of txCommitted.deletedKeys)
        this.syncControls.write?.({ type: `delete`, key: deletedKey as TKey })

      for (const mutation of txCommitted.rowMetadataMutations ?? [])
        this.applyNamedPeerMetadata(mutation)

      txCommitted.collectionMetadataMutations?.forEach((mutation) => {
        applyMetadataWrite(
          this.syncControls.metadata?.collection,
          mutation.key,
          mutation,
        )
      })

      return this.syncControls.commit?.() ?? true
    })
    await this.acceptPeerNoticeReceipt(applied)
  }

  private applyNamedPeerMetadata(mutation: PersistedRowMetadataMutation): void {
    const key = mutation.key as TKey
    // This tab applies a peer's row metadata only to rows it holds; a row
    // it lacks brings its metadata from storage when loaded (decision 23).
    applyRowMetadataWrite(
      this.syncControls.metadata?.row,
      (rowKey) => this.collection?._state.hasAcceptedSyncedRow(rowKey) === true,
      key,
      mutation,
    )
    // A named value or clear ends uncertainty about the metadata. A read of
    // the row may still have to account for an older gap.
    if (this.peerWritesUnknown && !this.keysKnownSincePeerWrites.has(key))
      this.keysKnownSincePeerWrites.set(key, `metadata`)
  }

  private applyUnreadPeerMetadata(
    mutations?: ReadonlyMap<TKey, PersistedRowMetadataMutation<TKey>>,
  ): void {
    // Apply names for which the row read supplied no evidence, in that
    // read's own transaction, to the rows this tab holds (decision 23).
    if (!mutations) return
    for (const mutation of mutations.values())
      this.applyNamedPeerMetadata(mutation)
  }

  /**
   * Reloads storage after notices that named no keys: any stored row or
   * metadata of a key this tab has not written since may be a source's
   * write (decisions 13 and 15).
   */
  private async reloadUnknownWritesUnsafe(
    adapter: HydrationPersistenceAdapter,
    lifecycleGeneration: number,
    skipUnchangedReplace = false,
    continuesHydrationCycle = false,
    namedTrigger?: TargetedTxInvalidation &
      Pick<TxCommitted, `latestRowVersion`>,
  ): Promise<void> {
    if (lifecycleGeneration !== this.lifecycleGeneration) return
    if (namedTrigger) this.noteNamedPeerWrites(namedTrigger)
    this.peerWritesUnknown = true
    this.keysKnownSincePeerWrites.clear()
    await this.reloadActiveSubsetsUnsafe(
      adapter,
      lifecycleGeneration,
      skipUnchangedReplace,
      /* restoreResetBaseline */ false,
      /* replayDemand */ false,
      continuesHydrationCycle,
      namedTrigger?.rowMetadataMutations?.length
        ? {
            mutations: namedTrigger.rowMetadataMutations,
            throughRowVersion: namedTrigger.latestRowVersion,
          }
        : undefined,
    )
  }

  private async reloadActiveSubsetsUnsafe(
    adapter: HydrationPersistenceAdapter,
    lifecycleGeneration: number,
    skipUnchangedReplace: boolean,
    restoreResetBaseline: boolean,
    replayDemand: boolean,
    // A reset's reload continues the cycle its truncate began.
    continuesHydrationCycle: boolean,
    peerMetadata?: {
      mutations: ReadonlyArray<PersistedRowMetadataMutation>
      throughRowVersion?: number
    },
  ): Promise<void> {
    // The SQLite scope can admit this call after cleanup or a restart.
    const collection = this.collection
    if (!collection || lifecycleGeneration !== this.lifecycleGeneration) return
    if (this.scopedRecovery) {
      this.refreshScopedSubsets()
      return
    }
    if (!continuesHydrationCycle) this.beginHydrationCycle()
    const truncateGeneration = this.sourceTruncateGeneration
    const activeSubsetOptions = Array.from(this.activeSubsets.values())
    if (restoreResetBaseline && activeSubsetOptions.length === 0) {
      activeSubsetOptions.push({})
    }
    const evaluators = activeSubsetOptions.map((options) =>
      options.where ? compileSingleRowExpression(options.where) : null,
    )
    // A filtered read has no authority over accepted rows that were already
    // outside every active predicate, including rows behind a core hold.
    // Validate those keys against the complete durable snapshot; only active
    // demand may admit previously unseen keys. Without demand, every accepted
    // key is validated.
    const outsideDemandKeys: Array<TKey> = []
    const hasActiveDemand = activeSubsetOptions.length > 0
    if (
      !activeSubsetOptions.some(
        (options) =>
          options.limit != null ||
          options.offset != null ||
          options.cursor != null,
      )
    ) {
      for (const [key, row] of collection._state.acceptedSyncedEntries())
        if (!this.holdsHydrationSeed(key) && !matchesAnySubset(row, evaluators))
          outsideDemandKeys.push(key)
    }

    this.hydratedDemands.clear()
    const hydrationContext = {}
    this.activeHydrationContext = hydrationContext
    this.hydratingGeneration = lifecycleGeneration
    try {
      const mergedRows = new Map<TKey, { value: T; metadata?: unknown }>()
      let durableSnapshot: Awaited<
        ReturnType<typeof adapter.loadResumeSnapshot>
      >
      let collectionMetadata: Array<{ key: string; value: unknown }> = []
      let namedMetadata: ReadonlyArray<ReadPeerMetadata> | undefined =
        peerMetadata?.mutations
      try {
        // A certificate is meaningful only within one storage target/claim.
        // Recovery cannot substitute a different generation between these reads.
        const target = this.storageTargetFor()
        const readSubsets = adapter.loadSubsetsSnapshot
        for (;;) {
          if (lifecycleGeneration !== this.lifecycleGeneration) return
          mergedRows.clear()
          const context = {
            requiredIndexSignatures: this.getRequiredIndexSignatures(),
            cacheGenerationClaimId:
              target.kind === `managed` ? target.claimId : undefined,
          }
          durableSnapshot = readSubsets
            ? await readSubsets.call(adapter, target, {
                subsets: activeSubsetOptions,
                rowKeys: outsideDemandKeys,
                ...context,
              })
            : await adapter.loadResumeSnapshot(target, {
                ...context,
                includeRows: outsideDemandKeys.length > 0,
                rowKeys: outsideDemandKeys,
              })
          collectionMetadata = durableSnapshot.collectionMetadata
          if (lifecycleGeneration !== this.lifecycleGeneration) return
          if (readSubsets) {
            for (const row of durableSnapshot.rows) {
              mergedRows.set(row.key as TKey, {
                value: row.value as T,
                metadata: row.metadata,
              })
            }
            break
          }
          for (const options of activeSubsetOptions) {
            const subsetRows = await this.loadSubsetRowsUnsafe(
              options,
              adapter,
              target,
            )
            if (lifecycleGeneration !== this.lifecycleGeneration) return
            for (const row of subsetRows) {
              mergedRows.set(row.key, {
                value: row.value,
                metadata: row.metadata,
              })
            }
          }
          const durableRows = new Map(
            durableSnapshot.rows.map((row) => [row.key, row]),
          )
          for (const key of outsideDemandKeys) {
            if (mergedRows.has(key)) continue
            const row = durableRows.get(key)
            if (!row) continue
            mergedRows.set(key, {
              value: row.value as T,
              metadata: row.metadata,
            })
          }
          // Legacy adapters already certify atomic metadata and row versions.
          // No intervening write/reset means all bounded reads share that cut.
          // A changed certificate discards the whole attempt, including metadata.
          const after = await adapter.loadResumeSnapshot(target, {
            ...context,
            includeRows: false,
          })
          if (
            durableSnapshot.latestRowVersion === after.latestRowVersion &&
            durableSnapshot.resetEpoch === after.resetEpoch
          )
            break
        }
        if (
          peerMetadata?.throughRowVersion !== undefined &&
          durableSnapshot.latestRowVersion > peerMetadata.throughRowVersion
        ) {
          // The pull and the durable read take separate turns. Once the read
          // can include a later write, an old set must not restore metadata
          // after a row was deleted. A complete replay can keep unrelated
          // named writes and settle writes to the same key through the
          // position this read observed.
          const position = durableSnapshot.latestRowVersion
          const later = await adapter.pullSince?.(
            target,
            peerMetadata.throughRowVersion,
          )
          if (lifecycleGeneration !== this.lifecycleGeneration) return
          if (
            !later ||
            later.requiresFullReload ||
            !later.deltas ||
            later.latestRowVersion < position
          ) {
            namedMetadata = undefined
          } else {
            const mutations = new Map(
              peerMetadata.mutations.map((edit) => [edit.key, edit]),
            )
            for (const delta of later.deltas) {
              if (delta.latestRowVersion > position) continue
              for (const key of delta.deletedKeys)
                if (mutations.has(key))
                  mutations.set(key, deleteRowMetadataMutation(key))
              for (const edit of delta.rowMetadataMutations)
                if (mutations.has(edit.key)) mutations.set(edit.key, edit)
            }
            namedMetadata = Array.from(mutations.values(), (edit) => ({
              ...edit,
              confirmedByReplay: true,
            }))
          }
        }
      } catch (error) {
        if (lifecycleGeneration !== this.lifecycleGeneration) return
        // Recovery may have started while the adapter read was awaited.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.scopedRecovery) return
        // SQLite may reject its second read-admission check after a claim
        // expires. A read from that cache has no authority to fail the
        // Collection; recovery will reload its active demands.
        if (!this.cacheGenerationClaim || !this.hasExpiredCacheClaim()) {
          throw error
        }
        this.scheduleCacheClaimRecovery(lifecycleGeneration)
        return
      }

      // A peer reload can hold its persisted read past claim expiry. Its
      // rows and metadata cannot publish under the old generation. Recovery
      // needs this apply mutex, so start it only after this callback returns.
      // Renewal already skips a claim when scoped recovery has started.
      if (this.cacheGenerationClaim && !(await this.renewCacheClaim(adapter))) {
        this.scheduleCacheClaimRecovery(lifecycleGeneration)
        return
      }
      if (
        this.isScopedRecoveryPending() ||
        lifecycleGeneration !== this.lifecycleGeneration
      )
        return

      // The read observed storage at its own position, which can be newer
      // than the response that requested it; what it publishes is known there.
      this.latestRowVersion = Math.max(
        this.latestRowVersion,
        durableSnapshot.latestRowVersion,
      )
      const unreadPeerMetadata = namedMetadata
        ? new Map(
            namedMetadata.map((mutation) => {
              const typed = mutation as ReadPeerMetadata<TKey>
              return [typed.key, typed]
            }),
          )
        : undefined
      // Equal public rows do not republish. Without demand, validate only
      // accepted keys; do not publish unrelated durable rows without demand.
      if (
        !hasActiveDemand ||
        !skipUnchangedReplace ||
        !this.matchesCollectionSnapshot(mergedRows, collectionMetadata)
      ) {
        await this.acceptPeerNoticeReceipt(
          hasActiveDemand
            ? this.replaceCollectionSnapshot(
                Array.from(mergedRows, ([key, row]) => ({
                  key,
                  value: row.value,
                  metadata: row.metadata,
                })),
                collectionMetadata,
                replayDemand,
                unreadPeerMetadata,
              )
            : this.applyRowsToCollection(
                [],
                durableSnapshot.rows as Array<StoredRow<T, TKey>>,
                collectionMetadata,
                unreadPeerMetadata,
                new Set(outsideDemandKeys),
              ),
        )
      }
      if (lifecycleGeneration === this.lifecycleGeneration) {
        // The SQLite read establishes publication through this row version.
        // The coordinator term and sequence still come from the journal reply
        // and subsequent notices.
        this.advancePublicRowVersion(durableSnapshot.latestRowVersion)
      }
    } finally {
      if (
        this.activeHydrationContext === hydrationContext &&
        this.hydratingGeneration === lifecycleGeneration
      ) {
        this.hydratingGeneration = null
      }
      if (this.activeHydrationContext === hydrationContext) {
        this.activeHydrationContext = undefined
      }
    }
    if (lifecycleGeneration === this.lifecycleGeneration) {
      await this.flushQueuedHydrationTransactionsUnsafe(adapter)
      // Coordinator commits queued during this hydrate are processed outside
      // its scope. Leave the synchronous fast path closed until a later load
      // if any such commit still needs to be applied.
      if (
        truncateGeneration === this.sourceTruncateGeneration &&
        this.queuedTxCommitted.length === 0
      ) {
        for (const options of activeSubsetOptions) {
          if (this.activeSubsets.get(this.getSubsetKey(options)) === options) {
            this.hydratedDemands.add(getLoadSubsetDemandKey(options))
          }
        }
      }
    }
  }

  private attachIndexLifecycleListeners(): void {
    if (
      !this.collection ||
      this.indexAddedUnsubscribe ||
      this.indexRemovedUnsubscribe
    ) {
      return
    }

    this.indexAddedUnsubscribe = this.collection.on(`index:added`, (event) => {
      void this.ensurePersistedIndex(event.index).catch((error) => {
        console.warn(
          `Failed to ensure persisted index after index:added:`,
          error,
        )
      })
    })
    this.indexRemovedUnsubscribe = this.collection.on(
      `index:removed`,
      (event) => {
        void this.markIndexRemoved(event.index)
      },
    )
  }

  private async bootstrapPersistedIndexes(
    indexMetadataSnapshot?: Array<CollectionIndexMetadata>,
    adapter: HydrationPersistenceAdapter = this.persistence.adapter,
  ): Promise<Set<string>> {
    const collection = this.collection
    if (!collection && !indexMetadataSnapshot) {
      return new Set()
    }

    const indexMetadata =
      indexMetadataSnapshot ?? collection?.getIndexMetadata() ?? []
    const completedLocalIndexSignatures = new Set<string>()
    const lifecycleGeneration = this.lifecycleGeneration
    for (const metadata of indexMetadata) {
      const storageCollectionId = this.storageCollectionId
      const claimId = this.cacheGenerationClaim?.claimId
      const ensured = await this.ensureLocalPersistedIndex(metadata, adapter)
      if (
        ensured &&
        (await this.reconcilePersistedIndex(
          metadata,
          adapter,
          storageCollectionId,
          claimId,
          lifecycleGeneration,
          true,
        ))
      ) {
        completedLocalIndexSignatures.add(metadata.signature)
      }
    }
    return completedLocalIndexSignatures
  }

  private async requestCoordinatorPersistedIndexes(
    indexMetadata: Array<CollectionIndexMetadata>,
    completedLocalIndexSignatures: ReadonlySet<string>,
  ): Promise<void> {
    const lifecycleGeneration = this.lifecycleGeneration
    for (const metadata of indexMetadata) {
      if (!this.hasCurrentIndex(metadata)) continue
      const storageCollectionId = this.storageCollectionId
      const claimId = this.cacheGenerationClaim?.claimId
      await this.requestCoordinatorPersistedIndex(
        metadata,
        completedLocalIndexSignatures.has(metadata.signature),
      )
      await this.reconcilePersistedIndex(
        metadata,
        this.persistence.adapter,
        storageCollectionId,
        claimId,
        lifecycleGeneration,
        true,
      )
    }
  }

  /** Settle a late index operation against the Collection's current declaration. */
  private async reconcilePersistedIndex(
    indexMetadata: CollectionIndexMetadata,
    adapter: HydrationPersistenceAdapter,
    storageCollectionId: string,
    claimId: string | undefined,
    lifecycleGeneration: number,
    indexPresent: boolean,
  ): Promise<boolean> {
    while (
      lifecycleGeneration === this.lifecycleGeneration &&
      storageCollectionId === this.storageCollectionId
    ) {
      const declared = this.hasCurrentIndex(indexMetadata)
      if (declared === indexPresent) return declared
      if (declared) {
        if (!(await this.ensureLocalPersistedIndex(indexMetadata, adapter))) {
          return false
        }
      } else {
        if (!adapter.markIndexRemoved) return false
        try {
          await adapter.markIndexRemoved(
            this.storageTargetFor(storageCollectionId, claimId),
            indexMetadata.signature,
            { cacheGenerationClaimId: claimId },
          )
        } catch (error) {
          console.warn(`Failed to mark persisted index removed:`, error)
          return false
        }
      }
      indexPresent = declared
    }
    return false
  }

  private buildPersistedIndexSpec(
    index: CollectionIndexMetadata,
  ): PersistedIndexSpec {
    return {
      expressionSql: [stableSerialize(index.expression)],
      metadata: {
        name: index.name ?? null,
        resolver: toStableSerializable(index.resolver),
        options: toStableSerializable(index.options),
      },
    }
  }

  private async ensurePersistedIndex(
    indexMetadata: CollectionIndexMetadata,
    adapter: HydrationPersistenceAdapter = this.persistence.adapter,
  ): Promise<void> {
    if (this.scopedRecoveryPending) return
    const lifecycleGeneration = this.lifecycleGeneration
    await this.ensureCacheClaimActive()
    if (
      lifecycleGeneration !== this.lifecycleGeneration ||
      !this.hasCurrentIndex(indexMetadata)
    )
      return
    const completedLocally = await this.ensureLocalPersistedIndex(
      indexMetadata,
      adapter,
    )
    if (lifecycleGeneration !== this.lifecycleGeneration) return
    if (!this.hasCurrentIndex(indexMetadata)) {
      await this.markIndexRemoved(indexMetadata)
      return
    }
    await this.requestCoordinatorPersistedIndex(indexMetadata, completedLocally)
    if (
      lifecycleGeneration === this.lifecycleGeneration &&
      !this.hasCurrentIndex(indexMetadata)
    ) {
      await this.markIndexRemoved(indexMetadata)
    }
  }

  private hasCurrentIndex(indexMetadata: CollectionIndexMetadata): boolean {
    return (
      this.collection
        ?.getIndexMetadata()
        .some((current) => current.signature === indexMetadata.signature) ??
      false
    )
  }

  private async ensureLocalPersistedIndex(
    indexMetadata: CollectionIndexMetadata,
    adapter: HydrationPersistenceAdapter,
  ): Promise<boolean> {
    try {
      const spec = this.buildPersistedIndexSpec(indexMetadata)
      await adapter.ensureIndex(
        this.storageTargetFor(),
        indexMetadata.signature,
        spec,
        { cacheGenerationClaimId: this.cacheGenerationClaim?.claimId },
      )
      return true
    } catch (error) {
      console.warn(`Failed to ensure persisted index in adapter:`, error)
      return false
    }
  }

  private async requestCoordinatorPersistedIndex(
    indexMetadata: CollectionIndexMetadata,
    completedLocally: boolean,
  ): Promise<void> {
    try {
      const spec = this.buildPersistedIndexSpec(indexMetadata)
      await this.persistence.coordinator.requestEnsurePersistedIndex(
        this.storageCollectionId,
        indexMetadata.signature,
        spec,
        completedLocally ? this.persistence.adapter : undefined,
        completedLocally,
        this.cacheGenerationClaim?.claimId,
      )
    } catch (error) {
      console.warn(
        `Failed to ensure persisted index through coordinator:`,
        error,
      )
    }
  }

  private async markIndexRemoved(
    indexMetadata: CollectionIndexMetadata,
  ): Promise<void> {
    if (!this.persistence.adapter.markIndexRemoved) {
      return
    }

    try {
      if (this.scopedRecoveryPending) return
      const lifecycleGeneration = this.lifecycleGeneration
      await this.ensureCacheClaimActive()
      if (
        lifecycleGeneration !== this.lifecycleGeneration ||
        this.hasCurrentIndex(indexMetadata)
      )
        return
      await this.persistence.adapter.markIndexRemoved(
        this.storageTargetFor(),
        indexMetadata.signature,
        { cacheGenerationClaimId: this.cacheGenerationClaim?.claimId },
      )
      if (
        lifecycleGeneration === this.lifecycleGeneration &&
        this.hasCurrentIndex(indexMetadata)
      ) {
        await this.ensurePersistedIndex(indexMetadata)
      }
    } catch (error) {
      console.warn(`Failed to mark persisted index removed:`, error)
    }
  }
}

function createWrappedSyncConfig<
  T extends object,
  TKey extends string | number,
>(
  sourceSyncConfig: SyncConfig<T, TKey>,
  runtime: PersistedCollectionRuntime<T, TKey>,
  persistedReadiness?: PersistedReadinessTracker,
): SyncConfig<T, TKey> {
  return {
    ...sourceSyncConfig,
    sync: (params) => {
      const transactionStack: Array<OpenSyncTransaction<T, TKey>> = []
      const pendingPublicationTransactions: Array<
        OpenSyncTransaction<T, TKey>
      > = []
      const getOpenTransaction = () =>
        transactionStack[transactionStack.length - 1]
      const settlePublicationAdmissionWaiters = (
        transaction: OpenSyncTransaction<T, TKey>,
      ) => {
        const waiters = transaction.publicationAdmissionWaiters
        transaction.publicationAdmissionWaiters = undefined
        waiters?.forEach((release) => release())
      }
      const bindToCurrentHydration = (
        transaction: OpenSyncTransaction<T, TKey>,
      ) => {
        // A transaction binds to a storage read when it commits (decision 12).
        if (!runtime.isHydratingNow()) return
        // A commit cannot replay inside a read ahead of an older source
        // commit already waiting for its ordinary mutex turn. Keep the read
        // binding so a diverted partial update still receives its baseline.
        transaction.queuedBecauseHydrating =
          !pendingPublicationTransactions.some(
            (older) => !older.queuedBecauseHydrating,
          )
        transaction.hydrationSequence = runtime.getHydrationSequence()
      }
      const assertHydrationSequenceCurrent = (
        transaction: OpenSyncTransaction<T, TKey>,
      ) => {
        if (
          transaction.hydrationSequence !== undefined &&
          transaction.hydrationSequence !== runtime.getHydrationSequence()
        ) {
          throw new InvalidPersistedCollectionConfigError(
            `a persisted sync transaction cannot cross a hydration cycle`,
          )
        }
      }
      const markPendingMetadataDependency = (
        transaction: OpenSyncTransaction<T, TKey>,
      ) => {
        const openTransaction = getOpenTransaction()
        if (openTransaction) {
          transaction.hasDependentSuccessor = true
        }
      }
      const removePendingPublicationTransaction = (
        transaction: OpenSyncTransaction<T, TKey>,
      ) => {
        const index = pendingPublicationTransactions.indexOf(transaction)
        if (index === -1) return
        pendingPublicationTransactions.splice(index, 1)
        // A deferred transaction that never reaches the Collection releases
        // the optimistic rows it held, and enclosing inserts judged against
        // its writes are judged again without them.
        if (!transaction.handedToCollection) {
          params.collection._state.recomputeOptimisticState(false)
          rejudgeEnclosing(
            transaction.truncate ? undefined : transaction.operationKeys,
          )
        }
      }
      // Committed source transactions not yet handed to the Collection. Core
      // holds settled optimistic rows on their keys until they apply, and a
      // late hydration seed cannot supersede them.
      params.collection._state.setDeferredSyncKeys(
        (key) =>
          pendingPublicationTransactions.some(
            (transaction) =>
              !transaction.handedToCollection &&
              transaction.operationKeys.has(key),
          ),
        () =>
          pendingPublicationTransactions.filter(
            (transaction) => !transaction.handedToCollection,
          ),
      )
      // A source receipt is accepted once its rows are durable, and resolves
      // when core makes them visible.
      const visibleAfterDurable = (
        transaction: OpenSyncTransaction<T, TKey>,
        durable: Promise<void>,
      ): Promise<void> => {
        const visible = durable.then(async () => {
          const receipt = transaction.applicationReceipt
          if (receipt !== undefined && receipt !== true) await receipt
        })
        void visible.catch(() => undefined)
        return withAcceptedReceipt(visible, durable)
      }
      const settleRuntimeTransaction = (
        transaction: OpenSyncTransaction<T, TKey>,
        applied: Promise<void>,
      ) => {
        const settle = () => removePendingPublicationTransaction(transaction)
        void applied.then(settle, settle)
      }
      const metadataValue = (write: MetadataWrite) =>
        write.type === `delete` ? undefined : write.value
      // The row that the source's staged writes leave, in commit order then
      // the open transactions, or undefined when none writes the key. Each
      // transaction keeps its row per key, so the read folds one entry per
      // transaction. `before` stops at one transaction, using the row it had
      // left just before one of its inserts.
      const stagedRow = (
        key: TKey,
        before?: {
          transaction: OpenSyncTransaction<T, TKey>
          row?: StagedRow<T>
        },
      ): { present: boolean; value?: T } | undefined => {
        let row: { present: boolean; value?: T } | undefined
        for (const transactions of [
          pendingPublicationTransactions,
          transactionStack,
        ])
          for (const transaction of transactions) {
            if (transaction.truncate) row = { present: false }
            const staged =
              transaction === before?.transaction
                ? before.row
                : transaction.stagedRows.get(key)
            if (staged)
              row = staged.partial
                ? {
                    present: true,
                    value: {
                      ...(row === undefined
                        ? params.collection._state.getAcceptedSyncedRow(key)
                        : row.value),
                      ...staged.value,
                    } as T,
                  }
                : staged
            if (transaction === before?.transaction) return row
          }
        return row
      }
      // The row a committing transaction lands on: the committed transactions
      // it follows, or else core. Enclosing open transactions apply after it.
      const rowBeneathCommit = (key: TKey) => {
        let row: { present: boolean } | undefined
        for (const transaction of pendingPublicationTransactions) {
          if (transaction.truncate) row = { present: false }
          row = transaction.stagedRows.get(key) ?? row
        }
        return row
          ? row.present
          : params.collection._state.hasAcceptedSyncedRow(key)
      }
      // Row metadata lives with its row (decision 23): the source's view holds
      // a row when its staged writes leave one, or else core does.
      const sourceHasRow = (
        key: TKey,
        before?: { transaction: OpenSyncTransaction<T, TKey> },
      ) => {
        const staged = stagedRow(key, before)
        return staged
          ? staged.present
          : params.collection._state.hasAcceptedSyncedRow(key)
      }
      // A transaction begun inside an open one commits ahead of it, so an
      // enclosing insert of a key it wrote can land on a different row, or
      // on no row. An insert replaces the row it lands on (decision C1), so
      // the enclosing transaction stays valid, but whether its insert clears
      // metadata follows the row it now lands on, as in core.
      // Only the keys that landed ahead are judged again; without keys, as
      // after a truncate, every key is but the seeds the truncate kept.
      const rejudgeEnclosing = (
        written?: Iterable<TKey>,
        kept?: ReadonlySet<TKey>,
      ) => {
        for (const transaction of transactionStack) {
          const keys = written ?? transaction.implicitMetadata.keys()
          // An insert without metadata clears it unless it now re-inserts;
          // when every one re-inserts, the write before them stands.
          for (const key of keys) {
            const implicit = transaction.implicitMetadata.get(key)
            if (!implicit || kept?.has(key)) continue
            const clears = implicit.inserts.some(
              (insert) =>
                !isEqualReinsert(key, insert.value, {
                  transaction,
                  row: insert.before,
                }),
            )
            if (clears)
              transaction.rowMetadataWrites.set(key, { type: `delete` })
            else if (implicit.previous)
              transaction.rowMetadataWrites.set(key, implicit.previous)
            else transaction.rowMetadataWrites.delete(key)
          }
        }
        // A set over a row beneath its transaction lands on that row in
        // commit order, also once its own commit puts it beneath an open
        // enclosing transaction. While the row is missing it never happened.
        for (const transaction of [
          ...pendingPublicationTransactions,
          ...transactionStack,
        ])
          if (!transaction.handedToCollection)
            for (const [key, set] of transaction.metadataOverRowBeneath) {
              // A row this tab has not loaded may still be in storage, where
              // the set lands (2026-12-11). A row this run has taken out of
              // the view is missing, and the set never happened.
              if (
                sourceHasRow(key, { transaction }) ||
                transaction.stagedRows.get(key)?.present === true ||
                (stagedRow(key, { transaction }) === undefined &&
                  !runtime.hasRunTouchedRow(key))
              )
                transaction.rowMetadataWrites.set(key, set)
              else dropRowMetadataSet(transaction.rowMetadataWrites, key, set)
            }
      }
      // An insert equal to a row a source wrote in this run, this tab's or a
      // peer's, keeps its metadata (the row-metadata rules of 2026-10-05 and
      // decision 11); over a cached or seeded row it is an insert. Without a
      // staged write, core classifies the insert against its accepted rows.
      const isEqualReinsert = (
        key: TKey,
        value: T,
        before?: {
          transaction: OpenSyncTransaction<T, TKey>
          row?: StagedRow<T>
        },
      ): boolean => {
        const staged = stagedRow(key, before)
        if (staged) return staged.present && deepEquals(staged.value, value)
        return (
          runtime.isRunWritten(key) &&
          params.collection._state.classifyPendingSyncedInsert(key, value) ===
            `update`
        )
      }
      // A metadata read sees the open transactions' writes, innermost first,
      // then the newest staged one, then the Collection's. A truncate hides
      // older row metadata. Reading a staged write makes its transaction a
      // dependency.
      const readStagedMetadata = <K>(
        key: K,
        getMap: (
          transaction: OpenSyncTransaction<T, TKey>,
        ) => Map<K, MetadataWrite>,
        truncates: boolean,
        stored: () => unknown,
      ): unknown => {
        if (startupState.cleanedUp) return undefined
        for (let index = transactionStack.length - 1; index >= 0; index--) {
          const transaction = transactionStack[index]!
          const write = getMap(transaction).get(key)
          if (write) return metadataValue(write)
          if (truncates && transaction.truncate) return undefined
        }
        for (
          let index = pendingPublicationTransactions.length - 1;
          index >= 0;
          index--
        ) {
          const transaction = pendingPublicationTransactions[index]!
          const write = getMap(transaction).get(key)
          if (write || (truncates && transaction.truncate)) {
            markPendingMetadataDependency(transaction)
            return write && metadataValue(write)
          }
        }
        return stored()
      }
      const abortPublicationTransaction = (
        transaction: OpenSyncTransaction<T, TKey>,
        error: unknown,
      ) => {
        removePendingPublicationTransaction(transaction)
        settlePublicationAdmissionWaiters(transaction)
        return createHandledRejection(error)
      }
      const updateMetadataWrite = <K>(
        key: K,
        write: MetadataWrite,
        getMap: (
          transaction: OpenSyncTransaction<T, TKey>,
        ) => Map<K, MetadataWrite>,
        contextName: string,
      ) => {
        if (startupState.cleanedUp) return
        const openTransaction = getOpenTransaction()
        if (openTransaction?.terminalFailure ?? getTerminalFailure()) return
        if (!openTransaction) {
          throw new InvalidPersistedCollectionConfigError(
            `${contextName} must be called within an open sync transaction`,
          )
        }
        getMap(openTransaction).set(key, write)
      }
      let fullStartPromise: Promise<void> | null = null
      let stopNetworkFirstGate = () => {}
      let sourceResultPromise: Promise<SyncConfigRes> | null = null
      let resolveSourceResultAssigned!: () => void
      const sourceResultAssigned = new Promise<void>((resolve) => {
        resolveSourceResultAssigned = resolve
      })
      const startupState = { cleanedUp: false }
      const isCleanedUp = () => startupState.cleanedUp
      type SubsetAcquisition = {
        forwarded: boolean
        source?: SyncConfigRes
        cancelAdmissionWait?: () => void
      }
      const acquisitions = new Map<LoadSubsetOptions, SubsetAcquisition>()
      // Resolves when the reservation ends (committed, abandoned, or
      // discarded by cleanup; maintainer decision on PR #2265) or when the
      // load's own demand aborts. The load then runs, or rejects through its
      // own signal.
      const waitForPublicationAdmission = (
        transaction: OpenSyncTransaction<T, TKey>,
        options: LoadSubsetOptions,
        acquisition: SubsetAcquisition,
      ): Promise<void> =>
        new Promise<void>((resolve) => {
          const waiters = (transaction.publicationAdmissionWaiters ??=
            new Set())
          const settle = () => {
            waiters.delete(settle)
            options.signal?.removeEventListener(`abort`, settle)
            acquisition.cancelAdmissionWait = undefined
            resolve()
          }
          if (options.signal?.aborted) return settle()
          waiters.add(settle)
          options.signal?.addEventListener(`abort`, settle, { once: true })
          acquisition.cancelAdmissionWait = settle
        })
      const getTerminalFailure = () => runtime.getCurrentTerminalFailure()
      // Network-first initial rendering: once the deadline passes, or the
      // remote fails, a completed restore that installed rows opens the
      // Collection. An empty restore keeps it loading, so an empty list never
      // stands for data the network has not answered yet. An on-demand
      // Collection restores per demand instead: each covered load settles
      // from SQLite after its own wait (`settleCoveredDemand`), and query
      // readiness follows its loads.
      const openFromDisk = () => {
        if (
          !persistedReadiness ||
          persistedReadiness.onDemand ||
          isCleanedUp() ||
          getTerminalFailure()
        )
          return
        if (persistedReadiness.getSnapshot().status !== `ready`) return
        if (params.collection.status !== `loading`) return
        if (params.collection.size === 0) return
        markCoreReady()
      }
      // The wrapper marks core ready outside the sync function. The status
      // reads `ready` before ready callbacks and ready-event subscribers run,
      // so one that throws surfaces as uncaught and the Collection stays
      // ready, as core reports other subscriber errors. A throw from
      // markReady itself is a contract violation and reaches the caller.
      const markCoreReady = () => {
        const readyFailures = params.collection._lifecycle.deferReadyFailures()
        try {
          params.markReady()
        } finally {
          const failure = readyFailures()
          if (failure)
            queueMicrotask(() => {
              throw failure.error
            })
        }
      }
      // A remote that fails before the restore finishes waits for it: the
      // restored rows open the Collection and the failure shows as its
      // error; without rows, the first load fails.
      const failUpstream = (error: unknown) => {
        openFromDisk()
        runtime.reportSyncError(error, `sync adapter`)
      }
      const createHandledRejection = (error: unknown): Promise<never> => {
        const rejected = Promise.reject(error)
        void rejected.catch(() => undefined)
        return rejected
      }
      const captureSeedBases = (transaction: OpenSyncTransaction<T, TKey>) => {
        if (!transaction.seedBases) return
        for (const key of transaction.operationKeys)
          if (runtime.holdsHydrationSeed(key))
            transaction.seedBases.set(
              key,
              params.collection._state.getAcceptedSyncedRow(key),
            )
      }
      const applyTransactionToCollection = (
        transaction: OpenSyncTransaction<T, TKey>,
        signal?: AbortSignal,
      ): SyncAppliedReceipt => {
        if (transaction.applicationReceipt !== undefined) {
          return transaction.applicationReceipt
        }
        try {
          assertHydrationSequenceCurrent(transaction)

          params.begin(transaction.beginOptions)
          const writeBaseline =
            transaction.baselineMetadata &&
            params.metadata &&
            params.collection._captureBaselineRowMetadata()
          if (transaction.truncateOptions)
            params.truncate(transaction.truncateOptions)
          captureSeedBases(transaction)
          transaction.operations.forEach((operation) => {
            if (operation.type === `delete`) {
              params.write({ type: `delete`, key: operation.key })
              return
            }
            // An insert names the whole row, so it replaces the row it lands
            // on: a seeded or cached row, which is older than every source
            // write, or a row an enclosing open transaction hid when it was
            // written and this insert committed ahead of. The wrapper judged
            // its metadata when the source wrote it: an insert that clears
            // metadata staged a delete, and an equal re-insert keeps it
            // without writing it. Core applies it as an update that names the
            // whole row, so only those writes change its metadata.
            params.write({
              type: `update`,
              value: operation.value,
              metadata: operation.metadata,
              ...(transaction.insertOperations.has(operation)
                ? { [syncWriteNamesWholeRow]: true }
                : {}),
            } as ChangeMessageOrDeleteKeyMessage<T, TKey>)
          })
          if (params.metadata) {
            for (const [key, write] of transaction.rowMetadataWrites) {
              applyRowMetadataWrite(
                params.metadata.row,
                (rowKey) =>
                  params.collection._state.hasAcceptedSyncedRow(rowKey),
                key,
                write,
              )
            }
            if (
              writeBaseline &&
              transaction.baselineMetadata &&
              !signal?.aborted
            ) {
              runtime.seedBaselineMetadata(
                transaction.baselineMetadata,
                params.metadata.row,
                writeBaseline,
              )
            }
            for (const [key, write] of transaction.collectionMetadataWrites) {
              applyMetadataWrite(params.metadata.collection, key, write)
            }
          }

          // Core takes the transaction in `commit()` unless its signal has
          // aborted; only then do core's own holds cover its keys.
          transaction.handedToCollection = signal?.aborted !== true
          const applied = params.commit(signal)
          // A row key or publication callback can reload during application.
          // Authority from the old transaction belongs to its original run.
          if (
            transaction.handedToCollection &&
            transaction.lifecycleGeneration === runtime.getLifecycleGeneration()
          )
            runtime.noteRunWrites(
              transaction.operationKeys,
              transaction.rowMetadataWrites.keys(),
              transaction.truncate,
            )
          transaction.applicationReceipt = applied
          // Core accepted the transaction, so it is no longer staged here;
          // the receipt resolves when it is visible.
          removePendingPublicationTransaction(transaction)
          if (applied !== true) void applied.catch(() => undefined)
          return applied
        } catch (error) {
          transaction.handedToCollection = false
          removePendingPublicationTransaction(transaction)
          throw error
        }
      }
      runtime.setCollection(
        params.collection as Collection<T, TKey, PersistedCollectionUtils>,
        {
          begin: params.begin,
          write: params.write as SyncControlFns<T, TKey>[`write`],
          commit: params.commit,
          truncate: () => params.truncate({ markReady: false }),
          metadata: params.metadata ?? null,
          fail: params.fail,
        },
      )
      // Rows a storage read or a peer's notice lands in the Collection come
      // ahead of the open source transactions (decisions 7, 10, and 11).
      runtime.setInternalApplyListener(rejudgeEnclosing)

      const findReservedTransaction = () =>
        transactionStack.find(
          (transaction) => transaction.reservesCommitTurn === true,
        )
      runtime.setReservedCommitControls(
        () => {
          const transaction = findReservedTransaction()
          if (!transaction) return undefined
          // Admission waiters settle when the transaction commits, aborts, or
          // cleanup discards it. Every outcome closes the reservation.
          return (transaction.reservationEnded ??= new Promise<void>(
            (resolve) => {
              ;(transaction.publicationAdmissionWaiters ??= new Set()).add(
                resolve,
              )
            },
          ))
        },
        // A peer reset abandons every reservation built before it: later writes
        // are dropped, the commit rejects, and its waiters run.
        () => {
          for (const transaction of transactionStack) {
            if (!transaction.reservesCommitTurn) continue
            transaction.reservesCommitTurn = false
            transaction.terminalFailure ??= {
              error: new SyncTransactionAbortedError(),
            }
            settlePublicationAdmissionWaiters(transaction)
          }
        },
      )

      const persistenceCapability: SyncPersistenceCapabilityV1<TKey> = {
        protocol: SYNC_PERSISTENCE_PROTOCOL,
        version: SYNC_PERSISTENCE_VERSION,
        get managedCacheGeneration() {
          return runtime.hasManagedCacheGeneration()
        },
        get startupCacheGenerationRotated() {
          return runtime.hasRotatedStartupCacheGeneration()
        },
        reserveCommitTurn: () => {
          const openTransaction = getOpenTransaction()
          // An abandoned transaction or a failed run cannot reserve again.
          if (
            openTransaction &&
            !(openTransaction.terminalFailure ?? getTerminalFailure())
          )
            openTransaction.reservesCommitTurn = true
        },
        hydrateBaseline: async () => {
          if (startupState.cleanedUp) return
          // The source holds this reservation itself, so waiting for its
          // commit here would wait for the caller.
          if (findReservedTransaction()) {
            throw new InvalidPersistedCollectionConfigError(
              `hydrateBaseline cannot run while this source's reserved sync transaction is open`,
            )
          }
          try {
            await runtime.ensureResumeBaselineHydrated()
          } catch (error) {
            throw runtime.reportSyncError(error)
          }
        },
        startScopedRecovery: (resetMetadata) =>
          startupState.cleanedUp
            ? Promise.resolve()
            : runtime.startScopedRecovery(resetMetadata),
        scanPersistedRows: (options) =>
          startupState.cleanedUp
            ? Promise.resolve([])
            : runtime.scanPersistedRows(options),
        resumeSnapshot: {
          certify: async () => {
            if (startupState.cleanedUp) return
            try {
              await runtime.ensureResumeBaselineCertified()
            } catch (error) {
              throw runtime.reportSyncError(error)
            }
          },
          getKeySetEvidence: () =>
            startupState.cleanedUp ? undefined : runtime.getKeySetEvidence(),
          expectCurrentCommit: () => {
            if (startupState.cleanedUp) return
            const openTransaction = getOpenTransaction()
            if (!openTransaction) {
              throw new InvalidPersistedCollectionConfigError(
                `resumeSnapshot.expectCurrentCommit must be called within an open sync transaction`,
              )
            }
            openTransaction.expectedResumeGenerationOwner =
              runtime.getResumeGenerationOwner()
          },
          ...(runtime.supportsSourceProgressAdmission()
            ? {
                readSourceProgress: (key: string, restore?: boolean) =>
                  runtime.readSourceProgress(key, restore),
              }
            : {}),
          ...(runtime.supportsSourceProgress()
            ? {
                expectSourceProgress: (
                  progress: NonNullable<PersistedTx[`sourceProgress`]>,
                ) => {
                  if (startupState.cleanedUp) return
                  const openTransaction = getOpenTransaction()
                  if (!openTransaction) {
                    throw new InvalidPersistedCollectionConfigError(
                      `resumeSnapshot.expectSourceProgress must be called within an open sync transaction`,
                    )
                  }
                  openTransaction.sourceProgress = progress
                },
                getSourceProgressCompatible: () =>
                  runtime.getSourceProgressCompatible(),
                hasAppliedSourcePrefix: (
                  prefix: SyncPersistenceSourcePrefix<TKey>,
                ) =>
                  startupState.cleanedUp
                    ? Promise.resolve(false)
                    : runtime.hasAppliedSourcePrefix(prefix),
              }
            : {}),
        },
      }

      let sourceSession = 0
      // Upstream reports and failures wait for persisted startup, as
      // markReady does. Readiness, reports, and failures reach core in the
      // order the adapter made them, after startup and after the sync
      // function returned its result.
      let adapterCalls = Promise.resolve()
      const afterStartup = (call: () => void | Promise<void>) => {
        if (startupState.cleanedUp || getTerminalFailure()) return
        adapterCalls = adapterCalls
          .then(() => fullStartPromise ?? runtime.ensureStarted())
          .then(
            async () => {
              if (isCleanedUp() || getTerminalFailure()) return
              try {
                await call()
              } catch (error) {
                // The call broke the Collection's state machine. It is too
                // late to throw at the adapter, so it crashes the Collection,
                // as a throwing sync function does.
                params.collection._lifecycle.crash(error)
              }
            },
            // A failed startup reports its own failure.
            () => undefined,
          )
      }
      const reportUpstreamError = (error: unknown) =>
        afterStartup(() => failUpstream(error))
      // Persisted demand coverage ends with the rows it described, at a
      // truncate and at a snapshot transaction, which replaces every row.
      const endDemandCoverage = (transaction: OpenSyncTransaction<T, TKey>) => {
        for (const { key } of wrappedParams.metadata?.collection.list(
          DEMAND_COVERAGE_PREFIX,
        ) ?? []) {
          transaction.collectionMetadataWrites.set(key, { type: `delete` })
        }
      }
      const wrappedParams = {
        ...params,
        fail: reportUpstreamError,
        reportError: (error: unknown) =>
          afterStartup(() => params.reportError(error)),
        reportHealthy: (error?: unknown) =>
          afterStartup(() => params.reportHealthy(error)),
        markReady: () =>
          afterStartup(async () => {
            await sourceResultAssigned
            try {
              await sourceResultPromise
            } catch (error) {
              failUpstream(error)
              return
            }
            if (isCleanedUp() || getTerminalFailure()) return
            markCoreReady()
          }),
        begin: (options?: { snapshot?: boolean }) => {
          if (startupState.cleanedUp) return undefined
          // A snapshot replaces every synced row, durable ones included, as a
          // truncate at its start does.
          if (options?.snapshot) runtime.noteSourceTruncate()
          const transaction: OpenSyncTransaction<T, TKey> = {
            operations: [],
            partialUpdateOperationIndexes: new Set(),
            insertOperations: new Set(),
            implicitMetadata: new Map(),
            stagedRows: new Map(),
            rowMetadataWrites: new Map(),
            metadataOverRowBeneath: new Map(),
            collectionMetadataWrites: new Map(),
            truncate: options?.snapshot === true,
            beginOptions: options,
            lifecycleGeneration: runtime.getLifecycleGeneration(),
            operationKeys: new Set(),
          }
          if (options?.snapshot) endDemandCoverage(transaction)
          transactionStack.push(transaction)
        },
        write: (message: ChangeMessageOrDeleteKeyMessage<T, TKey>) => {
          if (startupState.cleanedUp) return
          const openTransaction = getOpenTransaction()
          const terminalFailure =
            openTransaction?.terminalFailure ?? getTerminalFailure()
          if (terminalFailure) {
            if (openTransaction)
              openTransaction.terminalFailure = terminalFailure
            return
          }
          if (!openTransaction) {
            throw new NoPendingSyncTransactionWriteError()
          }
          const normalization = runtime.normalizeSyncWriteMessage(message)
          const reinserts =
            message.type === `insert` &&
            isEqualReinsert(normalization.operation.key, message.value)

          if (
            message.type === `update` &&
            sourceSyncConfig.rowUpdateMode !== `full`
          ) {
            openTransaction.partialUpdateOperationIndexes.add(
              openTransaction.operations.length,
            )
            for (const pending of pendingPublicationTransactions) {
              if (
                pending.truncate ||
                pending.operationKeys.has(normalization.operation.key)
              ) {
                markPendingMetadataDependency(pending)
              }
            }
          }

          // An insert or a write that names metadata decides the key's
          // metadata in this transaction; no earlier set relies on a row
          // beneath it any longer.
          if (message.type !== `update` || message.metadata !== undefined)
            openTransaction.metadataOverRowBeneath.delete(
              normalization.operation.key,
            )
          if (message.type === `insert`)
            openTransaction.insertOperations.add(normalization.operation)
          openTransaction.operations.push(normalization.operation)
          openTransaction.operationKeys.add(normalization.operation.key)
          const staged = openTransaction.stagedRows.get(
            normalization.operation.key,
          )
          openTransaction.stagedRows.set(
            normalization.operation.key,
            normalization.operation.type === `delete`
              ? { present: false, partial: false }
              : openTransaction.partialUpdateOperationIndexes.has(
                    openTransaction.operations.length - 1,
                  )
                ? {
                    present: true,
                    value: {
                      ...staged?.value,
                      ...normalization.operation.value,
                    },
                    partial: staged?.partial ?? true,
                  }
                : {
                    present: true,
                    value: normalization.operation.value,
                    partial: false,
                  },
          )
          // A write that names the row's metadata ends the inserts that
          // decided it. An update without metadata keeps it, and an insert
          // without metadata joins those inserts.
          if (message.type === `delete` || message.metadata !== undefined)
            openTransaction.implicitMetadata.delete(normalization.operation.key)
          if (normalization.operation.type === `delete`) {
            openTransaction.rowMetadataWrites.set(normalization.operation.key, {
              type: `delete`,
            })
          } else if (
            message.type === `insert` &&
            normalization.operation.metadata === undefined
          ) {
            // An insert names the row's whole metadata, so one without
            // metadata clears it; the last write for a key wins.
            const key = normalization.operation.key
            const implicit = openTransaction.implicitMetadata.get(key)
            const insert = { value: message.value, before: staged }
            if (implicit) implicit.inserts.push(insert)
            else
              openTransaction.implicitMetadata.set(key, {
                inserts: [insert],
                previous: openTransaction.rowMetadataWrites.get(key),
              })
            if (!reinserts)
              openTransaction.rowMetadataWrites.set(key, { type: `delete` })
          } else if (normalization.operation.metadata !== undefined) {
            openTransaction.rowMetadataWrites.set(normalization.operation.key, {
              type: `set`,
              value: normalization.operation.metadata,
            })
          }
        },
        metadata: params.metadata
          ? {
              persistence: persistenceCapability,
              row: {
                // A staged row goes missing only by a staged delete, which
                // clears its metadata, or a truncate, which hides it; a set
                // that lands on a missing row is dropped (decision 23).
                // A tab reads a row's metadata only for a row in its view
                // (2026-12-10), even when storage holds the row.
                get: (key: TKey) =>
                  sourceHasRow(key)
                    ? readStagedMetadata(
                        key,
                        (transaction) => transaction.rowMetadataWrites,
                        true,
                        () => params.metadata!.row.get(key),
                      )
                    : undefined,
                set: (key: TKey, value: unknown) => {
                  const openTransaction = getOpenTransaction()
                  openTransaction?.implicitMetadata.delete(key)
                  const previous = openTransaction?.rowMetadataWrites.get(key)
                  const write = {
                    type: `set` as const,
                    value,
                    beneath:
                      previous?.type === `set` ? previous.beneath : previous,
                  }
                  updateMetadataWrite(
                    key,
                    write,
                    (t) => t.rowMetadataWrites,
                    `metadata.row.set`,
                  )
                  // Before this transaction writes the row, the set relies on
                  // the row beneath it, which an inner commit can delete.
                  if (openTransaction?.stagedRows.has(key) === false)
                    openTransaction.metadataOverRowBeneath.set(key, write)
                  else openTransaction?.metadataOverRowBeneath.delete(key)
                },
                delete: (key: TKey) => {
                  getOpenTransaction()?.metadataOverRowBeneath.delete(key)
                  getOpenTransaction()?.implicitMetadata.delete(key)
                  updateMetadataWrite(
                    key,
                    { type: `delete` },
                    (t) => t.rowMetadataWrites,
                    `metadata.row.delete`,
                  )
                },
              },
              collection: {
                get: (key: string) =>
                  readStagedMetadata(
                    key,
                    (transaction) => transaction.collectionMetadataWrites,
                    false,
                    () => params.metadata!.collection.get(key),
                  ),
                set: (key: string, value: unknown) => {
                  updateMetadataWrite(
                    key,
                    { type: `set`, value },
                    (t) => t.collectionMetadataWrites,
                    `metadata.collection.set`,
                  )
                },
                delete: (key: string) => {
                  updateMetadataWrite(
                    key,
                    { type: `delete` },
                    (t) => t.collectionMetadataWrites,
                    `metadata.collection.delete`,
                  )
                },
                list: (prefix?: string) => {
                  const merged = new Map(
                    params
                      .metadata!.collection.list()
                      .map(({ key, value }) => [key, value]),
                  )
                  const pendingOwners = new Map<
                    string,
                    OpenSyncTransaction<T, TKey>
                  >()
                  for (const transaction of pendingPublicationTransactions) {
                    for (const [
                      key,
                      metadataWrite,
                    ] of transaction.collectionMetadataWrites) {
                      if (!prefix || key.startsWith(prefix)) {
                        pendingOwners.set(key, transaction)
                      }
                      applyMetadataWrite(merged, key, metadataWrite)
                    }
                  }
                  for (const transaction of transactionStack) {
                    for (const [
                      key,
                      metadataWrite,
                    ] of transaction.collectionMetadataWrites) {
                      pendingOwners.delete(key)
                      applyMetadataWrite(merged, key, metadataWrite)
                    }
                  }
                  // Depend only on pending writes that still decide this
                  // list, including deletes that keep a matching key absent.
                  for (const owner of new Set(pendingOwners.values())) {
                    markPendingMetadataDependency(owner)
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
          : undefined,
        truncate: (options?: { markReady?: boolean }) => {
          if (startupState.cleanedUp) return
          runtime.noteSourceTruncate()
          const openTransaction = getOpenTransaction()
          if (openTransaction?.terminalFailure ?? getTerminalFailure()) return
          if (!openTransaction) {
            throw new NoPendingSyncTransactionWriteError()
          }

          openTransaction.operations = []
          openTransaction.operationKeys.clear()
          openTransaction.partialUpdateOperationIndexes.clear()
          openTransaction.insertOperations.clear()
          openTransaction.implicitMetadata.clear()
          openTransaction.stagedRows.clear()
          openTransaction.rowMetadataWrites.clear()
          openTransaction.metadataOverRowBeneath.clear()
          // Intentionally preserve collectionMetadataWrites across truncate.
          // Callers (for example electric resume/reset handling) may stage
          // collection-scoped metadata before truncating row data, and those
          // writes must commit atomically with the truncate transaction.
          endDemandCoverage(openTransaction)
          openTransaction.truncate = true
          openTransaction.truncateOptions = options ?? {}
        },
        commit: (signal?: AbortSignal) => {
          if (startupState.cleanedUp) return true
          const openTransaction = transactionStack.pop()
          const terminalFailure =
            openTransaction?.terminalFailure ?? getTerminalFailure()
          if (terminalFailure) {
            if (openTransaction) {
              return abortPublicationTransaction(
                openTransaction,
                terminalFailure.error,
              )
            }
            return createHandledRejection(terminalFailure.error)
          }
          if (!openTransaction) {
            throw new NoPendingSyncTransactionCommitError()
          }

          // These controls belong to the source. A source callback can run
          // during an internal read or publication and still owes storage.
          if (signal?.aborted) {
            const error = new SyncTransactionAbortedError()
            return abortPublicationTransaction(openTransaction, error)
          }
          if (runtime.isScopedRecoveryPending()) {
            const error = new SyncTransactionAbortedError()
            return abortPublicationTransaction(openTransaction, error)
          }
          bindToCurrentHydration(openTransaction)
          // A transaction applies its rows, then its metadata, so a set lands
          // on the row it leaves or the row beneath it. Any other set goes
          // only to storage (2026-12-11, maintainer decision 2026-12-17).
          const storedRowMetadataWrites = new Map<TKey, MetadataWrite>()
          for (const [key, write] of openTransaction.rowMetadataWrites) {
            if (write.type !== `set`) continue
            const staged = openTransaction.stagedRows.get(key)
            if (
              staged
                ? staged.present
                : !openTransaction.truncate && rowBeneathCommit(key)
            )
              continue
            storedRowMetadataWrites.set(key, write)
            dropRowMetadataSet(openTransaction.rowMetadataWrites, key, write)
            openTransaction.metadataOverRowBeneath.delete(key)
          }
          const transaction = {
            operations: openTransaction.operations,
            partialUpdateOperationIndexes:
              openTransaction.partialUpdateOperationIndexes,
            rowMetadataWrites: openTransaction.rowMetadataWrites,
            storedRowMetadataWrites,
            collectionMetadataWrites: openTransaction.collectionMetadataWrites,
            hydrationSequence: openTransaction.hydrationSequence,
            truncate: openTransaction.truncate,
            // The handoff fills it; the durable step reads it.
            seedBases: (openTransaction.seedBases = new Map()),
            lifecycleGeneration: openTransaction.lifecycleGeneration,
            expectedResumeGenerationOwner:
              openTransaction.expectedResumeGenerationOwner,
            sourceProgress: openTransaction.sourceProgress,
            signal,
            prependHydrationRows: (
              rows: Array<{ key: TKey; value: T; metadata?: unknown }>,
            ) => {
              const baselineOperations: Array<
                NormalizedSyncOperation<T, TKey>
              > = rows.map(({ key, value }) => ({
                type: `update`,
                key,
                value,
              }))
              openTransaction.operations = baselineOperations.concat(
                openTransaction.operations,
              )
              const baselineMetadata = (openTransaction.baselineMetadata ??=
                new Map())
              for (const { key, value, metadata } of rows) {
                // The baseline row comes first, under the transaction's own
                // writes of the key.
                const staged = openTransaction.stagedRows.get(key)
                if (!staged || staged.partial)
                  openTransaction.stagedRows.set(key, {
                    present: true,
                    value: { ...value, ...staged?.value },
                    partial: false,
                  })
                // Keep the recovery read out of the durable source writes.
                // Core receives its metadata with the row and judges whether
                // the value is still a seed (D4/D9/D15/D18).
                baselineMetadata.set(key, metadata)
              }
            },
            captureSeedBases: () => captureSeedBases(openTransaction),
            applyToCollection: () =>
              applyTransactionToCollection(openTransaction, signal),
            shouldFailStopOnAbort: () => openTransaction.hasDependentSuccessor,
          }
          openTransaction.signal = signal
          pendingPublicationTransactions.push(openTransaction)
          rejudgeEnclosing(
            openTransaction.truncate
              ? undefined
              : openTransaction.operationKeys,
          )
          if (
            openTransaction.queuedBecauseHydrating &&
            runtime.isHydratingNow()
          ) {
            let resolveApplied!: () => void
            let rejectApplied!: (error: unknown) => void
            const applied = new Promise<void>((resolve, reject) => {
              resolveApplied = resolve
              rejectApplied = reject
            })
            void applied.catch(() => undefined)
            runtime.queueHydrationBufferedTransaction({
              ...transaction,
              resolveApplied,
              rejectApplied,
            })
            settlePublicationAdmissionWaiters(openTransaction)
            settleRuntimeTransaction(openTransaction, applied)
            return visibleAfterDurable(openTransaction, applied)
          }

          // Admission is complete. Only queued hydration replay remains tied
          // to its sequence; retain hydrationContext for row metadata ownership.
          openTransaction.hydrationSequence = undefined
          let applied: Promise<void>
          try {
            applied = runtime.applyHydrationBufferedTransaction(transaction)
          } finally {
            settlePublicationAdmissionWaiters(openTransaction)
          }
          settleRuntimeTransaction(openTransaction, applied)
          return visibleAfterDurable(openTransaction, applied)
        },
      }

      // Each invocation of a custom source owns its callbacks. Retiring that
      // invocation before rotation makes late work harmless even when the
      // source does not provide its own restart hook.
      const sourceParamsFor = (session: number) => {
        const active = () =>
          !startupState.cleanedUp && session === sourceSession
        const metadata = wrappedParams.metadata
        return {
          ...wrappedParams,
          markReady: () => {
            if (active()) wrappedParams.markReady()
          },
          fail: (error: unknown) => {
            if (active()) wrappedParams.fail(error)
          },
          reportError: (error: unknown) => {
            if (active()) wrappedParams.reportError(error)
          },
          reportHealthy: (error?: unknown) => {
            if (active()) wrappedParams.reportHealthy(error)
          },
          begin: (options?: { snapshot?: boolean }) => {
            if (active()) wrappedParams.begin(options)
          },
          write: (message: ChangeMessageOrDeleteKeyMessage<T, TKey>) => {
            if (active()) wrappedParams.write(message)
          },
          truncate: (options?: { markReady?: boolean }) => {
            if (active()) wrappedParams.truncate(options)
          },
          invalidateLoadedSubsets: () => {
            if (active()) wrappedParams.invalidateLoadedSubsets()
          },
          commit: (signal?: AbortSignal) =>
            active() ? wrappedParams.commit(signal) : true,
          metadata: metadata && {
            ...metadata,
            row: {
              get: (key: TKey) =>
                active() ? metadata.row.get(key) : undefined,
              set: (key: TKey, value: unknown) => {
                if (active()) metadata.row.set(key, value)
              },
              delete: (key: TKey) => {
                if (active()) metadata.row.delete(key)
              },
            },
            collection: {
              get: (key: string) =>
                active() ? metadata.collection.get(key) : undefined,
              set: (key: string, value: unknown) => {
                if (active()) metadata.collection.set(key, value)
              },
              delete: (key: string) => {
                if (active()) metadata.collection.delete(key)
              },
              list: (prefix?: string) =>
                active() ? metadata.collection.list(prefix) : [],
            },
            persistence: {
              ...metadata.persistence,
              reserveCommitTurn: () => {
                if (active()) metadata.persistence.reserveCommitTurn()
              },
              hydrateBaseline: () =>
                active()
                  ? metadata.persistence.hydrateBaseline()
                  : Promise.resolve(),
              startScopedRecovery: (resetMetadata?: {
                key: string
                value: unknown
              }) =>
                active()
                  ? (metadata.persistence.startScopedRecovery?.(
                      resetMetadata,
                    ) ?? Promise.resolve())
                  : Promise.resolve(),
              scanPersistedRows: (
                options?: Parameters<
                  typeof metadata.persistence.scanPersistedRows
                >[0],
              ) =>
                active()
                  ? metadata.persistence.scanPersistedRows(options)
                  : Promise.resolve([]),
              resumeSnapshot: {
                certify: () =>
                  active()
                    ? metadata.persistence.resumeSnapshot.certify()
                    : Promise.resolve(),
                getKeySetEvidence: () =>
                  active()
                    ? metadata.persistence.resumeSnapshot.getKeySetEvidence()
                    : undefined,
                expectCurrentCommit: () => {
                  if (active())
                    metadata.persistence.resumeSnapshot.expectCurrentCommit()
                },
                ...(metadata.persistence.resumeSnapshot.readSourceProgress
                  ? {
                      readSourceProgress: (key: string, restore?: boolean) =>
                        active()
                          ? metadata.persistence.resumeSnapshot
                              .readSourceProgress!(key, restore)
                          : Promise.resolve({
                              token: undefined,
                              compatible: false,
                            }),
                    }
                  : {}),
                ...(metadata.persistence.resumeSnapshot.expectSourceProgress
                  ? {
                      expectSourceProgress: (
                        progress: NonNullable<PersistedTx[`sourceProgress`]>,
                      ) => {
                        if (active())
                          metadata.persistence.resumeSnapshot.expectSourceProgress?.(
                            progress,
                          )
                      },
                      getSourceProgressCompatible: () =>
                        active()
                          ? metadata.persistence.resumeSnapshot.getSourceProgressCompatible?.()
                          : undefined,
                      hasAppliedSourcePrefix: (
                        prefix: SyncPersistenceSourcePrefix<TKey>,
                      ) =>
                        (active()
                          ? metadata.persistence.resumeSnapshot.hasAppliedSourcePrefix?.(
                              prefix,
                            )
                          : undefined) ?? Promise.resolve(false),
                    }
                  : {}),
              },
            },
          },
        }
      }

      // The load's rows committed first; this metadata-only source
      // transaction persists after them, so coverage never outlives a failed
      // row write.
      // Only a current load records coverage. A reset makes the record
      // obsolete before its commit could be aborted, so a current record
      // fails only with a durable failure that already fails the runtime.
      // A load that core aborted decides nothing, even if its source
      // resolves it.
      const recordCoverage = async (
        demand: LoadSubsetOptions,
        isCurrent: () => boolean,
      ): Promise<void> => {
        const current = () => isCurrent() && !demand.signal?.aborted
        if (!current()) return
        const record = await runtime.nextCoverageRecord(demand)
        if (!record || !current()) return
        wrappedParams.begin()
        wrappedParams.metadata?.collection.set(
          demandCoverageKey(demand),
          record,
        )
        await wrappedParams.commit()
      }

      let sourceResult: SyncConfigRes = {}
      let sourceResultSettled = false
      let activeSourceSyncEntry: Promise<void> | undefined
      let sourceCleanupPromise: Promise<void> | undefined
      let customRestartSequence = 0
      const enterSourceSession = (): void => {
        const session = ++sourceSession
        const lifecycleGeneration = runtime.getLifecycleGeneration()
        let settleSourceSyncEntry!: () => void
        activeSourceSyncEntry = new Promise<void>((resolve) => {
          settleSourceSyncEntry = resolve
        })
        try {
          sourceResult = normalizeSyncFnResult(
            sourceSyncConfig.sync(
              runtime.hasManagedCacheGeneration()
                ? sourceParamsFor(session)
                : wrappedParams,
            ),
          )
          // A coordinator acquisition owns the source session that accepted
          // it. A late release must not unload the replacement session.
          if (!startupState.cleanedUp && sourceResult.loadSubset) {
            const ownerSource = sourceResult
            const loadSubset = async (
              options: TransportedLoadSubsetOptions,
            ) => {
              if (startupState.cleanedUp || session !== sourceSession) {
                throw new Error(`persisted sync source is no longer active`)
              }
              await ownerSource.loadSubset?.(
                options as unknown as LoadSubsetOptions,
              )
            }
            runtime.registerRemoteSubsetOwner(
              Object.assign(loadSubset, {
                unloadSubset: (options: TransportedLoadSubsetOptions) =>
                  ownerSource.unloadSubset?.(
                    options as unknown as LoadSubsetOptions,
                  ),
                // The coordinator reports a failed remote request of this
                // owner. The source keeps syncing; the request's own caller
                // received the rejection.
                onError: (error: unknown) => {
                  if (session === sourceSession)
                    runtime.reportSyncError(
                      error,
                      `remote`,
                      lifecycleGeneration,
                    )
                },
              }),
            )
          }
        } finally {
          activeSourceSyncEntry = undefined
          settleSourceSyncEntry()
        }
      }
      const restartCustomSource = (cacheRotated: Promise<void>) => {
        const restartSequence = ++customRestartSequence
        // Synchronous retirement is required by the recovery boundary. Any
        // open old-source transaction is abandoned before the new cache binds.
        if (!sourceCleanupPromise) {
          sourceSession++
          for (const transaction of transactionStack) {
            settlePublicationAdmissionWaiters(transaction)
          }
          transactionStack.length = 0
          const retiredResult = sourceResult
          sourceCleanupPromise = Promise.resolve().then(() =>
            retiredResult.cleanup?.(),
          )
        }
        return Promise.all([sourceCleanupPromise, cacheRotated]).then(() => {
          if (
            startupState.cleanedUp ||
            restartSequence !== customRestartSequence
          )
            return
          sourceCleanupPromise = undefined
          enterSourceSession()
          runtime.setSourceRestartAfterScopedRecovery(
            sourceResult.restartAfterScopedRecovery ??
              (runtime.hasManagedCacheGeneration()
                ? restartCustomSource
                : undefined),
          )
        })
      }
      fullStartPromise = runtime.ensureStarted()
      if (persistedReadiness) {
        let deadlinePassed = false
        const deadline = setTimeout(() => {
          deadlinePassed = true
          openFromDisk()
        }, persistedReadiness.networkTimeoutMs)
        const stopReadiness = persistedReadiness.subscribe(() => {
          if (deadlinePassed) openFromDisk()
        })
        stopNetworkFirstGate = () => {
          clearTimeout(deadline)
          stopReadiness()
        }
      }
      // Startup can fail before the source reaches markReady or loadSubset,
      // which are the two eventual consumers of this outer adopting promise.
      // The runtime-owned inner promise still installs and reports the exact
      // terminal failure; this observer only prevents the unused outer wrapper
      // from becoming an unhandled rejection on that fail-stop path.
      void fullStartPromise.catch(() => undefined)
      sourceResultPromise = (async () => {
        await runtime.ensureStartupMetadataLoaded()

        if (startupState.cleanedUp) {
          sourceResultSettled = true
          return sourceResult
        }

        enterSourceSession()
        sourceResultSettled = true
        runtime.setSourceRestartAfterScopedRecovery(
          sourceResult.restartAfterScopedRecovery ??
            (runtime.hasManagedCacheGeneration()
              ? restartCustomSource
              : undefined),
        )
        return sourceResult
      })()
      resolveSourceResultAssigned()
      void sourceResultPromise.catch((error) => {
        reportUpstreamError(error)
      })

      return {
        cleanup: async () => {
          startupState.cleanedUp = true
          runtime.clearSourceRestartAfterScopedRecovery()
          // The optional source starts behind persistence metadata. If it
          // reenters cleanup before returning, wait for that exact synchronous
          // entry to publish its cleanup callback before sampling the result.
          const sourceSyncEntry = activeSourceSyncEntry
          for (const acquisition of acquisitions.values()) {
            acquisition.cancelAdmissionWait?.()
          }
          stopNetworkFirstGate()
          acquisitions.clear()
          pendingPublicationTransactions.length = 0
          for (const transaction of transactionStack) {
            settlePublicationAdmissionWaiters(transaction)
          }
          transactionStack.length = 0
          let sourceCleanup: Promise<void>
          try {
            sourceCleanup =
              sourceCleanupPromise ??
              (sourceSyncEntry
                ? sourceSyncEntry.then(() => sourceResult.cleanup?.())
                : Promise.resolve(sourceResult.cleanup?.()))
          } catch (error) {
            sourceCleanup = Promise.reject(error)
          }
          let runtimeCleanup: Promise<void>
          try {
            runtimeCleanup = runtime.cleanup()
          } catch (error) {
            runtimeCleanup = Promise.reject(error)
          }
          const [sourceOutcome, runtimeOutcome] = await Promise.allSettled([
            sourceCleanup,
            runtimeCleanup,
          ])
          if (
            sourceOutcome.status === `rejected` &&
            runtimeOutcome.status === `rejected`
          ) {
            throw new AggregateError(
              [sourceOutcome.reason, runtimeOutcome.reason],
              `Source cleanup and persistence runtime teardown both failed`,
              { cause: sourceOutcome.reason },
            )
          }
          if (sourceOutcome.status === `rejected`) throw sourceOutcome.reason
          if (runtimeOutcome.status === `rejected`) throw runtimeOutcome.reason
        },
        loadSubset: (options: LoadSubsetOptions): true | Promise<void> => {
          const acquisition: SubsetAcquisition = { forwarded: false }
          acquisitions.set(options, acquisition)
          const forwardUpstream = (
            loadOptions: LoadSubsetOptions,
          ): true | Promise<void> => {
            // Hydration is another async boundary. A release before this
            // point owns no upstream lease and must not start one later.
            if (
              startupState.cleanedUp ||
              acquisitions.get(options) !== acquisition
            ) {
              return true
            }
            const currentSource = sourceResult
            if (!currentSource.loadSubset) return true
            acquisition.forwarded = true
            acquisition.source = currentSource
            try {
              // Returning a promise transfers its lease even if it rejects.
              // Only a synchronous throw leaves no upstream lease to release.
              const loaded = currentSource.loadSubset(loadOptions)
              if (!persistedReadiness?.onDemand) return loaded
              const isCurrent = runtime.captureResetEpoch()
              // A synchronous answer stays synchronous. Its coverage record
              // follows its rows in commit order without holding the load.
              if (loaded === true) {
                void recordCoverage(options, isCurrent).catch(() => undefined)
                return true
              }
              return loaded.then(() => recordCoverage(options, isCurrent))
            } catch (error) {
              acquisition.forwarded = false
              acquisition.source = undefined
              throw error
            }
          }

          const needsPublicationAdmission =
            findReservedTransaction() !== undefined
          let hydrationStarted = false
          const raceRetainedLoad = (
            work: Promise<void>,
            canAbortPromptly = () => true,
          ): Promise<void> => {
            const signal = options.signal
            const abortable = !signal
              ? work
              : new Promise<void>((resolve, reject) => {
                  const abortError = () =>
                    signal.reason ?? new SyncTransactionAbortedError()
                  const onAbort = () => {
                    // Once an uncancelable baseline read begins, its returned
                    // load keeps core's overlapping replay private until the
                    // resulting rows and receipts become visible.
                    if (canAbortPromptly()) reject(abortError())
                  }
                  signal.addEventListener(`abort`, onAbort, { once: true })
                  if (signal.aborted) onAbort()
                  void work.then(
                    () => {
                      signal.removeEventListener(`abort`, onAbort)
                      if (signal.aborted) reject(abortError())
                      else resolve()
                    },
                    (error: unknown) => {
                      signal.removeEventListener(`abort`, onAbort)
                      reject(signal.aborted ? abortError() : error)
                    },
                  )
                })
            return abortable.catch((error: unknown) => {
              if (
                startupState.cleanedUp ||
                acquisitions.get(options) !== acquisition
              ) {
                return
              }
              throw error
            })
          }
          const hydrated =
            sourceResultSettled && !needsPublicationAdmission
              ? runtime.loadHydratedSubset(options, (loadOptions) =>
                  forwardUpstream(loadOptions),
                )
              : undefined
          if (hydrated !== undefined) {
            return hydrated === true ? true : raceRetainedLoad(hydrated)
          }

          const work = (async () => {
            await fullStartPromise
            await sourceResultPromise
            if (
              startupState.cleanedUp ||
              acquisitions.get(options) !== acquisition
            ) {
              return
            }
            const currentTransaction = findReservedTransaction()
            // A sync transaction that reserved its FIFO turn commits before
            // subset hydration advances the generation it was built against.
            // A load admitted during the reservation waits here, before it
            // takes an apply-mutex turn, so it runs after the commit's durable
            // write. The runtime's deferral covers hydrations whose turn
            // began earlier; it cannot keep that FIFO order.
            if (currentTransaction) {
              await waitForPublicationAdmission(
                currentTransaction,
                options,
                acquisition,
              )
            }
            if (
              options.signal?.aborted ||
              acquisitions.get(options) !== acquisition
            ) {
              return
            }
            return runtime.loadSubset(
              options,
              (loadOptions) => forwardUpstream(loadOptions),
              () => {
                hydrationStarted = true
              },
              () =>
                !startupState.cleanedUp &&
                acquisitions.get(options) === acquisition,
            )
          })()
          return raceRetainedLoad(work, () => !hydrationStarted)
        },
        unloadSubset: (options: LoadSubsetOptions) => {
          const acquisition = acquisitions.get(options)
          acquisition?.cancelAdmissionWait?.()
          acquisitions.delete(options)
          runtime.unloadSubset(
            options,
            acquisition?.forwarded
              ? acquisition.source?.unloadSubset
              : undefined,
          )
        },
      }
    },
  }
}

function createLoopbackSyncConfig<
  T extends object,
  TKey extends string | number,
>(runtime: PersistedCollectionRuntime<T, TKey>): SyncConfig<T, TKey> {
  return {
    sync: (params) => {
      runtime.setCollection(
        params.collection as Collection<T, TKey, PersistedCollectionUtils>,
        {
          begin: params.begin,
          write: params.write as SyncControlFns<T, TKey>[`write`],
          commit: params.commit,
          truncate: () => params.truncate({ markReady: false }),
          metadata: params.metadata ?? null,
          fail: params.fail,
        },
      )

      void runtime
        .ensureStarted()
        .then(() => {
          if (runtime.getCurrentTerminalFailure()) return
          params.markReady()
        })
        .catch(() => undefined)

      return {
        loadSubset: (options: LoadSubsetOptions): true | Promise<void> =>
          runtime.loadHydratedSubset(options) ?? runtime.loadSubset(options),
        cleanup: () => runtime.cleanup(),
        unloadSubset: (options: LoadSubsetOptions) =>
          runtime.unloadSubset(options),
      }
    },
    getSyncMetadata: () => ({
      source: `persisted-phase-2-loopback`,
    }),
  }
}

export function persistedCollectionOptions<
  TSchema extends StandardSchemaV1,
  TKey extends string | number,
  TUtils extends UtilsRecord = UtilsRecord,
>(
  options: PersistedSyncWrappedOptions<
    InferSchemaOutput<TSchema>,
    TKey,
    TSchema,
    TUtils
  > & {
    schema: TSchema
  },
): PersistedSyncOptionsResult<
  InferSchemaOutput<TSchema>,
  TKey,
  TSchema,
  TUtils
> & {
  schema: TSchema
}

export function persistedCollectionOptions<
  TSchema extends StandardSchemaV1,
  TKey extends string | number,
  TUtils extends UtilsRecord = UtilsRecord,
>(
  options: PersistedLocalOnlyOptions<
    InferSchemaOutput<TSchema>,
    TKey,
    TSchema,
    TUtils
  > & {
    schema: TSchema
  },
): PersistedLocalOnlyOptionsResult<
  InferSchemaOutput<TSchema>,
  TKey,
  TSchema,
  TUtils
> & {
  schema: TSchema
}

export function persistedCollectionOptions<
  T extends object,
  TKey extends string | number,
  TSchema extends StandardSchemaV1 = never,
  TUtils extends UtilsRecord = UtilsRecord,
>(
  options: PersistedSyncWrappedOptions<T, TKey, TSchema, TUtils> & {
    schema?: never
  },
): PersistedSyncOptionsResult<T, TKey, never, TUtils>

export function persistedCollectionOptions<
  T extends object,
  TKey extends string | number,
  TSchema extends StandardSchemaV1 = never,
  TUtils extends UtilsRecord = UtilsRecord,
>(
  options: PersistedLocalOnlyOptions<T, TKey, TSchema, TUtils> & {
    schema?: never
  },
): PersistedLocalOnlyOptionsResult<T, TKey, never, TUtils>

export function persistedCollectionOptions<
  T extends object,
  TKey extends string | number,
  TSchema extends StandardSchemaV1 = never,
  TUtils extends UtilsRecord = UtilsRecord,
>(
  options:
    | PersistedSyncWrappedOptions<T, TKey, TSchema, TUtils>
    | PersistedLocalOnlyOptions<T, TKey, TSchema, TUtils>,
):
  | PersistedSyncOptionsResult<T, TKey, TSchema, TUtils>
  | PersistedLocalOnlyOptionsResult<T, TKey, TSchema, TUtils> {
  if (!isRecord(options.persistence)) {
    throw new InvalidPersistedCollectionConfigError(
      `persistedCollectionOptions requires a persistence adapter`,
    )
  }

  const networkTimeoutMs = getNetworkTimeoutMs(options.initialRender)
  const persistedReadinessTracker =
    networkTimeoutMs !== undefined
      ? new PersistedReadinessTracker(
          networkTimeoutMs,
          options.syncMode === `on-demand`,
        )
      : undefined

  let claimed = false
  let claimedRuntime: PersistedCollectionRuntime<T, TKey> | undefined
  const claimOptions = () => {
    if (claimed) {
      throw new InvalidPersistedCollectionConfigError(
        `Persisted options can create only one Collection. Create fresh options for each Collection.`,
      )
    }
    claimed = true
    return () => {
      if (!claimedRuntime?.hasBoundCollection()) claimed = false
    }
  }

  if (hasOwnSyncKey(options)) {
    if (!isValidSyncConfig(options.sync)) {
      throw new InvalidSyncConfigError(
        `when the "sync" key is present it must provide a callable sync function`,
      )
    }

    const {
      schemaVersion,
      initialRender: _initialRender,
      ...syncOptions
    } = options
    const collectionId =
      syncOptions.id ?? `persisted-collection:${safeRandomUUID()}`
    const persistence = resolvePersistenceForCollection(
      syncOptions.persistence,
      {
        collectionId,
        mode: `sync-present`,
        schemaVersion,
      },
    )

    const runtime = new PersistedCollectionRuntime<T, TKey>(
      `sync-present`,
      collectionId,
      persistence,
      syncOptions.syncMode ?? `eager`,
      collectionId,
      persistedReadinessTracker,
      claimOptions,
    )
    claimedRuntime = runtime

    const result = {
      ...syncOptions,
      id: collectionId,
      sync: createWrappedSyncConfig<T, TKey>(
        syncOptions.sync,
        runtime,
        persistedReadinessTracker,
      ),
      persistence,
    }

    return withCollectionConfigFactory(
      result,
      () =>
        persistedCollectionOptions({
          ...options,
          id: collectionId,
        } as never) as typeof result,
      claimOptions,
    )
  }

  const persistedUtils: PersistedCollectionUtils = {
    acceptMutations: async (transaction) => {
      await runtime.acceptTransactionMutations(transaction)
    },
    getLeadershipState: () => runtime.getLeadershipState(),
    forceReloadSubset: (subsetOptions) =>
      runtime.forceReloadSubset(subsetOptions),
  }
  for (const name of Object.keys(persistedUtils)) {
    if (options.utils && name in options.utils) {
      throw new InvalidPersistedCollectionConfigError(
        `utils.${name} is reserved for local-only persisted Collections`,
      )
    }
  }

  const {
    schemaVersion,
    initialRender: _initialRender,
    ...localOnlyOptions
  } = options
  const collectionId =
    localOnlyOptions.id ?? `persisted-collection:${safeRandomUUID()}`
  const persistence = resolvePersistenceForCollection(
    localOnlyOptions.persistence,
    {
      collectionId,
      mode: `sync-absent`,
      schemaVersion,
    },
  )
  const runtime = new PersistedCollectionRuntime<T, TKey>(
    `sync-absent`,
    collectionId,
    persistence,
    localOnlyOptions.syncMode ?? `eager`,
    localOnlyOptions.id ?? DEFAULT_DB_NAME,
    persistedReadinessTracker,
    claimOptions,
  )
  claimedRuntime = runtime

  const wrappedOnInsert = async (
    params: InsertMutationFnParams<T, TKey, TUtils & PersistedCollectionUtils>,
  ) => {
    const lifecycleGeneration = runtime.getLifecycleGeneration()
    await localOnlyOptions.onInsert?.(
      params as unknown as InsertMutationFnParams<T, TKey, TUtils>,
    )

    await runtime.persistAndConfirmCollectionMutations(
      params.transaction.mutations as Array<PendingMutation<T>>,
      lifecycleGeneration,
    )
  }

  const wrappedOnUpdate = async (
    params: UpdateMutationFnParams<T, TKey, TUtils & PersistedCollectionUtils>,
  ) => {
    const lifecycleGeneration = runtime.getLifecycleGeneration()
    await localOnlyOptions.onUpdate?.(
      params as unknown as UpdateMutationFnParams<T, TKey, TUtils>,
    )

    await runtime.persistAndConfirmCollectionMutations(
      params.transaction.mutations as Array<PendingMutation<T>>,
      lifecycleGeneration,
    )
  }

  const wrappedOnDelete = async (
    params: DeleteMutationFnParams<T, TKey, TUtils & PersistedCollectionUtils>,
  ) => {
    const lifecycleGeneration = runtime.getLifecycleGeneration()
    await localOnlyOptions.onDelete?.(
      params as unknown as DeleteMutationFnParams<T, TKey, TUtils>,
    )

    await runtime.persistAndConfirmCollectionMutations(
      params.transaction.mutations as Array<PendingMutation<T>>,
      lifecycleGeneration,
    )
  }

  const mergedUtils = {
    ...(localOnlyOptions.utils ?? ({} as TUtils)),
    ...persistedUtils,
  }

  const result = {
    ...localOnlyOptions,
    id: collectionId,
    persistence,
    sync: createLoopbackSyncConfig(runtime),
    onInsert: wrappedOnInsert,
    onUpdate: wrappedOnUpdate,
    onDelete: wrappedOnDelete,
    utils: mergedUtils,
    startSync: true,
    gcTime: localOnlyOptions.gcTime ?? 0,
  }

  return withCollectionConfigFactory(
    result,
    () =>
      persistedCollectionOptions({
        ...options,
        id: collectionId,
      } as never) as typeof result,
    claimOptions,
  )
}

export function encodePersistedStorageKey(key: string | number): string {
  if (typeof key === `number`) {
    if (!Number.isFinite(key)) {
      throw new InvalidPersistedStorageKeyError(key)
    }

    if (Object.is(key, -0)) {
      return `n:-0`
    }

    return `n:${key}`
  }

  return `s:${key}`
}

/**
 * Project row metadata for notices and replay. The adapter applies inline
 * metadata in row-mutation order, then applies the explicit list.
 */
function deleteRowMetadataMutation(
  key: string | number,
): PersistedRowMetadataMutation {
  return { type: `delete`, key }
}

export function getPersistedTxRowMetadataMutations(
  tx: Pick<PersistedTx, `mutations` | `rowMetadataMutations`>,
): Array<PersistedRowMetadataMutation> {
  let inline: Map<string, PersistedRowMetadataMutation> | undefined
  for (const mutation of tx.mutations) {
    if (mutation.type === `delete`) {
      inline?.delete(encodePersistedStorageKey(mutation.key))
    } else if (mutation.metadataChanged === true) {
      inline ??= new Map()
      inline.set(
        encodePersistedStorageKey(mutation.key),
        mutation.metadata === undefined
          ? deleteRowMetadataMutation(mutation.key)
          : { type: `set`, key: mutation.key, value: mutation.metadata },
      )
    }
  }
  if (!inline?.size) return tx.rowMetadataMutations ?? []
  for (const mutation of tx.rowMetadataMutations ?? [])
    inline.set(encodePersistedStorageKey(mutation.key), mutation)
  return Array.from(inline.values())
}

export function decodePersistedStorageKey(encoded: string): string | number {
  if (encoded === `n:-0`) {
    return -0
  }

  if (encoded.startsWith(`n:`)) {
    return Number(encoded.slice(2))
  }

  if (encoded.startsWith(`s:`)) {
    return encoded.slice(2)
  }

  throw new InvalidPersistedStorageKeyEncodingError(encoded)
}

const PERSISTED_TABLE_NAME_ALPHABET = `abcdefghijklmnopqrstuvwxyz234567`

function hashCollectionId(collectionId: string): number {
  let hash = 0x811c9dc5

  for (let index = 0; index < collectionId.length; index++) {
    hash ^= collectionId.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }

  return hash >>> 0
}

function toBase32(input: number): string {
  if (input === 0) {
    return PERSISTED_TABLE_NAME_ALPHABET.charAt(0)
  }

  let value = input >>> 0
  let output = ``

  while (value > 0) {
    output = `${PERSISTED_TABLE_NAME_ALPHABET.charAt(value % 32)}${output}`
    value = Math.floor(value / 32)
  }

  return output
}

export function createPersistedTableName(
  collectionId: string,
  prefix: `c` | `t` = `c`,
): string {
  if (!collectionId) {
    throw new InvalidPersistedCollectionConfigError(
      `collectionId is required to derive a persisted table name`,
    )
  }

  const hashPart = toBase32(hashCollectionId(collectionId))
  const lengthPart = collectionId.length.toString(36)

  return `${prefix}_${hashPart}_${lengthPart}`
}
