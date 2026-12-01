/**
 * A follower's successful load waits for its owner's establishing rows to
 * apply, including notices deferred by a reserved source commit. Authority:
 * ARCHITECTURE.md law 7, SyncPersistenceCapabilityV1.reserveCommitTurn and the
 * #2226/#2265 decisions beside the primary persisted-read reservation oracle.
 *
 * The independent pending/applied model and comparison are shared with the
 * existing remote-demand oracle. The exact settled row is the owner's
 * authored input. This controlled driver does not prove native delivery,
 * other providers, failure recovery, or a required peer-publication sequence.
 * Its conservative reload invalidations are protocol-valid controlled core
 * receiving inputs. The native follower oracle owners supply actual
 * coordinator evidence for their own Node and Chromium receiving histories.
 *
 * Histories vary two to five notices, demand limit, complete row fields, and
 * task delays around provider reply and scan admission. Every notice follows
 * its durable commit. Two notices are the neighboring control; three to five
 * leave several later invalidations behind the establishing notice.
 * A scheduler can delay a rejected task result while later notices arrive.
 * A preflight that avoids that scope can instead settle the cancelled
 * unrelated load. Either public boundary advances the history. An unrelated
 * persisted-row scan stays held while the caller is checked, without an
 * applied sync receipt. No queue position or private turn count is asserted.
 *
 * The owner's reload invalidation carries no row value. At the held-scan cut,
 * a caller may remain pending or fulfill with the complete authored owner row.
 * The allowed union uses the shared model's pending and successful projections;
 * it rejects empty or incomplete success without prescribing a read strategy.
 * The recording durable adapter receives a separate copy of that flat row.
 */
import { expect } from 'vitest'
import { fc } from '@fast-check/vitest'
import { createCollection } from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { oracleAssertion } from '../../db/tests/oracle-assertion-adapter'
import {
  atPersistedOracleCheckpoint,
  cleanupPersistedOracle,
  createEventGate,
  createFailStopCoordinatorHarness,
  createRecordingAdapter,
  flushAsyncWork,
  stripVirtualProps,
} from './persisted-support'
import {
  assertFollowerAppliedSettlement,
  expectedFollowerRemoteDemand,
} from './persisted-follower-recovery-oracle'
import type { PersistedTx } from '../src'
import type { Todo, TodoSyncParams } from './persisted-support'

export type ReservedNoticeHistory = {
  noticeCount: number
  ownerRow: { id: `remote`; title: string; detail: string }
  demandLimit: number
  replyTurns: number
  scanTurns: number
}
export type ReservedNoticeProgress =
  | `rejected adapter scope result held`
  | `unrelated load fulfilled`
  | `unrelated load rejected`
export const reservedNoticeInputs: fc.Arbitrary<ReservedNoticeHistory> =
  fc.record({
    noticeCount: fc.integer({ min: 2, max: 5 }),
    ownerRow: fc.record({
      id: fc.constant(`remote`),
      title: fc.string({ maxLength: 20 }),
      detail: fc.string({ minLength: 1, maxLength: 20 }),
    }),
    demandLimit: fc.integer({ min: 2, max: 10 }),
    replyTurns: fc.integer({ min: 0, max: 2 }),
    scanTurns: fc.integer({ min: 0, max: 2 }),
  })
export const reservedNoticeStates = [
  `two notices at checked held-scan and settled boundaries`,
  `three notices at checked held-scan and settled boundaries`,
  `four notices at checked held-scan and settled boundaries`,
  `five notices at checked held-scan and settled boundaries`,
] as const
export function reservedNoticeState(history: ReservedNoticeHistory): string {
  return reservedNoticeStates[history.noticeCount - 2]!
}
export const reservedNoticeRegression: ReservedNoticeHistory = {
  noticeCount: 3,
  ownerRow: { id: `remote`, title: `current`, detail: `complete` },
  demandLimit: 2,
  replyTurns: 0,
  scanTurns: 0,
}

export const assertFollowerReservedNotices = async (
  history: ReservedNoticeHistory,
  reached?: () => void,
  recordProgress?: (progress: ReservedNoticeProgress) => void,
): Promise<void> => {
  const id = `reservation-arrival-order-probe`
  const { noticeCount, ownerRow, demandLimit, replyTurns, scanTurns } = history
  const expected = expectedFollowerRemoteDemand({
    placement: `queued`,
    apply: `ok`,
    consumer: `load`,
  })
  const adapter = createRecordingAdapter()
  const coordinator = createFailStopCoordinatorHarness(id)
  coordinator.isLeader = () => false
  const ownerRequest = createEventGate()
  const ownerReply = createEventGate()
  const readEntered = createEventGate()
  const releaseRead = createEventGate()
  const rejectedScope = createEventGate()
  const releaseRejection = createEventGate()
  const scanEntered = createEventGate()
  const releaseScan = createEventGate()
  const abortRead = new AbortController()
  let source!: TodoSyncParams
  let armRead = false
  let armRejectedScope = false
  let rejectionHeld = false
  let nextPosition = 0
  const pending: Array<Promise<unknown>> = []
  const retain = <T>(promise: Promise<T>) => {
    pending.push(promise)
    void promise.catch(() => undefined)
    return promise
  }
  const loadSubset = adapter.loadSubset.bind(adapter)
  adapter.loadSubset = async (...args) => {
    const snapshot = await loadSubset(...args)
    if (armRead && args[1].limit === 1) {
      armRead = false
      readEntered.resolve()
      await releaseRead.promise
    }
    return snapshot
  }
  adapter.runInHydrationScope = async (task) => {
    try {
      return await task(adapter)
    } catch (error) {
      if (armRejectedScope && !rejectionHeld) {
        rejectionHeld = true
        recordProgress?.(`rejected adapter scope result held`)
        rejectedScope.resolve()
        await releaseRejection.promise
      }
      throw error
    }
  }
  const apply = adapter.applyCommittedTx.bind(adapter)
  const scan = adapter.scanRows!.bind(adapter)
  adapter.scanRows = async (...args) => {
    const snapshot = await scan(...args)
    scanEntered.resolve()
    await releaseScan.promise
    return snapshot
  }
  coordinator.requestEnsureRemoteSubset = async (_storageId, options) => {
    if (options.limit === demandLimit) {
      ownerRequest.resolve()
      await ownerReply.promise
    }
  }
  coordinator.requestApplyCommittedTx = async (storageId, tx) => {
    const position = ++nextPosition
    const positioned = { ...tx, term: 1, seq: position, rowVersion: position }
    await adapter.applyCommittedTx(
      { kind: `eager`, collectionId: storageId },
      positioned,
    )
    return {
      type: `rpc:applyCommittedTx:res`,
      rpcId: tx.txId,
      ok: true,
      term: 1,
      seq: position,
      latestRowVersion: position,
    }
  }
  const collection = createCollection(
    persistedCollectionOptions<Todo, string>({
      id,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      persistence: { adapter, coordinator },
      sync: {
        sync: (params) => {
          source = params
          params.markReady()
          return { loadSubset: () => true }
        },
      },
    }),
  )
  let ownerOutcome = `pending`
  let ownerRowAtSettlement: unknown
  let hasPrimaryFailure = false
  try {
    await atPersistedOracleCheckpoint(collection.stateWhenReady(), `ready`)
    const ownerLoad = retain(
      Promise.resolve(collection._sync.loadSubset({ limit: demandLimit })),
    )
    void ownerLoad.then(
      () => {
        ownerOutcome = `fulfilled`
        ownerRowAtSettlement = stripVirtualProps(collection.get(ownerRow.id))
      },
      () => {
        ownerOutcome = `rejected`
      },
    )
    await atPersistedOracleCheckpoint(ownerRequest.promise, `owner request`)
    armRead = true
    const unrelatedLoad = retain(
      Promise.resolve(
        collection._sync.loadSubset({ limit: 1, signal: abortRead.signal }),
      ),
    )
    const unrelatedSettled = unrelatedLoad.then(
      () => recordProgress?.(`unrelated load fulfilled`),
      () => recordProgress?.(`unrelated load rejected`),
    )
    await atPersistedOracleCheckpoint(readEntered.promise, `unrelated read`)
    source.begin()
    source.metadata!.persistence!.reserveCommitTurn()
    source.metadata!.collection.set(`reserved-source-marker`, true)
    const ownerPosition = ++nextPosition
    await apply({ kind: `eager`, collectionId: id }, {
      txId: `owner-establishes-row`,
      term: 1,
      seq: ownerPosition,
      rowVersion: ownerPosition,
      mutations: [{ type: `insert`, key: ownerRow.id, value: { ...ownerRow } }],
    } as PersistedTx)
    coordinator.emit({
      type: `tx:committed`,
      term: 1,
      seq: ownerPosition,
      txId: `owner-establishes-row`,
      latestRowVersion: ownerPosition,
      requiresFullReload: true,
    })
    ownerReply.resolve()
    for (let turn = 0; turn <= replyTurns; turn++) await flushAsyncWork()
    abortRead.abort()
    armRejectedScope = true
    releaseRead.resolve()
    await atPersistedOracleCheckpoint(
      Promise.race([rejectedScope.promise, unrelatedSettled]),
      `unrelated load settles or its adapter-scope rejection is held`,
    )
    // Current processing can expose a rejected scope here. A lawful reserved
    // commit preflight may instead finish the cancelled load without entering
    // that scope. Neither path ends the reservation or adds a sync receipt.
    retain(source.metadata!.persistence!.scanPersistedRows())
    for (let turn = 0; turn <= scanTurns; turn++) await flushAsyncWork()
    for (let index = 1; index < noticeCount; index++) {
      const laterPosition = ++nextPosition
      const txId = `later-peer-metadata-${index}`
      await apply({ kind: `eager`, collectionId: id }, {
        txId,
        term: 1,
        seq: laterPosition,
        rowVersion: laterPosition,
        mutations: [],
        collectionMetadataMutations: [
          { type: `set`, key: `later-peer-marker-${index}`, value: true },
        ],
      } as PersistedTx)
      coordinator.emit({
        type: `tx:committed`,
        term: 1,
        seq: laterPosition,
        txId,
        latestRowVersion: laterPosition,
        requiresFullReload: true,
      })
    }
    releaseRejection.resolve()
    await atPersistedOracleCheckpoint(
      scanEntered.promise,
      `independent scan occupies persistence application`,
    )
    await flushAsyncWork()
    assertFollowerAppliedSettlement(
      `held-scan caller is pending or has its owner's complete applied result`,
      {
        settled: ownerOutcome !== `pending`,
        rows: ownerRowAtSettlement === undefined ? undefined : [`remote`],
      },
      [
        expected.whileApplyHeld,
        {
          settled: expected.settled.outcome === `fulfilled`,
          rows: expected.settled.rows,
        },
      ],
    )
    if (ownerOutcome === `fulfilled`)
      oracleAssertion(
        `an early successful follower has the complete owner row`,
        () => expect(ownerRowAtSettlement).toEqual(ownerRow),
      )
    releaseScan.resolve()
    retain(Promise.resolve(source.commit()))
    await atPersistedOracleCheckpoint(ownerLoad, `owner load applied`)
    assertFollowerAppliedSettlement(
      `reserved follower settles with its owner's applied result`,
      {
        outcome: ownerOutcome,
        rows: ownerRowAtSettlement === undefined ? undefined : [`remote`],
        status: undefined,
        releases: coordinator.remoteReleaseCalls.filter(
          (options) => options.limit === demandLimit,
        ).length,
      },
      expected.settled,
    )
    oracleAssertion(`owner row is public at follower settlement`, () =>
      expect(ownerRowAtSettlement).toEqual(ownerRow),
    )
    reached?.()
  } catch (error) {
    hasPrimaryFailure = true
    throw error
  } finally {
    ownerReply.resolve()
    releaseRead.resolve()
    releaseRejection.resolve()
    releaseScan.resolve()
    abortRead.abort()
    await cleanupPersistedOracle(
      [() => collection.cleanup(), () => Promise.allSettled(pending)],
      hasPrimaryFailure,
    )
  }
}
