/**
 * Shared native-storage receiver for the atomic reload law. The host supplies
 * two real adapters/connections to one database. Coordinator delivery is
 * controlled here; the commits, snapshots, gap reply and reset epoch are real.
 * Browser and Electron hosts can run this loop without a test-runner import.
 */
import { IR, createCollection } from '@tanstack/db'
import { retainOracleCleanupObservation } from '../../db/tests/oracle-cleanup'
import { persistedCollectionOptions } from '../src'
import {
  ATOMIC_RELOAD_METADATA_KEY,
  atomicReloadRefusalMessage,
  atomicReloadRefusalState,
  atomicReloadRetirementState,
  atomicReloadRows,
  atomicReloadState,
} from './atomic-subset-reload-oracle'
import type { LoadSubsetOptions, SyncConfig } from '@tanstack/db'
import type {
  HydrationPersistenceAdapter,
  PersistedCacheGenerationClaim,
  PersistedCollectionCoordinator,
  PersistedStorageTarget,
  PersistenceAdapter,
  ProtocolEnvelope,
} from '../src'
import type {
  AtomicReloadHistory,
  AtomicReloadObservation,
  AtomicReloadResult,
  AtomicReloadRow,
} from './atomic-subset-reload-oracle'

export type AtomicReloadHost = {
  reader: HydrationPersistenceAdapter
  peer: Pick<
    PersistenceAdapter,
    | `applyCommittedTx`
    | `loadResumeSnapshot`
    | `claimCacheGeneration`
    | `releaseCacheGenerationClaim`
  >
  collectionId: string
  /** Perform a real native reset, leaving the reader's schema current. */
  reset?: (target: PersistedStorageTarget) => Promise<void>
  /** Harness observation only; neither callback changes the scheduled work. */
  observeHydration?: (hydration: Promise<unknown>) => void
  observeSourceCleanup?: (cleanup: () => Promise<void>) => void
}

type Controls = Parameters<SyncConfig<AtomicReloadRow, string>[`sync`]>[0]
const copyRow = (row: AtomicReloadRow): AtomicReloadRow => ({
  id: row.id,
  group: row.group,
  rank: row.rank,
  value: row.value,
})
const sortRows = (rows: Iterable<AtomicReloadRow>): Array<AtomicReloadRow> =>
  Array.from(rows, copyRow).sort((left, right) =>
    left.id.localeCompare(right.id),
  )

export async function runAtomicSubsetReload(
  history: AtomicReloadHistory,
  {
    reader,
    peer,
    collectionId,
    reset,
    observeHydration,
    observeSourceCleanup,
  }: AtomicReloadHost,
): Promise<AtomicReloadResult> {
  let receive: ((message: ProtocolEnvelope<unknown>) => void) | undefined
  const storage: { target: PersistedStorageTarget } = {
    target: { kind: `eager`, collectionId },
  }
  let peerClaim: PersistedCacheGenerationClaim | undefined
  let peerTarget: PersistedStorageTarget = storage.target
  let controls: Controls | undefined
  let gapWasFullReload = false
  let resetEpoch: number | undefined
  let armed = false
  let subsetReads = 0
  let intervention: AtomicReloadResult[`intervention`]
  let certificates: AtomicReloadResult[`certificates`]
  let peerCommitted = false
  const retiring = history.retirement === `cleanup-after-certificate`
  // One Error object, so the recorder can test identity in every host realm.
  const refusing = history.refusesRead === true
  const refusalError = new Error(atomicReloadRefusalMessage(history))
  let refused = false
  let refusal: AtomicReloadResult[`refusal`]
  const retirement: NonNullable<AtomicReloadResult[`retirement`]> = {
    afterCertificateHeld: false,
    cleanupStarted: false,
    changedCertificate: false,
    readsStartedAfterCleanup: [],
    hydrationSettled: false,
    cleanupSettled: false,
  }
  let positionSnapshots = 0
  let beforeCertificate:
    { latestRowVersion: number; resetEpoch: number } | undefined
  let reportHeldCertificate!: () => void
  const heldCertificate = new Promise<void>((resolve) => {
    reportHeldCertificate = resolve
  })
  let releaseAfterCertificate!: () => void
  const afterCertificateRelease = new Promise<void>((resolve) => {
    releaseAfterCertificate = resolve
  })
  let actualHydration: Promise<unknown> | undefined
  type HydrationOutcome =
    { kind: `fulfilled` } | { kind: `rejected`; error: unknown }
  let reportHydrationSettlement!: (outcome: HydrationOutcome) => void
  const hydrationSettlement = new Promise<HydrationOutcome>((resolve) => {
    reportHydrationSettlement = resolve
  })
  let retiringCleanup: Promise<void> | undefined
  const readStarted = (method: string) => {
    if (retirement.cleanupStarted)
      retirement.readsStartedAfterCleanup.push(method)
  }
  const observations: Array<AtomicReloadObservation> = []
  const folded = new Map<string, AtomicReloadRow>()
  const triggerSequence = history.route === `gap` ? 3 : 2
  const commit = async (
    revision: 0 | 1 | 2,
    truncate = false,
    rowVersion = revision + 1,
  ) => {
    const seq = revision === 0 ? 1 : triggerSequence + revision - 1
    await peer.applyCommittedTx(peerTarget, {
      txId: `atomic-reload-${revision}`,
      term: 1,
      seq,
      rowVersion,
      ...(truncate ? { truncate: true } : {}),
      mutations: atomicReloadRows(history, revision).map((row) => ({
        type: `insert` as const,
        key: row.id,
        value: row,
      })),
      collectionMetadataMutations: [
        {
          type: `set`,
          key: ATOMIC_RELOAD_METADATA_KEY,
          value: history.base + revision,
        },
      ],
    })
  }
  const intervene = async (after: NonNullable<typeof intervention>) => {
    if (!armed || intervention !== undefined) return
    intervention = after
    // Every intercepted method has RETURNED from its SQLite transaction.
    // Awaiting the peer here cannot deadlock a reader's open read transaction.
    const before = await peer.loadResumeSnapshot(peerTarget, {
      includeRows: false,
    })
    if (history.peerChange === `reset`) {
      if (!reset) throw new Error(`The native reset receiver is absent`)
      await reset(peerTarget)
    }
    // Reset can restart the durable row-version counter. Reuse the previous
    // number deliberately: a row-version-only certificate must see this ABA.
    await commit(
      2,
      false,
      history.peerChange === `reset` ? before.latestRowVersion : undefined,
    )
    const current = await peer.loadResumeSnapshot(peerTarget, {
      includeRows: false,
    })
    certificates = {
      before: {
        rowVersion: before.latestRowVersion,
        resetEpoch: before.resetEpoch,
      },
      after: {
        rowVersion: current.latestRowVersion,
        resetEpoch: current.resetEpoch,
      },
    }
    peerCommitted = true
  }
  // A refusing history replaces the peer commit at the same seam: the native
  // read has completed, and the scoped adapter throws instead of returning it.
  const interveneAt = async (after: `metadata` | `subset`) => {
    if (!refusing) return intervene(after)
    if (!armed || intervention !== undefined) return
    intervention = after
    refused = true
    throw refusalError
  }
  const instrument = (
    scoped: HydrationPersistenceAdapter,
  ): HydrationPersistenceAdapter => ({
    ...scoped,
    loadResumeSnapshot: async (
      ...args: Parameters<HydrationPersistenceAdapter[`loadResumeSnapshot`]>
    ) => {
      readStarted(`loadResumeSnapshot`)
      const snapshot = await scoped.loadResumeSnapshot(...args)
      if (armed && args[1]?.includeRows === false) {
        positionSnapshots++
        if (positionSnapshots === 1)
          beforeCertificate = {
            latestRowVersion: snapshot.latestRowVersion,
            resetEpoch: snapshot.resetEpoch,
          }
        if (retiring && !refusing && positionSnapshots === 2) {
          retirement.afterCertificateHeld = true
          retirement.changedCertificate =
            beforeCertificate !== undefined &&
            (beforeCertificate.latestRowVersion !== snapshot.latestRowVersion ||
              beforeCertificate.resetEpoch !== snapshot.resetEpoch)
          reportHeldCertificate()
          // The driver starts cleanup outside this held scope, then releases
          // this completed native read. It never awaits cleanup inside it.
          await afterCertificateRelease
        }
      }
      if (args[1]?.includeRows === false && history.cut === `metadata`)
        await interveneAt(`metadata`)
      return snapshot
    },
    ...(scoped.loadCollectionMetadata
      ? {
          loadCollectionMetadata: async (
            ...args: Parameters<
              NonNullable<HydrationPersistenceAdapter[`loadCollectionMetadata`]>
            >
          ) => {
            readStarted(`loadCollectionMetadata`)
            const metadata = await scoped.loadCollectionMetadata!(...args)
            if (history.cut === `metadata`) await interveneAt(`metadata`)
            return metadata
          },
        }
      : {}),
    loadSubset: async (
      ...args: Parameters<HydrationPersistenceAdapter[`loadSubset`]>
    ) => {
      readStarted(`loadSubset`)
      const rows = await scoped.loadSubset(...args)
      if (armed && ++subsetReads === 1 && history.cut === `subset`)
        await interveneAt(`subset`)
      return rows
    },
    ...(scoped.loadSubsetsSnapshot && !retiring && history.readMode === `atomic`
      ? {
          loadSubsetsSnapshot: async (
            ...args: Parameters<
              NonNullable<HydrationPersistenceAdapter[`loadSubsetsSnapshot`]>
            >
          ) => {
            readStarted(`loadSubsetsSnapshot`)
            const snapshot = await scoped.loadSubsetsSnapshot!(...args)
            // A single atomic read has no metadata/subset seam. The same
            // peer commit after that read must preserve its coherent result.
            await intervene(`atomic`)
            return snapshot
          },
        }
      : { loadSubsetsSnapshot: undefined }),
  })
  const originalScope = reader.runInHydrationScope
  const runInScope = originalScope?.bind(reader)
  reader.runInHydrationScope = (task) => {
    const hydration = runInScope
      ? runInScope((scoped) => task(instrument(scoped)))
      : task(instrument(reader))
    actualHydration = hydration
    // Only the armed reload can decide the hold. Startup scopes and unrelated
    // prior hydrations cannot settle this recorder's retirement wait.
    if (armed)
      void hydration.then(
        () => reportHydrationSettlement({ kind: `fulfilled` }),
        (error: unknown) =>
          reportHydrationSettlement({ kind: `rejected`, error }),
      )
    observeHydration?.(hydration)
    return hydration
  }

  const coordinator: PersistedCollectionCoordinator = {
    getNodeId: () => `atomic-reload-receiver`,
    setAdapterForCollection: (storageCollectionId, _adapter, claimId) => {
      storage.target = claimId
        ? { kind: `managed`, storageCollectionId, claimId }
        : { kind: `eager`, collectionId: storageCollectionId }
    },
    subscribe: (_storageId, callback) => {
      receive = callback
      return () => {
        receive = undefined
      }
    },
    publish: () => {},
    isLeader: () => false,
    ensureLeadership: async () => {},
    // Controlled owner: these loads already restore the real durable rows.
    requestEnsureRemoteSubset: async () => {},
    requestReleaseRemoteSubset: async () => {},
    requestEnsurePersistedIndex: async () => {},
    registerRemoteSubsetOwner: () => () => {},
    requestApplyCommittedTx: async () => {
      throw new Error(`This receiving source authored no transaction`)
    },
    pullSince: async (_storageId, fromRowVersion) => {
      if (!reader.pullSince) throw new Error(`Native delta reading is absent`)
      const result = await reader.pullSince(storage.target, fromRowVersion)
      gapWasFullReload = result.requiresFullReload
      const position = await reader.loadResumeSnapshot(storage.target, {
        includeRows: false,
      })
      return {
        type: `rpc:pullSince:res`,
        rpcId: `atomic-reload-gap`,
        ok: true,
        latestTerm: position.latestTerm,
        latestSeq: position.latestSeq,
        ...result,
      }
    },
  }
  const source = createCollection(
    persistedCollectionOptions<AtomicReloadRow, string>({
      id: collectionId,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      persistence: { adapter: reader, coordinator },
      sync: {
        sync: (sourceControls) => {
          controls = sourceControls
          sourceControls.markReady()
          return { loadSubset: async () => {} }
        },
      },
    }),
  )
  observeSourceCleanup?.(() => source.cleanup())
  let subscription: ReturnType<typeof source.subscribeChanges> | undefined
  const capture = (checkpoint: string) => {
    observations.push({
      checkpoint,
      rows: sortRows(source.values()),
      subscriberRows: sortRows(folded.values()),
      metadata: controls?.metadata?.collection.get(ATOMIC_RELOAD_METADATA_KEY),
    })
  }
  const deliver = (payload: unknown) => {
    if (!receive) throw new Error(`The native receiver has no subscription`)
    const target = storage.target
    receive({
      v: 1,
      dbName: collectionId,
      collectionId:
        target.kind === `managed`
          ? target.storageCollectionId
          : target.collectionId,
      senderId: `atomic-reload-peer`,
      ts: Date.now(),
      payload,
    })
  }
  const drain = async () => {
    const scan = controls?.metadata?.persistence?.scanPersistedRows
    if (!scan) throw new Error(`The persisted apply-turn observation is absent`)
    // The scan queues after the synchronously delivered notice's apply turn.
    // It never supplies rows or expected results to the public comparison.
    await scan()
  }
  const demand = (group: `a` | `b`): LoadSubsetOptions => ({
    where: new IR.Func(`eq`, [new IR.PropRef([`group`]), new IR.Value(group)]),
    ...(history.demand !== `filtered`
      ? {
          orderBy: [
            {
              expression: new IR.PropRef([`rank`]),
              compareOptions: {
                direction: history.descending
                  ? (`desc` as const)
                  : (`asc` as const),
                nulls: `last` as const,
              },
            },
          ],
          limit: history.limit,
          ...(history.demand === `cursor`
            ? {
                cursor: {
                  whereCurrent: new IR.Func(`eq`, [
                    new IR.PropRef([`rank`]),
                    new IR.Value(history.cursorRank),
                  ]),
                  whereFrom: new IR.Func(history.descending ? `lt` : `gt`, [
                    new IR.PropRef([`rank`]),
                    new IR.Value(history.cursorRank),
                  ]),
                },
              }
            : { offset: history.offset }),
        }
      : {}),
  })

  return retainOracleCleanupObservation<AtomicReloadResult>(async () => {
    source.startSyncImmediate()
    await source.stateWhenReady()
    const target = storage.target
    if (target.kind === `managed`) {
      if (!peer.claimCacheGeneration)
        throw new Error(`The peer cannot claim the managed native generation`)
      peerClaim = await peer.claimCacheGeneration(collectionId)
      if (peerClaim.storageCollectionId !== target.storageCollectionId)
        throw new Error(`The native peers do not share one cache generation`)
      peerTarget = {
        kind: `managed`,
        storageCollectionId: peerClaim.storageCollectionId,
        claimId: peerClaim.claimId,
      }
    } else peerTarget = target
    await commit(0)
    const groups =
      history.firstGroup === `a` ? ([`a`, `b`] as const) : ([`b`, `a`] as const)
    for (const group of groups) await source._sync.loadSubset(demand(group))
    deliver({
      type: `tx:committed`,
      term: 1,
      seq: 1,
      txId: `atomic-reload-0`,
      latestRowVersion: 1,
      requiresFullReload: true,
    })
    await drain()
    subscription = source.subscribeChanges(
      (changes) => {
        for (const change of changes)
          if (change.type === `delete`) folded.delete(change.key)
          else folded.set(change.key, copyRow(change.value))
        if (armed && !retirement.cleanupStarted) capture(`publication`)
      },
      { includeInitialState: true, deferAcquisition: true },
    )
    if (history.route === `reset`) {
      if (!reset) throw new Error(`The native reset receiver is absent`)
      await reset(peerTarget)
    }
    await commit(1, history.route === `reset`)
    if (history.route === `reset`) {
      const snapshot = await peer.loadResumeSnapshot(peerTarget, {
        includeRows: false,
      })
      resetEpoch = snapshot.resetEpoch
      if (resetEpoch <= 0)
        throw new Error(`The native reset did not advance its epoch`)
    }
    armed = true
    if (history.route === `reset`)
      deliver({
        type: `collection:reset`,
        schemaVersion: 1,
        resetEpoch,
      })
    else
      deliver({
        type: `tx:committed`,
        term: 1,
        seq: triggerSequence,
        txId: `atomic-reload-1`,
        latestRowVersion: 2,
        requiresFullReload: true,
      })
    if (refusing) {
      // The armed scope settles without any further driver input.
      const settled = await hydrationSettlement
      refusal = {
        refused,
        hydration: settled.kind,
        ownError: settled.kind === `rejected` && settled.error === refusalError,
        ...(settled.kind === `rejected`
          ? {
              error:
                settled.error instanceof Error
                  ? settled.error.message
                  : String(settled.error),
            }
          : {}),
      }
    } else if (retiring) {
      const hold = await Promise.race([
        heldCertificate.then(() => ({ kind: `held` as const })),
        hydrationSettlement,
      ])
      if (hold.kind === `rejected`) throw hold.error
      if (hold.kind === `fulfilled`)
        throw new Error(
          `The reload settled before its required after-certificate hold`,
        )
      const hydration = actualHydration
      if (!hydration)
        throw new Error(`The held actual hydration scope is absent`)
      retirement.cleanupStarted = true
      retiringCleanup = source.cleanup()
      void retiringCleanup.catch(() => undefined)
      releaseAfterCertificate()
      // Both operations settle before the recorder judges ended-run work.
      // This observes a causal boundary, without a private-turn deadline.
      const [hydrated, cleaned] = await Promise.allSettled([
        hydration,
        retiringCleanup,
      ])
      retirement.hydrationSettled = true
      retirement.cleanupSettled = true
      if (hydrated.status === `rejected`)
        retirement.hydrationError = String(hydrated.reason)
      if (cleaned.status === `rejected`) throw cleaned.reason
    } else {
      await drain()
      capture(`settled`)
    }
    const routeReached =
      (history.route !== `gap` || gapWasFullReload) &&
      (history.route !== `reset` ||
        (resetEpoch !== undefined && resetEpoch > 0))
    const reached = refusing
      ? routeReached && refused && intervention === history.cut
        ? [atomicReloadRefusalState(history)]
        : []
      : peerCommitted &&
          intervention ===
            (history.readMode === `atomic` ? `atomic` : history.cut) &&
          certificates !== undefined &&
          (history.peerChange === `reset`
            ? certificates.before.rowVersion ===
                certificates.after.rowVersion &&
              certificates.before.resetEpoch !== certificates.after.resetEpoch
            : certificates.before.rowVersion < certificates.after.rowVersion &&
              certificates.before.resetEpoch ===
                certificates.after.resetEpoch) &&
          routeReached
        ? retiring
          ? retirement.afterCertificateHeld &&
            retirement.changedCertificate &&
            retirement.cleanupStarted &&
            retirement.hydrationSettled &&
            retirement.cleanupSettled
            ? [atomicReloadRetirementState(history)]
            : []
          : [atomicReloadState(history)]
        : []
    return {
      observations,
      reached,
      intervention,
      certificates,
      ...(retiring ? { retirement } : {}),
      ...(refusing ? { refusal } : {}),
    }
  }, [
    () => {
      armed = false
      releaseAfterCertificate()
      subscription?.unsubscribe()
    },
    () => retiringCleanup ?? source.cleanup(),
    () => {
      reader.runInHydrationScope = originalScope
    },
    async () => {
      if (peerClaim) await peer.releaseCacheGenerationClaim?.(peerClaim.claimId)
    },
  ])
}
