/** Production recording only. Value expectations remain in SessionModel. */
import {
  DbClient,
  SyncTransactionAbortedError,
  collectionOptions,
} from '@tanstack/db'
import {
  PersistedCollectionDurabilityError,
  persistedCollectionOptions,
} from '../src'
import {
  absentMarker,
  cachedMetadata,
  cachedRow,
  sessionCollectionKeys,
} from '../../db/tests/sync-metadata-session-oracle'
import { captureMetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import {
  lineageFreshSeed,
  lineageHead,
  lineageSourcePayload,
  lineageToken,
} from './sync-metadata-cache-lineage-oracle'
import type { Collection, SyncConfig } from '@tanstack/db'
import type {
  PersistedCacheGenerationClaim,
  PersistedCollectionCoordinator,
  PersistedStorageTarget,
  PersistedTx,
  PersistenceAdapter,
} from '../src'
import type { MetadataDiagnosticError } from '../../db/tests/sync-metadata-diagnostics'
import type {
  LineageSourceProjection,
  MetadataLineageHistory,
} from './sync-metadata-cache-lineage-oracle'

type Row = { id: number; v: unknown; [key: string]: unknown }
type Source = Parameters<SyncConfig<Row, number>[`sync`]>[0]
type Adapter = PersistenceAdapter &
  Required<
    Pick<
      PersistenceAdapter,
      | `claimCacheGeneration`
      | `rotateCacheGeneration`
      | `renewCacheGenerationClaim`
      | `releaseCacheGenerationClaim`
    >
  >
type Snapshot = Awaited<ReturnType<PersistenceAdapter[`loadResumeSnapshot`]>>
export type MetadataLineageHost = {
  adapters: readonly [Adapter, Adapter]
  createCoordinator: (
    adapter: Adapter,
    role: 0 | 1,
    dbName: string,
  ) => PersistedCollectionCoordinator & { dispose: () => void }
  setNow: (now: number) => void | Promise<void>
  query: (
    sql: string,
    params?: ReadonlyArray<unknown>,
  ) => Promise<ReadonlyArray<Record<string, unknown>>>
  close: () => void | Promise<void>
}
export type LineageRead = { role: string; target: PersistedStorageTarget } & (
  | { kind: `fulfilled`; snapshot: Snapshot }
  | { kind: `rejected`; error: MetadataDiagnosticError }
)
export type MetadataLineageCut = {
  name: string
  now: number
  requestCount: number
  applicationCount: number
  requestStates: Array<`pending` | `applied` | `rejected`>
  applicationStates: Array<`pending` | `fulfilled` | `rejected`>
  callbacks: Array<MetadataLineageResult[`callbacks`][number]>
  /** Durable authority observed before the diagnostic snapshot reads. */
  claimsAtCut?: ReadonlyArray<Record<string, unknown>>
  source?: LineageSourceProjection
  status: string
  coreRun: number
  callbackIndex: number
  receiver?: PersistedStorageTarget
  roles: Record<string, PersistedCacheGenerationClaim>
  reads: Array<LineageRead>
  catalogue?: {
    generations?: ReadonlyArray<Record<string, unknown>>
    claims?: ReadonlyArray<Record<string, unknown>>
    committed?: ReadonlyArray<Record<string, unknown>>
  }
  receipt?: {
    state: `pending` | `applied` | `rejected`
    error?: MetadataDiagnosticError
    isDurabilityError?: boolean
    isCancellation?: boolean
  }
}
export type MetadataLineageResult = {
  cuts: Array<MetadataLineageCut>
  requests: Array<{
    tx: PersistedTx
    collectionId: string
    callbackIndex: number
    coreRun: number
    admittingTarget?: PersistedStorageTarget
    receiptState: `pending` | `applied` | `rejected`
    leaderRoles?: ReadonlyArray<boolean>
    peerBindings?: ReadonlyArray<PersistedStorageTarget>
  }>
  callbacks: Array<{
    coreRun: number
    cleanup: boolean
    target?: PersistedStorageTarget
  }>
  applications: Array<{
    adapter: number
    target: PersistedStorageTarget
    tx: PersistedTx
    state: `pending` | `fulfilled` | `rejected`
    leaderRoles?: ReadonlyArray<boolean>
    peerBindings?: ReadonlyArray<PersistedStorageTarget>
  }>
  operations: Array<{
    method: string
    target: PersistedStorageTarget
    coreRun: number
    callbackIndex: number
  }>
  lateAttempts: Array<{
    checkpoint: string
    callbackIndex: number
    source: LineageSourceProjection
    status: string
    outcome: `applied` | `rejected`
    error?: MetadataDiagnosticError
  }>
  initialLeadership?: ReadonlyArray<boolean>
  collision?: { source: PersistedTx; head: Snapshot }
  diagnostics: Array<{ checkpoint: string; error: MetadataDiagnosticError }>
  cleanupErrors: Array<MetadataDiagnosticError>
  completed: boolean
  replacementRoutes?: Array<{
    phase: `private` | `head`
    target: PersistedStorageTarget
    coreRun: number
    callbackIndex: number
    leaderRoles: ReadonlyArray<boolean>
    peerBindings: ReadonlyArray<PersistedStorageTarget>
  }>
  providerRegistrations?: Array<{
    collectionId: string
    coreRun: number
    callbackIndex: number
    forwarded: boolean
  }>
  renewals: Array<{
    adapter: number
    storageCollectionId: string
    claimId: string
    atNow: number
    expiresAtMs?: number
  }>
  expiry?: {
    role: `S0` | `R0`
    claimId: string
    storageCollectionId: string
    expiresAtMs: number
    renewedFromExpiresAtMs?: number
    beforeNow: number
    now: number
    before: ReadonlyArray<Record<string, unknown>>
  }
  terminalAdmission?: {
    before: number
    after: number
    publicRow?: unknown
    publicReadError?: MetadataDiagnosticError
  }
}
const managed = (
  claim: PersistedCacheGenerationClaim,
): PersistedStorageTarget => ({
  kind: `managed`,
  storageCollectionId: claim.storageCollectionId,
  claimId: claim.claimId,
})
const gate = <T>() => {
  let resolve!: (value: T) => void
  return {
    promise: new Promise<T>((done) => {
      resolve = done
    }),
    resolve: (value: T) => resolve(value),
  }
}
async function premise<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`unreached cache-lineage premise: ${label}`)),
          10_000,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Each claim role retains its own target. In particular, diagnostic reads do
 * not replace an expired R0 target with S0 or P0. Source callback handles are
 * captured separately; a replacement callback is not a new core sync run.
 * The optional forwarded history keeps the peer's origin binding while that
 * peer leads replacement storage. Provider wiring is controlled in this host;
 * writes still cross the actual coordinator and adapter receiving boundary.
 */
export async function recordMetadataCacheLineage(
  h: MetadataLineageHistory,
  createHost: () => Promise<MetadataLineageHost>,
): Promise<MetadataLineageResult> {
  const result: MetadataLineageResult = {
    cuts: [],
    requests: [],
    callbacks: [],
    applications: [],
    operations: [],
    lateAttempts: [],
    diagnostics: [],
    cleanupErrors: [],
    completed: false,
    renewals: [],
    replacementRoutes: [],
    providerRegistrations: [],
  }
  const cleanup: Array<() => unknown> = []
  const outstanding: Array<Promise<unknown>> = []
  let releaseHeld: (() => void) | undefined
  let closeCollection: (() => Promise<unknown>) | undefined
  let checkpoint = `lineage host setup`
  try {
    const host = await createHost()
    cleanup.unshift(() => host.close())
    const [setup, receiver] = host.adapters
    const id = `metadata-items`
    const dbName = `lineage-${Math.random().toString(36).slice(2)}`
    const roles: Record<string, PersistedCacheGenerationClaim> = {}
    let currentTarget: PersistedStorageTarget | undefined
    const receiverCollection: { collection?: Collection<Row, number> } = {}
    const sources: Array<Source> = []
    const observedCoordinators: Array<PersistedCollectionCoordinator> = []
    const peerBindings = new Map<string, PersistedStorageTarget>()
    const replacementPhases = new Map<string, `private` | `head`>()
    const providerReady = new Map<string, ReturnType<typeof gate<void>>>()
    const leaderRoles = (storageId: string) =>
      observedCoordinators.map((coordinator) => coordinator.isLeader(storageId))
    const bindingSnapshot = () =>
      [...peerBindings.values()].map((target) => structuredClone(target))
    let entered = gate<void>()
    const targetObserved = (method: string, target: PersistedStorageTarget) => {
      result.operations.push({
        method,
        target: structuredClone(target),
        coreRun:
          receiverCollection.collection?._sync.getSyncRunGeneration() ?? -1,
        callbackIndex: sources.length - 1,
      })
    }
    const load = receiver.loadResumeSnapshot.bind(receiver)
    receiver.loadResumeSnapshot = (...args) => {
      targetObserved(`resume snapshot`, args[0])
      return load(...args)
    }
    const observeApply =
      (
        index: number,
        apply: PersistenceAdapter[`applyCommittedTx`],
      ): PersistenceAdapter[`applyCommittedTx`] =>
      async (...args) => {
        targetObserved(`adapter ${index} apply committed transaction`, args[0])
        const entry: MetadataLineageResult[`applications`][number] = {
          adapter: index,
          target: structuredClone(args[0]),
          tx: structuredClone(args[1]),
          state: `pending`,
          leaderRoles: leaderRoles(
            args[0].kind === `managed`
              ? args[0].storageCollectionId
              : args[0].collectionId,
          ),
          peerBindings: bindingSnapshot(),
        }
        result.applications.push(entry)
        try {
          await apply(...args)
          entry.state = `fulfilled`
        } catch (error) {
          entry.state = `rejected`
          throw error
        }
      }
    const observeRenew =
      (
        index: number,
        renew: NonNullable<PersistenceAdapter[`renewCacheGenerationClaim`]>,
      ): NonNullable<PersistenceAdapter[`renewCacheGenerationClaim`]> =>
      async (storageCollectionId, claimId) => {
        const atNow = receiver.getCacheGenerationNow?.() ?? Date.now()
        const expiresAtMs = await renew(storageCollectionId, claimId)
        result.renewals.push({
          adapter: index,
          storageCollectionId,
          claimId,
          atNow,
          expiresAtMs,
        })
        if (expiresAtMs !== undefined)
          for (const value of Object.values(roles)) {
            if (
              value.claimId === claimId &&
              value.storageCollectionId === storageCollectionId
            )
              value.expiresAtMs = expiresAtMs
          }
        return expiresAtMs
      }
    for (const [index, adapter] of host.adapters.entries()) {
      adapter.renewCacheGenerationClaim = observeRenew(
        index,
        adapter.renewCacheGenerationClaim.bind(adapter),
      )
      adapter.applyCommittedTx = observeApply(
        index,
        adapter.applyCommittedTx.bind(adapter),
      )
      // Scheduled source writes use the adapter supplied to the task. Merely
      // observing the public adapter misses those actual SQLite/IPC calls.
      const scoped = (current: PersistenceAdapter) => ({
        ...current,
        ...(current.renewCacheGenerationClaim && {
          renewCacheGenerationClaim: observeRenew(
            index,
            current.renewCacheGenerationClaim.bind(current),
          ),
        }),
        applyCommittedTx: observeApply(
          index,
          current.applyCommittedTx.bind(current),
        ),
      })
      const hydrateScope = adapter.runInHydrationScope?.bind(adapter)
      if (hydrateScope)
        adapter.runInHydrationScope = (task) =>
          hydrateScope((current) => task(scoped(current)))
      const regular = adapter.runInRegularScope
      if (regular) {
        const run = regular.bind(adapter)
        adapter.runInRegularScope = Object.assign(
          <T>(task: (current: PersistenceAdapter) => Promise<T>) =>
            run<T>((current) => task(scoped(current))),
          { afterQueuedWork: () => regular.afterQueuedWork() },
        )
      }
    }
    if (!receiver.runInHydrationScope)
      throw new Error(`lineage host lacks hydration scope`)
    const hydrate = receiver.runInHydrationScope.bind(receiver)
    receiver.runInHydrationScope = (task) =>
      hydrate((adapter) =>
        task({
          ...adapter,
          loadResumeSnapshot: (...args) => {
            targetObserved(`hydration resume snapshot`, args[0])
            return adapter.loadResumeSnapshot(...args)
          },
          loadSubset: (...args) => {
            targetObserved(`hydration subset`, args[0])
            return adapter.loadSubset(...args)
          },
          ...(adapter.loadSubsetsSnapshot && {
            loadSubsetsSnapshot: (
              ...args: Parameters<
                NonNullable<typeof adapter.loadSubsetsSnapshot>
              >
            ) => {
              targetObserved(`hydration atomic subsets`, args[0])
              return adapter.loadSubsetsSnapshot!(...args)
            },
          }),
        }),
      )
    const claim = receiver.claimCacheGeneration.bind(receiver)
    receiver.claimCacheGeneration = async (...args) => {
      const value = await claim(...args)
      if (h.remoteReplacement && roles.R0) {
        await prepareReplacement(value, `head`)
      }
      roles[roles.R0 ? `R${sources.length}` : `R0`] = structuredClone(value)
      currentTarget = managed(value)
      return value
    }
    const rotate = receiver.rotateCacheGeneration.bind(receiver)
    receiver.rotateCacheGeneration = async (...args) => {
      const value = await rotate(...args)
      if (h.remoteReplacement) {
        await prepareReplacement(value, `private`)
      }
      roles.private = structuredClone(value)
      currentTarget = managed(value)
      return value
    }
    await host.setNow(1_000)
    roles.S0 = await setup.claimCacheGeneration(id)
    cleanup.unshift(() => setup.releaseCacheGenerationClaim(roles.S0!.claimId))
    await setup.applyCommittedTx(managed(roles.S0), {
      txId: `lineage-seed`,
      term: 1,
      seq: 1,
      rowVersion: 1,
      cacheGenerationClaimId: roles.S0.claimId,
      mutations: [
        { type: `insert`, key: 1, value: structuredClone(cachedRow) },
      ],
      rowMetadataMutations: [
        { type: `set`, key: 1, value: structuredClone(cachedMetadata) },
      ],
      collectionMetadataMutations: [
        { type: `set`, key: `cursor`, value: lineageToken(h, `seed`) },
        { type: `set`, key: `gc:a`, value: { seed: h.value } },
      ],
    })
    roles.P0 = await setup.claimCacheGeneration(id)
    cleanup.unshift(() => setup.releaseCacheGenerationClaim(roles.P0!.claimId))
    const coordinators = [
      host.createCoordinator(receiver, 0, dbName),
      host.createCoordinator(setup, 1, dbName),
    ] as const
    observedCoordinators.push(...coordinators)
    for (const coordinator of coordinators)
      cleanup.unshift(() => coordinator.dispose())
    const peer = coordinators[1]
    const bindPeer = (authority: PersistedCacheGenerationClaim) => {
      if (!peer.setAdapterForCollection) {
        if (h.remoteReplacement)
          throw new Error(`replacement peer lacks adapter registration`)
        return
      }
      peer.setAdapterForCollection(
        authority.storageCollectionId,
        setup,
        authority.claimId,
      )
      peerBindings.set(authority.storageCollectionId, managed(authority))
    }
    bindPeer(roles.P0)
    const replacementSubscriptions = new Set<string>()
    async function prepareReplacement(
      authority: PersistedCacheGenerationClaim,
      phase?: `private` | `head`,
    ) {
      bindPeer(authority)
      if (phase) replacementPhases.set(authority.storageCollectionId, phase)
      if (!replacementSubscriptions.has(authority.storageCollectionId)) {
        replacementSubscriptions.add(authority.storageCollectionId)
        providerReady.set(authority.storageCollectionId, gate<void>())
        cleanup.unshift(peer.subscribe(authority.storageCollectionId, () => {}))
      }
      await premise(
        peer.ensureLeadership(authority.storageCollectionId),
        `replacement peer leadership`,
      )
    }
    if (h.remoteReplacement) {
      const register = coordinators[0].registerRemoteSubsetOwner.bind(
        coordinators[0],
      )
      coordinators[0].registerRemoteSubsetOwner = (collectionId, owner) => {
        const stopOriginal = register(collectionId, owner)
        let stopForwarded: (() => void) | undefined
        try {
          // Both coordinators live in this controlled receiving host. The
          // replacement leader uses the exact owner and storage ID production
          // registered; no independent provider supplies rows or settlement.
          if (replacementSubscriptions.has(collectionId)) {
            stopForwarded = peer.registerRemoteSubsetOwner(collectionId, owner)
            providerReady.get(collectionId)!.resolve()
          }
        } catch (error) {
          try {
            stopOriginal()
          } catch (cleanupError) {
            throw new AggregateError(
              [error, cleanupError],
              `replacement provider registration and cleanup failed`,
              { cause: error },
            )
          }
          throw error
        }
        result.providerRegistrations!.push({
          collectionId,
          coreRun:
            receiverCollection.collection?._sync.getSyncRunGeneration() ?? -1,
          callbackIndex: sources.length - 1,
          forwarded: stopForwarded !== undefined,
        })
        let stopped = false
        const stop = () => {
          if (stopped) return
          stopped = true
          const failures: Array<unknown> = []
          for (const release of [stopOriginal, stopForwarded]) {
            try {
              release?.()
            } catch (error) {
              failures.push(error)
            }
          }
          if (failures.length === 1) throw failures[0]
          if (failures.length > 1)
            throw new AggregateError(
              failures,
              `replacement provider registrations failed to close`,
              { cause: failures[0] },
            )
        }
        cleanup.unshift(stop)
        return stop
      }
    }
    const waitForReplacementProvider = async () => {
      if (!h.remoteReplacement) return
      const ready =
        currentTarget?.kind === `managed` &&
        providerReady.get(currentTarget.storageCollectionId)
      if (!ready)
        throw new Error(
          `replacement source has no prepared provider registration`,
        )
      await premise(ready.promise, `actual replacement provider registration`)
    }
    let peerStarted = false
    const startPeer = async (elect = true) => {
      if (peerStarted) return
      peerStarted = true
      cleanup.unshift(peer.subscribe(roles.P0!.storageCollectionId, () => {}))
      // This finite provider supplies no new rows. The requested cached rows
      // already exist; the receiving wrapper performs its own durable restore.
      const owner = Object.assign(() => Promise.resolve(), {
        unloadSubset: () => {},
        onError: (error: unknown) =>
          result.diagnostics.push({
            checkpoint: `peer subset owner`,
            error: captureMetadataDiagnosticError(error),
          }),
      })
      cleanup.unshift(
        peer.registerRemoteSubsetOwner(roles.P0!.storageCollectionId, owner),
      )
      if (elect)
        await premise(
          peer.ensureLeadership(roles.P0!.storageCollectionId),
          `peer leadership`,
        )
    }
    if (h.role === 1) await startPeer()
    await host.setNow(101_000)
    const client = new DbClient()
    const collection = client.collection(
      collectionOptions(
        persistedCollectionOptions<Row, number>({
          id,
          getKey: (row) => row.id,
          syncMode: `on-demand`,
          sync: {
            rowUpdateMode: h.fullRows ? `full` : `partial`,
            sync: (source) => {
              const index = sources.length
              sources.push(source)
              result.callbacks.push({
                coreRun:
                  receiverCollection.collection?._sync.getSyncRunGeneration() ??
                  -1,
                cleanup: false,
                target: structuredClone(currentTarget),
              })
              const phase =
                currentTarget?.kind === `managed` &&
                replacementPhases.get(currentTarget.storageCollectionId)
              if (phase && currentTarget?.kind === `managed`) {
                result.replacementRoutes!.push({
                  phase,
                  target: structuredClone(currentTarget),
                  coreRun: result.callbacks[index]!.coreRun,
                  callbackIndex: index,
                  leaderRoles: leaderRoles(currentTarget.storageCollectionId),
                  peerBindings: bindingSnapshot(),
                })
              }
              source.markReady()
              entered.resolve()
              return {
                loadSubset: () => true,
                cleanup: () => {
                  result.callbacks[index]!.cleanup = true
                },
              }
            },
          },
          persistence: { adapter: receiver, coordinator: coordinators[0] },
        }),
      ),
    )
    receiverCollection.collection = collection
    // The current Collection releases through the live peer/coordinator. Keep
    // those collaborators available until its final cleanup settles.
    closeCollection = () => collection.cleanup()
    collection.startSyncImmediate()
    await premise(entered.promise, `first source callback`)
    await premise(
      Promise.resolve(collection._sync.loadSubset({ limit: 10 })),
      `initial demand`,
    )
    if (!roles.R0 || !currentTarget || roles.R0.expiresAtMs === undefined)
      throw new Error(`receiver supplied no actual expiring cache claim`)
    if (h.role === 0) {
      await premise(
        coordinators[0].ensureLeadership(roles.R0.storageCollectionId),
        `receiver leadership`,
      )
      // A live passive peer must not ask to replace the elected receiver.
      await startPeer(false)
    }
    result.initialLeadership = coordinators.map((coordinator) =>
      coordinator.isLeader(roles.R0!.storageCollectionId),
    )
    const sourceProjection = (): LineageSourceProjection => {
      const source = sources.at(-1)!
      const metadata = source.metadata!
      const encode = (value: unknown) =>
        value === undefined ? absentMarker : structuredClone(value)
      const list = metadata.collection
        .list()
        .map(
          ({ key, value }) =>
            [key, structuredClone(value)] as [string, unknown],
        )
        .sort(([a], [b]) => a.localeCompare(b))
      return {
        base: {
          ...Object.fromEntries(collection.base),
          ...Object.fromEntries(
            [1, 2].map((key) => [key, encode(collection.base.get(key))]),
          ),
        },
        rowMetadata: Object.fromEntries(
          [1, 2].map((key) => [key, encode(metadata.row.get(key))]),
        ),
        collection: Object.fromEntries(
          sessionCollectionKeys.map((key) => [
            key,
            encode(metadata.collection.get(key)),
          ]),
        ),
        list,
        prefixList: metadata.collection
          .list(`gc:`)
          .map(
            ({ key, value }) =>
              [key, structuredClone(value)] as [string, unknown],
          )
          .sort(([a], [b]) => a.localeCompare(b)),
      }
    }
    const record = async (
      name: string,
      receipt?: MetadataLineageCut[`receipt`],
    ) => {
      checkpoint = name
      const cut: MetadataLineageCut = {
        name,
        now: receiver.getCacheGenerationNow?.() ?? Date.now(),
        requestCount: result.requests.length,
        applicationCount: result.applications.length,
        requestStates: result.requests.map((request) => request.receiptState),
        applicationStates: result.applications.map(
          (application) => application.state,
        ),
        callbacks: structuredClone(result.callbacks),
        ...(collection.status === `crashed`
          ? {}
          : { source: sourceProjection() }),
        status: collection.status,
        coreRun: collection._sync.getSyncRunGeneration(),
        callbackIndex: sources.length - 1,
        receiver: structuredClone(currentTarget),
        roles: structuredClone(roles),
        reads: [],
        ...(receipt ? { receipt: structuredClone(receipt) } : {}),
      }
      // Freeze the public cut before diagnostic reads can fail or admit work.
      result.cuts.push(cut)
      const targets: Array<[string, PersistedStorageTarget]> = Object.entries(
        cut.roles,
      ).map(([role, value]) => [role, managed(value)])
      targets.push([`receiver`, structuredClone(cut.receiver!)])
      cut.claimsAtCut = await host.query(
        `SELECT * FROM cache_generation_claim ORDER BY claim_id`,
      )
      for (const [role, target] of targets) {
        try {
          cut.reads.push({
            role,
            target,
            kind: `fulfilled`,
            snapshot: structuredClone(await setup.loadResumeSnapshot(target)),
          })
        } catch (error) {
          cut.reads.push({
            role,
            target,
            kind: `rejected`,
            error: captureMetadataDiagnosticError(error),
          })
        }
      }
      cut.catalogue = {}
      cut.catalogue.generations = await host.query(
        `SELECT * FROM cache_generation ORDER BY generation`,
      )
      cut.catalogue.claims = await host.query(
        `SELECT * FROM cache_generation_claim ORDER BY claim_id`,
      )
      cut.catalogue.committed = await host.query(
        `SELECT * FROM applied_tx ORDER BY collection_id, row_version`,
      )
      return cut
    }
    await record(`receiver restored`)
    await host.setNow(201_000)
    const peerExpiry = await setup.renewCacheGenerationClaim(
      roles.P0.storageCollectionId,
      roles.P0.claimId,
    )
    if (peerExpiry === undefined) throw new Error(`peer claim could not renew`)
    roles.P0.expiresAtMs = peerExpiry
    if (h.profile !== `same-storage-restart`) {
      roles.W0 = await setup.claimCacheGeneration(id)
      roles.W1 = await setup.rotateCacheGeneration(id, roles.W0.claimId)
      cleanup.unshift(() =>
        setup.releaseCacheGenerationClaim(roles.W1!.claimId),
      )
    }
    const head = lineageHead(h)
    const writeHead = async (
      position: { term: number; seq: number; rowVersion: number },
      txId: string,
    ) => {
      await setup.applyCommittedTx(managed(roles.W1!), {
        ...position,
        txId,
        truncate: true,
        cacheGenerationClaimId: roles.W1!.claimId,
        mutations: [{ type: `insert`, key: 1, value: head.row }],
        rowMetadataMutations: [{ type: `set`, key: 1, value: head.metadata }],
        collectionMetadataMutations: [
          { type: `set`, key: `cursor`, value: head.token },
          { type: `set`, key: `gc:a`, value: head.document },
        ],
      })
    }
    if (roles.W1)
      await writeHead({ term: 1, seq: 1, rowVersion: 1 }, `lineage-head`)
    await record(
      roles.W1
        ? `head retired receiver storage`
        : `receiver storage remains current`,
    )
    // Choose expiry from actual current durable authority, including a legal
    // renewal. Keep the peer/head alive without changing their data. These
    // reads choose a test input; they compute no expected metadata value.
    const expire = async (role: `S0` | `R0`) => {
      const authority = roles[role]!
      const exact = async () => {
        const rows = await host.query(
          `SELECT * FROM cache_generation_claim WHERE claim_id = ?`,
          [authority.claimId],
        )
        const row = rows[0]
        const now = receiver.getCacheGenerationNow?.() ?? Date.now()
        if (
          rows.length !== 1 ||
          !row ||
          row.physical_id !== authority.storageCollectionId ||
          typeof row.expires_at_ms !== `number` ||
          row.expires_at_ms <= now
        )
          throw new Error(
            `expiry construction lacks a live exact ${role} claim`,
          )
        return row.expires_at_ms
      }
      let renewedFromExpiresAtMs: number | undefined
      if (role === `R0` && h.renewBeforeExpiry) {
        renewedFromExpiresAtMs = await exact()
        const clock = receiver.getCacheGenerationNow?.() ?? Date.now()
        await host.setNow(Math.min(clock + 2, renewedFromExpiresAtMs - 1))
        const renewed = await receiver.renewCacheGenerationClaim(
          authority.storageCollectionId,
          authority.claimId,
        )
        if (renewed === undefined || renewed <= renewedFromExpiresAtMs)
          throw new Error(
            `receiver did not extend its live deadline before expiry construction`,
          )
      }
      const expiresAtMs = await exact()
      const beforeClock = receiver.getCacheGenerationNow?.() ?? Date.now()
      authority.expiresAtMs = expiresAtMs
      await host.setNow(Math.min(beforeClock + 2, expiresAtMs - 1))
      for (const survivor of [roles.P0, roles.W1]) {
        if (!survivor) continue
        const renewed = await setup.renewCacheGenerationClaim(
          survivor.storageCollectionId,
          survivor.claimId,
        )
        if (
          renewed === undefined ||
          renewed <= expiresAtMs + (h.expiryOffset ?? 1)
        )
          throw new Error(`expiry construction could not keep peer/head alive`)
      }
      const before = await host.query(
        `SELECT * FROM cache_generation_claim ORDER BY claim_id`,
      )
      const now = expiresAtMs + (h.expiryOffset ?? 1)
      if (
        role === `S0` &&
        !before.some(
          (row) =>
            row.claim_id === roles.R0!.claimId &&
            typeof row.expires_at_ms === `number` &&
            row.expires_at_ms > now,
        )
      )
        throw new Error(
          `setup-only expiry construction could not keep the receiver alive`,
        )
      result.expiry = {
        role,
        claimId: authority.claimId,
        storageCollectionId: authority.storageCollectionId,
        expiresAtMs,
        ...(renewedFromExpiresAtMs === undefined
          ? {}
          : { renewedFromExpiresAtMs }),
        beforeNow: receiver.getCacheGenerationNow?.() ?? Date.now(),
        now,
        before: structuredClone(before),
      }
      await host.setNow(now)
    }
    if (h.profile === `expired-setup`) {
      await expire(`S0`)
      await record(`claim expired`)
    }
    if (h.profile === `expired-receiver-demand`) {
      await expire(`R0`)
      await record(`claim expired`)
      entered = gate<void>()
      if (h.remoteReplacement) {
        const demand = Promise.resolve(
          collection._sync.loadSubset({ limit: 11 }),
        )
        outstanding.push(demand)
        void demand.catch(() => undefined)
        await premise(entered.promise, `replacement source callback`)
        await waitForReplacementProvider()
        await premise(demand, `expired receiver private recovery`)
      } else {
        await premise(
          Promise.resolve(collection._sync.loadSubset({ limit: 11 })),
          `expired receiver private recovery`,
        )
        await premise(entered.promise, `replacement source callback`)
      }
      await record(`receiver recovered privately`)
    }
    let admitting:
      | {
          callbackIndex: number
          coreRun: number
          target?: PersistedStorageTarget
        }
      | undefined
    const invoke = async (source: Source, body: () => void) => {
      const requestStart = result.requests.length
      const callbackIndex = sources.indexOf(source)
      const callback = result.callbacks[callbackIndex]!
      admitting = {
        callbackIndex,
        coreRun: callback.coreRun,
        target: structuredClone(callback.target),
      }
      let state: `applied` | `rejected` = `rejected`
      try {
        source.begin()
        body()
        const receipt = await source.commit()
        state = `applied`
        return receipt
      } finally {
        for (const request of result.requests.slice(requestStart))
          request.receiptState = state
        admitting = undefined
      }
    }
    const progress = (
      source: Source,
      next: string,
      previous: string | undefined,
    ) => {
      const resume = source.metadata?.persistence?.resumeSnapshot
      source.metadata!.collection.set(`cursor`, next)
      // This law judges metadata and admitting claims on every host. Prefix
      // certification is optional in the public persistence capability. Use
      // it when supplied; the IPC route does not advertise that capability.
      resume?.expectSourceProgress?.({ key: `cursor`, previous, guard: false })
    }
    const recordSourceReceipt = async (
      name: string,
      work: Promise<unknown>,
    ) => {
      const receipt: NonNullable<MetadataLineageCut[`receipt`]> = {
        state: `pending`,
      }
      const settled = work.then(
        () => {
          receipt.state = `applied`
        },
        (error: unknown) => {
          receipt.state = `rejected`
          receipt.error = captureMetadataDiagnosticError(error)
          receipt.isDurabilityError =
            error instanceof PersistedCollectionDurabilityError
          receipt.isCancellation = error instanceof SyncTransactionAbortedError
        },
      )
      outstanding.push(settled)
      await premise(settled, `${name} receipt`)
      await record(name, receipt)
      return receipt.state === `applied`
    }
    let previous: string | undefined = lineageToken(h, `seed`)
    if (h.profile === `expired-receiver-demand`) {
      previous = lineageToken(h, `private-prefix`)
      const source = sources.at(-1)!
      if (
        !(await recordSourceReceipt(
          `private source prefix`,
          invoke(source, () => {
            source.write({
              type: `insert`,
              value: { id: 1, v: { privatePrefix: h.value } },
            })
            source.metadata!.collection.set(`gc:a`, { privatePrefix: h.value })
            progress(source, previous!, undefined)
          }),
        ))
      )
        return result
    }
    const request = coordinators[0].requestApplyCommittedTx.bind(
      coordinators[0],
    )
    const holding = gate<{ tx: PersistedTx; collectionId: string }>()
    const release = gate<void>()
    let holdNext = true
    releaseHeld = () => release.resolve()
    coordinators[0].requestApplyCommittedTx = async (
      collectionId,
      tx,
      adapter,
    ) => {
      result.requests.push({
        collectionId,
        tx: structuredClone(tx),
        callbackIndex: admitting?.callbackIndex ?? -1,
        coreRun: admitting?.coreRun ?? -1,
        admittingTarget: structuredClone(admitting?.target),
        receiptState: `pending`,
        leaderRoles: leaderRoles(collectionId),
        peerBindings: bindingSnapshot(),
      })
      if (holdNext) {
        holdNext = false
        holding.resolve({ collectionId, tx: structuredClone(tx) })
        await release.promise
      }
      return request(collectionId, tx, adapter)
    }
    const writeSource = (source: Source, stage: number) =>
      invoke(source, () => {
        const payload = lineageSourcePayload(h, stage)
        if (stage === 0) source.write({ type: `insert`, value: payload.row })
        if (h.metadata === `set`) source.metadata!.row.set(1, payload.metadata)
        else source.metadata!.row.delete(1)
        source.metadata!.collection.set(`gc:a`, payload.document)
        progress(source, payload.token, previous)
      })
    if (h.profile === `expired-receiver-write`) entered = gate<void>()
    const receipt: NonNullable<MetadataLineageCut[`receipt`]> = {
      state: `pending`,
    }
    const sourceWrite = writeSource(sources.at(-1)!, 0).then(
      () => {
        receipt.state = `applied`
      },
      (error: unknown) => {
        receipt.state = `rejected`
        receipt.error = captureMetadataDiagnosticError(error)
        receipt.isDurabilityError =
          error instanceof PersistedCollectionDurabilityError
        receipt.isCancellation = error instanceof SyncTransactionAbortedError
      },
    )
    outstanding.push(sourceWrite)
    const held = await premise(
      holding.promise,
      `actual source coordinator request`,
    )
    if (roles.W1) {
      await writeHead(
        {
          term: held.tx.term,
          seq: held.tx.seq,
          rowVersion: held.tx.rowVersion,
        },
        `lineage-colliding-head`,
      )
      result.collision = {
        source: held.tx,
        head: structuredClone(
          await setup.loadResumeSnapshot(managed(roles.W1)),
        ),
      }
    }
    await record(
      roles.W1
        ? `source held against colliding head position`
        : `source held on current storage`,
      receipt,
    )
    if (h.profile === `expired-receiver-write`) await expire(`R0`)
    release.resolve()
    await premise(sourceWrite, `original source receipt`)
    const late = async (old: Source) => {
      const outcome = await premise(
        Promise.resolve()
          .then(() =>
            invoke(old, () => {
              old.write({
                type: `insert`,
                value: { id: 1, v: { obsolete: h.value } },
              })
              old.metadata!.row.set(1, { obsolete: h.value })
              old.metadata!.collection.set(
                `cursor`,
                lineageToken(h, `obsolete`),
              )
            }),
          )
          .then(
            () => ({ outcome: `applied` as const }),
            (error: unknown) => ({
              outcome: `rejected` as const,
              error: captureMetadataDiagnosticError(error),
            }),
          ),
        `obsolete callback settlement`,
      )
      result.lateAttempts.push({
        checkpoint,
        callbackIndex: sources.indexOf(old),
        source: sourceProjection(),
        status: collection.status,
        ...outcome,
      })
    }
    if (h.profile === `expired-receiver-write`) {
      if (receipt.isCancellation && collection.status !== `crashed`) {
        // A source that stayed deferred may abandon the old receipt and start
        // private recovery. Never transplant its old transaction into G2.
        if (sources.length < 2)
          await premise(entered.promise, `abandoned source replacement`)
      }
      await record(`source settled after expiry`, receipt)
      if (collection.status === `crashed`) {
        const refused: NonNullable<MetadataLineageCut[`receipt`]> = {
          state: `pending`,
        }
        const before = result.applications.length
        await invoke(sources.at(-1)!, () => {
          sources.at(-1)!.write({
            type: `insert`,
            value: { id: 3, v: { newAfterTerminal: h.value } },
          })
        }).then(
          () => {
            refused.state = `applied`
          },
          (error: unknown) => {
            refused.state = `rejected`
            refused.error = captureMetadataDiagnosticError(error)
            refused.isDurabilityError =
              error instanceof PersistedCollectionDurabilityError
          },
        )
        result.terminalAdmission = { before, after: result.applications.length }
        try {
          result.terminalAdmission.publicRow =
            collection.base.get(3) ?? absentMarker
        } catch (error) {
          result.terminalAdmission.publicReadError =
            captureMetadataDiagnosticError(error)
        }
        await record(`new source refused after terminal failure`, refused)
      } else if (receipt.isCancellation) {
        await late(sources[0]!)
        previous = undefined
        const fresh: NonNullable<MetadataLineageCut[`receipt`]> = {
          state: `pending`,
        }
        await writeSource(sources.at(-1)!, 0).then(
          () => {
            fresh.state = `applied`
          },
          (error: unknown) => {
            fresh.state = `rejected`
            fresh.error = captureMetadataDiagnosticError(error)
          },
        )
        await record(`fresh source admitted after abandonment`, fresh)
      }
      result.completed = true
      return result
    }
    await record(`source committed`, receipt)
    previous = lineageToken(h, `source-0`)
    for (let stage = 1; stage < h.repeats; stage++) {
      await premise(writeSource(sources.at(-1)!, stage), `metadata successor`)
      previous = lineageToken(h, `source-${stage}`)
      await record(`metadata successor ${stage}`)
    }
    for (let update = 0; update < h.updates; update++) {
      const source = sources.at(-1)!
      await premise(
        invoke(source, () => {
          source.write({
            type: `update`,
            value: { id: 1, v: { later: h.value, update } },
          })
          progress(source, lineageToken(h, `update-${update}`), previous)
        }),
        `metadata-free update`,
      )
      previous = lineageToken(h, `update-${update}`)
      await record(`metadata-free update ${update}`)
    }
    const source = sources.at(-1)!
    await premise(
      invoke(source, () => {
        source.write({
          type: `insert`,
          value: { id: 2, v: { recreated: h.value } },
        })
        progress(source, lineageToken(h, `recreated`), previous)
      }),
      `missing-row recreation`,
    )
    await record(`missing row recreated`)
    if (h.profile === `expired-receiver-demand`) {
      await late(sources[0]!)
      await record(`obsolete callback ignored`)
    }
    const retired = [...sources]
    if (h.remoteReplacement) {
      if (!roles.W1)
        throw new Error(`replacement head route has no live head claim`)
      // Elect the peer while the old run still uses its own generation. The
      // restart claim will replace this head binding before its callback runs.
      await prepareReplacement(roles.W1)
    }
    await premise(collection.cleanup(), `Collection cleanup`)
    entered = gate<void>()
    collection.startSyncImmediate()
    await premise(entered.promise, `new core sync run callback`)
    if (h.remoteReplacement) await waitForReplacementProvider()
    await premise(
      Promise.resolve(collection._sync.loadSubset({ limit: 12 })),
      `restarted demand`,
    )
    await record(`Collection restarted`)
    for (const old of retired) await late(old)
    await record(`old callbacks ignored after restart`)
    const seed = lineageFreshSeed(h)
    client.hydrate({
      collections: [
        {
          collectionId: id,
          rows: [{ key: 1, value: seed.row, metadata: seed.metadata }],
        },
      ],
    })
    await record(`fresh run accepts hydration seed`)
    // A new callback reads the new storage's token. Never reuse the old
    // callback's remembered progress as authority for this fresh write.
    previous = sources.at(-1)!.metadata!.collection.get(`cursor`) as
      string | undefined
    if (
      !(await recordSourceReceipt(
        `fresh source supersedes hydration`,
        writeSource(sources.at(-1)!, 0),
      ))
    )
      return result
    client.hydrate({
      collections: [
        {
          collectionId: id,
          rows: [
            {
              key: 1,
              value: { ...seed.row, v: { lateHydration: h.value } },
              metadata: { lateHydration: h.value },
            },
          ],
        },
      ],
    })
    await record(`source authority rejects later hydration`)
    result.completed = true
  } catch (error) {
    result.diagnostics.push({
      checkpoint,
      error: captureMetadataDiagnosticError(error),
    })
  } finally {
    releaseHeld?.()
    for (const pending of outstanding) {
      try {
        await premise(pending, `outstanding source cleanup`)
      } catch (error) {
        result.cleanupErrors.push(captureMetadataDiagnosticError(error))
      }
    }
    if (closeCollection) {
      try {
        await premise(closeCollection(), `final Collection cleanup`)
      } catch (error) {
        result.cleanupErrors.push(captureMetadataDiagnosticError(error))
      }
    }
    for (const dispose of cleanup) {
      try {
        await dispose()
      } catch (error) {
        result.cleanupErrors.push(captureMetadataDiagnosticError(error))
      }
    }
  }
  return result
}
