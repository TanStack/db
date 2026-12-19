/**
 * Portable production recorder for the existing sync metadata session model.
 * The host owns database creation and failed-setup resource release. This
 * module owns the same Collections, named coordinator traffic, hydration
 * controls and source observations as the native receiver. It computes no
 * expected metadata. All model imports except fixture constants are types.
 */
import { DbClient, collectionOptions, whenSyncAccepted } from '@tanstack/db'
import { createDeferred } from '../../db/src/deferred'
import { captureMetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import { withOracleCleanup } from '../../db/tests/oracle-cleanup'
import {
  absentMarker,
  cachedMetadata,
  cachedRow,
  sessionCollectionKeys,
} from '../../db/tests/sync-metadata-session-oracle'
import {
  eagerStorageTarget,
  managedStorageTarget,
  persistedCollectionOptions,
} from '../src'
import { createRecoveryRecorder } from './sync-metadata-recovery-recorder'
import { createMetadataSnapshotRecorder } from './sync-metadata-receiving-premises'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import type { MetadataStorageSnapshot } from './sync-metadata-receiving-premises'
import type {
  RecoveryDriver,
  RecoveryPhase,
} from '../../db/tests/sync-metadata-recovery-oracle'
import type { SyncConfig } from '@tanstack/db'
import type {
  ApplyCommittedTxResponse,
  PersistedStorageTarget,
  PersistedTx,
  ReconcileCommittedTxResponse,
  TxCommitted,
} from '../src/persisted'
import type {
  PersistedCacheGenerationClaim,
  PersistedCollectionCoordinator,
  PersistenceAdapter,
  SQLiteCorePersistenceAdapter,
} from '../src'
import type {
  ReceiptState,
  SessionGrammar,
  SessionObservation,
  SessionPeerWrite,
  SessionRecoveryInput,
} from '../../db/tests/sync-metadata-session-oracle'

type Row = { id: number; v: unknown }
type Actions = Parameters<SyncConfig<Row, number>[`sync`]>[0]
/** The row version of the cached row the fixture stores before either run. */
export const cachedBeforeStartVersion = 1
type MetadataBaselineSnapshot = {
  latestRowVersion: number
  resetEpoch: number
  rows: ReadonlyArray<{ key: string | number; metadata?: unknown }>
}
type WithheldMetadataNotice = {
  txId?: string
  notice?: Extract<TxCommitted, { requiresFullReload: false }>
  entered: ReturnType<typeof createDeferred<void>>
  deliver?: () => void
  delivered: boolean
  allowReconciliationReload?: boolean
}
export type MetadataSourceReply = { request: PersistedTx } & (
  | { outcome: `returned`; response: ApplyCommittedTxResponse }
  | {
      outcome: `rejected`
      error: MetadataDiagnosticError
      code?: string | number
    }
)
export type SQLiteSetupProbe = {
  acquired: (name: string, release: () => unknown) => void
  released: (name: string) => void
  ensureLeadership?: () => Promise<void>
}
export type MetadataReceivingAdapter = PersistenceAdapter &
  Required<
    Pick<
      PersistenceAdapter,
      | `claimCacheGeneration`
      | `releaseCacheGenerationClaim`
      | `runInHydrationScope`
      | `runInRegularScope`
    >
  > & { pullSince: SQLiteCorePersistenceAdapter[`pullSince`] }
export type MetadataReceivingCoordinator = PersistedCollectionCoordinator & {
  pullSince: NonNullable<PersistedCollectionCoordinator[`pullSince`]>
  requestEnsureRemoteSubset: NonNullable<
    PersistedCollectionCoordinator[`requestEnsureRemoteSubset`]
  >
  requestApplyCommittedTx: NonNullable<
    PersistedCollectionCoordinator[`requestApplyCommittedTx`]
  >
  dispose: () => void
}
export type MetadataReceivingHost = {
  adapters: ReadonlyArray<MetadataReceivingAdapter>
  collectionId: string
  dbName: string
  createCoordinator: (
    adapter: MetadataReceivingAdapter,
    index: 0 | 1,
  ) => MetadataReceivingCoordinator
  drained: () => Promise<void>
  dispose: () => Promise<void>
  close: () => void | Promise<void>
  acquired: (name: string, release: () => unknown) => void
  setupProbe?: SQLiteSetupProbe
  // Provenance only. The host's equality is never used for model expectations.
  sameValue: (left: unknown, right: unknown) => boolean
  recordLifecycle?: boolean
}
export type MetadataReceivingLifecycle = {
  source: () => Actions
  peer: () => Actions
  sourceCallbacks: () => ReadonlyArray<{
    source: Actions
    coreRun: number
    cleaned: boolean
  }>
  coreRun: () => number
  status: () => string
  observe: () => SessionObservation
  target: () => PersistedStorageTarget | undefined
  claims: () => ReadonlyArray<{
    adapter: number
    coreRun: number
    claim: PersistedCacheGenerationClaim
  }>
  start: () => void
  preload: () => Promise<unknown>
  demand: () => Promise<unknown>
  snapshot: (
    target: PersistedStorageTarget,
  ) => ReturnType<MetadataReceivingAdapter[`loadResumeSnapshot`]>
}
export type MetadataReceivingPremise =
  | {
      kind: `named metadata notice`
      source: `local` | `peer`
      txId: string
      latestRowVersion: number
      changedRows: number
      deletedKeys: number
      mutations: unknown
      cuts: ReadonlyArray<string>
    }
  | {
      kind: `queued metadata snapshot`
      read: `atomic` | `legacy`
      key: number
      txId: string
      noticeVersion: number
      authoredVersion: number
      receivedVersion: number
      absent: boolean
    }
  | {
      kind: `complete metadata journal`
      authoredId: string
      exposingId: string
      durable: ReadonlyArray<Array<string> | null>
      received: ReadonlyArray<Array<string> | null>
    }
export type MetadataReceivingDriver = RecoveryDriver & {
  lifecycle?: MetadataReceivingLifecycle
  holdRecovery: (
    phase: RecoveryPhase,
    options?: { once?: boolean },
  ) => { reached: Promise<void>; release: () => void }
  /** The same source commit, with cancellation at its public sync boundary. */
  commitWithSignal: (signal: AbortSignal) => Promise<void>
  sourceStatus: () => string
  leaderRoles: () => ReadonlyArray<boolean>
  peerSourceCursor: () => unknown
  /** The row version each of this tab's recovery pulls started from. */
  recoveryPullStarts: () => ReadonlyArray<number>
  captureSourcePublications: (
    observe?: (rows: Record<string, unknown>) => void,
  ) => {
    snapshots: () => ReadonlyArray<Record<string, unknown>>
    stop: () => void
  }
  /** Drain only the other Collection while this source's reply remains held. */
  waitForSourcePeerTransaction: (request: PersistedTx) => Promise<void>
  /** Read and apply rows together with their actual durable source position. */
  restoreSourceProgress: (key: string) => Promise<unknown>
  /** One real delete/metadata transaction, with only original detail held. */
  withholdPeerNamedDetail: (metadataTail: ReadonlyArray<unknown>) => Promise<{
    request: PersistedTx
    target: PersistedStorageTarget
    receiverTarget: PersistedStorageTarget
    before: Awaited<ReturnType<MetadataReceivingAdapter[`loadResumeSnapshot`]>>
    original: Extract<TxCommitted, { requiresFullReload: false }>
    delivered: () => boolean
    release: () => Promise<void>
    reconcile: () => Promise<{
      response: ReconcileCommittedTxResponse
      notice: TxCommitted
    }>
  }>
  /** Arm cumulative actual receiver inputs/reads before a held response. */
  startMetadataReceivingRecording: () => void
  /** Sample public source reads immediately before actual receiving row I/O. */
  observeMetadataReadEntries: (
    observe?: (entry: {
      kind: `atomic` | `legacy`
      request: unknown
      source: ReturnType<RecoveryDriver[`observe`]>
    }) => void,
  ) => void
  /** A real peer replacement that preserves its complete durable projection. */
  commitPeerSnapshot: () => Promise<{
    request: PersistedTx
    notice: TxCommitted
    before: Awaited<ReturnType<MetadataReceivingAdapter[`loadResumeSnapshot`]>>
  }>
  /** Public source-progress guard, inside the caller's open transaction. */
  expectSourceProgress: (previous: string | undefined) => void
  /** Hold delivery only after the actual coordinator fulfills or rejects. */
  holdSourceCommitReply: (options?: {
    beforeWriter?: boolean
    ordinary?: boolean
  }) => {
    submitted: Promise<PersistedTx>
    reached: Promise<MetadataSourceReply>
    releaseWriter: () => void
    release: () => void
  }
  /** Authored source intent and actual protocol evidence stay separate. */
  commitPeerSourceOperation: (
    operation: `truncate` | `delete`,
    missNotice: boolean,
    afterTruncate?: { value: unknown },
  ) => Promise<{
    request: PersistedTx
    notice: TxCommitted
    before: Awaited<ReturnType<MetadataReceivingAdapter[`loadResumeSnapshot`]>>
    missed: boolean
    received: MetadataSourceOperationEvidence
    reconcile: () => Promise<ReconcileCommittedTxResponse>
  }>
  sourceOperationPrefix: () => MetadataSourceOperationEvidence
  receivingTarget: () => PersistedStorageTarget
  readSourceOperationEvidence: () => Promise<{
    snapshot: Awaited<
      ReturnType<MetadataReceivingAdapter[`loadResumeSnapshot`]>
    >
    inputs: ReadonlyArray<{ kind: string; value: unknown }>
    reads: MetadataSourceOperationEvidence[`reads`]
  }>
  /** Misses a real metadata-only suffix, then receives its last notice. */
  missPeerMetadataUntilLast: (
    key: 1 | 2,
    values: ReadonlyArray<unknown>,
  ) => Promise<{
    notices: ReadonlyArray<TxCommitted>
    missedIds: ReadonlyArray<string>
    snapshots: ReadonlyArray<MetadataBaselineSnapshot>
  }>
  takeMetadataRecoveries: () => Array<MetadataRecoveryReceipt>
  receivingPremises: () => ReadonlyArray<MetadataReceivingPremise>
  sourceCommits: () => ReadonlyArray<MetadataSourceCommit>
  receivingProvenance: () => MetadataReceivingProvenance
  /** Holds the queued metadata schedule after its actual notice arrives. */
  holdQueuedMetadata: () => { reached: Promise<void>; release: () => void }
  releaseMetadataHolds: () => void
  /** Commit actual peer metadata, optionally omitting its receiver callback. */
  writePeerMetadata: (
    key: 1 | 2,
    value: unknown,
    clear: boolean,
    missNotice?: boolean,
  ) => Promise<{
    request: PersistedTx
    notice: Extract<TxCommitted, { requiresFullReload: false }>
    missed: boolean
  }>
  withholdPeerMetadata: (
    key: 1 | 2,
    value: unknown,
    rowPresence?: `absent` | `present`,
  ) => Promise<{
    request: PersistedTx
    notice: Extract<TxCommitted, { requiresFullReload: false }>
    before: ReadonlyArray<{
      key: string | number
      value: unknown
      metadata?: unknown
    }>
    delivered: () => boolean
    release: () => Promise<void>
  }>
  readMetadataBaseline: () => Promise<
    ReadonlyArray<{
      latestRowVersion: number
      resetEpoch: number
      rows: ReadonlyArray<{ key: string | number; metadata?: unknown }>
    }>
  >
  readMetadataJournal: (
    fromRowVersion: number,
  ) => ReturnType<MetadataReceivingAdapter[`pullSince`]>
}
export type MetadataSourceOperationEvidence = {
  inputs: ReadonlyArray<{ kind: string; value: unknown }>
  reads: ReadonlyArray<{
    inputIndex: number
    scope?: number
    kind: `atomic` | `legacy`
    snapshot: MetadataStorageSnapshot
  }>
}
export type MetadataRecoveryReceipt = {
  fromRowVersion: number
  latestRowVersion: number
  journalTxIds: ReadonlyArray<string> | null
  input?: SessionRecoveryInput
}
export type MetadataReceivingProvenance = {
  receiverNotices: ReadonlyArray<TxCommitted>
  peerNotices: ReadonlyArray<TxCommitted>
  peerNoticeTargets: ReadonlyArray<{ txId: string; collectionId: string }>
  durableMetadataEffects: ReadonlyArray<unknown>
  diagnosticJournal: unknown
}
export type MetadataSourceCommit = {
  txId: string
  reload: boolean
  mutations: unknown
  rowMetadataMutations: unknown
}

export function requireMetadataReceivingAdapter(
  adapter: PersistenceAdapter,
): MetadataReceivingAdapter {
  for (const name of [
    `claimCacheGeneration`,
    `releaseCacheGenerationClaim`,
    `runInHydrationScope`,
    `runInRegularScope`,
    `pullSince`,
  ] as const) {
    if (
      typeof (adapter as unknown as Record<string, unknown>)[name] !==
      `function`
    )
      throw new Error(`metadata receiving host lacks ${name}`)
  }
  return adapter as MetadataReceivingAdapter
}

export async function createMetadataReceivingDriver(
  productionPath: SessionGrammar,
  peerLeader: 0 | 1 | undefined,
  pullSinceReloadThreshold: number | undefined,
  host: MetadataReceivingHost,
): Promise<MetadataReceivingDriver> {
  const { acquired, setupProbe } = host
  const isDeepStrictEqual = host.sameValue
  const { adapters, dbName, drained, dispose } = host
  const lifecycleClaims: Array<{
    adapter: number
    coreRun: number
    claim: PersistedCacheGenerationClaim
  }> = []
  const lifecycleCollections: Array<{
    _sync: { getSyncRunGeneration: () => number }
  }> = []
  const lifecycleSources: Array<
    Array<{ source: Actions; coreRun: number; cleaned: boolean }>
  > = [[], []]
  if (host.recordLifecycle) {
    for (const [index, adapter] of adapters.entries()) {
      const claim = adapter.claimCacheGeneration.bind(adapter)
      adapter.claimCacheGeneration = async (...args) => {
        const coreRun =
          lifecycleCollections[index]?._sync.getSyncRunGeneration() ?? -1
        const value = await claim(...args)
        lifecycleClaims.push({
          adapter: index,
          coreRun,
          claim: structuredClone(value),
        })
        return value
      }
    }
  }
  const id = host.collectionId
  const seedClaim = productionPath.onDemand
    ? await adapters[0]!.claimCacheGeneration(id)
    : undefined
  if (seedClaim)
    acquired(`seed claim`, () =>
      adapters[0]!.releaseCacheGenerationClaim(seedClaim.claimId),
    )
  const target = seedClaim
    ? managedStorageTarget(seedClaim.storageCollectionId, seedClaim.claimId)
    : eagerStorageTarget(id)
  const storageId = seedClaim?.storageCollectionId ?? id
  await adapters[0]!.applyCommittedTx(target, {
    txId: `cached`,
    term: 1,
    seq: 1,
    rowVersion: cachedBeforeStartVersion,
    cacheGenerationClaimId: seedClaim?.claimId,
    mutations: [{ type: `insert`, key: 1, value: cachedRow }],
    rowMetadataMutations: [{ type: `set`, key: 1, value: cachedMetadata }],
  })
  const coordinators = adapters.map((adapter, index) =>
    host.createCoordinator(adapter, index as 0 | 1),
  )
  coordinators.forEach((coordinator, index) =>
    acquired(`coordinator ${index}`, () => coordinator.dispose()),
  )
  // Observe the transport's replay information, not the wrapper's decision or a
  // metadata mismatch. Without replay details this response cannot distinguish
  // earlier cached writes from this run's writes; D15 governs that information
  // gap. The model derives its effect solely from its own durable storage.
  const recorder = createRecoveryRecorder()
  const metadataRecorder = createRecoveryRecorder<MetadataRecoveryReceipt>()
  let recordMetadataRecovery = false
  let heldRecovery:
    | {
        phase: RecoveryPhase
        entered: () => void
        gate: Promise<void>
        release: () => void
        once?: boolean
      }
    | undefined
  const recoveryEvents: Array<RecoveryPhase> = []
  const boundary = async (phase: RecoveryPhase) => {
    recoveryEvents.push(phase)
    if (heldRecovery?.phase === phase) {
      const held = heldRecovery
      if (held.once) heldRecovery = undefined
      held.entered()
      await held.gate
    }
  }
  const replayResponses: Array<Array<string> | null> = []
  let baselineReads: Array<MetadataBaselineSnapshot> | undefined
  let gapReads: Array<MetadataBaselineSnapshot> | undefined
  let sourceOperationRecording = false
  let receiverStorageTarget: PersistedStorageTarget | undefined
  let metadataReadScope = 0
  let metadataReadEntry: Parameters<
    MetadataReceivingDriver[`observeMetadataReadEntries`]
  >[0]
  const sourceOperationInputs: Array<{ kind: string; value: unknown }> = []
  const sourceOperationReads: Array<
    MetadataSourceOperationEvidence[`reads`][number]
  > = []
  let peerSourceRequest: PersistedTx | undefined
  const replayMetadata: Array<{
    txId: string
    key: string | number
    value: unknown
  }> = []
  const durableReplays: Array<Array<string> | null> = []
  const durableMetadataEffects: Array<{
    txId: string
    effects: unknown
  }> = []
  let beforeRecoveryScope:
    { entered: () => void; released: Promise<void> } | undefined
  let releaseSnapshotForCleanup: (() => void) | undefined
  let queuedMetadataHold:
    | { entered: () => void; gate: Promise<void>; release: () => void }
    | undefined
  let requiredMetadataSnapshot:
    | { key: number; version: number; txId: string; noticeVersion: number }
    | undefined
  let queuedMetadataSnapshotObserved = false
  const receivingPremises: Array<MetadataReceivingPremise> = []
  const observeMetadataSnapshot = (
    read: `atomic` | `legacy`,
    snapshot: {
      latestRowVersion: number
      rows: ReadonlyArray<{ key: string | number }>
    },
  ) => {
    const required = requiredMetadataSnapshot
    if (!required) return
    const absent = snapshot.rows.every((row) => row.key !== required.key)
    receivingPremises.push({
      kind: `queued metadata snapshot`,
      read,
      key: required.key,
      txId: required.txId,
      noticeVersion: required.noticeVersion,
      authoredVersion: required.version,
      receivedVersion: snapshot.latestRowVersion,
      absent,
    })
    if (snapshot.latestRowVersion < required.version || !absent)
      throw new Error(
        `the queued metadata ${read} snapshot missed its authored cut`,
      )
    queuedMetadataSnapshotObserved = true
  }
  for (const adapter of adapters) {
    const pull = adapter.pullSince.bind(adapter)
    adapter.pullSince = async (...args) => {
      const result = await pull(...args)
      if (!result.requiresFullReload)
        for (const delta of result.deltas)
          durableMetadataEffects.push({
            txId: delta.txId,
            effects: delta.rowMetadataMutations,
          })
      durableReplays.push(
        result.requiresFullReload
          ? null
          : result.deltas.map(({ txId }) => txId),
      )
      return result
    }
  }
  const pullSince = coordinators[0]!.pullSince.bind(coordinators[0])
  const recoveryPullStarts: Array<number> = []
  coordinators[0]!.pullSince = async (...args) => {
    recoveryPullStarts.push(args[1])
    const inputDeliveryGeneration = recorder.captureDeliveryGeneration()
    const metadataDeliveryGeneration =
      metadataRecorder.captureDeliveryGeneration()
    const response = await pullSince(...args)
    if (sourceOperationRecording)
      sourceOperationInputs.push({
        kind: `pull response`,
        value: structuredClone({
          collectionId: args[0],
          fromRowVersion: args[1],
          cacheGenerationClaimId: args[3],
          response,
        }),
      })
    if (
      heldRecovery &&
      pullSinceReloadThreshold === 0 &&
      response.ok &&
      !response.requiresFullReload
    )
      throw new Error(`the recovery schedule expected an unnamed response`)
    const crossesCachedVersion = args[1] < cachedBeforeStartVersion
    const deltas =
      response.ok && !response.requiresFullReload ? response.deltas : undefined
    const deltaIds = deltas?.map(({ txId }) => txId)
    for (const delta of deltas ?? [])
      for (const mutation of delta.rowMetadataMutations)
        if (mutation.type === `set`)
          replayMetadata.push({
            txId: delta.txId,
            key: mutation.key,
            value: mutation.value,
          })
    let input: SessionRecoveryInput | undefined
    if (response.ok && (crossesCachedVersion || deltas === undefined)) {
      // The fixture authored the cached row before either source started.
      // A complete journal identifies the cached entry as older than this
      // run. Its presence does not make the named current-run suffix unknown.
      const journalIncludesCachedStartup =
        crossesCachedVersion &&
        response.latestRowVersion > cachedBeforeStartVersion &&
        deltaIds !== undefined &&
        deltaIds.includes(`cached`) &&
        deltas?.at(-1)?.latestRowVersion === response.latestRowVersion &&
        durableReplays.some((ids) => isDeepStrictEqual(ids, deltaIds))
      input = {
        type: journalIncludesCachedStartup
          ? `cached-startup-journal`
          : `unknown-storage-observation`,
        fromRowVersion: args[1],
        latestRowVersion: response.latestRowVersion,
        ...(journalIncludesCachedStartup
          ? { journalIncludesCachedStartup: true }
          : {}),
      }
      recorder.delivered(
        input,
        journalIncludesCachedStartup,
        inputDeliveryGeneration,
      )
      await boundary(`response`)
    }
    if (response.ok && recordMetadataRecovery)
      metadataRecorder.delivered(
        {
          fromRowVersion: args[1],
          latestRowVersion: response.latestRowVersion,
          journalTxIds: deltaIds ?? null,
          ...(input ? { input: structuredClone(input) } : {}),
        },
        deltaIds !== undefined,
        metadataDeliveryGeneration,
      )
    if (response.ok) replayResponses.push(deltaIds ?? null)
    // A named journal reveals the authored peer transactions it carries.
    const named = (deltaIds ?? []).flatMap((txId) => {
      const authored = authoredPeerTxIds.get(txId)
      return authored === undefined ? [] : [authored]
    })
    // A journal that crosses the cached startup still names its current-run
    // suffix; only an unnamed storage observation hides that authorship.
    if (
      response.ok &&
      input?.type !== `unknown-storage-observation` &&
      named.length > 0
    )
      namedJournalInputs.push({
        type: `named-journal`,
        fromRowVersion: args[1],
        latestRowVersion: response.latestRowVersion,
        peerTxIds: named,
      })
    return response
  }
  const hydrate = adapters[0]!.runInHydrationScope.bind(adapters[0])
  adapters[0]!.runInHydrationScope = async (task) => {
    const hold = beforeRecoveryScope
    if (hold) {
      beforeRecoveryScope = undefined
      hold.entered()
      // Hold before SQLite admission: a peer must be able to commit before
      // the snapshot begins, rather than waiting behind a captured-row hold.
      await hold.released
    }
    return hydrate(async (adapter) =>
      metadataRecorder.hydrate((metadataRead) =>
        recorder.hydrate(async (read) => {
          const scope = metadataReadEntry ? ++metadataReadScope : undefined
          const gapRecording = gapReads
            ? createMetadataSnapshotRecorder(gapReads)
            : undefined
          const operationRecording = sourceOperationRecording
            ? createMetadataSnapshotRecorder([], (snapshot, kind) => {
                sourceOperationReads.push({
                  inputIndex: sourceOperationInputs.length - 1,
                  ...(scope !== undefined ? { scope } : {}),
                  kind,
                  snapshot,
                })
              })
            : undefined
          const recovery = recorder.pendingCount() > 0
          const observeRows = async <T>(
            kind: `atomic` | `legacy`,
            request: unknown,
            load: () => Promise<T>,
          ): Promise<T> => {
            if (recovery) await boundary(`read`)
            metadataReadEntry?.({
              kind,
              request: structuredClone(request),
              source: structuredClone(observeSource()),
            })
            const rows = await load()
            read()
            metadataRead()
            // Hold the captured rows before the wrapper receives and applies
            // them, while the SQLite hydration scope still owns admission.
            if (recovery) await boundary(`application`)
            return rows
          }
          const loadSubsetsSnapshot = adapter.loadSubsetsSnapshot?.bind(adapter)
          return task({
            ...adapter,
            loadResumeSnapshot: async (...args) => {
              receiverStorageTarget = structuredClone(args[0])
              const snapshot = await adapter.loadResumeSnapshot(...args)
              if (sourceOperationRecording)
                sourceOperationInputs.push({
                  kind: `resume snapshot`,
                  value: structuredClone({
                    request: args,
                    snapshot,
                    ...(scope !== undefined ? { scope } : {}),
                  }),
                })
              gapRecording?.position(snapshot)
              operationRecording?.position(snapshot)
              baselineReads?.push(
                structuredClone({
                  latestRowVersion: snapshot.latestRowVersion,
                  resetEpoch: snapshot.resetEpoch,
                  rows: snapshot.rows.map(({ key, metadata }) => ({
                    key,
                    metadata,
                  })),
                }),
              )
              if (!loadSubsetsSnapshot)
                observeMetadataSnapshot(`legacy`, snapshot)
              return snapshot
            },
            loadSubset: async (...args) => {
              receiverStorageTarget = structuredClone(args[0])
              const rows = await observeRows(`legacy`, args, () =>
                adapter.loadSubset(...args),
              )
              if (sourceOperationRecording)
                sourceOperationInputs.push({
                  kind: `subset rows`,
                  value: structuredClone({
                    request: args,
                    rows,
                    ...(scope !== undefined ? { scope } : {}),
                  }),
                })
              gapRecording?.subset(rows)
              operationRecording?.subset(rows)
              return rows
            },
            ...(loadSubsetsSnapshot && {
              loadSubsetsSnapshot: async (...args) => {
                receiverStorageTarget = structuredClone(args[0])
                const snapshot = await observeRows(`atomic`, args, () =>
                  loadSubsetsSnapshot(...args),
                )
                if (sourceOperationRecording)
                  sourceOperationInputs.push({
                    kind: `atomic subset snapshot`,
                    value: structuredClone({
                      request: args,
                      snapshot,
                      ...(scope !== undefined ? { scope } : {}),
                    }),
                  })
                gapRecording?.atomic(snapshot)
                operationRecording?.atomic(snapshot)
                observeMetadataSnapshot(`atomic`, snapshot)
                return snapshot
              },
            }),
          })
        }),
      ),
    )
  }
  const pendingEnsures = new Set<Promise<unknown>>()
  for (const coordinator of coordinators) {
    const request = coordinator.requestEnsureRemoteSubset.bind(coordinator)
    coordinator.requestEnsureRemoteSubset = (...args) => {
      const pending = request(...args)
      pendingEnsures.add(pending)
      const done = () => pendingEnsures.delete(pending)
      void pending.then(done, done)
      return pending
    }
  }
  let lastPeerTxId: string | undefined
  let dropNextPeerNotice = false
  let droppedPeerTxId: string | undefined
  let stagedPeerInsertId: string | undefined
  const droppedNotices = new Set<string>()
  const sourceTransactions: Array<MetadataSourceCommit> = []
  let sourceReplyHold:
    | {
        submitted: ReturnType<typeof createDeferred<PersistedTx>>
        reached: ReturnType<typeof createDeferred<MetadataSourceReply>>
        writerGate: ReturnType<typeof createDeferred<void>>
        gate: ReturnType<typeof createDeferred<void>>
        beforeWriter: boolean
        ordinary: boolean
      }
    | undefined
  const sourceApply = coordinators[0]!.requestApplyCommittedTx.bind(
    coordinators[0],
  )
  coordinators[0]!.requestApplyCommittedTx = (...args) => {
    sourceTransactions.push(
      structuredClone({
        txId: args[1].txId,
        reload: args[1].truncate === true,
        mutations: args[1].mutations,
        rowMetadataMutations: args[1].rowMetadataMutations,
      }),
    )
    const hold =
      args[1].sourceProgress?.guard || sourceReplyHold?.ordinary
        ? sourceReplyHold
        : undefined
    hold?.submitted.resolve(structuredClone(args[1]))
    const pending = hold?.beforeWriter
      ? hold.writerGate.promise.then(() => sourceApply(...args))
      : sourceApply(...args)
    if (sourceOperationRecording) {
      const request = structuredClone({ collectionId: args[0], tx: args[1] })
      void pending.then(
        (response) =>
          sourceOperationInputs.push({
            kind: `local source commit reply`,
            value: structuredClone({ request, response }),
          }),
        () => undefined,
      )
    }
    return hold
      ? pending.then(
          async (response) => {
            hold.reached.resolve(
              structuredClone({
                request: args[1],
                outcome: `returned`,
                response,
              }),
            )
            await hold.gate.promise
            return response
          },
          async (error: unknown) => {
            const code =
              error !== null && typeof error === `object` && `code` in error
                ? error.code
                : undefined
            hold.reached.resolve(
              structuredClone({
                request: args[1],
                outcome: `rejected`,
                error: captureMetadataDiagnosticError(error),
                ...(typeof code === `string` || typeof code === `number`
                  ? { code }
                  : {}),
              }),
            )
            await hold.gate.promise
            throw error
          },
        )
      : pending
  }
  let peerSubmitted: (() => void) | undefined
  let capturePeerSubmission: ((tx: PersistedTx) => void) | undefined
  let withheldMetadata: WithheldMetadataNotice | undefined
  const peerApply = coordinators[1]!.requestApplyCommittedTx.bind(
    coordinators[1],
  )
  coordinators[1]!.requestApplyCommittedTx = (...args) => {
    lastPeerTxId = args[1].txId
    const capture = capturePeerSubmission
    capturePeerSubmission = undefined
    capture?.(structuredClone(args[1]))
    if (sourceOperationRecording) peerSourceRequest = structuredClone(args[1])
    if (withheldMetadata && withheldMetadata.txId === undefined)
      withheldMetadata.txId = lastPeerTxId
    if (dropNextPeerNotice) {
      droppedPeerTxId = lastPeerTxId
      dropNextPeerNotice = false
    }
    peerSubmitted?.()
    peerSubmitted = undefined
    const pending = peerApply(...args)
    if (sourceOperationRecording) {
      const request = structuredClone({ collectionId: args[0], tx: args[1] })
      void pending.then(
        (response) =>
          sourceOperationInputs.push({
            kind: `peer source commit reply`,
            value: structuredClone({ request, response }),
          }),
        () => undefined,
      )
    }
    return pending
  }
  const commitRecordedPeer = async (peer: Actions) => {
    if (capturePeerSubmission)
      throw new Error(`a peer source submission is already being captured`)
    const submitted = createDeferred<PersistedTx>()
    const capture = (tx: PersistedTx) => submitted.resolve(tx)
    capturePeerSubmission = capture
    try {
      const committed = Promise.resolve(peer.commit())
      void committed.catch((error: unknown) => submitted.reject(error))
      const request = await submitted.promise
      await committed
      return request
    } finally {
      if (capturePeerSubmission === capture) capturePeerSubmission = undefined
    }
  }
  const subscribeReceiver = coordinators[0]!.subscribe.bind(coordinators[0])
  coordinators[0]!.subscribe = (collectionId, callback) =>
    subscribeReceiver(collectionId, (message) => {
      const payload = message.payload as { type: string; txId?: string }
      const held = withheldMetadata
      if (
        payload.type === `tx:committed` &&
        held &&
        payload.txId === held.txId
      ) {
        const notice = message.payload as TxCommitted
        if (notice.requiresFullReload) {
          if (!held.allowReconciliationReload || !notice.reconciliationReload)
            throw new Error(
              `the held metadata transaction has no named envelope`,
            )
        } else {
          held.notice = structuredClone(notice)
          held.deliver = () => {
            if (held.delivered) return
            held.delivered = true
            if (sourceOperationRecording)
              sourceOperationInputs.push({
                kind: `received original detail`,
                value: structuredClone(message.payload),
              })
            callback(message)
          }
          held.entered.resolve()
          return
        }
      }
      if (
        payload.type === `tx:committed` &&
        droppedPeerTxId !== undefined &&
        payload.txId === droppedPeerTxId
      ) {
        droppedNotices.add(droppedPeerTxId)
        return
      }
      if (sourceOperationRecording) {
        sourceOperationInputs.push({
          kind: `received message`,
          value: structuredClone(message.payload),
        })
        if (payload.type === `tx:committed`)
          sourceOperationInputs.push({
            kind: `received envelope`,
            value: structuredClone({
              collectionId: message.collectionId,
              payload: message.payload,
            }),
          })
      }
      callback(message)
    })
  const notices: Array<TxCommitted> = []
  const peerNotices: Array<TxCommitted> = []
  const peerNoticeTargets: Array<{ txId: string; collectionId: string }> = []
  let diagnosticJournal: unknown
  const noticeWaiters = new Set<() => void>()
  const peerNoticeWaiters = new Set<() => void>()
  const actions: Array<Actions> = []
  let durableRows: ReadonlyArray<{
    key: string | number
    value: unknown
    metadata?: unknown
  }> = []
  const watchNotices = () => {
    const stopReceiver = subscribeReceiver(storageId, (message) => {
      const payload = message.payload as { type: string }
      if (payload.type === `tx:committed`) {
        notices.push(message.payload as TxCommitted)
        for (const wake of noticeWaiters) wake()
      }
    })
    const stopPeer = coordinators[1]!.subscribe(storageId, (message) => {
      const payload = message.payload as { type: string }
      if (payload.type === `tx:committed`) {
        peerNotices.push(message.payload as TxCommitted)
        peerNoticeTargets.push({
          txId: (message.payload as TxCommitted).txId,
          collectionId: message.collectionId,
        })
        for (const wake of peerNoticeWaiters) wake()
      }
    })
    return () => {
      stopReceiver()
      stopPeer()
    }
  }
  let sourceStopped = false
  const quiesce = async () => {
    // Each empty source commit enters the wrapper after already delivered
    // notices. Its acceptance drains that wrapper's apply lock without
    // waiting for visibility behind a core hold. No write or notice results.
    // These empty commits stutter in the model, including under two open
    // authored transactions; maxDepth bounds authored histories only.
    do {
      // An on-demand cached load may settle before its upstream ensure. Wait
      // for those actual coordinator replies before draining their receiver.
      await Promise.all([...pendingEnsures])
      for (const [index, source] of actions.entries()) {
        if (sourceStopped && index === 0) continue
        source.begin()
        try {
          await whenSyncAccepted(source.commit())
        } catch (error) {
          if (!(
            sourceStopped &&
            index === 0 &&
            error instanceof Error &&
            error.name === `AbortError`
          ))
            throw error
        }
      }
      await adapters[0]!.runInRegularScope.afterQueuedWork()
      await drained()
    } while (pendingEnsures.size > 0)
    durableRows = await adapters[0]!.loadSubset(target, {})
  }
  const awaitNotice = (
    after: number,
    reload: boolean,
    txId: string,
    peer = false,
  ) => {
    const received = peer ? peerNotices : notices
    const waiters = peer ? peerNoticeWaiters : noticeWaiters
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check)
        reject(
          new Error(
            `the real coordinator ${peer ? 1 : 0} did not deliver transaction ${txId}`,
          ),
        )
      }, 5_000)
      const check = () => {
        if (
          !received
            .slice(after)
            .some(
              (entry) =>
                entry.requiresFullReload === reload && entry.txId === txId,
            )
        )
          return
        clearTimeout(timer)
        waiters.delete(check)
        resolve()
      }
      waiters.add(check)
      check()
    })
  }
  let resolveMutation: (() => void) | undefined
  const clients = [new DbClient(), new DbClient()]
  const sourceEntered = clients.map(() => createDeferred<void>())
  const collections = clients.map((client, index) =>
    client.collection(
      collectionOptions(
        persistedCollectionOptions<Row, number>({
          id,
          getKey: (row) => row.id,
          ...(productionPath.onDemand
            ? { syncMode: `on-demand` as const }
            : {}),
          sync: {
            rowUpdateMode: productionPath.fullRows ? `full` : `partial`,
            sync: (sync) => {
              actions[index] = sync
              // A real restart installs the current callback before a drain
              // can use it. Do not resume drains against the retired handle.
              if (host.recordLifecycle && index === 0) sourceStopped = false
              const callback = host.recordLifecycle
                ? {
                    source: sync,
                    coreRun:
                      lifecycleCollections[index]!._sync.getSyncRunGeneration(),
                    cleaned: false,
                  }
                : undefined
              if (callback) lifecycleSources[index]!.push(callback)
              sourceEntered[index]!.resolve()
              sync.begin()
              sync.commit()
              sync.markReady()
              return productionPath.onDemand
                ? {
                    loadSubset: () => true,
                    ...(callback
                      ? {
                          cleanup: () => {
                            callback.cleaned = true
                          },
                        }
                      : {}),
                  }
                : callback
                  ? {
                      cleanup: () => {
                        callback.cleaned = true
                      },
                    }
                  : undefined
            },
          },
          onInsert: () =>
            new Promise<void>((resolve) => {
              resolveMutation = resolve
            }),
          persistence: {
            adapter: adapters[index]!,
            coordinator: coordinators[index]!,
          },
        }),
      ),
    ),
  )
  collections.forEach((current, index) =>
    acquired(`collection ${index}`, () => current.cleanup()),
  )
  collections.forEach((current, index) => {
    lifecycleCollections[index] = current
  })
  // These direct source histories have no live query to start on-demand sync.
  // Start both sources before a follower can route its first demand to its peer.
  let stopNotices: () => void
  if (peerLeader === undefined) {
    stopNotices = watchNotices()
    for (const current of collections) current.startSyncImmediate()
  } else {
    collections[peerLeader]!.startSyncImmediate()
    await sourceEntered[peerLeader]!.promise
    await (setupProbe?.ensureLeadership?.() ??
      coordinators[peerLeader]!.ensureLeadership(storageId))
    collections[1 - peerLeader]!.startSyncImmediate()
    await sourceEntered[1 - peerLeader]!.promise
    stopNotices = watchNotices()
  }
  if (!productionPath.onDemand)
    await Promise.all(collections.map((collection) => collection.preload()))
  const demands = collections.map(() => ({}))
  if (productionPath.onDemand)
    await Promise.all(
      collections.map((collection, index) =>
        collection._sync.loadSubset(demands[index]!),
      ),
    )
  await quiesce()
  const sync = actions[0]!
  const metadata = sync.metadata!
  const collection = collections[0]!
  const receipts: Array<Promise<void>> = []
  const receiptStates: Array<ReceiptState> = []
  const rejections: Array<string> = []
  let depth = 0
  let holdCount = 0
  let blocker: { when: (state: 'settled') => Promise<unknown> } | undefined
  const release = async () => {
    resolveMutation?.()
    resolveMutation = undefined
    await blocker?.when(`settled`)
    blocker = undefined
  }
  const armRecovery = (
    phase: RecoveryPhase,
    options: { once?: boolean } = {},
  ) => {
    if (heldRecovery) throw new Error(`a recovery hold is already armed`)
    recoveryEvents.length = 0
    let entered!: () => void
    const reached = new Promise<void>((resolve) => {
      entered = resolve
    })
    let releaseRecovery!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseRecovery = resolve
    })
    heldRecovery = {
      phase,
      entered,
      gate,
      release: releaseRecovery,
      once: options.once,
    }
    return {
      reached,
      release: () => {
        releaseRecovery()
        heldRecovery = undefined
      },
    }
  }
  const armReplyHold = (
    options: { beforeWriter?: boolean; ordinary?: boolean } = {},
  ) => {
    if (sourceReplyHold)
      throw new Error(`a source commit reply is already held`)
    const hold = {
      submitted: createDeferred<PersistedTx>(),
      reached: createDeferred<MetadataSourceReply>(),
      writerGate: createDeferred<void>(),
      gate: createDeferred<void>(),
      beforeWriter: options.beforeWriter === true,
      ordinary: options.ordinary === true,
    }
    sourceReplyHold = hold
    return {
      submitted: hold.submitted.promise,
      reached: hold.reached.promise,
      releaseWriter: () => hold.writerGate.resolve(),
      release: () => {
        hold.writerGate.resolve()
        hold.gate.resolve()
        if (sourceReplyHold === hold) sourceReplyHold = undefined
      },
    }
  }
  let grammarReply: ReturnType<typeof armReplyHold> | undefined
  // While a grammar hold is armed, work that drains the receiver waits for
  // its release, so driver calls must not drain.
  const grammarHeld = () =>
    grammarRecovery !== undefined || grammarReply !== undefined
  // Session receiving grammar P1, P2 and P4 over the real peer coordinator.
  // A withheld notice waits in the receiver's subscriber until `deliver`; a
  // lost one is dropped there. While a recovery hold is armed, peer work that
  // waits on the receiver stays pending until `release`.
  let grammarRecovery: ReturnType<typeof armRecovery> | undefined
  const pendingPeerWork: Array<Promise<void>> = []
  const withheldPeerTxs = new Map<string, WithheldMetadataNotice>()
  const authoredPeerTxIds = new Map<string, string>()
  // A lost peer transaction's request and the storage position before it,
  // for an exact-ID reconciliation (grammar P3).
  const lostPeerTxs = new Map<
    string,
    {
      request: PersistedTx
      before: { latestRowVersion: number; resetEpoch: number }
    }
  >()
  const namedJournalInputs: Array<SessionRecoveryInput> = []
  const releaseGrammarHold = async () => {
    if (!grammarRecovery && !grammarReply) return release()
    grammarRecovery?.release()
    grammarRecovery = undefined
    grammarReply?.release()
    grammarReply = undefined
    const work = pendingPeerWork.splice(0)
    await Promise.all(work)
    await quiesce()
  }
  const peerTransaction = async (
    authoredId: string,
    writes: ReadonlyArray<SessionPeerWrite>,
    delivery: `deliver` | `withhold` | `lose`,
  ) => {
    const recovery = grammarRecovery
    if (!grammarHeld()) await quiesce()
    const peer = actions[1]!
    const snapshot = writes.some((write) => write.op === `snapshot`)
    const reload = snapshot || writes.some((write) => write.op === `truncate`)
    const stored = snapshot ? await adapters[1]!.loadSubset(target, {}) : []
    let held: WithheldMetadataNotice | undefined
    if (delivery === `withhold`) {
      if (withheldMetadata || reload)
        throw new Error(`the grammar withholds one named notice at a time`)
      held = {
        entered: createDeferred<void>(),
        delivered: false,
        allowReconciliationReload: true,
      }
      withheldMetadata = held
      withheldPeerTxs.set(authoredId, held)
      recordMetadataRecovery = true
    }
    const before = notices.length
    // A lost or withheld transaction may be reconciled by ID later.
    const position =
      delivery === `deliver`
        ? undefined
        : await adapters[1]!.loadResumeSnapshot(target)
    dropNextPeerNotice = delivery === `lose`
    if (delivery === `lose`) recordMetadataRecovery = true
    peer.begin(snapshot ? { snapshot: true } : undefined)
    for (const row of stored)
      peer.write({
        type: `insert`,
        value: row.value as Row,
        ...rowMetadata(row.metadata),
      })
    for (const write of writes) {
      if (write.op === `snapshot`) continue
      if (write.op === `truncate`) {
        peer.truncate()
        continue
      }
      const key = write.key!
      if (write.op === `row` || write.op === `partial`)
        peer.write({
          type: write.op === `row` ? `insert` : `update`,
          value: write.row as Row,
          ...rowMetadata(write.metadata),
        })
      else if (write.op === `delete`) peer.write({ type: `delete`, key })
      else if (
        write.op === `metadata-delete` ||
        write.metadata === absentMarker
      )
        peer.metadata!.row.delete(key)
      else peer.metadata!.row.set(key, write.metadata)
    }
    const request = await commitRecordedPeer(peer)
    authoredPeerTxIds.set(request.txId, authoredId)
    if (position) lostPeerTxs.set(authoredId, { request, before: position })
    const work = (async () => {
      await awaitNotice(before, reload, request.txId)
      if (held) {
        await held.entered.promise
        if (!held.deliver || held.txId !== request.txId)
          throw new Error(`the withheld peer notice did not reach its hold`)
        return
      }
      if (delivery === `lose` && !droppedNotices.has(request.txId))
        throw new Error(`the lost peer notice was not dropped`)
      await quiesce()
    })()
    if (recovery) {
      pendingPeerWork.push(work)
      await Promise.race([recovery.reached, work])
    } else if (grammarReply) pendingPeerWork.push(work)
    else await work
  }
  const deliverPeerTx = async (authoredId: string) => {
    const held = withheldPeerTxs.get(authoredId)
    if (!held?.deliver)
      throw new Error(`peer transaction ${authoredId} is not held`)
    withheldPeerTxs.delete(authoredId)
    held.deliver()
    if (withheldMetadata === held) withheldMetadata = undefined
    if (grammarHeld()) return
    await quiesce()
  }
  const abort = () => {
    const controller = new AbortController()
    controller.abort()
    const receipt = sync.commit(controller.signal)
    depth--
    if (receipt !== true)
      receipts.push(
        receipt.catch((error: unknown) => {
          if (!(error instanceof Error) || error.name !== `AbortError`)
            rejections.push(String(error))
        }),
      )
  }
  const read = (value: unknown) => (value === undefined ? absentMarker : value)
  const sorted = (entries: ReadonlyArray<{ key: string; value: unknown }>) =>
    entries
      .map(({ key, value }): [string, unknown] => [key, value])
      .sort(([a], [b]) => a.localeCompare(b))
  const rowMetadata = (value: unknown) =>
    value === undefined ? {} : { metadata: value as Record<string, unknown> }
  const observeSource = (source = sync) => {
    const sourceMetadata = source.metadata!
    return {
      rowMetadata: {
        1: read(sourceMetadata.row.get(1)),
        2: read(sourceMetadata.row.get(2)),
      },
      collection: Object.fromEntries(
        sessionCollectionKeys.map((key) => [
          key,
          read(sourceMetadata.collection.get(key)),
        ]),
      ),
      list: sorted(sourceMetadata.collection.list()),
      prefixList: sorted(sourceMetadata.collection.list(`gc:`)),
      base: {
        ...Object.fromEntries(collection.base),
        1: read(collection.base.get(1)),
        2: read(collection.base.get(2)),
      },
      receipts: [...receiptStates],
    }
  }
  const commitSource = async (signal?: AbortSignal) => {
    const noticeStart = notices.length
    const peerNoticeStart = peerNotices.length
    const transactionStart = sourceTransactions.length
    const index = receiptStates.length
    const receipt = sync.commit(signal)
    depth--
    receiptStates.push(receipt === true ? `applied` : `pending`)
    if (receipt !== true)
      receipts.push(
        receipt.then(
          () => {
            receiptStates[index] = `applied`
          },
          () => {
            receiptStates[index] = `rejected`
          },
        ),
      )
    // Preserve the recorder's original acceptance cut. Visibility may still
    // be held by an optimistic transaction; the recorded receipt tells them apart.
    await whenSyncAccepted(receipt)
    for (const { txId, reload } of sourceTransactions.slice(transactionStart)) {
      await awaitNotice(noticeStart, reload, txId)
      await awaitNotice(peerNoticeStart, reload, txId, true)
    }
    await quiesce()
  }
  return {
    ...(host.recordLifecycle
      ? {
          lifecycle: {
            source: () => actions[0]!,
            peer: () => actions[1]!,
            sourceCallbacks: () => lifecycleSources[0]!,
            coreRun: () => collection._sync.getSyncRunGeneration(),
            status: () => collection.status,
            observe: () => structuredClone(observeSource(actions[0])),
            target: () =>
              receiverStorageTarget && structuredClone(receiverStorageTarget),
            claims: () => structuredClone(lifecycleClaims),
            start: () => collection.startSyncImmediate(),
            preload: () => collection.preload(),
            demand: () =>
              Promise.resolve(collection._sync.loadSubset(demands[0]!)),
            snapshot: (readTarget: PersistedStorageTarget) =>
              adapters[0]!.loadResumeSnapshot(readTarget),
          },
        }
      : {}),
    commitWithSignal: commitSource,
    sourceStatus: () => collection.status,
    leaderRoles: () =>
      coordinators.map((coordinator) => coordinator.isLeader(storageId)),
    peerSourceCursor: () =>
      read(actions[1]!.metadata!.collection.get(`cursor`)),
    recoveryPullStarts: () => [...recoveryPullStarts],
    captureSourcePublications: (observe) => {
      const snapshots: Array<Record<string, unknown>> = []
      // Only the two authored source keys belong to this law. The optimistic
      // hold's fixture key has a separate local mutation and publication.
      const subscription = collection.subscribeChanges(() => {
        const rows = structuredClone(
          Object.fromEntries(
            [1, 2].map((key) => [key, read(collection.base.get(key))]),
          ),
        )
        snapshots.push(rows)
        observe?.(structuredClone(rows))
      })
      return {
        snapshots: () => snapshots,
        stop: () => subscription.unsubscribe(),
      }
    },
    waitForSourcePeerTransaction: async (request) => {
      await awaitNotice(0, request.truncate === true, request.txId, true)
      const peer = actions[1]!
      peer.begin()
      await whenSyncAccepted(peer.commit())
      await drained()
    },
    restoreSourceProgress: (key) => {
      const restore = metadata.persistence?.resumeSnapshot.readSourceProgress
      if (!restore)
        throw new Error(`the metadata host has no source-position restore`)
      return restore(key, true)
    },
    withholdPeerNamedDetail: async (metadataTail) => {
      if (withheldMetadata)
        throw new Error(`an original peer callback is already held`)
      await quiesce()
      const before = await adapters[1]!.loadResumeSnapshot(target)
      const receiverTarget = receiverStorageTarget
      if (!receiverTarget)
        throw new Error(`the receiver completed no startup hydration read`)
      sourceOperationRecording = true
      recordMetadataRecovery = true
      const held: WithheldMetadataNotice = {
        entered: createDeferred<void>(),
        delivered: false,
        allowReconciliationReload: true,
      }
      withheldMetadata = held
      const start = notices.length
      const peer = actions[1]!
      peer.begin()
      peer.write({ type: `delete`, key: 1 })
      for (const metadataValue of metadataTail)
        peer.metadata!.row.set(1, metadataValue)
      const request = await commitRecordedPeer(peer)
      await awaitNotice(start, false, request.txId)
      await held.entered.promise
      if (!held.notice || !held.deliver || held.txId !== request.txId)
        throw new Error(
          `the original named detail did not reach its actual hold`,
        )
      return {
        request: structuredClone(request),
        target: structuredClone(target),
        receiverTarget: structuredClone(receiverTarget),
        before: structuredClone(before),
        original: structuredClone(held.notice),
        delivered: () => held.delivered,
        release: async () => {
          held.deliver!()
          if (withheldMetadata === held) withheldMetadata = undefined
          await quiesce()
        },
        reconcile: async () => {
          const reconcile = coordinators[1]!.reconcileCommittedTx
          if (!reconcile)
            throw new Error(
              `the real coordinator cannot reconcile original detail`,
            )
          const count = notices.length
          const response = await reconcile.call(
            coordinators[1],
            storageId,
            request,
            {
              latestRowVersion: before.latestRowVersion,
              resetEpoch: before.resetEpoch,
            },
          )
          if (!response.ok)
            throw new Error(
              `same-transaction reconciliation rejected: ${response.error}`,
            )
          await awaitNotice(count, true, request.txId)
          const notice = notices
            .slice(count)
            .find(
              (entry) =>
                entry.txId === request.txId && entry.requiresFullReload,
            )
          if (!notice)
            throw new Error(
              `the actual same-transaction reload was not delivered`,
            )
          await quiesce()
          return structuredClone({ response, notice })
        },
      }
    },
    startMetadataReceivingRecording: () => {
      sourceOperationRecording = true
    },
    observeMetadataReadEntries: (observe) => {
      metadataReadEntry = observe
    },
    commitPeerSnapshot: async () => {
      await quiesce()
      const before = await adapters[1]!.loadResumeSnapshot(target)
      const count = notices.length
      const peer = actions[1]!
      peer.begin({ snapshot: true })
      for (const row of before.rows)
        peer.write({
          type: `insert`,
          value: row.value as Row,
          ...rowMetadata(row.metadata),
        })
      const request = await commitRecordedPeer(peer)
      await awaitNotice(count, true, request.txId)
      const notice = notices
        .slice(count)
        .find((entry) => entry.txId === request.txId)!
      await quiesce()
      return structuredClone({ request, notice, before })
    },
    expectSourceProgress: (previous) => {
      const expect = metadata.persistence?.resumeSnapshot.expectSourceProgress
      if (!expect)
        throw new Error(`the metadata host has no source-progress guard`)
      expect({ key: `cursor`, previous, guard: true })
    },
    holdSourceCommitReply: armReplyHold,
    commitPeerSourceOperation: async (operation, missNotice, afterTruncate) => {
      await quiesce()
      const before = await adapters[0]!.loadResumeSnapshot(target)
      sourceOperationRecording = true
      recordMetadataRecovery = true
      const start = notices.length
      dropNextPeerNotice = missNotice
      const peer = actions[1]!
      peer.begin()
      if (operation === `truncate`) peer.truncate()
      else peer.write({ type: `delete`, key: 1 })
      if (afterTruncate) {
        if (operation !== `truncate`)
          throw new Error(
            `post-truncate metadata needs an actual source truncate`,
          )
        peer.metadata!.row.set(2, afterTruncate.value)
      }
      await peer.commit()
      const request = peerSourceRequest
      if (!request || request.txId !== lastPeerTxId)
        throw new Error(`the peer source operation has no recorded request`)
      await awaitNotice(start, operation === `truncate`, request.txId)
      const notice = notices
        .slice(start)
        .find((entry) => entry.txId === request.txId)!
      await quiesce()
      return {
        request: structuredClone(request),
        notice: structuredClone(notice),
        before,
        missed: droppedNotices.has(request.txId),
        received: {
          inputs: structuredClone(sourceOperationInputs),
          reads: structuredClone(sourceOperationReads),
        },
        reconcile: async () => {
          const reconcile = coordinators[1]!.reconcileCommittedTx
          if (!reconcile)
            throw new Error(`the real coordinator cannot reconcile`)
          droppedPeerTxId = undefined
          const count = notices.length
          const response = await reconcile.call(
            coordinators[1],
            storageId,
            request,
            {
              latestRowVersion: before.latestRowVersion,
              resetEpoch: before.resetEpoch,
            },
          )
          if (response.ok) await awaitNotice(count, true, request.txId)
          await quiesce()
          return response
        },
      }
    },
    sourceOperationPrefix: () => ({
      inputs: structuredClone(sourceOperationInputs),
      reads: structuredClone(sourceOperationReads),
    }),
    receivingTarget: () => {
      if (!receiverStorageTarget)
        throw new Error(`the receiver completed no startup hydration read`)
      return structuredClone(receiverStorageTarget)
    },
    readSourceOperationEvidence: async () => {
      // Freeze the delivered prefix at the public observation cut, before
      // the separate diagnostic read can admit any additional input.
      const inputs = structuredClone(sourceOperationInputs)
      const reads = structuredClone(sourceOperationReads)
      const snapshot = await adapters[0]!.loadResumeSnapshot(target)
      return { snapshot, inputs, reads }
    },
    missPeerMetadataUntilLast: async (key, values) => {
      if (values.length < 2 || gapReads)
        throw new Error(`invalid metadata gap recording`)
      const snapshots: Array<MetadataBaselineSnapshot> = []
      const captured: Array<TxCommitted> = []
      const missedIds: Array<string> = []
      gapReads = snapshots
      try {
        for (const [index, value] of values.entries()) {
          const before = notices.length
          dropNextPeerNotice = index < values.length - 1
          const peer = actions[1]!
          peer.begin()
          peer.metadata!.row.set(key, value)
          // Capture this request before awaiting application. Another legal
          // commit may start while its response is held; a shared last ID
          // would then misattribute the exposing callback to that later write.
          const txId = (await commitRecordedPeer(peer)).txId
          await awaitNotice(before, false, txId)
          captured.push(
            structuredClone(
              notices.slice(before).find((notice) => notice.txId === txId)!,
            ),
          )
          if (index < values.length - 1) {
            if (!droppedNotices.has(txId))
              throw new Error(
                `the actual metadata suffix notice was not missed`,
              )
            missedIds.push(txId)
          }
        }
        await quiesce()
        return { notices: captured, missedIds, snapshots }
      } finally {
        dropNextPeerNotice = false
        gapReads = undefined
      }
    },
    takeMetadataRecoveries: metadataRecorder.take,
    readMetadataJournal: (fromRowVersion) =>
      adapters[0]!.pullSince(target, fromRowVersion),
    withholdPeerMetadata: async (key, value, rowPresence = `absent`) => {
      if (withheldMetadata) throw new Error(`a metadata notice is already held`)
      const beforeRows = await adapters[1]!.loadSubset(target, {})
      if (
        beforeRows.some((row) => row.key === key) !==
        (rowPresence === `present`)
      )
        throw new Error(
          `this withheld metadata construction requires a ${rowPresence} row`,
        )
      const held: WithheldMetadataNotice = {
        entered: createDeferred<void>(),
        delivered: false,
      }
      recordMetadataRecovery = true
      withheldMetadata = held
      const before = notices.length
      const peer = actions[1]!
      peer.begin()
      peer.metadata!.row.set(key, value)
      const request = await commitRecordedPeer(peer)
      if (held.txId !== request.txId)
        throw new Error(`the held metadata write has no transaction ID`)
      await awaitNotice(before, false, held.txId)
      // The wrapper subscriber and the passive recorder are separate listeners.
      // Require the actual interception, regardless of listener ordering.
      await held.entered.promise
      if (!held.notice || !held.deliver)
        throw new Error(`the actual metadata notice did not reach its hold`)
      return {
        request: structuredClone(request),
        notice: held.notice,
        before: structuredClone(beforeRows),
        delivered: () => held.delivered,
        release: async () => {
          held.deliver!()
          withheldMetadata = undefined
          await quiesce()
        },
      }
    },
    readMetadataBaseline: async () => {
      if (baselineReads)
        throw new Error(`a baseline recording is already active`)
      const reads: Array<MetadataBaselineSnapshot> = []
      baselineReads = reads
      try {
        await metadata.persistence!.hydrateBaseline()
        await quiesce()
        return reads
      } finally {
        baselineReads = undefined
      }
    },
    releaseMetadataHolds: () => {
      queuedMetadataHold?.release()
      releaseSnapshotForCleanup?.()
    },
    holdQueuedMetadata: () => {
      if (queuedMetadataHold)
        throw new Error(`a queued metadata hold is already armed`)
      const entered = createDeferred<void>()
      const gate = createDeferred<void>()
      const releaseQueued = () => {
        gate.resolve()
        queuedMetadataHold = undefined
      }
      queuedMetadataHold = {
        entered: () => entered.resolve(),
        gate: gate.promise,
        release: releaseQueued,
      }
      return { reached: entered.promise, release: releaseQueued }
    },
    writePeerMetadata: async (key, value, clear, missNotice = false) => {
      const before = notices.length
      const peer = actions[1]!
      dropNextPeerNotice = missNotice
      peer.begin()
      if (clear) peer.metadata!.row.delete(key)
      else peer.metadata!.row.set(key, value)
      const request = await commitRecordedPeer(peer)
      const authoredId = request.txId
      await awaitNotice(before, false, authoredId)
      const notice = notices
        .slice(before)
        .find((entry) => entry.txId === authoredId)
      if (
        !notice ||
        notice.requiresFullReload ||
        droppedNotices.has(authoredId) !== missNotice
      )
        throw new Error(
          `the actual peer metadata callback missed its requested delivery cut`,
        )
      return {
        request: structuredClone(request),
        notice: structuredClone(notice),
        missed: droppedNotices.has(authoredId),
      }
    },
    receivingPremises: () => [...receivingPremises],
    sourceCommits: () => structuredClone(sourceTransactions),
    receivingProvenance: () =>
      structuredClone({
        receiverNotices: notices,
        peerNotices,
        peerNoticeTargets,
        durableMetadataEffects,
        diagnosticJournal,
      }),
    peerReplica:
      peerLeader === undefined
        ? undefined
        : () => {
            const replica = {
              rows: Object.fromEntries(
                [1, 2].map((key) => [key, read(collections[1]!.base.get(key))]),
              ),
              rowMetadata: Object.fromEntries(
                [1, 2].map((key) => [
                  key,
                  read(actions[1]!.metadata!.row.get(key)),
                ]),
              ),
            }
            if (durableRows.every((row) => row.key !== 2))
              console.info(
                `SQLITE_ABSENT_METADATA_PROVENANCE ${JSON.stringify({
                  run: dbName,
                  path: productionPath.name,
                  peerLeader,
                  sourceTransactions,
                  receiverNotices: notices,
                  peerNotices,
                  durableMetadataEffects,
                  diagnosticJournal,
                  sourceRead: {
                    1: read(metadata.row.get(1)),
                    2: read(metadata.row.get(2)),
                  },
                  peerRead: replica.rowMetadata,
                  durableRows,
                })}`,
              )
            return replica
          },
    holdRecovery: armRecovery,
    recoveryEvents: () => [...recoveryEvents],
    startPeerWrite: (value) => {
      const submitted = new Promise<void>((resolve) => {
        peerSubmitted = resolve
      })
      const peer = actions[1]!
      peer.begin()
      peer.write({
        type: `insert`,
        value: { id: 2, v: value },
        metadata: { peer: value },
      })
      return {
        submitted,
        applied: Promise.resolve(whenSyncAccepted(peer.commit())).then(
          () => {},
        ),
      }
    },
    stopSource: async () => {
      while (depth) abort()
      sourceStopped = true
      const stopped = collection.cleanup()
      recorder.discard()
      metadataRecorder.discard()
      await stopped
    },
    consumerCheckpoint: `final`,
    begin: () => {
      sync.begin()
      depth++
    },
    // A guarded commit goes through the host's source-progress guard
    // (grammar P5); a refused one rejects, as the history expects. While a
    // reply is held, the commit waits for that reply, not its acceptance.
    commit: async (guard) => {
      if (guard) {
        const expect = metadata.persistence?.resumeSnapshot.expectSourceProgress
        if (!expect)
          throw new Error(`the metadata host has no source-progress guard`)
        expect({
          key: `cursor`,
          previous: guard === `accepted` ? undefined : `missing predecessor`,
          guard: true,
        })
      }
      const work = commitSource().catch((error: unknown) => {
        if (guard !== `refused`) throw error
      })
      const reply = grammarReply
      if (!reply) return work
      pendingPeerWork.push(work)
      await Promise.race([reply.reached, work])
    },
    cancel: abort,
    rowSet: (key, value) => metadata.row.set(key, value),
    rowDelete: (key) => metadata.row.delete(key),
    insert: (_key, value, meta) =>
      sync.write({ type: `insert`, value: value as Row, ...rowMetadata(meta) }),
    update: (key, value, meta) => {
      if (sourceOperationRecording)
        sourceOperationInputs.push({
          kind: `issued source update`,
          value: structuredClone({
            key,
            value,
            baseRow: collection.base.get(key),
            ...rowMetadata(meta),
          }),
        })
      sync.write({ type: `update`, value: value as Row, ...rowMetadata(meta) })
    },
    delete: (key) => sync.write({ type: `delete`, key }),
    truncate: () => sync.truncate(),
    collectionSet: (key, value) => metadata.collection.set(key, value),
    collectionDelete: (key) => metadata.collection.delete(key),
    hold: (store, readHold, readFails, optimistic, recovery, reply) => {
      if (readFails || optimistic)
        throw new Error(
          `the shared receiving driver has no failing or optimistic read holds`,
        )
      if (recovery) {
        grammarRecovery = armRecovery(recovery)
        return
      }
      if (reply) {
        grammarReply = armReplyHold()
        return
      }
      if (store || readHold)
        throw new Error(`the SQLite seed/re-insert grammar uses core holds`)
      blocker = collection.insert({ id: 1000 + holdCount++, v: 0 })
    },
    release: releaseGrammarHold,
    peerTransaction,
    deliver: deliverPeerTx,
    recover: async (kind, authoredId) => {
      await quiesce()
      if (kind === `unknown`) await metadata.persistence!.hydrateBaseline()
      else {
        const lost = lostPeerTxs.get(authoredId!)
        const reconcile = coordinators[1]!.reconcileCommittedTx
        if (!lost || !reconcile)
          throw new Error(`peer transaction ${authoredId} cannot be reconciled`)
        droppedPeerTxId = undefined
        const count = notices.length
        const response = await reconcile.call(
          coordinators[1],
          storageId,
          lost.request,
          {
            latestRowVersion: lost.before.latestRowVersion,
            resetEpoch: lost.before.resetEpoch,
          },
        )
        if (response.ok) await awaitNotice(count, true, lost.request.txId)
      }
      await quiesce()
    },
    seed: (key, value, meta) =>
      clients[0]!.hydrate({
        collections: [
          {
            collectionId: id,
            rows: [
              {
                key,
                value: value as Row,
                metadata: meta as Record<string, unknown>,
              },
            ],
          },
        ],
      }),
    peer: async (key, notice, value, meta, _rewrites, deletes, gap) => {
      await quiesce()
      const before = notices.length
      const replayBefore = replayResponses.length
      const durableReplayBefore = durableReplays.length
      const peer = actions[1]!
      let releaseSnapshot: (() => void) | undefined
      if (gap === `snapshot-overtakes-metadata`) {
        if (notice !== `metadata` || durableRows.some((row) => row.key === key))
          throw new Error(`the queued metadata schedule needs an absent row`)
        let entered!: () => void
        const waiting = new Promise<void>((resolve) => {
          entered = resolve
        })
        const released = new Promise<void>((resolve) => {
          releaseSnapshot = resolve
        })
        releaseSnapshotForCleanup = releaseSnapshot
        beforeRecoveryScope = { entered, released }
        const rows = await adapters[1]!.loadSubset(target, {})
        peer.begin({ snapshot: true })
        for (const row of rows)
          peer.write({
            type: `insert`,
            value: row.value as Row,
            ...rowMetadata(row.metadata),
          })
        await peer.commit()
        await waiting
      }
      if (
        peerLeader !== undefined &&
        !coordinators[peerLeader]!.isLeader(storageId)
      )
        throw new Error(
          `The real coordinator did not keep the authored leader role`,
        )
      if (notice === `reload`) {
        const rows = await adapters[1]!.loadSubset(target, {})
        peer.begin({ snapshot: true })
        for (const row of rows)
          if (row.key !== key)
            peer.write({
              type: `insert`,
              value: row.value as Row,
              ...rowMetadata(row.metadata),
            })
      } else if (
        notice === `row` ||
        notice === `partial` ||
        notice === `rowUpdate` ||
        notice === `metadata` ||
        notice === `metadata-delete` ||
        notice === `delete`
      )
        peer.begin()
      else
        throw new Error(
          `unsupported peer notice in the native metadata driver: ${notice}`,
        )
      if (notice === `metadata`) peer.metadata!.row.set(key, meta)
      else if (notice === `metadata-delete`) peer.metadata!.row.delete(key)
      else if (notice === `delete`) peer.write({ type: `delete`, key })
      // A named row update writes no metadata (D5/D11).
      else if (notice === `rowUpdate`)
        peer.write({ type: `update`, value: value as Row })
      // A deleting reload's snapshot omits the key, which deletes its row.
      else if (notice !== `reload` || !deletes)
        peer.write({
          type: notice === `partial` ? `update` : `insert`,
          value: value as Row,
          ...rowMetadata(meta),
        })
      const metadataBeforeGap = metadata.row.get(key)
      dropNextPeerNotice = Boolean(gap) && gap !== `snapshot-overtakes-metadata`
      await peer.commit()
      if (!lastPeerTxId)
        throw new Error(`the peer issued no durable transaction`)
      const authoredId = lastPeerTxId
      await awaitNotice(before, notice === `reload`, authoredId)
      const first = notices
        .slice(before)
        .find(({ txId }) => txId === authoredId)!
      if (releaseSnapshot) {
        const hold = queuedMetadataHold
        if (hold) {
          hold.entered()
          await hold.gate
        }
        // The actual notice has reached the receiver while its older reload
        // owns the apply turn. The later atomic read must include this write.
        const snapshot = await adapters[1]!.loadResumeSnapshot(target)
        if (
          snapshot.rows.some((row) => row.key === key) ||
          snapshot.latestRowVersion < first.latestRowVersion
        )
          throw new Error(
            `the authored absent-row snapshot did not cover its actual metadata notice`,
          )
        requiredMetadataSnapshot = {
          key,
          version: snapshot.latestRowVersion,
          txId: authoredId,
          noticeVersion: first.latestRowVersion,
        }
        queuedMetadataSnapshotObserved = false
        releaseSnapshot()
      }
      await quiesce()
      if (releaseSnapshot) {
        if (!queuedMetadataSnapshotObserved)
          throw new Error(
            `the receiver did not read the overtaken metadata version`,
          )
        requiredMetadataSnapshot = undefined
        releaseSnapshotForCleanup = undefined
      }
      if (notice === `partial`) {
        const patch = first.requiresFullReload
          ? undefined
          : first.changedRows.find((row) => row.key === key)?.value
        if (!patch || !isDeepStrictEqual(patch, value))
          throw new Error(
            `the real notice omitted the authored partial update: ${JSON.stringify({ patch, value })}`,
          )
        console.info(
          `SQLITE_METADATA_PARTIAL ${JSON.stringify({ key, txId: authoredId, wireFields: Object.keys(patch).sort() })}`,
        )
      }
      if (gap && gap !== `snapshot-overtakes-metadata`) {
        if (!droppedNotices.has(authoredId))
          throw new Error(
            `the native receiver did not encounter the notice gate`,
          )
        if (!isDeepStrictEqual(metadata.row.get(key), metadataBeforeGap))
          throw new Error(`the receiver applied the peer write before delivery`)
        if (gap === `before-same-key-replacement`) {
          if (notice === `row`) {
            if (collection.base.has(key))
              throw new Error(`the receiver published the withheld peer row`)
            stagedPeerInsertId = authoredId
          }
          return
        }
        const other = key === 1 ? 2 : 1
        peer.begin()
        peer.metadata!.row.set(
          other,
          gap === `unchanged-marker`
            ? durableRows.find((row) => row.key === other)?.metadata
            : meta,
        )
        await peer.commit()
        const exposingId = lastPeerTxId
        if (!exposingId || exposingId === authoredId)
          throw new Error(`the real peer issued no second durable transaction`)
        await awaitNotice(before, false, exposingId)
        await quiesce()
        const hasOrderedWrites = (ids: Array<string> | null) => {
          const missed = ids?.indexOf(authoredId) ?? -1
          if (!ids || missed === -1 || ids.indexOf(exposingId) <= missed)
            return false
          if (stagedPeerInsertId === undefined) return true
          const inserted = ids.indexOf(stagedPeerInsertId)
          return inserted >= 0 && inserted < missed
        }
        const available = durableReplays.slice(durableReplayBefore)
        const received = replayResponses.slice(replayBefore)
        if (!available.some(hasOrderedWrites))
          throw new Error(`SQLite did not supply the ordered durable writes`)
        if (!received.some(hasOrderedWrites))
          throw new Error(
            `no coordinator replay supplied the ordered named writes`,
          )
        if (
          notice === `metadata` &&
          !durableRows.some((row) => row.key === key) &&
          !replayMetadata.some(
            (effect) =>
              effect.txId === authoredId &&
              effect.key === key &&
              isDeepStrictEqual(effect.value, meta),
          )
        )
          throw new Error(
            `the complete journal omitted the absent key's named metadata value`,
          )
        receivingPremises.push({
          kind: `complete metadata journal`,
          authoredId,
          exposingId,
          durable: available,
          received,
        })
        console.info(
          `SQLITE_METADATA_GAP ${JSON.stringify({ missed: authoredId, next: exposingId, durable: available, received })}`,
        )
      }
      console.info(
        `SQLITE_METADATA_NOTICE ${JSON.stringify({ lane: productionPath.name, notice, gap: gap === true, peerIsLeader: coordinators[1]!.isLeader(storageId), received: notices.length - before })}`,
      )
    },
    observe: observeSource,
    storedRows: () => ({
      ...Object.fromEntries(durableRows.map((row) => [row.key, row.value])),
      ...Object.fromEntries(
        [1, 2].map((key) => [
          key,
          read(durableRows.find((row) => row.key === key)?.value),
        ]),
      ),
    }),
    storedRowMetadata: () => ({
      ...Object.fromEntries(
        durableRows.map((row) => [row.key, read(row.metadata)]),
      ),
      ...Object.fromEntries(
        [1, 2].map((key) => [
          key,
          read(durableRows.find((row) => row.key === key)?.metadata),
        ]),
      ),
    }),
    // A held recovery has not read storage yet; its input is taken after
    // `release` completes that read.
    takeRecoveryInputs: () =>
      grammarRecovery
        ? []
        : [...recorder.take(), ...namedJournalInputs.splice(0)],
    // Work waits behind an armed recovery hold by design; flushing there
    // would wait for that hold. `release` drains it.
    flush: () => (grammarHeld() ? Promise.resolve() : quiesce()),
    settle: async () => {
      await releaseGrammarHold()
      await release()
      while (depth) abort()
      await quiesce()
      await Promise.all(receipts)
      await quiesce()
      if (peerLeader !== undefined && durableRows.every((row) => row.key !== 2))
        diagnosticJournal = await adapters[0]!.pullSince(target, 0)
      return rejections
    },
    cleanup: async () => {
      sourceReplyHold?.writerGate.resolve()
      sourceReplyHold?.gate.resolve()
      sourceReplyHold = undefined
      withheldMetadata?.deliver?.()
      withheldMetadata = undefined
      queuedMetadataHold?.release()
      releaseSnapshotForCleanup?.()
      heldRecovery?.release()
      heldRecovery = undefined
      await withOracleCleanup(async () => {
        await release()
        while (depth) abort()
        await Promise.all(receipts)
        if (productionPath.onDemand)
          for (const [index, current] of collections.entries())
            current._sync.unloadSubset(demands[index]!)
        await quiesce()
      }, [
        async () => {
          if (peerLeader !== undefined) coordinators[1 - peerLeader]!.dispose()
          const results = await Promise.allSettled(
            collections.map(async (current, index) => {
              await current.cleanup()
              setupProbe?.released(`collection ${index}`)
            }),
          )
          const failures = results.flatMap((result) =>
            result.status === `rejected` ? [result.reason] : [],
          )
          if (failures.length)
            throw new AggregateError(
              failures,
              `Metadata Collections failed to close`,
            )
        },
        () => stopNotices(),
        ...coordinators.map((coordinator, index) => () => {
          coordinator.dispose()
          setupProbe?.released(`coordinator ${index}`)
        }),
        async () => {
          if (!seedClaim) return
          await adapters[0]!.releaseCacheGenerationClaim(seedClaim.claimId)
          setupProbe?.released(`seed claim`)
        },
        async () => {
          await dispose()
          setupProbe?.released(`driver`)
        },
        async () => {
          await host.close()
          setupProbe?.released(`database`)
        },
      ])
    },
  }
}
