/**
 * Controlled production driver for fresh rotated follower histories. The shared
 * model/check owns accepted-law judgments; this file owns coordinator and
 * storage controls. A callback selects the superseding-leader characterization
 * used only by persisted.test.ts. Its new-demand policy is unresolved (C12).
 */
import { expect, vi } from 'vitest'
import {
  BasicIndex,
  IR,
  createCollection,
  createTransaction,
} from '@tanstack/db'
import { persistedCollectionOptions } from '../src'
import { oracleAssertion } from '../../db/tests/oracle-assertion-adapter'
import {
  atPersistedOracleCheckpoint,
  cleanupPersistedOracle,
  createDeferred,
  createEventGate,
  recordedStorageId,
} from './persisted-support'
import {
  expectedFollowerCallerOutcomes,
  expectedReacquisition,
  expectedRetainedFollowerCaller,
  followerCallerViolations,
  followerReacquisitionError,
  followerReacquisitionViolations,
} from './follower-rotation-oracle'

import type { LoadSubsetOptions, SyncConfig } from '@tanstack/db'
import type {
  PersistedCollectionCoordinator,
  PersistedStorageTarget,
  PersistenceAdapter,
  ProtocolEnvelope,
  TxCommitted,
} from '../src'
import type {
  FollowerCallerObservation,
  ReacquisitionObservation,
  RotatedReacquisitionHistory,
  VersionedRow,
} from './follower-rotation-oracle'

export type FollowerReadEntry = {
  kind:
    `caller invoked` | `adapter entered` | `adapter returned` | `gate released`
  group?: `a` | `b` | `c`
  storageId?: string
}

export const assertRotatedReacquisition = async (
  history: RotatedReacquisitionHistory,
  reached?: () => void,
  rejected?: (retired: boolean) => void,
  characterizeSupersedingLeader?: (observation: {
    outcome: `pending` | `fulfilled` | `rejected`
    cEnsures: number
    c: number | undefined
  }) => void,
  retiredHeld?: () => void,
  holdApplication?: () => void,
  failedDemandObserved?: () => void,
  observeReadEntries?: (
    checkpoint: `first old read held` | `history settled`,
    entries: ReadonlyArray<FollowerReadEntry>,
  ) => void,
  // Calibration fault: replace only the recorded original-caller outcome.
  // Normal production histories retain the actual continuation's observation.
  receivedCaller?: (
    group: `a` | `b`,
    observation: FollowerCallerObservation,
  ) => FollowerCallerObservation,
) => {
  const errors = vi.spyOn(console, `error`).mockImplementation(() => {})
  const warnings = vi.spyOn(console, `warn`).mockImplementation(() => {})
  const collectionId = `follower-reacquire-${Math.random().toString(36).slice(2)}`
  const oldStorageId =
    history.recoveryControl === `unmanaged` ? collectionId : `reacquire-old`
  const newStorageId = `reacquire-new`
  const supersedingStorageId = `reacquire-superseding`
  const durable = new Map<string, Map<string, VersionedRow>>([
    [oldStorageId, new Map()],
    [newStorageId, new Map()],
    [supersedingStorageId, new Map()],
  ])
  let subscriber: ((message: ProtocolEnvelope<unknown>) => void) | undefined
  const seqs = new Map<string, number>()
  const ownerCommits = (storageId: string, row: VersionedRow) => {
    const seq = (seqs.get(storageId) ?? 0) + 1
    seqs.set(storageId, seq)
    durable.get(storageId)!.set(row.id, row)
    const payload: TxCommitted = {
      type: `tx:committed`,
      term: 1,
      seq,
      txId: `owner-${storageId}-${seq}`,
      latestRowVersion: seq,
      requiresFullReload: false,
      changedRows: [{ key: row.id, value: row }],
      deletedKeys: [],
    }
    subscriber?.({
      v: 1,
      dbName: `test-db`,
      collectionId: storageId,
      senderId: `owner`,
      ts: Date.now(),
      payload,
    })
  }
  type Reply = {
    resolve: () => void
    reject: (error: unknown) => void
  }
  const initialReplies = new Map<string, Reply>()
  const unmanagedRefreshReplies: Array<Reply> = []
  const replies = new Map<string, Reply>()
  const supersedingReplies = new Map<string, Reply>()
  let ensures = 0
  let cEnsures = 0
  const groupOf = (options: LoadSubsetOptions) => {
    const where = options.where as IR.Func | undefined
    const value = where?.args[1] as IR.Value | undefined
    return value?.value as `a` | `b` | `c` | undefined
  }
  const duringReads = history.trigger === `claim-lost-during-reads`
  const heldInitialTransport = history.trigger === `initial-transport-held`
  const crossingOriginalLoads = duringReads || heldInitialTransport
  const firstReads = createDeferred()
  const firstReadEntered = createDeferred()
  const readEntries: Array<FollowerReadEntry> = []
  const sourceRestartEntered = createDeferred()
  const firstRestartEntered = createDeferred()
  const firstRestart = createEventGate()
  // The hook promise may reject after a newer recovery already owns the same
  // sync run. Its identity is not a coordinator RPC's result identity.
  let restartCalls = 0
  void firstRestart.promise.catch(() => undefined)
  const releaseSourceRestart = createDeferred()
  const releaseFreshIndex = createDeferred()
  let freshIndexReached = false
  const releaseRecoveryRead = createDeferred()
  const recoveryReadAbort = new AbortController()
  let holdRecoveryRead = false
  let recoveryReadReached = false
  let blockingLoad: Promise<true | void> | undefined
  const rotationGates = new Map(
    [newStorageId, supersedingStorageId].map((storageId) => [
      storageId,
      { reached: false, release: createDeferred() },
    ]),
  )
  const holdRotation = async (storageId: string) => {
    const gate = rotationGates.get(storageId)!
    gate.reached = true
    await gate.release.promise
  }
  let reads = 0
  let claimLost = false
  let rotations = 0
  const adapter = {
    loadSubset: async (
      target: PersistedStorageTarget,
      options: LoadSubsetOptions,
    ): Promise<Array<{ key: string; value: VersionedRow }>> => {
      const storageId = recordedStorageId(target)
      readEntries.push({
        kind: `adapter entered`,
        group: groupOf(options),
        storageId,
      })
      if (holdRecoveryRead && groupOf(options) === `c`) {
        recoveryReadReached = true
        await releaseRecoveryRead.promise
      }
      if (duringReads && ++reads <= 2) {
        firstReadEntered.resolve()
        await firstReads.promise
        claimLost = true
      }
      const rows = Array.from(
        [...durable.get(recordedStorageId(target))!.values()].filter(
          (row) => !groupOf(options) || row.group === groupOf(options),
        ),
        (value) => ({ key: value.id, value: { ...value } }),
      )
      readEntries.push({
        kind: `adapter returned`,
        group: groupOf(options),
        storageId,
      })
      return rows
    },
    claimCacheGeneration: async () => ({
      storageCollectionId: oldStorageId,
      claimId: `reacquire-claim`,
      expiresAtMs: Date.now() + 60_000,
    }),
    renewCacheGenerationClaim: async () =>
      claimLost ? undefined : Date.now() + 60_000,
    rotateCacheGeneration: async () => {
      claimLost = false
      const storageCollectionId =
        ++rotations > 1 && history.supersededResult
          ? supersedingStorageId
          : newStorageId
      if (
        history.overlappingRotation?.boundary === `rotation` ||
        history.recoveryControl === `local-leader`
      )
        await holdRotation(storageCollectionId)
      return {
        storageCollectionId,
        claimId: `reacquire-claim-${rotations + 1}`,
        expiresAtMs: Date.now() + 60_000,
      }
    },
    releaseCacheGenerationClaim: async () => {},
    loadResumeSnapshot: () =>
      Promise.resolve({
        rows: [],
        keySet: { status: `consistent` },
        collectionMetadata: [],
        latestTerm: 0,
        latestSeq: 0,
        latestRowVersion: 0,
        resetEpoch: 0,
      }),
    applyCommittedTx: async () => {},
    ensureIndex: async (target: PersistedStorageTarget) => {
      const storageId = recordedStorageId(target)
      if (
        history.overlappingRotation?.boundary === `index` &&
        rotationGates.has(storageId)
      )
        await holdRotation(storageId)
      if (history.oldRejectionDuringIndex && storageId === newStorageId) {
        freshIndexReached = true
        await releaseFreshIndex.promise
      }
    },
  } as unknown as PersistenceAdapter
  if (history.recoveryControl === `unmanaged`) {
    // An adapter without any managed-generation methods is a supported
    // collaborator. Scoped recovery cannot prove a different storage route.
    delete adapter.claimCacheGeneration
    delete adapter.renewCacheGenerationClaim
    delete adapter.rotateCacheGeneration
    delete adapter.releaseCacheGenerationClaim
  }
  let leader = false
  const coordinator = {
    getNodeId: () => `follower`,
    subscribe: (
      _collectionId: string,
      onMessage: (message: ProtocolEnvelope<unknown>) => void,
    ) => {
      subscriber = onMessage
      return () => {
        subscriber = undefined
      }
    },
    publish: () => {},
    isLeader: () => leader,
    ensureLeadership: async () => {},
    requestEnsurePersistedIndex: async () => {},
    // The owner commits the demand's row into the requesting generation
    // and broadcasts it before it replies. In the new generation the
    // driver releases the reply; a later refetch finds nothing new.
    requestEnsureRemoteSubset: (
      storageId: string,
      options: LoadSubsetOptions,
    ) => {
      ensures++
      const group = groupOf(options)
      if (!group) return Promise.resolve()
      if (storageId === oldStorageId) {
        if (
          history.recoveryControl === `unmanaged` &&
          initialReplies.has(group)
        ) {
          // Recovery can request another source acquisition on the same
          // unmanaged route. Keep that source work held without authoring a
          // second write: a request alone is not a provider change.
          return new Promise<void>((resolve, reject) => {
            unmanagedRefreshReplies.push({ resolve, reject })
          })
        }
        ownerCommits(oldStorageId, { id: `${group}-row`, group, v: 1 })
        if (heldInitialTransport)
          return new Promise<void>((resolve, reject) => {
            initialReplies.set(group, { resolve, reject })
          })
        return Promise.resolve()
      }
      if (storageId === supersedingStorageId) {
        if (supersedingReplies.has(group)) return Promise.resolve()
        ownerCommits(storageId, { id: `${group}-row`, group, v: 4 })
        return new Promise<void>((resolve, reject) => {
          supersedingReplies.set(group, { resolve, reject })
        })
      }
      if (group === `c`) cEnsures++
      if (replies.has(group) || (group === `c` && cEnsures > 1))
        return Promise.resolve()
      ownerCommits(newStorageId, { id: `${group}-row`, group, v: 2 })
      // The new demand's ensure answers at once; the follower must still
      // hold its rows until reacquisition ends.
      if (group === `c` && !history.retiredNewDemand) return Promise.resolve()
      return new Promise<void>((resolve, reject) => {
        replies.set(group, { resolve, reject })
      })
    },
    requestReleaseRemoteSubset: async () => {},
    registerRemoteSubsetOwner: () => () => {},
    requestApplyCommittedTx: (_collectionId: string, tx: TxCommitted) =>
      Promise.resolve({
        type: `rpc:applyCommittedTx:res`,
        rpcId: tx.txId,
        ok: true,
        term: tx.term,
        seq: tx.seq,
        latestRowVersion: tx.seq,
      }),
    pullSince: (storageId: string) =>
      Promise.resolve({
        type: `rpc:pullSince:res`,
        rpcId: `reacquire-pull`,
        ok: true,
        latestTerm: 1,
        latestSeq: seqs.get(storageId) ?? 0,
        latestRowVersion: seqs.get(storageId) ?? 0,
        requiresFullReload: true,
        changedKeys: [],
        deletedKeys: [],
      }),
  } as unknown as PersistedCollectionCoordinator
  let sourceParams: SyncConfig<VersionedRow, string>[`sync`] extends (
    params: infer P,
  ) => unknown
    ? P
    : never
  const options = persistedCollectionOptions<VersionedRow, string>({
    id: collectionId,
    getKey: (row) => row.id,
    persistence: { adapter, coordinator },
    syncMode: `on-demand`,
    sync: {
      sync: (params) => {
        sourceParams = params
        // A ready source: only a ready Collection can carry the failed
        // reacquisition as its failure reason.
        params.markReady()
        return {
          loadSubset: () => Promise.resolve(),
          restartAfterScopedRecovery: history.restartFailure
            ? async (cacheRotated) => {
                const call = ++restartCalls
                await cacheRotated
                if (call === 1) {
                  firstRestartEntered.resolve()
                  await firstRestart.promise
                }
              }
            : history.demandBeforeSourceRestart
              ? async (cacheRotated) => {
                  await cacheRotated
                  sourceRestartEntered.resolve()
                  await releaseSourceRestart.promise
                }
              : () => {},
        }
      },
    },
  })
  const deferredReceipts: Array<Promise<void>> = []
  let held = false
  const sync = options.sync.sync
  options.sync.sync = (controls) =>
    sync({
      ...controls,
      commit(signal) {
        const receipt = controls.commit(signal)
        if (held && receipt !== true) deferredReceipts.push(receipt)
        return receipt
      },
    })
  const source = createCollection(options)
  if (
    history.oldRejectionDuringIndex ||
    history.overlappingRotation?.boundary === `index`
  )
    source.createIndex((row) => row.group, { indexType: BasicIndex })
  source.startSyncImmediate()
  const releaseApplication = createDeferred()
  let applicationHold: Promise<unknown> | undefined
  let versionAtNewLoadSettlement: number | undefined
  let newLoad: `pending` | `fulfilled` | `rejected` = `pending`
  const observe = (): ReacquisitionObservation => ({
    rows: {
      a: source.get(`a-row`)?.v,
      b: source.get(`b-row`)?.v,
      c: source.get(`c-row`)?.v,
    },
    ...(history.newDemand ? { newLoad } : {}),
    status:
      source.status === `crashed`
        ? `crashed`
        : source.health.error
          ? `stopped`
          : source.health.failureReason
            ? `retrying`
            : `healthy`,
  })
  const compare = (checkpoint: string, expected: ReacquisitionObservation) =>
    oracleAssertion(checkpoint, () =>
      expect(followerReacquisitionViolations(observe(), expected)).toEqual([]),
    )
  const turn = () => new Promise((resolve) => setTimeout(resolve, 0))
  const settle = async () => {
    for (let i = 0; i < 8; i++) await turn()
  }
  const demand = (group: `a` | `b` | `c`): LoadSubsetOptions => ({
    where: new IR.Func(`eq`, [new IR.PropRef([`group`]), new IR.Value(group)]),
  })
  const demands = { a: demand(`a`), b: demand(`b`), c: demand(`c`) }
  const retirement = new AbortController()
  if (history.retirement === `abort` || history.failedDemand === `abort`)
    demands.b.signal = retirement.signal
  const load = (group: `a` | `b` | `c`) =>
    source._sync.loadSubset(demands[group])
  const beginCrossingLoad = () => {
    void Promise.resolve(load(`c`)).then(
      () => {
        versionAtNewLoadSettlement = source.base.get(`c-row`)?.v
        newLoad = `fulfilled`
      },
      () => (newLoad = `rejected`),
    )
  }
  const crossing = new Map<`a` | `b`, FollowerCallerObservation>()
  const currentFailures = new Map<`a` | `b`, { error: unknown }>()
  const recordCaller = (
    group: `a` | `b`,
    observation: FollowerCallerObservation,
  ) =>
    crossing.set(
      group,
      receivedCaller ? receivedCaller(group, observation) : observation,
    )
  const recoveryStarts: Array<Promise<void>> = []
  const startRecovery = () => {
    const recovery = sourceParams!.metadata!.persistence!.startScopedRecovery!()
    recoveryStarts.push(recovery)
    void recovery.catch(() => undefined)
    return recovery
  }
  let hasPrimaryFailure = false
  try {
    if (crossingOriginalLoads) {
      // Each original caller still owns a load when the old route is replaced.
      // Record the actual settlement and the row visible in that continuation.
      const originalGroups = history.recoveryControl
        ? [history.order[0]]
        : ([`a`, `b`] as const)
      for (const group of originalGroups) {
        crossing.set(group, { outcome: `pending` })
        readEntries.push({ kind: `caller invoked`, group })
        void Promise.resolve(load(group)).then(
          () =>
            recordCaller(group, {
              outcome: `fulfilled`,
              visibleVersion: source.get(`${group}-row`)?.v,
            }),
          (error: unknown) =>
            recordCaller(group, { outcome: `rejected`, error }),
        )
      }
      if (heldInitialTransport) {
        await vi.waitFor(() =>
          expect(initialReplies.size).toBe(originalGroups.length),
        )
        if (history.recoveryControl === `unmanaged`) {
          // A separate cancellable demand holds a real adapter read, keeping
          // recovery pending while the unchanged-route rejection is delivered.
          holdRecoveryRead = true
          blockingLoad = Promise.resolve(
            source._sync.loadSubset({
              ...demands.c,
              signal: recoveryReadAbort.signal,
            }),
          )
          void blockingLoad.catch(() => undefined)
          await vi.waitFor(() => expect(recoveryReadReached).toBe(true))
        }
        if (history.recoveryControl === `local-leader`) leader = true
        if (history.recoveryControl !== `current-route`) void startRecovery()
      } else {
        // Hydration owns the apply mutex through the adapter's await. This
        // checkpoint establishes two invoked callers and the first held old
        // read; it deliberately does not require parallel adapter calls.
        await atPersistedOracleCheckpoint(
          firstReadEntered.promise,
          `the first old-generation read entered its hold`,
        )
        observeReadEntries?.(
          `first old read held`,
          readEntries.map((entry) => ({ ...entry })),
        )
        readEntries.push({ kind: `gate released` })
        firstReads.resolve()
      }
    } else {
      for (const group of [`a`, `b`] as const) await load(group)
      await settle()
      expect(observe().rows).toEqual({ a: 1, b: 1 })
      void startRecovery()
    }
    if (history.restartFailure) {
      // #2139's generation fence gives only the current recovery authority.
      // We observe the runtime and the next demand; the obsolete recovery's
      // own returned promise may fulfill or reject without selecting policy.
      await atPersistedOracleCheckpoint(
        firstRestartEntered.promise,
        `the first restart hook is pending after its cache rotated`,
      )
      const failure = new Error(`the held source restart failed`)
      if (history.restartFailure === `current`) {
        firstRestart.reject(failure)
        const [outcome] = await Promise.allSettled(recoveryStarts)
        reached?.()
        oracleAssertion(`a current restart failure remains terminal`, () => {
          expect(outcome?.status).toBe(`rejected`)
          if (outcome?.status === `rejected`)
            expect(outcome.reason).toBe(failure)
          expect(source.status).toBe(`crashed`)
        })
        await oracleAssertion(
          `later demand receives the current restart error`,
          () => expect(Promise.resolve(load(`c`))).rejects.toBe(failure),
        )
        return
      }
      await startRecovery()
      await vi.waitFor(() => expect(supersedingReplies.size).toBe(2), {
        timeout: 2_000,
      })
      const rejectObsolete = async () => {
        firstRestart.reject(failure)
        await Promise.allSettled([recoveryStarts[0]])
        await settle()
        reached?.()
      }
      if (history.restartFailure === `before-current-result`) {
        await rejectObsolete()
        compare(
          `obsolete restart failure cannot terminalize pending current acquisition`,
          expectedReacquisition(history, 0),
        )
      }
      for (const group of history.order)
        supersedingReplies.get(group)!.resolve()
      await vi.waitFor(() => {
        expect(source.get(`a-row`)?.v).toBe(4)
        expect(source.get(`b-row`)?.v).toBe(4)
      })
      const current = expectedReacquisition(history, 2)
      compare(
        `current acquisition applied before obsolete hook settles`,
        current,
      )
      if (history.restartFailure === `after-current-result`)
        await rejectObsolete()
      compare(`obsolete restart failure preserves the current runtime`, current)
      // A healthy-looking final snapshot alone is insufficient. The current
      // route must still admit work and apply a later source-authored result.
      const next = Promise.resolve(load(`c`))
      void next.catch(() => undefined)
      await vi.waitFor(() => expect(supersedingReplies.has(`c`)).toBe(true))
      supersedingReplies.get(`c`)!.resolve()
      await atPersistedOracleCheckpoint(next, `a later current demand settles`)
      oracleAssertion(
        `a later demand still applies from the current owner`,
        () => {
          expect(source.get(`c-row`)?.v).toBe(4)
          expect(source.status).toBe(`ready`)
          expect(source.health.failureReason).toBeNull()
          expect(source.health.error).toBeNull()
        },
      )
      return
    }
    if (history.recoveryControl) {
      const group = history.order[0]
      const originalError = new Error(`original routed acquisition failed`)
      const currentError = new Error(`current local source acquisition failed`)
      if (history.recoveryControl === `local-leader`)
        await vi.waitFor(
          () => expect(rotationGates.get(newStorageId)!.reached).toBe(true),
          { timeout: 2_000 },
        )
      initialReplies.get(group)!.reject(originalError)
      await turn()
      for (let i = 0; i < (history.recoveryControlIdleTurns ?? 0); i++)
        await turn()
      recoveryReadAbort.abort()
      releaseRecoveryRead.resolve()
      rotationGates.get(newStorageId)!.release.resolve()
      await Promise.all(recoveryStarts)
      await blockingLoad?.catch(() => undefined)
      if (history.recoveryControl === `local-leader`)
        await vi.waitFor(() => expect(replies.has(group)).toBe(true))
      await settle()
      const unestablished = expectedReacquisition(history, 0)
      // Ordinary current-route failure may follow already committed rows.
      // It still rejects its load; this control claims only caller settlement.
      if (history.recoveryControl !== `current-route`)
        compare(`recovery has no applied current acquisition`, unestablished)
      const compareCaller = (
        checkpoint: string,
        failures: ReadonlyArray<unknown>,
        replacementHeld: boolean,
      ) =>
        oracleAssertion(checkpoint, () =>
          expect(
            expectedFollowerCallerOutcomes(
              unestablished,
              group,
              failures,
              replacementHeld,
            ).map((expected) =>
              followerCallerViolations(crossing.get(group), expected),
            ),
          ).toContainEqual([]),
        )
      compareCaller(
        `a failed retained acquisition cannot become successful settlement`,
        [originalError],
        history.recoveryControl === `local-leader`,
      )
      if (history.recoveryControl === `local-leader`) {
        replies.get(group)!.reject(currentError)
        await settle()
        compare(
          `current local acquisition failure keeps rows unestablished`,
          expectedReacquisition(history, {
            settled: [group],
            noticeApplied: false,
          }),
        )
        compareCaller(
          `failed current source leaves a failed retained caller`,
          [originalError, currentError],
          false,
        )
      }
      reached?.()
      return
    }
    if (history.overlappingRotation) {
      const schedule = history.overlappingRotation
      const firstGate = rotationGates.get(newStorageId)!
      const currentGate = rotationGates.get(supersedingStorageId)!
      await vi.waitFor(() => expect(firstGate.reached).toBe(true), {
        timeout: 2_000,
      })
      const oldError = new Error(`retired original owner failed`)
      const currentError = new Error(`current superseding owner failed`)
      const rejectOld = async () => {
        initialReplies.get(history.order[0])!.reject(oldError)
        // The first recovery remains held while the old rejection crosses a
        // task boundary. Extra generated turns vary timing without observing
        // or demanding any particular private mutex reservation.
        await turn()
        for (let i = 0; i < schedule.idleTurns; i++) await turn()
      }
      if (schedule.rejection === `before-supersession`) await rejectOld()
      const currentRecovery = startRecovery()
      if (schedule.rejection === `after-supersession`) await rejectOld()
      firstGate.release.resolve()
      await vi.waitFor(() => expect(currentGate.reached).toBe(true), {
        timeout: 2_000,
      })
      await settle()
      const pending = expectedReacquisition(history, 0)
      compare(
        `overlapping replacement is held before current acquisition`,
        pending,
      )
      const compareCallers = (
        checkpoint: string,
        current: ReacquisitionObservation,
        failure?: { error: unknown },
      ) => {
        for (const group of [`a`, `b`] as const)
          oracleAssertion(`${checkpoint}: ${group}`, () =>
            expect(
              followerCallerViolations(
                crossing.get(group),
                expectedRetainedFollowerCaller(current, group, failure),
              ),
            ).toEqual([]),
          )
      }
      compareCallers(
        `original callers wait through overlapping rotations`,
        pending,
      )
      currentGate.release.resolve()
      await currentRecovery
      await vi.waitFor(() => expect(supersedingReplies.size).toBe(2), {
        timeout: 2_000,
      })
      await settle()
      compare(
        `current owner results remain held after overlapping rotations`,
        pending,
      )
      compareCallers(
        `current owner results still hold original callers`,
        pending,
      )
      const settled: Array<`a` | `b`> = []
      for (const group of history.order) {
        const reply = supersedingReplies.get(group)!
        if (history.fails === group) reply.reject(currentError)
        else reply.resolve()
        settled.push(group)
        await settle()
        compare(
          `current owner result after overlapping rotations`,
          expectedReacquisition(history, {
            settled,
            noticeApplied: false,
          }),
        )
      }
      const current = expectedReacquisition(history, 2)
      const failure =
        history.fails === `none` ? undefined : { error: currentError }
      compareCallers(
        `current acquisition decides the retained callers`,
        current,
        failure,
      )
      // The other initial transport is still held at current settlement.
      // Its eventual result cannot reverse either current rows or exact error.
      const obsolete = initialReplies.get(history.order[1])!
      if (history.supersededResult === `reject`) obsolete.reject(oldError)
      else obsolete.resolve()
      await settle()
      compare(
        `obsolete transport cannot change the overlapping replacement`,
        current,
      )
      compareCallers(
        `obsolete transport cannot change caller settlement`,
        current,
        failure,
      )
      reached?.()
      return
    }
    if (history.oldRejectionDuringIndex) {
      await vi.waitFor(() => expect(freshIndexReached).toBe(true), {
        timeout: 2_000,
      })
      const group = history.order[0]
      initialReplies
        .get(group)!
        .reject(new Error(`retired owner failed during fresh indexing`))
      await settle()
      reached?.()
      oracleAssertion(
        `an old error during fresh indexing does not settle a retained caller`,
        () => expect(crossing.get(group)?.outcome).toBe(`pending`),
      )
      releaseFreshIndex.resolve()
    }
    if (history.demandBeforeSourceRestart) {
      await sourceRestartEntered.promise
      if (history.oldResultDuringRestart) {
        const group = history.order[0]
        const oldResult = initialReplies.get(group)!
        if (history.oldResultDuringRestart === `resolve`) oldResult.resolve()
        else oldResult.reject(new Error(`obsolete owner failed during restart`))
        await settle()
        reached?.()
        oracleAssertion(
          `old transport cannot settle a retained caller while source restart waits`,
          () => expect(crossing.get(group)?.outcome).toBe(`pending`),
        )
      }
      if (history.newDemand || history.retiredNewDemand) {
        beginCrossingLoad()
        await vi.waitFor(() => expect(cEnsures).toBe(1))
      }
      if (history.retiredNewDemand) source._sync.unloadSubset(demands.c)
      releaseSourceRestart.resolve()
    }
    await vi.waitFor(
      () => expect(replies.size).toBe(history.retiredNewDemand ? 3 : 2),
      { timeout: 2_000 },
    )
    if (
      !history.oldResultDuringRestart &&
      !history.retiredNewDemand &&
      !history.oldRejectionDuringIndex
    )
      reached?.()
    await settle()
    if (crossingOriginalLoads) {
      oracleAssertion(
        `original loads wait for reacquisition after claim loss`,
        () =>
          expect([...crossing.values()].map(({ outcome }) => outcome)).toEqual([
            `pending`,
            `pending`,
          ]),
      )
    }
    if (history.newDemand && !history.demandBeforeSourceRestart)
      beginCrossingLoad()
    if (holdApplication) {
      await vi.waitFor(() => expect(cEnsures).toBe(1))
      const optimistic = createTransaction({
        mutationFn: () => releaseApplication.promise,
      })
      optimistic.mutate(() =>
        source.insert({ id: `optimistic-gate`, group: `local`, v: 0 }),
      )
      applicationHold = optimistic.when(`settled`)
      void applicationHold.catch(() => undefined)
      held = true
    }
    if (history.fails === `released`) {
      // Releasing the same demand twice must be idempotent.
      if (history.retirement === `abort`) retirement.abort()
      else {
        source._sync.unloadSubset(demands.b)
        source._sync.unloadSubset(demands.b)
      }
    }
    await settle()
    // Checkpoint: both reacquisitions are in flight.
    compare(
      `both retained owner results held`,
      expectedReacquisition(history, 0),
    )
    if (history.supersededResult) {
      // The same demand survives, but the authored results now belong to a
      // different generation. Complete those before delivering the old result.
      await startRecovery()
      await vi.waitFor(() => expect(supersedingReplies.size).toBe(2), {
        timeout: 2_000,
      })
      compare(
        `superseding follower holds its own owner results`,
        expectedReacquisition(history, 0),
      )
      for (const group of history.order) {
        const result = supersedingReplies.get(group)!
        if (history.fails === group) {
          result.reject(new Error(`current generation failed`))
        } else {
          result.resolve()
        }
        await settle()
      }
      const expected = expectedReacquisition(history, 2)
      compare(`superseding follower after current results`, expected)
      if (crossingOriginalLoads && history.fails === `none`)
        oracleAssertion(
          `original callers settle from the superseding follower while old results are held`,
          () => {
            for (const group of [`a`, `b`] as const)
              expect(crossing.get(group)).toEqual({
                outcome: `fulfilled`,
                visibleVersion: expected.rows[group],
              })
          },
        )
      const obsolete = (heldInitialTransport ? initialReplies : replies).get(
        history.order[0],
      )!
      if (history.supersededResult === `reject`) {
        obsolete.reject(new Error(`superseded generation failed`))
      } else {
        obsolete.resolve()
      }
      await settle()
      compare(
        `superseded owner result cannot change current rows or health`,
        expected,
      )
      retiredHeld?.()
      return
    }
    if (characterizeSupersedingLeader) {
      leader = true
      await startRecovery()
      await settle()
      leader = false
      let outcome: `pending` | `fulfilled` | `rejected` = `pending`
      void Promise.resolve(load(`c`)).then(
        () => (outcome = `fulfilled`),
        () => (outcome = `rejected`),
      )
      await settle()
      // Checkpoint: the superseded reacquisition no longer holds notices.
      // The node stays in scoped recovery with nothing reacquiring, so the
      // owner's notice for c is handled by one refetch instead of waiting
      // in the queue forever; the untrusted generation shows no row.
      characterizeSupersedingLeader({
        outcome,
        cEnsures,
        c: source.get(`c-row`)?.v,
      })
      for (const reply of replies.values()) reply.resolve()
      return
    }
    const settledGroups: Array<`a` | `b`> = []
    let noticeApplied = false
    let heldObserved = false
    for (const [index, group] of history.order.entries()) {
      if (index === 1 && history.noticeBetween) {
        ownerCommits(newStorageId, { id: `a-row`, group: `a`, v: 3 })
        noticeApplied = true
        await settle()
      }
      if (
        history.fails === `released` &&
        group === `b` &&
        history.retiredSettlement
      ) {
        // Keep the obsolete transport pending through the retained-success cut.
        continue
      }
      if (history.fails === `released` && group === `b`) {
        replies
          .get(group)!
          .reject(
            followerReacquisitionError(
              history.errorRepresentation ?? `abort-error`,
            ),
          )
      } else if (
        history.fails === group ||
        history.fails === `both` ||
        (group === `a` && history.retainedFailure === true)
      ) {
        const error =
          history.errorRepresentation === undefined
            ? new Error(`reacquire ${group} failed`)
            : followerReacquisitionError(history.errorRepresentation)
        currentFailures.set(group, { error })
        replies.get(group)!.reject(error)
      } else replies.get(group)!.resolve()
      settledGroups.push(group)
      await settle()
      if (history.fails === `released` && group === `b`) rejected?.(true)
      else if (
        history.fails === group ||
        history.fails === `both` ||
        (group === `a` && history.retainedFailure === true)
      )
        rejected?.(false)
      if (holdApplication && settledGroups.length === 2) {
        if (deferredReceipts.length === 0)
          throw new Error(
            `Receiving premise missing: a deferred Collection receipt`,
          )
        compare(
          `owner replies delivered while application is held`,
          expectedReacquisition(history, {
            settled: settledGroups,
            noticeApplied: false,
            applicationHeld: true,
          }),
        )
        releaseApplication.resolve()
        await applicationHold
        await Promise.all(deferredReceipts)
        await settle()
        oracleAssertion(`crossing load fulfills with its applied row`, () =>
          expect(versionAtNewLoadSettlement).toBe(
            expectedReacquisition(history, 2).rows.c,
          ),
        )
        holdApplication()
      }
      // Checkpoint: after each settlement.
      compare(
        `owner result delivered`,
        expectedReacquisition(history, {
          settled: settledGroups,
          noticeApplied,
        }),
      )
    }
    if (history.failedDemand) {
      if (history.failedDemand === `abort`) retirement.abort()
      if (history.failedDemand === `release`)
        source._sync.unloadSubset(demands.b)
      ownerCommits(newStorageId, { id: `a-row`, group: `a`, v: 3 })
      await settle()
      failedDemandObserved?.()
      compare(
        `a later owner write follows the remaining demand obligations`,
        expectedReacquisition(history, {
          settled: settledGroups,
          noticeApplied: true,
          failedDemandRetired: history.failedDemand !== `retain`,
        }),
      )
    }
    if (history.retiredSettlement) {
      // Both result obligations ended: a settled, b retired. Its transport
      // remains pending; no later reply supplies this publication premise.
      compare(
        `retained result applied while retired transport waits`,
        expectedReacquisition(history, {
          settled: settledGroups,
          noticeApplied,
        }),
      )
      heldObserved = true
      if (history.retiredSettlement === `resolve`) replies.get(`b`)!.resolve()
      else if (history.retiredSettlement === `reject`)
        replies
          .get(`b`)!
          .reject(
            followerReacquisitionError(history.errorRepresentation ?? `error`),
          )
      await settle()
      compare(
        `after obsolete transport outcome`,
        expectedReacquisition(history, {
          settled: settledGroups,
          noticeApplied,
        }),
      )
    }
    if (history.retiredNewDemand) {
      const before = source.health.failureReason?.errors.map(
        ({ message }) => message,
      )
      oracleAssertion(
        `retained failure is present before the fresh demand's late result`,
        () => expect(before).toEqual([`reacquire a failed`]),
      )
      replies.get(`c`)!.resolve()
      await settle()
      reached?.()
      oracleAssertion(
        `a retired fresh demand cannot clear another demand's failure`,
        () =>
          expect(
            source.health.failureReason?.errors.map(({ message }) => message),
          ).toEqual(before),
      )
    }
    if (duringReads || history.oldRejectionDuringIndex) {
      for (const [group, observation] of crossing) {
        const failure = currentFailures.get(group)
        if (!failure || (history.fails === `released` && group === `b`))
          continue
        oracleAssertion(
          `failed original caller follows the current acquisition`,
          () =>
            expect(
              followerCallerViolations(
                observation,
                expectedRetainedFollowerCaller(
                  expectedReacquisition(history, 2),
                  group,
                  failure,
                ),
              ),
            ).toEqual([]),
        )
      }
    }
    if (
      (duringReads || history.oldRejectionDuringIndex) &&
      !history.retainedFailure &&
      (history.fails === `none` || history.fails === `released`)
    ) {
      for (const [group, observation] of crossing) {
        if (history.fails === `released` && group === `b`) continue
        oracleAssertion(
          `original load settles with its applied row after claim loss`,
          () => {
            expect(observation.outcome).toBe(`fulfilled`)
            // Version 2 establishes the load. An intervening version 3 is also
            // valid for a once it has applied.
            expect(
              group === `a` && history.noticeBetween ? [2, 3] : [2],
            ).toContain(observation.visibleVersion)
          },
        )
      }
    }
    if (history.demandBeforeSourceRestart && history.newDemand) {
      oracleAssertion(`crossing demand uses its one fresh acquisition`, () => {
        expect(cEnsures).toBe(1)
        expect(versionAtNewLoadSettlement).toBe(
          expectedReacquisition(history, 2).rows.c,
        )
      })
    }
    // Credit only a completed checked history, never a failed/shrunk prefix.
    if (heldObserved) retiredHeld?.()
    // Two acquisitions and two reacquisitions, a new demand's ensure, plus
    // one refresh per held notice when recovery stays; a refetch loop
    // exceeds the bound.
    oracleAssertion(`bounded reacquisition work`, () =>
      expect(ensures).toBeLessThanOrEqual(16),
    )
    observeReadEntries?.(
      `history settled`,
      readEntries.map((entry) => ({ ...entry })),
    )
  } catch (error) {
    hasPrimaryFailure = true
    throw error
  } finally {
    await cleanupPersistedOracle(
      [
        async () => {
          releaseSourceRestart.resolve()
          firstRestart.resolve()
          releaseFreshIndex.resolve()
          recoveryReadAbort.abort()
          releaseRecoveryRead.resolve()
          for (const gate of rotationGates.values()) gate.release.resolve()
          releaseApplication.resolve()
          await applicationHold
        },
        () => {
          for (const reply of initialReplies.values()) reply.resolve()
          for (const reply of unmanagedRefreshReplies) reply.resolve()
          for (const reply of replies.values()) reply.resolve()
          for (const reply of supersedingReplies.values()) reply.resolve()
        },
        () =>
          history.restartFailure
            ? Promise.allSettled(recoveryStarts)
            : Promise.all(recoveryStarts),
        () => blockingLoad?.catch(() => undefined),
        () => source.cleanup(),
        () => errors.mockRestore(),
        () => warnings.mockRestore(),
      ],
      hasPrimaryFailure,
    )
  }
}
