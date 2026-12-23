/**
 * # Do raw subscriptions follow applied transactions during replay?
 *
 * This oracle owns replay publication for a Collection subscription under
 * hostile timing, checked on every intermediate `subscribeChanges` batch and on
 * the public rows, error, and readiness. It owns
 * `src/collection/subscription.ts` and `src/collection/ordered-snapshots.ts`.
 *
 * ```ts
 * begin(); truncate(); write(row); commit() // → the truncate's deletes, then each accepted partial replacement's rows, reach the callback as they apply
 *                                           // → a later load failure retracts no applied write
 * subscription.requestSnapshot({ where })   // → its keys are skipped by the next ordered local snapshot, when it runs during a pending replay
 * collection.cleanup()                      // → retires the sync run; its obsolete replay work cannot publish
 * ```
 *
 * The maintainer decision in
 * `docs/contributing/oracle-reviews/2026-10-30-raw-collection-publication-decision.md`
 * gives raw Collection subscribers each applied transaction. A truncate
 * publishes its deletes; each accepted partial replacement publishes its rows.
 * A later load failure does not retract those writes. Complete graph-result
 * retention belongs to live queries, which this direct-subscription driver
 * does not judge.
 *
 * Before this revision, the model retained the old callback rows until replay
 * success, including after accepted writes and failures. The distinguishing
 * new prediction is empty callback rows after an applied truncate, followed
 * by the applied partial rows while sibling loads remain pending or fail.
 * Historical stronger-law RED evidence remains in the linked decision record.
 *
 * Scenario records retain competing attempts, settlement order, releases,
 * source writes, optimistic transactions, cleanup, and callback reentry.
 * Independent keyed maps compute each applied transaction's exact batch.
 * Real subscriptions, indexes and transactions supply observations. Load status,
 * original errors, stale signals and exact acquisition releases remain checked.
 * The primary lifecycle publication owner owns the broader public-read law;
 * this driver covers its direct-subscription replay schedules and selected-key
 * continuation. It does not establish real-provider or live-query behavior.
 */
import { fc } from '@fast-check/vitest'
import { afterEach, beforeEach, describe, expect } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { ReverseIndex } from '../src/indexes/reverse-index.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { DeduplicatedLoadSubset } from '../src/query/subset-dedupe.js'
import { createTransaction } from '../src/transactions.js'
import { valueOrderBy } from './collection-subscription-ordered-fixture.js'
import {
  isGeneratedOracleCampaign,
  oracleReplayRequested,
} from './oracle-config.js'
import { oracleProperty, pass, violation } from './oracle-property.js'
import { requirePublicationReach } from './collection-publication-reach-oracle.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
  rejectAt,
} from './oracle-assertion-adapter.js'
import { captureMicrotaskErrors, flushPromises } from './utils.js'
import {
  expectSameSubsetRequest,
  recordPublishedChanges,
  sortedChanges,
  sortedRows,
} from './collection-subscription-replay-support.js'
import {
  reconstructibleReplayScenarioArbitrary,
  replayScenarioArbitrary,
  rowsArbitrary,
} from './collection-subscription-replay-grammar-oracle.js'
import {
  checkReentry,
  reentryHistoryArbitrary,
  reentryLoadSlots,
  reentryModel,
  reentryStates,
  resolveReentryHistory,
  runReentryHistory,
} from './collection-subscription-replay-reentry-oracle.js'
import type {
  ReentryCheckpoint,
  ReentryHistory,
  ReentryLoad,
  ReentryStep,
} from './collection-subscription-replay-reentry-oracle.js'
import type {
  ReplayChange,
  ReplayRow,
} from './collection-subscription-replay-support.js'
import type {
  ReplayDemandId,
  ReplayLoad,
  ReplayScenario,
  SourceAction,
} from './collection-subscription-replay-grammar-oracle.js'
import type { Observation } from './oracle-property.js'
import type { Collection } from '../src/collection/index.js'
import type {
  ChangeMessageOrDeleteKeyMessage,
  LoadSubsetOptions,
  SyncConfig,
} from '../src/types.js'
import type { Scheduler } from 'fast-check'

type SourceWriteOrigin =
  | { type: `initial`; demandId: ReplayDemandId }
  | { type: `replay`; demandId: ReplayDemandId; attemptIndex: number }
  | { type: `ordinary` }

type SourceWrite = {
  origin: SourceWriteOrigin
  installed: boolean
  rows: ReadonlyArray<ReplayRow>
}

type SequentialReplayLoad = {
  rows: ReadonlyArray<ReplayRow>
  outcome: `return` | `throw` | `resolve` | `reject`
  // Rows of an ordinary source transaction applied after the load settles.
  after: ReadonlyArray<ReplayRow>
}

type SequentialReplayScenario = {
  initialRows: ReadonlyArray<ReplayRow>
  loads: ReadonlyArray<SequentialReplayLoad>
}

type CleanupRestartScenario = {
  oldOutcome: `resolve` | `reject`
  newOutcome: `resolve` | `reject`
  settleOldFirst: boolean
}

type SharedSubscriptionScenario = {
  outcome: `resolve` | `reject`
  releaseCountBeforeSettlement: 0 | 1 | 2
}

type OptimisticReplayScenario = {
  operation: `insert` | `update` | `delete`
  outcome: `resolve` | `reject`
  serverRetainsTarget: boolean
  initialValue: number
  optimisticValue: number
  serverValue: number
}

type PendingReplay = {
  attemptIndex: number
  load: ReplayLoad
  signal: AbortSignal | undefined
  deferred: ReturnType<typeof createDeferred<void>>
  error: Error
  wroteRows: boolean
  settled: boolean
}

const sequentialReplayScenarioArbitrary: fc.Arbitrary<SequentialReplayScenario> =
  fc.record({
    initialRows: rowsArbitrary,
    loads: fc.array(
      fc.record({
        rows: rowsArbitrary,
        outcome: fc.constantFrom(
          `return` as const,
          `throw` as const,
          `resolve` as const,
          `reject` as const,
        ),
        after: rowsArbitrary,
      }),
      { minLength: 1, maxLength: 3 },
    ),
  })

const cleanupRestartScenarioArbitrary: fc.Arbitrary<CleanupRestartScenario> =
  fc.record({
    oldOutcome: fc.constantFrom(`resolve` as const, `reject` as const),
    newOutcome: fc.constantFrom(`resolve` as const, `reject` as const),
    settleOldFirst: fc.boolean(),
  })

const sharedSubscriptionScenarioArbitrary: fc.Arbitrary<SharedSubscriptionScenario> =
  fc.record({
    outcome: fc.constantFrom(`resolve` as const, `reject` as const),
    releaseCountBeforeSettlement: fc.constantFrom(
      0 as const,
      1 as const,
      2 as const,
    ),
  })

const optimisticReplayScenarioArbitrary: fc.Arbitrary<OptimisticReplayScenario> =
  fc
    .record({
      operation: fc.constantFrom(
        `insert` as const,
        `update` as const,
        `delete` as const,
      ),
      outcome: fc.constantFrom(`resolve` as const, `reject` as const),
      serverRetainsTarget: fc.boolean(),
      values: fc.uniqueArray(fc.integer({ min: -3, max: 3 }), {
        minLength: 3,
        maxLength: 3,
      }),
    })
    .map(
      ({ operation, outcome, serverRetainsTarget, values }) => ({
        operation,
        outcome,
        serverRetainsTarget,
        initialValue: values[0]!,
        optimisticValue: values[1]!,
        serverValue: values[2]!,
      }),
      // Construction can change an operation without changing its legal
      // values. Recover the original record so membership and shrinking use
      // the same distinct-value and schedule grammar as ordinary generation.
      (value) => {
        if (typeof value !== `object` || value === null)
          throw new Error(`Expected an optimistic replay scenario`)
        const history = value as OptimisticReplayScenario
        return {
          operation: history.operation,
          outcome: history.outcome,
          serverRetainsTarget: history.serverRetainsTarget,
          values: [
            history.initialValue,
            history.optimisticValue,
            history.serverValue,
          ],
        }
      },
    )

function rowsById(
  rows: ReadonlyArray<ReplayRow>,
): Map<string | number, ReplayRow> {
  return new Map(rows.map((row) => [row.id, { ...row }]))
}

function publicationDiff(
  baseline: ReadonlyMap<string | number, ReplayRow>,
  finalRows: ReadonlyMap<string | number, ReplayRow>,
): Array<ReplayChange> {
  const changes: Array<ReplayChange> = []
  for (const [key, previousValue] of baseline) {
    const value = finalRows.get(key)
    if (!value) {
      changes.push({
        type: `delete`,
        key,
        value: { ...previousValue },
      })
    } else if (!Object.is(value.value, previousValue.value)) {
      // -0 and 0 are distinct row values.
      changes.push({
        type: `update`,
        key,
        value: { ...value },
        previousValue: { ...previousValue },
      })
    }
  }
  for (const [key, value] of finalRows) {
    if (!baseline.has(key)) {
      changes.push({ type: `insert`, key, value: { ...value } })
    }
  }
  return changes
}

const replayPublicationStates = [
  `applied truncate while replay loads are held`,
  `applied partial rows while replay loads are held`,
] as const
type ReplayPublicationState = (typeof replayPublicationStates)[number]

const replayCompletionProperty = `subscription-replay.completion`
const replayPublicationCounts = new Map<ReplayPublicationState, number>()
let countingReplayPublication = false
beforeEach(({ task }) => {
  countingReplayPublication =
    task.suite?.name === replayCompletionProperty &&
    isGeneratedOracleCampaign(task.name) &&
    !oracleReplayRequested()
  replayPublicationCounts.clear()
})
afterEach(({ task }) => {
  if (!countingReplayPublication || task.result?.errors?.length) return
  expect(
    replayPublicationStates.filter(
      (state) => !replayPublicationCounts.get(state),
    ),
    `missing replay publication reach: ${task.name}`,
  ).toEqual([])
  console.info(
    replayCompletionProperty,
    task.name,
    Object.fromEntries(replayPublicationCounts),
  )
})

async function runReplayScenario(
  scenario: ReplayScenario,
  reached?: (state: ReplayPublicationState) => void,
  sourceCheckpoint?: (index: number, signChanged: boolean) => void,
): Promise<void> {
  let begin!: () => void
  let write!: (
    message: ChangeMessageOrDeleteKeyMessage<ReplayRow, string>,
  ) => void
  let commit!: () => void
  let truncate!: () => void
  let loadCount = 0
  let unloadCount = 0
  const acquisitionCounts = new Map<
    LoadSubsetOptions,
    { acquisitions: number; releases: number }
  >()
  const queuedLoads: Array<{ attemptIndex: number; load: ReplayLoad }> = []
  const queuedReacquisitions = new Set<ReplayDemandId>()
  const pendingReplays: Array<PendingReplay> = []
  const sourceRows = new Map<string | number, ReplayRow>()
  let rawPublicationStart: number | undefined
  const expectedRawBatches: Array<Array<ReplayChange>> = []
  const sourceWrites: Array<SourceWrite> = []
  const expectedSourceWrites: Array<SourceWrite> = []
  const demandWheres = new Map(
    scenario.demandIds.map((demandId) => [
      demandId,
      new Func(`eq`, [new PropRef([`id`]), new Value(demandId)]),
    ]),
  )
  const demandIdByWhere = new Map<
    NonNullable<LoadSubsetOptions[`where`]>,
    ReplayDemandId
  >([...demandWheres].map(([demandId, where]) => [where, demandId]))
  const requestByDemand = new Map<ReplayDemandId, LoadSubsetOptions>()
  const activeDemandIds = new Set(scenario.demandIds)

  const recordExpectedSourceWrite = (
    rows: ReadonlyArray<ReplayRow>,
    origin: SourceWriteOrigin,
    installed: boolean,
  ) => {
    expectedSourceWrites.push({
      origin,
      installed,
      rows: rows.map((row) => ({ ...row })),
    })
  }

  const assertSourceWrites = () => {
    oracleAssertion(`exact source writes`, () =>
      expect(sourceWrites).toEqual(expectedSourceWrites),
    )
  }

  const applyRows = (
    rows: ReadonlyArray<ReplayRow>,
    origin: SourceWriteOrigin,
    signal?: AbortSignal,
  ): boolean => {
    const installed = !signal?.aborted
    sourceWrites.push({
      origin,
      installed,
      rows: rows.map((row) => ({ ...row })),
    })
    if (!installed || rows.length === 0) return installed
    const before = new Map(sourceRows)
    begin()
    for (const row of rows) {
      write({
        type: sourceRows.has(row.id) ? `update` : `insert`,
        value: { ...row },
      })
    }
    commit()
    for (const row of rows) sourceRows.set(row.id, { ...row })
    if (rawPublicationStart !== undefined) recordRawTransaction(before)
    return true
  }

  const collection: Collection<ReplayRow, string | number> =
    createCollection<ReplayRow>({
      id: `subscription-replay-oracle`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync: (params) => {
          begin = params.begin
          write = params.write
          commit = params.commit
          truncate = params.truncate
          params.markReady()
          return {
            loadSubset: (options) => {
              loadCount++
              const counts = acquisitionCounts.get(options) ?? {
                acquisitions: 0,
                releases: 0,
              }
              counts.acquisitions++
              acquisitionCounts.set(options, counts)
              const demandId =
                options.where === undefined
                  ? undefined
                  : demandIdByWhere.get(options.where)
              if (demandId === undefined) {
                throw new Error(`Subset request did not preserve its demand`)
              }

              if (!requestByDemand.has(demandId)) {
                requestByDemand.set(demandId, options)
                applyRows(
                  scenario.initialRows.filter(({ id }) => id === demandId),
                  { type: `initial`, demandId },
                )
                return true
              }

              const queuedIndex = queuedLoads.findIndex(
                ({ load }) => load.demandId === demandId,
              )
              if (queuedIndex === -1) {
                if (queuedReacquisitions.delete(demandId)) {
                  expectSameSubsetRequest(
                    options,
                    requestByDemand.get(demandId)!,
                  )
                  return true
                }
                throw new Error(`Replay load was not queued for ${demandId}`)
              }
              const [queued] = queuedLoads.splice(queuedIndex, 1)
              if (!queued) throw new Error(`Replay queue changed unexpectedly`)
              expectSameSubsetRequest(options, requestByDemand.get(demandId)!)
              const pending: PendingReplay = {
                attemptIndex: queued.attemptIndex,
                load: queued.load,
                signal: options.signal,
                deferred: createDeferred<void>(),
                error: new Error(`Replay rejected`),
                wroteRows: false,
                settled: false,
              }
              pendingReplays.push(pending)
              return pending.deferred.promise
            },
            unloadSubset: (options) => {
              unloadCount++
              const counts = acquisitionCounts.get(options) ?? {
                acquisitions: 0,
                releases: 0,
              }
              counts.releases++
              acquisitionCounts.set(options, counts)
            },
          }
        },
      },
    })

  const visible = new Map<string | number, ReplayRow>()
  let publicationCount = 0
  const publicationBatches: Array<Array<ReplayChange>> = []
  const subscription = collection.subscribeChanges((changes) => {
    publicationCount++
    publicationBatches.push(recordPublishedChanges(visible, changes))
  })
  const reportedErrors: Array<unknown> = []
  subscription.on(`loadSubset:error`, ({ error }) => reportedErrors.push(error))
  let unsubscribed = false

  const assertPublished = (
    expected: ReadonlyMap<string | number, ReplayRow>,
  ) => {
    oracleAssertion(`initial subscriber rows`, () =>
      expect(sortedRows(visible)).toEqual(sortedRows(expected)),
    )
  }

  // Compute the batch from the authored transaction's effect on rows. Load
  // settlement and release can change readiness but add no row batch.
  const recordRawTransaction = (
    before: ReadonlyMap<string | number, ReplayRow>,
  ) => {
    const batch = publicationDiff(before, sourceRows)
    if (batch.length > 0) expectedRawBatches.push(batch)
  }

  const assertRawPublication = (checkpoint: string) => {
    oracleAssertion(checkpoint, () => {
      expect(sortedRows(visible)).toEqual(sortedRows(sourceRows))
      expect(
        publicationBatches.slice(rawPublicationStart).map(sortedChanges),
      ).toEqual(expectedRawBatches.map(sortedChanges))
    })
  }

  const assertSource = () => {
    const actual = rowsById(
      collection.toArray.map(({ id, value }) => ({ id, value })),
    )
    oracleAssertion(`direct Collection rows`, () =>
      expect(sortedRows(actual)).toEqual(sortedRows(sourceRows)),
    )
  }

  const applySourceAction = (action: SourceAction): boolean => {
    if (action.type === `request`) return false
    if (action.type === `delete`) {
      const previous = sourceRows.get(action.id)
      if (!previous) return false
      begin()
      write({ type: `delete`, key: action.id })
      commit()
      sourceRows.delete(action.id)
      expectedRawBatches.push([
        { type: `delete`, key: action.id, value: { ...previous } },
      ])
      return true
    }

    const previous = sourceRows.get(action.row.id)
    if (previous !== undefined && Object.is(previous.value, action.row.value))
      return false
    applyRows([action.row], { type: `ordinary` })
    return true
  }

  try {
    for (const demandId of scenario.demandIds) {
      subscription.requestSnapshot({
        optimizedOnly: false,
        where: demandWheres.get(demandId),
      })
      recordExpectedSourceWrite(
        scenario.initialRows.filter(({ id }) => id === demandId),
        { type: `initial`, demandId },
        true,
      )
      assertSourceWrites()
    }
    const expectedPublished = rowsById(
      scenario.initialRows.filter(({ id }) => activeDemandIds.has(id)),
    )
    assertPublished(expectedPublished)
    assertSource()
    rawPublicationStart = publicationCount
    let lastReportedError: Error | undefined
    let modelReplayState:
      | {
          pending: Set<number>
          currentAttemptIndex: number
        }
      | undefined

    // A new attempt supersedes the previous one, and its failure with it.
    // It aborts the older attempts' loads, and an abort ends a load
    // (maintainer decision): the replay no longer waits for them.
    const startModelAttempt = (
      state: NonNullable<typeof modelReplayState>,
      attemptIndex: number,
    ): void => {
      state.currentAttemptIndex = attemptIndex
      state.pending.clear()
    }

    const writeReplayRows = (
      pending: PendingReplay,
      isCurrent: boolean,
    ): void => {
      if (pending.wroteRows) return
      const load = pending.load
      recordExpectedSourceWrite(
        load.rows,
        {
          type: `replay`,
          demandId: load.demandId,
          attemptIndex: pending.attemptIndex,
        },
        isCurrent,
      )
      const installed = applyRows(
        load.rows,
        {
          type: `replay`,
          demandId: load.demandId,
          attemptIndex: pending.attemptIndex,
        },
        pending.signal,
      )
      pending.wroteRows = true
      oracleAssertion(`obsolete acquisition cannot write`, () =>
        expect(installed).toBe(isCurrent),
      )
      assertSourceWrites()
    }

    const settleReplay = async (replayIndex: number) => {
      const pending = pendingReplays[replayIndex]!
      const replayState = modelReplayState
      const load = pending.load
      const isCurrent =
        replayState !== undefined &&
        pending.attemptIndex === replayState.currentAttemptIndex &&
        activeDemandIds.has(load.demandId)
      pending.settled = true
      if (load.outcome === `resolve`) {
        writeReplayRows(pending, isCurrent)
        pending.deferred.resolve()
      } else {
        if (isCurrent) {
          lastReportedError = pending.error
        } else {
          oracleAssertion(`obsolete acquisition is aborted`, () =>
            expect(pending.signal?.aborted).toBe(true),
          )
        }
        pending.deferred.reject(pending.error)
      }
      replayState?.pending.delete(replayIndex)
      await flushPromises()
      assertSource()

      oracleAssertion(`subscription readiness after a load settles`, () =>
        expect(subscription.status).toBe(
          replayState && replayState.pending.size > 0
            ? `loadingSubset`
            : `ready`,
        ),
      )
      if (replayState?.pending.size === 0) modelReplayState = undefined
      assertRawPublication(`raw publication after a load settles`)
      oracleAssertion(`last reported load error identity`, () =>
        expect(subscription.lastError).toBe(lastReportedError),
      )
      oracleAssertion(`load error callback identity`, () =>
        expect(reportedErrors.at(-1)).toBe(lastReportedError),
      )
    }

    for (const [attemptIndex, attempt] of scenario.attempts.entries()) {
      modelReplayState ??= {
        pending: new Set(),
        currentAttemptIndex: attemptIndex,
      }
      startModelAttempt(modelReplayState, attemptIndex)

      for (const load of attempt.loads) {
        queuedLoads.push({ attemptIndex, load })
      }
      const firstReplayIndex = pendingReplays.length
      const beforeTruncate = new Map(sourceRows)
      begin()
      truncate()
      commit()
      sourceRows.clear()
      recordRawTransaction(beforeTruncate)
      await flushPromises()
      assertSource()
      if (beforeTruncate.size > 0 && pendingReplays.length > firstReplayIndex)
        reached?.(`applied truncate while replay loads are held`)
      assertRawPublication(`raw publication after applied truncate`)
      for (
        let replayIndex = firstReplayIndex;
        replayIndex < pendingReplays.length;
        replayIndex++
      ) {
        modelReplayState.pending.add(replayIndex)
        const pending = pendingReplays[replayIndex]!
        if (pending.load.writeBeforeSettlement) {
          writeReplayRows(pending, true)
        }
      }
      if (
        attemptIndex === scenario.attempts.length - 1 &&
        scenario.releaseOnLastAttempt !== undefined
      ) {
        const releasedDemand = scenario.releaseOnLastAttempt
        subscription.releaseSnapshot(demandWheres.get(releasedDemand)!)
        activeDemandIds.delete(releasedDemand)
        for (const replayIndex of modelReplayState.pending) {
          if (pendingReplays[replayIndex]?.load.demandId === releasedDemand) {
            modelReplayState.pending.delete(replayIndex)
          }
        }
        // Demand release changes ownership, never an applied row transaction.
        if (modelReplayState.pending.size === 0 && activeDemandIds.size === 0)
          modelReplayState = undefined
      }
      assertSource()
      if (sourceRows.size > 0 && modelReplayState?.pending.size)
        reached?.(`applied partial rows while replay loads are held`)
      assertRawPublication(`raw publication with replay loads pending`)
      oracleAssertion(`last reported load error identity`, () =>
        expect(subscription.lastError).toBe(lastReportedError),
      )
      oracleAssertion(`subscription readiness while replay is held`, () =>
        expect(subscription.status).toBe(
          modelReplayState && modelReplayState.pending.size > 0
            ? `loadingSubset`
            : `ready`,
        ),
      )

      for (const replayIndex of scenario.settlementOrder) {
        const replay = pendingReplays[replayIndex]
        if (
          replay &&
          !replay.settled &&
          scenario.settlementPhases[replayIndex] === attemptIndex
        ) {
          await settleReplay(replayIndex)
        }
      }
    }

    oracleAssertion(`every current replay load settled`, () =>
      expect(modelReplayState?.pending.size ?? 0).toBe(0),
    )

    for (const [actionIndex, action] of scenario.afterSettlement.entries()) {
      if (action.type === `request`) {
        queuedReacquisitions.add(action.demandId)
        activeDemandIds.add(action.demandId)
        subscription.requestSnapshot({
          optimizedOnly: false,
          where: demandWheres.get(action.demandId),
        })
        // Every already-published source key is reserved. A repeated explicit
        // snapshot still delivers its empty selection batch.
        expectedRawBatches.push([])
      }
      const previous =
        action.type === `put` ? sourceRows.get(action.row.id)?.value : undefined
      const applied = applySourceAction(action)
      if (applied && action.type === `put`) {
        recordExpectedSourceWrite([action.row], { type: `ordinary` }, true)
        assertSourceWrites()
      }
      assertSource()
      assertRawPublication(`raw publication after ${action.type}`)
      sourceCheckpoint?.(
        actionIndex,
        applied &&
          action.type === `put` &&
          previous === 0 &&
          action.row.value === 0 &&
          !Object.is(previous, action.row.value),
      )
    }

    subscription.unsubscribe()
    unsubscribed = true
    oracleAssertion(`balanced acquisition and release counts`, () =>
      expect(unloadCount).toBe(loadCount),
    )
    for (const counts of acquisitionCounts.values()) {
      oracleAssertion(`every acquisition released once`, () =>
        expect(counts).toEqual({ acquisitions: 1, releases: 1 }),
      )
    }
    assertSourceWrites()
  } finally {
    for (const replay of pendingReplays) {
      if (!replay.settled) replay.deferred.resolve()
    }
    await flushPromises()
    if (!unsubscribed) subscription.unsubscribe()
    await collection.cleanup()
  }
}

async function runSequentialReplayScenario(
  scenario: SequentialReplayScenario,
  options: {
    delayCallbacks?: boolean
    legacyLateCut?: boolean
    reached?: () => void
    reachedOrdinaryAfterFailure?: () => void
    // Calibration only: record a wrong answer that retracts the ordinary rows.
    retractOrdinary?: boolean
  } = {},
): Promise<void> {
  let begin!: () => void
  let write!: (
    message: ChangeMessageOrDeleteKeyMessage<ReplayRow, string>,
  ) => void
  let commit!: () => void
  let truncate!: () => void
  let nextLoad: SequentialReplayLoad | undefined
  let nextError: Error | undefined
  let initialLoad = true
  const sourceRows = new Map<string | number, ReplayRow>()
  const acquisitionCounts = new Map<
    LoadSubsetOptions,
    { acquisitions: number; releases: number }
  >()
  const pending: Array<{
    load: SequentialReplayLoad
    deferred: ReturnType<typeof createDeferred<void>>
    error: Error
  }> = []

  const applyRows = (rows: ReadonlyArray<ReplayRow>) => {
    if (rows.length === 0) return
    begin()
    for (const row of rows) {
      write({
        type: sourceRows.has(row.id) ? `update` : `insert`,
        value: { ...row },
      })
    }
    commit()
    for (const row of rows) sourceRows.set(row.id, { ...row })
  }

  const collection = createCollection<ReplayRow>({
    id: `sequential-replay-oracle`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (params) => {
        begin = params.begin
        write = params.write
        commit = params.commit
        truncate = params.truncate
        params.markReady()
        return {
          loadSubset: (options) => {
            if (initialLoad) {
              initialLoad = false
              applyRows(scenario.initialRows)
              acquisitionCounts.set(options, {
                acquisitions: 1,
                releases: 0,
              })
              return true
            }

            const load = nextLoad
            if (!load) throw new Error(`Sequential replay was not queued`)
            const error = nextError
            if (!error)
              throw new Error(`Sequential replay error was not queued`)
            nextLoad = undefined
            nextError = undefined
            applyRows(load.rows)
            // A throw is a rejection (maintainer decision): an acquisition
            // that core releases.
            acquisitionCounts.set(options, {
              acquisitions: 1,
              releases: 0,
            })
            if (load.outcome === `throw`) {
              throw error
            }
            if (load.outcome === `return`) return true
            const deferred = createDeferred<void>()
            pending.push({ load, deferred, error })
            return deferred.promise
          },
          unloadSubset: (options) => {
            const counts = acquisitionCounts.get(options)
            if (!counts) {
              throw new Error(`Released an acquisition that never returned`)
            }
            counts.releases++
          },
        }
      },
    },
  })
  const visible = new Map<string | number, ReplayRow>()
  let publicationCount = 0
  const publicationBatches: Array<Array<ReplayChange>> = []
  let holdingCallbacks = false
  const heldCallbacks: Array<Array<ReplayChange>> = []
  const deliver = (changes: Array<ReplayChange>) => {
    publicationCount++
    publicationBatches.push(recordPublishedChanges(visible, changes))
  }
  const releaseCallbacks = () => {
    holdingCallbacks = false
    for (const changes of heldCallbacks.splice(0)) deliver(changes)
  }
  const subscription = collection.subscribeChanges((changes) => {
    const recorded = changes.map((change) => ({
      type: change.type,
      key: change.key,
      value: { id: change.value.id, value: change.value.value },
      ...(change.previousValue === undefined
        ? {}
        : {
            previousValue: {
              id: change.previousValue.id,
              value: change.previousValue.value,
            },
          }),
    }))
    if (holdingCallbacks) heldCallbacks.push(recorded)
    else deliver(recorded)
  })
  const reportedErrors: Array<unknown> = []
  subscription.on(`loadSubset:error`, ({ error }) => reportedErrors.push(error))
  let unsubscribed = false

  try {
    subscription.requestSnapshot({ optimizedOnly: false })
    const expectedPublished = rowsById(scenario.initialRows)
    let expectedLastError: unknown
    let failedLoads = 0

    for (const load of scenario.loads) {
      const baseline = new Map(expectedPublished)
      const publicationBefore = publicationCount
      const pendingBefore = pending.length
      const expectedError = new Error(
        load.outcome === `throw`
          ? `Synchronous replay failure`
          : `Asynchronous replay failure`,
      )
      holdingCallbacks =
        options.delayCallbacks === true &&
        (load.outcome === `resolve` || load.outcome === `reject`)
      nextLoad = load
      nextError = expectedError
      begin()
      truncate()
      commit()
      sourceRows.clear()
      await flushPromises()

      expectedPublished.clear()
      for (const row of load.rows) expectedPublished.set(row.id, { ...row })
      const expectedBatches = [
        publicationDiff(baseline, new Map()),
        publicationDiff(new Map(), expectedPublished),
      ].filter((batch) => batch.length > 0)
      const checkBatches = () =>
        expect(
          publicationBatches.slice(publicationBefore).map(sortedChanges),
        ).toEqual(expectedBatches.map(sortedChanges))
      if (load.outcome === `resolve` || load.outcome === `reject`) {
        if (!options.legacyLateCut)
          oracleAssertion(
            `raw sequential replay before acquisition settlement`,
            checkBatches,
          )
        options.reached?.()
      }
      const pendingLoad = pending[pendingBefore]
      if (load.outcome === `resolve`) pendingLoad?.deferred.resolve()
      if (load.outcome === `reject`) {
        pendingLoad?.deferred.reject(pendingLoad.error)
      }
      await flushPromises()
      releaseCallbacks()

      if (load.outcome === `throw` || load.outcome === `reject`)
        expectedLastError = expectedError
      oracleAssertion(
        `raw sequential replay publishes accepted transactions`,
        () =>
          expect(
            publicationBatches.slice(publicationBefore).map(sortedChanges),
          ).toEqual(expectedBatches.map(sortedChanges)),
      )
      oracleAssertion('existing comparison at 1016', () =>
        expect(sortedRows(visible)).toEqual(sortedRows(expectedPublished)),
      )
      oracleAssertion('existing comparison at 1017', () =>
        expect(
          sortedRows(
            rowsById(
              collection.toArray.map(({ id, value }) => ({ id, value })),
            ),
          ),
        ).toEqual(sortedRows(sourceRows)),
      )
      oracleAssertion('existing comparison at 1022', () =>
        expect(subscription.status).toBe(`ready`),
      )
      oracleAssertion('existing comparison at 1023', () =>
        expect(subscription.lastError).toBe(expectedLastError),
      )
      oracleAssertion('existing comparison at 1024', () =>
        expect(reportedErrors.at(-1)).toBe(expectedLastError),
      )
      if (load.outcome === `throw` || load.outcome === `reject`) failedLoads++
      // Each failed load reports its own error once; a later success or an
      // ordinary transaction reports nothing.
      oracleAssertion(
        `raw sequential replay reports each failed load once`,
        () => expect(reportedErrors).toHaveLength(failedLoads),
      )

      // An ordinary source transaction after the load settles publishes its
      // own batch. A failed acquisition does not retract it or block it, and
      // it does not clear the failure.
      if (load.after.length > 0) {
        const beforeOrdinary = new Map(expectedPublished)
        const publicationBeforeOrdinary = publicationCount
        applyRows(load.after)
        await flushPromises()
        for (const row of load.after) expectedPublished.set(row.id, { ...row })
        if (options.retractOrdinary)
          for (const row of load.after) visible.delete(row.id)
        if (load.outcome === `throw` || load.outcome === `reject`)
          options.reachedOrdinaryAfterFailure?.()
        const ordinaryBatches = [
          publicationDiff(beforeOrdinary, expectedPublished),
        ].filter((batch) => batch.length > 0)
        oracleAssertion(
          `raw sequential ordinary transaction after replay settlement`,
          () => {
            expect(
              publicationBatches
                .slice(publicationBeforeOrdinary)
                .map(sortedChanges),
            ).toEqual(ordinaryBatches.map(sortedChanges))
            expect(sortedRows(visible)).toEqual(sortedRows(expectedPublished))
            expect(subscription.status).toBe(`ready`)
            expect(subscription.lastError).toBe(expectedLastError)
            expect(reportedErrors).toHaveLength(failedLoads)
          },
        )
      }
    }

    subscription.unsubscribe()
    unsubscribed = true
    for (const counts of acquisitionCounts.values()) {
      oracleAssertion('existing comparison at 1030', () =>
        expect(counts).toEqual({ acquisitions: 1, releases: 1 }),
      )
    }
  } finally {
    for (const load of pending) load.deferred.resolve()
    await flushPromises()
    if (!unsubscribed) subscription.unsubscribe()
    await collection.cleanup()
  }
}

async function runCleanupRestartScenario(
  scenario: CleanupRestartScenario,
): Promise<void> {
  const syncRuns: Array<{
    begin: () => void
    write: (message: ChangeMessageOrDeleteKeyMessage<ReplayRow, string>) => void
    commit: () => void
  }> = []
  const loads: Array<{
    syncRunGeneration: number
    deferred: ReturnType<typeof createDeferred<void>>
  }> = []
  let nextSyncRunGeneration = 0
  const collection = createCollection<ReplayRow>({
    id: `cleanup-restart-oracle`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    startSync: true,
    sync: {
      sync: ({ begin, write, commit, markReady }) => {
        const syncRunGeneration = nextSyncRunGeneration++
        syncRuns.push({ begin, write, commit })
        markReady()
        return {
          loadSubset: () => {
            const deferred = createDeferred<void>()
            loads.push({ syncRunGeneration, deferred })
            return deferred.promise
          },
        }
      },
    },
  })

  const settle = async (loadIndex: number, outcome: `resolve` | `reject`) => {
    const load = loads[loadIndex]!
    if (outcome === `resolve`) load.deferred.resolve()
    else {
      load.deferred.reject(
        new Error(`sync run ${load.syncRunGeneration} failed`),
      )
    }
    await flushPromises()
  }

  try {
    const oldResult = collection._sync.loadSubset({})
    oracleAssertion('existing comparison at 1087', () =>
      expect(oldResult).toBeInstanceOf(Promise),
    )
    if (oldResult instanceof Promise) void oldResult.catch(() => {})
    oracleAssertion('existing comparison at 1089', () =>
      expect(collection.isLoadingSubset).toBe(true),
    )

    await collection.cleanup()
    oracleAssertion('existing comparison at 1092', () =>
      expect(collection.isLoadingSubset).toBe(false),
    )

    collection.startSyncImmediate()
    const newResult = collection._sync.loadSubset({})
    oracleAssertion('existing comparison at 1096', () =>
      expect(newResult).toBeInstanceOf(Promise),
    )
    if (newResult instanceof Promise) void newResult.catch(() => {})
    oracleAssertion('existing comparison at 1098', () =>
      expect(loads.map(({ syncRunGeneration }) => syncRunGeneration)).toEqual([
        0, 1,
      ]),
    )
    oracleAssertion('existing comparison at 1101', () =>
      expect(collection.isLoadingSubset).toBe(true),
    )

    const oldSyncRun = syncRuns[0]!
    oldSyncRun.begin()
    oldSyncRun.write({ type: `insert`, value: { id: `one`, value: 1 } })
    oldSyncRun.commit()
    oracleAssertion('existing comparison at 1107', () =>
      expect(collection.toArray).toEqual([]),
    )

    const currentSyncRun = syncRuns[1]!
    currentSyncRun.begin()
    currentSyncRun.write({ type: `insert`, value: { id: `two`, value: 2 } })
    currentSyncRun.commit()
    oracleAssertion('existing comparison at 1113', () =>
      expect(
        collection.toArray.map(({ id, value }) => ({ id, value })),
      ).toEqual([{ id: `two`, value: 2 }]),
    )

    const settlementOrder = scenario.settleOldFirst ? [0, 1] : [1, 0]
    const outcomes = [scenario.oldOutcome, scenario.newOutcome] as const
    let newSettled = false
    for (const loadIndex of settlementOrder) {
      await settle(loadIndex, outcomes[loadIndex]!)
      if (loadIndex === 1) newSettled = true
      oracleAssertion('existing comparison at 1123', () =>
        expect(collection.isLoadingSubset).toBe(!newSettled),
      )
      oracleAssertion('existing comparison at 1124', () =>
        expect(
          collection.toArray.map(({ id, value }) => ({ id, value })),
        ).toEqual([{ id: `two`, value: 2 }]),
      )
    }
  } finally {
    for (const { deferred } of loads) deferred.resolve()
    await flushPromises()
    await collection.cleanup()
  }
}

async function expectScheduledReplaySettlementIsGenerationSafe(
  scheduler: Scheduler,
): Promise<void> {
  let begin!: () => void
  let write!: (
    message: ChangeMessageOrDeleteKeyMessage<ReplayRow, string>,
  ) => void
  let commit!: () => void
  let truncate!: () => void
  const loads: Array<{
    signal: AbortSignal | undefined
    outcome: Promise<void>
  }> = []
  const collection = createCollection<ReplayRow>({
    id: `scheduled-replay-settlement`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    sync: {
      sync: (actions) => {
        begin = actions.begin
        write = actions.write
        commit = actions.commit
        truncate = actions.truncate
        actions.markReady()
        return {
          loadSubset: ({ signal }) => {
            const replayAttemptGeneration = loads.length + 1
            const outcome = scheduler
              .schedule(
                Promise.resolve(),
                `replay-attempt-${replayAttemptGeneration}`,
              )
              .then(() => {
                if (signal?.aborted) return
                begin()
                write({
                  type: `insert`,
                  value: { id: `one`, value: replayAttemptGeneration },
                })
                commit()
              })
            loads.push({ signal, outcome })
            return outcome
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const visible = new Map<string | number, ReplayRow>()
  const subscription = collection.subscribeChanges((changes) => {
    recordPublishedChanges(visible, changes)
  })

  try {
    subscription.requestSnapshot({ optimizedOnly: false })
    begin()
    truncate()
    commit()
    await flushPromises()

    oracleAssertion('existing comparison at 1196', () =>
      expect(loads).toHaveLength(2),
    )
    oracleAssertion('existing comparison at 1197', () =>
      expect(loads[0]!.signal?.aborted).toBe(true),
    )

    await scheduler.waitAll()
    await Promise.all(loads.map(({ outcome }) => outcome))
    await flushPromises()

    oracleAssertion('existing comparison at 1203', () =>
      expect(sortedRows(visible)).toEqual([{ id: `one`, value: 2 }]),
    )
    oracleAssertion('existing comparison at 1204', () =>
      expect(subscription.status).toBe(`ready`),
    )
    oracleAssertion('existing comparison at 1205', () =>
      expect(subscription.lastError).toBeUndefined(),
    )
  } finally {
    if (scheduler.count() > 0) await scheduler.waitAll()
    await Promise.allSettled(loads.map(({ outcome }) => outcome))
    subscription.unsubscribe()
    await collection.cleanup()
  }
}

async function runSharedSubscriptionScenario(
  scenario: SharedSubscriptionScenario,
): Promise<void> {
  let begin!: () => void
  let write!: (
    message: ChangeMessageOrDeleteKeyMessage<ReplayRow, string>,
  ) => void
  let commit!: () => void
  const transports = [createDeferred<void>(), createDeferred<void>()] as const
  const transportOptions: Array<LoadSubsetOptions> = []
  const unloads: Array<LoadSubsetOptions> = []
  const dedupe = new DeduplicatedLoadSubset({
    loadSubset: (options) => {
      const transport = transports[transportOptions.length]
      if (!transport) throw new Error(`unexpected transport`)
      transportOptions.push(options)
      return transport.promise
    },
  })
  const collection = createCollection<ReplayRow>({
    id: `shared-subscription-oracle`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (params) => {
        begin = params.begin
        write = params.write
        commit = params.commit
        params.markReady()
        return {
          loadSubset: dedupe.loadSubset,
          unloadSubset: (options) => unloads.push(options),
        }
      },
    },
  })
  const visible = [
    new Map<string | number, ReplayRow>(),
    new Map<string | number, ReplayRow>(),
  ] as const
  const subscribe = (rows: Map<string | number, ReplayRow>) =>
    collection.subscribeChanges((changes) => {
      for (const change of changes) {
        if (change.type === `delete`) rows.delete(change.key)
        else {
          rows.set(change.key, {
            id: change.value.id,
            value: change.value.value,
          })
        }
      }
    })
  const subscriptions = [subscribe(visible[0]), subscribe(visible[1])] as const
  const where = new Func(`eq`, [new PropRef([`id`]), new Value(`one`)])
  let firstUnsubscribed = false
  let secondUnsubscribed = false

  try {
    subscriptions[0].requestSnapshot({ where })
    subscriptions[1].requestSnapshot({ where })
    oracleAssertion('existing comparison at 1274', () =>
      expect(transportOptions).toHaveLength(2),
    )
    oracleAssertion('existing comparison at 1275', () =>
      expect(subscriptions[0].status).toBe(`loadingSubset`),
    )
    oracleAssertion('existing comparison at 1276', () =>
      expect(subscriptions[1].status).toBe(`loadingSubset`),
    )

    if (scenario.releaseCountBeforeSettlement >= 1) {
      subscriptions[0].unsubscribe()
      firstUnsubscribed = true
      oracleAssertion('existing comparison at 1281', () =>
        expect(transportOptions[0]?.signal?.aborted).toBe(true),
      )
      oracleAssertion('existing comparison at 1282', () =>
        expect(transportOptions[1]?.signal?.aborted).toBe(false),
      )
    }
    if (scenario.releaseCountBeforeSettlement === 2) {
      subscriptions[1].unsubscribe()
      secondUnsubscribed = true
      oracleAssertion('existing comparison at 1287', () =>
        expect(transportOptions[1]?.signal?.aborted).toBe(true),
      )
    }

    const failure = new Error(`shared transport failed`)
    if (scenario.outcome === `resolve`) {
      if (transportOptions.some(({ signal }) => !signal?.aborted)) {
        begin()
        write({ type: `insert`, value: { id: `one`, value: 1 } })
        commit()
      }
      for (const transport of transports) transport.resolve()
    } else {
      transports.forEach((transport, index) =>
        transport.reject(
          transportOptions[index]?.signal?.aborted
            ? new DOMException(`obsolete`, `AbortError`)
            : failure,
        ),
      )
    }
    await flushPromises()

    if (!secondUnsubscribed) {
      oracleAssertion('existing comparison at 1310', () =>
        expect(subscriptions[1].status).toBe(`ready`),
      )
      oracleAssertion('existing comparison at 1311', () =>
        expect(subscriptions[1].lastError).toBe(
          scenario.outcome === `reject` ? failure : undefined,
        ),
      )
      oracleAssertion('existing comparison at 1314', () =>
        expect([...visible[1].values()]).toEqual(
          scenario.outcome === `resolve` ? [{ id: `one`, value: 1 }] : [],
        ),
      )
    } else {
      oracleAssertion('existing comparison at 1318', () =>
        expect(subscriptions[1].lastError).toBeUndefined(),
      )
      oracleAssertion('existing comparison at 1319', () =>
        expect([...visible[1].values()]).toEqual([]),
      )
    }
    if (firstUnsubscribed) {
      oracleAssertion('existing comparison at 1322', () =>
        expect(subscriptions[0].lastError).toBeUndefined(),
      )
    } else {
      oracleAssertion('existing comparison at 1324', () =>
        expect(subscriptions[0].lastError).toBe(
          scenario.outcome === `reject` ? failure : undefined,
        ),
      )
    }

    if (!firstUnsubscribed) {
      subscriptions[0].unsubscribe()
      firstUnsubscribed = true
    }
    if (!secondUnsubscribed) {
      subscriptions[1].unsubscribe()
      secondUnsubscribed = true
    }
    oracleAssertion('existing comparison at 1337', () =>
      expect(unloads).toHaveLength(2),
    )
    oracleAssertion('existing comparison at 1338', () =>
      expect(new Set(unloads).size).toBe(2),
    )
  } finally {
    for (const transport of transports) transport.resolve()
    await flushPromises()
    if (!firstUnsubscribed) subscriptions[0].unsubscribe()
    if (!secondUnsubscribed) subscriptions[1].unsubscribe()
    await collection.cleanup()
  }
}

function applyOptimisticOperation(
  source: ReadonlyMap<string | number, ReplayRow>,
  scenario: OptimisticReplayScenario,
): Map<string | number, ReplayRow> {
  const result = new Map(
    [...source].map(([key, row]) => [key, { ...row }] as const),
  )
  if (scenario.operation === `insert`) {
    result.set(`two`, { id: `two`, value: scenario.optimisticValue })
  } else if (scenario.operation === `update`) {
    result.set(`one`, { id: `one`, value: scenario.optimisticValue })
  } else {
    result.delete(`one`)
  }
  return result
}

async function runOptimisticReplayScenario(
  scenario: OptimisticReplayScenario,
  options: {
    delayTruncate?: boolean
    legacyLateCut?: boolean
    reached?: () => void
  } = {},
): Promise<void> {
  let begin!: () => void
  let write!: (
    message: ChangeMessageOrDeleteKeyMessage<ReplayRow, string>,
  ) => void
  let commit!: () => true | Promise<void>
  let replayReceipt: true | Promise<void> = true
  let truncate!: () => void
  let loadCount = 0
  const replay = createDeferred<void>()
  const replayFailure = new Error(`optimistic replay failed`)
  const mutation = createDeferred<void>()
  const initialSource = rowsById([{ id: `one`, value: scenario.initialValue }])
  const replayRows =
    scenario.operation === `insert`
      ? [
          { id: `one` as const, value: scenario.serverValue },
          ...(scenario.serverRetainsTarget
            ? [{ id: `two` as const, value: scenario.serverValue }]
            : []),
        ]
      : scenario.serverRetainsTarget
        ? [{ id: `one` as const, value: scenario.serverValue }]
        : []
  const replaySource = rowsById(replayRows)
  const collection = createCollection<ReplayRow>({
    id: `optimistic-replay-${scenario.operation}-${scenario.outcome}`,
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (params) => {
        begin = params.begin
        write = params.write
        commit = params.commit
        truncate = params.truncate
        params.markReady()
        return {
          loadSubset: () => {
            loadCount++
            if (loadCount === 1) {
              begin()
              for (const row of initialSource.values()) {
                write({ type: `insert`, value: { ...row } })
              }
              commit()
              return true
            }
            // The load settles after its rows are visible.
            return replay.promise.then(async () => {
              await replayReceipt
            })
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const visible = new Map<string | number, ReplayRow>()
  const batches: Array<Array<ReplayChange>> = []
  let holdTruncate = false
  const heldCallbacks: Array<Array<ReplayChange>> = []
  const deliver = (changes: Array<ReplayChange>) =>
    batches.push(recordPublishedChanges(visible, changes))
  const subscription = collection.subscribeChanges((changes) => {
    const recorded = changes.map((change) => ({
      type: change.type,
      key: change.key,
      value: { id: change.value.id, value: change.value.value },
      ...(change.previousValue === undefined
        ? {}
        : {
            previousValue: {
              id: change.previousValue.id,
              value: change.previousValue.value,
            },
          }),
    }))
    if (holdTruncate) heldCallbacks.push(recorded)
    else deliver(recorded)
  })
  const transaction = createTransaction({
    mutationFn: () => mutation.promise,
  })
  void transaction.when(`settled`).catch(() => {})
  let unsubscribed = false

  try {
    subscription.requestSnapshot({ optimizedOnly: false })
    oracleAssertion('existing comparison at 1437', () =>
      expect(sortedRows(visible)).toEqual(sortedRows(initialSource)),
    )

    transaction.mutate(() => {
      if (scenario.operation === `insert`) {
        collection.insert({ id: `two`, value: scenario.optimisticValue })
      } else if (scenario.operation === `update`) {
        collection.update(`one`, (draft) => {
          draft.value = scenario.optimisticValue
        })
      } else {
        collection.delete(`one`)
      }
    })
    const optimisticBaseline = applyOptimisticOperation(initialSource, scenario)
    oracleAssertion('existing comparison at 1451', () =>
      expect(sortedRows(visible)).toEqual(sortedRows(optimisticBaseline)),
    )
    oracleAssertion('existing comparison at 1452', () =>
      expect(
        sortedRows(
          rowsById(collection.toArray.map(({ id, value }) => ({ id, value }))),
        ),
      ).toEqual(sortedRows(optimisticBaseline)),
    )
    batches.length = 0

    holdTruncate = options.delayTruncate === true
    begin()
    truncate()
    commit()
    await flushPromises()
    const afterTruncate = applyOptimisticOperation(new Map(), scenario)
    const truncateBatches = [
      [
        ...publicationDiff(optimisticBaseline, new Map()),
        ...publicationDiff(new Map(), afterTruncate),
      ],
    ].filter((batch) => batch.length > 0)
    if (!options.legacyLateCut) {
      oracleAssertion(
        `optimistic replay truncate before mutation settlement`,
        () => {
          expect(batches.map(sortedChanges)).toEqual(
            truncateBatches.map(sortedChanges),
          )
          expect(sortedRows(visible)).toEqual(sortedRows(afterTruncate))
        },
      )
    }
    options.reached?.()
    // A loadSubset adapter commits its request-scoped rows before its
    // promise settles. The persisting mutation holds them; they publish with
    // the drop of its optimistic state when it settles.
    begin()
    for (const row of replayRows) {
      write({ type: `insert`, value: { ...row } })
    }
    replayReceipt = commit()
    if (scenario.outcome === `resolve`) replay.resolve()
    else replay.reject(replayFailure)
    await flushPromises()
    holdTruncate = false
    for (const changes of heldCallbacks.splice(0)) deliver(changes)
    mutation.resolve()
    await transaction.when(`settled`)
    await flushPromises()
    await flushPromises()

    // Truncate releases the synced baseline and replays the optimistic
    // overlay. The held source write then publishes with overlay settlement.
    const expected = replaySource
    const expectedBatches = [
      [
        ...publicationDiff(optimisticBaseline, new Map()),
        ...publicationDiff(new Map(), afterTruncate),
      ],
      publicationDiff(afterTruncate, expected),
    ].filter((batch) => batch.length > 0)
    oracleAssertion('existing comparison at 1486', () =>
      expect(sortedRows(visible)).toEqual(sortedRows(expected)),
    )
    oracleAssertion('existing comparison at 1487', () =>
      expect(batches.map(sortedChanges)).toEqual(
        expectedBatches.map(sortedChanges),
      ),
    )
    oracleAssertion('existing comparison at 1490', () =>
      expect(subscription.lastError).toBe(
        scenario.outcome === `reject` ? replayFailure : undefined,
      ),
    )

    subscription.unsubscribe()
    unsubscribed = true
  } finally {
    replay.resolve()
    mutation.resolve()
    await flushPromises()
    if (!unsubscribed) subscription.unsubscribe()
    await collection.cleanup()
  }
}

/**
 * A truncate deletes the selected baseline. During source callback reentry,
 * a filtered snapshot selects its matching rows, the ordered snapshot selects
 * the first remaining ordered row, and the source batch supplies other keys.
 * Each key is delivered once; load settlement adds no row transaction.
 */
function predictFilteredReplay(
  rows: ReadonlyArray<{ id: string; value: number }>,
  initialPublicRows: ReadonlyMap<string, { id: string; value: number }>,
  selected: ReadonlySet<string>,
): {
  nextOrdered: { id: string; value: number } | undefined
  batches: Array<Array<string>>
} {
  const nextOrdered = rows
    .filter(({ value }) => value >= 1)
    .sort((left, right) => left.value - right.value)
    .find(({ id }) => !selected.has(id))
  const selectedAfterReentry = new Set([
    ...selected,
    ...(nextOrdered ? [nextOrdered.id] : []),
  ])
  return {
    nextOrdered,
    batches: [
      [...initialPublicRows.keys()].map((id) => `delete:${id}`),
      rows.filter(({ id }) => selected.has(id)).map(({ id }) => `insert:${id}`),
      nextOrdered ? [`insert:${nextOrdered.id}`] : [],
      rows
        .filter(({ id }) => !selectedAfterReentry.has(id))
        .map(({ id }) => `insert:${id}`),
    ].filter((batch) => batch.length > 0),
  }
}

async function runFilteredSnapshotReentry(): Promise<void> {
  type Row = { id: string; value: number }
  const rows: Array<Row> = [
    { id: `one`, value: 1 },
    { id: `two`, value: 2 },
    { id: `three`, value: 3 },
  ]
  // The filtered snapshot explicitly selects the first ordered key during
  // reentry, before the source transaction reaches this subscriber.
  const selectedDuringReentry = new Set(
    rows.filter(({ id }) => id === `one`).map(({ id }) => id),
  )
  const initialPublicRows = new Map<string, Row>([[`one`, rows[0]!]])
  const { nextOrdered, batches: expectedBatches } = predictFilteredReplay(
    rows,
    initialPublicRows,
    selectedDuringReentry,
  )
  const publicRows = new Map<string, Row>()

  let begin!: () => void
  let write!: (message: { type: `insert`; value: Row }) => void
  let commit!: () => void
  let truncate!: () => void
  const heldReplay = createDeferred<void>()
  const loadOptions: Array<LoadSubsetOptions> = []
  let holdReplayRequest = false
  let heldRequestCount = 0
  const collection = createCollection<Row>({
    id: `ordered-replay-mixed-snapshot-reentry`,
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    sync: {
      sync: (params) => {
        begin = params.begin
        write = params.write
        commit = params.commit
        truncate = params.truncate
        begin()
        for (const value of rows) write({ type: `insert`, value })
        commit()
        params.markReady()
        return {
          loadSubset: (options) => {
            loadOptions.push(options)
            if (
              holdReplayRequest &&
              options.orderBy !== undefined &&
              options.offset === 0 &&
              options.cursor === undefined
            ) {
              holdReplayRequest = false
              heldRequestCount++
              return heldReplay.promise
            }
            return true
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const index = collection.createIndex((row) => row.value, {
    indexType: BTreeIndex,
  })
  const orderBy = valueOrderBy()
  const whereOne = new Func(`eq`, [new PropRef([`id`]), new Value(`one`)])
  const batches: Array<Array<string>> = []
  const invalidChanges: Array<string> = []
  let armed = false
  let reentered = false
  const trigger = collection.subscribeChanges(
    (changes) => {
      if (!armed || !changes.some(({ type }) => type === `insert`)) return
      armed = false
      reentered = true
      target.requestSnapshot({ where: whereOne })
      target.requestLimitedSnapshot({ orderBy, limit: 1 })
    },
    { includeInitialState: false },
  )
  const target = collection.subscribeChanges((changes) => {
    if (changes.length === 0) return
    const batch: Array<string> = []
    for (const change of changes) {
      batch.push(`${change.type}:${change.key}`)
      if (change.type === `insert`) {
        if (publicRows.has(String(change.key)))
          invalidChanges.push(`duplicate insert:${change.key}`)
        publicRows.set(String(change.key), change.value)
      } else if (change.type === `delete`) {
        publicRows.delete(String(change.key))
      } else {
        publicRows.set(String(change.key), change.value)
      }
    }
    batches.push(batch)
  })
  target.setOrderByIndex(index)
  try {
    target.requestLimitedSnapshot({ orderBy, limit: 1 })
    oracleAssertion('existing comparison at 1702', () =>
      expect(batches).toEqual([[`insert:one`]]),
    )
    batches.length = 0

    target.requestSnapshot({
      where: new Func(`eq`, [new PropRef([`id`]), new Value(`missing`)]),
    })
    holdReplayRequest = true
    begin()
    truncate()
    commit()
    await flushPromises()
    oracleAssertion('existing comparison at 1713', () =>
      expect(heldRequestCount).toBe(1),
    )

    armed = true
    begin()
    for (const value of rows) write({ type: `insert`, value })
    commit()
    await flushPromises()

    oracleAssertion('existing comparison at 1721', () =>
      expect(reentered).toBe(true),
    )
    oracleAssertion('existing comparison at 1722', () =>
      expect(batches).toEqual(expectedBatches),
    )
    oracleAssertion('existing comparison at 1723', () =>
      expect(loadOptions.at(-1)).toMatchObject({ offset: 0 }),
    )
    oracleAssertion('existing comparison at 1724', () =>
      expect(loadOptions.at(-1)?.limit).toBeGreaterThanOrEqual(
        1 + selectedDuringReentry.size + Number(nextOrdered !== undefined),
      ),
    )
    oracleAssertion('existing comparison at 1727', () =>
      expect(loadOptions.at(-1)?.cursor?.lastKey).toBeUndefined(),
    )
    heldReplay.resolve()
    await flushPromises()
    oracleAssertion('existing comparison at 1730', () =>
      expect(batches).toEqual(expectedBatches),
    )
    oracleAssertion('existing comparison at 1733', () =>
      expect(invalidChanges).toEqual([]),
    )
    oracleAssertion('existing comparison at 1734', () =>
      expect([...publicRows.keys()].sort()).toEqual(
        rows.map(({ id }) => id).sort(),
      ),
    )
  } finally {
    heldReplay.resolve()
    trigger.unsubscribe()
    target.unsubscribe()
    await collection.cleanup()
  }
}

describe(`CollectionSubscription replay oracle`, () => {
  // An earlier subscriber may request snapshots during the source callback,
  // before the target subscription receives that same transaction.
  oracleProperty({
    id: `subscription-replay.filtered-reentry`,
    law: {
      statement: `A filtered snapshot selected during callback reentry excludes its key from the next ordered snapshot, and the raw subscriber receives each matching row once.`,
      authority: `Collection subscribeChanges contract; the replay laws stated above and the filtered-replay model.`,
      limits: `The one callback-reentry history with three static rows and one held replay request.`,
    },
    owns: [
      `src/collection/subscription.ts`,
      `src/collection/ordered-snapshots.ts`,
    ],
    histories: [
      `continues after a filtered snapshot selected during callback reentry`,
    ] as const,
    label: (name) => name,
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `subscription-replay.filtered-reentry`,
        plan,
        observe,
        runFilteredSnapshotReentry,
      ),
    check: forwardAssertionJudgment,
  })

  // The final put is the required cut. Earlier sign changes cannot supply it.
  // Fresh constructions retain the generated replay and source-action prefix.
  const zeroStates = [
    `appended positive-to-negative zero update`,
    `appended negative-to-positive zero update`,
  ]
  const zeroBuilder = `append an opposite-sign source update`
  const zeroLaw = `each generated replay publishes its appended signed-zero update`
  const appendZeroChange = (scenario: ReplayScenario): ReplayScenario => {
    const id = scenario.demandIds[0]!
    return {
      ...scenario,
      afterSettlement: [
        ...scenario.afterSettlement,
        { type: `put`, row: { id, value: 0 } },
        { type: `put`, row: { id, value: -0 } },
        { type: `put`, row: { id, value: 0 } },
      ],
    }
  }
  oracleProperty({
    id: `subscription-replay.signed-zero`,
    law: {
      statement: zeroLaw,
      authority: `2026-10-29 signed-zero row-value decision; ORC-015 required reach.`,
      limits: `The existing replay grammar followed by a sign-only source update.`,
    },
    owns: [`src/collection/subscription.ts`],
    histories: {
      arbitrary: reconstructibleReplayScenarioArbitrary.map(
        appendZeroChange,
        (value) => {
          if (typeof value !== `object` || value === null)
            throw new Error(`Expected a signed-zero replay history`)
          const history = value as ReplayScenario
          const suffix = history.afterSettlement.slice(-3)
          const id = history.demandIds[0]
          if (
            suffix.length !== 3 ||
            suffix.some(
              (action, index) =>
                action.type !== `put` ||
                action.row.id !== id ||
                !Object.is(action.row.value, index === 1 ? -0 : 0),
            )
          )
            throw new Error(`Missing signed-zero replay suffix`)
          return {
            ...history,
            afterSettlement: history.afterSettlement.slice(0, -3),
          }
        },
      ),
      fixedSeeds: [1756],
      runs: 30,
      states: zeroStates,
      constructed: [
        {
          name: zeroBuilder,
          enters: zeroStates,
          build: (history: ReplayScenario) =>
            appendZeroChange({
              ...history,
              afterSettlement: history.afterSettlement.slice(0, -3),
            }),
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(zeroLaw, plan, observe, () =>
        runReplayScenario(plan.history, undefined, (index, signChanged) => {
          const offset = index - (plan.history.afterSettlement.length - 2)
          if (offset >= 0 && signChanged) observe(zeroStates[offset]!, true)
        }),
      ),
    check: (_plan, observations, judgment) =>
      requirePublicationReach(observations, judgment, zeroStates, zeroLaw),
    reached: (_plan, observations) =>
      observations
        .filter(
          ({ checkpoint, value }) =>
            zeroStates.includes(checkpoint) && value === true,
        )
        .map(({ checkpoint }) => checkpoint),
    // A judgment-only check (forwardAssertionJudgment) passes a history
    // whose comparison passed even when a required cut is missing; these
    // calibrations show that the reach check rejects it.
    calibrations: [
      ...zeroStates.map((state) => ({
        name: `missing ${state} despite earlier sign changes`,
        law: zeroLaw,
        history: { constructed: zeroBuilder },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(({ checkpoint }) => checkpoint !== state),
      })),
      {
        // Precedence: a history interrupted by a semantic mismatch also
        // lacks its later cuts. The check must report the mismatch, with its
        // own checkpoint and difference, not the missing reach.
        name: `a semantic mismatch outranks the missing later reach`,
        law: zeroLaw,
        difference: `stale row at the applied truncate`,
        history: { constructed: zeroBuilder },
        driver: (plan, observe) =>
          recordAssertionJudgment(zeroLaw, plan, observe, async () => {
            await runReplayScenario(plan.history)
            rejectAt(
              `applied truncate`,
              new Error(`stale row at the applied truncate`),
            )
          }),
      },
    ],
  })
})

// The existing independent helper retains its model and comparison checkpoints.
oracleProperty({
  id: replayCompletionProperty,
  law: {
    statement: `Raw subscriptions publish applied source transactions and obsolete demand work cannot publish.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `The existing bounded scenario grammar and its public-row, error, readiness, and event checkpoints; no additional histories are claimed.`,
  },
  // What this oracle owns: the gap report judges every function in
  // collection/subscription.ts by this file's replay histories.
  owns: [
    `src/collection/subscription.ts`,
    `src/collection/ordered-snapshots.ts`,
  ],
  histories: {
    arbitrary: replayScenarioArbitrary,
    runs: 30,
    fixedSeeds: [1756],
    measured: replayPublicationStates,
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) => {
    const states = new Set<ReplayPublicationState>()
    return recordAssertionJudgment(
      `Raw subscriptions publish applied source transactions and obsolete demand work cannot publish.`,
      plan,
      observe,
      async () => {
        await runReplayScenario(plan.history, (state) => {
          if (states.has(state)) return
          states.add(state)
          observe(state, true)
          if (countingReplayPublication)
            replayPublicationCounts.set(
              state,
              (replayPublicationCounts.get(state) ?? 0) + 1,
            )
        })
      },
    )
  },
  check: forwardAssertionJudgment,
  reached: (_plan, observations) =>
    observations
      .filter(({ value }) => value === true)
      .map(({ checkpoint }) => checkpoint),
})

// Named regressions that the replay scenario grammar cannot take back: its
// arbitrary chains without an unmapper. Each replays the same driver and
// comparison as the generated completion campaign.
const replayFixedScenarios: ReadonlyArray<{
  name: string
  history: ReplayScenario
}> = [
  {
    name: `applies a truncate and a partial write during a held replay, then preserves a signed-zero update`,
    history: {
      initialRows: [{ id: `one`, value: 1 }],
      demandIds: [`one`],
      attempts: [
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 0 }],
              writeBeforeSettlement: true,
              outcome: `reject`,
            },
          ],
        },
      ],
      settlementOrder: [0],
      settlementPhases: [0],
      afterSettlement: [{ type: `put`, row: { id: `one`, value: -0 } }],
    },
  },
  {
    name: `publishes accepted source transactions through consecutive failed replays`,
    history: {
      initialRows: [
        { id: `one`, value: -2 },
        { id: `two`, value: 0 },
      ],
      demandIds: [`two`],
      attempts: [
        {
          loads: [
            {
              demandId: `two`,
              rows: [],
              outcome: `reject`,
              writeBeforeSettlement: true,
            },
          ],
        },
        {
          loads: [
            {
              demandId: `two`,
              rows: [],
              outcome: `reject`,
              writeBeforeSettlement: true,
            },
          ],
        },
        {
          loads: [
            {
              demandId: `two`,
              rows: [{ id: `two`, value: -2 }],
              outcome: `resolve`,
              writeBeforeSettlement: true,
            },
          ],
        },
      ],
      settlementOrder: [0, 2, 1],
      settlementPhases: [0, 1, 2],
      afterSettlement: [],
    },
  },
  {
    name: `retains a successful retry after retiring its failed peer`,
    history: {
      initialRows: [{ id: `two`, value: 0 }],
      demandIds: [`one`, `two`],
      attempts: [
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 1 }],
              outcome: `reject`,
              writeBeforeSettlement: false,
            },
            {
              demandId: `two`,
              rows: [{ id: `two`, value: -1 }],
              outcome: `reject`,
              writeBeforeSettlement: false,
            },
          ],
        },
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 2 }],
              outcome: `reject`,
              writeBeforeSettlement: true,
            },
            {
              demandId: `two`,
              rows: [{ id: `two`, value: 1 }],
              outcome: `resolve`,
              writeBeforeSettlement: false,
            },
          ],
        },
      ],
      settlementOrder: [3, 1, 0, 2],
      settlementPhases: [0, 0, 1, 1],
      releaseOnLastAttempt: `one`,
      afterSettlement: [{ type: `request`, demandId: `one` }],
    },
  },
  {
    name: `publishes a same-key source replacement after a failed replay`,
    history: {
      initialRows: [{ id: `one`, value: 1 }],
      demandIds: [`one`],
      attempts: [
        {
          loads: [{ demandId: `one`, rows: [], outcome: `reject` }],
        },
      ],
      settlementOrder: [0],
      settlementPhases: [0],
      afterSettlement: [{ type: `put`, row: { id: `one`, value: 2 } }],
    },
  },
  {
    name: `does not let an unpublished truncate delete suppress a later insert`,
    history: {
      initialRows: [],
      demandIds: [`two`, `one`],
      attempts: [
        {
          loads: [
            {
              demandId: `two`,
              rows: [{ id: `two`, value: -1 }],
              outcome: `resolve`,
            },
            { demandId: `one`, rows: [], outcome: `reject` },
          ],
        },
        {
          loads: [
            { demandId: `two`, rows: [], outcome: `resolve` },
            {
              demandId: `one`,
              rows: [{ id: `one`, value: -1 }],
              outcome: `resolve`,
            },
          ],
        },
      ],
      settlementOrder: [0, 1, 2, 3],
      settlementPhases: [0, 0, 1, 1],
      afterSettlement: [{ type: `put`, row: { id: `two`, value: 1 } }],
    },
  },
  {
    name: `lets the newest successful replay replace an older failed replay`,
    history: {
      initialRows: [{ id: `one`, value: 1 }],
      demandIds: [`one`],
      attempts: [
        {
          loads: [{ demandId: `one`, rows: [], outcome: `reject` }],
        },
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 2 }],
              outcome: `resolve`,
            },
          ],
        },
      ],
      settlementOrder: [1, 0],
      settlementPhases: [1, 1],
      afterSettlement: [],
    },
  },
  {
    name: `ignores an obsolete replay that settles after the newest replay`,
    history: {
      initialRows: [{ id: `one`, value: 0 }],
      demandIds: [`one`],
      attempts: [
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 1 }],
              outcome: `resolve`,
            },
          ],
        },
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 2 }],
              outcome: `resolve`,
            },
          ],
        },
      ],
      settlementOrder: [1, 0],
      settlementPhases: [1, 1],
      afterSettlement: [],
    },
  },
  {
    name: `releases every successful overlapping replay acquisition`,
    history: {
      initialRows: [],
      demandIds: [`one`],
      attempts: [
        {
          loads: [{ demandId: `one`, rows: [], outcome: `resolve` }],
        },
        {
          loads: [{ demandId: `one`, rows: [], outcome: `resolve` }],
        },
      ],
      settlementOrder: [1, 0],
      settlementPhases: [1, 1],
      afterSettlement: [],
    },
  },
  {
    name: `uses the newest complete multi-demand replay`,
    history: {
      initialRows: [{ id: `one`, value: 1 }],
      demandIds: [`one`, `two`],
      attempts: [
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 2 }],
              outcome: `resolve`,
            },
            { demandId: `two`, rows: [], outcome: `reject` },
          ],
        },
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 3 }],
              outcome: `resolve`,
            },
            {
              demandId: `two`,
              rows: [{ id: `two`, value: 4 }],
              outcome: `resolve`,
            },
          ],
        },
      ],
      settlementOrder: [2, 3, 0, 1],
      settlementPhases: [1, 1, 1, 1],
      afterSettlement: [],
    },
  },
  {
    name: `retains applied rows after their replay demand is released`,
    history: {
      initialRows: [{ id: `two`, value: 0 }],
      demandIds: [`one`, `two`],
      attempts: [
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 1 }],
              outcome: `reject`,
              writeBeforeSettlement: true,
            },
            {
              demandId: `two`,
              rows: [{ id: `two`, value: 2 }],
              outcome: `resolve`,
            },
          ],
        },
      ],
      settlementOrder: [0, 1],
      settlementPhases: [0, 0],
      releaseOnLastAttempt: `one`,
      afterSettlement: [{ type: `request`, demandId: `one` }],
    },
  },
  {
    // Reduced from the fixed replay corpus after removing release-time pruning.
    name: `refreshes a retained row when its final released demand is reacquired`,
    history: {
      initialRows: [{ id: `one`, value: 0 }],
      demandIds: [`one`],
      attempts: [
        {
          loads: [
            {
              demandId: `one`,
              rows: [{ id: `one`, value: 1 }],
              outcome: `resolve`,
              writeBeforeSettlement: true,
            },
          ],
        },
      ],
      settlementOrder: [0],
      settlementPhases: [0],
      releaseOnLastAttempt: `one`,
      afterSettlement: [{ type: `request`, demandId: `one` }],
    },
  },
  {
    name: `replaces a retained snapshot with a later empty replay`,
    history: {
      initialRows: [{ id: `one`, value: 1 }],
      demandIds: [`one`],
      attempts: [
        {
          loads: [{ demandId: `one`, rows: [], outcome: `reject` }],
        },
        {
          loads: [{ demandId: `one`, rows: [], outcome: `resolve` }],
        },
      ],
      settlementOrder: [0, 1],
      settlementPhases: [0, 1],
      afterSettlement: [],
    },
  },
]

oracleProperty({
  id: `subscription-replay.completion-fixed`,
  law: {
    statement: `Raw subscriptions publish applied source transactions and obsolete demand work cannot publish.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `Named regressions that the generated scenario grammar cannot take back; each is replayed through the same driver and comparison.`,
  },
  owns: [
    `src/collection/subscription.ts`,
    `src/collection/ordered-snapshots.ts`,
  ],
  histories: replayFixedScenarios,
  label: ({ name }) => name,
  resolve: ({ history }) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `Raw subscriptions publish applied source transactions and obsolete demand work cannot publish.`,
      plan,
      observe,
      () => runReplayScenario(plan.history),
    ),
  check: forwardAssertionJudgment,
})

const sequentialOrdinaryAfterFailure = `ordinary transaction applied after a failed replay load`

// The existing independent helper retains its model and comparison checkpoints.
oracleProperty({
  id: `subscription-replay.sequential`,
  law: {
    statement: `A load failure preserves applied raw source writes and reports the original error.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `One whole-source demand, one to three truncate replays whose loads return, throw, resolve or reject after writing up to two rows, each followed by an optional ordinary transaction of up to two rows; public-row, error, error-count, readiness and batch checkpoints.`,
  },
  owns: [
    `src/collection/subscription.ts`,
    `src/collection/ordered-snapshots.ts`,
  ],
  histories: {
    arbitrary: sequentialReplayScenarioArbitrary,
    runs: 30,
    fixedSeeds: [1761],
    states: [
      `async sequential transactions applied before load settlement`,
      sequentialOrdinaryAfterFailure,
    ],
    constructed: [
      ...([`resolve`, `reject`] as const).map((outcome) => ({
        name: `apply sequential transactions before ${outcome}`,
        enters: [
          `async sequential transactions applied before load settlement`,
        ],
        build: (
          history: SequentialReplayScenario,
        ): SequentialReplayScenario => ({
          ...history,
          initialRows: [{ id: `one`, value: 1 }],
          // Replacing one load preserves the original one-to-three-load grammar.
          loads: [
            { rows: [{ id: `one`, value: 2 }], outcome, after: [] },
            ...history.loads.slice(1),
          ],
        }),
      })),
      // A failed truncate replay that applied nothing, then an ordinary
      // transaction, then the generated remainder, which may replay again.
      ...([`throw`, `reject`] as const).map((outcome) => ({
        name: `apply an ordinary transaction after a replay ${outcome}`,
        enters: [sequentialOrdinaryAfterFailure],
        build: (
          history: SequentialReplayScenario,
        ): SequentialReplayScenario => ({
          ...history,
          initialRows: [{ id: `one`, value: 1 }],
          loads: [
            { rows: [], outcome, after: [{ id: `two`, value: 2 }] },
            ...history.loads.slice(1),
          ],
        }),
      })),
    ],
    fixed: [
      {
        name: `publishes a new transaction restoring a row after a synchronous replay failure`,
        history: {
          initialRows: [{ id: `one`, value: 0 }],
          loads: [
            { rows: [], outcome: `throw`, after: [] },
            { rows: [{ id: `one`, value: 0 }], outcome: `return`, after: [] },
          ],
        },
      },
    ],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `A load failure preserves applied raw source writes and reports the original error.`,
      plan,
      observe,
      () =>
        runSequentialReplayScenario(plan.history, {
          reached: () =>
            observe(
              `async sequential transactions applied before load settlement`,
              true,
            ),
          reachedOrdinaryAfterFailure: () =>
            observe(sequentialOrdinaryAfterFailure, true),
        }),
    ),
  check: (plan, observations, judgment) =>
    requirePublicationReach(
      observations,
      judgment,
      [
        ...(plan.history.loads.some(
          ({ outcome }) => outcome === `resolve` || outcome === `reject`,
        )
          ? [`async sequential transactions applied before load settlement`]
          : []),
        ...(plan.history.loads.some(
          ({ outcome, after }) =>
            (outcome === `throw` || outcome === `reject`) && after.length > 0,
        )
          ? [sequentialOrdinaryAfterFailure]
          : []),
      ],
      `sequential applied publication`,
    ),
  reached: (_plan, observations) =>
    observations
      .filter(({ value }) => value === true)
      .map(({ checkpoint }) => checkpoint),
  calibrations: [
    ...([`throw`, `reject`] as const).map((outcome) => ({
      name: `a replay ${outcome} retracts the later ordinary transaction`,
      law: `A load failure preserves applied raw source writes and reports the original error.`,
      history: {
        constructed: `apply an ordinary transaction after a replay ${outcome}`,
      },
      driver: (
        plan: { history: SequentialReplayScenario },
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(
          `A load failure preserves applied raw source writes and reports the original error.`,
          plan,
          observe,
          () =>
            runSequentialReplayScenario(plan.history, {
              retractOrdinary: true,
              reachedOrdinaryAfterFailure: () =>
                observe(sequentialOrdinaryAfterFailure, true),
            }),
        ),
    })),
    ...([`resolve`, `reject`] as const).map((outcome) => ({
      name: `late-only sequential check accepts callbacks delayed until ${outcome}`,
      law: `sequential applied publication`,
      history: {
        constructed: `apply sequential transactions before ${outcome}`,
      },
      driver: (
        plan: { history: SequentialReplayScenario },
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(
          `sequential applied publication`,
          plan,
          observe,
          async () => {
            await runSequentialReplayScenario(plan.history, {
              delayCallbacks: true,
              legacyLateCut: true,
            })
            observe(
              `legacy late-only sequential comparison accepted the delayed trace`,
              true,
            )
            await runSequentialReplayScenario(plan.history, {
              delayCallbacks: true,
            })
          },
        ),
    })),
  ],
})

// The existing independent helper retains its model and comparison checkpoints.
oracleProperty({
  id: `subscription-replay.restart`,
  law: {
    statement: `Cleanup retires the sync run and its obsolete replay work.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `The existing bounded scenario grammar and its public-row, error, readiness, and event checkpoints; no additional histories are claimed.`,
  },
  owns: [
    `src/collection/subscription.ts`,
    `src/collection/ordered-snapshots.ts`,
  ],
  histories: {
    arbitrary: cleanupRestartScenarioArbitrary,
    runs: 30,
    fixedSeeds: [1757],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `Cleanup retires the sync run and its obsolete replay work.`,
      plan,
      observe,
      () => runCleanupRestartScenario(plan.history),
    ),
  check: forwardAssertionJudgment,
})

// The existing independent helper retains its model and comparison checkpoints.
oracleProperty({
  id: `subscription-replay.same-tick`,
  law: {
    statement: `Same-tick obsolete replay settlement cannot overwrite the current replay.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `The existing bounded scenario grammar and its public-row, error, readiness, and event checkpoints; no additional histories are claimed.`,
  },
  owns: [
    `src/collection/subscription.ts`,
    `src/collection/ordered-snapshots.ts`,
  ],
  histories: { arbitrary: fc.scheduler(), runs: 30, fixedSeeds: [1760] },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `Same-tick obsolete replay settlement cannot overwrite the current replay.`,
      plan,
      observe,
      () =>
        expectScheduledReplaySettlementIsGenerationSafe(
          fc.cloneIfNeeded(plan.history),
        ),
    ),
  check: forwardAssertionJudgment,
})

// The existing independent helper retains its model and comparison checkpoints.
oracleProperty({
  id: `subscription-replay.shared`,
  law: {
    statement: `Physical transport sharing preserves independent logical ownership.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `The existing bounded scenario grammar and its public-row, error, readiness, and event checkpoints; no additional histories are claimed.`,
  },
  owns: [
    `src/collection/subscription.ts`,
    `src/collection/ordered-snapshots.ts`,
  ],
  histories: {
    arbitrary: sharedSubscriptionScenarioArbitrary,
    runs: 30,
    fixedSeeds: [1758],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `Physical transport sharing preserves independent logical ownership.`,
      plan,
      observe,
      () => runSharedSubscriptionScenario(plan.history),
    ),
  check: forwardAssertionJudgment,
})

// The existing independent helper retains its model and comparison checkpoints.
oracleProperty({
  id: `subscription-replay.optimistic`,
  law: {
    statement: `Replay preserves optimistic overlays until their existing settlement checkpoint.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `The existing bounded scenario grammar and its public-row, error, readiness, and event checkpoints; no additional histories are claimed.`,
  },
  owns: [
    `src/collection/subscription.ts`,
    `src/collection/ordered-snapshots.ts`,
  ],
  histories: {
    arbitrary: optimisticReplayScenarioArbitrary,
    runs: 30,
    fixedSeeds: [1759],
    states: [`truncate compared before optimistic settlement`],
    constructed: [
      {
        name: `truncate a retained baseline beneath an optimistic insert`,
        enters: [`truncate compared before optimistic settlement`],
        build: (
          history: OptimisticReplayScenario,
        ): OptimisticReplayScenario => ({
          ...history,
          operation: `insert`,
        }),
      },
    ],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `Replay preserves optimistic overlays until their existing settlement checkpoint.`,
      plan,
      observe,
      () =>
        runOptimisticReplayScenario(plan.history, {
          reached: () =>
            observe(`truncate compared before optimistic settlement`, true),
        }),
    ),
  check: (_plan, observations, judgment) =>
    requirePublicationReach(
      observations,
      judgment,
      [`truncate compared before optimistic settlement`],
      `optimistic truncate publication`,
    ),
  reached: (_plan, observations) =>
    observations
      .filter(({ value }) => value === true)
      .map(({ checkpoint }) => checkpoint),
  calibrations: [
    {
      name: `late-only optimistic check accepts a truncate delayed until settlement`,
      law: `optimistic truncate publication`,
      history: {
        constructed: `truncate a retained baseline beneath an optimistic insert`,
      },
      driver: (
        plan: { history: OptimisticReplayScenario },
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(
          `optimistic truncate publication`,
          plan,
          observe,
          async () => {
            await runOptimisticReplayScenario(plan.history, {
              delayTruncate: true,
              legacyLateCut: true,
            })
            observe(
              `legacy late-only optimistic comparison accepted the delayed trace`,
              true,
            )
            await runOptimisticReplayScenario(plan.history, {
              delayTruncate: true,
            })
          },
        ),
    },
  ],
})

/** A replay can synchronously apply two load transactions before either load
 * promise settles. The source owns each transaction boundary. The raw batch
 * judgment retains those boundaries while allowing the two disjoint demand
 * loads in either order. The ordinary storage witness also keeps its live
 * query peer behind that peer's complete-result publication boundary.
 */
type TransactionPartitionHistory = {
  initial: [number, number]
  replacement: [number, number]
  reverse: boolean
}
const transactionPartitionState = `two source transactions applied with both replay loads pending`
const transactionPartitionLaw = `raw replay preserves each applied transaction's callback batch`
const normalizeTransactionBatches = (
  batches: ReadonlyArray<ReadonlyArray<ReplayChange>>,
) => {
  const [truncate, ...loads] = batches.map((batch) => sortedChanges(batch))
  return [
    truncate,
    ...loads.sort((left, right) =>
      String(left[0]?.key).localeCompare(String(right[0]?.key)),
    ),
  ]
}
oracleProperty({
  id: `subscription-replay.transaction-partition`,
  law: {
    statement: transactionPartitionLaw,
    authority: `2026-10-30 raw Collection publication decision; Collection.subscribeChanges transaction batches.`,
    limits: `Two disjoint demands, synchronous per-load source writes, held acquisition promises, one truncate. Distinct demand acquisition order is free.`,
  },
  owns: [`src/collection/subscription.ts`],
  histories: {
    arbitrary: fc.record({
      initial: fc.tuple(fc.integer(), fc.integer()),
      replacement: fc.tuple(fc.integer(), fc.integer()),
      reverse: fc.boolean(),
    }),
    fixedSeeds: [20261130],
    runs: 30,
    states: [transactionPartitionState],
    constructed: [
      {
        name: `apply two independent replay transactions`,
        enters: [transactionPartitionState],
        build: (history: TransactionPartitionHistory) => ({ ...history }),
      },
    ],
  },
  resolve: (history) => ({ history }),
  model: ({ history }) => {
    const rows = [`one`, `two`].map((id, index) => ({
      id: id as ReplayRow[`id`],
      value: history.replacement[index]!,
    }))
    const initial = rows.map(({ id }, index) => ({
      id,
      value: history.initial[index]!,
    }))
    return {
      rows,
      batches: [
        publicationDiff(rowsById(initial), new Map()),
        ...rows.map((row) => [
          { type: `insert` as const, key: row.id, value: row },
        ]),
      ],
    }
  },
  driver: async ({ history }, observe) => {
    let source!: Parameters<SyncConfig<ReplayRow>[`sync`]>[0]
    const gate = createDeferred<void>()
    let replaying = false
    let pending = 0
    const ids = [`one`, `two`] as const
    const where = ids.map(
      (id) => new Func(`eq`, [new PropRef([`id`]), new Value(id)]),
    )
    const batches: Array<Array<ReplayChange>> = []
    const visible = new Map<string | number, ReplayRow>()
    const collection = createCollection<ReplayRow>({
      getKey: ({ id }) => id,
      syncMode: `on-demand`,
      sync: {
        sync: (operations) => {
          source = operations
          operations.markReady()
          return {
            loadSubset: (options) => {
              const index = where.findIndex(
                (predicate) => predicate === options.where,
              )
              if (index < 0) throw new Error(`unknown partition demand`)
              operations.begin()
              operations.write({
                type: `insert`,
                value: {
                  id: ids[index]!,
                  value: (replaying ? history.replacement : history.initial)[
                    index
                  ]!,
                },
              })
              operations.commit()
              if (!replaying) return true
              pending++
              return gate.promise
            },
          }
        },
      },
    })
    const subscription = collection.subscribeChanges((changes) =>
      batches.push(recordPublishedChanges(visible, changes)),
    )
    try {
      for (const index of history.reverse ? [1, 0] : [0, 1])
        subscription.requestSnapshot({
          where: where[index],
          optimizedOnly: false,
        })
      batches.length = 0
      replaying = true
      source.begin()
      source.truncate()
      source.commit()
      await flushPromises()
      if (pending === 2 && subscription.status === `loadingSubset`)
        observe(transactionPartitionState, true)
      observe(`raw transaction batches`, {
        batches: batches.map(sortedChanges),
        rows: sortedRows(visible),
      })
    } finally {
      gate.resolve()
      await flushPromises()
      subscription.unsubscribe()
      await collection.cleanup()
    }
  },
  check: (_plan, observations, expected) => {
    if (
      !observations.some(
        ({ checkpoint, value }) =>
          checkpoint === transactionPartitionState && value === true,
      )
    )
      return violation(
        `transaction partition reach`,
        `both held acquisitions were not entered`,
        transactionPartitionLaw,
      )
    const actual = observations.find(
      ({ checkpoint }) => checkpoint === `raw transaction batches`,
    )?.value as typeof expected | undefined
    try {
      expect(actual?.rows).toEqual(expected.rows)
      expect(actual && normalizeTransactionBatches(actual.batches)).toEqual(
        normalizeTransactionBatches(expected.batches),
      )
      return pass
    } catch (error) {
      if (!(error instanceof Error) || error.name !== `AssertionError`)
        throw error
      return violation(
        `raw transaction callback partition`,
        error.message,
        transactionPartitionLaw,
      )
    }
  },
  reached: (_plan, observations) =>
    observations
      .filter(
        ({ checkpoint, value }) =>
          checkpoint === transactionPartitionState && value === true,
      )
      .map(({ checkpoint }) => checkpoint),
  calibrations: [
    {
      name: `flattening accepts two source transactions coalesced into one callback`,
      law: transactionPartitionLaw,
      history: { constructed: `apply two independent replay transactions` },
      corrupt: (observations) =>
        observations.map((observation) => {
          if (observation.checkpoint !== `raw transaction batches`)
            return observation
          const actual = observation.value as {
            batches: Array<Array<ReplayChange>>
            rows: Array<ReplayRow>
          }
          const [truncate, ...loads] = actual.batches
          const merged = [truncate!, loads.flat()]
          // The original flattened receiving assertion accepts this exact mutant.
          expect(merged.slice(1).flat()).toEqual(loads.flat())
          return { ...observation, value: { ...actual, batches: merged } }
        }),
    },
    {
      name: `missing held two-transaction premise`,
      law: transactionPartitionLaw,
      history: { constructed: `apply two independent replay transactions` },
      corrupt: (observations) =>
        observations.filter(
          ({ checkpoint }) => checkpoint !== transactionPartitionState,
        ),
    },
  ],
})

/**
 * ## Ordered requests, retirement failures, shared promises and ownership
 *
 * The properties below widen the replay laws above to request shapes and
 * failure sites that the scenario grammar does not reach. Each one has a
 * small model that reads only its history, a driver that records public
 * observations of one real Collection, and an exact comparison.
 *
 * An ordered subscription asks its provider for rows by `offset`, `limit` and
 * `cursor`. A replay re-requests the same subsets, and its applied rows become
 * public before the acquisition settles. The provider can honor a last-key
 * cursor before an offset, so the next ordered request after a replay must
 * name a safe prefix: offset 0, no last-key cursor, and a limit that covers
 * every row the subscription has already published plus the requested one.
 */
function judgeObservation(
  observations: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  checkpoint: string,
  expected: unknown,
  law: string,
): ReturnType<typeof violation> | typeof pass {
  const observed = observations.filter(
    (observation) => observation.checkpoint === checkpoint,
  )
  if (observed.length !== 1)
    return violation(
      checkpoint,
      `expected one ${checkpoint} observation, saw ${observed.length}`,
      law,
    )
  try {
    expect(observed[0]!.value).toEqual(expected)
    return pass
  } catch (error) {
    if (!(error instanceof Error) || error.name !== `AssertionError`)
      throw error
    return violation(
      checkpoint,
      `observed ${JSON.stringify(observed[0]!.value)}, owed ${JSON.stringify(expected)}`,
      law,
    )
  }
}

function corruptObservation<T>(
  observations: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  checkpoint: string,
  corrupt: (value: T) => T,
) {
  return observations.map((observation) =>
    observation.checkpoint === checkpoint
      ? { ...observation, value: corrupt(observation.value as T) }
      : observation,
  )
}

function reachedStates(
  observations: ReadonlyArray<{ checkpoint: string; value: unknown }>,
): Array<string> {
  return observations
    .filter(({ checkpoint }) => checkpoint === `reach`)
    .map(({ value }) => String(value))
}

const orderedRequest = (options: LoadSubsetOptions | undefined) => ({
  offset: options?.offset,
  limit: options?.limit,
  lastKey: options?.cursor?.lastKey,
})
const sameSubsetRequest = (
  actual: LoadSubsetOptions | undefined,
  expected: LoadSubsetOptions | undefined,
) => ({
  where: actual?.where === expected?.where,
  orderBy: actual?.orderBy === expected?.orderBy,
  limit: actual?.limit === expected?.limit,
  cursor: JSON.stringify(actual?.cursor) === JSON.stringify(expected?.cursor),
  offset: actual?.offset === expected?.offset,
})
const sameRequest = {
  where: true,
  orderBy: true,
  limit: true,
  cursor: true,
  offset: true,
}

/**
 * ### The next ordered snapshot after a replay
 *
 * Two ordered snapshots are open: the first row, then an unbounded request
 * from a lower bound. A truncate replays both. The replay either delivers
 * synchronously or holds both acquisitions, then succeeds with the same keys,
 * succeeds with changed keys, or fails and delivers none. Every legal
 * combination runs. The model predicts the replayed requests, the rows after
 * settlement, and a safe prefix for the next bounded request, which publishes
 * one empty batch because the replay already supplied its rows.
 */
type OrderedPrefixHistory = {
  direction: `asc` | `desc`
  delivery: `return` | `resolve` | `throw` | `reject`
  identity: `same` | `changed` | `none`
}
type OrderedPrefixRowId = `one` | `two` | `three` | `four`
const orderedPrefixLaw = `after a replay, the next ordered snapshot requests a safe provider prefix`
const orderedPrefixHeld = `ordered replay held by both demands`
const orderedPrefixSynchronous = `ordered replay delivered synchronously`
const orderedPrefixHistories: ReadonlyArray<OrderedPrefixHistory> = (
  [`asc`, `desc`] as const
).flatMap((direction) => [
  ...([`return`, `resolve`] as const).flatMap((delivery) =>
    ([`same`, `changed`] as const).map((identity) => ({
      direction,
      delivery,
      identity,
    })),
  ),
  // A failed replay delivers no rows, so it has no key identity.
  ...([`throw`, `reject`] as const).map((delivery) => ({
    direction,
    delivery,
    identity: `none` as const,
  })),
])

function predictOrderedPrefix(history: OrderedPrefixHistory) {
  const ordered = (ids: ReadonlyArray<OrderedPrefixRowId>) =>
    history.direction === `asc` ? [...ids] : [...ids].reverse()
  const succeeds =
    history.delivery === `return` || history.delivery === `resolve`
  const replayIds: ReadonlyArray<OrderedPrefixRowId> =
    history.identity === `changed` ? [`three`, `four`] : [`one`, `two`]
  const safePrefix = { offset: 0, lastKey: undefined }
  return {
    firstBatches: [[ordered([`one`, `two`])[0]!]],
    // A lower-bounded request has no limit, so it is a prefix by itself.
    boundedRequest: { ...safePrefix, limit: undefined },
    replayedRequests: [sameRequest, sameRequest],
    heldReplays:
      history.delivery === `resolve` || history.delivery === `reject` ? 2 : 0,
    rowsAfterReplay: succeeds ? [...replayIds].sort() : [],
    nextRequest: safePrefix,
    nextBatches: [[]],
  }
}

async function driveOrderedPrefix(
  history: OrderedPrefixHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  type Row = { id: OrderedPrefixRowId; value: number }
  const { direction, delivery, identity } = history
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  let loadCount = 0
  const loadOptions: Array<LoadSubsetOptions> = []
  const replayLoads: Array<ReturnType<typeof createDeferred<void>>> = []
  const replayRows: ReadonlyArray<Row> =
    identity === `changed`
      ? [
          { id: `three`, value: 1 },
          { id: `four`, value: 2 },
        ]
      : [
          { id: `one`, value: 1 },
          { id: `two`, value: 2 },
        ]
  let replayRowsInstalled = false
  const installReplayRows = () => {
    if (replayRowsInstalled || identity === `none`) return
    replayRowsInstalled = true
    sync.begin()
    for (const row of replayRows) sync.write({ type: `insert`, value: row })
    sync.commit()
  }
  const collection = createCollection<Row>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (params) => {
        sync = params
        params.begin()
        params.write({ type: `insert`, value: { id: `one`, value: 1 } })
        params.write({ type: `insert`, value: { id: `two`, value: 2 } })
        params.commit()
        params.markReady()
        return {
          loadSubset: (options) => {
            loadCount++
            loadOptions.push(options)
            // Loads 3 and 4 are the replays of the two open ordered requests.
            if (loadCount <= 2 || loadCount > 4) return true
            if (delivery === `return`) {
              installReplayRows()
              return true
            }
            if (delivery === `throw`) {
              if (loadCount === 3) throw new Error(`ordered replay failed`)
              return true
            }
            const deferred = createDeferred<void>()
            replayLoads.push(deferred)
            return deferred.promise
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const index = collection.createIndex((row) => row.value, {
    indexType: BTreeIndex,
  })
  const batches: Array<Array<OrderedPrefixRowId>> = []
  const subscription = collection.subscribeChanges((changes) => {
    batches.push(changes.map(({ value }) => value.id))
  })
  subscription.setOrderByIndex(
    direction === `asc` ? index : new ReverseIndex(index, true),
  )
  const orderBy = valueOrderBy(direction)
  try {
    subscription.requestLimitedSnapshot({ orderBy, limit: 1 })
    observe(`first batches`, batches.slice())
    subscription.requestLimitedSnapshot({
      orderBy,
      limit: 1,
      minValues: [direction === `asc` ? 1 : 2],
    })
    observe(`bounded request`, orderedRequest(loadOptions[1]))

    sync.begin()
    sync.truncate()
    sync.commit()
    await flushPromises()
    observe(`replayed requests`, [
      sameSubsetRequest(loadOptions[2], loadOptions[0]),
      sameSubsetRequest(loadOptions[3], loadOptions[1]),
    ])
    observe(`held replays`, replayLoads.length)
    if (replayLoads.length === 2) {
      observe(`reach`, orderedPrefixHeld)
      if (delivery === `resolve`) installReplayRows()
      if (delivery === `reject`)
        replayLoads[0]!.reject(new Error(`ordered replay failed`))
      else replayLoads[0]!.resolve()
      replayLoads[1]!.resolve()
    } else if (loadOptions.length === 4) {
      observe(`reach`, orderedPrefixSynchronous)
    }
    await flushPromises()
    observe(`rows after replay`, collection.toArray.map(({ id }) => id).sort())

    const batchCount = batches.length
    subscription.requestLimitedSnapshot({
      orderBy,
      limit: 1,
      minValues: [direction === `asc` ? 2 : 1],
    })
    const next = orderedRequest(loadOptions[4])
    observe(`next request`, { offset: next.offset, lastKey: next.lastKey })
    observe(`next batches`, batches.slice(batchCount))
  } finally {
    for (const load of replayLoads) load.resolve()
    subscription.unsubscribe()
    await collection.cleanup()
  }
}

describe(`CollectionSubscription replay ordered requests`, () => {
  oracleProperty({
    id: `subscription-replay.ordered-prefix`,
    law: {
      statement: orderedPrefixLaw,
      authority: `Collection subscribeChanges and requestLimitedSnapshot contract; the replay laws stated above and the 2026-10-30 raw Collection publication decision.`,
      limits: `Every combination of direction, synchronous or held delivery, success with the same or changed keys, and failure, for two ordered requests over two rows; no live query and no real provider.`,
    },
    owns: [
      `src/collection/subscription.ts`,
      `src/collection/ordered-snapshots.ts`,
    ],
    histories: {
      enumerated: orderedPrefixHistories,
      states: [orderedPrefixHeld, orderedPrefixSynchronous],
    },
    label: ({ direction, delivery, identity }) =>
      `${direction} ${delivery} with ${identity} keys`,
    model: predictOrderedPrefix,
    driver: driveOrderedPrefix,
    check: (_history, observations, expected) => {
      for (const [checkpoint, value] of [
        [`first batches`, expected.firstBatches],
        [`bounded request`, expected.boundedRequest],
        [`replayed requests`, expected.replayedRequests],
        [`held replays`, expected.heldReplays],
        [`rows after replay`, expected.rowsAfterReplay],
        [`next request`, expected.nextRequest],
        [`next batches`, expected.nextBatches],
      ] as const) {
        const verdict = judgeObservation(
          observations,
          checkpoint,
          value,
          orderedPrefixLaw,
        )
        if (verdict.kind !== `pass`) return verdict
      }
      return pass
    },
    calibrations: [
      {
        name: `a last-key cursor after a held replay names an unsafe prefix`,
        law: orderedPrefixLaw,
        history: { enumerated: `asc resolve with same keys` },
        corrupt: (observations) =>
          corruptObservation<{ offset: number; lastKey: unknown }>(
            observations,
            `next request`,
            (request) => ({ ...request, lastKey: `two` }),
          ),
      },
      {
        name: `a failed replay that restores the truncated rows`,
        law: orderedPrefixLaw,
        history: { enumerated: `desc reject with none keys` },
        corrupt: (observations) =>
          corruptObservation<Array<string>>(
            observations,
            `rows after replay`,
            () => [`one`, `two`],
          ),
      },
    ],
  })
})

/**
 * ### Ordered snapshots repeated during a held replay
 *
 * The subscription first publishes its one ordered row. A truncate deletes
 * it and holds the ordered replay; an unrelated empty demand may also replay.
 * The source then applies one transaction that inserts every row, and raw
 * publication delivers it before the acquisition settles. Each later ordered
 * snapshot must continue from those published rows: a safe prefix whose
 * limit covers every published row plus one, with no new batch and no
 * duplicate insert, before or after the held replay settles.
 */
type OrderedHeldHistory = {
  direction: `asc` | `desc`
  values: ReadonlyArray<number>
  repeats: number
  unrelatedDemand: boolean
}
const orderedHeldLaw = `ordered snapshots repeated during a held replay continue after its applied rows`
const orderedHeldState = `ordered snapshots repeated after applied rows during a held replay`
const orderedHeldIds = [`one`, `two`, `three`] as const

function predictOrderedHeld(history: OrderedHeldHistory) {
  const rows = history.values.map((value, index) => ({
    id: orderedHeldIds[index]!,
    value,
  }))
  const first = [...rows].sort((left, right) =>
    history.direction === `asc`
      ? left.value - right.value
      : right.value - left.value,
  )[0]!
  const appliedBatches = [
    [`insert:${first.id}`],
    [`delete:${first.id}`],
    rows.map(({ id }) => `insert:${id}`).sort(),
  ]
  return {
    heldRequests: 1,
    appliedBatches,
    // Every ordered request made after the applied rows is a safe prefix.
    repeatedRequests: Array.from({ length: history.repeats }, () => ({
      offset: 0,
      lastKey: undefined,
      coversPublishedRows: true,
    })),
    batchesAfterRepeats: appliedBatches,
    batchesAfterSettlement: appliedBatches,
    invalidChanges: [],
    publicKeys: rows.map(({ id }) => id).sort(),
  }
}

async function driveOrderedHeld(
  history: OrderedHeldHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  type Row = { id: string; value: number }
  const rows: Array<Row> = history.values.map((value, index) => ({
    id: orderedHeldIds[index]!,
    value,
  }))
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const loadOptions: Array<LoadSubsetOptions> = []
  const heldReplay = createDeferred<void>()
  let holdReplayRequest = false
  let heldRequestCount = 0
  const collection = createCollection<Row>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (params) => {
        sync = params
        params.begin()
        for (const value of rows) params.write({ type: `insert`, value })
        params.commit()
        params.markReady()
        return {
          // Hold the replay of the ordered demand. The phase and request data
          // identify it independently of the unrelated demand's replay.
          loadSubset: (options) => {
            loadOptions.push(options)
            if (
              holdReplayRequest &&
              options.orderBy !== undefined &&
              options.offset === 0 &&
              options.cursor === undefined
            ) {
              holdReplayRequest = false
              heldRequestCount++
              return heldReplay.promise
            }
            return true
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const index = collection.createIndex((row) => row.value, {
    indexType: BTreeIndex,
  })
  const orderBy = valueOrderBy(history.direction)
  const publicRows = new Map<string, Row>()
  const batches: Array<Array<string>> = []
  const invalidChanges: Array<string> = []
  const sortedBatches = () => batches.map((batch) => [...batch].sort())
  const subscription = collection.subscribeChanges((changes) => {
    const batch: Array<string> = []
    for (const change of changes) {
      batch.push(`${change.type}:${change.key}`)
      if (change.type === `insert`) {
        if (publicRows.has(String(change.key)))
          invalidChanges.push(`duplicate insert:${change.key}`)
        publicRows.set(String(change.key), change.value)
      } else if (change.type === `delete`) {
        publicRows.delete(String(change.key))
      } else {
        publicRows.set(String(change.key), change.value)
      }
    }
    if (batch.length > 0) batches.push(batch)
  })
  subscription.setOrderByIndex(
    history.direction === `asc` ? index : new ReverseIndex(index, true),
  )
  try {
    subscription.requestLimitedSnapshot({ orderBy, limit: 1 })
    if (history.unrelatedDemand)
      subscription.requestSnapshot({
        where: new Func(`eq`, [new PropRef([`id`]), new Value(`missing`)]),
      })
    holdReplayRequest = true
    sync.begin()
    sync.truncate()
    sync.commit()
    await flushPromises()
    observe(`held requests`, heldRequestCount)
    sync.begin()
    for (const value of rows) sync.write({ type: `insert`, value })
    sync.commit()
    await flushPromises()
    observe(`applied batches`, sortedBatches())

    const before = loadOptions.length
    for (let repeat = 0; repeat < history.repeats; repeat++)
      subscription.requestLimitedSnapshot({ orderBy, limit: 1 })
    observe(
      `repeated requests`,
      loadOptions.slice(before).map((options) => ({
        offset: options.offset,
        lastKey: options.cursor?.lastKey,
        coversPublishedRows: (options.limit ?? Infinity) >= publicRows.size + 1,
      })),
    )
    observe(`batches after repeats`, sortedBatches())
    if (heldRequestCount === 1 && loadOptions.length > before)
      observe(`reach`, orderedHeldState)
    heldReplay.resolve()
    await flushPromises()
    observe(`batches after settlement`, sortedBatches())
    observe(`invalid changes`, invalidChanges.slice())
    observe(`public keys`, [...publicRows.keys()].sort())
  } finally {
    heldReplay.resolve()
    subscription.unsubscribe()
    await collection.cleanup()
  }
}

const orderedHeldArbitrary: fc.Arbitrary<OrderedHeldHistory> = fc.record({
  direction: fc.constantFrom(`asc` as const, `desc` as const),
  values: fc.uniqueArray(fc.integer({ min: 1, max: 9 }), {
    minLength: 1,
    maxLength: 3,
  }),
  repeats: fc.integer({ min: 1, max: 3 }),
  unrelatedDemand: fc.boolean(),
})

describe(`CollectionSubscription replay held ordered requests`, () => {
  oracleProperty({
    id: `subscription-replay.ordered-held-continuation`,
    law: {
      statement: orderedHeldLaw,
      authority: `Collection subscribeChanges and requestLimitedSnapshot contract; the 2026-10-30 raw Collection publication decision.`,
      limits: `One to three rows with distinct values, either direction, one to three repeated limit-1 snapshots, and an optional unrelated empty demand; one held ordered replay that succeeds.`,
    },
    owns: [
      `src/collection/subscription.ts`,
      `src/collection/ordered-snapshots.ts`,
    ],
    histories: {
      arbitrary: orderedHeldArbitrary,
      runs: 30,
      fixedSeeds: [20261217],
      states: [orderedHeldState],
      constructed: [
        {
          name: `repeat three ordered snapshots after three applied rows`,
          enters: [orderedHeldState],
          build: (history): OrderedHeldHistory => ({
            ...history,
            values: [1, 2, 3],
            repeats: 3,
            unrelatedDemand: true,
          }),
        },
      ],
    },
    model: predictOrderedHeld,
    driver: driveOrderedHeld,
    check: (_history, observations, expected) => {
      for (const [checkpoint, value] of [
        [`held requests`, expected.heldRequests],
        [`applied batches`, expected.appliedBatches],
        [`repeated requests`, expected.repeatedRequests],
        [`batches after repeats`, expected.batchesAfterRepeats],
        [`batches after settlement`, expected.batchesAfterSettlement],
        [`invalid changes`, expected.invalidChanges],
        [`public keys`, expected.publicKeys],
      ] as const) {
        const verdict = judgeObservation(
          observations,
          checkpoint,
          value,
          orderedHeldLaw,
        )
        if (verdict.kind !== `pass`) return verdict
      }
      return pass
    },
    reached: (_history, observations) => reachedStates(observations),
    calibrations: [
      {
        name: `a repeated request that skips the published rows`,
        law: orderedHeldLaw,
        history: {
          constructed: `repeat three ordered snapshots after three applied rows`,
        },
        corrupt: (observations) =>
          corruptObservation<Array<{ coversPublishedRows: boolean }>>(
            observations,
            `repeated requests`,
            (requests) =>
              requests.map((request, index) =>
                index === requests.length - 1
                  ? { ...request, coversPublishedRows: false }
                  : request,
              ),
          ),
      },
    ],
  })
})

/**
 * ### Synchronous failures at replay retirement
 *
 * One demand loads a row. A truncate deletes it and starts the replay. A
 * synchronous failure then comes from one of three adapter calls: the replay
 * load, the release of the old lease, or a new request for another key. Each
 * failing call first commits one source transaction. When the demand is
 * released, its replay retires. The committed write stays public: a failure
 * does not retract an applied transaction. A failed request is a rejection
 * that `requestSnapshot` does not throw, and a failed release is reported
 * once as an uncaught error.
 */
type RetirementFailureHistory = {
  site: `replay load` | `old lease unload` | `new request`
  initialValue: number
  failureValue: number
}
const retirementFailureLaw = `replay retirement keeps the transaction a failing adapter call applied`
const retirementFailureState = (site: RetirementFailureHistory[`site`]) =>
  `replay retired after a synchronous ${site} failure`
const retirementFailureSites = [
  `replay load`,
  `old lease unload`,
  `new request`,
] as const

function predictRetirementFailure(history: RetirementFailureHistory) {
  return {
    initialRows: [{ id: `one`, value: history.initialValue }],
    requestThrew: false,
    pendingReplacement: false,
    rowsAfterRetirement: [
      {
        id: history.site === `replay load` ? `one` : `two`,
        value: history.failureValue,
      },
    ],
    uncaughtErrors:
      history.site === `old lease unload` ? [`old lease unload failed`] : [],
  }
}

async function driveRetirementFailure(
  history: RetirementFailureHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const { site } = history
  let sync!: Parameters<SyncConfig<ReplayRow>[`sync`]>[0]
  let loads = 0
  let unloads = 0
  const writeRow = (row: ReplayRow) => {
    sync.begin()
    sync.write({ type: `insert`, value: row })
    sync.commit()
  }
  const held: Array<ReturnType<typeof createDeferred<void>>> = []
  const hold = () => {
    const deferred = createDeferred<void>()
    held.push(deferred)
    return deferred.promise
  }
  const collection = createCollection<ReplayRow>({
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: () => {
            loads++
            if (loads === 1) {
              writeRow({ id: `one`, value: history.initialValue })
              return true
            }
            if (site === `replay load` && loads === 2) {
              writeRow({ id: `one`, value: history.failureValue })
              throw new Error(`replay load failed`)
            }
            if (site === `new request` && loads === 3) {
              writeRow({ id: `two`, value: history.failureValue })
              throw new Error(`new request failed`)
            }
            return hold()
          },
          unloadSubset: () => {
            unloads++
            if (site === `old lease unload` && unloads === 1) {
              writeRow({ id: `two`, value: history.failureValue })
              throw new Error(`old lease unload failed`)
            }
          },
        }
      },
    },
  })
  const visible = new Map<string | number, ReplayRow>()
  const uncaught = captureMicrotaskErrors()
  const subscription = collection.subscribeChanges((changes) => {
    recordPublishedChanges(visible, changes)
  })
  const where = new Func(`eq`, [new PropRef([`id`]), new Value(`one`)])
  try {
    subscription.requestSnapshot({ where, optimizedOnly: false })
    await flushPromises()
    observe(`initial rows`, sortedRows(visible))
    sync.begin()
    sync.truncate()
    sync.commit()
    await flushPromises()
    let requestThrew = false
    if (site === `new request`) {
      try {
        subscription.requestSnapshot({
          where: new Func(`eq`, [new PropRef([`id`]), new Value(`two`)]),
          optimizedOnly: false,
        })
      } catch {
        requestThrew = true
      }
      await flushPromises()
    }
    observe(`request threw`, requestThrew)
    subscription.releaseSnapshot(where)
    await flushPromises()
    observe(
      `pending replacement`,
      subscription.pendingTruncateReplacement !== undefined,
    )
    observe(`rows after retirement`, sortedRows(visible))
    observe(
      `uncaught errors`,
      uncaught.errors.map((error) =>
        error instanceof Error ? error.message : String(error),
      ),
    )
    observe(`reach`, retirementFailureState(site))
  } finally {
    uncaught.restore()
    for (const deferred of held) deferred.resolve()
    subscription.unsubscribe()
    await collection.cleanup()
  }
}

describe(`CollectionSubscription replay retirement failures`, () => {
  oracleProperty({
    id: `subscription-replay.retirement-failure`,
    law: {
      statement: retirementFailureLaw,
      authority: `2026-10-30 raw Collection publication decision (a later failure does not retract an applied write); maintainer decision that a synchronous adapter throw is a rejection.`,
      limits: `One demand, one truncate, and one synchronous failure from the replay load, the old lease release, or a new request; the held loads never settle before retirement.`,
    },
    owns: [`src/collection/subscription.ts`],
    histories: {
      arbitrary: fc.record({
        site: fc.constantFrom(...retirementFailureSites),
        initialValue: fc.integer({ min: -3, max: 3 }),
        failureValue: fc.integer({ min: -3, max: 3 }),
      }),
      runs: 30,
      fixedSeeds: [20261218],
      states: retirementFailureSites.map(retirementFailureState),
      constructed: retirementFailureSites.map((site) => ({
        name: `fail the ${site} synchronously before retirement`,
        enters: [retirementFailureState(site)],
        build: (
          history: RetirementFailureHistory,
        ): RetirementFailureHistory => ({
          ...history,
          site,
        }),
      })),
    },
    model: predictRetirementFailure,
    driver: driveRetirementFailure,
    check: (_history, observations, expected) => {
      for (const [checkpoint, value] of [
        [`initial rows`, expected.initialRows],
        [`request threw`, expected.requestThrew],
        [`pending replacement`, expected.pendingReplacement],
        [`rows after retirement`, expected.rowsAfterRetirement],
        [`uncaught errors`, expected.uncaughtErrors],
      ] as const) {
        const verdict = judgeObservation(
          observations,
          checkpoint,
          value,
          retirementFailureLaw,
        )
        if (verdict.kind !== `pass`) return verdict
      }
      return pass
    },
    reached: (_history, observations) => reachedStates(observations),
    calibrations: [
      {
        name: `retirement retracts the failed replay load's applied row`,
        law: retirementFailureLaw,
        history: {
          constructed: `fail the replay load synchronously before retirement`,
        },
        corrupt: (observations) =>
          corruptObservation(observations, `rows after retirement`, () => []),
      },
      {
        name: `a failed old lease release is swallowed`,
        law: retirementFailureLaw,
        history: {
          constructed: `fail the old lease unload synchronously before retirement`,
        },
        corrupt: (observations) =>
          corruptObservation(observations, `uncaught errors`, () => []),
      },
    ],
  })
})

/**
 * ### Logical demands that share one replay promise
 *
 * Two or three logical demands of one subscription request the same subset
 * through a deduplicating adapter, so one transport load serves all of them.
 * After a truncate, each demand replays with its own acquisition, while the
 * adapter returns one shared promise. Releasing all but one demand does not
 * make the subscription ready: it stays `loadingSubset` until the shared
 * promise settles. A rejection reaches every demand still live: each one
 * reports the exact error once with `loadSubset:error`, as the shared-replay
 * normalization test in `collection-subscription-replay.test.ts` states, and a
 * released demand reports nothing.
 */
type SharedReplayPromiseHistory = {
  demands: 2 | 3
  released: 0 | 1 | 2
  outcome: `resolve` | `reject`
}
const sharedReplayPromiseLaw = `Physical transport sharing preserves independent logical ownership.`
const sharedReplayPromiseState = `released demands while a shared replay promise is pending`

function predictSharedReplayPromise(history: SharedReplayPromiseHistory) {
  const rejected = history.outcome === `reject`
  return {
    initial: { transportCalls: 1, rows: [{ id: `one`, value: 1 }] },
    // Each logical demand replays with its own acquisition.
    replaying: {
      transportCalls: 1 + history.demands,
      collectionRows: [],
      rows: [],
      status: `loadingSubset`,
    },
    statusAfterReleases: Array.from(
      { length: history.released },
      () => `loadingSubset`,
    ),
    settled: {
      status: `ready`,
      lastErrorIsFailure: rejected,
      lastErrorIsUndefined: !rejected,
      reportedErrors: rejected ? history.demands - history.released : 0,
      reportedErrorsAreFailure: true,
      collectionRows: [],
      rows: [],
    },
  }
}

async function driveSharedReplayPromise(
  history: SharedReplayPromiseHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  type Row = { id: string; value: number }
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const replay = createDeferred<void>()
  let transportCalls = 0
  const dedupe = new DeduplicatedLoadSubset({
    loadSubset: () => {
      transportCalls++
      if (transportCalls === 1) {
        sync.begin()
        sync.write({ type: `insert`, value: { id: `one`, value: 1 } })
        sync.commit()
        return Promise.resolve()
      }
      return replay.promise
    },
  })
  const collection = createCollection<Row>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync: (params) => {
        sync = params
        params.markReady()
        return { loadSubset: dedupe.loadSubset, unloadSubset: () => {} }
      },
    },
  })
  const errors: Array<unknown> = []
  const visible = new Map<string | number, Row>()
  const subscription = collection.subscribeChanges(
    (changes) => {
      for (const change of changes) {
        if (change.type === `delete`) visible.delete(change.key)
        else visible.set(change.key, change.value)
      }
    },
    { includeInitialState: false },
  )
  subscription.on(`loadSubset:error`, ({ error }) => errors.push(error))
  const where = new Func(`eq`, [new PropRef([`id`]), new Value(`one`)])
  const rows = () =>
    [...visible.values()].map(({ id, value }) => ({ id, value }))
  const failure = new Error(`shared replay failed`)
  try {
    subscription.requestSnapshot({ where })
    await flushPromises()
    for (let demand = 1; demand < history.demands; demand++)
      subscription.requestSnapshot({ where })
    observe(`initial`, { transportCalls, rows: rows() })

    dedupe.reset()
    sync.begin()
    sync.truncate()
    sync.commit()
    await flushPromises()
    observe(`replaying`, {
      transportCalls,
      collectionRows: collection.toArray,
      rows: rows(),
      status: subscription.status,
    })
    const statuses: Array<string> = []
    for (let release = 0; release < history.released; release++) {
      subscription.releaseSnapshot(where)
      statuses.push(subscription.status)
    }
    observe(`status after releases`, statuses)
    if (history.released > 0 && statuses.every((s) => s === `loadingSubset`))
      observe(`reach`, sharedReplayPromiseState)
    if (history.outcome === `reject`) replay.reject(failure)
    else replay.resolve()
    await flushPromises()
    observe(`settled`, {
      status: subscription.status,
      lastErrorIsFailure: subscription.lastError === failure,
      lastErrorIsUndefined: subscription.lastError === undefined,
      reportedErrors: errors.length,
      reportedErrorsAreFailure: errors.every((error) => error === failure),
      collectionRows: collection.toArray,
      rows: rows(),
    })
  } finally {
    replay.resolve()
    subscription.unsubscribe()
    await collection.cleanup()
  }
}

describe(`CollectionSubscription replay shared promises`, () => {
  oracleProperty({
    id: `subscription-replay.shared-replay-promise`,
    law: {
      statement: sharedReplayPromiseLaw,
      authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
      limits: `One subscription with two or three logical demands for one subset through DeduplicatedLoadSubset, all but at most one released before one shared replay promise resolves or rejects; the replay writes no rows.`,
    },
    owns: [`src/collection/subscription.ts`, `src/query/subset-dedupe.ts`],
    histories: {
      arbitrary: fc.oneof(
        fc.record({
          demands: fc.constant(2 as const),
          released: fc.constantFrom(0 as const, 1 as const),
          outcome: fc.constantFrom(`resolve` as const, `reject` as const),
        }),
        fc.record({
          demands: fc.constant(3 as const),
          released: fc.constantFrom(0 as const, 1 as const, 2 as const),
          outcome: fc.constantFrom(`resolve` as const, `reject` as const),
        }),
      ),
      runs: 30,
      fixedSeeds: [20261219],
      states: [sharedReplayPromiseState],
      constructed: ([`resolve`, `reject`] as const).map((outcome) => ({
        name: `release one of two demands before the shared replay ${outcome}s`,
        enters: [sharedReplayPromiseState],
        build: (): SharedReplayPromiseHistory => ({
          demands: 2,
          released: 1,
          outcome,
        }),
      })),
    },
    model: predictSharedReplayPromise,
    driver: driveSharedReplayPromise,
    check: (_history, observations, expected) => {
      for (const [checkpoint, value] of [
        [`initial`, expected.initial],
        [`replaying`, expected.replaying],
        [`status after releases`, expected.statusAfterReleases],
        [`settled`, expected.settled],
      ] as const) {
        const verdict = judgeObservation(
          observations,
          checkpoint,
          value,
          sharedReplayPromiseLaw,
        )
        if (verdict.kind !== `pass`) return verdict
      }
      return pass
    },
    reached: (_history, observations) => reachedStates(observations),
    calibrations: [
      {
        name: `a released demand makes the subscription ready early`,
        law: sharedReplayPromiseLaw,
        history: {
          constructed: `release one of two demands before the shared replay rejects`,
        },
        corrupt: (observations) =>
          corruptObservation(observations, `status after releases`, () => [
            `ready`,
          ]),
      },
      {
        name: `a shared rejection is also reported for a released demand`,
        law: sharedReplayPromiseLaw,
        history: {
          constructed: `release one of two demands before the shared replay rejects`,
        },
        corrupt: (observations) =>
          corruptObservation<{ reportedErrors: number }>(
            observations,
            `settled`,
            (settled) => ({ ...settled, reportedErrors: 2 }),
          ),
      },
    ],
  })
})

/**
 * ### A replay settlement after Collection cleanup
 *
 * A demand loads one row. A truncate starts its replay, whose load may first
 * commit a new version of the row, then holds. Collection cleanup retires the
 * sync run while the replay is pending. Its later settlement, resolve or
 * reject, is obsolete: it publishes no callback, emits no status event,
 * reports no `loadSubset:error`, and leaves the rows the subscriber last saw.
 */
type CleanupSettlementHistory = {
  outcome: `resolve` | `reject`
  replayWrites: boolean
}
const cleanupSettlementLaw = `Cleanup retires the sync run and its obsolete replay work.`
const cleanupSettlementState = `replay settled after Collection cleanup`

function predictCleanupSettlement(history: CleanupSettlementHistory) {
  const rows = history.replayWrites ? [{ id: `row`, version: 2 }] : []
  return {
    replaying: {
      status: `loadingSubset`,
      loads: 2,
      rows,
      collectionRows: rows,
      statusEvents: [`loadingSubset`],
    },
    afterSettlement: {
      rows,
      callbacksSinceCleanup: 0,
      statusEventsSinceCleanup: [],
      errorsSinceCleanup: 0,
      lastErrorUnchanged: true,
    },
  }
}

async function driveCleanupSettlement(
  history: CleanupSettlementHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  type Row = { id: string; version: number }
  const replay = createDeferred<void>()
  const visible = new Map<string | number, Row>()
  const statusEvents: Array<string> = []
  let callbackCount = 0
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  let loadCount = 0
  const collection = createCollection<Row>({
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    startSync: true,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: () => {
            const version = ++loadCount
            if (version === 1 || history.replayWrites) {
              operations.begin()
              operations.write({
                type: `insert`,
                value: { id: `row`, version },
              })
              operations.commit()
            }
            return version === 1 ? true : replay.promise
          },
          unloadSubset: () => {},
        }
      },
    },
  })
  const subscription = collection.subscribeChanges(
    (changes) => {
      callbackCount++
      for (const change of changes) {
        if (change.type === `delete`) visible.delete(change.key)
        else visible.set(change.key, change.value)
      }
    },
    { includeInitialState: false },
  )
  subscription.on(`status:change`, ({ status }) => statusEvents.push(status))
  let errorCount = 0
  subscription.on(`loadSubset:error`, () => errorCount++)
  const rows = (source: Iterable<Row>) =>
    [...source].map(({ id, version }) => ({ id, version }))
  try {
    subscription.requestSnapshot()
    sync.begin()
    sync.truncate()
    sync.commit()
    await flushPromises()
    observe(`replaying`, {
      status: subscription.status,
      loads: loadCount,
      rows: rows(visible.values()),
      collectionRows: rows(collection.toArray),
      statusEvents: statusEvents.slice(),
    })

    await collection.cleanup()
    const eventsAfterCleanup = statusEvents.length
    const callbacksAfterCleanup = callbackCount
    const errorsAfterCleanup = errorCount
    const lastErrorAfterCleanup = subscription.lastError
    if (history.outcome === `resolve`) replay.resolve()
    else replay.reject(new Error(`obsolete replay failed`))
    await flushPromises()
    observe(`reach`, cleanupSettlementState)
    observe(`after settlement`, {
      rows: rows(visible.values()),
      callbacksSinceCleanup: callbackCount - callbacksAfterCleanup,
      statusEventsSinceCleanup: statusEvents.slice(eventsAfterCleanup),
      errorsSinceCleanup: errorCount - errorsAfterCleanup,
      lastErrorUnchanged: subscription.lastError === lastErrorAfterCleanup,
    })
  } finally {
    replay.resolve()
    subscription.unsubscribe()
    await collection.cleanup()
  }
}

describe(`CollectionSubscription replay cleanup settlement`, () => {
  oracleProperty({
    id: `subscription-replay.cleanup-settlement`,
    law: {
      statement: cleanupSettlementLaw,
      authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
      limits: `One demand and one pending truncate replay that writes a new version or nothing, settled by resolve or reject after Collection cleanup; no restart after cleanup.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/sync.ts`],
    histories: {
      arbitrary: fc.record({
        outcome: fc.constantFrom(`resolve` as const, `reject` as const),
        replayWrites: fc.boolean(),
      }),
      runs: 30,
      fixedSeeds: [20261220],
      states: [cleanupSettlementState],
      constructed: ([`resolve`, `reject`] as const).map((outcome) => ({
        name: `${outcome} a replay that wrote before cleanup`,
        enters: [cleanupSettlementState],
        build: (): CleanupSettlementHistory => ({
          outcome,
          replayWrites: true,
        }),
      })),
    },
    model: predictCleanupSettlement,
    driver: driveCleanupSettlement,
    check: (_history, observations, expected) => {
      for (const [checkpoint, value] of [
        [`replaying`, expected.replaying],
        [`after settlement`, expected.afterSettlement],
      ] as const) {
        const verdict = judgeObservation(
          observations,
          checkpoint,
          value,
          cleanupSettlementLaw,
        )
        if (verdict.kind !== `pass`) return verdict
      }
      return pass
    },
    reached: (_history, observations) => reachedStates(observations),
    calibrations: [
      {
        name: `an obsolete settlement publishes a ready status`,
        law: cleanupSettlementLaw,
        history: { constructed: `resolve a replay that wrote before cleanup` },
        corrupt: (observations) =>
          corruptObservation<{ statusEventsSinceCleanup: Array<string> }>(
            observations,
            `after settlement`,
            (after) => ({ ...after, statusEventsSinceCleanup: [`ready`] }),
          ),
      },
      {
        name: `an obsolete settlement calls the subscriber`,
        law: cleanupSettlementLaw,
        history: { constructed: `reject a replay that wrote before cleanup` },
        corrupt: (observations) =>
          corruptObservation<{ callbacksSinceCleanup: number }>(
            observations,
            `after settlement`,
            (after) => ({ ...after, callbacksSinceCleanup: 1 }),
          ),
      },
    ],
  })
})

/**
 * ### Adapter ownership across replay generations
 *
 * One to three subscriptions each hold one demand for the whole source, so
 * one adapter resource serves them. The adapter starts the resource on its
 * first live lease and stops it when the last lease is released. Generation 2
 * is a truncate whose replay loads resolve, reject, or throw; a throw is a
 * rejection that core releases with `unloadSubset`. Generation 3 is a
 * successful truncate. Every lease is released exactly once, starts equal
 * stops at the end, and the resource never stops while another owner holds
 * a lease.
 */
type AdapterOwnershipHistory = {
  owners: 1 | 2 | 3
  outcome: `resolve` | `reject` | `throw`
}
const adapterOwnershipLaw = `replay keeps adapter lease ownership balanced across generations`
const adapterOwnershipState = `second-generation replay failed with several owners`

function predictAdapterOwnership(history: AdapterOwnershipHistory) {
  const { owners, outcome } = history
  return {
    acquired: { leases: owners, starts: 1, stops: 0 },
    // The one owner's old lease retires before its replay starts again.
    replaying: {
      versions: Array.from({ length: owners }, () => [2]),
      ...(owners === 1 ? { starts: 2, stops: 1 } : { stops: 0 }),
    },
    replacements: Array.from({ length: owners }, () =>
      outcome === `resolve` ? `fulfilled` : `rejected with the adapter failure`,
    ),
    settledVersions: Array.from({ length: owners }, () => [2]),
    nextVersions: Array.from({ length: owners }, () => [3]),
    released: {
      beforeUnsubscribe: owners,
      afterFirstUnsubscribe: owners - 1,
      afterAllUnsubscribe: 0,
      startsEqualStops: true,
      eachLoadReleasedOnce: true,
      releaseErrors: [],
    },
  }
}

async function driveAdapterOwnership(
  history: AdapterOwnershipHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  type Row = { id: number; version: number }
  const { owners, outcome } = history
  const liveLeases = new Set<LoadSubsetOptions>()
  const loads: Array<LoadSubsetOptions> = []
  const releases: Array<LoadSubsetOptions> = []
  const releaseErrors: Array<string> = []
  const pending: Array<ReturnType<typeof createDeferred<void>>> = []
  const failure = new Error(`adapter startup failed`)
  let generation = 1
  let starts = 0
  let stops = 0
  let sync!: Parameters<SyncConfig<Row, number>[`sync`]>[0]
  const source = createCollection<Row, number>({
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: (options) => {
            if (liveLeases.size === 0) starts++
            liveLeases.add(options)
            operations.begin()
            operations.write({
              type: source.has(1) ? `update` : `insert`,
              value: { id: 1, version: generation },
            })
            operations.commit()
            loads.push(options)
            if (generation === 2 && outcome === `throw`) throw failure
            if (generation !== 2) return true
            const result = createDeferred<void>()
            pending.push(result)
            return result.promise
          },
          unloadSubset: (options) => {
            if (!liveLeases.delete(options))
              releaseErrors.push(`released a lease that was not live`)
            releases.push(options)
            if (liveLeases.size === 0) stops++
          },
        }
      },
    },
  })
  const views = Array.from(
    { length: owners },
    () => new Map<string | number, number>(),
  )
  const subscriptions = views.map((view) =>
    source.subscribeChanges(
      (changes) => {
        for (const change of changes) {
          if (change.type === `delete`) view.delete(change.key)
          else view.set(change.key, change.value.version)
        }
      },
      { includeInitialState: false },
    ),
  )
  const versions = () => views.map((view) => [...view.values()])
  try {
    for (const subscription of subscriptions) subscription.requestSnapshot({})
    observe(`acquired`, { leases: liveLeases.size, starts, stops })
    generation = 2
    sync.begin()
    sync.truncate()
    sync.commit()
    const waiters = Promise.allSettled(
      subscriptions.map(
        (subscription) => subscription.pendingTruncateReplacement,
      ),
    )
    await flushPromises()
    observe(`replaying`, {
      versions: versions(),
      ...(owners === 1 ? { starts, stops } : { stops }),
    })
    if (owners > 1 && outcome !== `resolve`)
      observe(`reach`, adapterOwnershipState)
    for (const result of pending) {
      if (outcome === `reject`) result.reject(failure)
      else result.resolve()
    }
    const settled = await waiters
    observe(
      `replacements`,
      settled.map((result) =>
        result.status === `fulfilled`
          ? result.value === undefined
            ? `fulfilled`
            : `fulfilled with a value`
          : result.reason === failure
            ? `rejected with the adapter failure`
            : `rejected with another reason`,
      ),
    )
    await flushPromises()
    observe(`settled versions`, versions())

    generation = 3
    sync.begin()
    sync.truncate()
    sync.commit()
    await flushPromises()
    observe(`next versions`, versions())
    const beforeUnsubscribe = liveLeases.size
    subscriptions[0]!.unsubscribe()
    const afterFirstUnsubscribe = liveLeases.size
    for (const subscription of subscriptions) subscription.unsubscribe()
    observe(`released`, {
      beforeUnsubscribe,
      afterFirstUnsubscribe,
      afterAllUnsubscribe: liveLeases.size,
      startsEqualStops: starts === stops,
      eachLoadReleasedOnce:
        releases.length === loads.length &&
        loads.every(
          (options) =>
            releases.filter((released) => released === options).length === 1,
        ),
      releaseErrors,
    })
  } finally {
    for (const result of pending) result.resolve()
    for (const subscription of subscriptions) subscription.unsubscribe()
    await source.cleanup()
  }
}

describe(`CollectionSubscription replay adapter ownership`, () => {
  oracleProperty({
    id: `subscription-replay.adapter-ownership`,
    law: {
      statement: adapterOwnershipLaw,
      authority: `Collection loadSubset and unloadSubset contract (each acquisition is released once); maintainer decision that a synchronous adapter throw is a rejection that core releases with unloadSubset.`,
      limits: `One to three owners of one whole-source demand, a second generation whose replay loads resolve, reject or throw, and a successful third generation.`,
    },
    owns: [`src/collection/subscription.ts`, `src/collection/sync.ts`],
    histories: {
      arbitrary: fc.record({
        owners: fc.constantFrom(1 as const, 2 as const, 3 as const),
        outcome: fc.constantFrom(
          `resolve` as const,
          `reject` as const,
          `throw` as const,
        ),
      }),
      runs: 30,
      fixedSeeds: [20261221],
      states: [adapterOwnershipState],
      constructed: ([`reject`, `throw`] as const).map((outcome) => ({
        name: `two owners whose second generation replay ${outcome}s`,
        enters: [adapterOwnershipState],
        build: (): AdapterOwnershipHistory => ({ owners: 2, outcome }),
      })),
    },
    model: predictAdapterOwnership,
    driver: driveAdapterOwnership,
    check: (_history, observations, expected) => {
      for (const [checkpoint, value] of [
        [`acquired`, expected.acquired],
        [`replaying`, expected.replaying],
        [`replacements`, expected.replacements],
        [`settled versions`, expected.settledVersions],
        [`next versions`, expected.nextVersions],
        [`released`, expected.released],
      ] as const) {
        const verdict = judgeObservation(
          observations,
          checkpoint,
          value,
          adapterOwnershipLaw,
        )
        if (verdict.kind !== `pass`) return verdict
      }
      return pass
    },
    reached: (_history, observations) => reachedStates(observations),
    calibrations: [
      {
        name: `a thrown second-generation lease is never released`,
        law: adapterOwnershipLaw,
        history: {
          constructed: `two owners whose second generation replay throws`,
        },
        corrupt: (observations) =>
          corruptObservation<{ eachLoadReleasedOnce: boolean }>(
            observations,
            `released`,
            (released) => ({ ...released, eachLoadReleasedOnce: false }),
          ),
      },
      {
        name: `retiring one owner stops the shared resource`,
        law: adapterOwnershipLaw,
        history: {
          constructed: `two owners whose second generation replay rejects`,
        },
        corrupt: (observations) =>
          corruptObservation<{ stops: number }>(
            observations,
            `replaying`,
            (replaying) => ({ ...replaying, stops: 1 }),
          ),
      },
    ],
  })
})

/**
 * ## Does replay stay sound when production reenters itself?
 *
 * A raw subscriber, an adapter, and a readiness listener may call back into
 * the subscription while it replays. The laws above still hold in those
 * histories, and the `subscription-replay.reentry` property judges them
 * through a separate step model
 * (`collection-subscription-replay-reentry-oracle.ts`):
 *
 * - Every applied source transaction publishes its effect on rows as one raw
 *   callback batch, including a truncate that a subscriber callback starts
 *   from inside a replay acquisition's write, and a write whose callback
 *   throws. The source commit surfaces that callback's failure, and the
 *   write stays applied.
 * - A truncate applied after an acquisition attempt started aborts it, even
 *   while the attempt's own `loadSubset` call is still running. So does the
 *   release of its demand. An aborted acquisition's settlement decides
 *   nothing: it reports no error, holds no readiness, and no replay waits
 *   for it (glossary, "abort"). This holds for an ordinary acquisition, one
 *   that a request started, whose own call starts the truncate: the
 *   truncate's replay acquires its demand again and takes over the hold, so
 *   readiness returns when that replay settles, even when the aborted
 *   acquisition's promise never settles. An obsolete or aborted acquisition
 *   neither satisfies nor blocks readiness
 *   (progressive-source-readiness P3); the 1.0 RC migration guide states
 *   that aborted loads no longer hold readiness. The same holds when the
 *   caller aborts its own request signal during the acquisition's call: the
 *   load ends, its settlement reports nothing, and the demand stays a
 *   logical owner that a later truncate replays without acquiring it.
 * - Readiness waits for every current held acquisition, including a demand
 *   acquired from an adapter unload while a truncate replaces its peer's
 *   lease, and a final demand reacquired from its own release, ready event,
 *   or unload. The pending truncate replacement settles when readiness
 *   returns: it rejects with the current attempt's reported failure and
 *   fulfills otherwise.
 * - A release publishes nothing by itself. The source decides what it
 *   retains: a delete that the adapter commits from the released lease's
 *   unload publishes like any applied transaction, for the released
 *   demand's row or another one, with overlapping predicates or not, and a
 *   peer replay's later failure does not retract it.
 * - Every acquisition lease is released exactly once.
 *
 * The model keeps one record per acquisition attempt, its abort, and its
 * lease release, and computes rows, batches, status events, errors and the
 * replacement's settlement at each top-level step. It is not the replay
 * implementation: it has no attempt setup, sibling tracking, or publication
 * gate. The driver observes the public callback rows and batches, the
 * Collection rows, `status:change`, `loadSubset:error`, `lastError`, the
 * step's thrown error, each held settlement's signal, the
 * `pendingTruncateReplacement` promises, and the per-lease unload count.
 */
const reentryLaw = `Under subscriber, acquisition, unload and readiness reentry, raw subscriptions publish each applied transaction, aborted acquisitions decide nothing, and readiness and the truncate replacement wait only for current acquisitions.`
const quietLoad: ReentryLoad = {
  write: null,
  result: `sync`,
  hook: `none`,
  hookOutcome: `resolve`,
}
const reentryStep = (
  kind: ReentryStep[`kind`],
  fields: Partial<Omit<ReentryStep, `kind`>> = {},
): ReentryStep => ({
  kind,
  demand: 0,
  value: 0,
  pick: 0,
  outcome: `resolve`,
  ...fields,
})
const loadRow = (
  loads: ReadonlyArray<Partial<ReentryLoad>>,
): ReadonlyArray<ReentryLoad> =>
  Array.from({ length: reentryLoadSlots }, (_, ordinal) => ({
    ...quietLoad,
    ...loads[ordinal],
  }))
// Each construction keeps the generated history's first row value and
// outcome, and derives two more distinct values from it, so the hooks match
// only the write the construction names.
const reentryValues = (base: ReentryHistory) => {
  const first = base.steps[0]!.value
  return {
    a: first,
    b: (first + 1) % 4,
    c: (first + 2) % 4,
    outcome: base.steps[0]!.outcome,
  }
}
const noHooks = {
  subscriberHook: { kind: `none`, demand: 0, value: 0 },
  unloadHook: { kind: `none`, demand: 0, ordinal: 0, target: 0 },
  readyHook: { kind: `none`, demand: 0 },
  overlap: false,
} as const
const reentryConstructions: Array<{
  name: string
  state: string
  alsoEnters?: ReadonlyArray<string>
  build: (base: ReentryHistory) => ReentryHistory
}> = [
  {
    name: `a replacement acquisition settles the aborted replay it replaces`,
    state: reentryStates.settledInsideReplacement,
    build: (base) => {
      const { a, b, outcome } = reentryValues(base)
      return {
        ...noHooks,
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`truncate`),
          reentryStep(`write`, { value: b }),
          reentryStep(`settle`),
        ],
        loads: [
          loadRow([
            { write: a },
            { result: `pending` },
            { result: `pending`, hook: `settle-older`, hookOutcome: outcome },
          ]),
          loadRow([]),
        ],
      }
    },
  },
  {
    name: `a subscriber truncates at a source write, and the nested replay fails`,
    state: reentryStates.subscriberTruncateAtWrite,
    build: (base) => {
      const { a, b, c } = reentryValues(base)
      return {
        ...noHooks,
        subscriberHook: { kind: `truncate`, demand: 0, value: b },
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`write`, { value: b }),
          reentryStep(`settle`),
          reentryStep(`settle`, { outcome: `reject` }),
          reentryStep(`write`, { value: c }),
        ],
        loads: [
          loadRow([{ write: a }, { result: `pending` }, { result: `pending` }]),
          loadRow([]),
        ],
      }
    },
  },
  {
    name: `a subscriber truncates at a replay acquisition's write`,
    state: reentryStates.subscriberTruncateInLoad,
    build: (base) => {
      const { a, b, c } = reentryValues(base)
      return {
        ...noHooks,
        subscriberHook: { kind: `truncate`, demand: 0, value: b },
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`settle`),
          reentryStep(`settle`),
        ],
        loads: [
          loadRow([
            { write: a },
            { write: b, result: `pending` },
            { write: c, result: `pending` },
          ]),
          loadRow([]),
        ],
      }
    },
  },
  {
    name: `a replay acquisition truncates before it returns`,
    state: reentryStates.loadTruncate,
    build: (base) => {
      const { a, b } = reentryValues(base)
      return {
        ...noHooks,
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`write`, { value: b }),
          reentryStep(`settle`, { pick: 1 }),
          reentryStep(`settle`),
        ],
        loads: [
          loadRow([
            { write: a },
            { result: `pending`, hook: `truncate` },
            { result: `pending` },
          ]),
          loadRow([]),
        ],
      }
    },
  },
  {
    name: `a replay superseded at its first demand's acquisition skips its peer`,
    state: reentryStates.supersededWithPeer,
    build: (base) => {
      const { a, b } = reentryValues(base)
      return {
        ...noHooks,
        steps: [
          reentryStep(`request`),
          reentryStep(`request`, { demand: 1 }),
          reentryStep(`truncate`),
          reentryStep(`settle`, { pick: 1 }),
          reentryStep(`settle`, { pick: 1 }),
          reentryStep(`settle`),
        ],
        loads: [
          loadRow([
            { write: a },
            { result: `pending`, hook: `truncate` },
            { write: b, result: `pending` },
          ]),
          loadRow([{ write: a }, { write: b, result: `pending` }, {}]),
        ],
      }
    },
  },
  {
    name: `a subscriber throws at a source commit while replay is held`,
    state: reentryStates.subscriberThrow,
    build: (base) => {
      const { a, b } = reentryValues(base)
      return {
        ...noHooks,
        subscriberHook: { kind: `throw`, demand: 0, value: b },
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`write`, { value: b }),
          reentryStep(`settle`),
        ],
        loads: [loadRow([{ write: a }, { result: `pending` }]), loadRow([])],
      }
    },
  },
  {
    name: `a failed demand and its successful peer are released`,
    state: reentryStates.releaseAfterFailedPeer,
    build: (base) => {
      const { a, b } = reentryValues(base)
      return {
        ...noHooks,
        steps: [
          reentryStep(`request`),
          reentryStep(`request`, { demand: 1 }),
          reentryStep(`truncate`),
          reentryStep(`settle`, { outcome: `reject` }),
          reentryStep(`settle`),
          reentryStep(`release`),
          reentryStep(`release`, { demand: 1 }),
          reentryStep(`delete`, { demand: 1 }),
        ],
        loads: [
          loadRow([{ write: a }, { write: b, result: `pending` }]),
          loadRow([{ write: a }, { write: b, result: `pending` }]),
        ],
      }
    },
  },
  {
    name: `an unload of the replaced lease acquires another demand`,
    state: reentryStates.acquireInUnload,
    build: (base) => {
      const { a, b } = reentryValues(base)
      return {
        ...noHooks,
        unloadHook: { kind: `request`, demand: 0, ordinal: 0, target: 1 },
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`settle`, { pick: 1 }),
          reentryStep(`settle`),
        ],
        loads: [
          loadRow([{ write: a }, { write: b, result: `pending` }]),
          loadRow([{ write: b, result: `pending` }]),
        ],
      }
    },
  },
  {
    name: `the final demand is released during replay, then reacquired`,
    state: reentryStates.reacquireAfterRelease,
    build: (base) => {
      const { a, b, c } = reentryValues(base)
      return {
        ...noHooks,
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`release`),
          reentryStep(`settle`),
          reentryStep(`request`),
        ],
        loads: [
          loadRow([
            { write: a },
            { write: b, result: `pending` },
            { write: c },
          ]),
          loadRow([]),
        ],
      }
    },
  },
  {
    name: `the final demand is reacquired from its release's ready event`,
    state: reentryStates.reacquireInReady,
    build: (base) => {
      const { a, b } = reentryValues(base)
      return {
        ...noHooks,
        readyHook: { kind: `request`, demand: 0 },
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`release`),
          reentryStep(`settle`),
        ],
        loads: [
          loadRow([{ write: a }, { write: b, result: `pending` }]),
          loadRow([]),
        ],
      }
    },
  },
  {
    name: `the final demand is reacquired from its held lease's unload`,
    state: reentryStates.reacquireInUnload,
    build: (base) => {
      const { a, b } = reentryValues(base)
      return {
        ...noHooks,
        unloadHook: { kind: `request`, demand: 0, ordinal: 1, target: 0 },
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`release`),
          reentryStep(`settle`),
          reentryStep(`settle`),
        ],
        loads: [
          loadRow([
            { write: a },
            { write: b, result: `pending` },
            { result: `pending` },
          ]),
          loadRow([]),
        ],
      }
    },
  },
  {
    name: `a released lease's unload deletes a row while the peer replay is held`,
    state: reentryStates.unloadDeleteDuringReplay,
    build: (base) => {
      const { a, b, outcome } = reentryValues(base)
      return {
        ...noHooks,
        overlap: base.overlap,
        unloadHook: {
          kind: `delete`,
          demand: 0,
          ordinal: 1,
          target: base.steps[0]!.demand,
        },
        steps: [
          reentryStep(`request`),
          reentryStep(`request`, { demand: 1 }),
          reentryStep(`truncate`),
          reentryStep(`release`),
          reentryStep(`settle`, { pick: 1, outcome }),
          reentryStep(`settle`),
        ],
        loads: [
          loadRow([{ write: a }, { write: b, result: `pending` }]),
          loadRow([{ write: a }, { write: b, result: `pending` }]),
        ],
      }
    },
  },
  {
    name: `a released lease's unload deletes a row outside replay`,
    state: reentryStates.unloadDeleteOutsideReplay,
    build: (base) => {
      const { a } = reentryValues(base)
      return {
        ...noHooks,
        overlap: base.overlap,
        unloadHook: {
          kind: `delete`,
          demand: 0,
          ordinal: 0,
          target: base.steps[0]!.demand,
        },
        steps: [
          reentryStep(`request`),
          reentryStep(`request`, { demand: 1 }),
          reentryStep(`release`),
        ],
        loads: [loadRow([{ write: a }]), loadRow([{ write: a }])],
      }
    },
  },
  // The three histories below give demand `two`'s ordinary acquisition a
  // load that starts a truncate and then holds a promise. The truncate aborts
  // it during its own call; the replay acquires both demands again.
  {
    name: `an ordinary acquisition truncates after a failed replay, and its promise never settles`,
    state: reentryStates.ordinaryTruncateAfterFailedReplay,
    alsoEnters: [reentryStates.abortedOrdinaryHeldAfterReplacement],
    build: (base) => {
      const { a, b } = reentryValues(base)
      return {
        ...noHooks,
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`request`, { demand: 1 }),
          reentryStep(`write`, { value: b }),
          reentryStep(`settle`),
          reentryStep(`settle`, { pick: 1 }),
        ],
        loads: [
          loadRow([{ write: a }, { result: `throw` }, { result: `pending` }]),
          loadRow([
            { result: `pending`, hook: `truncate` },
            { result: `pending` },
          ]),
        ],
      }
    },
  },
  {
    name: `an ordinary acquisition truncates while a replay is held`,
    state: reentryStates.ordinaryTruncateOverHeldReplay,
    build: (base) => {
      const { a, b, outcome } = reentryValues(base)
      return {
        ...noHooks,
        steps: [
          reentryStep(`request`),
          reentryStep(`truncate`),
          reentryStep(`request`, { demand: 1 }),
          reentryStep(`write`, { value: b }),
          reentryStep(`settle`, { pick: 1 }),
          reentryStep(`settle`, { pick: 2 }),
          reentryStep(`settle`, { outcome }),
        ],
        loads: [
          loadRow([{ write: a }, { result: `pending` }, { result: `pending` }]),
          loadRow([
            { result: `pending`, hook: `truncate` },
            { result: `pending` },
          ]),
        ],
      }
    },
  },
  {
    name: `an ordinary acquisition truncates, and its promise settles after the replay`,
    state: reentryStates.ordinaryLoadTruncate,
    build: (base) => {
      const { a, outcome } = reentryValues(base)
      return {
        ...noHooks,
        steps: [
          reentryStep(`request`),
          reentryStep(`request`, { demand: 1 }),
          reentryStep(`settle`),
          reentryStep(`settle`, { pick: 1 }),
          reentryStep(`settle`, { outcome }),
        ],
        loads: [
          loadRow([{ write: a }, { result: `pending` }]),
          loadRow([
            { result: `pending`, hook: `truncate` },
            { result: `pending` },
          ]),
        ],
      }
    },
  }, // The three histories below abort demand `one`'s caller signal from inside
  // its ordinary acquisition's own call. The demand stays a logical owner, so
  // a later truncate replays it without acquiring it.
  {
    name: `the caller aborts its request during its acquisition, whose promise never settles`,
    state: reentryStates.callerAbortedHeld,
    alsoEnters: [reentryStates.callerAbortInLoad],
    build: (base) => {
      const { a } = reentryValues(base)
      return {
        ...noHooks,
        steps: [
          reentryStep(`request`),
          reentryStep(`request`, { demand: 1 }),
          reentryStep(`truncate`),
        ],
        loads: [
          loadRow([{ write: a, result: `pending`, hook: `abort` }]),
          loadRow([{ write: a }]),
        ],
      }
    },
  },
  {
    name: `the caller aborts its request during its acquisition, whose promise settles later`,
    state: reentryStates.callerAbortInLoad,
    build: (base) => {
      const { outcome } = reentryValues(base)
      return {
        ...noHooks,
        steps: [reentryStep(`request`), reentryStep(`settle`, { outcome })],
        loads: [loadRow([{ result: `pending`, hook: `abort` }]), loadRow([])],
      }
    },
  },
  {
    name: `the caller aborts its request during its acquisition, which then throws`,
    state: reentryStates.callerAbortInLoad,
    build: () => ({
      ...noHooks,
      steps: [reentryStep(`request`), reentryStep(`truncate`)],
      loads: [loadRow([{ result: `throw`, hook: `abort` }]), loadRow([])],
    }),
  },
]
// Each calibration corrupts one owed observation of its construction's
// critical step: the wrong answer that a plausible implementation gives.
const corruptReentryStep = (
  step: number,
  change: (checkpoint: ReentryCheckpoint) => ReentryCheckpoint,
) =>
  ((observations: ReadonlyArray<Observation>) =>
    observations.map((observation) =>
      observation.checkpoint.startsWith(`step ${step}:`)
        ? {
            ...observation,
            value: change(observation.value as ReentryCheckpoint),
          }
        : observation,
    )) as (
    observations: ReadonlyArray<Observation>,
  ) => ReadonlyArray<Observation>
const reentryCalibrations: Array<{
  name: string
  construction: string
  corrupt: (
    observations: ReadonlyArray<Observation>,
  ) => ReadonlyArray<Observation>
}> = [
  {
    name: `the replaced replay is still current when its provider settles it`,
    construction: reentryConstructions[0]!.name,
    corrupt: corruptReentryStep(2, (value) => ({
      ...value,
      settlements: value.settlements.map((settled) => ({
        ...settled,
        aborted: false,
      })),
    })),
  },
  {
    name: `a nested truncate from a subscriber does not delete the written row`,
    construction: reentryConstructions[1]!.name,
    corrupt: corruptReentryStep(2, (value) => ({
      ...value,
      rows: value.source.length > 0 ? value.rows : [{ id: `one`, value: 9 }],
    })),
  },
  {
    name: `readiness returns between reentrant truncate replacements`,
    construction: reentryConstructions[2]!.name,
    corrupt: corruptReentryStep(1, (value) => ({
      ...value,
      statusChanges: [`loadingSubset`, `ready`, `loadingSubset`],
    })),
  },
  {
    name: `readiness waits for the replay that truncated before returning`,
    construction: reentryConstructions[3]!.name,
    corrupt: corruptReentryStep(3, (value) => ({
      ...value,
      status: `loadingSubset`,
    })),
  },
  {
    name: `the superseded replay starts its peer demand's acquisition`,
    construction: reentryConstructions[4]!.name,
    corrupt: corruptReentryStep(2, (value) => ({
      ...value,
      loads: [value.loads[0]!, value.loads[1]! + 1],
    })),
  },
  {
    name: `the source commit swallows the subscriber failure`,
    construction: reentryConstructions[5]!.name,
    corrupt: corruptReentryStep(2, (value) => ({ ...value, thrown: null })),
  },
  {
    name: `releasing the failed demand evicts its applied row`,
    construction: reentryConstructions[6]!.name,
    corrupt: corruptReentryStep(5, (value) => ({
      ...value,
      rows: value.rows.filter(({ id }) => id !== `one`),
    })),
  },
  {
    name: `readiness ignores the demand acquired from the unload`,
    construction: reentryConstructions[7]!.name,
    corrupt: corruptReentryStep(2, (value) => ({ ...value, status: `ready` })),
  },
  {
    name: `reacquisition republishes the retained row`,
    construction: reentryConstructions[8]!.name,
    corrupt: corruptReentryStep(4, (value) => ({
      ...value,
      batches: [...value.batches, value.batches.at(-1) ?? []],
    })),
  },
  {
    name: `the ready event's reacquisition starts no acquisition`,
    construction: reentryConstructions[9]!.name,
    corrupt: corruptReentryStep(2, (value) => ({
      ...value,
      loads: [value.loads[0]! - 1, value.loads[1]!],
    })),
  },
  {
    name: `readiness waits for the obsolete replay lease`,
    construction: reentryConstructions[10]!.name,
    corrupt: corruptReentryStep(3, (value) => ({
      ...value,
      status: `ready`,
      replacements: value.replacements.map(() => `fulfilled`),
    })),
  },
  {
    name: `the unload's source delete is not published`,
    construction: reentryConstructions[11]!.name,
    corrupt: corruptReentryStep(3, (value) => ({ ...value, batches: [] })),
  },
  {
    name: `the peer replay's failure retracts the unload's delete`,
    construction: reentryConstructions[11]!.name,
    corrupt: corruptReentryStep(4, (value) => ({
      ...value,
      rows: [...value.rows, { id: `one`, value: 9 }],
    })),
  },
  {
    name: `readiness waits for the ordinary acquisition that its own truncate aborted`,
    construction: reentryConstructions[13]!.name,
    corrupt: corruptReentryStep(5, (value) => ({
      ...value,
      status: `loadingSubset`,
      statusChanges: [],
    })),
  },
  {
    name: `the replay skips the demand whose ordinary acquisition it aborted`,
    construction: reentryConstructions[14]!.name,
    corrupt: corruptReentryStep(2, (value) => ({
      ...value,
      loads: [value.loads[0]!, value.loads[1]! - 1],
    })),
  },
  {
    name: `the ordinary acquisition is still current when its promise settles`,
    construction: reentryConstructions[15]!.name,
    corrupt: corruptReentryStep(4, (value) => ({
      ...value,
      settlements: value.settlements.map((settled) => ({
        ...settled,
        aborted: false,
      })),
    })),
  },
  {
    name: `readiness waits for the acquisition whose caller aborted it`,
    construction: reentryConstructions[16]!.name,
    corrupt: corruptReentryStep(0, (value) => ({
      ...value,
      status: `loadingSubset`,
      statusChanges: [`loadingSubset`],
    })),
  },
  {
    name: `the caller-aborted acquisition holds readiness until it settles`,
    construction: reentryConstructions[17]!.name,
    corrupt: corruptReentryStep(0, (value) => ({
      ...value,
      status: `loadingSubset`,
      statusChanges: [`loadingSubset`],
    })),
  },
  {
    name: `the caller-aborted acquisition's rejection passes through loading`,
    construction: reentryConstructions[18]!.name,
    corrupt: corruptReentryStep(0, (value) => ({
      ...value,
      statusChanges: [`loadingSubset`, `ready`],
    })),
  },
  {
    name: `the truncate acquires the demand whose caller aborted it`,
    construction: reentryConstructions[18]!.name,
    corrupt: corruptReentryStep(1, (value) => ({
      ...value,
      loads: [value.loads[0]! + 1, value.loads[1]!],
    })),
  },
  {
    name: `release evicts rows by predicate membership beside the source's delete`,
    construction: reentryConstructions[12]!.name,
    corrupt: corruptReentryStep(2, (value) => ({
      ...value,
      batches: [
        ...value.batches,
        [{ type: `delete`, key: `one`, value: { id: `one`, value: 9 } }],
      ],
    })),
  },
]

describe(`CollectionSubscription replay reentry oracle`, () => {
  oracleProperty({
    id: `subscription-replay.reentry`,
    law: {
      statement: reentryLaw,
      authority: `2026-10-30 raw Collection publication decision; glossary "abort", "acquisition attempt", and "acquisition release"; docs/contributing/oracle-reviews/progressive-source-readiness-tla/README.md P3, "An obsolete or aborted acquisition neither satisfies nor blocks readiness. A truncate replacement takes over the hold."; docs/guides/migrate-to-1-0-rc.md, "aborted loads no longer hold readiness, and core ignores their later promise results"; the replay laws stated above.`,
      limits: `Two demands, up to eight top-level steps, four scripted acquisitions per demand, one subscriber, unload (request or source delete), and ready hook each, and disjoint or overlapping demand predicates. An acquisition whose load table starts a truncate holds a promise; one that then returns \`true\` or throws is not generated. A caller aborts its request only from inside an ordinary acquisition's own call, never from a replay acquisition or after a truncate in that call. Not judged: the unload point of a held or failed lease after a truncate, of a lease whose call a truncate interrupts, or of a caller-aborted lease, and the replacement's settlement while a sibling stays held after a current failure.`,
    },
    owns: [`src/collection/subscription.ts`],
    histories: {
      arbitrary: reentryHistoryArbitrary,
      runs: 50,
      fixedSeeds: [20261217],
      states: reentryConstructions.flatMap(({ state, alsoEnters = [] }) => [
        state,
        ...alsoEnters,
      ]),
      constructed: reentryConstructions.map(
        ({ name, state, alsoEnters = [], build }) => ({
          name,
          enters: [state, ...alsoEnters],
          build,
        }),
      ),
    },
    resolve: resolveReentryHistory,
    model: reentryModel,
    driver: runReentryHistory,
    check: (_plan, observations, expected) =>
      checkReentry(reentryLaw, observations, expected),
    calibrations: reentryCalibrations.map(
      ({ name, construction, corrupt }) => ({
        name,
        law: reentryLaw,
        history: { constructed: construction },
        corrupt,
      }),
    ),
  })
})
