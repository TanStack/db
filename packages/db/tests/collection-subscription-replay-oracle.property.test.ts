import { fc } from '@fast-check/vitest'
import { describe, expect, it } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { BTreeIndex } from '../src/indexes/btree-index.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { DeduplicatedLoadSubset } from '../src/query/subset-dedupe.js'
import { createTransaction } from '../src/transactions.js'
import { valueOrderBy } from './collection-subscription-ordered-fixture.js'
import {
  oracleFixedSeed,
  oracleRoute,
  readOracleRunConfig,
} from './oracle-config.js'
import { oracleProperty, pass, violation } from './oracle-property.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import { flushPromises } from './utils.js'
import { evaluateReferenceExpression } from './reference-expression-oracle.js'
import {
  expectSameSubsetRequest,
  recordPublishedChanges,
  sortedChanges,
  sortedRows,
} from './collection-subscription-replay-support.js'
import {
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
import type { CollectionSubscription } from '../src/collection/subscription.js'
import type { Observation } from './oracle-property.js'
import type {
  ChangeMessageOrDeleteKeyMessage,
  LoadSubsetOptions,
} from '../src/types.js'
import type { Scheduler } from 'fast-check'

// Reading the replay boundary is one of the driver's observations. Preserve a
// failed read in the trace so the law can reject it at that publication cut.
function readReplayBarrier(subscription: CollectionSubscription) {
  try {
    return subscription.truncateReplacementCompletion !== undefined
  } catch (error) {
    return { failure: error instanceof Error ? error.name : String(error) }
  }
}

/**
 * # Does replay replace a source atomically under hostile timing?
 *
 * Replay rebuilds a subscription while old acquisitions, source writes,
 * optimistic state, callbacks, and cleanup may still be in flight. The public
 * snapshot must change only when the newest complete replay earns authority.
 * Older, failed, aborted, or released work may settle and release resources,
 * but it must not leak rows or overwrite a newer snapshot. A newer replay
 * aborts the older attempts' loads, and an abort ends a load (maintainer
 * decision): the newest replay does not wait for them. An `unloadSubset`
 * that throws is an adapter bug: the subscription reports it uncaught once,
 * and it is not a replay failure, so the replay continues as if the release
 * had succeeded.
 * A direct snapshot can select source rows while replay keeps publication
 * private. A later ordered local snapshot must continue after those selected
 * rows, including during subscriber callback reentry.
 *
 * Small scenario records describe source rows, logical demands, replay
 * attempts, settlement order, release points, and later source actions; their
 * grammar lives in collection-subscription-replay-grammar-oracle.ts. Plain
 * Map-based reducers compute the expected snapshot and event batches. The
 * production driver uses real Collection subscriptions, indexes, transactions,
 * and callback reentry. It compares every intermediate publication, not only
 * the final rows.
 *
 * `collection-subscription-lifecycle-publication-oracle.property.test.ts`
 * owns the general public-row and exact-batch law. This file applies it to
 * replay-specific schedules, including same-key source changes after a failed
 * replay. The Collection `subscribeChanges` contract supplies the public
 * observation. General owner/attempt status is modeled in the lifecycle
 * grammar, and optimistic transaction semantics in the optimistic-history
 * oracle.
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
    .map(({ operation, outcome, serverRetainsTarget, values }) => ({
      operation,
      outcome,
      serverRetainsTarget,
      initialValue: values[0]!,
      optimisticValue: values[1]!,
      serverValue: values[2]!,
    }))

function rowsById(
  rows: ReadonlyArray<ReplayRow>,
): Map<string | number, ReplayRow> {
  return new Map(rows.map((row) => [row.id, { ...row }]))
}

// Reach: replacements in which a row changed only by the sign of a zero.
let zeroSignReplacements = 0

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
      if (value.value === previousValue.value) zeroSignReplacements++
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

async function runReplayScenario(scenario: ReplayScenario): Promise<void> {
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
    oracleAssertion('existing comparison at 401', () =>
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
    begin()
    for (const row of rows) {
      write({
        type: sourceRows.has(row.id) ? `update` : `insert`,
        value: { ...row },
      })
    }
    commit()
    for (const row of rows) sourceRows.set(row.id, { ...row })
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
    oracleAssertion('existing comparison at 522', () =>
      expect(sortedRows(visible)).toEqual(sortedRows(expected)),
    )
  }

  const assertSource = () => {
    const actual = rowsById(
      collection.toArray.map(({ id, value }) => ({ id, value })),
    )
    oracleAssertion('existing comparison at 529', () =>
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
      return true
    }

    const previous = sourceRows.get(action.row.id)
    // A put of the value the source holds writes nothing; -0 is not 0.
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
    let expectedPublicationCount = publicationCount
    let lastReportedError: Error | undefined
    let modelReplayState:
      | {
          baseline: Map<string | number, ReplayRow>
          pending: Set<number>
          currentAttemptIndex: number
          publicationCount: number
          // The current attempt failed, even if its demand was released since.
          failed: boolean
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
      state.failed = false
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
      oracleAssertion('existing comparison at 620', () =>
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
          replayState.failed = true
        } else {
          oracleAssertion('existing comparison at 641', () =>
            expect(pending.signal?.aborted).toBe(true),
          )
        }
        pending.deferred.reject(pending.error)
      }
      replayState?.pending.delete(replayIndex)
      await flushPromises()
      assertSource()

      if (!replayState) {
        oracleAssertion('existing comparison at 650', () =>
          expect(subscription.status).toBe(`ready`),
        )
        assertPublished(expectedPublished)
        oracleAssertion('existing comparison at 652', () =>
          expect(subscription.lastError).toBe(lastReportedError),
        )
        return
      }

      const hasPendingReplay = replayState.pending.size > 0
      oracleAssertion('existing comparison at 657', () =>
        expect(subscription.status).toBe(
          hasPendingReplay ? `loadingSubset` : `ready`,
        ),
      )

      if (replayState.pending.size === 0) {
        const currentAttempt =
          scenario.attempts[replayState.currentAttemptIndex]!
        const currentAttemptSucceeds = currentAttempt.loads.every(
          ({ demandId, outcome }) =>
            !activeDemandIds.has(demandId) || outcome === `resolve`,
        )
        const previousPublication = new Map(expectedPublished)
        expectedPublished.clear()
        const nextRows = currentAttemptSucceeds
          ? sourceRows
          : replayState.baseline
        for (const [id, row] of nextRows) {
          expectedPublished.set(id, { ...row })
        }

        if (currentAttemptSucceeds) {
          const expectedBatch = publicationDiff(
            previousPublication,
            expectedPublished,
          )
          oracleAssertion('existing comparison at 682', () =>
            expect(publicationCount - replayState.publicationCount).toBe(
              Number(expectedBatch.length > 0),
            ),
          )
          if (expectedBatch.length > 0) {
            oracleAssertion('existing comparison at 686', () =>
              expect(sortedChanges(publicationBatches.at(-1)!)).toEqual(
                sortedChanges(expectedBatch),
              ),
            )
          }
          modelReplayState = undefined
        } else {
          oracleAssertion('existing comparison at 692', () =>
            expect(publicationCount).toBe(replayState.publicationCount),
          )
        }
        expectedPublicationCount = publicationCount
      } else {
        oracleAssertion('existing comparison at 696', () =>
          expect(publicationCount).toBe(replayState.publicationCount),
        )
      }

      assertPublished(expectedPublished)
      oracleAssertion('existing comparison at 700', () =>
        expect(subscription.lastError).toBe(lastReportedError),
      )
      oracleAssertion('existing comparison at 701', () =>
        expect(reportedErrors.at(-1)).toBe(lastReportedError),
      )
    }

    for (const [attemptIndex, attempt] of scenario.attempts.entries()) {
      modelReplayState ??= {
        baseline: new Map(expectedPublished),
        pending: new Set(),
        currentAttemptIndex: attemptIndex,
        publicationCount: expectedPublicationCount,
        failed: false,
      }
      startModelAttempt(modelReplayState, attemptIndex)

      for (const load of attempt.loads) {
        queuedLoads.push({ attemptIndex, load })
      }
      const firstReplayIndex = pendingReplays.length
      begin()
      truncate()
      commit()
      sourceRows.clear()
      await flushPromises()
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
        // A released request does not retract rows already applied by the
        // source. Releasing the final demand retires the replay: one that has
        // not failed publishes the rows the source applied, since nothing can
        // complete it; a failed one keeps the retained baseline (law 9).
        if (modelReplayState.pending.size === 0 && activeDemandIds.size === 0) {
          if (!modelReplayState.failed) {
            const previousPublication = new Map(expectedPublished)
            expectedPublished.clear()
            for (const [id, row] of sourceRows) {
              expectedPublished.set(id, { ...row })
            }
            const expectedBatch = publicationDiff(
              previousPublication,
              expectedPublished,
            )
            const priorPublicationCount = modelReplayState.publicationCount
            oracleAssertion('existing comparison at 761', () =>
              expect(publicationCount - priorPublicationCount).toBe(
                Number(expectedBatch.length > 0),
              ),
            )
            if (expectedBatch.length > 0) {
              oracleAssertion('existing comparison at 765', () =>
                expect(sortedChanges(publicationBatches.at(-1)!)).toEqual(
                  sortedChanges(expectedBatch),
                ),
              )
            }
          }
          expectedPublicationCount = publicationCount
          modelReplayState = undefined
        }
      }
      assertSource()
      assertPublished(expectedPublished)
      oracleAssertion('existing comparison at 776', () =>
        expect(publicationCount).toBe(
          modelReplayState?.publicationCount ?? expectedPublicationCount,
        ),
      )
      oracleAssertion('existing comparison at 779', () =>
        expect(subscription.lastError).toBe(lastReportedError),
      )
      oracleAssertion('existing comparison at 780', () =>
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

    oracleAssertion('existing comparison at 798', () =>
      expect(modelReplayState?.pending.size ?? 0).toBe(0),
    )

    for (const action of scenario.afterSettlement) {
      const countBeforeAction = publicationCount
      const previousPublication = new Map(expectedPublished)
      if (action.type === `request`) {
        queuedReacquisitions.add(action.demandId)
        activeDemandIds.add(action.demandId)
        subscription.requestSnapshot({
          optimizedOnly: false,
          where: demandWheres.get(action.demandId),
        })
        const row = sourceRows.get(action.demandId)
        if (!modelReplayState && row) {
          expectedPublished.set(action.demandId, { ...row })
        }
      }
      const applied = applySourceAction(action)
      if (applied && action.type === `delete`) {
        if (!modelReplayState) expectedPublished.delete(action.id)
      } else if (applied && action.type === `put`) {
        recordExpectedSourceWrite([action.row], { type: `ordinary` }, true)
        assertSourceWrites()
        if (!modelReplayState) {
          expectedPublished.set(action.row.id, { ...action.row })
        }
      }
      assertSource()
      assertPublished(expectedPublished)
      const expectedBatch = publicationDiff(
        previousPublication,
        expectedPublished,
      )
      const expectsPublication =
        !modelReplayState &&
        (action.type === `request` || expectedBatch.length > 0)
      oracleAssertion('existing comparison at 834', () =>
        expect(publicationCount).toBe(
          countBeforeAction + Number(expectsPublication),
        ),
      )
      if (expectsPublication) {
        oracleAssertion('existing comparison at 838', () =>
          expect(sortedChanges(publicationBatches.at(-1)!)).toEqual(
            sortedChanges(expectedBatch),
          ),
        )
      }
    }

    subscription.unsubscribe()
    unsubscribed = true
    oracleAssertion('existing comparison at 846', () =>
      expect(unloadCount).toBe(loadCount),
    )
    for (const counts of acquisitionCounts.values()) {
      oracleAssertion('existing comparison at 848', () =>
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
  const subscription = collection.subscribeChanges((changes) => {
    publicationCount++
    publicationBatches.push(recordPublishedChanges(visible, changes))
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
      nextLoad = load
      nextError = expectedError
      begin()
      truncate()
      commit()
      sourceRows.clear()
      await flushPromises()

      const pendingLoad = pending[pendingBefore]
      if (load.outcome === `resolve`) pendingLoad?.deferred.resolve()
      if (load.outcome === `reject`) {
        pendingLoad?.deferred.reject(pendingLoad.error)
      }
      await flushPromises()

      const succeeded = load.outcome === `return` || load.outcome === `resolve`
      if (succeeded) {
        expectedPublished.clear()
        for (const [id, row] of sourceRows) {
          expectedPublished.set(id, { ...row })
        }
      } else {
        expectedPublished.clear()
        for (const [id, row] of baseline) expectedPublished.set(id, { ...row })
        expectedLastError = expectedError
      }

      const expectedBatch = succeeded
        ? publicationDiff(baseline, expectedPublished)
        : []
      oracleAssertion('existing comparison at 1008', () =>
        expect(publicationCount - publicationBefore).toBe(
          Number(expectedBatch.length > 0),
        ),
      )
      if (expectedBatch.length > 0) {
        oracleAssertion('existing comparison at 1012', () =>
          expect(sortedChanges(publicationBatches.at(-1)!)).toEqual(
            sortedChanges(expectedBatch),
          ),
        )
      }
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
  const subscription = collection.subscribeChanges((changes) => {
    batches.push(recordPublishedChanges(visible, changes))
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

    begin()
    truncate()
    commit()
    await flushPromises()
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
    mutation.resolve()
    await transaction.when(`settled`)
    await flushPromises()
    await flushPromises()

    // A failed replay leaves the subscription at its last coherent snapshot.
    const expected =
      scenario.outcome === `resolve` ? replaySource : optimisticBaseline
    const expectedBatch =
      scenario.outcome === `resolve`
        ? publicationDiff(optimisticBaseline, expected)
        : []
    oracleAssertion('existing comparison at 1486', () =>
      expect(sortedRows(visible)).toEqual(sortedRows(expected)),
    )
    oracleAssertion('existing comparison at 1487', () =>
      expect(batches.map(sortedChanges)).toEqual(
        expectedBatch.length > 0 ? [sortedChanges(expectedBatch)] : [],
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

const { multiplier } = readOracleRunConfig()
const generatedRuns = 30 * multiplier

/**
 * The filtered-replay model. Replay replaces every source row that the callback
 * mirror does not show, as one insert batch, and the next ordered row is the
 * first value of at least 1 that replay did not select privately.
 */
function predictFilteredReplay(
  rows: ReadonlyArray<{ id: string; value: number }>,
  initialPublicRows: ReadonlyMap<string, { id: string; value: number }>,
  privatelySelected: ReadonlySet<string>,
): {
  nextOrdered: { id: string; value: number } | undefined
  replacement: Array<string>
} {
  const nextOrdered = rows
    .filter(({ value }) => value >= 1)
    .sort((left, right) => left.value - right.value)
    .find(({ id }) => !privatelySelected.has(id))
  const replacement = rows
    .filter(({ id }) => !initialPublicRows.has(id))
    .map(({ id }) => `insert:${id}`)
  return { nextOrdered, replacement }
}

// A snapshot chosen while a direct truncate replay is pending enters the
// private replacement, not the callback mirror. Its key still excludes that
// row from the next ordered local selection. An earlier subscriber's callback
// is a legal reentry cut: it can read the source replacement before this
// subscriber receives the same source transaction.
async function runFilteredSnapshotReentry(): Promise<void> {
  type Row = { id: string; value: number }
  const rows: Array<Row> = [
    { id: `one`, value: 1 },
    { id: `two`, value: 2 },
    { id: `three`, value: 3 },
  ]
  // The model separates a callback-visible row from rows selected locally
  // during replay. Neither all source rows nor the callback mirror determines
  // the next choice; only the filtered snapshot selected `one` here.
  const privatelySelected = new Set(
    rows.filter(({ id }) => id === `one`).map(({ id }) => id),
  )
  const initialPublicRows = new Map<string, Row>([[`one`, rows[0]!]])
  const { nextOrdered, replacement: expectedReplacement } =
    predictFilteredReplay(rows, initialPublicRows, privatelySelected)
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
      expect(batches).toEqual([]),
    )
    oracleAssertion('existing comparison at 1723', () =>
      expect(loadOptions.at(-1)).toMatchObject({ offset: 0 }),
    )
    oracleAssertion('existing comparison at 1724', () =>
      expect(loadOptions.at(-1)?.limit).toBeGreaterThanOrEqual(
        1 + privatelySelected.size + Number(nextOrdered !== undefined),
      ),
    )
    oracleAssertion('existing comparison at 1727', () =>
      expect(loadOptions.at(-1)?.cursor?.lastKey).toBeUndefined(),
    )
    heldReplay.resolve()
    await flushPromises()
    oracleAssertion('existing comparison at 1730', () =>
      expect(batches.map((batch) => [...batch].sort())).toEqual([
        expectedReplacement.sort(),
      ]),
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
  // A snapshot chosen while a direct truncate replay is pending enters the
  // private replacement, not the callback mirror. Its key still excludes that
  // row from the next ordered local selection. An earlier subscriber's callback
  // is a legal reentry cut: it can read the source replacement before this
  // subscriber receives the same source transaction.
  oracleProperty({
    id: `subscription-replay.filtered-reentry`,
    law: {
      statement: `A snapshot selected privately during a pending replay excludes its key from the next ordered local selection, and the replay then publishes the filtered-replay model's replacement batch.`,
      authority: `Collection subscribeChanges contract; the replay laws stated above and the filtered-replay model.`,
      limits: `The one callback-reentry history with three static rows and one held replay request.`,
    },
    owns: [`src/collection/subscription.ts`],
    histories: [
      `continues after a privately selected filtered snapshot during callback reentry`,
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

  // The fixed campaign's histories reach a replacement that changes a row
  // only by a zero's sign, where a diff without signed zeros publishes
  // nothing.
  it(`reaches a zero-sign replacement in the fixed campaign`, async () => {
    oracleRoute(`fixed seed`)
    zeroSignReplacements = 0
    for (const scenario of fc.sample(
      replayScenarioArbitrary,
      oracleFixedSeed(1756, { numRuns: generatedRuns }),
    )) {
      await runReplayScenario(scenario)
    }
    oracleAssertion('existing comparison at 2105', () =>
      expect(zeroSignReplacements).toBeGreaterThan(0),
    )
  })
})

// The existing independent helper retains its model and comparison checkpoints.
oracleProperty({
  id: `subscription-replay.completion`,
  law: {
    statement: `Replay publication is atomic and obsolete work cannot publish.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `The existing bounded scenario grammar and its public-row, error, readiness, and event checkpoints; no additional histories are claimed.`,
  },
  // What this oracle owns: the gap report judges every function in
  // collection/subscription.ts by this file's replay histories.
  owns: [`src/collection/subscription.ts`],
  histories: {
    arbitrary: replayScenarioArbitrary,
    runs: 30,
    fixedSeeds: [1756],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `Replay publication is atomic and obsolete work cannot publish.`,
      plan,
      observe,
      () => runReplayScenario(plan.history),
    ),
  check: forwardAssertionJudgment,
})

// Named regressions that the replay scenario grammar cannot take back: its
// arbitrary chains without an unmapper. Each replays the same driver and
// comparison as the generated completion campaign.
const replayFixedScenarios: ReadonlyArray<{
  name: string
  history: ReplayScenario
}> = [
  {
    name: `keeps private row tracking through consecutive failed replays`,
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
    name: `keeps a same-key source replacement private after a failed replay`,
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
    statement: `Replay publication is atomic and obsolete work cannot publish.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `Named regressions that the generated scenario grammar cannot take back; each is replayed through the same driver and comparison.`,
  },
  owns: [`src/collection/subscription.ts`],
  histories: replayFixedScenarios,
  label: ({ name }) => name,
  resolve: ({ history }) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `Replay publication is atomic and obsolete work cannot publish.`,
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
    statement: `Synchronous, asynchronous, and partially failed replays preserve the last complete snapshot.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `The existing bounded scenario grammar and its public-row, error, readiness, and event checkpoints; no additional histories are claimed.`,
  },
  owns: [`src/collection/subscription.ts`],
  histories: {
    arbitrary: sequentialReplayScenarioArbitrary,
    runs: 30,
    fixedSeeds: [1761],
    fixed: [
      {
        name: `does not republish an identical snapshot after a synchronous replay failure`,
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
      `Synchronous, asynchronous, and partially failed replays preserve the last complete snapshot.`,
      plan,
      observe,
      () => runSequentialReplayScenario(plan.history),
    ),
  check: forwardAssertionJudgment,
})

// The existing independent helper retains its model and comparison checkpoints.
oracleProperty({
  id: `subscription-replay.restart`,
  law: {
    statement: `Cleanup retires the sync run and its obsolete replay work.`,
    authority: `Collection subscribeChanges contract; the replay and cleanup laws stated above`,
    limits: `The existing bounded scenario grammar and its public-row, error, readiness, and event checkpoints; no additional histories are claimed.`,
  },
  owns: [`src/collection/subscription.ts`],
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
  owns: [`src/collection/subscription.ts`],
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
  owns: [`src/collection/subscription.ts`],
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
  owns: [`src/collection/subscription.ts`],
  histories: {
    arbitrary: optimisticReplayScenarioArbitrary,
    runs: 30,
    fixedSeeds: [1759],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `Replay preserves optimistic overlays until their existing settlement checkpoint.`,
      plan,
      observe,
      () => runOptimisticReplayScenario(plan.history),
    ),
  check: forwardAssertionJudgment,
})

/**
 * A rejection reason can be any value. Only a current acquisition earns
 * error reporting, which may evaluate that value's description. A canceled
 * transport does not get to call provider code through error normalization.
 * The current rejection is a control for the reporting boundary.
 */
const rejectionStates = [
  `current acquisition rejects`,
  `retired sync run rejects`,
  `superseded replay rejects`,
] as const
type RejectionHistory = {
  state: (typeof rejectionStates)[number]
  id: ReplayRow[`id`]
  value: number
}
const rejectionLaw = `An obsolete transport rejection leaves subscription status, rows, and errors to current demand without evaluating its reason.`
const rejectionReachLaw = `Each generated rejection history reaches its construction's acquisition boundary.`
const requiredRejectionState = new WeakMap<
  RejectionHistory,
  RejectionHistory[`state`]
>()
// Retain the builder's obligation separately from the history it produces.
// Generated constructions must establish that original state too.
const rejectionConstructions = rejectionStates.map((state) => ({
  name: state,
  enters: [state],
  build(sample: RejectionHistory) {
    const history = { ...sample, state }
    requiredRejectionState.set(history, state)
    return history
  },
}))

oracleProperty({
  id: `subscription-replay.rejection-ownership`,
  law: {
    statement: rejectionLaw,
    authority: `Live-query ARCHITECTURE.md, Atomic window publication, Replay participants and failure, and law 16.`,
    limits: `One direct on-demand subscription with a rejected request and a held successor. The successor comes from cleanup and restart or a newer truncate. The active control checks ordinary asynchronous rejection.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.observeLoadSubsetResult`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...rejectionStates),
      id: fc.constantFrom(`one` as const, `two` as const),
      value: fc.integer(),
    }),
    runs: 8,
    fixedSeeds: [2326],
    states: rejectionStates,
    constructed: rejectionConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredRejectionState.get(history) ?? history.state,
  }),
  model({ state, id, value }) {
    const current = state === `current acquisition rejects`
    return {
      rejection: {
        status: current ? `ready` : `loadingSubset`,
        rows: [],
        reports: current ? [`source rejected ${id}`] : [],
        lastError: current ? `source rejected ${id}` : null,
        described: current,
      },
      successor: current
        ? null
        : {
            status: `ready`,
            rows: [{ id, value }],
            reports: [],
            lastError: null,
            described: false,
          },
    }
  },
  async driver({ state, id, value }, observe) {
    const current = state === `current acquisition rejects`
    const restarts = state === `retired sync run rejects`
    const supersedes = state === `superseded replay rejects`
    const rejectedRequestIndex = supersedes ? 1 : 0
    const rejected = createDeferred<void>()
    const successor = createDeferred<void>()
    const requests: Array<{
      run: number
      signal?: AbortSignal
      matchingIds: Array<string>
    }> = []
    let nextRun = 0
    let truncate!: () => true | Promise<void>
    const row = { id, value }
    const source = createCollection<ReplayRow>({
      getKey: (entry) => entry.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady, truncate: truncateSource }) {
          const run = nextRun++
          truncate = () => {
            begin()
            truncateSource()
            return commit()
          }
          markReady()
          return {
            loadSubset({ where, signal }) {
              const candidates = [
                { ...row, id: `one` },
                { ...row, id: `two` },
              ]
              const matchingIds = candidates
                .filter(
                  (entry) =>
                    where === undefined ||
                    evaluateReferenceExpression(where, entry) === true,
                )
                .map((entry) => entry.id)
              const requestIndex = requests.length
              requests.push({ run, signal, matchingIds })
              if (requestIndex < rejectedRequestIndex) return true
              if (requestIndex === rejectedRequestIndex) return rejected.promise
              return successor.promise.then(async () => {
                if (signal?.aborted) return
                begin()
                write({ type: `insert`, value: row })
                await commit()
              })
            },
          }
        },
      },
    })
    const delivered = new Map<string | number, ReplayRow>()
    const subscription = source.subscribeChanges(
      (changes) => recordPublishedChanges(delivered, changes),
      { includeInitialState: false },
    )
    const reports: Array<string> = []
    subscription.on(`loadSubset:error`, ({ error }) =>
      reports.push(error instanceof Error ? error.message : `non-Error`),
    )
    let described = false
    const reason = {
      toString() {
        described = true
        return `source rejected ${id}`
      },
    }
    const observation = () => ({
      status: subscription.status,
      rows: sortedRows(delivered),
      reports: [...reports],
      lastError:
        subscription.lastError instanceof Error
          ? subscription.lastError.message
          : null,
      described,
    })
    try {
      subscription.requestSnapshot({
        where: new Func(`eq`, [new PropRef([`id`]), new Value(id)]),
      })
      if (restarts) {
        await source.cleanup()
        source.startSyncImmediate()
      }
      if (supersedes) {
        await truncate()
        await flushPromises()
        await truncate()
      }
      await flushPromises()
      const rejectedRequest = requests[rejectedRequestIndex]
      const replacement = requests.at(-1)
      const reachedSuccessor =
        replacement !== rejectedRequest &&
        replacement?.signal?.aborted === false &&
        (replacement.run !== rejectedRequest?.run) === restarts &&
        successor.isPending()
      if (
        requests.length === rejectedRequestIndex + (current ? 1 : 2) &&
        requests.every(({ matchingIds }) => matchingIds.join() === id) &&
        rejectedRequest?.signal?.aborted === !current &&
        rejected.isPending() &&
        subscription.status === `loadingSubset` &&
        (current || reachedSuccessor)
      ) {
        observe(`reach`, state)
      }
      rejected.reject(reason)
      await flushPromises()
      observe(`rejection`, observation())
      if (!current) {
        successor.resolve()
        await flushPromises()
      }
      observe(`successor`, current ? null : observation())
    } finally {
      subscription.unsubscribe()
      rejected.resolve()
      successor.resolve()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
    ) {
      return violation(
        `rejection admission`,
        `The intended acquisition and cancellation were not observed.`,
        rejectionReachLaw,
      )
    }
    for (const checkpoint of [`rejection`, `successor`] as const) {
      const actual = trace.find(
        (event) => event.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint])) {
        return violation(
          checkpoint,
          `The rejection changed which acquisition decides the subscription.`,
          rejectionLaw,
          { actual, expected: expected[checkpoint] },
        )
      }
    }
    return pass
  },
  calibrations: rejectionConstructions.map(({ name }) => ({
    name: `${name}: rejects missing rejection reach`,
    law: rejectionReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A replay holds only its current acquisitions. Cancellation before replay
 * starts one demand's acquisition supplies no coverage for a failed peer.
 * Cancellation inside adapter startup has the same effect even if the
 * adapter returns a held promise or a synchronous answer. Only a successor
 * truncate can decide its replay even if the superseded adapter returns last.
 * A failed covering acquisition also supplies no coverage. If both demands
 * fail, the replay exposes the first failure that still belongs to it.
 *
 * A successor truncate can also start from a demand's adapter startup after
 * the retained demand's first acquisition has already failed. That failure
 * settles its own replay with the baseline, and the successor's replay
 * reacquires the demands it needs. The successor does not wait for the failed
 * acquisition, and it does not wait for the aborted startup promise: that
 * promise settles before or after the successor's observation, and neither
 * order changes what publishes. A joined demand covers the retained demand,
 * so the successor waits only for its own peer load, which the driver rejects
 * after observing the successor's rows and status.
 *
 * A successor can also start while the retained acquisition is still pending.
 * The successor aborts that pending load, so its settlement, in either outcome
 * and in either order around the successor's resolution, decides nothing. The
 * successor publishes its replacement when its own loads resolve; a pending
 * aborted predecessor does not hold the replay barrier or the subscription
 * status.
 */
const startupCancellationStates = [
  `abort a newly admitted acquisition before its promise returns`,
  `abort a reacquisition before its promise returns`,
  `abort a covering acquisition before its promise returns`,
  `abort a covering acquisition after its promise returns`,
  `abort a covering acquisition before it returns synchronously`,
  `abort a covering acquisition before queued replay starts`,
  `abort a covering acquisition during previous unload`,
  `load a covering acquisition synchronously`,
  `failed covering acquisition settles after peer failure`,
  `failed covering acquisition settles before peer failure`,
  `start a successor before the old promise returns`,
  `start a successor before the old covering acquisition returns`,
  `start a successor from an additional demand after the retained acquisition throws`,
  `start a successor from an additional demand after the retained acquisition rejects`,
  `start a successor from a joined demand after the retained acquisition throws`,
  `start a successor from a joined demand after the retained acquisition rejects`,
  `start a successor from an additional demand while the retained acquisition is pending`,
  `start a successor from a joined demand while the retained acquisition is pending`,
] as const
type StartupCancellationHistory = {
  state: (typeof startupCancellationStates)[number]
  value: number
  // Whether the aborted startup promise settles before the successor is
  // observed. Only the successor-after-failure states read it.
  abortedSettlesFirst: boolean
  // For the pending-predecessor states: whether the aborted predecessor
  // transport rejects, and whether it settles before the successor resolves.
  predecessorRejects: boolean
  predecessorSettlesFirst: boolean
}
const failsCoveringAcquisition = (state: StartupCancellationHistory[`state`]) =>
  state.startsWith(`failed covering acquisition`)
const startupCancellationLaw = `A failed, canceled, or superseded acquisition supplies no replacement coverage. Canceled work does not gate replay. The earliest still-deciding failure owns the replay verdict.`
const startupCancellationReachLaw = `Each generated startup cancellation history reaches its selected acquisition boundary.`
const requiredStartupCancellation = new WeakMap<
  StartupCancellationHistory,
  StartupCancellationHistory[`state`]
>()
// Each campaign checks five seed-derived histories for every state. Carry its
// named state into generated runs, where the framework does not check enters.
// The aborted startup promise settles on both sides of the successor's
// observation: even constructions settle it first, odd ones after.
const startupCancellationConstructions = startupCancellationStates.flatMap(
  (state) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: index === 0 ? state : `${state}/${index}`,
      enters: [state],
      build(sample: StartupCancellationHistory) {
        // Pending-predecessor constructions cross both predecessor outcomes
        // with both settlement orders: index bit 0 rejects, bit 1 settles first.
        const history = {
          ...sample,
          state,
          abortedSettlesFirst: index % 2 === 0,
          predecessorRejects: index % 2 === 1,
          predecessorSettlesFirst: index >= 2,
        }
        requiredStartupCancellation.set(history, state)
        return history
      },
    })),
)

oracleProperty({
  id: `subscription-replay.startup-cancellation`,
  law: {
    statement: startupCancellationLaw,
    authority: `Live-query ARCHITECTURE.md, Source cancellation and applied settlement, Replay participants and failure, and laws 9, 10, and 16.`,
    limits: `One direct on-demand subscription, one peer, and one admitted or reacquired demand. The source makes no writes for a canceled acquisition. Cancellation crosses before invocation, during adapter startup, and after its promise returns. Cancellation before invocation happens after truncate or during the previous acquisition's unload. When both covering acquisition and peer fail, the fixture crosses both orders. A successor has either two successful synchronous acquisitions or a synchronous covering load and a separately rejected peer. A successor from a demand's startup after the retained acquisition throws or rejects has one retained peer that fails before the successor starts; the aborted startup promise settles before or after the successor's observation. No other timing of the retained failure is generated. A successor from a demand's startup while the retained acquisition is pending has the retained load aborted by the successor; that load then settles, resolved or rejected, before or after the successor resolves. Only the successor's own peer load and the startup load are live.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.startSubsetDemand`,
    `src/collection/subscription.ts#CollectionSubscription.startTruncateReplayDemand`,
    `src/collection/subscription.ts#CollectionSubscription.trackTruncateReplayParticipant`,
    `src/collection/subscription.ts#CollectionSubscription.checkTruncateReplayComplete`,
    `src/collection/subscription.ts#CollectionSubscription.observeLoadSubsetResult`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...startupCancellationStates),
      value: fc.integer({ min: -30, max: 30 }),
      abortedSettlesFirst: fc.boolean(),
      predecessorRejects: fc.boolean(),
      predecessorSettlesFirst: fc.boolean(),
    }),
    runs: 12,
    fixedSeeds: [20261130],
    states: startupCancellationStates,
    constructed: startupCancellationConstructions,
  },
  resolve(history) {
    return {
      ...history,
      requiredState: requiredStartupCancellation.get(history),
    }
  },
  model({ state, value }) {
    const baseline: Array<ReplayRow> = [{ id: `one`, value }]
    if (state.includes(`while the retained acquisition is pending`)) {
      // Authority: the oracle header's maintainer decision (a newer replay
      // aborts the older attempts' loads, and the newest replay does not wait
      // for them), startupCancellationLaw (canceled work does not gate
      // replay), and glossary `abort` (an aborted load holds no publication).
      // The retained acquisition is pending until it is aborted. Its settlement
      // in either outcome and in either order decides nothing, so the
      // successor publishes once its own loads resolve.
      const replacement: Array<ReplayRow> = [{ id: `one`, value: value + 2 }]
      const published = {
        rows: replacement,
        batches: [
          sortedChanges(
            publicationDiff(rowsById(baseline), rowsById(replacement)),
          ),
        ],
        readyRows: [replacement],
        barrier: false,
        status: `ready`,
        replay: `fulfilled`,
      }
      return {
        held: {
          rows: baseline,
          batches: [],
          readyRows: [],
          barrier: true,
          status: `loadingSubset`,
          replay: `pending`,
        },
        successorHeld: published,
        settled: published,
      }
    }
    if (state.includes(`after the retained acquisition`)) {
      // Authority: a failed acquisition supplies no coverage, so its replay
      // settles with the baseline and the subscription reports ready. A newer
      // replay does not wait for an aborted load (oracle header; glossary
      // `abort`). A joined demand covers the retained demand, so the successor
      // still waits for its own peer load, which holds the baseline until that
      // load rejects. The successor publishes the replacement in every case.
      const replacement: Array<ReplayRow> = [{ id: `one`, value: value + 2 }]
      const published = {
        rows: replacement,
        batches: [
          sortedChanges(
            publicationDiff(rowsById(baseline), rowsById(replacement)),
          ),
        ],
        readyRows: [baseline, replacement],
        barrier: false,
        status: `ready`,
        replay: `peer failure`,
      }
      return {
        held: {
          rows: baseline,
          batches: [],
          readyRows: [baseline],
          barrier: true,
          status: `ready`,
          replay: `peer failure`,
        },
        successorHeld: state.includes(`from a joined demand`)
          ? {
              rows: baseline,
              batches: [],
              readyRows: [baseline],
              barrier: true,
              status: `loadingSubset`,
              replay: `peer failure`,
            }
          : published,
        settled: published,
      }
    }
    const failsCover = failsCoveringAcquisition(state)
    const failed =
      failsCover || state.startsWith(`abort a covering acquisition`)
    const firstFailure = state.endsWith(`before peer failure`)
      ? `covering failure`
      : `peer failure`
    const successor = state.startsWith(`start a successor`)
    const waitsForSuccessorPeer =
      successor && state.includes(`covering acquisition`)
    const replacement: Array<ReplayRow> = [
      { id: `one`, value: value + (successor ? 2 : 1) },
    ]
    const rows = failed ? baseline : replacement
    const held = {
      rows: baseline,
      batches: [],
      readyRows: [],
      barrier: true,
      status: `loadingSubset`,
      replay: `pending`,
    }
    return {
      held,
      ...(failsCover ? { firstFailureHeld: held } : {}),
      ...(waitsForSuccessorPeer ? { successorHeld: held } : {}),
      settled: {
        rows,
        batches: failed
          ? []
          : [
              sortedChanges(
                publicationDiff(rowsById(baseline), rowsById(rows)),
              ),
            ],
        readyRows: [rows],
        barrier: failed,
        status: `ready`,
        replay: failed ? firstFailure : `fulfilled`,
      },
    }
  },
  async driver(
    {
      state,
      value,
      abortedSettlesFirst,
      predecessorRejects,
      predecessorSettlesFirst,
    },
    observe,
  ) {
    const abortsAfterReturn = state.endsWith(`after its promise returns`)
    const abortsBeforeReplay = state.endsWith(`before queued replay starts`)
    const abortsDuringUnload = state.endsWith(`during previous unload`)
    const skipsReacquisition = abortsBeforeReplay || abortsDuringUnload
    const reacquires =
      skipsReacquisition || state.startsWith(`abort a reacquisition`)
    // A joined demand's where covers the retained demand, as a covering one does.
    const joins = state.includes(`from a joined demand`)
    const replaces = state.includes(`covering acquisition`) || joins
    // The retained demand's first acquisition fails before the successor starts.
    const retainedFailed = state.includes(`after the retained acquisition`)
    // The retained acquisition stays pending until the successor resolves, and
    // its settlement (outcome and order) is crossed with the observation.
    const pendingRetained = state.includes(
      `while the retained acquisition is pending`,
    )
    // An additional demand's pending retained demand is the whole snapshot.
    const fullRetained = pendingRetained && !state.includes(`joined`)
    const retainedThrows = state.endsWith(`throws`)
    const retainedRejects = state.endsWith(`rejects`)
    const covers = state.startsWith(`load a covering acquisition`)
    const failsCover = failsCoveringAcquisition(state)
    const synchronous = covers || state.endsWith(`returns synchronously`)
    const supersedes = state.startsWith(`start a successor`)
    const caller = new AbortController()
    const peer = createDeferred<void>()
    const successorPeer = createDeferred<void>()
    const successorIncoming = createDeferred<void>()
    const incoming = createDeferred<void>()
    const failure = new Error(`the retained demand failed to replay`)
    const coveringFailure = new Error(`the covering demand failed to replay`)
    const original: ReplayRow = { id: `one`, value }
    const wherePeer = new Func(`eq`, [new PropRef([`id`]), new Value(`one`)])
    const whereIncoming = new Func(`eq`, [
      new PropRef([`id`]),
      new Value(`two`),
    ])
    const where = replaces
      ? new Func(`or`, [wherePeer, whereIncoming])
      : whereIncoming
    const replayLoads: Array<{
      demand: `peer` | `incoming` | `unexpected`
      signal: AbortSignal | undefined
    }> = []
    let sourcing: `initial` | `replacement` | `successor` = `initial`
    let apply!: (next: number) => true | Promise<void>
    let truncate!: () => true | Promise<void>
    let replay = `not started`
    const startup: {
      reached: boolean
      canceled: boolean
      previousSignal?: AbortSignal
      previousUnloaded: boolean
    } = { reached: false, canceled: false, previousUnloaded: false }
    let coveredReceipt: true | Promise<void> | undefined
    let supersedingReceipt: true | Promise<void> | undefined
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady, truncate: truncateSource }) {
          apply = (next) => {
            begin()
            write({ type: `insert`, value: { ...original, value: next } })
            return commit()
          }
          truncate = () => {
            begin()
            truncateSource()
            return commit()
          }
          apply(value)
          markReady()
          return {
            loadSubset({ where: predicate, signal }) {
              // The pending-predecessor additional-demand retained demand is a
              // full snapshot, which covers the peer row with no predicate.
              const matchesPeer =
                (predicate === undefined && fullRetained) ||
                (predicate !== undefined &&
                  evaluateReferenceExpression(predicate, original) === true)
              const matchesIncoming =
                predicate !== undefined &&
                evaluateReferenceExpression(predicate, { id: `two`, value }) ===
                  true
              const demand = matchesIncoming
                ? matchesPeer === replaces
                  ? `incoming`
                  : `unexpected`
                : matchesPeer
                  ? `peer`
                  : `unexpected`
              if (sourcing === `initial`) {
                if (demand === `incoming`) startup.previousSignal = signal
                return true
              }
              replayLoads.push({ demand, signal })
              if (demand === `unexpected`) return true
              if (sourcing === `successor`) {
                if (!replaces) {
                  if (demand !== `peer`)
                    return pendingRetained ? successorIncoming.promise : true
                  if (!pendingRetained) return apply(value + 2)
                  // The successor's own peer load resolves when the driver says
                  // so; the driver writes the replacement while it is pending.
                  return successorPeer.promise
                }
                if (demand === `peer`) return successorPeer.promise
                coveredReceipt = apply(value + 2)
                return coveredReceipt
              }
              if (demand === `peer`) {
                if (retainedThrows) throw failure
                return peer.promise
              }

              startup.reached =
                replayLoads.length === 2 &&
                replayLoads[0]?.demand === `peer` &&
                replayLoads[0].signal?.aborted === false &&
                signal?.aborted === false &&
                peer.isPending() &&
                subscription.pendingTruncateReplacement !== undefined
              observe(`held`, snapshot())
              if (covers) {
                coveredReceipt = apply(value + 1)
                return coveredReceipt
              }
              if (failsCover || abortsAfterReturn) return incoming.promise
              if (supersedes) {
                sourcing = `successor`
                supersedingReceipt = truncate()
              } else {
                caller.abort()
              }
              startup.canceled = signal?.aborted === true
              return synchronous ? true : incoming.promise
            },
            unloadSubset({ signal }) {
              if (signal === undefined || signal !== startup.previousSignal)
                return
              startup.previousUnloaded = true
              if (abortsDuringUnload) {
                startup.reached =
                  !caller.signal.aborted &&
                  peer.isPending() &&
                  subscription.pendingTruncateReplacement !== undefined
                caller.abort()
              }
            },
          }
        },
      },
    })
    const published = new Map<string | number, ReplayRow>()
    const batches: Array<Array<ReplayChange>> = []
    const readyRows: Array<Array<ReplayRow>> = []
    const subscription = source.subscribeChanges(
      (changes) => {
        const batch = recordPublishedChanges(published, changes)
        if (batch.length > 0) batches.push(sortedChanges(batch))
      },
      { includeInitialState: false },
    )
    subscription.on(`status:ready`, () => readyRows.push(sortedRows(published)))
    const snapshot = () => ({
      rows: sortedRows(published),
      batches: [...batches],
      readyRows: [...readyRows],
      barrier: readReplayBarrier(subscription),
      status: subscription.status,
      replay,
    })
    const requestIncoming = () => {
      subscription.requestSnapshot({
        where,
        // A pending-predecessor demand has no caller to abort: the successor
        // aborts its startup load, as the ordinary replay case does.
        signal: pendingRetained ? undefined : caller.signal,
        optimizedOnly: pendingRetained ? false : undefined,
        onLoadSubsetResult() {
          if (replaces) subscription.replaceSnapshots(where, [wherePeer])
        },
      })
    }
    try {
      subscription.requestSnapshot(
        fullRetained ? { optimizedOnly: false } : { where: wherePeer },
      )
      if (reacquires) requestIncoming()
      batches.length = 0
      readyRows.length = 0
      sourcing = `replacement`
      const firstTruncate = truncate()
      const completion = subscription.pendingTruncateReplacement
      if (completion) {
        replay = `pending`
        void completion.then(
          () => (replay = `fulfilled`),
          (error: unknown) =>
            (replay =
              error === failure
                ? `peer failure`
                : error === coveringFailure
                  ? `covering failure`
                  : `another failure`),
        )
      }
      if (abortsBeforeReplay) {
        startup.reached = completion !== undefined && replayLoads.length === 0
        caller.abort()
      }
      await firstTruncate
      await flushPromises()
      if (retainedRejects) {
        // The retained acquisition fails before the demand that starts the
        // successor is requested, so its replay settles on its own.
        peer.reject(failure)
        await flushPromises()
      }
      if (!reacquires) requestIncoming()
      if (abortsAfterReturn) {
        caller.abort()
        startup.canceled = replayLoads[1]?.signal?.aborted === true
      }
      if (skipsReacquisition) observe(`held`, snapshot())
      let reachedFailureOrder = false
      if (pendingRetained) {
        // The aborted predecessor settles before or after the successor
        // resolves. Its outcome decides nothing. The successor resolves when its
        // own peer load resolves; the driver observes it there, then settles
        // the predecessor if it has not yet, and last the startup promise.
        await supersedingReceipt
        await flushPromises()
        const settlePredecessor = () =>
          predecessorRejects ? peer.reject(failure) : peer.resolve()
        if (predecessorSettlesFirst) {
          settlePredecessor()
          await flushPromises()
        }
        // The replacement is written while the successor's loads are pending,
        // as a source write during replay (the ordinary case writes it so).
        if (!joins) apply(value + 2)
        successorPeer.resolve()
        successorIncoming.resolve()
        await flushPromises()
        observe(`successorHeld`, snapshot())
        if (!predecessorSettlesFirst) {
          settlePredecessor()
          await flushPromises()
        }
        incoming.resolve()
        await flushPromises()
      } else if (retainedFailed) {
        // The aborted startup promise settles before or after the successor is
        // observed. Neither order may change publication or status. A joined
        // successor still holds its own peer load until the driver rejects it.
        await supersedingReceipt
        await flushPromises()
        if (abortedSettlesFirst) {
          incoming.resolve()
          await flushPromises()
        }
        observe(`successorHeld`, snapshot())
        if (!abortedSettlesFirst) {
          incoming.resolve()
          await flushPromises()
        }
        if (joins) successorPeer.reject(failure)
      } else if (failsCover) {
        const coverFirst = state.endsWith(`before peer failure`)
        const first = coverFirst ? incoming : peer
        const second = coverFirst ? peer : incoming
        first.reject(coverFirst ? coveringFailure : failure)
        await flushPromises()
        reachedFailureOrder = !first.isPending() && second.isPending()
        observe(`firstFailureHeld`, snapshot())
        second.reject(coverFirst ? failure : coveringFailure)
      } else if (supersedes) {
        await supersedingReceipt
        if (replaces) {
          await flushPromises()
          observe(`successorHeld`, snapshot())
          successorPeer.reject(failure)
        }
      } else if (replaces) {
        peer.reject(failure)
      } else {
        await apply(value + 1)
        peer.resolve()
      }
      await flushPromises()
      const oldIncoming = replayLoads[1]
      const successorLoads = replayLoads.slice(2)
      const freshSuccessor =
        supersedingReceipt === true &&
        peer.isPending() &&
        (!replaces ||
          (!successorPeer.isPending() && coveredReceipt === true)) &&
        replayLoads[0]?.signal?.aborted === true &&
        successorLoads.length === 2 &&
        successorLoads[0]?.demand === `peer` &&
        successorLoads[1]?.demand === `incoming` &&
        successorLoads.every(({ signal }) => signal?.aborted === false)
      // Check reach after the current peer's verdict, before touching the
      // canceled transport. The successor also needs two fresh live loads.
      const skippedAsPlanned =
        caller.signal.aborted &&
        startup.previousSignal?.aborted === true &&
        startup.previousUnloaded &&
        !peer.isPending() &&
        replayLoads.length === 1 &&
        replayLoads[0]?.demand === `peer`
      const startedAsPlanned =
        oldIncoming?.demand === `incoming` &&
        (covers ? coveredReceipt === true : startup.canceled) &&
        incoming.isPending() &&
        (supersedes
          ? freshSuccessor
          : !peer.isPending() && replayLoads.length === 2)
      const failedAsPlanned =
        reachedFailureOrder &&
        oldIncoming?.demand === `incoming` &&
        replayLoads.length === 2 &&
        replayLoads.every(({ signal }) => signal?.aborted === false) &&
        !incoming.isPending() &&
        !peer.isPending()
      // The retained acquisition failed first (its replay published `peer
      // failure`), a demand's startup then began the successor, which loaded
      // the peer and incoming demands fresh while the startup load was aborted.
      const failedRetainedAsPlanned =
        replayLoads.length === 4 &&
        replay === `peer failure` &&
        replayLoads[0]?.demand === `peer` &&
        replayLoads[1]?.demand === `incoming` &&
        replayLoads[1].signal?.aborted === true &&
        successorLoads[0]?.demand === `peer` &&
        successorLoads[1]?.demand === `incoming` &&
        successorLoads.every(({ signal }) => signal?.aborted === false) &&
        supersedingReceipt === true
      // The retained acquisition is still pending when the successor begins:
      // the successor aborts it and the startup load, then loads both demands.
      const pendingRetainedAsPlanned =
        replayLoads.length === 4 &&
        replayLoads[0]?.demand === `peer` &&
        replayLoads[0].signal?.aborted === true &&
        replayLoads[1]?.demand === `incoming` &&
        replayLoads[1].signal?.aborted === true &&
        successorLoads[0]?.demand === `peer` &&
        successorLoads[1]?.demand === `incoming` &&
        successorLoads.every(({ signal }) => signal?.aborted === false) &&
        supersedingReceipt === true
      if (
        pendingRetained
          ? pendingRetainedAsPlanned
          : retainedFailed
            ? failedRetainedAsPlanned
            : startup.reached &&
              (skipsReacquisition
                ? skippedAsPlanned
                : failsCover
                  ? failedAsPlanned
                  : startedAsPlanned)
      )
        observe(`reach`, state)
      observe(`settled`, snapshot())
    } finally {
      subscription.unsubscribe()
      peer.resolve()
      successorPeer.resolve()
      successorIncoming.resolve()
      incoming.resolve()
      await source.cleanup()
    }
  },
  check({ state, requiredState }, trace, expected) {
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` &&
          entry.value === (requiredState ?? state),
      )
    )
      return violation(
        `startup cancellation`,
        `The acquisitions did not reach the selected startup and settlement history.`,
        startupCancellationReachLaw,
      )
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          `The replay verdict or publication disagreed with its current acquisitions.`,
          startupCancellationLaw,
          { expected: prediction, actual },
        )
    }
    return pass
  },
  calibrations: startupCancellationConstructions.map(({ name }) => ({
    name: `${name}: rejects missing startup reach`,
    law: startupCancellationReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * Describing a non-Error rejection can run adapter code. If that code starts
 * a newer truncate, the abandoned acquisition loses the right to decide
 * the replay. A rejection with the same reason and no reentry still fails
 * its own replay, which keeps the prior subscription snapshot visible.
 * The subscription normalizes that current rejection once: its error event,
 * lastError, and replay completion share the same Error object. The driver
 * compares their raw references before recording the identity relations.
 */
const reentrantRejectionStates = [
  `snapshot rejection starts a newer replay`,
  `limited snapshot rejection starts a newer replay`,
  `current snapshot rejects during replay`,
  `current limited snapshot rejects during replay`,
] as const
type ReentrantRejectionHistory = {
  state: (typeof reentrantRejectionStates)[number]
  value: number
  settleSecondFirst: boolean
}
const reentrantRejectionLaw = `Only acquisitions of the current truncate replay can decide its completion and publication. A current rejection has one normalized Error shared by its event, lastError, and replay completion.`
const reentrantRejectionMessage = `a demand admitted during replay rejected`
const reentrantRejectionReachLaw = `Each generated reentrant rejection history reaches its construction's held acquisition boundary.`
const requiredReentrantRejectionState = new WeakMap<
  ReentrantRejectionHistory,
  ReentrantRejectionHistory[`state`]
>()
const reentrantRejectionConstructions = reentrantRejectionStates.map(
  (state) => ({
    name: state,
    enters: [state],
    build(sample: ReentrantRejectionHistory) {
      const history = { ...sample, state }
      requiredReentrantRejectionState.set(history, state)
      return history
    },
  }),
)

oracleProperty({
  id: `subscription-replay.reentrant-rejection`,
  law: {
    statement: reentrantRejectionLaw,
    authority: `Live-query ARCHITECTURE.md, Replay participants and failure, and law 9.`,
    limits: `One direct on-demand subscription. A filtered or indexed limited snapshot joins a replay with an existing held acquisition. The rejecting adapter can start one newer truncate while describing its rejection.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.handleTruncate`,
    `src/collection/subscription.ts#CollectionSubscription.trackTruncateReplayParticipant`,
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.requestLimitedSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...reentrantRejectionStates),
      value: fc.integer({ min: -30, max: 30 }),
      settleSecondFirst: fc.boolean(),
    }),
    runs: 12,
    fixedSeeds: [20261130],
    states: reentrantRejectionStates,
    constructed: reentrantRejectionConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState:
      requiredReentrantRejectionState.get(history) ?? history.state,
  }),
  model({ state, value }) {
    const current =
      state === `current snapshot rejects during replay` ||
      state === `current limited snapshot rejects during replay`
    const initial: ReplayRow = { id: `one`, value }
    const replacement: Array<ReplayRow> = [
      { id: `one`, value: value + 1 },
      { id: `two`, value: value + 2 },
    ]
    const errors = current ? [reentrantRejectionMessage] : []
    // Event reporting precedes the replay verdict. Once the peer settles,
    // that verdict must reject with the already reported normalized Error.
    const errorIdentity = {
      eventIsError: current,
      lastErrorMatchesEvent: current ? true : null,
      completionMatchesEvent: null as boolean | null,
    }
    const held = {
      status: `loadingSubset`,
      completion: `pending`,
      barrier: true,
      rows: [initial],
      batches: [],
      errors,
      errorIdentity,
    }
    return {
      [`after rejection`]: held,
      [`after the first successor settles`]: current ? null : held,
      [`after replay settlement`]: {
        status: `ready`,
        completion: current ? reentrantRejectionMessage : `fulfilled`,
        barrier: current,
        rows: current ? [initial] : replacement,
        batches: current
          ? []
          : [
              [
                {
                  type: `update`,
                  key: `one`,
                  value: replacement[0],
                  previousValue: initial,
                },
                { type: `insert`, key: `two`, value: replacement[1] },
              ],
            ],
        errors,
        errorIdentity: {
          ...errorIdentity,
          completionMatchesEvent: current ? true : null,
        },
      },
    }
  },
  async driver({ state, value, settleSecondFirst }, observe) {
    const limited =
      state === `limited snapshot rejection starts a newer replay` ||
      state === `current limited snapshot rejects during replay`
    const supersedes =
      state === `snapshot rejection starts a newer replay` ||
      state === `limited snapshot rejection starts a newer replay`
    const initial: ReplayRow = { id: `one`, value }
    const replacement: Array<ReplayRow> = [
      { id: `one`, value: value + 1 },
      { id: `two`, value: value + 2 },
    ]
    const requests: Array<{
      row: ReplayRow | undefined
      signal: AbortSignal | undefined
      answer: ReturnType<typeof createDeferred<void>>
    }> = []
    let truncate!: () => true | Promise<void>
    let apply!: (row: ReplayRow) => true | Promise<void>
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady, truncate: truncateSource }) {
          truncate = () => {
            begin()
            truncateSource()
            return commit()
          }
          apply = (row) => {
            begin()
            write({ type: `insert`, value: row })
            return commit()
          }
          apply(initial)
          markReady()
          return {
            loadSubset({ where, orderBy, offset, limit, signal }) {
              const row = orderBy
                ? limit === 1 && offset === 1
                  ? replacement[1]
                  : undefined
                : replacement.find(
                    (entry) =>
                      where !== undefined &&
                      evaluateReferenceExpression(where, entry) === true,
                  )
              const answer = createDeferred<void>()
              requests.push({ row, signal, answer })
              return requests.length === 1 ? true : answer.promise
            },
          }
        },
      },
    })
    const index = source.createIndex((row) => row.value, {
      indexType: BTreeIndex,
    })
    const published = new Map<string | number, ReplayRow>()
    const batches: Array<Array<ReplayChange>> = []
    const errors: Array<string> = []
    const reportedErrors: Array<unknown> = []
    const subscription = source.subscribeChanges(
      (changes) => {
        const batch = recordPublishedChanges(published, changes)
        if (batch.length > 0) batches.push(sortedChanges(batch))
      },
      { includeInitialState: false },
    )
    subscription.on(`loadSubset:error`, ({ error }) => {
      reportedErrors.push(error)
      errors.push(error instanceof Error ? error.message : `non-Error`)
    })
    subscription.setOrderByIndex(index)
    const whereId = (id: ReplayRow[`id`]) =>
      new Func(`eq`, [new PropRef([`id`]), new Value(id)])
    let completion = `absent`
    let completionRejected = false
    let completionError: unknown
    const snapshot = () => ({
      status: subscription.status,
      completion,
      barrier: readReplayBarrier(subscription),
      rows: sortedRows(published),
      batches: [...batches],
      errors: [...errors],
      errorIdentity: {
        eventIsError: reportedErrors.at(-1) instanceof Error,
        lastErrorMatchesEvent:
          reportedErrors.length > 0
            ? Object.is(subscription.lastError, reportedErrors.at(-1))
            : null,
        completionMatchesEvent: completionRejected
          ? Object.is(completionError, reportedErrors.at(-1))
          : null,
      },
    })
    try {
      subscription.requestSnapshot({ where: whereId(`one`) })
      batches.length = 0
      await truncate()
      await flushPromises()
      const replay = subscription.pendingTruncateReplacement
      if (replay) {
        completion = `pending`
        void replay.then(
          () => (completion = `fulfilled`),
          (error: unknown) => {
            completionRejected = true
            completionError = error
            completion = error instanceof Error ? error.message : `non-Error`
          },
        )
      }
      if (limited) {
        subscription.requestLimitedSnapshot({
          orderBy: valueOrderBy(),
          offset: 1,
          limit: 1,
        })
      } else {
        subscription.requestSnapshot({ where: whereId(`two`) })
      }
      const [initialRequest, peer, rejecting] = requests
      const isAborted = (request: (typeof requests)[number] | undefined) =>
        request?.signal?.aborted
      const heldBoth =
        requests.length === 3 &&
        initialRequest?.row?.id === `one` &&
        peer?.row?.id === `one` &&
        rejecting?.row?.id === `two` &&
        isAborted(peer) === false &&
        isAborted(rejecting) === false &&
        peer.answer.isPending() &&
        rejecting.answer.isPending() &&
        subscription.status === `loadingSubset` &&
        replay !== undefined
      let described = 0
      let replacementCommit: true | Promise<void> | undefined
      rejecting?.answer.reject({
        toString() {
          if (++described === 1 && supersedes) replacementCommit = truncate()
          return reentrantRejectionMessage
        },
      })
      await flushPromises()
      await replacementCommit
      await flushPromises()
      const replacements = requests.slice(3)
      if (
        heldBoth &&
        described > 0 &&
        (supersedes
          ? isAborted(peer) === true &&
            isAborted(rejecting) === true &&
            replacements.map(({ row }) => row?.id).join() === `one,two` &&
            replacements.every(
              ({ answer, signal }) =>
                answer.isPending() && signal?.aborted === false,
            )
          : replacements.length === 0 &&
            peer.answer.isPending() &&
            isAborted(rejecting) === false)
      )
        observe(`reach`, state)
      observe(`after rejection`, snapshot())
      const remaining = supersedes
        ? settleSecondFirst
          ? [...replacements].reverse()
          : replacements
        : peer
          ? [peer]
          : []
      for (const [position, request] of remaining.entries()) {
        if (request.row && !request.signal?.aborted) await apply(request.row)
        request.answer.resolve()
        await flushPromises()
        if (position === 0 && supersedes)
          observe(`after the first successor settles`, snapshot())
      }
      if (!supersedes) observe(`after the first successor settles`, null)
      observe(`after replay settlement`, snapshot())
    } finally {
      subscription.unsubscribe()
      for (const request of requests) request.answer.resolve()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` && entry.value === requiredState,
      )
    )
      return violation(
        `held replay acquisitions`,
        `The requested admission and reentry did not occur while both acquisitions were held.`,
        reentrantRejectionReachLaw,
      )
    for (const checkpoint of Object.keys(expected) as Array<
      keyof typeof expected
    >) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `Replay completion or publication disagreed with the current acquisitions.`,
          reentrantRejectionLaw,
          { expected: expected[checkpoint], actual },
        )
    }
    return pass
  },
  calibrations: [
    ...reentrantRejectionConstructions.map(({ name }) => ({
      name: `${name}: rejects missing reentrant rejection reach`,
      law: reentrantRejectionReachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    ...reentrantRejectionConstructions
      .filter(({ name }) => name.startsWith(`current`))
      .map(({ name }) => ({
        name: `${name}: rejects a separately normalized replay Error`,
        law: reentrantRejectionLaw,
        history: { constructed: name },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `after replay settlement`) return entry
            const value = entry.value as {
              errorIdentity: Record<string, boolean | null>
            }
            return {
              ...entry,
              value: {
                ...value,
                errorIdentity: {
                  ...value.errorIdentity,
                  completionMatchesEvent: false,
                },
              },
            }
          }),
      })),
  ],
})

/**
 * A release is one demand change. Once its unload callbacks return, a replay
 * with no unfinished demand publishes and announces readiness in that step.
 * The provider can still hold the retired transport. The control leaves its
 * retained peer pending, so the same release cannot publish the replacement.
 */
const releaseCutStates = [
  `release after the retained peer fulfills`,
  `release while the retained peer is pending`,
] as const
type ReleaseCutHistory = {
  state: (typeof releaseCutStates)[number]
  retainedId: ReplayRow[`id`]
  value: number
}
const releaseCutLaw = `Once a demand release returns, its retired acquisition no longer holds replay publication or readiness.`
const releaseCutReachLaw = `Each generated release history reaches its construction's retained-peer settlement boundary.`
const requiredReleaseCutState = new WeakMap<
  ReleaseCutHistory,
  ReleaseCutHistory[`state`]
>()
const releaseCutConstructions = releaseCutStates.map((state) => ({
  name: state,
  enters: [state],
  build(sample: ReleaseCutHistory) {
    const history = { ...sample, state }
    requiredReleaseCutState.set(history, state)
    return history
  },
}))

oracleProperty({
  id: `subscription-replay.release-return`,
  law: {
    statement: releaseCutLaw,
    authority: `Live-query ARCHITECTURE.md, Replay participants and failure, and law 9.`,
    limits: `One direct on-demand subscription and a truncate with two filtered demands. A release has no adapter callback that starts another demand. It leaves one logical owner and one canceled but unsettled transport.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.trackTruncateReplayParticipant`,
    `src/collection/subscription.ts#CollectionSubscription.releaseSnapshot`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...releaseCutStates),
      retainedId: fc.constantFrom(`one` as const, `two` as const),
      value: fc.integer({ min: -30, max: 30 }),
    }),
    runs: 12,
    fixedSeeds: [20261130],
    states: releaseCutStates,
    constructed: releaseCutConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredReleaseCutState.get(history) ?? history.state,
  }),
  model({ state, retainedId, value }) {
    const baseline: Array<ReplayRow> = [
      { id: `one`, value },
      { id: `two`, value },
    ]
    const replacement: Array<ReplayRow> = [{ id: retainedId, value: value + 1 }]
    const observation = (publishes: boolean) => ({
      status: publishes ? `ready` : `loadingSubset`,
      barrier: !publishes,
      rows: publishes ? replacement : baseline,
      batches: publishes
        ? [
            sortedChanges(
              publicationDiff(rowsById(baseline), rowsById(replacement)),
            ),
          ]
        : [],
      readyRows: publishes ? [replacement] : [],
      retiredTransportPending: true,
      retiredTransportAborted: true,
    })
    return {
      returned: observation(
        state === `release after the retained peer fulfills`,
      ),
      settled: observation(true),
    }
  },
  async driver({ state, retainedId, value }, observe) {
    const baseline: Array<ReplayRow> = [
      { id: `one`, value },
      { id: `two`, value },
    ]
    const requests: Array<{
      id: ReplayRow[`id`] | undefined
      signal: AbortSignal | undefined
      answer: ReturnType<typeof createDeferred<void>>
    }> = []
    let truncate!: () => true | Promise<void>
    let applyReplacement!: () => true | Promise<void>
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady, truncate: truncateSource }) {
          begin()
          for (const row of baseline) write({ type: `insert`, value: row })
          commit()
          markReady()
          truncate = () => {
            begin()
            truncateSource()
            return commit()
          }
          applyReplacement = () => {
            begin()
            write({
              type: `insert`,
              value: { id: retainedId, value: value + 1 },
            })
            return commit()
          }
          return {
            loadSubset({ where, signal }) {
              const id = baseline.find(
                (row) =>
                  where !== undefined &&
                  evaluateReferenceExpression(where, row) === true,
              )?.id
              const answer = createDeferred<void>()
              requests.push({ id, signal, answer })
              return requests.length <= baseline.length ? true : answer.promise
            },
          }
        },
      },
    })
    const published = new Map<string | number, ReplayRow>()
    const batches: Array<Array<ReplayChange>> = []
    const readyRows: Array<Array<ReplayRow>> = []
    const subscription = source.subscribeChanges(
      (changes) => {
        const batch = recordPublishedChanges(published, changes)
        if (batch.length > 0) batches.push(sortedChanges(batch))
      },
      { includeInitialState: false },
    )
    subscription.on(`status:ready`, () => readyRows.push(sortedRows(published)))
    const where = {
      one: new Func(`eq`, [new PropRef([`id`]), new Value(`one`)]),
      two: new Func(`eq`, [new PropRef([`id`]), new Value(`two`)]),
    }
    const retiringId = retainedId === `one` ? `two` : `one`
    try {
      for (const row of baseline)
        subscription.requestSnapshot({ where: where[row.id] })
      batches.length = 0
      readyRows.length = 0
      await truncate()
      await flushPromises()
      const replayRequests = requests.slice(baseline.length)
      const retained = replayRequests.find(
        (request) => request.id === retainedId,
      )
      const retiring = replayRequests.find(
        (request) => request.id === retiringId,
      )
      const heldBoth =
        replayRequests.length === 2 &&
        retained?.signal?.aborted === false &&
        retiring?.signal !== undefined &&
        !retiring.signal.aborted &&
        retained.answer.isPending() &&
        retiring.answer.isPending() &&
        subscription.pendingTruncateReplacement !== undefined
      const fulfillRetained = async () => {
        await applyReplacement()
        retained?.answer.resolve()
        await flushPromises()
      }
      const peerFulfillsFirst =
        state === `release after the retained peer fulfills`
      if (peerFulfillsFirst) await fulfillRetained()
      const snapshot = () => ({
        status: subscription.status,
        barrier: readReplayBarrier(subscription),
        rows: sortedRows(published),
        batches: [...batches],
        readyRows: [...readyRows],
        retiredTransportPending: retiring?.answer.isPending(),
        retiredTransportAborted: retiring?.signal?.aborted,
      })
      const reachedRelease =
        heldBoth &&
        retained.answer.isPending() === !peerFulfillsFirst &&
        retiring.answer.isPending()
      subscription.releaseSnapshot(where[retiringId])
      observe(`returned`, snapshot())
      if (reachedRelease && snapshot().retiredTransportAborted)
        observe(`reach`, state)
      if (!peerFulfillsFirst) await fulfillRetained()
      await flushPromises()
      observe(`settled`, snapshot())
    } finally {
      subscription.unsubscribe()
      for (const { answer } of requests) answer.resolve()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` && entry.value === requiredState,
      )
    )
      return violation(
        `release admission`,
        `The two replay acquisitions and the selected release were not observed.`,
        releaseCutReachLaw,
      )
    for (const checkpoint of [`returned`, `settled`] as const) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(expected[checkpoint]))
        return violation(
          checkpoint,
          `Publication and readiness disagree with the remaining replay demand.`,
          releaseCutLaw,
          { expected: expected[checkpoint], actual },
        )
    }
    return pass
  },
  calibrations: releaseCutConstructions.map(({ name }) => ({
    name: `${name}: rejects missing release reach`,
    law: releaseCutReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A reload's new sync function can receive a snapshot request before its
 * loader is available. The request supplies a parked caller receipt and
 * joins any replay already held by retained demand. Once the loader is
 * available, replay acquires all detached demands and decides the receipt.
 * A snapshot committed by the new run is a separate replay trigger. A caller
 * can abort its parked receipt even after the physical acquisition has
 * applied. Only unfinished physical work loses coverage when it aborts.
 * The parked acquisition can apply first while the retained peer still
 * holds publication. That peer's outcome still decides the whole replay.
 * The newcomer can also apply synchronously during adapter startup and return
 * literal true. Its parked receipt still follows the retained peer's replay.
 * A further reload retires that replay without canceling the parked caller;
 * the caller follows the newest replay while old transports remain held.
 */
const parkedAbortStates = [
  `abort covering caller after physical application`,
  `abort covering caller while physical acquisition is held`,
] as const
const parkedPeerOutcomes = [
  `newcomer applies before fulfilled retained peer`,
  `newcomer applies before rejected retained peer`,
  `newcomer applies synchronously before fulfilled retained peer`,
] as const
const parkedStartupRelease = `release the last retained peer inside parked startup`
const parkedReloadAgain = `reload again after parked handoff`
const parkedReloadStates = [
  `mark ready and fulfill`,
  `mark ready and reject`,
  `commit snapshot and fulfill`,
  `commit snapshot and reject`,
  `first demand and fulfill`,
  `first demand and reject`,
  ...parkedAbortStates,
  ...parkedPeerOutcomes,
  parkedStartupRelease,
  parkedReloadAgain,
] as const
type ParkedReloadHistory = {
  state: (typeof parkedReloadStates)[number]
  value: number
}
const isParkedCoveringAbort = (state: ParkedReloadHistory[`state`]) =>
  state.startsWith(`abort covering caller`)
const observesRetainedPeer = (state: ParkedReloadHistory[`state`]) =>
  state.endsWith(`retained peer`)
const needsHandoffReach = (state: ParkedReloadHistory[`state`]) =>
  isParkedCoveringAbort(state) ||
  observesRetainedPeer(state) ||
  state === parkedStartupRelease ||
  state === parkedReloadAgain
const parkedReloadLaw = `A demand parked before loader startup joins the current replay in that sync run. Its caller receives that replay's outcome unless canceled. Applied physical coverage still counts after caller cancellation.`
const parkedReloadReachLaw = `Each parked history reaches its selected admission and acquisition cut.`
const requiredParkedReload = new WeakMap<
  ParkedReloadHistory,
  ParkedReloadHistory[`state`]
>()
const parkedReloadConstructions = parkedReloadStates.flatMap((state) =>
  Array.from({ length: needsHandoffReach(state) ? 5 : 1 }, (_, index) => ({
    name: index === 0 ? state : `${state}/${index}`,
    enters: [state],
    build(sample: ParkedReloadHistory) {
      const history = { ...sample, state }
      requiredParkedReload.set(history, state)
      return history
    },
  })),
)

oracleProperty({
  id: `subscription-replay.parked-during-reload`,
  law: {
    statement: parkedReloadLaw,
    authority: `Live-query ARCHITECTURE.md, Cleanup, restart, and detached waiters, Replay participants and failure, and law 9.`,
    limits: `One direct on-demand subscription requests before the new sync function returns its loader. Signal-free requests cross first and existing demand, readiness and snapshot triggers, and fulfillment and rejection. A resumed demand can release the last retained peer during its adapter call. One further reload after parked handoff keeps the caller waiting for the newest replay while both old transports remain held. Separate settlement while the retained peer holds replay and signal-bearing covering admission use reload without a snapshot.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.startSubsetDemand`,
    `src/collection/subscription.ts#CollectionSubscription.restartDetachedDemands`,
    `src/collection/subscription.ts#CollectionSubscription.startTruncateReplayDemand`,
    `src/collection/subscription.ts#CollectionSubscription.trackTruncateReplayParticipant`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...parkedReloadStates),
      value: fc.integer({ min: -30, max: 30 }),
    }),
    runs: 12,
    fixedSeeds: [20261130],
    states: parkedReloadStates,
    constructed: parkedReloadConstructions,
  },
  resolve(history) {
    return { ...history, requiredState: requiredParkedReload.get(history) }
  },
  model({ state, value }) {
    const abortsCovering = isParkedCoveringAbort(state)
    const retainsPeer = observesRetainedPeer(state)
    const releasesPeer = state === parkedStartupRelease
    const rejects =
      state.endsWith(`reject`) ||
      state === `newcomer applies before rejected retained peer` ||
      state === `abort covering caller while physical acquisition is held`
    const withPeer = !state.startsWith(`first demand`)
    const baseline: Array<ReplayRow> = withPeer ? [{ id: `one`, value }] : []
    const rows = rejects
      ? baseline
      : [...baseline, { id: `two` as const, value: value + 1 }]
    const outcome = rejects ? `same failure` : `fulfilled`
    return {
      resumed: {
        loaded: withPeer && !releasesPeer ? [`one`, `two`] : [`two`],
        caller: `pending`,
        replay: `pending`,
      },
      ...(abortsCovering
        ? {
            canceled: {
              caller: `canceled`,
              replay: `pending`,
              rows: baseline,
              status: `loadingSubset`,
            },
          }
        : {}),
      ...(retainsPeer
        ? {
            peerHeld: {
              caller: `pending`,
              replay: `pending`,
              rows: baseline,
              status: `loadingSubset`,
              batches: [],
            },
          }
        : {}),
      ...(releasesPeer
        ? {
            peerReleased: {
              rows: baseline,
              batches: [],
              caller: `pending`,
              barrier: true,
              status: `loadingSubset`,
            },
          }
        : {}),
      settled: {
        caller: abortsCovering ? `canceled` : outcome,
        replay: outcome,
        rows,
        status: `ready`,
        barrier: rejects,
        hostRejections: [],
        ...(retainsPeer || releasesPeer
          ? {
              batches: rejects
                ? []
                : [publicationDiff(rowsById(baseline), rowsById(rows))],
            }
          : {}),
      },
    }
  },
  async driver({ state, value }, observe) {
    const snapshots = state.startsWith(`commit snapshot`)
    const reloadsAgain = state === parkedReloadAgain
    const rejects = state.endsWith(`reject`)
    const withPeer = !state.startsWith(`first demand`)
    const abortsCovering = isParkedCoveringAbort(state)
    const retainsPeer = observesRetainedPeer(state)
    const releasesPeer = state === parkedStartupRelease
    const appliesBeforeAbort =
      state === `abort covering caller after physical application`
    const appliesSynchronously =
      state === `newcomer applies synchronously before fulfilled retained peer`
    const callerController = new AbortController()
    const admission = {
      parked: false,
      releasedHeldPeer: false,
      reloadedAfterHandoff: false,
      receipt: undefined as true | Promise<void> | undefined,
    }
    const original: ReplayRow = { id: `one`, value }
    const incoming: ReplayRow = { id: `two`, value: value + 1 }
    const failure = new Error(`the replacement failed to acquire a demand`)
    const requests: Array<{
      run: number
      row: ReplayRow | undefined
      signal: AbortSignal | undefined
      answer: ReturnType<typeof createDeferred<void>>
    }> = []
    let syncRun = 0
    let apply!: (row: ReplayRow) => true | Promise<void>
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady }) {
          const run = ++syncRun
          apply = (row) => {
            begin()
            write({ type: `insert`, value: row })
            return commit()
          }
          if (run === 1 && withPeer) apply(original)
          markReady()
          if (run === 2) {
            if (!releasesPeer) park()
            if (snapshots || releasesPeer) {
              begin({ snapshot: true })
              write({ type: `insert`, value: original })
              commit()
            }
            // Commit first. The retained peer's setup job precedes the
            // parked newcomer's handoff, which must take its own setup hold.
            if (releasesPeer) park()
          }
          return {
            loadSubset({ where, signal }) {
              const row = [incoming, original].find(
                (candidate) =>
                  where !== undefined &&
                  evaluateReferenceExpression(where, candidate) === true,
              )
              const answer = createDeferred<void>()
              requests.push({ run, row, signal, answer })
              if (run === 2 && row?.id === `two` && releasesPeer) releasePeer()
              if (
                run === 2 &&
                row?.id === `two` &&
                (appliesBeforeAbort || appliesSynchronously)
              ) {
                admission.receipt = apply(incoming)
                return admission.receipt
              }
              return run === 1 ? true : answer.promise
            },
          }
        },
      },
    })
    const published = new Map<string | number, ReplayRow>()
    const batches: Array<Array<ReplayChange>> = []
    const subscription = source.subscribeChanges(
      (changes) => {
        const batch = recordPublishedChanges(published, changes)
        if (batch.length > 0) batches.push(sortedChanges(batch))
      },
      { includeInitialState: false },
    )
    const whereId = (id: ReplayRow[`id`]) =>
      new Func(`eq`, [new PropRef([`id`]), new Value(id)])
    const wherePeer = whereId(`one`)
    const whereIncoming = whereId(`two`)
    const whereCovering = new Func(`or`, [wherePeer, whereIncoming])
    const resultOf = (error: unknown) =>
      error === failure
        ? `same failure`
        : error instanceof Error && error.name === `AbortError`
          ? `canceled`
          : `another failure`
    let caller = `not admitted`
    let replay = `absent`
    const releasePeer = () => {
      const peer = requests.find(
        ({ run, row }) => run === 2 && row?.id === `one`,
      )
      const held =
        peer?.signal?.aborted === false &&
        peer.answer.isPending() &&
        subscription.pendingTruncateReplacement !== undefined
      subscription.releaseSnapshot(wherePeer)
      admission.releasedHeldPeer =
        held && peer.signal?.aborted === true && peer.answer.isPending()
      observe(`peerReleased`, {
        rows: sortedRows(published),
        batches: [...batches],
        caller,
        barrier: readReplayBarrier(subscription),
        status: subscription.status,
      })
    }
    const park = () => {
      const openReplay = subscription.pendingTruncateReplacement
      subscription.requestSnapshot({
        where: abortsCovering ? whereCovering : whereIncoming,
        signal: abortsCovering ? callerController.signal : undefined,
        onLoadSubsetResult(result, options) {
          if (abortsCovering)
            subscription.replaceSnapshots(whereCovering, [wherePeer])
          if (
            (openReplay !== undefined) === withPeer &&
            result instanceof Promise &&
            options.signal ===
              (abortsCovering ? callerController.signal : undefined) &&
            requests.length === Number(withPeer) &&
            (!withPeer || requests[0]?.row?.id === `one`)
          ) {
            if (needsHandoffReach(state)) admission.parked = true
            else observe(`reach`, state)
          }
          caller = `pending`
          void Promise.resolve(result).then(
            () => (caller = `fulfilled`),
            (error: unknown) => (caller = resultOf(error)),
          )
        },
      })
    }
    try {
      if (withPeer) subscription.requestSnapshot({ where: wherePeer })
      batches.length = 0
      await source.reload()
      await flushPromises()
      if (reloadsAgain) {
        const prior = requests.filter(({ run }) => run === 2)
        const firstCompletion = subscription.pendingTruncateReplacement
        const held =
          admission.parked &&
          caller === `pending` &&
          firstCompletion !== undefined &&
          prior.length === 2 &&
          prior.every(
            ({ signal, answer }) =>
              signal?.aborted === false && answer.isPending(),
          )
        await source.reload()
        await flushPromises()
        admission.reloadedAfterHandoff =
          held &&
          syncRun === 3 &&
          prior.every(
            ({ signal, answer }) =>
              signal?.aborted === true && answer.isPending(),
          ) &&
          subscription.pendingTruncateReplacement !== undefined &&
          subscription.pendingTruncateReplacement !== firstCompletion
      }
      const completion = subscription.pendingTruncateReplacement
      if (completion) {
        replay = `pending`
        void completion.then(
          () => (replay = `fulfilled`),
          (error: unknown) => (replay = resultOf(error)),
        )
      }
      const active = requests.filter(
        ({ run, signal }) =>
          run === (reloadsAgain ? 3 : 2) && signal?.aborted === false,
      )
      if (
        reloadsAgain &&
        admission.reloadedAfterHandoff &&
        active.length === 2 &&
        active.every(({ answer }) => answer.isPending())
      )
        observe(`reach`, state)
      if (
        releasesPeer &&
        admission.parked &&
        admission.releasedHeldPeer &&
        active.length === 1 &&
        active[0]?.row?.id === `two` &&
        active[0].answer.isPending()
      )
        observe(`reach`, state)
      observe(`resumed`, {
        loaded: active.map(({ row }) => row?.id).sort(),
        caller,
        replay,
      })
      const hostRejections: Array<string> = []
      const collectRejection = (error: unknown) =>
        hostRejections.push(
          error instanceof Error ? error.message : String(error),
        )
      // Capture the host consequence in the observation. Restore Vitest's
      // handler before the next history. Physical and caller promises already
      // have rejection observers, so any unexpected host event fails the law.
      const vitestHandler = process
        .listeners(`unhandledRejection`)
        .find((handler) => handler.name === `vitestUnhandledRejectionHandler`)
      if (vitestHandler)
        process.removeListener(`unhandledRejection`, vitestHandler)
      process.on(`unhandledRejection`, collectRejection)
      try {
        const currentIncoming = active.find(({ row }) => row?.id === `two`)
        const currentPeer = active.find(({ row }) => row?.id === `one`)
        if (abortsCovering) {
          const reached =
            admission.parked &&
            active.length === 2 &&
            currentPeer?.answer.isPending() === true &&
            (appliesBeforeAbort
              ? admission.receipt === true
              : currentIncoming?.answer.isPending() === true)
          callerController.abort()
          await flushPromises()
          observe(`canceled`, {
            caller,
            replay,
            rows: sortedRows(published),
            status: subscription.status,
          })
          if (reached && currentIncoming?.signal?.aborted)
            observe(`reach`, state)
          currentPeer?.answer.reject(failure)
        } else if (retainsPeer) {
          const reached =
            admission.parked &&
            active.length === 2 &&
            (appliesSynchronously
              ? admission.receipt === true
              : currentIncoming?.answer.isPending() === true) &&
            currentPeer?.answer.isPending() === true
          if (currentIncoming && !appliesSynchronously) {
            await apply(incoming)
            currentIncoming.answer.resolve()
          }
          await flushPromises()
          observe(`peerHeld`, {
            caller,
            replay,
            rows: sortedRows(published),
            status: subscription.status,
            batches: [...batches],
          })
          if (reached && currentPeer.answer.isPending()) observe(`reach`, state)
          if (state === `newcomer applies before rejected retained peer`)
            currentPeer?.answer.reject(failure)
          else currentPeer?.answer.resolve()
        } else {
          for (const { row, answer } of active) {
            if (row?.id === `two` && rejects) answer.reject(failure)
            else {
              if (row?.id === `two`) await apply(row)
              answer.resolve()
            }
          }
        }
        await flushPromises()
      } finally {
        process.removeListener(`unhandledRejection`, collectRejection)
        if (vitestHandler) process.on(`unhandledRejection`, vitestHandler)
      }
      observe(`settled`, {
        caller,
        replay,
        rows: sortedRows(published),
        status: subscription.status,
        barrier: readReplayBarrier(subscription),
        hostRejections,
        ...(retainsPeer || releasesPeer ? { batches: [...batches] } : {}),
      })
    } finally {
      subscription.unsubscribe()
      for (const { answer } of requests) answer.resolve()
      await source.cleanup()
    }
  },
  check({ state, requiredState }, trace, expected) {
    // Preserve the first public mismatch when broken setup also loses its
    // required reach. A missing-state calibration changes no public output.
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          `The parked receipt or publication disagreed with the current replay.`,
          parkedReloadLaw,
          { expected: prediction, actual },
        )
    }
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` &&
          entry.value === (requiredState ?? state),
      )
    )
      return violation(
        `parked admission`,
        `The snapshot caller did not park or reach the selected handoff cut.`,
        parkedReloadReachLaw,
      )
    return pass
  },
  calibrations: parkedReloadConstructions
    .filter(
      ({ enters: [state] }) => state !== undefined && needsHandoffReach(state),
    )
    .map(({ name }) => ({
      name: `${name}: rejects missing parked handoff reach`,
      law: parkedReloadReachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
})

/** A restart can install source snapshots while acquisition remains deferred.
 * Only the latest snapshot can reconcile retained direct-subscription rows.
 * The earlier snapshot's parked demand has no current acquisition that can
 * delay that publication. Its caller still waits for explicit resumption.
 * A first-load failure before the loader is available keeps the current
 * parked demand and incomplete replacement private until a successful run.
 */
const deferredSuccessorStates = [
  `successor publishes while acquisition stays deferred`,
  `resume the parked caller after successor publication`,
  `first-load failure keeps the parked replacement private`,
  `first-load failure recovers the parked caller in a new run`,
] as const
type DeferredSuccessorHistory = {
  state: (typeof deferredSuccessorStates)[number]
  value: number
  reuseKey: boolean
}
const failsParkedRestart = (state: DeferredSuccessorHistory[`state`]) =>
  state.startsWith(`first-load failure`)
const deferredSuccessorLaw = `A successor snapshot publishes installed rows while acquisition is deferred. A failed first load leaves the parked replacement private until a new run establishes coverage.`
const deferredSuccessorReachLaw = `Each restart history parks a real request before the restarted loader is available and reaches its selected boundary.`
const requiredDeferredSuccessor = new WeakMap<
  DeferredSuccessorHistory,
  DeferredSuccessorHistory[`state`]
>()
const deferredSuccessorConstructions = deferredSuccessorStates.flatMap(
  (state) =>
    Array.from({ length: 5 }, (_, index) => ({
      name: `${state}/${index}`,
      enters: [state],
      build(sample: DeferredSuccessorHistory) {
        const history = { ...sample, state }
        requiredDeferredSuccessor.set(history, state)
        return history
      },
    })),
)

oracleProperty({
  id: `subscription-replay.deferred-successor`,
  law: {
    statement: deferredSuccessorLaw,
    authority: `Live-query ARCHITECTURE.md, Cleanup, restart, and detached waiters, Replay participants and failure, and laws 9, 15, and 16.`,
    limits: `A direct subscription with retained rows after public cleanup. Deferred acquisition crosses two source snapshots and optional resumption. Without deferral the restart truncates without marking ready, parks one request before returning its loader, and reports a first-load failure. Recovery uses a new run.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.handleTruncate`,
    `src/collection/subscription.ts#CollectionSubscription.restartDetachedDemands`,
    `src/collection/subscription.ts#CollectionSubscription.startSubsetDemand`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...deferredSuccessorStates),
      value: fc.integer({ min: -30, max: 30 }),
      reuseKey: fc.boolean(),
    }),
    runs: 12,
    fixedSeeds: [20261130],
    states: deferredSuccessorStates,
    constructed: deferredSuccessorConstructions,
  },
  resolve(history) {
    return {
      ...history,
      requiredState: requiredDeferredSuccessor.get(history) ?? history.state,
    }
  },
  model({ state, value, reuseKey }) {
    const failed = failsParkedRestart(state)
    const baseline: Array<ReplayRow> = [{ id: `one`, value }]
    const replacement: Array<ReplayRow> = [
      { id: reuseKey ? `one` : `two`, value: value + 1 },
    ]
    const deferred = {
      rows: replacement,
      batches: [
        sortedChanges(
          publicationDiff(rowsById(baseline), rowsById(replacement)),
        ),
      ],
      caller: `pending`,
      loads: [],
      barrier: false,
      status: `ready`,
      sourceStatus: `ready`,
    }
    const parked = {
      rows: baseline,
      batches: [],
      caller: `pending`,
      loads: [],
      barrier: true,
      status: `loadingSubset`,
      sourceStatus: `loading`,
    }
    return {
      parked,
      ...(failed
        ? { failedRestart: { ...parked, sourceStatus: `error` } }
        : { deferred }),
      ...(state.startsWith(`resume`) || state.includes(`recovers`)
        ? {
            resumed: {
              ...deferred,
              caller: `fulfilled`,
              loads: [replacement[0]!.id],
            },
          }
        : {}),
    }
  },
  async driver({ state, value, reuseKey }, observe) {
    const failed = failsParkedRestart(state)
    const original: ReplayRow = { id: `one`, value }
    const replacement: ReplayRow = {
      id: reuseKey ? `one` : `two`,
      value: value + 1,
    }
    const where = new Func(`eq`, [
      new PropRef([`id`]),
      new Value(replacement.id),
    ])
    const admission = {
      parked: false,
      predecessorApplied: false,
      successorApplied: false,
    }
    const loads: Array<string> = []
    let caller = `not admitted`
    let syncRun = 0
    let truncates = 0
    let installOriginal!: () => true | Promise<void>
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady, truncate, fail }) {
          const install = (row: ReplayRow) => {
            begin()
            write({ type: `insert`, value: row })
            return commit()
          }
          const run = ++syncRun
          if (run === 1) {
            installOriginal = () => install(original)
          } else if (run === 2) {
            if (failed) {
              begin()
              truncate({ markReady: false })
            } else begin({ snapshot: true })
            admission.predecessorApplied = commit() === true
            park()
            if (failed)
              fail(new Error(`the restarted source failed its first load`))
            else {
              begin({ snapshot: true })
              write({ type: `insert`, value: replacement })
              admission.successorApplied = commit() === true
            }
          }
          if (!failed || run !== 2) markReady()
          return {
            loadSubset({ where: predicate }) {
              loads.push(
                predicate === where ? replacement.id : `different request`,
              )
              return failed && run === 3 ? install(replacement) : true
            },
          }
        },
      },
    })
    const published = new Map<string | number, ReplayRow>()
    const batches: Array<Array<ReplayChange>> = []
    const subscription = source.subscribeChanges(
      (changes) => {
        const batch = recordPublishedChanges(published, changes)
        if (batch.length > 0) batches.push(sortedChanges(batch))
      },
      { includeInitialState: false, deferAcquisition: !failed },
    )
    const unlisten = source.on(`truncate`, () => {
      truncates++
    })
    const snapshot = () => ({
      rows: sortedRows(published),
      batches: [...batches],
      caller,
      loads: [...loads],
      barrier: readReplayBarrier(subscription),
      status: subscription.status,
      sourceStatus: source.status,
    })
    const park = () => {
      const predecessorOpen =
        subscription.pendingTruncateReplacement !== undefined
      subscription.requestSnapshot({
        where,
        onLoadSubsetResult(result) {
          admission.parked =
            predecessorOpen &&
            truncates === 1 &&
            source.toArray.length === 0 &&
            result instanceof Promise &&
            loads.length === 0
          caller = `pending`
          void Promise.resolve(result).then(
            () => (caller = `fulfilled`),
            () => (caller = `rejected`),
          )
        },
      })
      observe(`parked`, snapshot())
    }
    try {
      source.startSyncImmediate()
      await installOriginal()
      batches.length = 0
      await source.cleanup()
      source.startSyncImmediate()
      await flushPromises()
      const reachedSuccessor =
        admission.successorApplied &&
        truncates === 2 &&
        source.get(replacement.id)?.value === replacement.value &&
        subscription.isDeferringAcquisition()
      const reachedFailedFirstLoad =
        source.status === `error` &&
        truncates === 1 &&
        !subscription.isDeferringAcquisition()
      if (
        admission.parked &&
        admission.predecessorApplied &&
        (failed ? reachedFailedFirstLoad : reachedSuccessor)
      )
        observe(`reach`, state)
      observe(failed ? `failedRestart` : `deferred`, snapshot())
      if (state.startsWith(`resume`)) {
        subscription.resumeDeferredAcquisition()
        await flushPromises()
        observe(`resumed`, snapshot())
      } else if (state.includes(`recovers`)) {
        await source.reload()
        await flushPromises()
        observe(`resumed`, snapshot())
      }
    } finally {
      unlisten()
      subscription.unsubscribe()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
    )
      return violation(
        `parked between snapshots`,
        `The restart did not admit the parked request at the selected source boundary.`,
        deferredSuccessorReachLaw,
      )
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          `deferred successor ${checkpoint}`,
          `Source publication or the parked caller disagreed with the deferred restart.`,
          deferredSuccessorLaw,
          { expected: prediction, actual },
        )
    }
    return pass
  },
  calibrations: deferredSuccessorConstructions.map(({ name }) => ({
    name: `${name}: rejects missing successor reach`,
    law: deferredSuccessorReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A snapshot admitted to an open replay already participates while its
 * adapter starts. If that adapter releases the only other unfinished demand,
 * the old snapshot stays visible until the new acquisition is established
 * and settles. A synchronous answer can finish during the same request.
 */
const startupReplayStates = [
  `release the peer and hold the result`,
  `release the peer and return synchronously`,
  `keep the peer and hold the result`,
  `keep the peer and return synchronously`,
] as const
type StartupReplayHistory = {
  state: (typeof startupReplayStates)[number]
  value: number
}
const startupReplayLaw = `A demand admitted during replay protects its replacement until its own applied acquisition and each retained peer settle.`
const startupReplayReachLaw = `Each generated startup-release history reaches its construction's held replay boundary.`
const requiredStartupReplayState = new WeakMap<
  StartupReplayHistory,
  StartupReplayHistory[`state`]
>()
const startupReplayConstructions = startupReplayStates.map((state) => ({
  name: state,
  enters: [state],
  build(sample: StartupReplayHistory) {
    const history = { ...sample, state }
    requiredStartupReplayState.set(history, state)
    return history
  },
}))

oracleProperty({
  id: `subscription-replay.startup-release`,
  law: {
    statement: startupReplayLaw,
    authority: `Live-query ARCHITECTURE.md, Replay participants and failure, and law 9.`,
    limits: `One direct on-demand subscription. Its second exact filtered demand starts during a held replay with one peer. Adapter startup either releases that peer or keeps it active, and answers immediately or through a held promise.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.startSubsetDemand`,
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.checkTruncateReplayComplete`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...startupReplayStates),
      value: fc.integer({ min: -30, max: 30 }),
    }),
    runs: 12,
    fixedSeeds: [20261130],
    states: startupReplayStates,
    constructed: startupReplayConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredStartupReplayState.get(history) ?? history.state,
  }),
  model({ state, value }) {
    const releases =
      state === `release the peer and hold the result` ||
      state === `release the peer and return synchronously`
    const sync =
      state === `release the peer and return synchronously` ||
      state === `keep the peer and return synchronously`
    const baseline: Array<ReplayRow> = [{ id: `one`, value }]
    const replacement: Array<ReplayRow> = [
      ...(releases ? [] : [{ id: `one` as const, value: value + 1 }]),
      { id: `two`, value: value + 2 },
    ]
    const held = {
      rows: baseline,
      batches: [],
      readyRows: [],
      barrier: true,
      status: `loadingSubset`,
    }
    const settled = {
      rows: replacement,
      batches: [
        sortedChanges(
          publicationDiff(rowsById(baseline), rowsById(replacement)),
        ),
      ],
      readyRows: [replacement],
      barrier: false,
      status: `ready`,
    }
    return {
      inside: held,
      returned: releases && sync ? settled : held,
      newAcquisitionSettled: releases ? settled : held,
      replaySettled: settled,
    }
  },
  async driver({ state, value }, observe) {
    const releases =
      state === `release the peer and hold the result` ||
      state === `release the peer and return synchronously`
    const synchronous =
      state === `release the peer and return synchronously` ||
      state === `keep the peer and return synchronously`
    const original: ReplayRow = { id: `one`, value }
    const recovered: ReplayRow = { id: `one`, value: value + 1 }
    const incoming: ReplayRow = { id: `two`, value: value + 2 }
    const peer = createDeferred<void>()
    const admitted = createDeferred<void>()
    const requests: Array<{
      id: ReplayRow[`id`] | undefined
      signal: AbortSignal | undefined
    }> = []
    let truncate!: () => true | Promise<void>
    let apply!: (row: ReplayRow) => true | Promise<void>
    const admission: {
      enteredHeldReplay: boolean
      immediateReceipt?: true | Promise<void>
    } = { enteredHeldReplay: false }
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady, truncate: truncateSource }) {
          apply = (row) => {
            begin()
            write({ type: `insert`, value: row })
            return commit()
          }
          truncate = () => {
            begin()
            truncateSource()
            return commit()
          }
          apply(original)
          markReady()
          return {
            loadSubset({ where, signal }) {
              const id = [original, incoming].find(
                (row) =>
                  where !== undefined &&
                  evaluateReferenceExpression(where, row) === true,
              )?.id
              requests.push({ id, signal })
              if (requests.length === 1) return true
              if (id === `one`) return peer.promise
              onNewAcquisition()
              if (!synchronous) return admitted.promise
              const receipt = apply(incoming)
              admission.immediateReceipt = receipt
              return receipt
            },
          }
        },
      },
    })
    const published = new Map<string | number, ReplayRow>()
    const batches: Array<Array<ReplayChange>> = []
    const readyRows: Array<Array<ReplayRow>> = []
    const subscription = source.subscribeChanges(
      (changes) => {
        const batch = recordPublishedChanges(published, changes)
        if (batch.length > 0) batches.push(sortedChanges(batch))
      },
      { includeInitialState: false },
    )
    subscription.on(`status:ready`, () => readyRows.push(sortedRows(published)))
    const where = {
      one: new Func(`eq`, [new PropRef([`id`]), new Value(`one`)]),
      two: new Func(`eq`, [new PropRef([`id`]), new Value(`two`)]),
    }
    const snapshot = () => ({
      rows: sortedRows(published),
      batches: [...batches],
      readyRows: [...readyRows],
      barrier: readReplayBarrier(subscription),
      status: subscription.status,
    })
    const onNewAcquisition = () => {
      admission.enteredHeldReplay =
        subscription.pendingTruncateReplacement !== undefined &&
        requests[1]?.signal?.aborted === false &&
        peer.isPending()
      if (releases) subscription.releaseSnapshot(where.one)
      observe(`inside`, snapshot())
    }
    try {
      subscription.requestSnapshot({ where: where.one })
      batches.length = 0
      readyRows.length = 0
      await truncate()
      await flushPromises()
      subscription.requestSnapshot({ where: where.two })
      observe(`returned`, snapshot())
      if (
        admission.enteredHeldReplay &&
        requests.map(({ id }) => id).join() === `one,one,two` &&
        requests[1]?.signal?.aborted === releases &&
        requests[2]?.signal?.aborted === false &&
        peer.isPending() &&
        (synchronous
          ? admission.immediateReceipt === true
          : admitted.isPending())
      )
        observe(`reach`, state)
      if (!synchronous) {
        await apply(incoming)
        admitted.resolve()
      }
      await flushPromises()
      observe(`newAcquisitionSettled`, snapshot())
      if (!releases) {
        await apply(recovered)
        peer.resolve()
        await flushPromises()
      }
      observe(`replaySettled`, snapshot())
    } finally {
      subscription.unsubscribe()
      peer.resolve()
      admitted.resolve()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    if (
      !trace.some(
        (entry) =>
          entry.checkpoint === `reach` && entry.value === requiredState,
      )
    )
      return violation(
        `replay admission`,
        `The adapter did not start while the original replay acquisition was held.`,
        startupReplayReachLaw,
      )
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          `The publication before and after startup disagreed with the remaining replay demand.`,
          startupReplayLaw,
          { expected: prediction, actual },
        )
    }
    return pass
  },
  calibrations: startupReplayConstructions.map(({ name }) => ({
    name: `${name}: rejects missing startup-release reach`,
    law: startupReplayReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A failed replay keeps the public snapshot and the subscription's prior
 * full-state selection. `requestSnapshot()` promises to return false once
 * that complete state was selected. A request with explicit options is not
 * that declaration: a later full-state request may still be admitted. The
 * return value and adapter call count distinguish those selection histories
 * even though both retain identical rows after a failed replay. A later
 * authoritative attempt owns a fresh completion: it waits for its own loads
 * and fulfills independently of the preceding failure.
 * Cleanup can interrupt a newly admitted loader while that failed replay is
 * still retained. A full selection made in the new run belongs to that run;
 * unwinding the retired admission must not reset its already-loaded return.
 */
const failedSelectionStates = [
  `previous full-state snapshot`,
  `previous explicit snapshot`,
  `previous full-state snapshot then successor`,
  `previous explicit snapshot then successor`,
  `failed admission cleanup with full-state successor`,
] as const
type FailedSelectionHistory = {
  state: (typeof failedSelectionStates)[number]
  id: ReplayRow[`id`]
  value: number
}
const failedSelectionLaw = `A failed replay preserves the prior complete-state selection: another full-state snapshot is suppressed exactly when that selection had already loaded the entire state. A later authoritative replay owns a fresh completion that waits for and fulfills with its own loads. Retired admission cannot overwrite a full selection established by a new sync run.`
const failedSelectionReachLaw = `Each generated failed-selection construction reaches a failed replay after its selected initial snapshot.`
const requiredFailedSelection = new WeakMap<
  FailedSelectionHistory,
  FailedSelectionHistory[`state`]
>()
const failedSelectionConstructions = failedSelectionStates.map((state) => ({
  name: state,
  enters: [state],
  build(sample: FailedSelectionHistory) {
    const history = { ...sample, state }
    requiredFailedSelection.set(history, state)
    return history
  },
}))

// The old replay failed before this admission began. Its loader performs the
// public cleanup/restart/full-selection sequence; the observer reads only
// snapshot admission returns and physical adapter entries at the unwind cut.
async function runFailedAdmissionCleanup(
  { state, id, value }: FailedSelectionHistory,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const failed = createDeferred<void>()
  const failure = new Error(`Retained replay failure`)
  let loads = 0
  let runs = 0
  let armed = false
  let reentries = 0
  let selectedSuccessor: boolean | undefined
  let cleanup: Promise<void> | undefined
  let truncate!: () => true | Promise<void>
  const source = createCollection<ReplayRow>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    gcTime: Infinity,
    sync: {
      sync({ begin, write, commit, markReady, truncate: clear }) {
        runs++
        if (runs === 1) {
          begin()
          write({ type: `insert`, value: { id, value } })
          commit()
        }
        markReady()
        truncate = () => {
          begin()
          clear()
          return commit()
        }
        return {
          loadSubset() {
            loads++
            if (loads === 2) return failed.promise
            if (armed) {
              armed = false
              reentries++
              cleanup = source.cleanup()
              source.startSyncImmediate()
              selectedSuccessor = subscription.requestSnapshot()
            }
            return true
          },
        }
      },
    },
  })
  const subscription = source.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  try {
    subscription.requestSnapshot({})
    await truncate()
    await flushPromises()
    const completion = subscription.pendingTruncateReplacement
    const outcome = { failedWithOwnError: false }
    void completion?.catch((error: unknown) => {
      outcome.failedWithOwnError = error === failure
    })
    failed.reject(failure)
    await flushPromises()
    armed = true
    const interrupted = subscription.requestSnapshot({})
    observe(`retired admission`, {
      failedWithOwnError: outcome.failedWithOwnError,
      interrupted,
      selectedSuccessor,
      repeated: subscription.requestSnapshot(),
      loads,
      runs,
    })
    await cleanup
    await flushPromises()
    observe(`new run resumed`, {
      repeated: subscription.requestSnapshot(),
      loads,
      runs,
    })
    if (reentries === 1 && outcome.failedWithOwnError && runs === 2)
      observe(`reach`, state)
  } finally {
    armed = false
    failed.resolve()
    subscription.unsubscribe()
    await cleanup
    await source.cleanup()
  }
}

oracleProperty({
  id: `subscription-replay.failed-full-selection`,
  law: {
    statement: failedSelectionLaw,
    authority: `CollectionSubscription.requestSnapshot's documented already-loaded return and ARCHITECTURE.md, Replay participants and failure.`,
    limits: `One direct on-demand subscription, one initial row and a failed asynchronous replay. A second unfiltered snapshot can precede a held successful successor. Another path cleans up inside new admission and makes a full selection in the restarted run before the retired call unwinds. Ordered selection and provider-specific delivery remain outside this account.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.createTruncateReplayState`,
    `src/collection/subscription.ts#CollectionSubscription.abandonTruncateReplay`,
    `src/collection/subscription.ts#CollectionSubscription.requestSnapshot`,
    `src/collection/subscription.ts#CollectionSubscription.handleTruncate`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...failedSelectionStates),
      id: fc.constantFrom(`one` as const, `two` as const),
      value: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 12,
    fixedSeeds: [20261201],
    states: failedSelectionStates,
    constructed: failedSelectionConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredFailedSelection.get(history) ?? history.state,
  }),
  model({ state, id, value }) {
    if (state === `failed admission cleanup with full-state successor`)
      return {
        [`retired admission`]: {
          failedWithOwnError: true,
          interrupted: false,
          selectedSuccessor: true,
          repeated: false,
          loads: 4,
          runs: 2,
        },
        [`new run resumed`]: { repeated: false, loads: 5, runs: 2 },
      }
    const complete = state.includes(`full-state snapshot`)
    const succeeds = state.endsWith(`then successor`)
    return {
      [`repeated full snapshot`]: {
        repeated: !complete,
        loads: complete ? 2 : 3,
        rows: [{ id, value }],
        batches: [],
        replay: `rejected with its own Error`,
      },
      [`successor held`]: succeeds
        ? {
            replay: `pending`,
            fresh: true,
            loads: complete ? 3 : 5,
            status: `loadingSubset`,
          }
        : null,
      [`successor finished`]: succeeds
        ? { replay: `fulfilled`, rows: [], status: `ready` }
        : null,
    }
  },
  async driver({ state, id, value }, observe) {
    if (state === `failed admission cleanup with full-state successor`) {
      await runFailedAdmissionCleanup({ state, id, value }, observe)
      return
    }
    const initial = { id, value }
    const failed = createDeferred<void>()
    const successor = createDeferred<void>()
    const succeeds = state.endsWith(`then successor`)
    let recovering = false
    const failure = new Error(`the replay could not replace its snapshot`)
    let loads = 0
    let truncate!: () => true | Promise<void>
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady, truncate: truncateSource }) {
          begin()
          write({ type: `insert`, value: { ...initial } })
          commit()
          markReady()
          truncate = () => {
            begin()
            truncateSource()
            return commit()
          }
          return {
            loadSubset() {
              return ++loads === 2
                ? failed.promise
                : recovering
                  ? successor.promise
                  : true
            },
          }
        },
      },
    })
    const published = new Map<string | number, ReplayRow>()
    const batches: Array<Array<ReplayChange>> = []
    const subscription = source.subscribeChanges(
      (changes) => {
        const batch = recordPublishedChanges(published, changes)
        if (batch.length > 0) batches.push(sortedChanges(batch))
      },
      { includeInitialState: false },
    )
    let replay = `absent`
    try {
      const initialResult = state.includes(`full-state snapshot`)
        ? subscription.requestSnapshot()
        : subscription.requestSnapshot({ optimizedOnly: false })
      batches.length = 0
      await truncate()
      await flushPromises()
      const completion = subscription.pendingTruncateReplacement
      void completion?.then(
        () => (replay = `fulfilled`),
        (error: unknown) =>
          (replay =
            error === failure
              ? `rejected with its own Error`
              : `other failure`),
      )
      failed.reject(failure)
      await flushPromises()
      const failedReached =
        initialResult &&
        loads === 2 &&
        replay === `rejected with its own Error` &&
        published.get(id)?.value === value &&
        subscription.truncateReplacementCompletion !== undefined
      const repeated = subscription.requestSnapshot()
      observe(`repeated full snapshot`, {
        repeated,
        loads,
        rows: sortedRows(published),
        batches: [...batches],
        replay,
      })
      if (succeeds) {
        recovering = true
        const receipt = truncate()
        const nextCompletion = subscription.pendingTruncateReplacement
        let verdict = nextCompletion ? `pending` : `absent`
        void nextCompletion?.then(
          () => {
            verdict = `fulfilled`
          },
          () => {
            verdict = `rejected`
          },
        )
        await receipt
        await flushPromises()
        if (
          failedReached &&
          nextCompletion !== undefined &&
          nextCompletion !== completion &&
          successor.isPending()
        )
          observe(`reach`, state)
        observe(`successor held`, {
          replay: verdict,
          fresh: nextCompletion !== completion,
          loads,
          status: subscription.status,
        })
        successor.resolve()
        await flushPromises()
        observe(`successor finished`, {
          replay: verdict,
          rows: sortedRows(published),
          status: subscription.status,
        })
      } else {
        if (failedReached) observe(`reach`, state)
        observe(`successor held`, null)
        observe(`successor finished`, null)
      }
    } finally {
      subscription.unsubscribe()
      failed.resolve()
      successor.resolve()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          `Failed selection or successor completion disagreed with its own attempt.`,
          failedSelectionLaw,
          { expected: prediction, actual },
        )
    }
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
    )
      return violation(
        `failed replay selection`,
        `The declared initial selection and failed replay were not observed.`,
        failedSelectionReachLaw,
      )
    return pass
  },
  calibrations: failedSelectionConstructions.map(({ name }) => ({
    name: `${name}: rejects missing failed-selection reach`,
    law: failedSelectionReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * Subscription readiness and Collection status describe different work. The
 * shared lifecycle grammar makes queued acquisition setup and active loads
 * gate the subscription. Once setup finds a failed source, it
 * has no current work to hold: the subscription is ready, while the source
 * keeps its error/loading status and a parked caller still waits. Only a new
 * sync run can acquire that failed run's demand. A healthy held acquisition
 * and deferred acquisition resumption distinguish idle work from real work.
 *
 * This projection retains caller settlement, source status, subscription
 * status and current acquisition counts separately. A reload with no demand
 * keeps rows without creating a pending subscription replacement. The reload
 * contract and absence of queued acquisition work determine that idle case.
 * It judges no query's
 * initial readiness and makes no claim that a failed sync run recovers.
 * An obsolete run's acquisition that cleanup aborted may settle after cleanup
 * and before the restart. Its settlement decides nothing: a retained demand
 * waiting for the restart keeps the subscription loading, and a demand that
 * was released leaves it ready. Both are observed at the restart's microtask
 * cut and after the restart's new acquisition settles.
 */
const restartedWorkStates = [
  `failed source after restart`,
  `loading source before its loader returns`,
  `ready source with held acquisitions`,
  `failed source followed by a new sync run`,
  `deferred acquisition resumes a ready source`,
  `new run without demand`,
  `reload without demand`,
  `obsolete acquisition resolves before restart setup`,
  `obsolete acquisition rejects before restart setup`,
  `obsolete acquisition resolves after its demand is released`,
] as const
type RestartedWorkHistory = {
  state: (typeof restartedWorkStates)[number]
  id: ReplayRow[`id`]
  value: number
}
const restartedWorkLaw = `Only queued setup or active acquisition work holds subscription loading; ending setup without an eligible acquisition preserves the source status and the parked caller's wait.`
const restartedWorkReachLaw = `Each restarted-work construction reaches its named source and caller boundary.`
const requiredRestartedWork = new WeakMap<
  RestartedWorkHistory,
  RestartedWorkHistory[`state`]
>()
const restartedWorkConstructions = restartedWorkStates.flatMap((state) =>
  Array.from(
    {
      length:
        state === `new run without demand` || state === `reload without demand`
          ? 5
          : state.startsWith(`obsolete acquisition`)
            ? 2
            : 1,
    },
    (_, index) => ({
      name: index === 0 ? state : `${state}/${index}`,
      enters: [state],
      build(sample: RestartedWorkHistory) {
        // Obsolete-run constructions alternate the demanded row, so both
        // rows of the retained demand's settlement are checked.
        const history = {
          ...sample,
          state,
          id: state.startsWith(`obsolete acquisition`)
            ? index === 0
              ? `one`
              : `two`
            : sample.id,
        }
        requiredRestartedWork.set(history, state)
        return history
      },
    }),
  ),
)

// An obsolete run's acquisition is aborted by cleanup. Its settlement after
// cleanup and before restart setup decides nothing. A demand still waiting for
// the restart keeps the subscription loading, and the restart then acquires
// it. A demand released before cleanup leaves no queued work, so the same
// settlement leaves the subscription ready. The cut is a microtask queued
// before the restart, so it runs after the obsolete settlement and before the
// restart's own queued work.
async function runObsoleteAcquisition(
  state: string,
  id: ReplayRow[`id`],
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const retained = !state.includes(`after its demand is released`)
  const rejects = state.includes(`rejects`)
  const obsolete = createDeferred<void>()
  const restarted = createDeferred<void>()
  const where = new Func(`eq`, [new PropRef([`id`]), new Value(id)])
  let runs = 0
  let currentLoads = 0
  let obsoleteSignal: AbortSignal | undefined
  const entryStatuses: Array<string> = []
  const source = createCollection<ReplayRow>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    sync: {
      sync({ markReady }) {
        const run = ++runs
        markReady()
        return {
          loadSubset({ signal }) {
            if (run === 1) {
              obsoleteSignal = signal
              return obsolete.promise
            }
            currentLoads++
            entryStatuses.push(subscription.status)
            return restarted.promise
          },
        }
      },
    },
  })
  source.startSyncImmediate()
  const subscription = source.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  const snapshot = () => ({
    sourceStatus: source.status,
    subscriptionStatus: subscription.status,
    caller: `not admitted`,
    currentLoads,
    entryStatuses: [...entryStatuses],
  })
  try {
    subscription.requestSnapshot({ where })
    if (!retained) subscription.releaseSnapshot(where)
    await source.cleanup()
    if (rejects) obsolete.reject(new Error(`the obsolete run failed`))
    else obsolete.resolve()
    const cut = new Promise<ReturnType<typeof snapshot>>((resolve) => {
      queueMicrotask(() => resolve(snapshot()))
    })
    source.startSyncImmediate()
    observe(`restart cut`, await cut)
    await flushPromises()
    observe(`queued`, snapshot())
    restarted.resolve()
    await flushPromises()
    observe(`finished`, snapshot())
    if (
      obsoleteSignal?.aborted === true &&
      runs === 2 &&
      currentLoads === (retained ? 1 : 0)
    )
      observe(`reach`, state)
  } finally {
    subscription.unsubscribe()
    obsolete.resolve()
    restarted.resolve()
    await source.cleanup()
  }
}

// A surviving direct subscription can own no demand. Each new sync callback
// reads its public status before and after markReady, while a randomized one
// through three cleanup/start or reload cycles exercise the same no-work
// boundary. Reload keeps the source rows and creates no replacement obligation
// for a subscription with no demand, including inside adapter startup.
async function runRestartWithoutDemand(
  value: number,
  reload: boolean,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const restarts = 1 + (Math.abs(value) % 3)
  let runs = 0
  let loads = 0
  let busyWithoutWork = false
  let replacementWithoutDemand = false
  const reloadErrors: Array<unknown> = []
  let readStatus = () => `unbound`
  let readReplacement = () => false
  const source = createCollection<ReplayRow>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    gcTime: Infinity,
    sync: {
      sync({ markReady }) {
        runs++
        if (runs > 1) {
          busyWithoutWork ||= readStatus() === `loadingSubset`
          replacementWithoutDemand ||= readReplacement()
        }
        markReady()
        if (runs > 1) {
          busyWithoutWork ||= readStatus() === `loadingSubset`
          replacementWithoutDemand ||= readReplacement()
        }
        return {
          loadSubset() {
            loads++
            return true
          },
        }
      },
    },
  })
  source.startSyncImmediate()
  const subscription = source.subscribeChanges(() => {}, {
    includeInitialState: false,
  })
  readStatus = () => subscription.status
  readReplacement = () => subscription.hasPendingTruncateReplacement
  try {
    for (let restart = 0; restart < restarts; restart++) {
      if (reload) {
        try {
          await source.reload()
        } catch (error) {
          // A valid idle reload must remain a caller outcome that this same
          // comparison can reject, not an exception outside the oracle.
          reloadErrors.push(error)
          break
        }
      } else {
        await source.cleanup()
        source.startSyncImmediate()
      }
      await flushPromises()
    }
    observe(reload ? `idle reload` : `idle restart`, {
      busyWithoutWork,
      replacementWithoutDemand,
      reloadErrors: reloadErrors.length,
      loads,
      sourceStatus: source.status,
      subscriptionStatus: subscription.status,
    })
    if (runs === restarts + 1 && loads === 0)
      observe(
        `reach`,
        reload ? `reload without demand` : `new run without demand`,
      )
  } finally {
    subscription.unsubscribe()
    await source.cleanup()
  }
}

oracleProperty({
  id: `subscription-replay.restarted-work-readiness`,
  law: {
    statement: restartedWorkLaw,
    authority: `The shared lifecycle grammar's queued/active-work subscription readiness rule, public SubscriptionStatus, and ARCHITECTURE.md, Cleanup, restart, and detached waiters.`,
    limits: `One direct on-demand subscription and one retained owner plus a parked caller, one deferred owner, or no demand across one through three restarts or reloads. A loading source supplies its loader when sync returns; a missing returned loader is invalid configuration. A failed run stays error; recovery uses a new sync run. An obsolete-run case has one retained demand whose first-run acquisition cleanup aborts, settled (resolved or rejected) before one restart, with the demand either waiting for that restart or released before cleanup. Rows, query readiness, and provider behavior are outside this projection.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.constructor`,
    `src/collection/subscription.ts#CollectionSubscription.retireSyncRun`,
    `src/collection/subscription.ts#CollectionSubscription.restartDetachedDemands`,
    `src/collection/subscription.ts#CollectionSubscription.observeLoadSubsetResult`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...restartedWorkStates),
      id: fc.constantFrom(`one` as const, `two` as const),
      value: fc.integer({ min: -100, max: 100 }),
    }),
    runs: 16,
    fixedSeeds: [20261201],
    states: restartedWorkStates,
    constructed: restartedWorkConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredRestartedWork.get(history) ?? history.state,
  }),
  model({ state }) {
    if (state.startsWith(`obsolete acquisition`)) {
      // Authority: restartedWorkLaw, and the glossary's `abort`: a load that
      // cleanup aborted holds no readiness and decides nothing. The retained
      // demand is queued setup until restart acquires it, so the subscription
      // loads; a demand released before cleanup leaves none, so it is ready.
      const retained = !state.includes(`after its demand is released`)
      const idle = {
        sourceStatus: `ready`,
        subscriptionStatus: `ready`,
        caller: `not admitted`,
        currentLoads: 0,
        entryStatuses: [],
      }
      if (!retained)
        return { [`restart cut`]: idle, queued: idle, finished: idle }
      const waiting = {
        sourceStatus: `ready`,
        subscriptionStatus: `loadingSubset`,
        caller: `not admitted`,
        currentLoads: 0,
        entryStatuses: [],
      }
      const acquired = {
        ...waiting,
        currentLoads: 1,
        entryStatuses: [`loadingSubset`],
      }
      return {
        [`restart cut`]: waiting,
        queued: acquired,
        finished: { ...acquired, subscriptionStatus: `ready` },
      }
    }
    if (state === `new run without demand` || state === `reload without demand`)
      return {
        [state === `reload without demand` ? `idle reload` : `idle restart`]: {
          busyWithoutWork: false,
          replacementWithoutDemand: false,
          reloadErrors: 0,
          loads: 0,
          sourceStatus: `ready`,
          subscriptionStatus: `ready`,
        },
      }
    const deferred = state === `deferred acquisition resumes a ready source`
    const beforeLoader = state === `loading source before its loader returns`
    const held =
      deferred ||
      beforeLoader ||
      state === `ready source with held acquisitions`
    const recovers = state === `failed source followed by a new sync run`
    const count = deferred ? 1 : 2
    return {
      [`before loader return`]: beforeLoader
        ? {
            sourceStatus: `loading`,
            subscriptionStatus: `loadingSubset`,
            caller: `pending`,
            currentLoads: 0,
            entryStatuses: [],
          }
        : null,
      queued: {
        sourceStatus: held ? `ready` : `error`,
        subscriptionStatus: held ? `loadingSubset` : `ready`,
        caller: `pending`,
        currentLoads: held ? count : 0,
        entryStatuses: held ? Array(count).fill(`loadingSubset`) : [],
      },
      finished:
        held || recovers
          ? {
              sourceStatus: `ready`,
              subscriptionStatus: `ready`,
              caller: `fulfilled`,
              currentLoads: count,
              entryStatuses: Array(count).fill(`loadingSubset`),
            }
          : null,
    }
  },
  async driver({ state, id, value }, observe) {
    if (state.startsWith(`obsolete acquisition`)) {
      await runObsoleteAcquisition(state, id, observe)
      return
    }
    if (
      state === `new run without demand` ||
      state === `reload without demand`
    ) {
      await runRestartWithoutDemand(
        value,
        state === `reload without demand`,
        observe,
      )
      return
    }
    const deferred = state === `deferred acquisition resumes a ready source`
    const beforeLoader = state === `loading source before its loader returns`
    const held =
      deferred ||
      beforeLoader ||
      state === `ready source with held acquisitions`
    const recovers = state === `failed source followed by a new sync run`
    const gate = createDeferred<void>()
    let run = 0
    let currentLoads = 0
    let caller = `not admitted`
    const admission = { parked: false }
    const entryStatuses: Array<string> = []
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      sync: {
        sync({ begin, write, commit, markReady, fail }) {
          const currentRun = ++run
          if (currentRun === 1) {
            begin()
            write({ type: `insert`, value: { id, value } })
            commit()
            markReady()
          } else if (currentRun === 2) {
            park()
            if (beforeLoader) observe(`before loader return`, snapshot())
            if (held) markReady()
            else fail(new Error(`the restarted source failed its first load`))
          } else markReady()
          return {
            loadSubset() {
              if (currentRun === 1 && !deferred) return true
              currentLoads++
              entryStatuses.push(subscription.status)
              return currentRun === 3 ? true : gate.promise
            },
          }
        },
      },
    })
    source.startSyncImmediate()
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
      deferAcquisition: deferred,
    })
    const where = new Func(`eq`, [new PropRef([`id`]), new Value(id)])
    const park = () => {
      subscription.requestSnapshot({
        where,
        onLoadSubsetResult(result) {
          admission.parked = result instanceof Promise
          caller = `pending`
          void Promise.resolve(result).then(
            () => (caller = `fulfilled`),
            () => (caller = `rejected`),
          )
        },
      })
    }
    const snapshot = () => ({
      sourceStatus: source.status,
      subscriptionStatus: subscription.status,
      caller,
      currentLoads,
      entryStatuses: [...entryStatuses],
    })
    if (!beforeLoader) observe(`before loader return`, null)
    try {
      if (deferred) {
        park()
        subscription.resumeDeferredAcquisition()
      } else {
        subscription.requestSnapshot({ where })
        await source.cleanup()
        source.startSyncImmediate()
      }
      await flushPromises()
      if (
        admission.parked &&
        gate.isPending() &&
        run === (deferred ? 1 : 2) &&
        source.status === (held ? `ready` : `error`)
      )
        observe(`reach`, state)
      observe(`queued`, snapshot())
      if (recovers) {
        await source.reload()
        await flushPromises()
        observe(`finished`, snapshot())
      } else if (held) {
        gate.resolve()
        await flushPromises()
        observe(`finished`, snapshot())
      } else observe(`finished`, null)
    } finally {
      subscription.unsubscribe()
      gate.resolve()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    for (const [checkpoint, prediction] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(prediction))
        return violation(
          checkpoint,
          `Current work, caller settlement and source status did not stay separate.`,
          restartedWorkLaw,
          { expected: prediction, actual },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredState,
    )
      ? pass
      : violation(
          `restarted work admission`,
          `The selected source and parked caller boundary was not observed.`,
          restartedWorkReachLaw,
        )
  },
  calibrations: restartedWorkConstructions.map(({ name }) => ({
    name: `${name}: rejects missing restarted-work reach`,
    law: restartedWorkReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * A complete local selection, including an empty one, suppresses repeated full
 * snapshots until the source is replaced. A truncate resets that selection
 * even when no acquired demand needs replay. Acquired on-demand demand also
 * announces why its publication replay began: `retired` means a reload ended
 * the run without a truncate (the exported publication-control contract).
 * Empty source rows isolate admission and that collaborator signal from row
 * reconciliation. Generated reset and repeat counts exercise repeated epochs.
 * A reload keeps source rows. Eager or still-deferred demand acquires nothing
 * on reload, so it keeps its complete selection and suppresses another full
 * snapshot. These direct receiving cases install no publication delegate.
 */
const replacementIntentStates = [
  `eager empty selection`,
  `deferred empty selection`,
  `acquired truncate`,
  `acquired reload`,
  `eager reload keeps selection`,
  `deferred reload keeps selection`,
] as const
type ReplacementIntentHistory = {
  state: (typeof replacementIntentStates)[number]
  resets: number
  repeats: number
}
const replacementIntentLaw = `A source replacement resets complete local selection; a reload that acquires no demand keeps that selection. Publication replay identifies reload retirement exactly when no truncate began that replay.`
const replacementIntentReachLaw = `Every replacement-intent construction first admits and suppresses a complete empty snapshot.`
const requiredReplacementIntent = new WeakMap<
  ReplacementIntentHistory,
  ReplacementIntentHistory[`state`]
>()
const replacementIntentConstructions = replacementIntentStates.flatMap(
  (state) =>
    Array.from(
      { length: state.endsWith(`keeps selection`) ? 5 : 1 },
      (_, index) => ({
        name: index === 0 ? state : `${state}/${index}`,
        enters: [state],
        build(sample: ReplacementIntentHistory) {
          const history = { ...sample, state }
          requiredReplacementIntent.set(history, state)
          return history
        },
      }),
    ),
)
oracleProperty({
  id: `subscription-replay.replacement-intent`,
  law: {
    statement: replacementIntentLaw,
    authority: `CollectionSubscription.requestSnapshot's documented already-loaded return; the glossary's reload contract that keeps source rows; SubscribeChangesOptions.truncateReplayPublication.start's retired parameter contract in src/types.ts; the lifecycle grammar's truncate replacement law.`,
    limits: `Complete empty source snapshots with eager, deferred on-demand, or acquired on-demand demand; one to three repeated truncates or reloads. The publication-control start argument and direct snapshot admission are observed, not query cursor behavior.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.handleTruncate`,
    `src/collection/subscription.ts#CollectionSubscription.retireSyncRun`,
  ],
  histories: {
    arbitrary: fc.record({
      state: fc.constantFrom(...replacementIntentStates),
      resets: fc.integer({ min: 1, max: 3 }),
      repeats: fc.integer({ min: 1, max: 3 }),
    }),
    runs: 12,
    fixedSeeds: [20261201],
    states: replacementIntentStates,
    constructed: replacementIntentConstructions,
  },
  resolve: (history) => ({
    ...history,
    requiredState: requiredReplacementIntent.get(history) ?? history.state,
  }),
  model({ state, resets, repeats }) {
    const acquired =
      state === `acquired truncate` || state === `acquired reload`
    return {
      first: true,
      before: Array(repeats).fill(false),
      after: !state.endsWith(`keeps selection`),
      repeated: false,
      loads: acquired ? resets + 2 : 0,
      starts: acquired ? Array(resets).fill(state === `acquired reload`) : [],
    }
  },
  async driver({ state, resets, repeats }, observe) {
    const eager = state.startsWith(`eager`)
    const keepsSelection = state.endsWith(`keeps selection`)
    let loads = 0
    const starts: Array<boolean> = []
    let truncate!: () => true | Promise<void>
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: eager ? `eager` : `on-demand`,
      sync: {
        sync({ begin, commit, markReady, truncate: clear }) {
          markReady()
          truncate = () => {
            begin()
            clear()
            return commit()
          }
          return {
            loadSubset() {
              loads++
              return true
            },
          }
        },
      },
    })
    source.startSyncImmediate()
    const subscription = source.subscribeChanges(() => {}, {
      includeInitialState: false,
      deferAcquisition: state.startsWith(`deferred`),
      ...(keepsSelection
        ? {}
        : {
            truncateReplayPublication: {
              start: (retired: boolean) => starts.push(retired),
              succeed() {},
              siblingReplays: () => undefined,
            },
          }),
    })
    try {
      const first = subscription.requestSnapshot()
      const before = Array.from({ length: repeats }, () =>
        subscription.requestSnapshot(),
      )
      if (first && before.every((accepted) => !accepted) && source.size === 0)
        observe(`reach`, state)
      for (let reset = 0; reset < resets; reset++) {
        if (state === `acquired reload` || keepsSelection) await source.reload()
        else await truncate()
        await flushPromises()
      }
      const after = subscription.requestSnapshot()
      const repeated = subscription.requestSnapshot()
      observe(`replacement admission`, {
        first,
        before,
        after,
        repeated,
        loads,
        starts,
      })
    } finally {
      subscription.unsubscribe()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    const actual = trace.find(
      ({ checkpoint }) => checkpoint === `replacement admission`,
    )?.value
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      return violation(
        `replacement admission`,
        `The replacement retained an obsolete selection or announced the wrong replay cause.`,
        replacementIntentLaw,
        { expected, actual },
      )
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredState,
    )
      ? pass
      : violation(
          `replacement intent`,
          `The selected complete-state admission was not reached.`,
          replacementIntentReachLaw,
        )
  },
  calibrations: replacementIntentConstructions.map(({ name }) => ({
    name: `${name}: rejects missing complete-state admission`,
    law: replacementIntentReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})

/**
 * Reload preserves the source Collection's current rows, including private
 * rows installed by an unfinished truncate replay. It does not restore the
 * subscriber's older public snapshot into that source baseline. The old
 * snapshot stays public until current demand fulfills; then publication must
 * agree with the kept source baseline and the new run's writes.
 *
 * The glossary's reload contract and this owner's atomic replay law supply
 * the authority. The reference is two Maps: the initial public row and the
 * authored source rows that reload keeps, followed by one optional new-run
 * patch. It never reads subscription replay machinery. Empty, equal, changed
 * and other-key baselines distinguish omission, stale values and lost private
 * inserts. The old transport later fulfills or rejects while the current
 * transport stays held. Both outcomes are obsolete and decide nothing.
 * A current failure instead keeps the prior snapshot and its own error.
 * completionPending observes the pending completion promise; a failed replay
 * can keep publication closed after that promise rejects.
 *
 * The driver uses public source truncate/reload and direct subscription APIs.
 * This is the receiving boundary used by an Effect's nondelegated source
 * subscription, without claiming Effect graph behavior from this core test.
 * Provider completeness, ordered continuation and optimistic overlays remain
 * outside these histories. The normal campaign checks each construction's
 * actual held reload state, not only its selected grammar label.
 */
const reloadReplacementBaselines = [
  `empty`,
  `same`,
  `changed`,
  `other`,
] as const
const reloadReplacementOutcomes = [`fulfill`, `reject`] as const
type ReloadReplacementHistory = {
  baseline: (typeof reloadReplacementBaselines)[number]
  patchOther: boolean
  obsolete: (typeof reloadReplacementOutcomes)[number]
  current: (typeof reloadReplacementOutcomes)[number]
  base: number
  reloads: number
}
const reloadReplacementState = ({
  baseline,
  patchOther,
  obsolete,
  current,
  reloads,
}: ReloadReplacementHistory) =>
  `${baseline}: ${patchOther ? `patch other` : `keep baseline`}: obsolete ${obsolete}: current ${current}: ${reloads} reloads`
const reloadReplacementCases = reloadReplacementBaselines.flatMap((baseline) =>
  [false, true].flatMap((patchOther) =>
    reloadReplacementOutcomes.flatMap((obsolete) =>
      [1, 2, 3].flatMap((reloads) =>
        reloadReplacementOutcomes.map((current) => ({
          baseline,
          patchOther,
          obsolete,
          current,
          reloads,
        })),
      ),
    ),
  ),
)
const reloadReplacementLaw = `A reload that retires unfinished truncate replay keeps the source's current rows as its baseline, retains the preceding public snapshot while current demand is held, and publishes that baseline plus new-run writes when current demand fulfills; a current failure keeps the preceding snapshot and its own error.`
const reloadReplacementReachLaw = `Each construction reloads while both the retired truncate transport and the current run's acquisition remain held.`
const requiredReloadReplacement = new WeakMap<
  ReloadReplacementHistory,
  string
>()
const reloadReplacementConstructions = reloadReplacementCases.flatMap((shape) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${reloadReplacementState({ ...shape, base: 0 })}/${index}`,
    enters: [reloadReplacementState({ ...shape, base: 0 })],
    build(sample: ReloadReplacementHistory) {
      const history = { ...sample, ...shape }
      requiredReloadReplacement.set(history, reloadReplacementState(history))
      return history
    },
  })),
)
const reloadReplacementSourceRows = ({
  baseline,
  base,
}: ReloadReplacementHistory): Array<ReplayRow> =>
  baseline === `empty`
    ? []
    : [
        {
          id: baseline === `other` ? `two` : `one`,
          value: baseline === `same` ? base : base + 10,
        },
      ]

oracleProperty({
  id: `subscription-replay.reload-during-replacement`,
  law: {
    statement: reloadReplacementLaw,
    authority: `The glossary's reload definition (the current source rows are the new run's baseline) and the replay owner's atomic-publication contract, together with ARCHITECTURE.md's Cleanup, restart, and detached waiters and Publication rules.`,
    limits: `One direct all-future subscription with one explicit initial selection, one held truncate replay and one through three source reloads. The pre-reload source baseline has zero or one row; each new run optionally patches the other key. Literal initial loads and two held transports separate publication from obsolete settlement; later runs may share the held provider transport while owning separate acquisitions. No graph, provider, ordered-window, optimistic or cleanup/restart equivalence claim.`,
  },
  owns: [
    `src/collection/subscription.ts#CollectionSubscription.retireSyncRun`,
    `src/collection/subscription.ts#CollectionSubscription.handleCollectionCleanup`,
    `src/collection/subscription.ts#CollectionSubscription.handleTruncate`,
    `src/collection/subscription.ts#CollectionSubscription.publishReplayRows`,
  ],
  histories: {
    arbitrary: fc.record({
      baseline: fc.constantFrom(...reloadReplacementBaselines),
      patchOther: fc.boolean(),
      obsolete: fc.constantFrom(...reloadReplacementOutcomes),
      current: fc.constantFrom(...reloadReplacementOutcomes),
      base: fc.integer({ min: -100, max: 100 }),
      reloads: fc.integer({ min: 1, max: 3 }),
    }),
    runs: 16,
    fixedSeeds: [20261201],
    states: reloadReplacementCases.map((shape) =>
      reloadReplacementState({ ...shape, base: 0 }),
    ),
    constructed: reloadReplacementConstructions,
    fixed: [
      {
        name: `reload after source truncate keeps no old public row`,
        history: {
          baseline: `empty`,
          patchOther: true,
          obsolete: `fulfill`,
          current: `fulfill`,
          base: 8,
          reloads: 1,
        },
      },
    ],
  },
  resolve: (history) => ({
    ...history,
    requiredState:
      requiredReloadReplacement.get(history) ?? reloadReplacementState(history),
  }),
  model(history) {
    const initial: ReplayRow = { id: `one`, value: history.base }
    const final = new Map<string | number, ReplayRow>(
      reloadReplacementSourceRows(history).map((row) => [row.id, row]),
    )
    if (history.patchOther)
      final.set(`two`, {
        id: `two`,
        value: history.base + 20 * history.reloads,
      })
    const rows = sortedRows(final)
    const replacement: Array<ReplayChange> = []
    const kept = final.get(`one`)
    if (!kept) replacement.push({ type: `delete`, key: `one`, value: initial })
    else if (kept.value !== initial.value)
      replacement.push({
        type: `update`,
        key: `one`,
        value: kept,
        previousValue: initial,
      })
    const other = final.get(`two`)
    if (other) replacement.push({ type: `insert`, key: `two`, value: other })
    const held = {
      subscriber: [initial],
      source: rows,
      batches: [],
      completionPending: true,
      failedWithOwnError: false,
    }
    return {
      [`reloaded held`]: held,
      [`obsolete settled`]: held,
      [`current settled`]: {
        subscriber: history.current === `fulfill` ? rows : [initial],
        source: rows,
        batches:
          history.current === `fulfill` && replacement.length > 0
            ? [sortedChanges(replacement)]
            : [],
        completionPending: false,
        failedWithOwnError: history.current === `reject`,
      },
    }
  },
  async driver(history, observe) {
    const oldTransport = createDeferred<void>()
    const currentTransport = createDeferred<void>()
    const currentFailure = new Error(`Current source transport failed`)
    let runs = 0
    let loads = 0
    let truncate!: () => true | Promise<void>
    const source = createCollection<ReplayRow>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: Infinity,
      sync: {
        sync({ begin, write, commit, truncate: clear, markReady }) {
          runs++
          if (runs === 1) {
            begin()
            write({ type: `insert`, value: { id: `one`, value: history.base } })
            commit()
          } else if (history.patchOther) {
            begin()
            write({
              type: source.has(`two`) ? `update` : `insert`,
              value: { id: `two`, value: history.base + 20 * (runs - 1) },
            })
            commit()
          }
          markReady()
          truncate = () => {
            begin()
            clear()
            for (const value of reloadReplacementSourceRows(history))
              write({ type: `insert`, value: { ...value } })
            return commit()
          }
          return {
            loadSubset() {
              loads++
              if (loads === 1) return true
              return runs === 1
                ? oldTransport.promise
                : currentTransport.promise
            },
          }
        },
      },
    })
    const published = new Map<string | number, ReplayRow>()
    const batches: Array<Array<ReplayChange>> = []
    const subscription = source.subscribeChanges(
      (changes) => {
        const batch = recordPublishedChanges(published, changes)
        if (batch.length > 0) batches.push(sortedChanges(batch))
      },
      { includeInitialState: false },
    )
    try {
      subscription.requestSnapshot({})
      batches.length = 0
      await truncate()
      await flushPromises()
      for (let reload = 0; reload < history.reloads; reload++) {
        await source.reload()
        await flushPromises()
      }
      const snapshot = () => ({
        subscriber: sortedRows(published),
        source: [...source.values()]
          .map(({ id, value }) => ({ id, value }))
          .sort((left, right) => left.id.localeCompare(right.id)),
        batches: batches.map((batch) => [...batch]),
        completionPending:
          subscription.pendingTruncateReplacement !== undefined,
        failedWithOwnError: subscription.lastError === currentFailure,
      })
      observe(`reloaded held`, snapshot())
      if (
        runs === history.reloads + 1 &&
        loads === history.reloads + 2 &&
        oldTransport.isPending() &&
        currentTransport.isPending() &&
        subscription.pendingTruncateReplacement !== undefined
      )
        observe(`reach`, reloadReplacementState(history))
      if (history.obsolete === `fulfill`) oldTransport.resolve()
      else oldTransport.reject(new Error(`Retired source transport failed`))
      await flushPromises()
      observe(`obsolete settled`, snapshot())
      if (history.current === `fulfill`) currentTransport.resolve()
      else currentTransport.reject(currentFailure)
      await flushPromises()
      observe(`current settled`, snapshot())
    } finally {
      oldTransport.resolve()
      currentTransport.resolve()
      subscription.unsubscribe()
      await source.cleanup()
    }
  },
  check({ requiredState }, trace, expected) {
    for (const [checkpoint, wanted] of Object.entries(expected)) {
      const actual = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      if (JSON.stringify(actual) !== JSON.stringify(wanted))
        return violation(
          checkpoint,
          `The reloaded subscription differs from the kept source baseline or published before current demand settled.`,
          reloadReplacementLaw,
          { expected: wanted, actual },
        )
    }
    return trace.some(
      ({ checkpoint, value }) =>
        checkpoint === `reach` && value === requiredState,
    )
      ? pass
      : violation(
          `reload receiving reach`,
          `The reload did not retire held truncate work while keeping a held current acquisition.`,
          reloadReplacementReachLaw,
        )
  },
  calibrations: reloadReplacementConstructions.map(({ name }) => ({
    name: `${name}: rejects missing held reload`,
    law: reloadReplacementReachLaw,
    history: { constructed: name },
    corrupt: (trace: ReadonlyArray<Observation>) =>
      trace.filter(({ checkpoint }) => checkpoint !== `reach`),
  })),
})
