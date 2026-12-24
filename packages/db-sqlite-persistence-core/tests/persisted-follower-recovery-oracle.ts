/**
 * The follower generation-notice and remote-demand drivers and models of
 * persisted-oracle.test.ts. This module registers no tests. The notice and remote-demand histories run through these shared
 * drivers; the retained-demand model and its receiving drivers live alongside
 * them.
 */
import { expect, vi } from 'vitest'
import { fc } from '@fast-check/vitest'
import {
  IR,
  createCollection,
  createLiveQueryCollection,
  eq,
} from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { oracleAssertion } from '../../db/tests/oracle-assertion-adapter'
import {
  atPersistedOracleCheckpoint,
  cleanupPersistedOracle,
  createCoordinatorHarness,
  createDeferred,
  createFollowerTab,
  expectExactSnapshot,
  flushAsyncWork,
  recordedStorageId,
  stripVirtualProps,
  within,
} from './persisted-support'
import { expectedScopedSnapshot } from './persisted-durability-model-oracle'
import {
  expectedReacquisition,
  expectedRetainedFollowerCaller,
  followerCallerViolations,
  followerReacquisitionViolations,
} from './follower-rotation-oracle'
import type {
  FollowerCallerObservation,
  ReacquisitionObservation,
  RotatedReacquisitionHistory,
} from './follower-rotation-oracle'
import type {
  PersistedCollectionCoordinator,
  PersistenceAdapter,
  ProtocolEnvelope,
  TxCommitted,
} from '../src'
import type { LoadSubsetOptions } from '@tanstack/db'
import type {
  FollowerRemoteDemandHistory,
  FollowerRow,
  Todo,
  TodoSyncParams,
} from './persisted-support'

/**
 * A follower has no local source. It routes demand to the elected owner,
 * and the owner's commits reach it only as durable rows plus a commit
 * notice. After a cache rotation the follower is in scoped recovery, where
 * durable rows cannot replace source rows. Rotation gives the follower a
 * fresh cache generation, and the follower asks the owner to reacquire
 * every active demand into it. Once those reacquisitions settle, the new
 * generation holds exactly the owner's rows for that demand, so durable
 * rows are authoritative again. The law is therefore: while the
 * reacquisitions are in flight, the follower holds the generation's commit
 * notices; when they settle, scoped recovery ends for that generation and
 * the held notices, and every later one, apply through the normal path.
 * No sender is special: a peer's notice after recovery is an ordinary
 * invalidation that rereads durable rows.
 *
 * The independent model is `expectedScopedSnapshot` with complete demand
 * over the authored durable rows of the current generation. It knows
 * nothing about notices or scoped recovery; the driver applies it only at
 * checkpoints where the owner's evidence has arrived. The ensure log is a
 * separate observation: one acquisition and one reacquisition after
 * rotation, and no other ensure. A bounded leader that re-commits on every
 * ensure makes the alternative design (answer every notice during scoped
 * recovery with a refetch) loop, and the bound turns that loop into an
 * assertion failure.
 *
 * The grammar crosses when the owner first commits the row (before or
 * after the rotation) with a later broadcast for the same key: none, an
 * owner update, or a peer notice that claims a different value. An owner
 * update's durable read either succeeds or fails. Recovery has ended, so a
 * failed read of it is a real failure: the follower becomes terminal and
 * keeps the rows it showed, instead of silently ignoring the failure as if
 * a new recovery had started during the read.
 * The
 * observations are the follower's rows when its first load settles, after
 * the rotation's reacquisition, and after the later broadcast, plus the
 * ensure log at quiescence. The coordinator is a controlled double of an
 * elected owner; it does not prove the browser transport.
 *
 */
export type FollowerGenerationNoticeHistory = {
  ownerCommit: `before-rotation` | `after-rotation`
  later: `none` | `owner` | `peer`
  // Applies only to a later owner update.
  ownerRead: `ok` | `fails`
  // Control: an owner notice's read is in flight when rotation starts, and
  // then fails. Recovery owns that read, so its failure is ignored.
  readFailsAsRotationStarts?: boolean
  // How the owner's notices in the rotated generation reach the follower:
  // in order, after a gap in the stream position (the follower's position
  // restarts at zero when it rotates), or as an exact-ID reconciliation
  // reload. Each must publish the same rows once recovery ends.
  noticeShape?: `plain` | `gap` | `reconciliation`
}
export const assertFollowerGenerationNoticeHistory = async (
  {
    ownerCommit,
    later,
    ownerRead,
    readFailsAsRotationStarts = false,
    noticeShape = `plain`,
  }: FollowerGenerationNoticeHistory,
  reached?: () => void,
  // Called once the history's later step (none, an owner update, or a peer
  // notice) has been delivered and its rows judged, before the ensure log.
  laterProcessed?: () => void,
): Promise<void> => {
  const readFailure = new Error(`owner update read failed`)
  let failNextRead = false
  let holdNextRead:
    { promise: Promise<void>; reject: (e: unknown) => void } | undefined
  const oldStorageId = `follower-notice-old`
  const newStorageId = `follower-notice-new`
  const ownerId = `elected-owner`
  const v1: Todo = { id: `remote`, title: `Owner row` }
  const v2: Todo = { id: `remote`, title: `Owner update` }
  const durable = new Map<string, Map<string, Todo>>([
    [oldStorageId, new Map()],
    [newStorageId, new Map()],
  ])
  let storageId = oldStorageId
  // The owner's upstream row: present from the start, or only once the
  // owner fetched it after the rotation began.
  let upstream: Todo | undefined =
    ownerCommit === `before-rotation` ? v1 : undefined
  const ensures: Array<{ id: string; refetch: boolean }> = []
  const subscribers = new Map<
    string,
    (message: ProtocolEnvelope<unknown>) => void
  >()
  const versions = new Map<string, number>()
  // Enough commits for every legal history; a refetch loop exceeds it.
  const commitBudget = 8
  let commits = 0
  const notify = (id: string, row: Todo, senderId: string) => {
    // A gap skips one stream position in the rotated generation.
    const skip =
      noticeShape === `gap` && id === newStorageId && !versions.has(id) ? 1 : 0
    const version = (versions.get(id) ?? 0) + 1 + skip
    versions.set(id, version)
    const reconciliation =
      noticeShape === `reconciliation` && id === newStorageId
    subscribers.get(id)?.({
      v: 1,
      dbName: `test-db`,
      collectionId: id,
      senderId,
      ts: Date.now(),
      payload: {
        type: `tx:committed`,
        term: 1,
        seq: version,
        txId: `${senderId}-${id}-${version}`,
        latestRowVersion: version,
        requiresFullReload: reconciliation,
        ...(reconciliation ? { reconciliationReload: true } : {}),
        changedRows: [{ key: row.id, value: { ...row } }],
        deletedKeys: [],
      } satisfies TxCommitted,
    })
  }
  const ownerCommits = (id: string, row: Todo) => {
    if (commits++ >= commitBudget) return
    durable.get(id)!.set(row.id, structuredClone(row))
    notify(id, row, ownerId)
  }
  const adapter: PersistenceAdapter = {
    loadSubset: async (target) => {
      const hold = holdNextRead
      if (hold) {
        holdNextRead = undefined
        await hold.promise
      }
      if (failNextRead) {
        failNextRead = false
        throw readFailure
      }
      return Array.from(
        durable.get(recordedStorageId(target))!.values(),
        (value) => ({
          key: value.id,
          value: structuredClone(value),
        }),
      )
    },
    claimCacheGeneration: async () => ({
      storageCollectionId: oldStorageId,
      claimId: `follower-notice-claim`,
      expiresAtMs: Date.now() + 60_000,
    }),
    renewCacheGenerationClaim: async () => Date.now() + 60_000,
    rotateCacheGeneration: async () => {
      storageId = newStorageId
      if (ownerCommit === `after-rotation`) upstream = v1
      return {
        storageCollectionId: newStorageId,
        claimId: `follower-notice-claim`,
        expiresAtMs: Date.now() + 60_000,
      }
    },
    releaseCacheGenerationClaim: async () => {},
    loadResumeSnapshot: async () => ({
      rows: [],
      keySet: { status: `consistent` },
      collectionMetadata: [],
      latestTerm: 0,
      latestSeq: 0,
      latestRowVersion: 0,
      resetEpoch: 0,
    }),
    applyCommittedTx: async () => {},
    ensureIndex: async () => {},
  }
  const coordinator: PersistedCollectionCoordinator = {
    getNodeId: () => `follower-node`,
    subscribe: (id, onMessage) => {
      subscribers.set(id, onMessage)
      return () => {
        if (subscribers.get(id) === onMessage) subscribers.delete(id)
      }
    },
    publish: () => {},
    isLeader: () => false,
    ensureLeadership: async () => {},
    requestEnsurePersistedIndex: async () => {},
    // The elected owner loads its upstream and commits it into the
    // requested generation before it replies, on every ensure.
    requestEnsureRemoteSubset: async (id, options) => {
      ensures.push({ id, refetch: options.refetch === true })
      if (upstream) ownerCommits(id, upstream)
    },
    requestReleaseRemoteSubset: async () => {},
    registerRemoteSubsetOwner: () => () => {},
    requestApplyCommittedTx: (_id, tx) =>
      Promise.resolve({
        type: `rpc:applyCommittedTx:res`,
        rpcId: tx.txId,
        ok: true,
        term: tx.term,
        seq: tx.seq,
        latestRowVersion: tx.rowVersion,
      }),
    pullSince: () =>
      Promise.resolve({
        type: `rpc:pullSince:res`,
        rpcId: `follower-notice-pull`,
        ok: true,
        latestTerm: 1,
        latestSeq: 0,
        latestRowVersion: 0,
        requiresFullReload: false,
        changedKeys: [],
        deletedKeys: [],
      }),
  }
  let source!: TodoSyncParams
  const collection = createCollection(
    persistedCollectionOptions<Todo, string>({
      id: `follower-generation-notice`,
      syncMode: `on-demand`,
      getKey: (row) => row.id,
      sync: {
        sync: (params) => {
          source = params
          params.markReady()
          return {
            loadSubset: async () => {},
            restartAfterScopedRecovery: async (cacheRotated) => {
              await cacheRotated
            },
          }
        },
      },
      persistence: { adapter, coordinator },
    }),
  )
  const demand: LoadSubsetOptions = { limit: 10 }
  const publicRows = () =>
    new Map(
      Array.from(collection.state, ([key, row]) => [
        String(key),
        stripVirtualProps(row) as Todo,
      ]),
    )
  // A checkpoint after the follower has processed every delivered notice:
  // the scan crosses the same apply mutex the notices use.
  const settled = async (label: string) => {
    await flushAsyncWork()
    await atPersistedOracleCheckpoint(
      source.metadata!.persistence!.scanPersistedRows(),
      label,
    )
    await flushAsyncWork()
  }
  const expectOwnerEvidence = (previous: ReadonlyMap<string, Todo>) => {
    const expected = expectedScopedSnapshot(
      previous,
      durable.get(storageId)!,
      new Map(),
      true,
    )
    expectExactSnapshot(publicRows(), expected)
    return expected
  }
  let hasPrimaryFailure = false
  try {
    collection.startSyncImmediate()
    await collection.stateWhenReady()
    await atPersistedOracleCheckpoint(
      Promise.resolve(collection._sync.loadSubset(demand)),
      `follower demand settled`,
    )
    await settled(`first-ready notices processed`)
    let visible = expectOwnerEvidence(new Map())

    const persistence = source.metadata?.persistence
    if (!persistence?.startScopedRecovery) {
      throw new Error(`Expected scoped recovery capability`)
    }
    let rotation: Promise<void>
    if (readFailsAsRotationStarts) {
      let reject!: (error: unknown) => void
      const promise = new Promise<void>((_resolve, rejectRead) => {
        reject = rejectRead
      })
      void promise.catch(() => undefined)
      holdNextRead = { promise, reject }
      ownerCommits(oldStorageId, {
        id: `remote`,
        title: `Pre-rotation update`,
      })
      await flushAsyncWork()
      rotation = persistence.startScopedRecovery()
      reject(readFailure)
    } else {
      rotation = persistence.startScopedRecovery()
    }
    await atPersistedOracleCheckpoint(
      rotation,
      `follower cache rotation settled`,
    )
    await atPersistedOracleCheckpoint(
      vi.waitFor(() =>
        oracleAssertion('existing comparison at 3796', () =>
          expect(ensures.map(({ id }) => id)).toContain(newStorageId),
        ),
      ),
      `reacquisition reached the owner`,
    )
    reached?.()
    await settled(`reacquisition notices processed`)
    // Answering the owner's notice with another refetch would make the
    // owner commit again, and the follower would refetch forever.
    oracleAssertion('existing comparison at 3803', () =>
      expect.soft(ensures).toHaveLength(2),
    )
    visible = expectOwnerEvidence(visible)

    if (later === `owner`) {
      upstream = v2
      failNextRead = ownerRead === `fails`
      ownerCommits(newStorageId, v2)
      if (ownerRead === `fails`) {
        // Not settled(): a terminal runtime rejects the checkpoint scan.
        await flushAsyncWork()
        await vi.waitFor(() =>
          oracleAssertion('existing comparison at 3813', () =>
            expect(collection.status).toBe(`crashed`),
          ),
        )
        expectExactSnapshot(publicRows(), visible)
      } else {
        await settled(`owner update processed`)
        expectOwnerEvidence(visible)
      }
    } else if (later === `peer`) {
      // A peer's notice after recovery is an ordinary invalidation: the
      // follower rereads durable rows, which the peer did not change, so
      // its rows stay as they were and it sends no other ensure.
      notify(newStorageId, { id: `remote`, title: `Peer claim` }, `peer-node`)
      await settled(`peer notice processed`)
      expectOwnerEvidence(visible)
    }
    laterProcessed?.()

    oracleAssertion('existing comparison at 3828', () =>
      expect(ensures).toEqual([
        { id: oldStorageId, refetch: false },
        { id: newStorageId, refetch: true },
      ]),
    )
  } catch (error) {
    hasPrimaryFailure = true
    throw error
  } finally {
    await cleanupPersistedOracle(
      [() => collection.cleanup()],
      hasPrimaryFailure,
    )
  }
}

export const followerGenerationNoticeHistory = fc.record({
  ownerCommit: fc.constantFrom<FollowerGenerationNoticeHistory[`ownerCommit`]>(
    `before-rotation`,
    `after-rotation`,
  ),
  later: fc.constantFrom<FollowerGenerationNoticeHistory[`later`]>(
    `none`,
    `owner`,
    `peer`,
  ),
  ownerRead: fc.constantFrom<FollowerGenerationNoticeHistory[`ownerRead`]>(
    `ok`,
    `fails`,
  ),
})

export const expectedFollowerRemoteDemand = (
  history: FollowerRemoteDemandHistory,
) => {
  const applied = history.apply === `ok`
  return {
    // While the owner's commit has not applied here, nothing has settled.
    whileApplyHeld: { settled: false, rows: undefined },
    settled:
      history.consumer === `live-query`
        ? applied
          ? { outcome: `fulfilled`, rows: [`remote`], status: `ready` }
          : { outcome: `rejected`, rows: undefined, status: `crashed` }
        : applied
          ? {
              outcome: `fulfilled`,
              rows: [`remote`],
              status: undefined,
              releases: 0,
            }
          : {
              outcome: `rejected`,
              rows: undefined,
              status: `crashed`,
              releases: 1,
            },
  }
}

// Both the remote-demand and reserved-notice production drivers judge the
// same public settlement cuts with this comparison and the model above.
type FollowerAppliedSettlementProjection = {
  settled?: boolean
  outcome?: string
  rows: Array<string> | undefined
  status?: string
  releases?: number
}
export function assertFollowerAppliedSettlement(
  checkpoint: string,
  actual: FollowerAppliedSettlementProjection,
  expected:
    | FollowerAppliedSettlementProjection
    | ReadonlyArray<FollowerAppliedSettlementProjection>,
): void {
  oracleAssertion(checkpoint, () => {
    if (Array.isArray(expected)) expect(expected).toContainEqual(actual)
    else expect(actual).toEqual(expected)
  })
}

export const assertFollowerRemoteDemandHistory = async (
  history: FollowerRemoteDemandHistory,
  reachedRotatedEnsure?: () => void,
  targetFault?: `ensure` | `read`,
) => {
  const expected = expectedFollowerRemoteDemand(history)
  const errors = vi.spyOn(console, `error`).mockImplementation(() => {})
  const warnings = vi.spyOn(console, `warn`).mockImplementation(() => {})
  const tab = createFollowerTab(history, targetFault)
  const groupQuery = (group: string) =>
    createLiveQueryCollection((q) =>
      q.from({ row: tab.source }).where(({ row }) => eq(row.group, group)),
    )
  const query = groupQuery(`a`)
  const other = groupQuery(`b`)
  let rotatedEnsureReached = false
  try {
    // The consumer's observation: its outcome, and the demanded rows it
    // sees when it settles.
    const seen: {
      outcome: `pending` | `fulfilled` | `rejected`
      rows?: Array<string>
    } = { outcome: `pending` }
    const demandedRows = () =>
      Array.from(tab.source.values())
        .filter((row) => row.group === `a`)
        .map((row) => row.id)
        .sort()
    let settled: Promise<unknown>
    if (history.consumer === `live-query`) {
      query.onFirstReady(() => {
        seen.rows = query.toArray.map((row) => (row as FollowerRow).id).sort()
      })
      settled = query.preload().then(
        () => (seen.outcome = `fulfilled`),
        () => (seen.outcome = `rejected`),
      )
    } else {
      settled = Promise.resolve(
        tab.source._sync.loadSubset({
          where: new IR.Func(`eq`, [
            new IR.PropRef([`group`]),
            new IR.Value(`a`),
          ]),
        }),
      ).then(
        () => {
          seen.outcome = `fulfilled`
          seen.rows = demandedRows()
        },
        () => (seen.outcome = `rejected`),
      )
    }
    if (history.placement === `queued`) void other.preload().catch(() => {})

    if (history.placement === `queued`) {
      // The owner's broadcast arrives while this hydration holds the apply
      // mutex, so it waits in the queue until the hydration ends.
      await within(tab.otherHydrationStarted)
      await new Promise((resolve) => setTimeout(resolve, 0))
      tab.releaseOtherHydration()
    }
    if (history.renewal === `rotates-after-flush`) {
      await atPersistedOracleCheckpoint(
        tab.flushScopeHeld,
        `the old owner's durable apply scope is held after its live-claim read`,
      )
      // The reply has returned while the real adapter scope holds the apply
      // turn. Expire only after that task boundary: entry admission saw a live
      // claim, and the next owner has supplied no result for the new one.
      await new Promise((resolve) => setTimeout(resolve, 0))
      tab.expireAndReleaseFlush()
      await flushAsyncWork()
      oracleAssertion(
        `expiry after the flush cannot settle the old result`,
        () =>
          expect({
            settled: seen.outcome !== `pending`,
            rows: seen.rows,
          }).toEqual(expected.whileApplyHeld),
      )
    }
    if (
      history.renewal === `rotates-at-reply` ||
      history.renewal === `rotates-after-flush`
    ) {
      await atPersistedOracleCheckpoint(
        tab.rotatedEnsureStarted,
        `claim rotates inside follower reply wait`,
      )
      oracleAssertion(`replacement ensure names the current cache`, () =>
        expect(tab.targetViolations()).toEqual([]),
      )
      rotatedEnsureReached = true
      await flushAsyncWork()
      oracleAssertion(`fresh owner acquisition held during reply wait`, () =>
        expect({
          settled: seen.outcome !== `pending`,
          rows: seen.rows,
        }).toEqual(expected.whileApplyHeld),
      )
      tab.releaseRotatedEnsure()
    }
    const applyStarted = await within(
      Promise.race([tab.applyReadStarted, tab.invalidReadTarget]),
    )
    oracleAssertion(`replacement read names the current cache`, () =>
      expect(tab.targetViolations()).toEqual([]),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Checkpoint: the owner has replied, but its row has not applied here.
    oracleAssertion(`the owner's establishing read started`, () =>
      expect(applyStarted).toBe(true),
    )
    assertFollowerAppliedSettlement(
      'existing comparison at 4037',
      {
        settled: seen.outcome !== `pending`,
        rows: seen.rows,
      },
      expected.whileApplyHeld,
    )

    tab.releaseApply()
    await within(settled)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Checkpoint: the apply settled.
    const releasesAtSettle = tab.releases()
    assertFollowerAppliedSettlement(
      'existing comparison at 4048',
      {
        outcome: seen.outcome,
        rows: seen.rows,
        ...(`releases` in expected.settled
          ? { releases: releasesAtSettle }
          : {}),
        status:
          expected.settled.status === undefined
            ? undefined
            : history.consumer === `live-query` &&
                expected.settled.status === `ready`
              ? query.status
              : expected.settled.status === `crashed`
                ? history.consumer === `live-query`
                  ? `${query.status}/${tab.source.status}`
                  : tab.source.status
                : tab.source.status,
      },
      {
        outcome: expected.settled.outcome,
        rows: expected.settled.rows,
        ...(`releases` in expected.settled
          ? { releases: expected.settled.releases }
          : {}),
        status:
          expected.settled.status === `crashed` &&
          history.consumer === `live-query`
            ? `crashed/crashed`
            : expected.settled.status,
      },
    )
    if (rotatedEnsureReached) reachedRotatedEnsure?.()
  } finally {
    tab.releaseFlushScope()
    tab.releaseRotatedEnsure()
    tab.releaseApply()
    tab.releaseOtherHydration()
    await query.cleanup()
    await other.cleanup()
    await tab.source.cleanup()
    errors.mockRestore()
    warnings.mockRestore()
  }
}

export const followerRemoteDemandHistories: Array<FollowerRemoteDemandHistory> =
  ([`direct`, `queued`, `rotated`, `expired`] as const).flatMap((placement) =>
    ([`ok`, `fails`] as const).flatMap((apply) =>
      ([`live-query`, `load`] as const).map((consumer) => ({
        placement,
        apply,
        consumer,
      })),
    ),
  )

/**
 * A renewal error is not evidence that the claim was lost. The current load
 * returns that error, keeps the owner's acquisition, and leaves its already
 * applied rows available. A successful renewal settles with the same rows.
 * Authority: the LoadSubsetFn failure contract and the cache-claim contract in
 * persisted-cache-claims.test.ts, "keeps a follower's demand when a renewal
 * fails transiently at its reply". This projection observes a direct caller;
 * it does not constrain a retry timer or count private turns.
 */
export type FollowerReplyRenewalHistory = {
  renewal: `fails-at-reply` | `renews-at-reply`
  group: `a` | `b`
}

export const expectedFollowerReplyRenewal = (
  history: FollowerReplyRenewalHistory,
  renewalFailure: Error,
) => ({
  outcome: history.renewal === `fails-at-reply` ? `rejected` : `fulfilled`,
  error: history.renewal === `fails-at-reply` ? renewalFailure : undefined,
  rows: [`remote`],
  releases: 0,
  crashed: false,
})

export const assertFollowerReplyRenewal = async (
  history: FollowerReplyRenewalHistory,
  reached?: () => void,
  // A checker calibration may replace only the recorded failure. The normal
  // production driver forwards the adapter's actual outcome unchanged.
  receivedError: (error: unknown) => unknown = (error) => error,
) => {
  const tab = createFollowerTab({
    placement: `direct`,
    apply: `ok`,
    consumer: `load`,
    demandGroup: history.group,
    renewal: history.renewal,
  })
  const errors = vi.spyOn(console, `error`).mockImplementation(() => {})
  const warnings = vi.spyOn(console, `warn`).mockImplementation(() => {})
  let primaryFailure = false
  try {
    tab.releaseApply()
    const outcome = await Promise.resolve(
      tab.source._sync.loadSubset({
        where: new IR.Func(`eq`, [
          new IR.PropRef([`group`]),
          new IR.Value(history.group),
        ]),
      }),
    ).then(
      () => ({ outcome: `fulfilled`, error: undefined }),
      (error: unknown) => ({
        outcome: `rejected`,
        error: receivedError(error),
      }),
    )
    oracleAssertion(`the reply renewal determines the current caller`, () =>
      expect({
        ...outcome,
        rows: Array.from(tab.source.values()).map((row) => row.id),
        releases: tab.releases(),
        crashed: tab.source.status === `crashed`,
      }).toEqual(expectedFollowerReplyRenewal(history, tab.renewalFailure)),
    )
    oracleAssertion(`the caller receives the exact reply renewal error`, () =>
      expect(outcome.error).toBe(
        expectedFollowerReplyRenewal(history, tab.renewalFailure).error,
      ),
    )
    reached?.()
  } catch (error) {
    primaryFailure = true
    throw error
  } finally {
    await cleanupPersistedOracle(
      [
        () => tab.source.cleanup(),
        () => errors.mockRestore(),
        () => warnings.mockRestore(),
      ],
      primaryFailure,
    )
  }
}

export type FollowerFailedClaimExpiryHistory = {
  failedGroup: `a` | `b`
  currentResult: `resolve` | `reject`
}

/**
 * A failed reacquisition belongs to its cache generation. Once its claim is
 * lost, a later load follows the elected owner's current acquisition; that
 * caller cannot receive the retired generation's error. The existing follower
 * model supplies both caller settlement and the final rows/health judgment.
 * Authority: #2139's retained-demand and generation rules, #2128's applied
 * settlement, and the glossary's persisted cache claim. This controlled driver
 * starts one failed recovery, then expires the claim at a distinct demand's
 * ensure reply. Version 4 is the model's second-rotation owner version.
 */
export const assertFollowerFailedClaimExpiry = async (
  history: FollowerFailedClaimExpiryHistory,
  reached?: () => void,
  // Mutant drivers can substitute a retired target. The real supplied target
  // still crosses the same coordinator/adapter boundary as ordinary histories.
  targetFault?: `ensure` | `read`,
) => {
  type Row = { id: string; group: `a` | `b`; v: number }
  const otherGroup = history.failedGroup === `a` ? `b` : `a`
  const oldError = new Error(`retained acquisition in the retired cache failed`)
  const currentError = new Error(`current elected owner failed`)
  const currentReplies = new Map<
    `a` | `b`,
    { resolve: () => void; reject: (error: unknown) => void }
  >()
  const currentEnsuresStarted = createDeferred()
  let now = 1_000_000
  let generation = 0
  let claimLost = false
  let sequence = 0
  const storageId = () => `failed-claim-cache-${generation}`
  const durable = new Map<string, Map<string, Row>>([[storageId(), new Map()]])
  const provenance: Array<string> = []
  const invalidReadTarget = createDeferred()
  const coordinator = createCoordinatorHarness()
  coordinator.isLeader = () => false
  const groupOf = (options: LoadSubsetOptions): `a` | `b` => {
    const value = (options.where as IR.Func).args[1] as IR.Value
    return value.value as `a` | `b`
  }
  const adapter: PersistenceAdapter = {
    getCacheGenerationNow: () => now,
    claimCacheGeneration: async () => ({
      storageCollectionId: storageId(),
      claimId: `failed-claim-${generation}`,
      expiresAtMs: now + 10_000,
    }),
    renewCacheGenerationClaim: async () =>
      claimLost ? undefined : now + 10_000,
    rotateCacheGeneration: async () => {
      generation++
      sequence = 0
      claimLost = false
      durable.set(storageId(), new Map())
      return {
        storageCollectionId: storageId(),
        claimId: `failed-claim-${generation}`,
        expiresAtMs: now + 10_000,
      }
    },
    releaseCacheGenerationClaim: async () => {},
    loadSubset: async (target, options) => {
      const requestedId = recordedStorageId(target)
      if (generation === 2 && requestedId !== storageId()) {
        provenance.push(`read ${requestedId}, current ${storageId()}`)
        invalidReadTarget.resolve()
      }
      return [...(durable.get(requestedId)?.values() ?? [])]
        .filter((row) => row.group === groupOf(options))
        .map((value) => ({ key: value.id, value: { ...value } }))
    },
    loadResumeSnapshot: async () => ({
      rows: [],
      keySet: { status: `consistent` },
      collectionMetadata: [],
      latestTerm: 0,
      latestSeq: 0,
      latestRowVersion: 0,
      resetEpoch: 0,
    }),
    applyCommittedTx: async () => {},
    ensureIndex: async () => {},
  }
  coordinator.requestEnsureRemoteSubset = async (requestedId, options) => {
    const group = groupOf(options)
    if (generation === 2 && requestedId !== storageId()) {
      provenance.push(`ensure ${requestedId}, current ${storageId()}`)
      // Expose the received invalid route to the outer comparison before any
      // result is credited. It writes no row into the replacement cache.
      await new Promise<void>((resolve, reject) => {
        currentReplies.set(group, { resolve, reject })
        if (currentReplies.size === 2) currentEnsuresStarted.resolve()
      })
      return
    }
    if (generation === 2 && currentReplies.has(group)) return
    if (generation === 1) {
      if (group === history.failedGroup) throw oldError
      // The prior failure remains retained when a different demand obtains
      // an empty successful reply. Only the new generation can judge it.
      now += 20_000
      claimLost = true
      return
    }
    const value: Row = {
      id: `${group}-row`,
      group,
      v: generation === 0 ? 1 : 4,
    }
    const requestedRows = durable.get(requestedId)
    if (!requestedRows) throw new Error(`Unknown follower cache ${requestedId}`)
    requestedRows.set(value.id, value)
    sequence++
    coordinator.emit(
      {
        type: `tx:committed`,
        term: 1,
        seq: sequence,
        txId: `failed-claim-owner-${generation}-${sequence}`,
        latestRowVersion: sequence,
        requiresFullReload: false,
        changedRows: [{ key: value.id, value }],
        deletedKeys: [],
      },
      `elected-owner`,
      requestedId,
    )
    if (generation === 2) {
      await new Promise<void>((resolve, reject) => {
        currentReplies.set(group, { resolve, reject })
        if (currentReplies.size === 2) currentEnsuresStarted.resolve()
      })
    }
  }
  const ensureRemote = coordinator.requestEnsureRemoteSubset.bind(coordinator)
  coordinator.requestEnsureRemoteSubset = (target, options) =>
    ensureRemote(
      targetFault === `ensure` && generation === 2
        ? `failed-claim-cache-1`
        : target,
      options,
    )
  const readSubset = adapter.loadSubset.bind(adapter)
  adapter.loadSubset = (target, options, context) =>
    readSubset(
      targetFault === `read` && generation === 2 && target.kind === `managed`
        ? { ...target, storageCollectionId: `failed-claim-cache-1` }
        : target,
      options,
      context,
    )
  let recover: (() => Promise<void>) | undefined
  const source = createCollection(
    persistedCollectionOptions<Row, string>({
      id: `failed-claim-expiry-${Math.random().toString(36).slice(2)}`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      persistence: { adapter, coordinator },
      sync: {
        sync: (params) => {
          recover = params.metadata?.persistence?.startScopedRecovery
          params.markReady()
          return {
            loadSubset: async () => {},
            restartAfterScopedRecovery: () => {},
          }
        },
      },
    }),
  )
  const demand = (group: `a` | `b`): LoadSubsetOptions => ({
    where: new IR.Func(`eq`, [new IR.PropRef([`group`]), new IR.Value(group)]),
  })
  const observe = (): ReacquisitionObservation => ({
    rows: {
      a: source.get(`a-row`)?.v,
      b: source.get(`b-row`)?.v,
      c: undefined,
    },
    status:
      source.status === `crashed`
        ? `crashed`
        : source.health.error
          ? `stopped`
          : source.health.failureReason
            ? `retrying`
            : `healthy`,
  })
  const modelHistory: RotatedReacquisitionHistory = {
    order: [history.failedGroup, otherGroup] as [`a`, `b`] | [`b`, `a`],
    noticeBetween: false,
    fails: history.currentResult === `reject` ? otherGroup : (`none` as const),
    supersededResult: `resolve` as const,
  }
  let caller: FollowerCallerObservation = { outcome: `pending` }
  const errors = vi.spyOn(console, `error`).mockImplementation(() => {})
  const warnings = vi.spyOn(console, `warn`).mockImplementation(() => {})
  let primaryFailure = false
  try {
    source.startSyncImmediate()
    await source._sync.loadSubset(demand(history.failedGroup))
    if (!recover) throw new Error(`Missing persisted recovery control`)
    await recover()
    await flushAsyncWork()
    oracleAssertion(`the first failed reacquisition is retained`, () =>
      expect(
        source.health.failureReason?.errors.map(({ cause }) => cause),
      ).toContain(oldError),
    )
    const load = Promise.resolve(
      source._sync.loadSubset(demand(otherGroup)),
    ).then(
      () => {
        caller = {
          outcome: `fulfilled`,
          visibleVersion: source.get(`${otherGroup}-row`)?.v,
        }
      },
      (error: unknown) => {
        caller = { outcome: `rejected`, error }
      },
    )
    await flushAsyncWork()
    oracleAssertion(`expiry retires the prior reacquisition's error`, () =>
      expect(
        followerCallerViolations(
          caller,
          expectedRetainedFollowerCaller(
            expectedReacquisition(modelHistory, 0),
            otherGroup,
          ),
        ),
      ).toEqual([]),
    )
    await atPersistedOracleCheckpoint(
      currentEnsuresStarted.promise,
      `both retained demands reach the current elected owner`,
    )
    oracleAssertion(`current cache provenance before owner replies`, () =>
      expect(provenance).toEqual([]),
    )
    currentReplies.get(history.failedGroup)!.resolve()
    if (history.currentResult === `reject`)
      currentReplies.get(otherGroup)!.reject(currentError)
    else currentReplies.get(otherGroup)!.resolve()
    await atPersistedOracleCheckpoint(
      Promise.race([load, invalidReadTarget.promise]),
      `current caller result or a captured invalid read target`,
    )
    oracleAssertion(`current cache provenance at the receiving read`, () =>
      expect(provenance).toEqual([]),
    )
    await atPersistedOracleCheckpoint(load, `current load settles`)
    await flushAsyncWork()
    const expected = expectedReacquisition(modelHistory, 2)
    oracleAssertion(
      `only the current acquisition settles the new caller`,
      () => {
        expect(followerReacquisitionViolations(observe(), expected)).toEqual([])
        expect(
          followerCallerViolations(
            caller,
            expectedRetainedFollowerCaller(
              expected,
              otherGroup,
              history.currentResult === `reject`
                ? { error: currentError }
                : undefined,
            ),
          ),
        ).toEqual([])
      },
    )
    reached?.()
  } catch (error) {
    primaryFailure = true
    throw error
  } finally {
    await cleanupPersistedOracle(
      [
        () => {
          for (const reply of currentReplies.values()) reply.resolve()
        },
        () => source.cleanup(),
        () => errors.mockRestore(),
        () => warnings.mockRestore(),
      ],
      primaryFailure,
    )
  }
}
