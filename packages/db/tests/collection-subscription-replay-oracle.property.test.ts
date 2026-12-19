import { fc } from '@fast-check/vitest'
import { afterEach, beforeEach, describe, expect } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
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
} from './oracle-assertion-adapter.js'
import { flushPromises } from './utils.js'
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
import type { Collection } from '../src/collection/index.js'
import type {
  ChangeMessageOrDeleteKeyMessage,
  LoadSubsetOptions,
  SyncConfig,
} from '../src/types.js'
import type { Scheduler } from 'fast-check'

/**
 * # Do raw subscriptions follow applied transactions during replay?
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
    calibrations: zeroStates.map((state) => ({
      name: `missing ${state} despite earlier sign changes`,
      law: zeroLaw,
      history: { constructed: zeroBuilder },
      corrupt: (observations) =>
        observations.filter(({ checkpoint }) => checkpoint !== state),
    })),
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

// The existing independent helper retains its model and comparison checkpoints.
oracleProperty({
  id: `subscription-replay.sequential`,
  law: {
    statement: `A load failure preserves applied raw source writes and reports the original error.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `The existing bounded scenario grammar and its public-row, error, readiness, and event checkpoints; no additional histories are claimed.`,
  },
  owns: [
    `src/collection/subscription.ts`,
    `src/collection/ordered-snapshots.ts`,
  ],
  histories: {
    arbitrary: sequentialReplayScenarioArbitrary,
    runs: 30,
    fixedSeeds: [1761],
    states: [`async sequential transactions applied before load settlement`],
    constructed: ([`resolve`, `reject`] as const).map((outcome) => ({
      name: `apply sequential transactions before ${outcome}`,
      enters: [`async sequential transactions applied before load settlement`],
      build: (history: SequentialReplayScenario): SequentialReplayScenario => ({
        ...history,
        initialRows: [{ id: `one`, value: 1 }],
        // Replacing one load preserves the original one-to-three-load grammar.
        loads: [
          { rows: [{ id: `one`, value: 2 }], outcome },
          ...history.loads.slice(1),
        ],
      }),
    })),
    fixed: [
      {
        name: `publishes a new transaction restoring a row after a synchronous replay failure`,
        history: {
          initialRows: [{ id: `one`, value: 0 }],
          loads: [
            { rows: [], outcome: `throw` },
            { rows: [{ id: `one`, value: 0 }], outcome: `return` },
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
        }),
    ),
  check: (plan, observations, judgment) =>
    requirePublicationReach(
      observations,
      judgment,
      plan.history.loads.some(
        ({ outcome }) => outcome === `resolve` || outcome === `reject`,
      )
        ? [`async sequential transactions applied before load settlement`]
        : [],
      `sequential applied publication`,
    ),
  reached: (_plan, observations) =>
    observations
      .filter(({ value }) => value === true)
      .map(({ checkpoint }) => checkpoint),
  calibrations: ([`resolve`, `reject`] as const).map((outcome) => ({
    name: `late-only sequential check accepts callbacks delayed until ${outcome}`,
    law: `sequential applied publication`,
    history: { constructed: `apply sequential transactions before ${outcome}` },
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
