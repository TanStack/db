// @vitest-environment node
/**
 * Node SQLite recorder for the restart, read-hold, buffered-recovery and
 * fresh-restore owners. The shared receiving driver
 * (sync-metadata-session-receiving-driver.ts) serves the Node, OPFS and
 * Electron session owners; this recorder keeps the Node-only controls those
 * owners need: a file database, held subset reads, held and dropped source
 * notices, direct peer commits and a fresh Collection on the same file.
 *
 * The sync metadata session oracle's seed/re-insert/reload law crosses real
 * SQLite and coordinator boundaries here. The law, model, legal histories,
 * and comparison are imported from sync-metadata-session-oracle.ts. This
 * driver supplies two persisted Collections, two production coordinators over
 * Node's BroadcastChannel and Web Locks (the test-only exclusive-lock
 * polyfill on Node 22), and one node:sqlite database. Each
 * Collection has its own adapter; their shared physical database supplies the
 * shared scheduler premise.
 *
 * A peer's named notice comes from its real source commit. For a full reload,
 * that source takes a durable snapshot, changes the requested row, and commits
 * a snapshot transaction. This preserves every other durable row and causes
 * production to announce requiresFullReload. The receiver records the actual
 * notice and waits for SQL/message quiescence before the shared comparison.
 * Neither this driver nor the peer invents an expected metadata value.
 *
 * Limits: one process, one SQLite database, two Collections of one ID, no
 * transport loss or leadership turnover, and core holds only. This is a real
 * SQLite/coordinator receiving witness, not a Chromium OPFS or Electron claim.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { threadId } from 'node:worker_threads'
import { DbClient, collectionOptions, whenSyncAccepted } from '@tanstack/db'
import { BrowserCollectionCoordinator } from '../../browser-db-sqlite-persistence/src/browser-coordinator'
import {
  absentMarker,
  cachedMetadata,
  cachedRow,
  persistedReadSeedGrammar,
  runSessionHistory,
  sessionCollectionKeys,
} from '../../db/tests/sync-metadata-session-oracle'
import {
  SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY,
  SQLiteCorePersistenceAdapter,
  eagerStorageTarget,
  managedStorageTarget,
  persistedCollectionOptions,
} from '../src'
import { createMetadataSQLiteDriver } from './sync-metadata-sqlite-driver'
import { createRecoveryRecorder } from './sync-metadata-recovery-recorder'
import type {
  RecoveryDriver,
  RecoveryPhase,
} from '../../db/tests/sync-metadata-recovery-oracle'
import type { LoadSubsetOptions, SyncConfig } from '@tanstack/db'
import type {
  HydrationPersistenceAdapter,
  PersistedMutationEnvelope,
  PersistedTx,
} from '../src'
import type {
  ReceiptState,
  SessionAction,
  SessionGrammar,
} from '../../db/tests/sync-metadata-session-oracle'

type Row = { id: number; v: unknown }
type Actions = Parameters<SyncConfig<Row, number>[`sync`]>[0]
const collectionId = `metadata-items`
let run = 0

export class PersistedOperationFailed extends Error {}

type PeerCommit = Pick<
  PersistedTx,
  `mutations` | `rowMetadataMutations` | `collectionMetadataMutations`
>
type PeerReplay = Awaited<ReturnType<BrowserCollectionCoordinator[`pullSince`]>>

type RestartableRecoveryDriver = RecoveryDriver & {
  restartSource: () => Promise<void>
  reloadSource: () => Promise<void>
  restoreDemand: (options?: LoadSubsetOptions) => Promise<void>
  retireDemand: () => void
  subscribeRows: (notify: () => void) => () => void
  restoredRow: () => unknown
  replayedDroppedNotice: () => boolean
  holdNextSourceNotice: () => () => number
  sourceCommitIds: () => ReadonlyArray<string>
  writeThroughPeerLocalMutations: (
    mutations: Array<PersistedMutationEnvelope>,
  ) => Promise<{
    notice: PersistedTx[`rowMetadataMutations`]
    replay: PersistedTx[`rowMetadataMutations`]
  }>
  writeThroughPeerCoordinator: (
    writes: PeerCommit,
    dropNotice?: boolean,
  ) => Promise<PersistedTx[`rowMetadataMutations`]>
  submitPeerCommit: (
    writes: PeerCommit,
    dropNotice?: boolean,
  ) => Promise<number>
  peerNoticePosition: (
    rowVersion: number,
  ) => { term: number; seq: number } | undefined
  replyNextPullWithCurrentPrefix: (fromRowVersion: number) => Promise<void>
}

/**
 * Supplies the shared model with two SQLite-backed Collections and real
 * coordinator traffic. Each authored action drains its correlated recovery
 * before comparison; returned recovery inputs contain no expected metadata.
 */
export async function createSQLiteRecoveryDriver(
  productionPath: SessionGrammar,
  options: {
    databasePath?: string
    preloadDemand?: boolean
    beforeMetadataTraceRead?: (scoped: boolean) => void
    beforeHydrationScope?: () => Promise<void>
    afterHydrationScope?: (error?: unknown) => void
    beforePullSince?: () => void | Promise<void>
    observePullSince?: (response: PeerReplay) => void
    beforeRowKeyLookup?: (row: Row) => void
    sourceCommitController?: () => AbortController | null
    onReceiptRejection?: (error: unknown) => void
    onReceiptApplied?: () => void
    onHeldSubsetReadFailure?: () => void
    recordRecoveryInputs?: boolean
    includeReplayDetails?: boolean
  } = {},
): Promise<RestartableRecoveryDriver> {
  const preloadDemand = options.preloadDemand !== false
  const database = new DatabaseSync(options.databasePath ?? `:memory:`)
  const { driver, drained, dispose } = createMetadataSQLiteDriver(database)
  Object.defineProperty(driver, SQLITE_DRIVER_SHARED_LOGICAL_SCHEDULING_KEY, {
    value: {},
  })
  const adapters = [
    new SQLiteCorePersistenceAdapter({ driver }),
    new SQLiteCorePersistenceAdapter({ driver }),
  ]
  const id = collectionId
  const seedClaim = productionPath.onDemand
    ? await adapters[0]!.claimCacheGeneration(id)
    : undefined
  const target = seedClaim
    ? managedStorageTarget(seedClaim.storageCollectionId, seedClaim.claimId)
    : eagerStorageTarget(id)
  const storageId = seedClaim?.storageCollectionId ?? id
  try {
    await adapters[0]!.applyCommittedTx(target, {
      txId: `cached`,
      term: 1,
      seq: 1,
      rowVersion: 1,
      cacheGenerationClaimId: seedClaim?.claimId,
      mutations: [{ type: `insert`, key: 1, value: cachedRow }],
      rowMetadataMutations: [{ type: `set`, key: 1, value: cachedMetadata }],
    })
  } catch (cause) {
    await dispose()
    database.close()
    throw new PersistedOperationFailed(`the initial cache commit failed`, {
      cause,
    })
  }
  // Vitest workers share a PID and can receive each other's broadcasts.
  const dbName = `sync-metadata-receiving-${process.pid}-${threadId}-${run++}`
  const coordinators = adapters.map(
    (adapter) => new BrowserCollectionCoordinator({ dbName, adapter }),
  )
  // Observe the transport's replay information, not the wrapper's decision or a
  // metadata mismatch. Without replay details this response cannot distinguish
  // earlier cached writes from this run's writes; D15 governs that information
  // gap. The model derives its effect solely from its own durable storage.
  const recorder = createRecoveryRecorder()
  let heldRecovery:
    | {
        phase: RecoveryPhase
        entered: () => void
        gate: Promise<void>
        release: () => void
      }
    | undefined
  const recoveryEvents: Array<RecoveryPhase> = []
  const boundary = async (phase: RecoveryPhase) => {
    recoveryEvents.push(phase)
    if (heldRecovery?.phase === phase) {
      heldRecovery.entered()
      await heldRecovery.gate
    }
  }
  const pullSince = coordinators[0]!.pullSince.bind(coordinators[0])
  const replayedPeerTransactions: Array<string> = []
  let receivedWithoutNotice: string | undefined
  let certifiedPrefix: PeerReplay | undefined
  coordinators[0]!.pullSince = async (...args) => {
    await options.beforePullSince?.()
    const prefix = certifiedPrefix
    certifiedPrefix = undefined
    let response = prefix ?? (await pullSince(...args))
    if (
      options.includeReplayDetails &&
      receivedWithoutNotice !== undefined &&
      response.ok &&
      !response.requiresFullReload
    ) {
      // The browser coordinator returns keys. Supply SQLite's real deltas to
      // exercise the optional detailed-response path of the receiving wrapper.
      const stored = await adapters[0]!.pullSince(target, args[1])
      if (
        !stored.requiresFullReload &&
        stored.latestRowVersion === response.latestRowVersion
      )
        response = { ...response, deltas: stored.deltas }
    }
    options.observePullSince?.(response)
    if (response.ok && (response.requiresFullReload || !response.deltas)) {
      if (options.recordRecoveryInputs !== false)
        recorder.delivered({
          type: `unknown-storage-observation`,
          fromRowVersion: args[1],
          latestRowVersion: response.latestRowVersion,
        })
      await boundary(`response`)
    } else if (response.ok && response.deltas) {
      replayedPeerTransactions.push(
        ...response.deltas.map((delta) => delta.txId),
      )
    }
    return response
  }
  let readHoldGate:
    | {
        entered: () => void
        gate: Promise<void>
        release: () => void
        fails: boolean
      }
    | undefined
  let reading: Promise<unknown> | undefined
  let readCommits: Array<AbortController> = []
  const metadataTrace: Array<Record<string, unknown>> = [
    { 1: cachedMetadata, 2: absentMarker },
  ]
  const metadataTraceErrors: Array<unknown> = []
  const scopedMetadataReaders = new WeakMap<
    HydrationPersistenceAdapter,
    HydrationPersistenceAdapter[`loadSubset`]
  >()
  const recordSQLiteMetadata = async (scoped?: HydrationPersistenceAdapter) => {
    options.beforeMetadataTraceRead?.(scoped !== undefined)
    const read = scoped
      ? scopedMetadataReaders.get(scoped)
      : adapters[0]!.loadSubset.bind(adapters[0])
    if (!read) throw new Error(`the SQLite scope has no metadata trace reader`)
    const rows = await read(target, {})
    metadataTrace.push(
      Object.fromEntries(
        [1, 2].map((key) => {
          const meta = rows.find((row) => row.key === key)?.metadata
          return [key, meta === undefined ? absentMarker : meta]
        }),
      ),
    )
  }
  const hydrate = adapters[0]!.runInHydrationScope.bind(adapters[0])
  const runHydrate: typeof hydrate = (task) =>
    hydrate(async (adapter) =>
      recorder.hydrate(async (read) => {
        const recovery = recorder.pendingCount() > 0
        const scoped: HydrationPersistenceAdapter = {
          ...adapter,
          loadSubset: async (...args) => {
            if (readHoldGate) {
              const current = readHoldGate
              readHoldGate = undefined
              current.entered()
              await current.gate
              if (current.fails) {
                options.onHeldSubsetReadFailure?.()
                throw new Error(`simulated local loadSubset failure`)
              }
            }
            if (recovery) await boundary(`read`)
            const rows = await adapter.loadSubset(...args)
            read()
            // Hold the captured rows before the wrapper receives and applies
            // them, while the SQLite hydration scope still owns admission.
            if (recovery) await boundary(`application`)
            return rows
          },
          // A reload with no active subset validates through the resume
          // snapshot, so that read is a storage read too.
          loadResumeSnapshot: async (...args) => {
            if (recovery) await boundary(`read`)
            const snapshot = await adapter.loadResumeSnapshot(...args)
            read()
            if (recovery) await boundary(`application`)
            return snapshot
          },
          // A native atomic reload reads demand and retained keys in one
          // SQLite snapshot; it is the same storage read.
          ...(adapter.loadSubsetsSnapshot && {
            loadSubsetsSnapshot: async (...args) => {
              if (recovery) await boundary(`read`)
              const snapshot = await adapter.loadSubsetsSnapshot!(...args)
              read()
              if (recovery) await boundary(`application`)
              return snapshot
            },
          }),
        }
        // Keep the same SQLite scope for observations of buffered commits,
        // while reserving the fixture gates for production reads.
        scopedMetadataReaders.set(scoped, adapter.loadSubset.bind(adapter))
        return task(scoped)
      }),
    )
  adapters[0]!.runInHydrationScope =
    options.beforeHydrationScope || options.afterHydrationScope
      ? async (task) => {
          await options.beforeHydrationScope?.()
          let failure: unknown
          try {
            return await runHydrate(task)
          } catch (error) {
            failure = error
            throw error
          } finally {
            options.afterHydrationScope?.(failure)
          }
        }
      : runHydrate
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
  const sourceTransactions: Array<{ txId: string; reload: boolean }> = []
  const sourceApply = coordinators[0]!.requestApplyCommittedTx.bind(
    coordinators[0],
  )
  coordinators[0]!.requestApplyCommittedTx = async (...args) => {
    sourceTransactions.push({
      txId: args[1].txId,
      reload: args[1].truncate === true,
    })
    const result = await sourceApply(...args)
    if (productionPath.readHold && result.ok) {
      try {
        await recordSQLiteMetadata(args[2])
      } catch (error) {
        // The observation can fail after SQLite has committed.
        metadataTraceErrors.push(error)
      }
    }
    return result
  }
  let peerSubmitted: (() => void) | undefined
  const peerApply = coordinators[1]!.requestApplyCommittedTx.bind(
    coordinators[1],
  )
  coordinators[1]!.requestApplyCommittedTx = (...args) => {
    lastPeerTxId = args[1].txId
    peerSubmitted?.()
    peerSubmitted = undefined
    return peerApply(...args)
  }
  const notices: Array<{
    reload: boolean
    txId: string
    rowVersion: number
    term: number
    seq: number
    rowMetadata: PersistedTx[`rowMetadataMutations`]
  }> = []
  const noticeWaiters = new Set<() => void>()
  const actions: Array<Actions> = []
  let durableRows: ReadonlyArray<{
    key: string | number
    value: unknown
    metadata?: unknown
  }> = []
  const stopNotices = coordinators[0]!.subscribe(storageId, (message) => {
    const payload = message.payload as {
      type: string
      txId: string
      requiresFullReload?: boolean
      latestRowVersion: number
      term: number
      seq: number
      rowMetadataMutations?: PersistedTx[`rowMetadataMutations`]
    }
    if (payload.type === `tx:committed`) {
      notices.push({
        reload: payload.requiresFullReload === true,
        txId: payload.txId,
        rowVersion: payload.latestRowVersion,
        term: payload.term,
        seq: payload.seq,
        rowMetadata: payload.rowMetadataMutations,
      })
      for (const wake of noticeWaiters) wake()
    }
  })
  let droppedTransaction: string | undefined
  const subscribeSource = coordinators[0]!.subscribe.bind(coordinators[0])
  type ReceiveNotice = Parameters<typeof subscribeSource>[1]
  let receiveCurrentNotice: ReceiveNotice | undefined
  let heldSourceNotice:
    | {
        sourceIndex: number
        captured?: {
          receive: ReceiveNotice
          message: Parameters<ReceiveNotice>[0]
          rowVersion: number
        }
      }
    | undefined
  coordinators[0]!.subscribe = (subscribedCollectionId, receive) => {
    receiveCurrentNotice = receive
    return subscribeSource(subscribedCollectionId, (message) => {
      const payload = message.payload as {
        type: string
        txId?: string
        latestRowVersion: number
      }
      if (
        heldSourceNotice &&
        payload.type === `tx:committed` &&
        payload.txId === sourceTransactions[heldSourceNotice.sourceIndex]?.txId
      ) {
        heldSourceNotice.captured = {
          receive,
          message,
          rowVersion: payload.latestRowVersion,
        }
        return
      }
      if (
        droppedTransaction !== undefined &&
        payload.type === `tx:committed` &&
        payload.txId === droppedTransaction
      ) {
        receivedWithoutNotice = droppedTransaction
        droppedTransaction = undefined
        return
      }
      receive(message)
    })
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
    position: string | number,
  ) =>
    new Promise<(typeof notices)[number]>((resolve, reject) => {
      const timer = setTimeout(() => {
        noticeWaiters.delete(check)
        reject(
          new Error(`the real coordinator did not deliver the expected notice`),
        )
      }, 5_000)
      const check = () => {
        const notice = notices
          .slice(after)
          .find(
            (entry) =>
              entry.reload === reload &&
              (typeof position === `string`
                ? entry.txId === position
                : entry.rowVersion === position),
          )
        if (!notice) return
        clearTimeout(timer)
        noticeWaiters.delete(check)
        resolve(notice)
      }
      noticeWaiters.add(check)
      check()
    })
  const readReplayRowMetadata = async (
    fromRowVersion: number,
    txId: string,
  ) => {
    const replay = await adapters[0]!
      .pullSince(target, fromRowVersion)
      .catch((cause: unknown) => {
        throw new PersistedOperationFailed(`the peer replay read failed`, {
          cause,
        })
      })
    if (replay.requiresFullReload) return undefined
    return replay.deltas.find((delta) => delta.txId === txId)
      ?.rowMetadataMutations
  }
  let resolveMutation: (() => void) | undefined
  const clients = [new DbClient(), new DbClient()]
  const collections = clients.map((client, index) =>
    client.collection(
      collectionOptions(
        persistedCollectionOptions<Row, number>({
          id,
          getKey: (row) => {
            options.beforeRowKeyLookup?.(row)
            return row.id
          },
          ...(productionPath.onDemand
            ? { syncMode: `on-demand` as const }
            : {}),
          sync: {
            rowUpdateMode: productionPath.fullRows ? `full` : `partial`,
            sync: (sync) => {
              actions[index] = sync
              sync.begin()
              sync.commit()
              sync.markReady()
              return productionPath.onDemand
                ? { loadSubset: () => true }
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
  // These direct source histories have no live query to start on-demand sync.
  // Start both sources before a follower can route its first demand to its peer.
  for (const current of collections) current.startSyncImmediate()
  if (!productionPath.onDemand)
    await Promise.all(collections.map((collection) => collection.preload()))
  const demands = collections.map(() => ({}))
  if (productionPath.onDemand && preloadDemand)
    await Promise.all(
      collections.map((collection, index) =>
        collection._sync.loadSubset(demands[index]!),
      ),
    )
  await quiesce()
  // A reload replaces the sync callbacks. Each authored action uses the
  // current run, and each tracked receipt still belongs to its own commit.
  const currentSource = () => actions[0]!
  const currentMetadata = () => currentSource().metadata!
  const collection = collections[0]!
  let nextDirectPeerTx = 0
  // A history can commit a later peer write during a receiver pull. Wait for
  // its notice without draining the receiver whose recovery is still held.
  const submitPeerCommit = async (writes: PeerCommit, dropNotice = false) => {
    const before = notices.length
    const txId = `direct-peer-write-${++nextDirectPeerTx}`
    if (dropNotice) droppedTransaction = txId
    const result = await coordinators[1]!
      .requestApplyCommittedTx(storageId, {
        txId,
        term: 1,
        seq: 1,
        rowVersion: 1,
        cacheGenerationClaimId: seedClaim?.claimId,
        ...writes,
      })
      .catch((cause: unknown) => {
        throw new PersistedOperationFailed(`the peer request threw`, {
          cause,
        })
      })
    if (!result.ok)
      throw new PersistedOperationFailed(
        `the peer coordinator rejected its write: ${result.code}`,
      )
    return awaitNotice(before, false, txId)
  }
  const receipts: Array<Promise<void>> = []
  const receiptStates: Array<ReceiptState> = []
  const rejections: Array<string> = []
  let depth = 0
  let holdCount = 0
  let blocker: ReturnType<typeof collection.insert> | undefined
  let activeReadRelease: (() => void) | undefined
  let readEnteredPromise: Promise<void> | undefined
  const bufferedAccepted: Array<Promise<unknown>> = []
  const release = async () => {
    activeReadRelease?.()
    activeReadRelease = undefined
    readHoldGate = undefined
    readEnteredPromise = undefined
    readCommits = []
    await reading
    reading = undefined
    await Promise.all(bufferedAccepted.splice(0))
    resolveMutation?.()
    resolveMutation = undefined
    await blocker?.when(`settled`)
    blocker = undefined
    if (!sourceStopped) await quiesce()
  }
  const abort = () => {
    const controller = new AbortController()
    controller.abort()
    const receipt = currentSource().commit(controller.signal)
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
  return {
    holdRecovery: (phase) => {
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
      heldRecovery = { phase, entered, gate, release: releaseRecovery }
      return {
        reached,
        release: () => {
          releaseRecovery()
          heldRecovery = undefined
        },
      }
    },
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
      await stopped
    },
    reloadSource: () => collection.reload(),
    restartSource: async () => {
      await collection.cleanup()
      recorder.discard()
      collection.startSyncImmediate()
    },
    restoreDemand: async (demand = demands[0]!) => {
      await collection._sync.loadSubset(demand)
    },
    retireDemand: () => collection._sync.unloadSubset(demands[0]!),
    replayedDroppedNotice: () =>
      receivedWithoutNotice !== undefined &&
      replayedPeerTransactions.includes(receivedWithoutNotice),
    sourceCommitIds: () => sourceTransactions.map(({ txId }) => txId),
    holdNextSourceNotice: () => {
      if (heldSourceNotice) throw new Error(`a source notice is already held`)
      heldSourceNotice = { sourceIndex: sourceTransactions.length }
      return () => {
        const captured = heldSourceNotice?.captured
        heldSourceNotice = undefined
        if (!captured || !receiveCurrentNotice)
          throw new Error(
            `the coordinator did not deliver the held source notice`,
          )
        if (receiveCurrentNotice === captured.receive)
          throw new Error(`the source did not replace its receiver`)
        receiveCurrentNotice(captured.message)
        return captured.rowVersion
      }
    },
    subscribeRows: (notify) => {
      const subscription = collection.subscribeChanges(notify, {
        includeInitialState: false,
      })
      return () => subscription.unsubscribe()
    },
    restoredRow: () =>
      clients[0]!
        .dehydrate()
        .collections.find((chunk) => chunk.collectionId === collectionId)
        ?.rows.find((row) => row.key === 1),
    writeThroughPeerLocalMutations: async (mutations) => {
      const before = notices.length
      const { latestRowVersion } = await adapters[0]!.loadResumeSnapshot(
        target,
        { includeRows: false },
      )
      const result = await coordinators[1]!.requestApplyLocalMutations(
        storageId,
        mutations,
        seedClaim?.claimId,
      )
      if (!result.ok)
        throw new PersistedOperationFailed(
          `the peer local mutations were rejected: ${result.code}`,
        )
      const notice = await awaitNotice(before, false, result.latestRowVersion)
      await quiesce()
      return {
        notice: notice.rowMetadata,
        replay: await readReplayRowMetadata(latestRowVersion, notice.txId),
      }
    },
    submitPeerCommit: async (writes, dropNotice) =>
      (await submitPeerCommit(writes, dropNotice)).rowVersion,
    peerNoticePosition: (rowVersion) =>
      notices.find((notice) => notice.rowVersion === rowVersion),
    // A coordinator may certify only a prefix. Keep its exact SQLite reply
    // from before the live trigger. The later read still uses current SQLite.
    replyNextPullWithCurrentPrefix: async (fromRowVersion) => {
      certifiedPrefix = await pullSince(
        storageId,
        fromRowVersion,
        undefined,
        seedClaim?.claimId,
      )
    },
    writeThroughPeerCoordinator: async (writes, dropNotice) => {
      const { latestRowVersion } = await adapters[0]!.loadResumeSnapshot(
        target,
        { includeRows: false },
      )
      const { txId } = await submitPeerCommit(writes, dropNotice)
      await quiesce().catch((cause: unknown) => {
        throw new PersistedOperationFailed(
          `the receiving source failed to settle`,
          {
            cause,
          },
        )
      })
      return readReplayRowMetadata(latestRowVersion, txId)
    },
    consumerCheckpoint: `final`,
    begin: () => {
      currentSource().begin()
      depth++
    },
    commit: async () => {
      const noticeStart = notices.length
      const transactionStart = sourceTransactions.length
      const index = receiptStates.length
      const controller = options.sourceCommitController
        ? options.sourceCommitController()
        : new AbortController()
      if (activeReadRelease && depth === 1 && controller)
        readCommits.push(controller)
      const receipt = currentSource().commit(controller?.signal)
      depth--
      receiptStates.push(receipt === true ? `applied` : `pending`)
      if (receipt === true) options.onReceiptApplied?.()
      else
        receipts.push(
          receipt.then(
            () => {
              receiptStates[index] = `applied`
              options.onReceiptApplied?.()
            },
            (error: unknown) => {
              options.onReceiptRejection?.(error)
              receiptStates[index] = `rejected`
            },
          ),
        )
      if (activeReadRelease) {
        bufferedAccepted.push(
          Promise.resolve(whenSyncAccepted(receipt)).catch(() => undefined),
        )
        return
      }
      // This bounded legal schedule completes the source's correlated notice
      // and any resulting recovery before the next authored action. In
      // particular, a peer write cannot enter the model ahead of a recovery
      // that actually read the pre-peer durable state. Core holds may keep the
      // applied receipt pending, so wait for acceptance rather than visibility.
      await whenSyncAccepted(receipt)
      for (const { txId, reload } of sourceTransactions.slice(transactionStart))
        await awaitNotice(noticeStart, reload, txId)
      await quiesce()
    },
    cancel: abort,
    abandon: () => readCommits.pop()!.abort(),
    rowSet: (key, value) => currentMetadata().row.set(key, value),
    rowDelete: (key) => currentMetadata().row.delete(key),
    insert: (_key, value, meta) =>
      currentSource().write({
        type: `insert`,
        value: value as Row,
        ...rowMetadata(meta),
      }),
    update: (_key, value, meta) =>
      currentSource().write({
        type: `update`,
        value: value as Row,
        ...rowMetadata(meta),
      }),
    delete: (key) => currentSource().write({ type: `delete`, key }),
    truncate: () => currentSource().truncate(),
    collectionSet: (key, value) => currentMetadata().collection.set(key, value),
    collectionDelete: (key) => currentMetadata().collection.delete(key),
    hold: (store, readHold, readFails, optimistic) => {
      if (store)
        throw new Error(`the SQLite session driver does not use store holds`)
      if (optimistic || !readHold) {
        blocker = collection.insert({ id: 1000 + holdCount++, v: 0 })
        if (optimistic && blocker.state !== `persisting`)
          throw new Error(`the optimistic insert did not enter persistence`)
      }
      if (readHold) {
        let entered!: () => void
        readEnteredPromise = new Promise<void>((resolve) => {
          entered = resolve
        })
        let open!: () => void
        const gate = new Promise<void>((resolve) => {
          open = resolve
        })
        readHoldGate = {
          entered,
          gate,
          release: open,
          fails: readFails === true,
        }
        activeReadRelease = open
        reading = Promise.resolve(
          collection._sync.loadSubset({ limit: 100 + holdCount++ }),
        ).catch(() => undefined)
      }
    },
    release,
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
    peer: async (key, notice, value, meta) => {
      await quiesce()
      const before = notices.length
      const peer = actions[1]!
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
        notice === `rowUpdate` ||
        notice === `metadata` ||
        notice === `delete`
      )
        peer.begin()
      else
        throw new Error(
          `unsupported peer notice in the native metadata driver: ${notice}`,
        )
      if (notice === `metadata`) peer.metadata!.row.set(key, meta)
      else if (notice === `delete`) peer.write({ type: `delete`, key })
      else if (notice === `rowUpdate`)
        peer.write({ type: `update`, value: value as Row })
      else
        peer.write({
          type: `insert`,
          value: value as Row,
          ...rowMetadata(meta),
        })
      await peer.commit()
      if (!lastPeerTxId)
        throw new Error(`the peer issued no durable transaction`)
      await awaitNotice(before, notice === `reload`, lastPeerTxId)
      await quiesce()
      if (
        !notices
          .slice(before)
          .some((entry) => entry.reload === (notice === `reload`))
      )
        throw new Error(
          `the real coordinator did not deliver the ${notice} notice`,
        )
      console.info(
        `SQLITE_METADATA_NOTICE ${JSON.stringify({ lane: productionPath.name, notice, received: notices.length - before })}`,
      )
    },
    observe: () => {
      // Restart installs new sync controls. Read the current source's metadata.
      const metadata = currentMetadata()
      return {
        rowMetadata: {
          1: read(metadata.row.get(1)),
          2: read(metadata.row.get(2)),
        },
        collection: Object.fromEntries(
          sessionCollectionKeys.map((key) => [
            key,
            read(metadata.collection.get(key)),
          ]),
        ),
        list: sorted(metadata.collection.list()),
        prefixList: sorted(metadata.collection.list(`gc:`)),
        base: {
          1: read(collection.base.get(1)),
          2: read(collection.base.get(2)),
        },
        receipts: [...receiptStates],
      }
    },
    storedRows: () =>
      Object.fromEntries(
        [1, 2].map((key) => [
          key,
          read(durableRows.find((row) => row.key === key)?.value),
        ]),
      ),
    storedRowMetadata: () =>
      Object.fromEntries(
        [1, 2].map((key) => [
          key,
          read(durableRows.find((row) => row.key === key)?.metadata),
        ]),
      ),
    storedMetadataTrace: productionPath.readHold
      ? () => {
          if (metadataTraceErrors.length > 0)
            throw new AggregateError(
              metadataTraceErrors,
              `failed to observe durable metadata after a SQLite commit`,
            )
          return metadataTrace
        }
      : undefined,
    takeRecoveryInputs: recorder.take,
    flush: async () => {
      if (readEnteredPromise) {
        const entered = readEnteredPromise
        readEnteredPromise = undefined
        await Promise.race([entered, reading ?? entered])
        if (readHoldGate)
          throw new Error(`held subset request settled before reaching storage`)
        return
      }
      if (activeReadRelease) return
      await quiesce()
    },
    settle: async () => {
      await release()
      while (depth) abort()
      await quiesce()
      await Promise.all(receipts)
      await quiesce()
      return rejections
    },
    cleanup: async () => {
      heldRecovery?.release()
      heldRecovery = undefined
      await release()
      while (depth) abort()
      await Promise.all(receipts)
      if (productionPath.onDemand && preloadDemand)
        for (const [index, current] of collections.entries())
          current._sync.unloadSubset(demands[index]!)
      await quiesce()
      await Promise.all(collections.map((current) => current.cleanup()))
      stopNotices()
      for (const coordinator of coordinators) coordinator.dispose()
      if (seedClaim)
        await adapters[0]!.releaseCacheGenerationClaim(seedClaim.claimId)
      await dispose()
      database.close()
    },
  }
}

export const restoreMetadataKey = `gc:a`

export type RestoredSessionValues = {
  row: unknown
  rowMetadata: unknown
  collectionMetadata: unknown
}

/**
 * The writer finishes its held read and buffered commit before a new
 * Collection asks for a subset on a separate connection. The next authored
 * commit starts after that public read, so the driver needs no internal
 * SQLite write hook or assumption about how the writer batches work.
 */
export async function runSQLiteSessionWithRestore(
  history: ReadonlyArray<SessionAction>,
  observe: (restored: RestoredSessionValues) => void,
) {
  const directory = await mkdtemp(join(tmpdir(), `tanstack-db-session-`))
  const databasePath = join(directory, `cache.sqlite`)
  try {
    return await runSessionHistory(
      persistedReadSeedGrammar,
      history,
      async () => {
        const driver = await createSQLiteRecoveryDriver(
          persistedReadSeedGrammar,
          {
            databasePath,
          },
        )
        const release = driver.release
        driver.release = async () => {
          await release()
          observe(await readFreshCollection(databasePath))
        }
        return driver
      },
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function readFreshCollection(
  databasePath: string,
): Promise<RestoredSessionValues> {
  const database = new DatabaseSync(databasePath)
  const { driver, dispose } = createMetadataSQLiteDriver(database)
  const client = new DbClient()
  let metadata: Actions[`metadata`]
  const collection = client.collection(
    collectionOptions(
      persistedCollectionOptions<Row, number>({
        id: collectionId,
        getKey: (row) => row.id,
        syncMode: `on-demand`,
        persistence: { adapter: new SQLiteCorePersistenceAdapter({ driver }) },
        sync: {
          sync: (actions) => {
            metadata = actions.metadata
            actions.begin()
            actions.commit()
            actions.markReady()
            // The new source supplies no rows. The subscription can only
            // receive row 1 from the cache that the writer just committed.
            return { loadSubset: () => true }
          },
        },
      }),
    ),
  )
  let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error(`the fresh Collection published no cached row`)),
        5_000,
      )
      subscription = collection.subscribeChanges(
        (changes) => {
          if (changes.some((change) => change.key === 1)) resolve()
        },
        { includeInitialState: true },
      )
    })
    const row = client
      .dehydrate()
      .collections.find((chunk) => chunk.collectionId === collectionId)
      ?.rows.find((entry) => entry.key === 1)
    return {
      row: row?.value ?? absentMarker,
      rowMetadata: row?.metadata ?? absentMarker,
      collectionMetadata:
        metadata?.collection.get(restoreMetadataKey) ?? absentMarker,
    }
  } finally {
    clearTimeout(timeout)
    subscription?.unsubscribe()
    try {
      await collection.cleanup()
    } finally {
      try {
        await dispose()
      } finally {
        database.close()
      }
    }
  }
}
