/**
 * This module owns LIMIT and window admission for live queries: how a count
 * converts, when it rejects, and what a rejection leaves unchanged, checked on
 * `live.utils.getWindow()`, the rows, status and demand after each move. It
 * owns the live-query Collection's window path: its config builder, subscriber,
 * ordered source loader, graph scheduler, and the Collection's subscription,
 * sync and ordered snapshots.
 *
 * ```ts
 * q.from({ row }).orderBy(...).limit(2.5)        // → initial window limit 3: ties round away from zero
 * live.utils.setWindow({ limit: -0.4 })          // → admitted with limit 0
 * live.utils.setWindow({ limit: Infinity })      // → throws RangeError; window, rows, demand and an admitted operation unchanged
 * live.utils.setWindow({ offset: 1 })            // → keeps the settled limit it omits
 * live.utils.setWindow({ limit: null })          // → unlimited, and a ready on-demand receiver acquires the remaining source
 * ```
 *
 * LIMIT adopts PostgreSQL numeric-to-bigint conversion before admission. Each
 * number rounds independently to the nearest integer, with ties away from zero;
 * a non-finite, negative rounded, or overflowing count rejects with RangeError.
 * Small negative values that round to zero remain valid. Authority: the
 * maintainer's 2026-12-01 PostgreSQL numeric-window decision, superseding the
 * earlier sign-only and explicit-Infinity admission rules.
 *
 * Rejection is the identity transformation on query construction, public
 * windows, rows, status, demand, publications and an already-admitted operation's
 * outcome. The same six core admission paths retain their generated histories
 * and run budgets. Numeric boundary histories include the earlier candidates
 * under their revised judgments: Infinity is invalid; -Number.MIN_VALUE is zero.
 * Offset conversion and nullable resets are received by the pagination owner's
 * numeric receiving histories. A failed deferred null reset must also leave
 * the settled bounds for partial moves after a later successful source replay;
 * reloading the live query first would erase the requested state being judged.
 * The same law applies when a health callback requests another valid window
 * as replay fails: neither rejected move supplies omitted bounds after a
 * successful source replay, and the next partial move uses settled bounds.
 * Authored ordinary and single-result builder constructors receive the same
 * conversion before their initial public window and singleton cap are chosen.
 * Count conversion preserves the separate query
 * shape law: ordinary OFFSET, including authored null converted to zero, needs
 * orderBy. An unordered findOne accepts offset zero and its fixed compiled cap,
 * including zero after rounding a positive fraction below one half.
 * An admitted window keeps the source's mutations valid. On the on-demand
 * scan and indexed receivers, an optimistic delete of a delivered row makes
 * the live query read its local ordered prefix of offset + limit rows. Two
 * valid counts can sum past 2^63, a prefix that holds every row: the delete
 * must return, and rollback must restore the result.
 * A ready on-demand receiver begins with the provider's exact prefix and end
 * tie. Resetting its finite LIMIT to null must acquire the remaining source;
 * an offset-only next move then inherits unlimited. The same source-row model
 * judges all three cuts, so preinstalled local rows cannot supply missing truth.
 * Controller page-size options keep their separate documented fallback:
 * positive integer sizes below MAX_SAFE_INTEGER are accepted; omitted or
 * invalid values use twenty. This is an option rule, not PostgreSQL count
 * rounding. Its public initial and expanded pages, lookahead, physical window
 * and baseline restoration are compared on the same independently ordered rows.
 * This companion keeps its existing finite source
 * and controlled acquisition-settlement seam, not real-provider timing.
 */
import { fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import {
  createTransaction,
  getActiveTransaction,
} from '../../src/transactions.js'
import { getActivePublicationContext } from '../../src/scheduler.js'
import { Query, getQueryIR } from '../../src/query/builder/index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { createDeferred } from '../../src/deferred.js'
import {
  LoadSubsetOperationAbortedError,
  SetWindowFindOneLimitError,
  SetWindowReentrancyError,
  SetWindowRequiresOrderByError,
} from '../../src/errors.js'
import { eq, isUndefined, not } from '../../src/query/builder/functions.js'
import { toArray } from '../../src/query/index.js'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { oracleProperty } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import {
  atOracleCheckpoint,
  createOracleFailureFidelity,
} from '../oracle-failure-fidelity.js'
import { withHistoryCleanup } from '../optimistic-history-oracle.js'
import { flushPromises } from '../utils.js'
import { differs, pass } from '../oracle-property.js'
import {
  numericWindowExpectation,
  postgresWindowCount,
} from './pagination-model-oracle.js'
import { runNumericWindowHistory } from './pagination-numeric-support.js'
import { rowsForLoadSubset } from './pagination-fixtures.js'
import type { Observation } from '../oracle-property.js'
import type {
  NumericWindowHistory,
  NumericWindowReceiver,
} from './pagination-model-oracle.js'
import type { LoadSubsetOptions, SyncConfig } from '../../src/types.js'

type Row = { id: number; rank: number }
type Window = { offset: number; limit: number }
type BoundField = `limit` | `offset`
type ReplayRecovery = `live-reload` | `source-replay`
type Path =
  | `builder`
  | `unstarted`
  | `ready`
  | `initial-pending`
  | `move-pending`
  | `replay-pending`
type History = {
  ranks: Array<number>
  limit: number
  offset: number
  negative: number
  replayRecovery?: ReplayRecovery
  replayFailureReentry?: boolean
}

// Each history reconstructs the reported -2 example and threshold neighbors.
// Removing fractions, tiny negatives or infinity admits integer-only guards;
// removing zero admits a <= 0 guard. The generated magnitude explores beyond
// those boundary witnesses. No NaN or positive fractional policy is inferred.
const historyArbitrary: fc.Arbitrary<History> = fc.record(
  {
    ranks: fc.array(fc.integer({ min: -5, max: 5 }), {
      minLength: 12,
      maxLength: 12,
    }),
    limit: fc.integer({ min: 1, max: 3 }),
    offset: fc.integer({ min: 0, max: 2 }),
    negative: fc.integer({ min: 1, max: 1_000_000 }).map(
      (value) => -value,
      (value) => {
        if (typeof value !== `number`) throw new Error(`not a negative number`)
        return -value
      },
    ),
    // A source replay repairs demand without replacing the live query's graph
    // or requested window. Omission retains every earlier history.
    replayRecovery: fc.constantFrom(
      `live-reload` as const,
      `source-replay` as const,
    ),
    // A public health notification can admit another move while the replay
    // failure is notifying consumers. Omission preserves the earlier controls.
    replayFailureReentry: fc.boolean(),
  },
  { requiredKeys: [`ranks`, `limit`, `offset`, `negative`] },
)
const example: History = {
  ranks: Array.from({ length: 12 }, (_, index) => index),
  limit: 2,
  offset: 0,
  negative: -2,
}

// The sign law predicts admission. Rejected inputs have no state transition;
// accepted windows independently sort and select absolute, nonnegative ranks.
function admitted(limit: number | null): boolean {
  return limit === null || postgresWindowCount(limit).admitted
}
function selected(rows: ReadonlyArray<Row>, window: Window): Array<Row> {
  return [...rows]
    .sort((a, b) => a.rank - b.rank || a.id - b.id)
    .filter(
      (_, rank) => rank >= window.offset && rank < window.offset + window.limit,
    )
}
function checkAdmission(
  limit: number | null,
  outcome: ReturnType<typeof attempt>,
): void {
  oracleAssertion(`admission of limit ${limit}`, () =>
    expect(outcome.threw, `admission of limit ${limit}`).toBe(!admitted(limit)),
  )
  // Both public entry points document RangeError. A wrong thrown value must
  // not satisfy rejection merely because it preserves the other observations.
  if (outcome.threw)
    oracleAssertion(`checkAdmission comparison 2`, () =>
      expect(outcome.error).toBeInstanceOf(RangeError),
    )
}

function attempt<T>(
  action: () => T,
): { threw: false; result: T } | { threw: true; error: unknown } {
  try {
    const result = action()
    // A wrongly accepted async move must not create an unhandled rejection.
    if (result instanceof Promise) void result.catch(() => {})
    return { threw: false, result }
  } catch (error) {
    return { threw: true, error }
  }
}

// Record fulfillment and rejection before releasing controlled acquisitions.
// The completion promise lets the driver wait without prescribing a task cut.
function settlement(operation: unknown) {
  const receipt =
    operation === true
      ? `true`
      : operation !== null &&
          typeof operation === `object` &&
          `then` in operation &&
          typeof operation.then === `function`
        ? `promise`
        : operation === null
          ? `null`
          : typeof operation
  const observation: {
    value: `pending` | `fulfilled` | `rejected` | `invalid receipt`
    error?: unknown
  } = {
    value:
      receipt === `true`
        ? `fulfilled`
        : receipt === `promise`
          ? `pending`
          : `invalid receipt`,
  }
  // A missing return is a recorded receipt violation, not a fabricated pending
  // operation and not a TypeError that bypasses the held/publication comparison.
  const done =
    receipt === `promise`
      ? (operation as Promise<unknown>).then(
          () => {
            observation.value = `fulfilled`
          },
          (error: unknown) => {
            observation.value = `rejected`
            observation.error = error
          },
        )
      : undefined
  return { receipt, observation, done }
}

// Driver waits read no clock and yield no timer. A driver-controlled answer in
// these histories settles on the microtask queue, so a bounded microtask loop
// observes it. The budget is a non-termination guard for this fixture, not a
// product bound. A production implementation that keeps scheduling microtasks
// cannot starve the loop, because each turn is itself a queued microtask. Timer
// adapters are outside these drivers and are recorded as limits.
const microtaskBudget = 10_000
async function flushMicrotasks(
  settled: () => boolean = () => false,
): Promise<void> {
  for (let turn = 0; turn < microtaskBudget && !settled(); turn++)
    await undefined
}

// Cleanup retires the sync run that a deferred window operation resumes under.
// A query that never started has no run, so a stalled operation would resume
// with nothing to retire; starting the idle query gives cleanup a run to end.
// Started queries close exactly as before.
async function retireLiveQuery(live: {
  status: string
  preload: () => Promise<void>
  cleanup: () => Promise<void>
}): Promise<void> {
  if (live.status === `idle`) await live.preload()
  await live.cleanup()
}

// Waiting is not a verdict. A controlled operation that is still pending at its
// wait is a comparison failure, so a stalled implementation is a kill rather
// than a timeout that the gap tool cannot count.
async function waitForSettlement(
  outcome: ReturnType<typeof settlement>,
): Promise<void> {
  await flushMicrotasks(() => outcome.observation.value !== `pending`)
  oracleAssertion(
    `controlled operation settles within the microtask budget`,
    () => expect(outcome.observation.value).not.toBe(`pending`),
  )
}

function checkSettlement(
  { receipt, observation }: ReturnType<typeof settlement>,
  error?: Error,
): void {
  oracleAssertion(`operation return receipt`, () =>
    expect([`true`, `promise`]).toContain(receipt),
  )
  oracleAssertion(`checkSettlement comparison 3`, () =>
    expect(observation).toEqual(
      error ? { value: `rejected`, error } : { value: `fulfilled` },
    ),
  )
  if (error)
    oracleAssertion(`checkSettlement comparison 4`, () =>
      expect(observation.error).toBe(error),
    )
}

async function runHistory(
  history: History,
  path: Path,
  negative: boolean,
  reached: (state: string) => void,
  candidate?: number | null,
  rejectHeldMove = false,
  field: BoundField = `limit`,
  replayEnd: `success` | `failure` | `replacement` | `restart` = `success`,
  replayRecovery: ReplayRecovery = `live-reload`,
  reenterOnReplayFailure = false,
): Promise<void> {
  let rows = history.ranks.map((rank, index) => ({ id: index + 1, rank }))
  const initialWindow = { offset: history.offset, limit: history.limit }
  const values = negative
    ? [-2, -0.5, Infinity, -Infinity, history.negative]
    : [candidate as number | null]
  const events: Array<{ type: string; options: LoadSubsetOptions }> = []
  const pending: Array<ReturnType<typeof createDeferred<void>>> = []
  let hold = path === `initial-pending`
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `off`,
    startSync: true,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.begin()
        for (const row of rows)
          operations.write({ type: `insert`, value: { ...row } })
        operations.commit()
        operations.markReady()
        return {
          loadSubset: (options) => {
            events.push({ type: `load`, options })
            options.signal?.addEventListener(
              `abort`,
              () => events.push({ type: `abort`, options }),
              { once: true },
            )
            if (!hold) return true
            const deferred = createDeferred<void>()
            pending.push(deferred)
            return deferred.promise
          },
          unloadSubset: (options) => {
            events.push({ type: `unload`, options })
          },
        }
      },
    },
  })
  const builder = new Query()
    .from({ row: source })
    .orderBy(({ row }) => row.rank)
    .orderBy(({ row }) => row.id)
  const live = createLiveQueryCollection({
    query: builder.limit(initialWindow.limit).offset(initialWindow.offset),
  })
  let unsubscribe = () => {}
  let unsubscribeHealth = () => {}
  const release = async (error?: Error) => {
    hold = false
    for (const deferred of pending)
      if (error) deferred.reject(error)
      else deferred.resolve()
    await flushMicrotasks()
  }

  await withHistoryCleanup(
    async () => {
      if (path === `builder`) {
        const before = { ...getQueryIR(builder) }
        for (const value of values) {
          const judgment =
            value === null
              ? {
                  admitted: true as const,
                  value: field === `limit` ? Infinity : 0,
                }
              : postgresWindowCount(value)
          const outcome = attempt(() => builder[field](value))
          reached(admitted(value) ? `valid` : `invalid`)
          atOracleCheckpoint(`limit admission`, `builder return`, () => {
            checkAdmission(value, outcome)
            oracleAssertion(`runHistory comparison 5`, () =>
              expect(getQueryIR(builder)).toEqual(before),
            )
            if (!outcome.threw && judgment.admitted)
              oracleAssertion(`runHistory comparison 6`, () =>
                expect(getQueryIR(outcome.result)[field]).toBe(
                  field === `limit` && judgment.value === Infinity
                    ? undefined
                    : judgment.value,
                ),
              )
          })
        }
        return
      }

      const publications: Array<Array<Row>> = []
      let operation: true | Promise<void> = true
      let operationOutcome = settlement(operation)
      let expectedWindow = initialWindow
      if (path !== `unstarted`) {
        const subscription = live.subscribeChanges(() => {
          publications.push(
            Array.from(live.values(), ({ id, rank }) => ({ id, rank })),
          )
        })
        unsubscribe = () => subscription.unsubscribe()
        operation = live.preload()
        if (path !== `initial-pending`) await operation
        if (path === `move-pending` || path === `replay-pending`) {
          hold = true
          if (path === `replay-pending`) {
            sync.begin()
            sync.truncate()
            for (const row of rows)
              sync.write({ type: `insert`, value: { ...row } })
            sync.commit()
            await flushMicrotasks()
          }
          expectedWindow = { offset: 6, limit: history.limit + 1 }
          operation = live.utils.setWindow(expectedWindow)
        }
        operationOutcome = settlement(operation)
        await flushMicrotasks()
        if (hold) {
          oracleAssertion(`held acquisition premise`, () =>
            expect(pending.length, `held acquisition premise`).toBeGreaterThan(
              0,
            ),
          )
          oracleAssertion(`runHistory comparison 8`, () =>
            expect(operation).toBeInstanceOf(Promise),
          )
          oracleAssertion(`runHistory comparison 9`, () =>
            expect(operationOutcome.observation.value).toBe(`pending`),
          )
          reached(`held`)
        }
      }
      const observe = () => ({
        rows: Array.from(live.values(), ({ id, rank }) => ({ id, rank })),
        window: live.utils.getWindow(),
        status: live.status,
        error: live.utils.lastSubsetError,
        publications: publications.map((batch) => [...batch]),
        events: [...events],
        operationOutcome: operationOutcome.observation.value,
        operationReceipt: operationOutcome.receipt,
      })
      for (const value of values) {
        const judgment =
          value === null
            ? {
                admitted: true as const,
                value: field === `limit` ? Infinity : 0,
              }
            : postgresWindowCount(value)
        const requests = negative
          ? [
              { [field]: value },
              { offset: 5, limit: history.limit, [field]: value },
            ]
          : [{ offset: 5, limit: history.limit, [field]: value }]
        for (const options of requests) {
          const before = observe()
          // Omitted offsets and combined moves must both reject atomically.
          const outcome = attempt(() => live.utils.setWindow(options))
          reached(admitted(value) ? `valid` : `invalid`)
          atOracleCheckpoint(`limit admission`, `${path} return`, () => {
            checkAdmission(value, outcome)
            if (!admitted(value))
              oracleAssertion(`runHistory comparison 10`, () =>
                expect(observe()).toEqual(before),
              )
          })
          if (judgment.admitted)
            expectedWindow = {
              offset: field === `offset` ? judgment.value : options.offset!,
              limit: field === `limit` ? judgment.value : options.limit!,
            }
          await flushMicrotasks()
          atOracleCheckpoint(
            `rejection preserves window`,
            `${path} next turn`,
            () => {
              if (!admitted(value))
                oracleAssertion(`runHistory comparison 11`, () =>
                  expect(observe()).toEqual(before),
                )
            },
          )
          if (admitted(value) && !outcome.threw) {
            const candidateOutcome = settlement(outcome.result)
            let partialOutcome: ReturnType<typeof settlement> | undefined
            if (path === `replay-pending`) {
              const partial =
                field === `limit` ? { offset: 3 } : { limit: history.limit + 2 }
              partialOutcome = settlement(live.utils.setWindow(partial))
              expectedWindow = { ...expectedWindow, ...partial }
              reached(`overlapping partial replay`)
            }
            if (path === `replay-pending` && replayEnd === `replacement`) {
              sync.begin()
              sync.truncate()
              for (const row of rows)
                sync.write({ type: `insert`, value: { ...row } })
              sync.commit()
              await flushPromises()
              reached(`replacement replay overlap`)
            }
            if (
              path === `replay-pending` &&
              (replayEnd === `failure` || replayEnd === `restart`)
            ) {
              const loadError = new Error(`overlapping replay failed`)
              let restart: ReturnType<typeof settlement> | undefined
              let reentrantAttempt: ReturnType<typeof attempt> | undefined
              let reentrantOutcome: ReturnType<typeof settlement> | undefined
              if (reenterOnReplayFailure) {
                let requestedFromHealth = false
                // Register only for the controlled replay rejection. The public
                // callback supplies reentry; no private cleanup clock is read.
                unsubscribeHealth = live.on(`health:change`, () => {
                  if (requestedFromHealth) return
                  requestedFromHealth = true
                  reentrantAttempt = attempt(() =>
                    live.utils.setWindow(
                      field === `limit`
                        ? { limit: history.limit + 1 }
                        : { offset: history.offset + 1 },
                    ),
                  )
                  if (!reentrantAttempt.threw)
                    reentrantOutcome = settlement(reentrantAttempt.result)
                  reached(`replay failure health callback requested window`)
                })
              }
              if (replayEnd === `restart`) {
                restart = settlement(source.reload())
                await flushPromises()
                await release()
              } else await release(loadError)
              unsubscribeHealth()
              unsubscribeHealth = () => {}
              if (reenterOnReplayFailure) {
                atOracleCheckpoint(
                  `partial replay outcome`,
                  `health callback window return`,
                  () => {
                    oracleAssertion(
                      `replay failure notifies health callback`,
                      () => expect(reentrantAttempt).toBeDefined(),
                    )
                    oracleAssertion(
                      `health callback returns window receipt`,
                      () => expect(reentrantAttempt?.threw).toBe(false),
                    )
                  },
                )
                const callbackOutcome = reentrantOutcome
                if (callbackOutcome) {
                  await waitForSettlement(callbackOutcome)
                  atOracleCheckpoint(
                    `partial replay outcome`,
                    `health callback window rejected`,
                    () => checkSettlement(callbackOutcome, loadError),
                  )
                  reached(`replay failure callback rejects window`)
                }
              }
              for (const pendingMove of [
                operationOutcome,
                candidateOutcome,
                partialOutcome!,
              ]) {
                await waitForSettlement(pendingMove)
                atOracleCheckpoint(
                  `partial replay outcome`,
                  `${replayEnd} rejected move`,
                  () => {
                    if (replayEnd === `failure`)
                      checkSettlement(pendingMove, loadError)
                    else {
                      oracleAssertion(`retired sync run rejects move`, () =>
                        expect(pendingMove.observation.value).toBe(`rejected`),
                      )
                      oracleAssertion(
                        `retired sync run preserves abort class`,
                        () =>
                          expect(pendingMove.observation.error).toBeInstanceOf(
                            LoadSubsetOperationAbortedError,
                          ),
                      )
                    }
                  },
                )
              }
              if (replayRecovery === `source-replay`) {
                const loadsBefore = events.filter(
                  (event) => event.type === `load`,
                ).length
                sync.begin()
                sync.truncate()
                for (const row of rows)
                  sync.write({ type: `insert`, value: { ...row } })
                sync.commit()
                await flushPromises()
                oracleAssertion(`source replay reacquires settled demand`, () =>
                  expect(
                    events.filter((event) => event.type === `load`).length,
                  ).toBeGreaterThan(loadsBefore),
                )
              } else if (!restart) restart = settlement(live.reload())
              await release()
              if (restart) await waitForSettlement(restart)
              atOracleCheckpoint(
                `partial replay outcome`,
                `${replayEnd} ${replayRecovery === `source-replay` ? `source replay completed` : `restarted`}`,
                () => {
                  if (restart) checkSettlement(restart)
                  oracleAssertion(`replay failure retains settled bounds`, () =>
                    expect(live.utils.getWindow()).toEqual(initialWindow),
                  )
                  oracleAssertion(
                    replayRecovery === `source-replay`
                      ? `source replay retains settled rows`
                      : `replay restart retains settled rows`,
                    () =>
                      expect(observe().rows).toEqual(
                        selected(rows, initialWindow),
                      ),
                  )
                },
              )
              // Each bound is omitted by a next move in its own campaign.
              // The failed requested bounds deliberately differ from the settled
              // bounds, so a stale hidden request cannot pass this comparison.
              const nextMove =
                reenterOnReplayFailure && field === `offset`
                  ? { limit: history.limit + 1 }
                  : { offset: 1 }
              const nextWindow = { ...initialWindow, ...nextMove }
              await live.utils.setWindow(nextMove)
              atOracleCheckpoint(
                `valid next use`,
                `${replayEnd} ${replayRecovery === `source-replay` ? `source replay partial move` : `partial move`}`,
                () => {
                  oracleAssertion(
                    `partial move after replay uses settled omitted bound`,
                    () => expect(live.utils.getWindow()).toEqual(nextWindow),
                  )
                  oracleAssertion(
                    `partial move after replay selects rows`,
                    () =>
                      expect(observe().rows).toEqual(
                        selected(rows, nextWindow),
                      ),
                  )
                },
              )
              if (reenterOnReplayFailure)
                reached(`reentrant replay failure retains settled next use`)
              reached(`${replayEnd} replay overlap`)
              if (replayRecovery === `source-replay` && candidate === null)
                reached(`failed SQL null replay retains settled next use`)
              return
            }
            await release()
            const preloadOutcome = settlement(live.preload())
            await waitForSettlement(candidateOutcome)
            if (partialOutcome) await waitForSettlement(partialOutcome)
            await waitForSettlement(preloadOutcome)
            atOracleCheckpoint(
              `accepted window`,
              `${path} candidate settled`,
              () => {
                checkSettlement(candidateOutcome)
                if (partialOutcome) checkSettlement(partialOutcome)
                checkSettlement(preloadOutcome)
                oracleAssertion(`runHistory comparison 12`, () =>
                  expect(live.utils.getWindow()).toEqual(expectedWindow),
                )
                oracleAssertion(`runHistory comparison 13`, () =>
                  expect(observe().rows).toEqual(
                    selected(rows, expectedWindow),
                  ),
                )
              },
            )
          }
        }
      }
      const loadError = rejectHeldMove
        ? new Error(`held move failed`)
        : undefined
      await release(loadError)
      if (rejectHeldMove) expectedWindow = initialWindow
      if (path === `unstarted`) {
        operationOutcome = settlement(live.preload())
      }
      await waitForSettlement(operationOutcome)
      atOracleCheckpoint(
        `rejection preserves window`,
        `${path} settled`,
        () => {
          checkSettlement(operationOutcome, loadError)
          oracleAssertion(`runHistory comparison 14`, () =>
            expect(live.utils.getWindow()).toEqual(expectedWindow),
          )
          oracleAssertion(`runHistory comparison 15`, () =>
            expect(observe().rows).toEqual(selected(rows, expectedWindow)),
          )
          if (loadError)
            oracleAssertion(`runHistory comparison 16`, () =>
              expect(live.utils.lastSubsetError).toBe(loadError),
            )
        },
      )
      if (path.endsWith(`pending`))
        reached(rejectHeldMove ? `failed-settlement` : `successful-settlement`)
      // A partial move detects an invisible mutation of requested bounds; then
      // a source change checks that rejection left the graph usable.
      expectedWindow = { offset: 1, limit: expectedWindow.limit }
      const partialMove = settlement(live.utils.setWindow({ offset: 1 }))
      await waitForSettlement(partialMove)
      checkSettlement(partialMove)
      rows = rows.map((row) => (row.id === 1 ? { ...row, rank: -20 } : row))
      sync.begin()
      sync.write({ type: `update`, value: { ...rows[0]! } })
      sync.commit()
      await flushMicrotasks()
      atOracleCheckpoint(`valid next use`, `${path} source update`, () => {
        oracleAssertion(`runHistory comparison 17`, () =>
          expect(live.utils.getWindow()).toEqual(expectedWindow),
        )
        oracleAssertion(`runHistory comparison 18`, () =>
          expect(observe().rows).toEqual(selected(rows, expectedWindow)),
        )
      })
      reached(`next-use`)
    },
    () => [
      release,
      unsubscribeHealth,
      unsubscribe,
      () => retireLiveQuery(live),
      () => source.cleanup(),
    ],
  )
}

// Every payload already crosses every required admission/settlement cut for
// its path. The identity builder preserves generated ranks, bounds and the
// candidate/outcome loops. The negative map's inverse above only makes that
// unchanged generated language recognizable for constructed histories.
async function judgeLimitHistory(
  history: History,
  path: Path,
  negative: boolean,
  reached: (state: string) => void,
  field: BoundField = `limit`,
): Promise<void> {
  // Each accepted value gets its own held premise. Settling zero must not move
  // the remaining candidates to readiness. Negative held moves retain both
  // successful and failed settlement branches.
  for (const candidate of negative
    ? [undefined]
    : [0, -0, history.limit, -Number.MIN_VALUE, null]) {
    for (const rejectHeldMove of negative && path === `move-pending`
      ? [false, true]
      : [false])
      await runHistory(
        history,
        path,
        negative,
        reached,
        candidate,
        rejectHeldMove,
        field,
      )
  }
  if (!negative && path === `replay-pending`) {
    for (const replayEnd of [`failure`, `replacement`, `restart`] as const)
      await runHistory(
        history,
        path,
        false,
        reached,
        history.limit,
        false,
        field,
        replayEnd,
      )
    if (history.replayRecovery === `source-replay`)
      await runHistory(
        history,
        path,
        false,
        reached,
        null,
        false,
        field,
        `failure`,
        `source-replay`,
      )
    if (
      history.replayRecovery === `source-replay` &&
      history.replayFailureReentry
    )
      await runHistory(
        history,
        path,
        false,
        reached,
        field === `limit` ? history.limit + 3 : history.offset + 4,
        false,
        field,
        `failure`,
        `source-replay`,
        true,
      )
  }
}

export function registerLimitAdmissionOracle(options: {
  owns: ReadonlyArray<string>
}): void {
  describe(`PostgreSQL limit admission`, () => {
    const paths = [
      `builder`,
      `unstarted`,
      `ready`,
      `initial-pending`,
      `move-pending`,
      `replay-pending`,
    ] as const
    for (const field of [`limit`, `offset`] as const) {
      for (const path of paths) {
        for (const negative of [false, true]) {
          const property = `pagination.${field}-admission-${path}-${negative ? `negative` : `valid`}`
          const states = [
            negative ? `invalid` : `valid`,
            ...(path === `builder` ? [] : [`next-use`]),
            ...(path.endsWith(`pending`) ? [`held`] : []),
            ...(path.endsWith(`pending`) ? [`successful-settlement`] : []),
            ...(!negative && path === `replay-pending`
              ? [
                  `overlapping partial replay`,
                  `failure replay overlap`,
                  `replacement replay overlap`,
                  `restart replay overlap`,
                ]
              : []),
            ...(negative && path === `move-pending`
              ? [`failed-settlement`]
              : []),
          ]
          // Native campaigns preserve the first law. Keep the existing fidelity
          // wrapper as well: it distinguishes the original law AND checkpoint
          // and retains original/reduced traces and cleanup diagnostics. A fresh
          // instance belongs to each native Vitest test, including its shrinks.
          const fidelityByTest = new Map<
            string,
            ReturnType<typeof createOracleFailureFidelity<History>>
          >()
          oracleProperty({
            id: property,
            law: {
              statement: `Window bounds use PostgreSQL bigint conversion; invalid results reject synchronously without changing query construction, public windows, demand, rows or an admitted operation's outcome, and admitted results use canonical counts.`,
              authority: `The maintainer's 2026-12-01 PostgreSQL numeric-window decision and ARCHITECTURE.md, Atomic window publication.`,
              limits: `Six core admission paths for each numeric bound and original generated budgets with controlled on-demand acquisition settlement; broader numeric boundaries and null resets use the companion pagination receiving histories, not a real-provider timing claim.`,
            },
            owns: options.owns,
            histories: {
              arbitrary: historyArbitrary,
              runs: 20,
              fixedSeeds: [2291],
              states: [
                ...states,
                ...(!negative && path === `replay-pending`
                  ? [
                      `failed SQL null replay retains settled next use`,
                      `replay failure health callback requested window`,
                      `replay failure callback rejects window`,
                      `reentrant replay failure retains settled next use`,
                    ]
                  : []),
              ],
              constructed: [
                {
                  name: `admission and settlement cuts`,
                  enters: states,
                  build: (generated) => generated,
                },
                ...(!negative && path === `replay-pending`
                  ? [
                      {
                        name: `failed null reset followed by source replay`,
                        enters: [
                          `failed SQL null replay retains settled next use`,
                        ],
                        build: (generated: History): History => ({
                          ...generated,
                          replayRecovery: `source-replay`,
                        }),
                      },
                      {
                        name: `health callback move during failed replay`,
                        enters: [
                          `replay failure health callback requested window`,
                          `replay failure callback rejects window`,
                          `reentrant replay failure retains settled next use`,
                        ],
                        build: (generated: History): History => ({
                          ...generated,
                          replayRecovery: `source-replay`,
                          replayFailureReentry: true,
                        }),
                      },
                    ]
                  : []),
              ],
            },
            resolve: (history) => ({ history }),
            model: recordedAssertionJudgment,
            driver: (plan: { history: History }, observe) =>
              recordAssertionJudgment(property, plan, observe, async () => {
                const testName = expect.getState().currentTestName!
                let fidelity = fidelityByTest.get(testName)
                if (fidelity === undefined) {
                  fidelity = createOracleFailureFidelity<History>((history) =>
                    JSON.stringify(history),
                  )
                  fidelityByTest.set(testName, fidelity)
                }
                await fidelity.assert(() =>
                  fidelity.run(plan.history, () =>
                    judgeLimitHistory(
                      plan.history,
                      path,
                      negative,
                      (state) => observe(`reach`, state),
                      field,
                    ),
                  ),
                )
              }),
            check: forwardAssertionJudgment,
            // Shrinking a stalled operation retains the original diagnostic budget.
            timeout: 30000,
          })
        }
      }
    }

    // The previous explicit history has ranks outside the random grammar.
    // Retain it through the same model, driver and comparison rather than
    // widening that grammar to satisfy native fixed-history membership. Each
    // path and sign replays it under the law of its generated property.
    const fixedCases = paths.flatMap((path) =>
      [false, true].map((negative) => ({ path, negative })),
    )
    oracleProperty({
      id: `pagination.limit-admission-fixed`,
      law: {
        statement: `Window bounds use PostgreSQL bigint conversion; invalid results reject synchronously without changing query construction, public windows, demand, rows or an admitted operation's outcome, and admitted results use canonical counts.`,
        authority: `The maintainer's 2026-12-01 PostgreSQL numeric-window decision and ARCHITECTURE.md, Atomic window publication.`,
        limits: `The reported -2 history remains outside the random rank grammar on all six admission paths; numeric-boundary and nullable receiving histories run separately through this owner.`,
      },
      owns: options.owns,
      histories: fixedCases,
      label: ({ path, negative }) =>
        `${path} ${negative ? `rejects negatives` : `admits valid neighbors`} (fixed history)`,
      resolve: (history) => ({ history }),
      model: recordedAssertionJudgment,
      driver: (plan: { history: (typeof fixedCases)[number] }, observe) =>
        recordAssertionJudgment(
          `pagination.limit-admission-${plan.history.path}-${plan.history.negative ? `negative` : `valid`}`,
          plan,
          observe,
          () =>
            judgeLimitHistory(
              example,
              plan.history.path,
              plan.history.negative,
              () => {},
            ),
        ),
      check: forwardAssertionJudgment,
      timeout: 30000,
    })
    registerNumericWindowReceivers(options)
  })
  registerWindowAdmissionAdjuncts()
  registerWindowReentrancyAdjunct()
  registerWindowContextDeferralAdjunct()
  registerDeferredReplayOwnershipAdjunct()
}

/**
 * # Window admission by query shape and synchronous context
 *
 * ARCHITECTURE.md, Physical planning and work, gives a findOne its compiled
 * width (0 or 1), permits offset moves only with its own ordering, and gives
 * an inner window no authority over its enclosing query's window. Ordered
 * requests, continuation, and recovery rejects imperative reentry during an
 * ordered acquisition or graph publication. Atomic window publication keeps
 * an admitted operation and its public snapshot intact when another call is
 * rejected. These are existing laws; these adjuncts add receiving histories.
 *
 * The model below is a compatibility judgment on authored query shape,
 * requested bounds and synchronous context. It uses no builder or loader
 * classifications. A rejected request is the identity transformation on the
 * same public/demand observations as the sign-law owner above. Accepted
 * ordered windows use that owner's independent absolute-rank selection.
 * An unordered findOne is filtered to one candidate so its fixed-window law
 * does not invent an ordering among several unordered rows.
 */
type AdmissionShape =
  | `ordered-page`
  | `ordered-find-one`
  | `unordered-find-one`
  | `unordered-root`
  | `inner-from-window`
  | `inner-join-window`
type AdmissionPhase = `unstarted` | `ready` | `initial-pending`
type AdmissionContext = {
  shape: AdmissionShape
  compiled: 0 | 1
  phase: AdmissionPhase
}
type AdmissionOptions = { offset?: number; limit?: number }
type OptionTags = {
  offset: `omitted` | `zero` | `positive` | `negative`
  limit: `omitted` | `equal` | `other` | `more` | `negative`
}
type WindowAdmissionHistory = {
  context: AdmissionContext
  ranks: Array<number>
  distance: number
  moves: Array<OptionTags>
}
type AdmissionEvent = {
  type: `load` | `unload` | `abort`
  options: LoadSubsetOptions
}
type AdmissionFault = `admit` | `wrong-error` | `changed-demand`
type AdmissionErrorClass =
  | typeof RangeError
  | typeof SetWindowRequiresOrderByError
  | typeof SetWindowFindOneLimitError
  | typeof SetWindowReentrancyError

const admissionContexts: Array<AdmissionContext> = (
  [
    `ordered-page`,
    `ordered-find-one`,
    `unordered-find-one`,
    `unordered-root`,
    `inner-from-window`,
    `inner-join-window`,
  ] as const
).flatMap((shape) =>
  // An authored limit requires ordering (QueryBuilder.limit; live-query
  // guide). Only an ordered findOne can therefore compile explicit width0;
  // the unordered form has its implicit fixed width1.
  (shape === `ordered-find-one` ? ([0, 1] as const) : ([1] as const)).flatMap(
    (compiled) =>
      ([`unstarted`, `ready`] as const).map((phase) => ({
        shape,
        compiled,
        phase,
      })),
  ),
)
// A zero-width query may need no acquisition. Do not label that synchronous
// path as an actually held initial load. These three contexts do acquire.
admissionContexts.push(
  ...([`ordered-page`, `ordered-find-one`, `unordered-find-one`] as const).map(
    (shape) => ({
      shape,
      compiled: 1 as const,
      phase: `initial-pending` as const,
    }),
  ),
)
const admissionOptionTags = fc.record<OptionTags>({
  offset: fc.constantFrom(`omitted`, `zero`, `positive`, `negative`),
  limit: fc.constantFrom(`omitted`, `equal`, `other`, `more`, `negative`),
})
// The native runner reconstructs fixed/constructed histories and checks that
// the grammar can take them back. Constant objects require reference identity;
// primitive context indices plus this structural inverse admit all 17 contexts
// after cloning or JSON reconstruction without broadening the legal language.
const admissionContextArbitrary: fc.Arbitrary<AdmissionContext> = fc
  .constantFrom(...admissionContexts.map((_, index) => index))
  .map(
    (index) => ({ ...admissionContexts[index]! }),
    (value: unknown) => {
      if (
        typeof value !== `object` ||
        value === null ||
        Reflect.ownKeys(value).length !== 3 ||
        Reflect.ownKeys(value).some(
          (key) => key !== `shape` && key !== `compiled` && key !== `phase`,
        ) ||
        !(`shape` in value) ||
        !(`compiled` in value) ||
        !(`phase` in value)
      )
        throw new Error(`not an admission context`)
      const index = admissionContexts.findIndex(
        (context) =>
          context.shape === value.shape &&
          context.compiled === value.compiled &&
          context.phase === value.phase,
      )
      if (index < 0) throw new Error(`not a legal admission context`)
      return index
    },
  )
const windowAdmissionArbitrary: fc.Arbitrary<WindowAdmissionHistory> =
  fc.record(
    {
      context: admissionContextArbitrary,
      ranks: fc.array(fc.integer({ min: -8, max: 8 }), {
        minLength: 6,
        maxLength: 8,
      }),
      distance: fc.integer({ min: 1, max: 3 }),
      moves: fc.array(admissionOptionTags, { minLength: 0, maxLength: 4 }),
    },
    { noNullPrototype: true },
  )
const requiredAdmissionMoves: Array<OptionTags> = [
  { offset: `omitted`, limit: `omitted` },
  { offset: `omitted`, limit: `equal` },
  { offset: `omitted`, limit: `other` },
  { offset: `omitted`, limit: `more` },
  { offset: `omitted`, limit: `negative` },
  { offset: `zero`, limit: `omitted` },
  { offset: `positive`, limit: `omitted` },
  { offset: `negative`, limit: `omitted` },
  { offset: `positive`, limit: `equal` },
  { offset: `positive`, limit: `more` },
  { offset: `negative`, limit: `negative` },
]

function hasOwnAdmissionWindow(shape: AdmissionShape): boolean {
  return (
    shape === `ordered-page` ||
    shape === `ordered-find-one` ||
    shape === `unordered-find-one`
  )
}
function isFindOneAdmission(shape: AdmissionShape): boolean {
  return shape === `ordered-find-one` || shape === `unordered-find-one`
}
function admissionName(context: AdmissionContext): string {
  return `${context.shape} compiled ${context.compiled} ${context.phase}`
}
function admissionStates(context: AdmissionContext): Array<string> {
  const name = admissionName(context)
  return [
    `${name}: actual context`,
    `${name}: rejected call preserves public snapshot and demand`,
    ...(hasOwnAdmissionWindow(context.shape)
      ? [`${name}: accepted neighboring window`]
      : []),
    ...(context.phase === `initial-pending`
      ? [`${name}: admitted initial load fulfills`]
      : []),
    `${name}: later source update`,
  ]
}
function admissionOptions(
  history: WindowAdmissionHistory,
  tags: OptionTags,
): AdmissionOptions {
  const basis = isFindOneAdmission(history.context.shape)
    ? history.context.compiled
    : 2
  return {
    ...(tags.offset === `omitted`
      ? {}
      : {
          offset:
            tags.offset === `zero`
              ? 0
              : tags.offset === `positive`
                ? history.distance
                : -history.distance,
        }),
    ...(tags.limit === `omitted`
      ? {}
      : {
          limit:
            tags.limit === `equal`
              ? basis
              : tags.limit === `other`
                ? basis === 0
                  ? 1
                  : 0
                : tags.limit === `more`
                  ? basis + history.distance
                  : -history.distance,
        }),
  }
}

// Each violated compatibility constraint contributes its documented error.
// A singly invalid input has exactly one possible error class. Compound
// invalid inputs accept any applicable documented class; this oracle does
// not invent an error-precedence law for them.
function admissionErrors(
  context: AdmissionContext,
  options: AdmissionOptions,
  reentered = false,
): Array<AdmissionErrorClass> {
  if (reentered) return [SetWindowReentrancyError]
  const errors: Array<AdmissionErrorClass> = []
  if (!hasOwnAdmissionWindow(context.shape))
    errors.push(SetWindowRequiresOrderByError)
  if (
    context.shape === `unordered-find-one` &&
    options.offset !== undefined &&
    options.offset !== 0
  )
    errors.push(SetWindowRequiresOrderByError)
  if (
    isFindOneAdmission(context.shape) &&
    options.limit !== undefined &&
    options.limit !== context.compiled
  )
    errors.push(SetWindowFindOneLimitError)
  // OFFSET follows the same PostgreSQL count admission as LIMIT
  // (numericWindowExpectation in the pagination model).
  if (
    (options.limit !== undefined && !admitted(options.limit)) ||
    (options.offset !== undefined && !admitted(options.offset))
  )
    errors.push(RangeError)
  return errors
}
function demandObservations(events: ReadonlyArray<AdmissionEvent>) {
  // Copy scalar request fields now: an AbortSignal can change later, and a
  // retained reference would otherwise erase an illegal abort at admission.
  return events.map(({ type, options }) => ({
    type,
    limit: options.limit,
    offset: options.offset,
    refetch: options.refetch === true,
    cursor: options.cursor !== undefined,
    aborted: options.signal?.aborted === true,
  }))
}
function checkWindowAdmission<TState extends { demand: Array<unknown> }>(
  errors: ReadonlyArray<AdmissionErrorClass>,
  outcome: ReturnType<typeof attempt>,
  before: TState,
  after: TState,
  fault?: AdmissionFault,
): void {
  // Checker controls corrupt a recorded answer only. They do not change the
  // production driver, query shape, boundary or expected compatibility law.
  const actualOutcome =
    fault === `admit`
      ? { threw: false as const, result: true as const }
      : fault === `wrong-error`
        ? { threw: true as const, error: new Error(`wrong admission error`) }
        : outcome
  const actualAfter =
    fault === `changed-demand`
      ? { ...after, demand: [...after.demand, { type: `spurious load` }] }
      : after
  oracleAssertion(`window admission outcome`, () => {
    expect(actualOutcome.threw).toBe(errors.length > 0)
    if (actualOutcome.threw)
      expect(
        errors.some((ErrorClass) => actualOutcome.error instanceof ErrorClass),
      ).toBe(true)
  })
  if (errors.length > 0)
    oracleAssertion(`rejected window is identity`, () =>
      expect(actualAfter).toEqual(before),
    )
}

async function judgeWindowAdmissionHistory(
  history: WindowAdmissionHistory,
  reached: (state: string) => void,
  fault?: AdmissionFault,
): Promise<void> {
  const { context } = history
  let rows = history.ranks.map((rank, index) => ({ id: index + 1, rank }))
  const events: Array<AdmissionEvent> = []
  const pending: Array<ReturnType<typeof createDeferred<void>>> = []
  let hold = context.phase === `initial-pending`
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `off`,
    startSync: true,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.begin()
        for (const row of rows)
          operations.write({ type: `insert`, value: { ...row } })
        operations.commit()
        operations.markReady()
        return {
          loadSubset: (options) => {
            events.push({ type: `load`, options })
            options.signal?.addEventListener(
              `abort`,
              () => events.push({ type: `abort`, options }),
              { once: true },
            )
            if (!hold) return true
            const deferred = createDeferred<void>()
            pending.push(deferred)
            return deferred.promise
          },
          unloadSubset: (options) => {
            events.push({ type: `unload`, options })
          },
        }
      },
    },
  })
  const base = new Query().from({ row: source })
  const ordered = base
    .orderBy(({ row }) => row.rank)
    .orderBy(({ row }) => row.id)
  const page = ordered.limit(2).select(({ row }) => ({
    id: row.id,
    rank: row.rank,
  }))
  const inner = ordered.limit(3).select(({ row }) => ({
    id: row.id,
    rank: row.rank,
  }))
  const authored = (() => {
    switch (context.shape) {
      case `ordered-page`:
        return page
      case `ordered-find-one`:
        return (context.compiled === 0 ? ordered.limit(0) : ordered)
          .select(({ row }) => ({ id: row.id, rank: row.rank }))
          .findOne() as unknown as typeof page
      case `unordered-find-one`: {
        const singleton = base.where(({ row }) => eq(row.id, 1))
        return (context.compiled === 0 ? singleton.limit(0) : singleton)
          .select(({ row }) => ({ id: row.id, rank: row.rank }))
          .findOne() as unknown as typeof page
      }
      case `unordered-root`:
        return base.select(({ row }) => ({ id: row.id, rank: row.rank }))
      case `inner-from-window`:
        return new Query().from({ inner }).select(({ inner: row }) => ({
          id: row.id,
          rank: row.rank,
        })) as unknown as typeof page
      case `inner-join-window`:
        return base
          .join({ inner }, ({ row, inner: bounded }) => eq(row.id, bounded.id))
          .select(({ row }) => ({
            id: row.id,
            rank: row.rank,
          })) as unknown as typeof page
    }
  })()
  // The shared driver erases only type-level singleton/context differences:
  // every selected public row is exactly {id, rank}. The independent model
  // retains the authored shape and compiled width above.
  const live = createLiveQueryCollection({ query: authored })
  const authoredBounds = () => {
    const ir = getQueryIR(authored)
    return {
      offset: ir.offset,
      limit: ir.limit,
      singleResult: ir.singleResult,
      orderTerms: ir.orderBy?.length ?? 0,
    }
  }
  const publications: Array<Array<Row>> = []
  let unsubscribe = () => {}
  let outer = settlement(true)
  let chosen: Window | undefined = hasOwnAdmissionWindow(context.shape)
    ? {
        offset: 0,
        limit: isFindOneAdmission(context.shape) ? context.compiled : 2,
      }
    : undefined
  const publicRows = () =>
    Array.from(live.values(), ({ id, rank }) => ({ id, rank }))
  const observe = () => ({
    rows: publicRows(),
    // A window read may throw; the observation keeps that outcome as data.
    window: attempt(() => live.utils.getWindow()),
    status: live.status,
    error: live.utils.lastSubsetError,
    authored: authoredBounds(),
    demand: demandObservations(events),
    publications: publications.map((batch) => batch.map((row) => ({ ...row }))),
    outer: { ...outer.observation },
  })
  const expectedRows = () => {
    if (context.shape === `unordered-find-one`)
      return context.compiled === 0 ? [] : [{ ...rows[0]! }]
    if (chosen) return selected(rows, chosen)
    // The public join API defaults to LEFT (live-queries.md, Joins). The
    // subquery has unique keys and we select only the left row, so matched
    // and unmatched left rows each contribute once; its inner window does
    // not filter this enclosing query. A FROM subquery does select its rows.
    if (
      context.shape === `unordered-root` ||
      context.shape === `inner-join-window`
    )
      return rows
    return selected(rows, { offset: 0, limit: 3 })
  }
  const checkRows = () => {
    const actual = publicRows()
    const expected = expectedRows()
    oracleAssertion(`admitted query rows`, () =>
      expect(chosen ? actual : [...actual].sort((a, b) => a.id - b.id)).toEqual(
        chosen ? expected : [...expected].sort((a, b) => a.id - b.id),
      ),
    )
    // An unordered root has no window, so its model answer is undefined. A
    // read that throws is an observed wrong answer, not a crash of the driver.
    const window = attempt(() => live.utils.getWindow())
    oracleAssertion(`admitted query window`, () =>
      expect(window).toEqual({ threw: false, result: chosen }),
    )
  }
  const release = async () => {
    hold = false
    for (const deferred of pending) deferred.resolve()
    await flushMicrotasks()
  }
  let faultUsed = false
  await withHistoryCleanup(
    async () => {
      if (context.phase !== `unstarted`) {
        const subscription = live.subscribeChanges(() => {
          publications.push(publicRows())
        })
        unsubscribe = () => subscription.unsubscribe()
        outer = settlement(live.preload())
        if (!hold) await waitForSettlement(outer)
        await flushMicrotasks()
      }
      oracleAssertion(`actual admission context`, () => {
        expect(live.status).toBe(
          context.phase === `unstarted`
            ? `idle`
            : context.phase === `ready`
              ? `ready`
              : `loading`,
        )
        if (hold) {
          expect(pending.length).toBeGreaterThan(0)
          expect(outer.observation.value).toBe(`pending`)
        } else checkSettlement(outer)
      })
      reached(`${admissionName(context)}: actual context`)
      const moves = [...requiredAdmissionMoves, ...history.moves].map((tags) =>
        admissionOptions(history, tags),
      )
      const rejected = moves.filter(
        (options) => admissionErrors(context, options).length > 0,
      )
      const accepted = moves.filter(
        (options) => admissionErrors(context, options).length === 0,
      )
      // Rejections happen first, while the declared initial operation is
      // still held. Legal neighbors run only after that operation settles.
      for (const options of rejected) {
        const callerOwned = { ...options }
        const before = observe()
        const outcome = attempt(() => live.utils.setWindow(options))
        const after = observe()
        checkWindowAdmission(
          admissionErrors(context, options),
          outcome,
          before,
          after,
          !faultUsed ? fault : undefined,
        )
        faultUsed = true
        oracleAssertion(`rejection preserves caller options`, () =>
          expect(options).toEqual(callerOwned),
        )
        await flushMicrotasks()
        oracleAssertion(`rejection preserves next turn`, () =>
          expect(observe()).toEqual(before),
        )
      }
      reached(
        `${admissionName(context)}: rejected call preserves public snapshot and demand`,
      )
      await release()
      if (context.phase === `unstarted`) outer = settlement(live.preload())
      await waitForSettlement(outer)
      checkSettlement(outer)
      checkRows()
      if (context.phase === `initial-pending`)
        reached(`${admissionName(context)}: admitted initial load fulfills`)
      for (const options of accepted) {
        const before = observe()
        const outcome = attempt(() => live.utils.setWindow(options))
        checkWindowAdmission([], outcome, before, observe())
        if (outcome.threw) return
        chosen = {
          offset: options.offset ?? chosen!.offset,
          limit: options.limit ?? chosen!.limit,
        }
        const candidate = settlement(outcome.result)
        await waitForSettlement(candidate)
        checkSettlement(candidate)
        checkRows()
      }
      if (accepted.length > 0)
        reached(`${admissionName(context)}: accepted neighboring window`)
      // An omitted-limit move exposes corruption of private requested bounds;
      // the subsequent source update proves rejected admission left it usable.
      if (chosen) {
        const offset =
          context.shape === `unordered-find-one` ? 0 : history.distance
        const partialMove = settlement(live.utils.setWindow({ offset }))
        await waitForSettlement(partialMove)
        checkSettlement(partialMove)
        chosen = { ...chosen, offset }
      }
      rows = rows.map((row) =>
        row.id === 1 ? { ...row, rank: -20 - history.distance } : row,
      )
      sync.begin()
      sync.write({ type: `update`, value: { ...rows[0]! } })
      await sync.commit()
      await flushMicrotasks()
      checkRows()
      reached(`${admissionName(context)}: later source update`)
    },
    () => [
      release,
      unsubscribe,
      () => retireLiveQuery(live),
      () => source.cleanup(),
    ],
  )
}

function registerWindowAdmissionAdjuncts(): void {
  const property = `pagination.window-shape-admission`
  const constructions = admissionContexts.map((context) => ({
    name: admissionName(context),
    enters: admissionStates(context),
    build: (history: WindowAdmissionHistory): WindowAdmissionHistory => ({
      ...history,
      context: { ...context },
    }),
  }))
  const states = constructions.flatMap(({ enters }) => enters)
  const calibrationContext = admissionContexts.find(
    (context) =>
      context.shape === `ordered-find-one` &&
      context.compiled === 1 &&
      context.phase === `ready`,
  )!
  oracleProperty({
    id: property,
    law: {
      statement: `Window admission respects a query's own ordering and compiled singleton width; rejection changes neither its public snapshot, demand nor an admitted initial operation.`,
      authority: `ARCHITECTURE.md: Physical planning and work; Ordered requests, continuation, and recovery; Atomic window publication.`,
      limits: `Core Collection entry points with one numeric source, ordered findOne compiled0/1 and unordered findOne compiled1, an ordinary ordered/unordered root and from/join-only inner windows. Before start, ready and three actually held initial paths; no provider server, framework timing, source replay or error-precedence claim for compound invalid inputs.`,
    },
    owns: [
      'src/query/live/collection-config-builder.ts',
      'src/query/live-query-collection.ts',
      'src/collection/subscription.ts',
      'src/collection/ordered-snapshots.ts',
      'src/collection/sync.ts',
    ],
    histories: {
      arbitrary: windowAdmissionArbitrary,
      runs: 20,
      fixedSeeds: [20261130],
      states,
      constructed: constructions,
      bases: 3,
      fixed: [
        {
          name: `zero-width ordered findOne keeps its compiled width`,
          history: {
            context: { shape: `ordered-find-one`, compiled: 0, phase: `ready` },
            ranks: [0, 1, 2, 3, 4, 5],
            distance: 1,
            moves: [],
          },
        },
        {
          name: `unordered findOne keeps its fixed window before start`,
          history: {
            context: {
              shape: `unordered-find-one`,
              compiled: 1,
              phase: `unstarted`,
            },
            ranks: [5, 4, 3, 2, 1, 0],
            distance: 2,
            moves: [],
          },
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan: { history: WindowAdmissionHistory }, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        judgeWindowAdmissionHistory(plan.history, (state) =>
          observe(`reach`, state),
        ),
      ),
    check: (plan, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const missing = admissionStates(plan.history.context).find(
        (state) =>
          !observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` && value === state,
          ),
      )
      return missing
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `actual window admission context`,
            difference: `Missing ${missing}`,
          }
        : verdict
    },
    calibrations: [
      ...constructions.flatMap(({ name, enters }) =>
        enters.map((state) => ({
          name: `rejects missing ${state}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              ({ checkpoint, value }) =>
                checkpoint !== `reach` || value !== state,
            ),
        })),
      ),
      ...([`admit`, `wrong-error`, `changed-demand`] as const).map((fault) => ({
        name: `rejects ${fault} at the shared admission judgment`,
        history: { constructed: admissionName(calibrationContext) },
        law: property,
        driver: (
          plan: { history: WindowAdmissionHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(property, plan, observe, () =>
            judgeWindowAdmissionHistory(
              plan.history,
              (state) => observe(`reach`, state),
              fault,
            ),
          ),
      })),
    ],
    timeout: 60_000,
  })
}

// Native reentry is another input to the same compatibility/identity judgment.
// Its histories reach a source callback or public graph publication; neither a
// graph method nor a loader method is replaced to manufacture the boundary.
type ReentryBoundary =
  | `startup-first-request`
  | `startup-refinement-after-promise`
  | `move-request-after-write`
  | `public-change-callback`
type ReentryRow = Row & { revision: number }
type ReentryHistory = {
  boundary: ReentryBoundary
  ranks: Array<number>
  width: 1 | 2
  distance: number
}
const reentryBoundaries = [
  `startup-first-request`,
  `startup-refinement-after-promise`,
  `move-request-after-write`,
  `public-change-callback`,
] as const
const reentryArbitrary: fc.Arbitrary<ReentryHistory> = fc.record(
  {
    boundary: fc.constantFrom(...reentryBoundaries),
    ranks: fc.array(fc.integer({ min: -8, max: 8 }), {
      minLength: 6,
      maxLength: 8,
    }),
    width: fc.constantFrom(1 as const, 2 as const),
    distance: fc.integer({ min: 1, max: 2 }),
  },
  { noNullPrototype: true },
)
function reentryStates(boundary: ReentryBoundary): Array<string> {
  return [
    `${boundary}: actual synchronous context`,
    `${boundary}: rejected nested call preserves public snapshot and demand`,
    `${boundary}: admitted outer operation fulfills`,
    `${boundary}: later legal move`,
  ]
}

async function judgeWindowReentryHistory(
  history: ReentryHistory,
  reached: (state: string) => void,
  fault?: AdmissionFault,
): Promise<void> {
  const sentinelId = history.ranks.length + 1
  // A distinct final order value cannot be fetched by the initial boundary
  // tie, even when every generated rank ties. The larger move includes it,
  // so this construction actually enters a new provider callback.
  let truth: Array<ReentryRow> = [
    ...history.ranks.map((rank, index) => ({
      id: index + 1,
      rank,
      revision: 0,
    })),
    {
      id: sentinelId,
      rank: Math.max(...history.ranks) + 1,
      revision: 0,
    },
  ]
  const installed = new Map<number, ReentryRow>()
  const events: Array<AdmissionEvent> = []
  const publications: Array<Array<ReentryRow>> = []
  const firstAnswer = createDeferred<void>()
  let firstAnswerReleased = false
  let requests = 0
  let insideRequest = false
  let insideExplicitMove = false
  let insideSourceWrite = false
  let armed = history.boundary.startsWith(`startup`)
  let sync!: Parameters<SyncConfig<ReentryRow>[`sync`]>[0]
  let outer = settlement(true)
  const source = createCollection<ReentryRow>({
    getKey: (row) => row.id,
    syncMode: `on-demand`,
    autoIndex: `eager`,
    defaultIndexType: BTreeIndex,
    startSync: true,
    sync: {
      sync: (operations) => {
        sync = operations
        operations.markReady()
        return {
          loadSubset: (options) => {
            requests++
            events.push({ type: `load`, options })
            options.signal?.addEventListener(
              `abort`,
              () => events.push({ type: `abort`, options }),
              { once: true },
            )
            insideRequest = true
            try {
              if (
                armed &&
                ((history.boundary === `startup-first-request` &&
                  requests === 1) ||
                  (history.boundary === `startup-refinement-after-promise` &&
                    requests === 2))
              )
                recordNestedAttempt()
              // This is the existing provider fixture's actual request
              // interpretation, over the provider's independently sorted truth.
              const requested = rowsForLoadSubset(
                [...truth].sort((a, b) => a.rank - b.rank || a.id - b.id),
                options,
              )
              operations.begin()
              for (const row of requested) {
                const previous = installed.get(row.id)
                if (
                  previous?.rank === row.rank &&
                  previous.revision === row.revision
                )
                  continue
                operations.write({
                  type: previous ? `update` : `insert`,
                  value: { ...row },
                })
                installed.set(row.id, { ...row })
              }
              const receipt = operations.commit(options.signal)
              if (armed && history.boundary === `move-request-after-write`)
                recordNestedAttempt()
              if (
                history.boundary === `startup-refinement-after-promise` &&
                requests === 1
              )
                return receipt === true
                  ? firstAnswer.promise
                  : Promise.resolve(receipt).then(() => firstAnswer.promise)
              return receipt
            } finally {
              insideRequest = false
            }
          },
          unloadSubset: (options) => {
            events.push({ type: `unload`, options })
          },
        }
      },
    },
  })
  const authored = new Query()
    .from({ row: source })
    .orderBy(({ row }) => row.rank)
    .orderBy(({ row }) => row.id)
    .limit(history.width)
  const live = createLiveQueryCollection({ query: authored })
  const publicRows = () =>
    Array.from(live.values(), ({ id, rank, revision }) => ({
      id,
      rank,
      revision,
    }))
  const observe = () => {
    const ir = getQueryIR(authored)
    return {
      rows: publicRows(),
      window: live.utils.getWindow(),
      status: live.status,
      error: live.utils.lastSubsetError,
      authored: {
        offset: ir.offset,
        limit: ir.limit,
        singleResult: ir.singleResult,
      },
      demand: demandObservations(events),
      publications: publications.map((batch) =>
        batch.map((row) => ({ ...row })),
      ),
      outer: { ...outer.observation },
    }
  }
  type NestedRecord = {
    request: number
    insideRequest: boolean
    insideExplicitMove: boolean
    insideSourceWrite: boolean
    firstAnswerReleased: boolean
    before: ReturnType<typeof observe>
    outcome: ReturnType<typeof attempt>
    after: ReturnType<typeof observe>
    options: AdmissionOptions
    optionsAfter: AdmissionOptions
  }
  const nested: Array<NestedRecord> = []
  function recordNestedAttempt(): void {
    // A hostile missing guard must not turn a single attempt into recursion.
    // This recorder owns only its one authored nested call, not core reentry.
    armed = false
    const options = { offset: history.distance, limit: history.width + 1 }
    const context = {
      request: requests,
      insideRequest,
      insideExplicitMove,
      insideSourceWrite,
      firstAnswerReleased,
    }
    const before = observe()
    const outcome = attempt(() => live.utils.setWindow(options))
    nested.push({
      ...context,
      before,
      outcome,
      after: observe(),
      options: { offset: history.distance, limit: history.width + 1 },
      optionsAfter: { ...options },
    })
  }
  function checkNestedAdmission(): void {
    oracleAssertion(`actual native reentry context`, () => {
      expect(nested).toHaveLength(1)
      const record = nested[0]!
      if (history.boundary === `public-change-callback`) {
        expect(record.insideSourceWrite).toBe(true)
        expect(record.insideRequest).toBe(false)
        expect(record.insideExplicitMove).toBe(false)
      } else {
        expect(record.insideRequest).toBe(true)
        if (history.boundary === `startup-first-request`)
          expect(record.request).toBe(1)
        if (history.boundary === `startup-refinement-after-promise`) {
          expect(record.request).toBe(2)
          expect(record.firstAnswerReleased).toBe(true)
        }
        if (history.boundary === `move-request-after-write`)
          expect(record.insideExplicitMove).toBe(true)
      }
    })
    reached(`${history.boundary}: actual synchronous context`)
    const record = nested[0]!
    checkWindowAdmission(
      admissionErrors(
        { shape: `ordered-page`, compiled: 1, phase: `ready` },
        record.options,
        true,
      ),
      record.outcome,
      record.before,
      record.after,
      fault,
    )
    oracleAssertion(`nested admission preserves caller options`, () =>
      expect(record.optionsAfter).toEqual(record.options),
    )
    reached(
      `${history.boundary}: rejected nested call preserves public snapshot and demand`,
    )
  }
  let unsubscribe = () => {}
  const release = async () => {
    firstAnswerReleased = true
    firstAnswer.resolve()
    await flushMicrotasks()
  }
  let chosen: Window = { offset: 0, limit: history.width }
  await withHistoryCleanup(
    async () => {
      const subscription = live.subscribeChanges(() => {
        publications.push(publicRows())
        if (armed && history.boundary === `public-change-callback`)
          recordNestedAttempt()
      })
      unsubscribe = () => subscription.unsubscribe()
      outer = settlement(live.preload())
      if (history.boundary === `startup-refinement-after-promise`) {
        await flushMicrotasks()
        oracleAssertion(`actual earlier transport held`, () => {
          expect(requests).toBe(1)
          expect(outer.observation.value).toBe(`pending`)
          expect(nested).toHaveLength(0)
        })
        await release()
      }
      if (history.boundary.startsWith(`startup`)) checkNestedAdmission()
      await waitForSettlement(outer)
      checkSettlement(outer)
      if (history.boundary === `move-request-after-write`) {
        oracleAssertion(`larger move still needs its final source row`, () =>
          expect(installed.has(sentinelId)).toBe(false),
        )
        armed = true
        insideExplicitMove = true
        try {
          chosen = { offset: 0, limit: truth.length }
          outer = settlement(live.utils.setWindow(chosen))
        } finally {
          insideExplicitMove = false
        }
      } else if (history.boundary === `public-change-callback`) {
        armed = true
        insideSourceWrite = true
        try {
          const movedId = selected(truth, { offset: 0, limit: 1 })[0]!.id
          const moved = truth.find((row) => row.id === movedId)!
          // A projected value change preserves ordering. Moving a rank could
          // instead start an asynchronous prefix repair, whose publication is
          // legitimately later than this source commit's synchronous stack.
          const replacement = { ...moved, revision: moved.revision + 1 }
          truth = truth.map((row) => (row.id === moved.id ? replacement : row))
          installed.set(moved.id, replacement)
          sync.begin()
          sync.write({ type: `update`, value: { ...replacement } })
          outer = settlement(sync.commit())
        } finally {
          insideSourceWrite = false
        }
      }
      await flushMicrotasks()
      if (!history.boundary.startsWith(`startup`)) checkNestedAdmission()
      await waitForSettlement(outer)
      checkSettlement(outer)
      oracleAssertion(`outer operation after rejected reentry`, () => {
        expect(publicRows()).toEqual(selected(truth, chosen))
        expect(live.utils.getWindow()).toEqual(chosen)
      })
      reached(`${history.boundary}: admitted outer operation fulfills`)
      chosen = { offset: history.distance, limit: history.width + 1 }
      const legal = settlement(live.utils.setWindow(chosen))
      await waitForSettlement(legal)
      checkSettlement(legal)
      oracleAssertion(`legal move after rejected reentry`, () => {
        expect(publicRows()).toEqual(selected(truth, chosen))
        expect(live.utils.getWindow()).toEqual(chosen)
      })
      reached(`${history.boundary}: later legal move`)
    },
    () => [
      release,
      unsubscribe,
      () => retireLiveQuery(live),
      () => source.cleanup(),
    ],
  )
}

function registerWindowReentrancyAdjunct(): void {
  const property = `pagination.window-reentrancy-admission`
  const constructions = reentryBoundaries.map((boundary) => ({
    name: boundary,
    enters: reentryStates(boundary),
    build: (history: ReentryHistory): ReentryHistory => ({
      ...history,
      boundary,
    }),
  }))
  oracleProperty({
    id: property,
    law: {
      statement: `Imperative window reentry during synchronous ordered acquisition or graph publication rejects without changing the window, demand or admitted outer operation.`,
      authority: `ARCHITECTURE.md: Ordered requests, continuation, and recovery; Atomic window publication.`,
      limits: `One real indexed numeric source with generated ties and one distinct final row, startup acquisition1, refinement acquisition2 after a held Promise, an explicit move's source callback after its write, and a public graph callback from a projected non-ordering update. No substituted graph/loader method, framework scheduling, provider server, replay or cleanup product.`,
    },
    owns: [
      'src/query/live/collection-config-builder.ts',
      'src/query/live/collection-subscriber.ts',
      'src/query/live/ordered-source-loader.ts',
      'src/collection/subscription.ts',
      'src/collection/ordered-snapshots.ts',
    ],
    histories: {
      arbitrary: reentryArbitrary,
      runs: 20,
      fixedSeeds: [20261130],
      states: constructions.flatMap(({ enters }) => enters),
      constructed: constructions,
      bases: 3,
      fixed: [
        {
          name: `refinement after an earlier Promise rejects nested admission`,
          history: {
            boundary: `startup-refinement-after-promise`,
            ranks: [0, 1, 2, 3, 4, 5],
            width: 1,
            distance: 1,
          },
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan: { history: ReentryHistory }, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        judgeWindowReentryHistory(plan.history, (state) =>
          observe(`reach`, state),
        ),
      ),
    check: (plan, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const missing = reentryStates(plan.history.boundary).find(
        (state) =>
          !observations.some(
            ({ checkpoint, value }) =>
              checkpoint === `reach` && value === state,
          ),
      )
      return missing
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `actual native window reentry`,
            difference: `Missing ${missing}`,
          }
        : verdict
    },
    calibrations: [
      ...constructions.flatMap(({ name, enters }) =>
        enters.map((state) => ({
          name: `rejects missing ${state}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              ({ checkpoint, value }) =>
                checkpoint !== `reach` || value !== state,
            ),
        })),
      ),
      ...([`admit`, `wrong-error`, `changed-demand`] as const).map((fault) => ({
        name: `rejects ${fault} at the shared nested admission judgment`,
        history: { constructed: `public-change-callback` },
        law: property,
        driver: (
          plan: { history: ReentryHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(property, plan, observe, () =>
            judgeWindowReentryHistory(
              plan.history,
              (state) => observe(`reach`, state),
              fault,
            ),
          ),
      })),
    ],
    timeout: 60_000,
  })
}

/**
 * # Window operations admitted from a different scheduling context
 *
 * Atomic window publication owes the chosen full window at fulfillment, not
 * merely at a later graph drain. Partial calls inherit active requested bounds.
 * Cleanup rejects a still-pending operation; an already completed operation is
 * not canceled retroactively. These histories reuse selected(), the sign-law
 * owner's independent full-sort window, and its settlement/checkpoint adapter.
 * They add actual foreign Collection callbacks and actual transaction scopes.
 * No scheduler, graph, Subscription or provider method is replaced.
 */
const windowContextKinds = [
  `foreign-partial-ready`,
  `foreign-partial-held`,
  `foreign-cleanup-ready`,
  `foreign-cleanup-held`,
  `transaction-ready`,
  `transaction-held`,
  `foreign-projection-failure`,
  `unstarted-foreign`,
] as const

type WindowContextHistory = {
  kind: (typeof windowContextKinds)[number]
  indexed: boolean
  base: number
  step: number
  width: number
  distance: number
}
const windowContextArbitrary = fc.record<WindowContextHistory>(
  {
    kind: fc.constantFrom(...windowContextKinds),
    indexed: fc.boolean(),
    base: fc.integer({ min: -20, max: 20 }),
    step: fc.integer({ min: 1, max: 4 }),
    width: fc.integer({ min: 1, max: 2 }),
    distance: fc.integer({ min: 1, max: 2 }),
  },
  { noNullPrototype: true },
)
function windowContextStates(
  history: Pick<WindowContextHistory, `kind` | `indexed`>,
) {
  const route = `${history.kind} ${history.indexed ? `indexed` : `unindexed`}`
  return [
    `${route}: actual native entry`,
    `${route}: operation outcome and public window`,
    `${route}: legal next use`,
    ...(history.kind === `foreign-projection-failure`
      ? [`${route}: failed operation resource checkpoint before cleanup`]
      : []),
  ]
}

type ContextOutcome = ReturnType<typeof settlement> & {
  options: AdmissionOptions
  returned: `true` | `promise` | `throw` | `invalid`
  invalidAnswer?: { type: string; value: unknown }
  snapshot?: { rows: Array<Row>; window: Window | undefined; status: string }
}

// The public return channel is an observation. Admit unknown runtime answers
// before using their Promise protocol, so an invalid return cannot become a
// recorder TypeError mislabeled as a synchronous throw from setWindow.
function observeContextWindowAnswer(
  outcome: ContextOutcome,
  answer: unknown,
  fulfilled: () => void,
  rejected: (error: unknown) => void,
): void {
  if (answer === true) {
    outcome.returned = `true`
    fulfilled()
  } else if (
    answer !== null &&
    (typeof answer === `object` || typeof answer === `function`) &&
    `then` in answer &&
    typeof answer.then === `function`
  ) {
    outcome.returned = `promise`
    outcome.done = Promise.resolve(answer as PromiseLike<void>).then(
      fulfilled,
      rejected,
    )
  } else {
    outcome.returned = `invalid`
    outcome.invalidAnswer = { type: typeof answer, value: answer }
    // A cleanup sentinel, not a public rejected Promise: there is no returned
    // operation to await. The public-return comparison rejects this channel.
    outcome.observation.value = `rejected`
  }
}

function checkContextPublicReturnTypes(
  calls: ReadonlyArray<ContextOutcome>,
  corrupt = false,
): void {
  for (const [index, captured] of calls.entries()) {
    // Corrupt only this observation. The real returned Promise is already
    // observed, and cleanup still owns it if this calibration rejects early.
    const actual =
      corrupt && index === 0
        ? {
            ...captured,
            returned: `invalid` as const,
            invalidAnswer: { type: `undefined`, value: undefined },
          }
        : captured
    oracleAssertion(`window public return type`, () => {
      expect(
        actual,
        `setWindow must return true or a thenable, or itself throw`,
      ).not.toMatchObject({ returned: `invalid` })
    })
  }
}

async function judgeWindowContextHistory(
  history: WindowContextHistory,
  reached: (state: string) => void,
  observe: (checkpoint: string, value: unknown) => void,
  fault?:
    | `stale-fulfillment`
    | `wrong-projection-error`
    | `outstanding-operation`
    | `invalid-public-return`,
): Promise<void> {
  // Strict ranks make a newly wider native ordinary acquisition necessary;
  // tie overfetch cannot accidentally satisfy the held-participant premise.
  const truth = Array.from({ length: 8 }, (_, index) => ({
    id: index + 1,
    rank: history.base + index * history.step,
  }))
  const initial: Window = { offset: 0, limit: history.width }
  const bWindow: Window = {
    offset: history.distance,
    limit: history.width + 1,
  }
  const cWindow: Window = { ...bWindow, limit: history.width + 2 }
  const held = history.kind.endsWith(`-held`)
  const projectionCase = history.kind === `foreign-projection-failure`
  const unstarted = history.kind === `unstarted-foreign`
  const partial = history.kind.startsWith(`foreign-partial`)
  const cleanupCase = history.kind.startsWith(`foreign-cleanup`)
  const transactionCase = history.kind.startsWith(`transaction`)
  const onDemand = held || projectionCase
  const projectionError = new Error(`authored queued projection failed`)
  let projectionArmed = false
  let projectionThrows = 0
  const projectionTarget = selected(truth, bWindow).at(-1)!.id
  let holdLoads = false
  const installed = new Set<number>()
  const loadEvents: Array<{
    gate: ReturnType<typeof createDeferred<void>>
    applied: boolean
    aborted: () => boolean
  }> = []
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    syncMode: onDemand ? `on-demand` : `eager`,
    startSync: true,
    autoIndex: `off`,
    sync: {
      sync: (operations) => {
        if (!onDemand) {
          operations.begin()
          for (const row of truth) {
            operations.write({ type: `insert`, value: { ...row } })
            installed.add(row.id)
          }
          operations.commit()
        }
        operations.markReady()
        return {
          loadSubset: (options) => {
            operations.begin()
            for (const row of rowsForLoadSubset(truth, options)) {
              if (installed.has(row.id)) continue
              operations.write({ type: `insert`, value: { ...row } })
              installed.add(row.id)
            }
            const receipt = operations.commit(options.signal)
            if (!holdLoads) return receipt
            const entry = {
              gate: createDeferred<void>(),
              applied: receipt === true,
              aborted: () => options.signal?.aborted === true,
            }
            loadEvents.push(entry)
            return Promise.resolve(receipt).then(() => {
              entry.applied = true
              return entry.gate.promise
            })
          },
        }
      },
    },
  })
  if (history.indexed)
    source.createIndex((row) => row.rank, { indexType: BTreeIndex })
  const query = new Query()
    .from({ row: source })
    .orderBy(({ row }) => row.rank)
    .limit(initial.limit)
    .fn.select(({ row }) => {
      if (projectionArmed && row.id === projectionTarget) {
        projectionArmed = false
        projectionThrows++
        throw projectionError
      }
      return { id: row.id, rank: row.rank }
    })
  const live = createLiveQueryCollection({ query })
  const snapshot = () => ({
    rows: Array.from(live.values(), ({ id, rank }) => ({ id, rank })),
    window: live.utils.getWindow(),
    status: live.status,
  })
  const calls: Array<ContextOutcome> = []
  const publishedWindows: Array<Window | undefined> = []
  const call = (options: AdmissionOptions): ContextOutcome => {
    const outcome: ContextOutcome = {
      options: { ...options },
      receipt: `promise`,
      returned: `promise`,
      observation: { value: `pending` },
      done: Promise.resolve(),
    }
    const fulfilled = () => {
      outcome.observation.value = `fulfilled`
      outcome.snapshot = snapshot()
      observe(`context window fulfillment`, {
        options: outcome.options,
        returned: outcome.returned,
        snapshot: outcome.snapshot,
      })
    }
    const rejected = (error: unknown) => {
      outcome.observation.value = `rejected`
      outcome.observation.error = error
      observe(`context window rejection`, {
        options: outcome.options,
        returned: outcome.returned,
        name: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    calls.push(outcome)
    let result: { answer: unknown } | { error: unknown }
    try {
      result = { answer: live.utils.setWindow(options) }
    } catch (error) {
      result = { error }
    }
    if (`error` in result) {
      outcome.returned = `throw`
      rejected(result.error)
    } else
      observeContextWindowAnswer(outcome, result.answer, fulfilled, rejected)
    observe(`context literal window call`, {
      options: outcome.options,
      returned: outcome.returned,
      invalidAnswer: outcome.invalidAnswer,
    })
    return outcome
  }
  const checkFulfillment = (outcome: ContextOutcome, chosen: Window) => {
    checkContextPublicReturnTypes([outcome])
    checkSettlement(outcome)
    const actual =
      fault === `stale-fulfillment` && outcome.snapshot
        ? {
            ...outcome.snapshot,
            rows: selected(truth, initial),
            window: initial,
          }
        : outcome.snapshot
    oracleAssertion(
      `context window fulfillment matches chosen public window`,
      () => {
        expect(actual?.rows).toEqual(selected(truth, chosen))
        expect(actual?.window).toEqual(chosen)
      },
    )
  }
  const checkCurrent = (chosen: Window) =>
    oracleAssertion(`context current public window`, () => {
      expect(snapshot().rows).toEqual(selected(truth, chosen))
      expect(snapshot().window).toEqual(chosen)
      expect(live.status).toBe(`ready`)
    })
  const release = () => {
    holdLoads = false
    for (const entry of loadEvents) entry.gate.resolve()
  }
  let stopLive = () => {}
  let stopForeign = () => {}
  let closeTransaction = () => {}
  let closeForeign: () => void | Promise<void> = () => {}
  let cleanupPromise: Promise<void> | undefined
  let initialPreload: ReturnType<typeof live.preload> | undefined
  let stopOperationObservation = () => {}
  // Model alignment: this is a representation of operation trackers, not
  // source acquisitions or window leases. One real begin handle opens one
  // tracker. In the current sync manager, before cleanup, it retires only
  // through cancel or through true/settled wait. Promise settlement while
  // waiting=false cannot retire it. The observer forwards every real call and
  // preserves wait's exact true/Promise identity. It reads no private Set.
  // If the manager gains automatic retirement, update this recorder's mapping;
  // the model's zero orphan trackers after the caller's failure stays the same.
  const operationTrackers = new Set<object>()
  const operationEvents: Array<string> = []
  let begunOperationTrackers = 0
  await withHistoryCleanup(
    async () => {
      if (!unstarted) {
        // The publication recorder keeps each window the public Collection
        // exposed, so a superseded request that applies mid-turn is visible.
        const subscription = live.subscribeChanges(() =>
          publishedWindows.push(live.utils.getWindow()),
        )
        stopLive = () => subscription.unsubscribe()
        await live.preload()
        checkCurrent(initial)
      } else {
        oracleAssertion(`context unstarted entry has no query sync run`, () => {
          expect(live.status).toBe(`idle`)
          expect(snapshot().rows).toEqual([])
          expect(snapshot().window).toEqual(initial)
        })
      }
      let w1: ContextOutcome | undefined
      if (held) {
        holdLoads = true
        w1 = call({ offset: 0, limit: history.width + 1 })
        await flushMicrotasks()
        checkContextPublicReturnTypes(calls)
        oracleAssertion(
          `context actual applied ordinary participant is held`,
          () => {
            expect(
              loadEvents.some((entry) => entry.applied && !entry.aborted()),
            ).toBe(true)
            expect(w1!.observation.value).toBe(`pending`)
            expect(snapshot().rows).toEqual(selected(truth, initial))
            expect(snapshot().window).toEqual(initial)
          },
        )
      }
      if (projectionCase) {
        oracleAssertion(`context projection target is not yet acquired`, () =>
          expect(source.has(projectionTarget)).toBe(false),
        )
        projectionArmed = true
        const manager = live._sync
        const originalBegin = manager.beginLoadSubsetOperation
        let observingOperations = true
        manager.beginLoadSubsetOperation = () => {
          const handle = originalBegin.call(manager)
          const tracker = {}
          begunOperationTrackers++
          operationTrackers.add(tracker)
          operationEvents.push(`begin`)
          const close = (reason: string) => {
            operationEvents.push(reason)
            operationTrackers.delete(tracker)
          }
          return {
            wait: () => {
              const answer = handle.wait()
              operationEvents.push(`wait`)
              if (answer === true) close(`wait true`)
              else
                void answer.then(
                  () => close(`wait fulfilled`),
                  () => close(`wait rejected`),
                )
              return answer
            },
            cancel: () => {
              handle.cancel()
              close(`cancel`)
            },
          }
        }
        stopOperationObservation = () => {
          if (!observingOperations) return
          observingOperations = false
          manager.beginLoadSubsetOperation = originalBegin
        }
      }
      let b!: ContextOutcome
      let c: ContextOutcome | undefined
      const entryPending = { atC: false, atCleanup: false }
      const entry = {
        calls: 0,
        insideCallback: false,
        publication: false,
        transaction: false,
        receiptWasLiteral: false,
      }
      const invoke = () => {
        entry.calls++
        entry.publication = getActivePublicationContext() !== undefined
        entry.transaction = getActiveTransaction() !== undefined
        b = call(bWindow)
        if (partial) {
          entryPending.atC = b.observation.value === `pending`
          c = call({ limit: cWindow.limit })
        } else if (cleanupCase) {
          entryPending.atCleanup = b.observation.value === `pending`
          cleanupPromise = live.cleanup()
        } else if (unstarted) {
          // Starting this future initial sync run is valid next use. It is
          // not cleanup of a ready operation's captured sync run.
          initialPreload = live.preload()
        }
      }
      let foreignError: unknown
      if (transactionCase) {
        const tx = createTransaction({
          autoCommit: false,
          mutationFn: async () => {},
        })
        closeTransaction = () => {
          if (tx.state === `pending`) tx.rollback()
        }
        tx.mutate(() => {
          entry.insideCallback = true
          try {
            invoke()
          } finally {
            entry.insideCallback = false
          }
        })
      } else {
        let foreignSync!: Parameters<SyncConfig<{ id: number }>[`sync`]>[0]
        const foreign = createCollection<{ id: number }>({
          getKey: (row) => row.id,
          syncMode: `eager`,
          startSync: true,
          sync: {
            sync: (operations) => {
              foreignSync = operations
              operations.markReady()
            },
          },
        })
        closeForeign = () => foreign.cleanup()
        let insideCommit = false
        const subscription = foreign.subscribeChanges(
          () => {
            entry.insideCallback = insideCommit
            invoke()
          },
          { includeInitialState: false },
        )
        stopForeign = () => subscription.unsubscribe()
        foreignSync.begin()
        foreignSync.write({ type: `insert`, value: { id: 1 } })
        insideCommit = true
        try {
          const receipt = foreignSync.commit()
          entry.receiptWasLiteral = receipt === true
          await receipt
        } catch (error) {
          foreignError = error
        } finally {
          insideCommit = false
        }
      }
      observe(`context native entry`, {
        ...entry,
        kind: history.kind,
        indexed: history.indexed,
      })
      oracleAssertion(`context actual native callback or transaction`, () => {
        expect(entry.calls).toBe(1)
        // entry.insideCallback is retained for foreign commits. For transaction
        // entry the callback's own active transaction is the actual witness.
        if (transactionCase) expect(entry.transaction).toBe(true)
        else {
          expect(entry.insideCallback).toBe(true)
          expect(entry.publication).toBe(true)
          if (!projectionCase) expect(entry.receiptWasLiteral).toBe(true)
        }
      })
      reached(windowContextStates(history)[0]!)
      checkContextPublicReturnTypes(calls, fault === `invalid-public-return`)
      if (held)
        oracleAssertion(
          `context held participant forces pending operation`,
          () => {
            expect(
              partial
                ? entryPending.atC
                : cleanupCase
                  ? entryPending.atCleanup
                  : b.observation.value === `pending`,
            ).toBe(true)
          },
        )
      if (cleanupCase) {
        await cleanupPromise
        await waitForSettlement(b)
        if (entryPending.atCleanup) {
          oracleAssertion(`context pending window aborts on cleanup`, () => {
            expect(b.observation.value).toBe(`rejected`)
            expect(b.observation.error).toBeInstanceOf(
              LoadSubsetOperationAbortedError,
            )
            expect(b.snapshot).toBeUndefined()
          })
        } else checkFulfillment(b, bWindow)
        reached(windowContextStates(history)[1]!)
        release()
        await live.preload()
        await flushMicrotasks()
        checkCurrent(initial)
        if (entryPending.atCleanup)
          oracleAssertion(
            `context retired window never revives after restart`,
            () => expect(b.observation.value).toBe(`rejected`),
          )
      } else if (projectionCase) {
        release()
        await waitForSettlement(b)
        oracleAssertion(
          `context queued projection retains original error`,
          () => {
            expect(projectionThrows).toBe(1)
            expect(b.observation.value).toBe(`rejected`)
            expect(
              fault === `wrong-projection-error`
                ? new Error(`wrong error`)
                : b.observation.error,
            ).toBe(projectionError)
            expect(snapshot().rows).toEqual(selected(truth, initial))
            expect(snapshot().window).toEqual(initial)
            expect(live.status).toBe(`crashed`)
            if (foreignError !== undefined)
              expect(foreignError).toBe(projectionError)
          },
        )
        reached(windowContextStates(history)[1]!)
        const resourceObservation = {
          begun: begunOperationTrackers,
          outstanding:
            fault === `outstanding-operation`
              ? Math.max(1, operationTrackers.size)
              : operationTrackers.size,
          events: [...operationEvents],
        }
        observe(`context failed operation resources`, resourceObservation)
        // The public verdict above has already observed B's rejection with
        // its genuine error. This component-resource checkpoint precedes
        // cleanup, which would otherwise hide the discarded tracker.
        oracleAssertion(`context operation observer captured B handle`, () => {
          expect(resourceObservation.begun).toBe(1)
        })
        reached(windowContextStates(history)[3]!)
        oracleAssertion(`context failed operation retains no tracker`, () => {
          expect(resourceObservation.outstanding).toBe(0)
        })
        stopOperationObservation()
        await live.cleanup()
        projectionArmed = false
        await live.preload()
        await flushMicrotasks()
        checkCurrent(initial)
      } else {
        release()
        if (initialPreload) await initialPreload
        await waitForSettlement(b)
        if (c) await waitForSettlement(c)
        if (unstarted) {
          checkSettlement(b)
          // Pre-start window configuration owes bounds, not ready row visibility.
          oracleAssertion(
            `context pre-start bounds survive initial sync start`,
            () => expect(b.snapshot?.window).toEqual(bWindow),
          )
        } else checkFulfillment(b, c && entryPending.atC ? cWindow : bWindow)
        if (c) checkFulfillment(c, cWindow)
        checkCurrent(c ? cWindow : bWindow)
        // B was superseded before any graph work ran for it. ARCHITECTURE.md
        // accepts a window only for its operation generation, so B's bounds
        // never reach the public Collection once C is issued.
        if (partial)
          oracleAssertion(`context superseded window never publishes`, () => {
            expect(publishedWindows).not.toContainEqual(bWindow)
          })
        reached(windowContextStates(history)[1]!)
      }
      const next: Window = { offset: 0, limit: history.width + 1 }
      const later = call(next)
      await waitForSettlement(later)
      checkFulfillment(later, next)
      checkCurrent(next)
      reached(windowContextStates(history)[2]!)
    },
    () => [
      release,
      closeTransaction,
      stopForeign,
      stopLive,
      stopOperationObservation,
      closeForeign,
      () => retireLiveQuery(live),
      () => source.cleanup(),
    ],
  )
}

function registerWindowContextDeferralAdjunct(): void {
  const axes = windowContextKinds.flatMap((kind) =>
    [false, true].map((indexed) => ({ kind, indexed })),
  )
  const constructions = axes.map((axis) => ({
    name: `${axis.kind} ${axis.indexed ? `indexed` : `unindexed`}`,
    enters: windowContextStates(axis),
    build: (drawn: WindowContextHistory): WindowContextHistory => ({
      ...drawn,
      ...axis,
    }),
  }))
  const property = `pagination.window-context-deferral`
  oracleProperty({
    id: property,
    law: {
      statement: `A window admitted in an unrelated publication or transaction fulfills only with its chosen complete public window; a superseded window never publishes its bounds, pending supersession inherits active bounds, and cleanup aborts retired work. A rejected operation leaves no orphan operation tracker.`,
      authority: `ARCHITECTURE.md: Atomic window publication, Coherent publication, graph failure and cleanup laws; the Query builder row of the loading handoffs table (accepts a window only for its operation generation); normative law13 Space (state scales with current retained and active work), applied here to discarded operation tracking.`,
      limits: `One numeric ordered root with eight strict ranks. The superseded-window check observes publications: for an indexed source the scheduler coalesces a superseded window's application before publication, so only the unindexed kinds can expose it, and the indexed kinds record no public difference. Real eager ready/no-acquisition controls, actual applied held ordinary acquisitions for forced supersession/cleanup, pre-start configuration followed immediately by initial preload, and one native fn.select error through a newly acquired row. The projection-failure resource observation maps real sync-manager begin/wait/cancel handles to their current tracker lifetime before cleanup; it is a component-resource count, not a whole-heap claim or a required cancellation tactic. No source replay, provider server, joined source, framework host or async transaction callback. Driver waits are bounded microtask yields (10,000 turns); timer-based adapters are outside them.`,
    },
    owns: [
      'src/query/live/collection-config-builder.ts',
      'src/query/live/collection-subscriber.ts',
      'src/query/live/graph-scheduler.ts',
      'src/scheduler.ts',
      'src/transactions.ts',
      'src/collection/sync.ts',
    ],
    histories: {
      arbitrary: windowContextArbitrary,
      runs: 20,
      fixedSeeds: [20261130],
      states: constructions.flatMap(({ enters }) => enters),
      constructed: constructions,
      bases: 3,
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan: { history: WindowContextHistory }, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        judgeWindowContextHistory(
          plan.history,
          (state) => observe(`reach`, state),
          observe,
        ),
      ),
    check: (plan, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const missing = windowContextStates(plan.history).find(
        (state) =>
          !observations.some(
            (o) => o.checkpoint === `reach` && o.value === state,
          ),
      )
      return missing
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `actual window scheduling context`,
            difference: `Missing ${missing}`,
          }
        : verdict
    },
    calibrations: [
      ...constructions.flatMap(({ name, enters }) =>
        enters.map((state) => ({
          name: `rejects missing ${state}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              (o) => o.checkpoint !== `reach` || o.value !== state,
            ),
        })),
      ),
      ...(
        [
          [`stale-fulfillment`, `foreign-partial-ready indexed`],
          [`wrong-projection-error`, `foreign-projection-failure indexed`],
          [`outstanding-operation`, `foreign-projection-failure indexed`],
          [`invalid-public-return`, `foreign-partial-ready indexed`],
        ] as const
      ).map(([fault, name]) => ({
        name: `rejects ${fault} through the shared context judgment`,
        history: { constructed: name },
        law: property,
        driver: (
          plan: { history: WindowContextHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(property, plan, observe, () =>
            judgeWindowContextHistory(
              plan.history,
              (state) => observe(`reach`, state),
              observe,
              fault,
            ),
          ),
      })),
    ],
    timeout: 60_000,
  })
}

/**
 * # Deferred requested bounds across independent source replays
 *
 * Atomic window publication gives a pending request its normalized bounds;
 * an older operation's rejection cannot replace them. A failed replay rejects
 * a deferred move without advancing its settled window. Once no move is active,
 * the next partial move inherits settled bounds. These histories keep the
 * existing selected() full-sort model and settlement judgment. For error
 * histories, the joined source has one marker per root, preserving that
 * model. The reload kind uses an independent inline include instead:
 * its demand supplies peer replay without holding the root ordered chain.
 * The retire kind keeps the same inline include and root replay, but replaces
 * the peer reload with a same-run peer truncate. Last-demand retirement then
 * discards that replay with no sync-run change, so B applies its own bounds
 * (ARCHITECTURE.md, Atomic window publication) instead of rejecting.
 * The shared row observation projects id/rank and judges no include value.
 *
 * A root truncate would abort A's root acquisition. It cannot supply the first
 * overlap below. Truncating the distinct marker Collection holds B without
 * aborting A, so A can genuinely reject before partial C is admitted. The second
 * history first applies and holds root replay work, then fails the marker
 * replay. The failed marker acquisition must remain current through B's verdict;
 * starting root replay after that failure could replace its joined demand.
 *
 * The reload history retains the same selected() model. B starts behind root
 * replay R1. A distinct peer reload starts R2 in a new source sync run. After
 * R1 succeeds, deleting every root row retires every include demand and
 * discards R2's pending completion. A newer same-run truncate would only
 * replace acquisition attempts and would NOT discard that pending completion.
 * Adapter sync-entry counts, exact unload callbacks and cancellation signals
 * witness the retirement without reading production generation fields. Root
 * Subscription status must become ready while R2 and B still wait, before the
 * deletes. Source truth is then restored in the same sync runs; a later partial
 * C inherits settled bounds. Empty root transport gates alone prove none of
 * these replay completion or demand retirement premises.
 *
 * Three further histories separate rollback clocks. A peer replay that fails
 * AFTER deferred B admission must release B's requested offset. A real health
 * callback can start a replacement peer replay and full C before older B's
 * rejection catch runs; B cannot replace C's bounds, and partial D admitted
 * while C still waits inherits C. An ordinary A started outside publication
 * or transaction context has its own asynchronous rollback: after its actual
 * root failure, partial B inherits the settled offset and authoritatively
 * retries the source. All use the same full-sort and Error judgments above.
 */
const deferredReplayKinds = [
  `older-root-rejection`,
  `failed-peer-recovery`,
  `reload-peer-discard`,
  `retire-peer-discard`,
  `deferred-peer-failure-rollback`,
  `stale-deferred-failure-successor`,
  `ordinary-root-failure-rollback`,
] as const

type DeferredReplayHistory = Omit<WindowContextHistory, `kind`> & {
  kind: (typeof deferredReplayKinds)[number]
}
const deferredReplayArbitrary = fc.record<DeferredReplayHistory>(
  {
    kind: fc.constantFrom(...deferredReplayKinds),
    indexed: fc.boolean(),
    base: fc.integer({ min: -20, max: 20 }),
    step: fc.integer({ min: 1, max: 4 }),
    width: fc.integer({ min: 1, max: 2 }),
    distance: fc.integer({ min: 1, max: 2 }),
  },
  { noNullPrototype: true },
)
function deferredReplayStates(
  history: Pick<DeferredReplayHistory, `kind` | `indexed`>,
) {
  const route = `${history.kind} ${history.indexed ? `indexed` : `unindexed`}`
  if (history.kind === `deferred-peer-failure-rollback`)
    return [
      `${route}: peer replay holds B after admission`,
      `${route}: actual peer failure rejects B`,
      `${route}: authoritative peer replacement succeeds`,
      `${route}: partial C inherits settled offset`,
      `${route}: legal next use`,
    ]
  if (history.kind === `stale-deferred-failure-successor`)
    return [
      `${route}: B waits for the first peer replay`,
      `${route}: native health callback admits full C`,
      `${route}: B rejects while C and replacement replay remain held`,
      `${route}: partial D is admitted before replacement release`,
      `${route}: C and D publish D's chosen window`,
      `${route}: legal next use`,
    ]
  if (history.kind === `ordinary-root-failure-rollback`)
    return [
      `${route}: ordinary A starts outside a scheduling context`,
      `${route}: applied ordinary A rejects without publication`,
      `${route}: partial B starts authoritative full-source retry`,
      `${route}: B inherits settled offset and publishes`,
      `${route}: legal next use`,
    ]
  if (history.kind === `retire-peer-discard`)
    return [
      `${route}: root replay holds B at admission`,
      `${route}: same-run peer truncate replay holds B`,
      `${route}: root replay ends while peer replay holds B`,
      `${route}: last peer demand retires without a new sync run`,
      `${route}: B applies after its waited peer replay is discarded`,
      `${route}: partial successor inherits applied bounds`,
      `${route}: legal next use`,
    ]
  if (history.kind === `reload-peer-discard`)
    return [
      `${route}: root replay held at B admission`,
      `${route}: peer reload starts a new sync run`,
      `${route}: root replay ends while new peer replay holds B`,
      `${route}: last peer demand retires without a new acquisition`,
      `${route}: B rejects when waited peer replay has no demand`,
      `${route}: partial successor inherits settled bounds`,
      `${route}: legal next use`,
    ]
  return [
    `${route}: independent replay acquisition held`,
    `${route}: B remains pending behind replay`,
    `${route}: required rejection and ownership overlap`,
    `${route}: partial successor follows chosen bounds`,
    `${route}: legal next use`,
  ]
}

type DeferredReplayFault =
  `wrong-partial-window` | `wrong-replay-error` | `wrong-reload-abort`

async function judgeDeferredReplayHistory(
  history: DeferredReplayHistory,
  reached: (state: string) => void,
  observe: (checkpoint: string, value: unknown) => void,
  fault?: DeferredReplayFault,
): Promise<void> {
  let truth: Array<Row> = Array.from({ length: 10 }, (_, index) => ({
    id: index + 1,
    rank: history.base + index * history.step,
  }))
  const initial: Window = { offset: 0, limit: history.width }
  const aWindow: Window = { offset: 0, limit: history.width + 1 }
  const bWindow: Window = {
    offset: history.distance,
    limit: history.width + 2,
  }
  const cWindow: Window = {
    offset:
      history.kind === `older-root-rejection` ||
      history.kind === `retire-peer-discard`
        ? bWindow.offset
        : 0,
    limit: history.width + 3,
  }
  const sourceError = new Error(`authored ${history.kind} failure`)
  const gates: Array<{
    source: `root` | `peer`
    syncRun: number
    options: LoadSubsetOptions
    applied: boolean
    gate: ReturnType<typeof createDeferred<void>>
  }> = []
  const holding = { root: false, peer: false }
  const truncates = { root: 0, peer: 0 }
  // These are observations of actual adapter sync invocations. They do not
  // read production generation fields or compute expected window rows.
  const syncRunStarts = { root: 0, peer: 0 }
  const reloads: Array<Promise<void>> = []
  const callbackTasks: Array<Promise<void>> = []
  const peerAcquisitions: Array<LoadSubsetOptions> = []
  const peerUnloads: Array<LoadSubsetOptions> = []
  const stopSourceEvents: Array<() => void> = []
  const syncs = {} as Record<
    `root` | `peer`,
    Parameters<SyncConfig<Row>[`sync`]>[0]
  >
  const makeSource = (name: `root` | `peer`) => {
    const collection = createCollection<Row>({
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      autoIndex: `off`,
      startSync: true,
      sync: {
        sync: (operations) => {
          const syncRun = ++syncRunStarts[name]
          observe(`native source sync run started`, { source: name, syncRun })
          syncs[name] = operations
          operations.markReady()
          return {
            loadSubset: (options) => {
              if (name === `peer`) peerAcquisitions.push(options)
              if (options.signal?.aborted)
                return Promise.reject(new LoadSubsetOperationAbortedError())
              operations.begin()
              for (const row of rowsForLoadSubset(truth, options))
                operations.write({
                  type: collection.has(row.id) ? `update` : `insert`,
                  value: { ...row },
                })
              const receipt = operations.commit(options.signal)
              if (!holding[name]) return receipt
              const entry = {
                source: name,
                syncRun,
                options,
                applied: receipt === true,
                gate: createDeferred<void>(),
              }
              gates.push(entry)
              observe(`native held acquisition`, {
                source: name,
                syncRun,
                truncate: truncates[name],
                applied: entry.applied,
                limit: options.limit,
                offset: options.offset,
              })
              return Promise.resolve(receipt).then(() => {
                entry.applied = true
                return entry.gate.promise.then(() => {
                  if (options.signal?.aborted)
                    throw new LoadSubsetOperationAbortedError()
                })
              })
            },
            unloadSubset: (options) => {
              if (name === `peer`) peerUnloads.push(options)
              observe(`native acquisition unloaded`, {
                source: name,
                syncRun,
                aborted: options.signal?.aborted,
              })
            },
          }
        },
      },
    })
    stopSourceEvents.push(collection.on(`truncate`, () => truncates[name]++))
    return collection
  }
  const root = makeSource(`root`)
  const peer = makeSource(`peer`)
  if (history.indexed)
    root.createIndex((row) => row.rank, { indexType: BTreeIndex })
  // The reload receiver uses independent include demand. A joined peer
  // filter would keep the ordered root's own replay/continuation pending, so
  // empty root transport gates would not establish completion of replay R1.
  // The row judgment projects id/rank; include value correctness is owned by
  // the includes oracles. Its actual demand supplies the second replay here.
  const live =
    history.kind === `reload-peer-discard` ||
    history.kind === `retire-peer-discard`
      ? createLiveQueryCollection((q) =>
          q
            .from({ row: root })
            .orderBy(({ row }) => row.rank)
            .limit(initial.limit)
            .select(({ row }) => ({
              id: row.id,
              rank: row.rank,
              markers: toArray(
                q
                  .from({ marker: peer })
                  .where(({ marker }) => eq(marker.id, row.id))
                  .select(({ marker }) => marker.id),
              ),
            })),
        )
      : createLiveQueryCollection({
          query: new Query()
            .from({ row: root })
            .leftJoin({ marker: peer }, ({ row, marker }) =>
              eq(row.id, marker.id),
            )
            .where(({ marker }) => not(isUndefined(marker.id)))
            .orderBy(({ row }) => row.rank)
            .limit(initial.limit)
            .select(({ row }) => ({ id: row.id, rank: row.rank })),
        })
  const snapshot = () => ({
    rows: Array.from(live.values(), ({ id, rank }) => ({ id, rank })),
    window: live.utils.getWindow(),
    status: live.status,
  })
  const calls: Array<ContextOutcome> = []
  const call = (options: AdmissionOptions): ContextOutcome => {
    const outcome: ContextOutcome = {
      options: { ...options },
      receipt: `promise`,
      returned: `promise`,
      observation: { value: `pending` },
      done: Promise.resolve(),
    }
    calls.push(outcome)
    const fulfilled = () => {
      outcome.observation.value = `fulfilled`
      outcome.snapshot = snapshot()
      observe(`deferred replay fulfillment`, {
        options: outcome.options,
        returned: outcome.returned,
        snapshot: outcome.snapshot,
      })
    }
    const rejected = (error: unknown) => {
      outcome.observation.value = `rejected`
      outcome.observation.error = error
      observe(`deferred replay rejection`, {
        options: outcome.options,
        returned: outcome.returned,
        name: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : String(error),
      })
    }
    let result: { answer: unknown } | { error: unknown }
    try {
      result = { answer: live.utils.setWindow(options) }
    } catch (error) {
      result = { error }
    }
    if (`error` in result) {
      outcome.returned = `throw`
      rejected(result.error)
    } else
      observeContextWindowAnswer(outcome, result.answer, fulfilled, rejected)
    observe(`deferred replay literal window call`, {
      options: outcome.options,
      returned: outcome.returned,
      invalidAnswer: outcome.invalidAnswer,
    })
    return outcome
  }
  const checkCurrent = (chosen: Window) =>
    oracleAssertion(`deferred replay complete public window`, () => {
      expect(snapshot().rows).toEqual(selected(truth, chosen))
      expect(snapshot().window).toEqual(chosen)
      expect(live.status).toBe(`ready`)
    })
  const checkFulfilled = (outcome: ContextOutcome, chosen: Window) => {
    checkContextPublicReturnTypes([outcome])
    checkSettlement(outcome)
    const wrong = {
      ...chosen,
      offset: chosen.offset === 0 ? history.distance : 0,
    }
    const actual =
      fault === `wrong-partial-window`
        ? { rows: selected(truth, wrong), window: wrong }
        : outcome.snapshot
    oracleAssertion(`deferred partial move inherits chosen bounds`, () => {
      expect(actual?.rows).toEqual(selected(truth, chosen))
      expect(actual?.window).toEqual(chosen)
    })
  }
  const pending = (name: `root` | `peer`) =>
    gates.filter((entry) => entry.source === name && entry.gate.isPending())
  const heldApplied = (name: `root` | `peer`) =>
    pending(name).some(
      (entry) => entry.applied && entry.options.signal?.aborted !== true,
    )
  const finish = (name: `root` | `peer`, error?: Error) => {
    holding[name] = false
    for (const entry of pending(name)) {
      if (error) entry.gate.reject(error)
      else entry.gate.resolve()
    }
  }
  const truncate = async (name: `root` | `peer`) => {
    const operations = syncs[name]
    operations.begin()
    operations.truncate()
    await operations.commit()
    await flushMicrotasks()
  }
  const states = deferredReplayStates(history)
  let stopLive = () => {}
  await withHistoryCleanup(
    async () => {
      const subscription = live.subscribeChanges(() => {})
      stopLive = () => subscription.unsubscribe()
      await live.preload()
      checkCurrent(initial)
      if (
        history.kind === `reload-peer-discard` ||
        history.kind === `retire-peer-discard`
      ) {
        // B first waits for root replay R1. Reloading the distinct peer then
        // creates R2 in a new sync run, without retiring the query's own run.
        // Deleting every root row retires EVERY include demand. Unlike a
        // newer same-run truncate, last-demand retirement discards the pending
        // replay completion instead of only replacing an acquisition attempt.
        const runsAtB = { ...syncRunStarts }
        // Only a reload starts a new peer sync run. A same-run truncate replay
        // is discarded by the same last-demand retirement without a run change.
        const reloadsPeerRun = history.kind === `reload-peer-discard`
        holding.root = true
        await truncate(`root`)
        // These are the real public Subscription handles that the adapter
        // received in request data, not a builder generation or private flag.
        const rootReplaySubscriptions = [
          ...new Set(
            pending(`root`)
              .filter((entry) => entry.options.signal?.aborted === false)
              .map((entry) => entry.options.subscription),
          ),
        ]
        const rootReplayStatuses = () =>
          rootReplaySubscriptions.map(
            (rootSubscription) => rootSubscription?.status,
          )
        const b = call(bWindow)
        await flushMicrotasks()
        observe(`root replay receiving status at B admission`, {
          subscriptions: rootReplaySubscriptions.length,
          statuses: rootReplayStatuses(),
        })
        checkContextPublicReturnTypes(calls)
        oracleAssertion(`reload ownership: root replay holds B`, () => {
          expect(b.returned).toBe(`promise`)
          expect(b.observation.value).toBe(`pending`)
          expect(heldApplied(`root`)).toBe(true)
          expect(rootReplaySubscriptions.length).toBeGreaterThan(0)
          expect(
            rootReplayStatuses().every((status) => status === `loadingSubset`),
          ).toBe(true)
          expect(syncRunStarts).toEqual(runsAtB)
        })
        checkCurrent(initial)
        reached(states[0]!)

        holding.peer = true
        const peerStartsBefore = peerAcquisitions.length
        // Keep the public reload Promise owned until cleanup. Awaiting it now
        // could release the very overlap this history is meant to observe.
        const reload = reloadsPeerRun ? peer.reload() : truncate(`peer`)
        reloads.push(reload)
        void reload.catch(() => {})
        await flushMicrotasks()
        const newPeerRun = runsAtB.peer + (reloadsPeerRun ? 1 : 0)
        const r2 = pending(`peer`).filter(
          (entry) =>
            entry.syncRun === newPeerRun &&
            entry.options.signal?.aborted === false,
        )
        observe(`peer reload receiving premise`, {
          runsAtB,
          syncRunStarts: { ...syncRunStarts },
          peerStartsBefore,
          peerStartsAfter: peerAcquisitions.length,
          r2: r2.map((entry) => ({
            syncRun: entry.syncRun,
            applied: entry.applied,
            aborted: entry.options.signal?.aborted,
            held: entry.gate.isPending(),
          })),
        })
        oracleAssertion(`reload ownership: actual new peer sync run`, () => {
          expect(syncRunStarts.root).toBe(runsAtB.root)
          expect(syncRunStarts.peer).toBe(newPeerRun)
          expect(peerAcquisitions.length).toBeGreaterThan(peerStartsBefore)
          expect(r2.length).toBeGreaterThan(0)
          expect(r2.every((entry) => entry.applied)).toBe(true)
          expect(r2.every((entry) => entry.gate.isPending())).toBe(true)
          expect(b.observation.value).toBe(`pending`)
        })
        reached(states[1]!)

        finish(`root`)
        await flushMicrotasks()
        observe(`root replay completion before peer discard`, {
          rootSubscriptions: rootReplaySubscriptions.length,
          rootStatuses: rootReplayStatuses(),
          rootTransportGates: pending(`root`).length,
          b: b.observation.value,
          r2: r2.map((entry) => ({
            syncRun: entry.syncRun,
            applied: entry.applied,
            aborted: entry.options.signal?.aborted,
            held: entry.gate.isPending(),
          })),
        })
        // An empty transport queue is insufficient: the ordered root can
        // still owe joined work. Ready on its actual source Subscription is
        // the positive witness that R1 ended before this history discards R2.
        oracleAssertion(
          `reload receiving premise: root replay completed before peer discard`,
          () => {
            expect(rootReplaySubscriptions.length).toBeGreaterThan(0)
            expect(
              rootReplayStatuses().every((status) => status === `ready`),
            ).toBe(true)
            expect(pending(`root`)).toHaveLength(0)
            expect(b.observation.value).toBe(`pending`)
            expect(r2.every((entry) => entry.gate.isPending())).toBe(true)
            expect(r2.every((entry) => !entry.options.signal?.aborted)).toBe(
              true,
            )
          },
        )
        checkCurrent(initial)
        reached(states[2]!)

        const peerTruncatesBefore = truncates.peer
        const peerStartsBeforeRetirement = peerAcquisitions.length
        const peerUnloadsBeforeRetirement = peerUnloads.length
        const departing = truth
        oracleAssertion(
          `reload receiving premise: every root row can depart`,
          () => {
            expect(departing).toHaveLength(10)
            expect(root.size).toBe(departing.length)
            expect(departing.every((row) => root.has(row.id))).toBe(true)
            expect(
              pending(`peer`)
                .filter((entry) => entry.options.signal?.aborted === false)
                .every((entry) => r2.includes(entry)),
            ).toBe(true)
          },
        )
        // The existing row model takes the same authoritative delete action
        // as the source. An empty outer result has no include demand. This
        // changes no peer sync run or replay attempt and starts no new demand.
        truth = []
        const rootOperations = syncs.root
        rootOperations.begin()
        for (const row of departing)
          rootOperations.write({ type: `delete`, value: { ...row } })
        await rootOperations.commit()
        await flushMicrotasks()
        observe(`peer last-demand retirement receiving premise`, {
          syncRunStarts: { ...syncRunStarts },
          peerTruncatesBefore,
          peerTruncatesAfter: truncates.peer,
          peerStartsBefore: peerStartsBeforeRetirement,
          peerStartsAfter: peerAcquisitions.length,
          peerUnloadsBefore: peerUnloadsBeforeRetirement,
          peerUnloadsAfter: peerUnloads.length,
          rootStatuses: rootReplayStatuses(),
          rootRows: root.size,
          r2: r2.map((entry) => ({
            syncRun: entry.syncRun,
            aborted: entry.options.signal?.aborted,
            held: entry.gate.isPending(),
            unloaded: peerUnloads.includes(entry.options),
          })),
        })
        oracleAssertion(
          `reload receiving premise: all peer demand retired`,
          () => {
            expect(syncRunStarts.root).toBe(runsAtB.root)
            expect(syncRunStarts.peer).toBe(newPeerRun)
            expect(truncates.peer).toBe(peerTruncatesBefore)
            expect(
              rootReplayStatuses().every((status) => status === `ready`),
            ).toBe(true)
            expect(root.size).toBe(0)
            expect(peerAcquisitions.length).toBe(peerStartsBeforeRetirement)
            expect(peerUnloads.length).toBeGreaterThan(
              peerUnloadsBeforeRetirement,
            )
            expect(r2.length).toBeGreaterThan(0)
            expect(r2.every((entry) => entry.options.signal?.aborted)).toBe(
              true,
            )
            expect(r2.every((entry) => entry.gate.isPending())).toBe(true)
            expect(
              r2.every((entry) => peerUnloads.includes(entry.options)),
            ).toBe(true)
          },
        )
        reached(states[3]!)

        // Last-demand retirement rejects R2's pending completion. B compares
        // that AbortError with its ORIGINAL sync-run vector, captured before
        // peer.reload(). No replacement replay or provider answer is needed.
        await waitForSettlement(b)
        const actual =
          fault === `wrong-reload-abort`
            ? {
                ...b,
                observation: { value: `fulfilled` as const, error: undefined },
              }
            : b
        observe(`reload ownership public B result after demand retirement`, {
          state: actual.observation.value,
          returned: actual.returned,
          errorName:
            actual.observation.error instanceof Error
              ? actual.observation.error.name
              : undefined,
          retiredTransportGatesHeld: r2.every((entry) =>
            entry.gate.isPending(),
          ),
          peerStarts: peerAcquisitions.length,
          current: snapshot(),
        })
        oracleAssertion(
          reloadsPeerRun
            ? `reload ownership: B rejects after last peer demand retires`
            : `retire ownership: B applies after last peer demand retires`,
          () => {
            expect(actual.returned).toBe(`promise`)
            expect(actual.observation.value).toBe(
              reloadsPeerRun ? `rejected` : `fulfilled`,
            )
            if (reloadsPeerRun) {
              expect(actual.observation.error).toBeInstanceOf(Error)
              expect((actual.observation.error as Error).name).toBe(
                `AbortError`,
              )
            }
            expect(r2.every((entry) => entry.gate.isPending())).toBe(true)
            expect(peerAcquisitions.length).toBe(peerStartsBeforeRetirement)
          },
        )
        // A reload's retained failure keeps settled bounds. A same-run discard
        // lets B apply its own bounds to the now-empty root.
        if (reloadsPeerRun) checkCurrent(initial)
        else {
          checkFulfilled(b, bWindow)
          checkCurrent(bWindow)
        }
        reached(states[4]!)

        // Restore the SAME source truth in the same root/peer sync runs. The
        // revived include demand must create fresh current peer acquisitions;
        // canceled R2 transport settlement cannot satisfy them.
        truth = departing
        const peerStartsBeforeRestore = peerAcquisitions.length
        rootOperations.begin()
        for (const row of truth)
          rootOperations.write({ type: `insert`, value: { ...row } })
        await rootOperations.commit()
        await flushMicrotasks()
        const freshPeer = pending(`peer`).filter(
          (entry) =>
            entry.syncRun === newPeerRun &&
            entry.options.signal?.aborted === false &&
            !r2.includes(entry),
        )
        observe(`peer fresh demand after root restoration`, {
          syncRunStarts: { ...syncRunStarts },
          peerStartsBefore: peerStartsBeforeRestore,
          peerStartsAfter: peerAcquisitions.length,
          fresh: freshPeer.map((entry) => ({
            syncRun: entry.syncRun,
            applied: entry.applied,
            aborted: entry.options.signal?.aborted,
            held: entry.gate.isPending(),
          })),
        })
        oracleAssertion(
          `reload receiving premise: restored roots request fresh peer demand`,
          () => {
            expect(syncRunStarts.root).toBe(runsAtB.root)
            expect(syncRunStarts.peer).toBe(newPeerRun)
            expect(truncates.peer).toBe(peerTruncatesBefore)
            expect(peerAcquisitions.length).toBeGreaterThan(
              peerStartsBeforeRestore,
            )
            expect(freshPeer.length).toBeGreaterThan(0)
            expect(freshPeer.every((entry) => entry.applied)).toBe(true)
            expect(freshPeer.every((entry) => entry.gate.isPending())).toBe(
              true,
            )
            expect(b.observation.value).toBe(
              reloadsPeerRun ? `rejected` : `fulfilled`,
            )
          },
        )
        // Release canceled old and current fresh gates. The adapter checks
        // cancellation before old transports return. This is no replay retry.
        finish(`peer`)
        await reload
        await flushMicrotasks()
        checkCurrent(reloadsPeerRun ? initial : bWindow)
        const c = call({ limit: cWindow.limit })
        await waitForSettlement(c)
        checkFulfilled(c, cWindow)
        checkCurrent(cWindow)
        reached(states[5]!)
        const next: Window = { offset: 0, limit: history.width + 1 }
        const d = call(next)
        await waitForSettlement(d)
        checkFulfilled(d, next)
        checkCurrent(next)
        reached(states[6]!)
        return
      }
      let a: ContextOutcome | undefined
      let failedPeer: Array<(typeof gates)[number]> = []
      let peerAcquisitionsAtFailure = 0
      const checkFailedPeer = (checkpoint: string) => {
        observe(`failed peer replay premise`, {
          checkpoint,
          failed: failedPeer.length,
          applied: failedPeer.every((entry) => entry.applied),
          settled: failedPeer.every((entry) => !entry.gate.isPending()),
          current: failedPeer.every(
            (entry) => entry.options.signal?.aborted === false,
          ),
          acquisitionsAtFailure: peerAcquisitionsAtFailure,
          acquisitionsNow: peerAcquisitions.length,
          sameLastError: live.utils.lastSubsetError === sourceError,
          sameCurrentError: live.health.error?.cause === sourceError,
        })
        oracleAssertion(
          `failed peer demand remains current at ${checkpoint}`,
          () => {
            expect(failedPeer.length).toBeGreaterThan(0)
            expect(failedPeer.every((entry) => entry.applied)).toBe(true)
            expect(failedPeer.every((entry) => !entry.gate.isPending())).toBe(
              true,
            )
            expect(
              failedPeer.every(
                (entry) => entry.options.signal?.aborted === false,
              ),
            ).toBe(true)
            expect(peerAcquisitions.length).toBe(peerAcquisitionsAtFailure)
            expect(live.utils.lastSubsetError).toBe(sourceError)
            expect(live.health.error?.cause).toBe(sourceError)
          },
        )
      }
      // These additive histories use the same source truth, selected() row
      // model, exact Error judgment and fulfillment snapshot as the old kinds.
      // They differ in WHEN a real failure can roll back requested bounds.
      const checkAuthoredFailure = (outcome: ContextOutcome, cut: string) => {
        const actual =
          fault === `wrong-replay-error`
            ? {
                ...outcome,
                observation: {
                  value: `rejected` as const,
                  error: new Error(sourceError.message),
                },
              }
            : outcome
        observe(cut, {
          returned: actual.returned,
          state: actual.observation.value,
          sameError: actual.observation.error === sourceError,
          current: snapshot(),
        })
        checkSettlement(actual, sourceError)
      }
      const checkNextUse = async () => {
        const next: Window = { offset: 0, limit: history.width + 1 }
        const outcome = call(next)
        await waitForSettlement(outcome)
        checkContextPublicReturnTypes(calls)
        checkFulfilled(outcome, next)
        checkCurrent(next)
      }
      if (history.kind === `deferred-peer-failure-rollback`) {
        holding.peer = true
        await truncate(`peer`)
        const b = call(bWindow)
        await flushMicrotasks()
        checkContextPublicReturnTypes(calls)
        failedPeer = pending(`peer`).filter(
          (entry) => entry.options.signal?.aborted === false,
        )
        peerAcquisitionsAtFailure = peerAcquisitions.length
        oracleAssertion(
          `deferred rollback: actual replay holds admitted B`,
          () => {
            expect(b.returned).toBe(`promise`)
            expect(b.observation.value).toBe(`pending`)
            expect(failedPeer.length).toBeGreaterThan(0)
            expect(failedPeer.every((entry) => entry.applied)).toBe(true)
            expect(failedPeer.every((entry) => entry.gate.isPending())).toBe(
              true,
            )
            expect(heldApplied(`peer`)).toBe(true)
          },
        )
        checkCurrent(initial)
        reached(states[0]!)
        // E occurs AFTER B was admitted, so B's deferred catch is the
        // operation that must relinquish its unfulfilled requested offset.
        finish(`peer`, sourceError)
        await waitForSettlement(b)
        await flushMicrotasks()
        checkFailedPeer(`deferred B rejection`)
        checkAuthoredFailure(b, `deferred rollback B rejects its replay Error`)
        checkCurrent(initial)
        reached(states[1]!)

        const beforeRecovery = peerAcquisitions.length
        await truncate(`peer`)
        observe(`deferred rollback authoritative recovery`, {
          beforeRecovery,
          afterRecovery: peerAcquisitions.length,
          peerPending: pending(`peer`).length,
          currentError: live.health.error,
          current: snapshot(),
        })
        oracleAssertion(
          `deferred rollback: peer replacement really succeeds`,
          () => {
            expect(peerAcquisitions.length).toBeGreaterThan(beforeRecovery)
            expect(pending(`peer`)).toHaveLength(0)
            expect(live.health.error).toBe(null)
          },
        )
        checkCurrent(initial)
        reached(states[2]!)
        const chosen: Window = {
          offset: initial.offset,
          limit: history.width + 3,
        }
        const c = call({ limit: chosen.limit })
        await waitForSettlement(c)
        checkContextPublicReturnTypes(calls)
        checkFulfilled(c, chosen)
        checkCurrent(chosen)
        reached(states[3]!)
        await checkNextUse()
        reached(states[4]!)
        return
      }
      if (history.kind === `stale-deferred-failure-successor`) {
        holding.peer = true
        await truncate(`peer`)
        const b = call(bWindow)
        await flushMicrotasks()
        checkContextPublicReturnTypes(calls)
        const r1 = pending(`peer`).filter(
          (entry) => entry.options.signal?.aborted === false,
        )
        oracleAssertion(`stale rollback: B actually waits on peer R1`, () => {
          expect(b.observation.value).toBe(`pending`)
          expect(b.returned).toBe(`promise`)
          expect(r1.length).toBeGreaterThan(0)
          expect(
            r1.every((entry) => entry.applied && entry.gate.isPending()),
          ).toBe(true)
        })
        checkCurrent(initial)
        reached(states[0]!)
        const chosenC: Window = {
          offset: history.distance + 1,
          limit: history.width + 2,
        }
        const chosenD: Window = {
          offset: chosenC.offset,
          limit: history.width + 3,
        }
        let armed = true
        let callbackCalls = 0
        let c: ContextOutcome | undefined
        const peerStartsBeforeFailure = peerAcquisitions.length
        const stopHealth = live.on(`health:change`, () => {
          if (!armed || live.health.error?.cause !== sourceError) return
          armed = false
          callbackCalls++
          // This real callback runs synchronously while the failed replay's
          // verdict is announced, before B's await catch can run. R2 and full
          // C become current BEFORE the older deferred rejection rolls back.
          observe(`stale rollback callback before C`, {
            callbackCalls,
            sameCurrentError: live.health.error.cause === sourceError,
            sameLastError: live.utils.lastSubsetError === sourceError,
            b: b.observation.value,
            current: snapshot(),
          })
          holding.peer = true
          const replacement = truncate(`peer`)
          callbackTasks.push(replacement)
          void replacement.catch(() => {})
          c = call(chosenC)
          // Record C's actual entry/outcome without requiring it to have the
          // right private bounds here. D and the fulfillment snapshot must
          // still expose a rollback that erroneously overwrites those bounds.
          observe(`stale rollback callback admitted C`, {
            callbackCalls,
            cOptions: c.options,
            cReturned: c.returned,
            cState: c.observation.value,
            cSnapshot: c.snapshot,
            b: b.observation.value,
            current: snapshot(),
          })
        })
        stopSourceEvents.push(stopHealth)
        finish(`peer`, sourceError)
        await waitForSettlement(b)
        await flushMicrotasks()
        armed = false
        const r2 = pending(`peer`).filter(
          (entry) =>
            entry.options.signal?.aborted === false && !r1.includes(entry),
        )
        observe(`stale rollback overlap after B rejection`, {
          callbackCalls,
          cEntered: c !== undefined,
          cOptions: c?.options,
          cReturned: c?.returned,
          cState: c?.observation.value,
          cSnapshot: c?.snapshot,
          b: b.observation.value,
          sameBError: b.observation.error === sourceError,
          sameCurrentError: live.health.error?.cause === sourceError,
          sameLastError: live.utils.lastSubsetError === sourceError,
          peerStartsBefore: peerStartsBeforeFailure,
          peerStartsAfter: peerAcquisitions.length,
          r2: r2.map((entry) => ({
            applied: entry.applied,
            aborted: entry.options.signal?.aborted,
            held: entry.gate.isPending(),
          })),
        })
        oracleAssertion(
          `stale rollback receiving premise: callback and R2 actually occur`,
          () => {
            expect(callbackCalls).toBe(1)
            expect(c).toBeDefined()
            expect(peerAcquisitions.length).toBeGreaterThan(
              peerStartsBeforeFailure,
            )
            expect(r2.length).toBeGreaterThan(0)
            expect(
              r2.every((entry) => entry.applied && entry.gate.isPending()),
            ).toBe(true)
            expect(r2.every((entry) => !entry.options.signal?.aborted)).toBe(
              true,
            )
            expect(live.health.error?.cause).toBe(sourceError)
          },
        )
        reached(states[1]!)
        checkAuthoredFailure(b, `stale rollback B keeps its own replay Error`)
        // There is no comparison of C's requested offset before D's
        // admission. A wrong rollback must survive to the public result check.
        checkCurrent(initial)
        reached(states[2]!)
        const d = call({ limit: chosenD.limit })
        await flushMicrotasks()
        checkContextPublicReturnTypes(calls)
        observe(`stale rollback partial D admitted while R2 held`, {
          cOptions: c!.options,
          cState: c!.observation.value,
          dOptions: d.options,
          dState: d.observation.value,
          r2Held: r2.every((entry) => entry.gate.isPending()),
          current: snapshot(),
        })
        oracleAssertion(
          `stale rollback: partial calls wait for held replay`,
          () => {
            expect(c!.observation.value).toBe(`pending`)
            expect(d.observation.value).toBe(`pending`)
            expect(r2.every((entry) => entry.gate.isPending())).toBe(true)
          },
        )
        reached(states[3]!)
        finish(`peer`)
        await Promise.allSettled(callbackTasks)
        await waitForSettlement(c!)
        await waitForSettlement(d)
        checkFulfilled(c!, chosenD)
        checkFulfilled(d, chosenD)
        checkCurrent(chosenD)
        reached(states[4]!)
        await checkNextUse()
        reached(states[5]!)
        return
      }
      if (history.kind === `ordinary-root-failure-rollback`) {
        const ordinaryWindow: Window = {
          offset: history.distance,
          limit: history.width + 1,
        }
        observe(`ordinary rollback admission context`, {
          publicationContext: getActivePublicationContext() !== undefined,
          transactionContext: getActiveTransaction() !== undefined,
          chosen: ordinaryWindow,
        })
        oracleAssertion(
          `ordinary rollback receiving premise: A starts outside contexts`,
          () => {
            expect(getActivePublicationContext()).toBeUndefined()
            expect(getActiveTransaction()).toBeUndefined()
          },
        )
        holding.root = true
        const ordinary = call(ordinaryWindow)
        await flushMicrotasks()
        checkContextPublicReturnTypes(calls)
        const ordinaryWork = pending(`root`).filter(
          (entry) => entry.options.signal?.aborted === false,
        )
        oracleAssertion(
          `ordinary rollback: actual applied ordinary A remains held`,
          () => {
            expect(ordinary.returned).toBe(`promise`)
            expect(ordinary.observation.value).toBe(`pending`)
            expect(ordinaryWork.length).toBeGreaterThan(0)
            expect(ordinaryWork.every((entry) => entry.applied)).toBe(true)
            expect(
              ordinaryWork.some(
                (entry) =>
                  entry.options.orderBy !== undefined &&
                  entry.options.limit !== undefined &&
                  entry.options.refetch !== true,
              ),
            ).toBe(true)
          },
        )
        checkCurrent(initial)
        reached(states[0]!)
        finish(`root`, sourceError)
        await waitForSettlement(ordinary)
        await flushMicrotasks()
        checkAuthoredFailure(
          ordinary,
          `ordinary rollback A rejects its actual Error`,
        )
        checkCurrent(initial)
        reached(states[1]!)

        // The explicit retry is partial. The failed ordinary move no longer
        // owns its offset, so B inherits the settled offset0, not A's offset.
        const chosen: Window = {
          offset: initial.offset,
          limit: history.width + 2,
        }
        holding.root = true
        const b = call({ limit: chosen.limit })
        await flushMicrotasks()
        checkContextPublicReturnTypes(calls)
        const retry = pending(`root`).filter(
          (entry) => entry.options.signal?.aborted === false,
        )
        observe(`ordinary rollback explicit full-source retry`, {
          bOptions: b.options,
          bReturned: b.returned,
          bState: b.observation.value,
          retry: retry.map((entry) => ({
            applied: entry.applied,
            held: entry.gate.isPending(),
            aborted: entry.options.signal?.aborted,
            where: entry.options.where,
            orderBy: entry.options.orderBy,
            limit: entry.options.limit,
            offset: entry.options.offset,
            cursor: entry.options.cursor,
          })),
          current: snapshot(),
        })
        oracleAssertion(
          `ordinary rollback receiving premise: B retries full source`,
          () => {
            expect(b.returned).toBe(`promise`)
            expect(b.observation.value).toBe(`pending`)
            expect(retry.length).toBeGreaterThan(0)
            expect(
              retry.every((entry) => entry.applied && entry.gate.isPending()),
            ).toBe(true)
            expect(
              retry.some(
                (entry) =>
                  entry.options.where === undefined &&
                  entry.options.orderBy === undefined &&
                  entry.options.limit === undefined &&
                  entry.options.cursor === undefined,
              ),
            ).toBe(true)
          },
        )
        checkCurrent(initial)
        reached(states[2]!)
        finish(`root`)
        await waitForSettlement(b)
        checkFulfilled(b, chosen)
        checkCurrent(chosen)
        reached(states[3]!)
        await checkNextUse()
        reached(states[4]!)
        return
      }
      const replaySource =
        history.kind === `older-root-rejection` ? `peer` : `root`
      if (history.kind === `older-root-rejection`) {
        holding.root = true
        a = call(aWindow)
        await flushMicrotasks()
        checkContextPublicReturnTypes(calls)
        oracleAssertion(`older actual root operation remains held`, () => {
          expect(a!.returned).toBe(`promise`)
          expect(a!.observation.value).toBe(`pending`)
          expect(heldApplied(`root`)).toBe(true)
        })
        holding.peer = true
        await truncate(`peer`)
      } else {
        // Let root replay install all its requested rows and stabilize joined
        // demand before failing the peer. Its acquisition Promises stay held.
        holding.root = true
        await truncate(`root`)
        oracleAssertion(`root replay writes apply before peer failure`, () => {
          const rootWork = pending(`root`).filter(
            (entry) => entry.options.signal?.aborted === false,
          )
          expect(rootWork.length).toBeGreaterThan(0)
          expect(rootWork.every((entry) => entry.applied)).toBe(true)
        })
        holding.peer = true
        await truncate(`peer`)
        oracleAssertion(`first genuine peer replay is acquired`, () => {
          expect(heldApplied(`peer`)).toBe(true)
          expect(truncates.peer).toBe(1)
        })
        failedPeer = pending(`peer`).filter(
          (entry) => entry.options.signal?.aborted === false,
        )
        peerAcquisitionsAtFailure = peerAcquisitions.length
        finish(`peer`, sourceError)
        await flushMicrotasks()
        checkFailedPeer(`B admission`)
      }
      oracleAssertion(
        `independent real replay acquisition remains held`,
        () => {
          expect(truncates[replaySource]).toBe(1)
          expect(heldApplied(replaySource)).toBe(true)
          if (a) {
            expect(a.observation.value).toBe(`pending`)
            expect(heldApplied(`root`)).toBe(true)
          }
        },
      )
      reached(states[0]!)
      const b = call(bWindow)
      await flushMicrotasks()
      checkContextPublicReturnTypes(calls)
      oracleAssertion(`move waits for independent source replay`, () => {
        expect(b.returned).toBe(`promise`)
        expect(b.observation.value).toBe(`pending`)
        expect(heldApplied(replaySource)).toBe(true)
      })
      checkCurrent(initial)
      reached(states[1]!)
      let c: ContextOutcome
      if (a) {
        const liveA = pending(`root`).filter(
          (entry) => entry.options.signal?.aborted !== true,
        )
        finish(`root`, sourceError)
        await waitForSettlement(a)
        checkSettlement(a, sourceError)
        oracleAssertion(`A rejects without ending B's distinct replay`, () => {
          expect(liveA.length).toBeGreaterThan(0)
          expect(liveA.every((entry) => !entry.options.signal?.aborted)).toBe(
            true,
          )
          expect(b.observation.value).toBe(`pending`)
          expect(heldApplied(`peer`)).toBe(true)
        })
        c = call({ limit: cWindow.limit })
        await flushMicrotasks()
        checkContextPublicReturnTypes(calls)
        oracleAssertion(`partial C remains behind the same replay`, () => {
          expect(c.observation.value).toBe(`pending`)
          expect(b.observation.value).toBe(`pending`)
          expect(heldApplied(`peer`)).toBe(true)
        })
        reached(states[2]!)
        finish(`peer`)
        await waitForSettlement(b)
        await waitForSettlement(c)
        checkFulfilled(b, cWindow)
      } else {
        checkFailedPeer(`root replay release`)
        finish(`root`)
        await waitForSettlement(b)
        // A retired/reacquired peer failure cannot decide B. Reject that fixture
        // premise before judging the window outcome or requested-bound rollback.
        checkFailedPeer(`B outcome`)
        const actual =
          fault === `wrong-replay-error`
            ? {
                ...b,
                observation: {
                  value: `rejected` as const,
                  error: new Error(sourceError.message),
                },
              }
            : b
        checkSettlement(actual, sourceError)
        checkCurrent(initial)
        reached(states[2]!)
        // Only a successful authoritative peer replay reopens its gate. No
        // explicit intervening window may repair B's private requested bounds.
        await truncate(`peer`)
        checkCurrent(initial)
        c = call({ limit: cWindow.limit })
        await waitForSettlement(c)
      }
      checkFulfilled(c, cWindow)
      checkCurrent(cWindow)
      reached(states[3]!)
      const next: Window = { offset: 0, limit: history.width + 1 }
      const d = call(next)
      await waitForSettlement(d)
      checkFulfilled(d, next)
      checkCurrent(next)
      reached(states[4]!)
    },
    () => [
      async () => {
        finish(`root`)
        finish(`peer`)
        await flushMicrotasks()
      },
      stopLive,
      () => retireLiveQuery(live),
      () => Promise.allSettled(calls.map(({ done }) => done)),
      () => Promise.allSettled(reloads),
      () => Promise.allSettled(callbackTasks),
      ...stopSourceEvents,
      () => root.cleanup(),
      () => peer.cleanup(),
    ],
  )
}

function registerDeferredReplayOwnershipAdjunct(): void {
  const axes = deferredReplayKinds.flatMap((kind) =>
    [false, true].map((indexed) => ({ kind, indexed })),
  )
  const constructions = axes.map((axis) => ({
    name: `${axis.kind} ${axis.indexed ? `indexed` : `unindexed`}`,
    enters: deferredReplayStates(axis),
    build: (drawn: DeferredReplayHistory): DeferredReplayHistory => ({
      ...drawn,
      ...axis,
    }),
  }))
  const property = `pagination.window-deferred-replay-ownership`
  oracleProperty({
    id: property,
    law: {
      statement: `An operation's failure releases its own requested bounds without replacing a newer request; deferred and ordinary failures preserve settled publication, and partial successors inherit the active newer request or otherwise the settled bounds. A waited replay that fails, or is discarded after a source sync-run change, rejects its waiting move; a waited replay discarded by last-demand retirement with unchanged sync runs lets the move apply.`,
      authority: `ARCHITECTURE.md: Atomic window publication (a replay discarded by its last demand's retirement did not fail, and the move applies when sync runs are unchanged; a run change rejects it with AbortError, maintainer decision in that section); Replay participants and failure; normative laws 7, 9 and 16. Maintainer decision 2026-12-09 approves the microtask-counted waits in these drivers.`,
      limits: `Two actual on-demand Collections, a direct root order, generated strict numeric ranks and both root index paths. The first two kinds use one LEFT joined marker per root: ordinary root failure overlaps a distinct peer replay, or failed peer replay overlaps held root work. The reload kind uses inline include demand, requires actual root Subscription readiness while peer replay holds B, then deletes every root row so last-demand retirement discards that waited replay; rows are restored in the same sync runs. The retire kind replaces the peer reload with a same-run peer truncate, so its discard changes no sync run and B applies. Additional kinds fail peer replay after B admission, start full C and replacement replay from one actual health callback before stale B rollback, or fail an ordinary context-free A then hold B's full-source retry. Row comparisons project id/rank; include values belong to the includes oracles. Driver waits are bounded microtask yields (10,000 turns, a non-termination guard, not a product bound): a controlled operation still pending after them is a comparison failure. Timer-based adapters and the 250 ms and 500 ms repair retries are outside these waits. No arbitrary microtask schedule, provider server, framework host, query reload, replay started by the same root as A or graph crash.`,
    },
    owns: [
      'src/query/live/collection-config-builder.ts',
      'src/query/live/collection-subscriber.ts',
      'src/query/live/ordered-source-loader.ts',
      'src/collection/subscription.ts',
      'src/collection/ordered-snapshots.ts',
      'src/collection/sync.ts',
    ],
    histories: {
      arbitrary: deferredReplayArbitrary,
      runs: 20,
      fixedSeeds: [20261130],
      states: constructions.flatMap(({ enters }) => enters),
      constructed: constructions,
      bases: 3,
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan: { history: DeferredReplayHistory }, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        judgeDeferredReplayHistory(
          plan.history,
          (state) => observe(`reach`, state),
          observe,
        ),
      ),
    check: (plan, observations, verdict) => {
      if (verdict.kind === `violation`) return verdict
      const missing = deferredReplayStates(plan.history).find(
        (state) =>
          !observations.some(
            (o) => o.checkpoint === `reach` && o.value === state,
          ),
      )
      return missing
        ? {
            kind: `violation`,
            law: `constructed reach`,
            checkpoint: `native deferred replay ownership`,
            difference: `Missing ${missing}`,
          }
        : verdict
    },
    calibrations: [
      ...constructions.flatMap(({ name, enters }) =>
        enters.map((state) => ({
          name: `rejects missing ${state}`,
          history: { constructed: name },
          law: `constructed reach`,
          corrupt: (observations: ReadonlyArray<Observation>) =>
            observations.filter(
              (o) => o.checkpoint !== `reach` || o.value !== state,
            ),
        })),
      ),
      ...(
        [
          [`wrong-partial-window`, `older-root-rejection indexed`],
          [`wrong-replay-error`, `failed-peer-recovery indexed`],
          [`wrong-reload-abort`, `reload-peer-discard indexed`],
          [`wrong-partial-window`, `deferred-peer-failure-rollback indexed`],
          [`wrong-replay-error`, `deferred-peer-failure-rollback indexed`],
          [`wrong-partial-window`, `stale-deferred-failure-successor indexed`],
          [`wrong-replay-error`, `stale-deferred-failure-successor indexed`],
          [`wrong-partial-window`, `ordinary-root-failure-rollback indexed`],
          [`wrong-replay-error`, `ordinary-root-failure-rollback indexed`],
        ] as const
      ).map(([fault, name]) => ({
        name: `rejects ${fault} through the shared replay judgment for ${name}`,
        history: { constructed: name },
        law: property,
        driver: (
          plan: { history: DeferredReplayHistory },
          observe: (checkpoint: string, value: unknown) => void,
        ) =>
          recordAssertionJudgment(property, plan, observe, () =>
            judgeDeferredReplayHistory(
              plan.history,
              (state) => observe(`reach`, state),
              observe,
              fault,
            ),
          ),
      })),
    ],
    timeout: 60_000,
  })
}

// These histories judge the new numeric law across public receiving boundaries.
// The existing lifecycle campaigns above retain their pending-operation cuts;
// the same independent conversion also judges IR, provider hints and rows here.
const numericBoundArbitrary = fc.oneof(
  fc.integer({ min: -12, max: 24 }).map(
    (value) => value / 4,
    (value) => (typeof value === `number` ? value * 4 : NaN),
  ),
  fc.constantFrom<number | null>(
    null,
    Number.NaN,
    Infinity,
    -Infinity,
    2 ** 63,
    2 ** 63 - 1024,
    2 ** 62,
  ),
)
const numericWindowArbitrary: fc.Arbitrary<NumericWindowHistory> = fc.record({
  ranks: fc.array(fc.integer({ min: -5, max: 5 }), {
    minLength: 12,
    maxLength: 12,
  }),
  initialOffset: fc.integer({ min: 0, max: 2 }),
  initialLimit: fc.constantFrom<number | null>(null, 1, 2, 3),
  bounds: fc.record(
    { offset: numericBoundArbitrary, limit: numericBoundArbitrary },
    { requiredKeys: [] },
  ),
  readyDemandReset: fc.option(fc.boolean(), { nil: undefined }),
  controllerOptions: fc.option(
    fc.record(
      { pageSize: fc.option(fc.double(), { nil: undefined }) },
      { requiredKeys: [] },
    ),
    { nil: undefined },
  ),
  imperativeReceiver: fc.option(
    fc.constantFrom<NonNullable<NumericWindowHistory[`imperativeReceiver`]>>(
      `unordered findOne`,
      `unordered zero findOne`,
      `unordered live query`,
    ),
    { nil: undefined },
  ),
})
const numericConstructions = [
  {
    name: `independent half rounding`,
    state: `independent half rounding`,
    bounds: { offset: 0.5, limit: 0.5 },
  },
  {
    name: `tiny negatives round to zero`,
    state: `rounded zero`,
    bounds: { offset: -0.25, limit: -0.25 },
  },
  {
    name: `negative half rejects`,
    state: `negative half rejects`,
    bounds: { offset: -0.5 },
  },
  {
    name: `nonfinite bounds reject`,
    state: `nonfinite bounds reject`,
    bounds: { offset: Number.NaN, limit: Infinity },
  },
  {
    name: `largest representable bigint count`,
    state: `large valid count`,
    bounds: { offset: 2 ** 63 - 1024, limit: 2 ** 63 - 1024 },
  },
  {
    name: `finite prefix grows beyond bigint`,
    state: `finite prefix grows beyond bigint`,
    bounds: { offset: 2 ** 62, limit: 1 },
  },
  {
    name: `bigint overflow rejects`,
    state: `bigint overflow rejects`,
    bounds: { offset: 2 ** 63, limit: 1 },
  },
  {
    name: `limit overflow rejects with a valid offset`,
    state: `limit overflow with valid offset`,
    bounds: { offset: 0, limit: 2 ** 63 },
  },
  {
    name: `infinite limit rejects with a valid offset`,
    state: `infinite limit with valid offset`,
    bounds: { offset: 0, limit: Infinity },
  },
  {
    name: `negative half limit rejects with a valid offset`,
    state: `negative half limit with valid offset`,
    bounds: { offset: 0, limit: -0.5 },
  },
  {
    name: `SQL null resets`,
    state: `SQL null resets`,
    bounds: { offset: null, limit: null },
  },
  {
    name: `omitted bounds inherit`,
    state: `omitted bounds inherit`,
    bounds: {},
  },
] as const

// Page-size admission has a different contract from authored SQL counts.
// Keep random rank payloads and existing numeric moves; force each numeric
// family through the controller. Large valid sizes need no enormous fixture:
// the public physical window still distinguishes them from the default.
const controllerPageSizeConstructions = [
  { name: `omitted controller page size`, pageSize: undefined },
  { name: `zero controller page size`, pageSize: 0 },
  { name: `negative zero controller page size`, pageSize: -0 },
  { name: `negative controller page size`, pageSize: -1 },
  { name: `fractional controller page size`, pageSize: 1.5 },
  {
    name: `smallest positive controller page size`,
    pageSize: Number.MIN_VALUE,
  },
  {
    name: `smallest negative controller page size`,
    pageSize: -Number.MIN_VALUE,
  },
  { name: `NaN controller page size`, pageSize: Number.NaN },
  { name: `positive infinite controller page size`, pageSize: Infinity },
  { name: `negative infinite controller page size`, pageSize: -Infinity },
  {
    name: `maximum safe controller page size`,
    pageSize: Number.MAX_SAFE_INTEGER,
  },
  {
    name: `unsafe controller page size`,
    pageSize: Number.MAX_SAFE_INTEGER + 1,
  },
  { name: `one row controller page size`, pageSize: 1 },
  { name: `multiple row controller page size`, pageSize: 3 },
  {
    name: `largest admitted controller page size`,
    pageSize: Number.MAX_SAFE_INTEGER - 1,
  },
] as const

// Reach describes authored input at the public admission call; it does not
// classify production's private branch. The comparison judges its conversion.
function numericInputStates(history: NumericWindowHistory): Array<string> {
  const { offset, limit } = history.bounds
  const states: Array<string> = []
  if (offset === 0.5 && limit === 0.5) states.push(`independent half rounding`)
  if (offset === -0.25 && limit === -0.25) states.push(`rounded zero`)
  if (offset === -0.5) states.push(`negative half rejects`)
  if (Number.isNaN(offset) && limit === Infinity)
    states.push(`nonfinite bounds reject`)
  if (offset === 2 ** 63 - 1024 && limit === 2 ** 63 - 1024)
    states.push(`large valid count`)
  if (offset === 2 ** 62 && limit === 1)
    states.push(`finite prefix grows beyond bigint`)
  if (offset === 2 ** 63) states.push(`bigint overflow rejects`)
  if (offset === 0 && limit === 2 ** 63)
    states.push(`limit overflow with valid offset`)
  if (offset === 0 && limit === Infinity)
    states.push(`infinite limit with valid offset`)
  if (offset === 0 && limit === -0.5)
    states.push(`negative half limit with valid offset`)
  if (offset === null && limit === null) states.push(`SQL null resets`)
  if (offset === undefined && limit === undefined)
    states.push(`omitted bounds inherit`)
  return states
}

// Query shape is an independent receiving dimension of the same count law.
// Random rows and bounds are retained; these inputs force both legal singleton
// calls and nearby structural refusals, including invalid numeric neighbors.
function unorderedNumericConstructions(receiver: NumericWindowReceiver) {
  if (receiver === `unordered live query`)
    return [
      {
        name: `unordered live query refuses a null offset`,
        enters: [`unordered ordinary structural admission`],
        build: (base: NumericWindowHistory): NumericWindowHistory => ({
          ...base,
          bounds: { offset: null, limit: 1 },
        }),
      },
      {
        name: `unordered live query checks shape before invalid counts`,
        enters: [`unordered ordinary structural admission`],
        build: (base: NumericWindowHistory): NumericWindowHistory => ({
          ...base,
          bounds: { offset: Number.NaN, limit: Infinity },
        }),
      },
    ]
  if (receiver !== `unordered findOne` && receiver !== `unordered zero findOne`)
    return []
  const cap = receiver === `unordered zero findOne` ? 0 : 1
  return [
    {
      name: `unordered singleton accepts rounded zero and its compiled cap`,
      enters: [`unordered singleton zero offset and fixed cap`],
      build: (base: NumericWindowHistory): NumericWindowHistory => ({
        ...base,
        bounds: { offset: -0.25, limit: cap + 0.25 },
      }),
    },
    {
      name: `unordered singleton accepts a null offset with its compiled cap`,
      enters: [`unordered singleton zero offset and fixed cap`],
      build: (base: NumericWindowHistory): NumericWindowHistory => ({
        ...base,
        bounds: { offset: null, limit: cap },
      }),
    },
    {
      name: `unordered singleton refuses a generated nonzero offset`,
      enters: [`unordered singleton nonzero offset refusal`],
      build: (base: NumericWindowHistory): NumericWindowHistory => ({
        ...base,
        bounds: { offset: 1 + base.initialOffset, limit: cap },
      }),
    },
    {
      name: `unordered singleton checks invalid offset before conversion`,
      enters: [`unordered singleton invalid offset refusal`],
      build: (base: NumericWindowHistory): NumericWindowHistory => ({
        ...base,
        bounds: {
          offset: [Number.NaN, Infinity, -0.5, 2 ** 63][
            Math.abs(base.ranks[0]!) % 4
          ]!,
          limit: cap,
        },
      }),
    },
    {
      name: `unordered singleton offset refusal precedes an invalid limit`,
      enters: [`unordered singleton offset before invalid limit`],
      build: (base: NumericWindowHistory): NumericWindowHistory => ({
        ...base,
        bounds: { offset: 1 + base.initialOffset, limit: Infinity },
      }),
    },
  ]
}

function registerNumericWindowReceivers(options: {
  owns: ReadonlyArray<string>
}): void {
  const receivers: Array<NumericWindowReceiver> = [
    `builder`,
    `ready`,
    `unstarted`,
    `scan`,
    `indexed`,
    `authored builder`,
    `authored findOne`,
    `controller`,
    `raw IR`,
    `findOne`,
  ]
  for (const registeredReceiver of receivers) {
    const receivingShape = (history: NumericWindowHistory) =>
      registeredReceiver === `findOne`
        ? (history.imperativeReceiver ?? registeredReceiver)
        : registeredReceiver
    const unorderedShapes: Array<
      NonNullable<NumericWindowHistory[`imperativeReceiver`]>
    > = [`unordered findOne`, `unordered zero findOne`, `unordered live query`]
    const unorderedConstructions =
      registeredReceiver === `findOne`
        ? unorderedShapes.flatMap((shape) =>
            unorderedNumericConstructions(shape).map((entry) => ({
              ...entry,
              name: `${shape}: ${entry.name}`,
              build: (base: NumericWindowHistory): NumericWindowHistory => ({
                ...entry.build(base),
                imperativeReceiver: shape,
              }),
            })),
          )
        : []
    oracleProperty({
      id: `pagination.numeric-${registeredReceiver.replace(` `, `-`)}`,
      law: {
        statement: `Public windows use independent PostgreSQL bigint conversion before query or demand mutation, retain omitted move fields, apply SQL null resets, preserve the separate query-shape admission rule, and publish the canonical result; an admitted window keeps an optimistic source delete valid, even where offset + limit passes 2^63. Controller page-size options accept positive integers below MAX_SAFE_INTEGER and use twenty for omitted or invalid sizes, independently of PostgreSQL count rounding.`,
        authority: `The maintainer's 2026-12-01 instruction to follow PostgreSQL LIMIT/OFFSET numeric and SQL NULL semantics; ARCHITECTURE.md atomic window publication and controller baseline restoration; CreateLiveQueryWindowControllerOptions.pageSize documents the default and invalid-value fallback, exercised by the shared infinite-query invalid-page-size conformance witness.`,
        limits: `Twelve finite rows, ordered roots and a nested source, unordered SQL-null and singleton roots, both numeric fields, public builder/live/compiler/controller seams including authored ordinary and single-result builder constructors, and controlled immediate provider responses; no backend parser or framework scheduling claim.`,
      },
      owns: options.owns,
      histories: {
        arbitrary: numericWindowArbitrary,
        runs: 20,
        fixedSeeds: [2491],
        states: [
          ...numericConstructions.map((entry) => entry.state),
          ...(registeredReceiver === `controller`
            ? controllerPageSizeConstructions.map((entry) => entry.name)
            : []),
          ...(registeredReceiver === `scan` || registeredReceiver === `indexed`
            ? [
                `optimistic departure past bigint`,
                `optimistic departure from the window`,
              ]
            : []),
          ...(registeredReceiver === `ready`
            ? [
                `ready on-demand partial prefix and tie`,
                `ready null reset acquires full source`,
                `ready offset-only next use after null reset`,
              ]
            : []),
          ...new Set(unorderedConstructions.flatMap((entry) => entry.enters)),
          ...(unorderedConstructions.length > 0
            ? [`unordered imperative setWindow`]
            : []),
          ...(registeredReceiver === `raw IR`
            ? [
                `unordered SQL null`,
                `unordered singleton SQL null`,
                `nested authored bounds`,
                `cached child changed by pushed predicate`,
                `unordered singleton zero-width`,
                `unordered offset null structural admission`,
              ]
            : []),
        ],
        constructed: [
          ...(registeredReceiver === `scan` || registeredReceiver === `indexed`
            ? [
                {
                  // Each bound is 2^62 or the largest double below 2^63, by
                  // the generated base, so offset + limit reaches 2^63.
                  name: `an optimistic delete under a window past bigint`,
                  enters: [`optimistic departure past bigint`],
                  build: (
                    base: NumericWindowHistory,
                  ): NumericWindowHistory => ({
                    ...base,
                    imperativeReceiver: undefined,
                    readyDemandReset: undefined,
                    controllerOptions: undefined,
                    bounds: {
                      offset:
                        base.initialOffset === 1 ? 2 ** 62 : 2 ** 63 - 1024,
                      limit: base.ranks[0]! > 0 ? 2 ** 62 : 2 ** 63 - 1024,
                    },
                  }),
                },
                {
                  // The window's one row is the row that the delete
                  // departs, so it leaves the live query while pending.
                  name: `an optimistic delete of the window's first row`,
                  enters: [`optimistic departure from the window`],
                  build: (
                    base: NumericWindowHistory,
                  ): NumericWindowHistory => ({
                    ...base,
                    imperativeReceiver: undefined,
                    readyDemandReset: undefined,
                    controllerOptions: undefined,
                    bounds: { offset: 0, limit: 1 },
                  }),
                },
              ]
            : []),
          ...(registeredReceiver === `controller`
            ? controllerPageSizeConstructions.map((entry) => ({
                name: entry.name,
                enters: [entry.name],
                build: (base: NumericWindowHistory): NumericWindowHistory => ({
                  ...base,
                  controllerOptions: { pageSize: entry.pageSize },
                }),
              }))
            : []),
          ...(registeredReceiver === `ready`
            ? [
                {
                  name: `ready partial prefix resets to unlimited before partial next use`,
                  enters: [
                    `ready on-demand partial prefix and tie`,
                    `ready null reset acquires full source`,
                    `ready offset-only next use after null reset`,
                  ],
                  build: (
                    base: NumericWindowHistory,
                  ): NumericWindowHistory => ({
                    ...base,
                    // Keep the end tie complete and the remaining random ranks
                    // strictly later, so the initial source really is partial.
                    ranks: base.ranks.map((rank, index) =>
                      index < 2 ? -5 : Math.max(-3, rank),
                    ),
                    initialOffset: 0,
                    initialLimit: 2,
                    bounds: { limit: null },
                    readyDemandReset: true,
                  }),
                },
              ]
            : []),
          ...unorderedConstructions.map((entry) => ({
            ...entry,
            enters: [...entry.enters, `unordered imperative setWindow`],
          })),
          ...numericConstructions.map((entry) => ({
            name: entry.name,
            enters: [
              entry.state,
              ...(registeredReceiver === `raw IR`
                ? [
                    `unordered SQL null`,
                    `unordered singleton SQL null`,
                    `nested authored bounds`,
                    `unordered singleton zero-width`,
                    `unordered offset null structural admission`,
                  ]
                : []),
            ],
            build: (base: NumericWindowHistory): NumericWindowHistory => ({
              ...base,
              imperativeReceiver: undefined,
              readyDemandReset: undefined,
              controllerOptions: undefined,
              initialOffset: 1,
              initialLimit: 2,
              bounds: { ...entry.bounds },
            }),
          })),
          ...(registeredReceiver === `raw IR`
            ? [
                {
                  name: `cached child changes under a pushed predicate`,
                  enters: [`cached child changed by pushed predicate`],
                  build: (
                    base: NumericWindowHistory,
                  ): NumericWindowHistory => ({
                    ...base,
                    ranks: [-1, 1, ...base.ranks.slice(2)],
                  }),
                },
              ]
            : []),
        ],
      },
      model: (history) => {
        const receiver = receivingShape(history)
        // Unordered findOne admits only converted offset zero and its compiled
        // cap. These structural errors precede ordinary count admission.
        if (
          receiver === `unordered findOne` ||
          receiver === `unordered zero findOne` ||
          receiver === `unordered live query`
        ) {
          const cap = receiver === `unordered zero findOne` ? 0 : 1
          const initial = { offset: 0, limit: cap }
          const matches = (value: number | null | undefined, fixed: number) => {
            if (value === undefined) return true
            if (value === null) return fixed === 0
            const count = postgresWindowCount(value)
            return count.admitted && count.value === fixed
          }
          const error =
            receiver === `unordered live query` ||
            !matches(history.bounds.offset, 0)
              ? `SetWindowRequiresOrderByError`
              : history.bounds.limit === null ||
                  !matches(history.bounds.limit, cap)
                ? `SetWindowFindOneLimitError`
                : undefined
          return {
            admitted: error === undefined,
            initial,
            window: initial,
            error: error ?? `RangeError`,
          }
        }
        const expected = numericWindowExpectation(
          receiver === `findOne` ? { ...history, initialLimit: 1 } : history,
        )
        // Authored findOne construction caps its converted limit at one;
        // imperative moves below must instead preserve the compiled cap.
        if (receiver === `authored findOne`)
          return {
            ...expected,
            initial: {
              ...expected.initial,
              limit: Math.min(expected.initial.limit, 1),
            },
            window: {
              ...expected.window,
              limit: Math.min(expected.window.limit, 1),
            },
            error: `RangeError`,
          }
        if (receiver === `findOne` && history.bounds.limit !== undefined) {
          const limit = history.bounds.limit
          const count =
            limit === null
              ? { admitted: true as const, value: Infinity }
              : postgresWindowCount(limit)
          if (!count.admitted || count.value !== 1)
            return {
              admitted: false,
              initial: expected.initial,
              window: expected.initial,
              error: `SetWindowFindOneLimitError`,
            }
        }
        return { ...expected, error: `RangeError` }
      },
      driver: async (history, observe) => {
        const receiver = receivingShape(history)
        await runNumericWindowHistory(history, receiver, observe)
        for (const state of numericInputStates(history)) observe(`reach`, state)
        if (receiver === `controller` && history.controllerOptions)
          for (const entry of controllerPageSizeConstructions)
            if (Object.is(history.controllerOptions.pageSize, entry.pageSize))
              observe(`reach`, entry.name)
        if (receiver === `unordered live query`)
          observe(`reach`, `unordered ordinary structural admission`)
        if (
          receiver === `unordered findOne` ||
          receiver === `unordered zero findOne`
        ) {
          const offset = history.bounds.offset
          const cap = receiver === `unordered zero findOne` ? 0 : 1
          const convertedOffset =
            offset == null
              ? { admitted: true as const, value: 0 }
              : postgresWindowCount(offset)
          const limit = history.bounds.limit
          const convertedLimit =
            limit === undefined
              ? { admitted: true as const, value: cap }
              : limit === null
                ? { admitted: true as const, value: Infinity }
                : postgresWindowCount(limit)
          if (!convertedOffset.admitted)
            observe(`reach`, `unordered singleton invalid offset refusal`)
          else if (convertedOffset.value !== 0) {
            observe(`reach`, `unordered singleton nonzero offset refusal`)
            if (!convertedLimit.admitted)
              observe(
                `reach`,
                `unordered singleton offset before invalid limit`,
              )
          } else if (convertedLimit.admitted && convertedLimit.value === cap)
            observe(`reach`, `unordered singleton zero offset and fixed cap`)
        }
        if (receiver === `raw IR`) {
          observe(`reach`, `unordered SQL null`)
          observe(`reach`, `unordered singleton SQL null`)
          observe(`reach`, `nested authored bounds`)
          if (
            history.ranks.some((rank) => rank <= 0) &&
            history.ranks.some((rank) => rank > 0)
          )
            observe(`reach`, `cached child changed by pushed predicate`)
          observe(`reach`, `unordered singleton zero-width`)
          observe(`reach`, `unordered offset null structural admission`)
        }
      },
      check: (history, trace, expected) => {
        const receiver = receivingShape(history)
        const value = (checkpoint: string) =>
          trace.find((entry) => entry.checkpoint === checkpoint)?.value
        const law = `PostgreSQL window bounds`
        const mismatch = (
          checkpoint: string,
          actual: unknown,
          wanted: unknown,
        ) => differs(checkpoint, law, actual, wanted)
        const admission = mismatch(
          `admission`,
          value(`admission`),
          expected.admitted
            ? { threw: false }
            : { threw: true, error: expected.error },
        )
        if (admission) return admission
        const failure = trace.find(
          (entry) =>
            entry.checkpoint === `driver error` ||
            entry.checkpoint === `cleanup error`,
        )
        if (failure)
          return mismatch(failure.checkpoint, failure.value, `no error`) ?? pass
        for (const entry of trace)
          if (entry.checkpoint.endsWith(` receipt`)) {
            const receipt = entry.value as { kind?: string }
            if (receipt.kind !== `true` && receipt.kind !== `promise`)
              return (
                mismatch(entry.checkpoint, receipt, {
                  kind: `true or Promise`,
                }) ?? pass
              )
          }
        if (
          receiver === `authored builder` ||
          receiver === `authored findOne`
        ) {
          const authored = value(`authored input`)
          if (!authored)
            return mismatch(`authored input`, authored, `observed`) ?? pass
          const retained = mismatch(
            `authored retained`,
            value(`authored retained`),
            authored,
          )
          if (retained) return retained
        }
        if (
          expected.admitted &&
          (receiver === `authored builder` || receiver === `authored findOne`)
        ) {
          const initialWindow = mismatch(
            `authored initial window`,
            value(`authored initial window`),
            expected.window,
          )
          if (initialWindow) return initialWindow
        }
        if (
          receiver === `unordered findOne` ||
          receiver === `unordered zero findOne` ||
          receiver === `unordered live query`
        ) {
          // Refusal is an identity transformation at the public call, even
          // when the query shape has priority over an invalid numeric field.
          if (!expected.admitted) {
            const unchanged = mismatch(
              `refused window and rows`,
              value(`after admission`),
              value(`before admission`),
            )
            if (unchanged) return unchanged
            const requests = value(`admission requests`) as
              { before: unknown; after: unknown } | undefined
            const demand = mismatch(
              `refused provider admission`,
              requests?.after,
              requests?.before ?? `observed`,
            )
            if (demand) return demand
          }
          const chosenWindow =
            receiver === `unordered live query` ? undefined : expected.window
          for (const checkpoint of [`before admission`, `result`, `next use`]) {
            const snapshot = value(checkpoint) as
              { window: Window | undefined; rows: Array<Row> } | undefined
            if (!snapshot)
              return mismatch(checkpoint, snapshot, `observed`) ?? pass
            const available = history.ranks.map((rank, index) => ({
              id: index + 1,
              rank: checkpoint === `next use` && index === 0 ? -100 : rank,
            }))
            if (receiver === `unordered live query`) {
              // The unordered contract judges membership, not an invented
              // rank order. Refusal above still preserves the exact sequence.
              const difference = mismatch(
                checkpoint,
                {
                  window: snapshot.window,
                  rows: [...snapshot.rows].sort((a, b) => a.id - b.id),
                },
                { window: undefined, rows: available },
              )
              if (difference) return difference
            } else {
              const permitted =
                expected.window.limit === 0
                  ? [{ window: chosenWindow, rows: [] }]
                  : available.map((row) => ({
                      window: chosenWindow,
                      rows: [row],
                    }))
              if (
                permitted.every(
                  (candidate) =>
                    mismatch(checkpoint, snapshot, candidate) !== undefined,
                )
              )
                return (
                  mismatch(checkpoint, snapshot, { anyOf: permitted }) ?? pass
                )
            }
          }
          for (const entry of trace)
            if (entry.checkpoint.endsWith(`settlement`)) {
              const settled = mismatch(entry.checkpoint, entry.value, {
                status: `fulfilled`,
              })
              if (settled) return settled
            }
          return pass
        }
        const window = expected.window
        const rows = (updated = false, chosen = window) =>
          selected(
            history.ranks.map((rank, index) => ({
              id: index + 1,
              rank: updated && index === 0 ? -100 : rank,
            })),
            chosen,
          )
        if (receiver === `builder`) {
          if (!expected.admitted) return pass
          return (
            mismatch(`IR`, value(`IR`), {
              offset: window.offset,
              limit: window.limit === Infinity ? undefined : window.limit,
            }) ?? pass
          )
        }
        if (receiver === `raw IR`) {
          const structural = mismatch(
            `unordered offset null admission`,
            value(`unordered offset null admission`),
            { threw: true, error: `LimitOffsetRequireOrderByError` },
          )
          if (structural) return structural
          for (const prefix of [
            `unordered null `,
            `unordered singleton null `,
            `unordered singleton zero `,
            `builder singleton zero `,
          ]) {
            const difference = mismatch(
              `${prefix}admission`,
              value(`${prefix}admission`),
              { threw: false },
            )
            if (difference) return difference
            const chosen =
              prefix === `unordered null `
                ? history.ranks.map((rank, index) => ({ id: index + 1, rank }))
                : prefix === `unordered singleton null `
                  ? [{ id: 1, rank: history.ranks[0]! }]
                  : []
            const observed = mismatch(
              `${prefix}rows`,
              value(`${prefix}rows`),
              chosen.map((row) => ({ row, weight: 1 })),
            )
            if (observed) return observed
          }

          const nestedAdmission = mismatch(
            `nested admission`,
            value(`nested admission`),
            expected.admitted
              ? { threw: false }
              : { threw: true, error: expected.error },
          )
          if (nestedAdmission) return nestedAdmission
          for (const prefix of [
            ``,
            `unordered null `,
            `unordered singleton null `,
            `unordered singleton zero `,
            `builder singleton zero `,
            `nested `,
          ]) {
            if (!expected.admitted && (prefix === `` || prefix === `nested `))
              continue
            const cached = mismatch(
              `${prefix}cache`,
              value(`${prefix}cache`),
              true,
            )
            if (cached) return cached
            const authored = mismatch(
              `${prefix}authored`,
              value(`${prefix}authored`),
              value(`${prefix}authored before`),
            )
            if (authored) return authored
          }
          for (const filtered of [false, true]) {
            const cachedRows = history.ranks
              .map((rank, index) => ({ id: index + 1, rank }))
              .filter((row) => !filtered || row.rank > 0)
              .map((row) => ({ row, weight: 1 }))
            const checkpoint = filtered ? `cached filtered` : `cached plain`
            const cachedDifference = mismatch(
              checkpoint,
              value(checkpoint),
              cachedRows,
            )
            if (cachedDifference) return cachedDifference
          }
          if (!expected.admitted) return pass
          const actual = mismatch(
            `rows`,
            value(`rows`),
            rows().map((row) => ({ row, weight: 1 })),
          )
          if (actual) return actual
          const nestedRows = mismatch(
            `nested rows`,
            value(`nested rows`),
            rows().map((row) => ({ row, weight: 1 })),
          )
          if (nestedRows) return nestedRows
          const plans = value(`planner`) as Array<Window> | undefined
          if (!plans) return mismatch(`planner`, plans, `observed`) ?? pass
          for (const plan of plans) {
            const difference = mismatch(`planner bounds`, plan, window)
            if (difference) return difference
          }
          return pass
        }
        if (receiver === `ready` && history.readyDemandReset) {
          const initial = value(`ready on-demand initial`) as
            | {
                window: Window
                rows: Array<Row>
                installedKeys: Array<number>
                requests: Array<{
                  limit?: number
                  filtered: boolean
                  ordered: boolean
                }>
              }
            | undefined
          if (!initial)
            return (
              mismatch(`ready on-demand initial`, initial, `observed`) ?? pass
            )
          const initialRows = rows(false, expected.initial)
          const beforeRows = mismatch(
            `ready initial rows`,
            initial.rows,
            initialRows,
          )
          if (beforeRows) return beforeRows
          const beforeWindow = mismatch(
            `ready initial window`,
            initial.window,
            expected.initial,
          )
          if (beforeWindow) return beforeWindow
          // Exact provider prefix plus its complete end tie is independent
          // of the local window. Installed rows cannot stand in for source truth.
          const orderedSource = history.ranks
            .map((rank, index) => ({ id: index + 1, rank }))
            .sort((a, b) => a.rank - b.rank || a.id - b.id)
          const prefix = orderedSource.slice(
            0,
            expected.initial.offset + expected.initial.limit,
          )
          const last = prefix.at(-1)
          const installed =
            expected.initial.limit === Infinity || !last
              ? prefix
              : orderedSource.filter((row) => row.rank <= last.rank)
          const installedKeys = mismatch(
            `ready initial installed prefix and tie`,
            initial.installedKeys,
            installed.map((row) => row.id).sort((a, b) => a - b),
          )
          if (installedKeys) return installedKeys
          if (expected.admitted && history.bounds.limit === null) {
            const requests = value(`ready reset requests`) as
              | Array<{
                  limit?: number
                  offset?: number
                  cursor: boolean
                  ordered: boolean
                  filtered: boolean
                }>
              | undefined
            const covering = requests?.some(
              (request) =>
                request.limit === undefined &&
                request.offset === undefined &&
                !request.cursor &&
                !request.ordered &&
                !request.filtered,
            )
            // An already unlimited initial read still covers the reset.
            // A finite request supplied no authority beyond its own prefix.
            if (expected.initial.limit !== Infinity) {
              const acquisition = mismatch(
                `ready null reset full-source acquisition`,
                covering,
                true,
              )
              if (acquisition) return acquisition
            }
            const nextAdmission = mismatch(
              `ready offset-only admission`,
              value(`ready offset-only admission`),
              { threw: false },
            )
            if (nextAdmission) return nextAdmission
            const nextWindow = numericWindowExpectation({
              ...history,
              initialOffset: expected.window.offset,
              initialLimit:
                expected.window.limit === Infinity
                  ? null
                  : expected.window.limit,
              bounds: { offset: history.initialOffset + 1 },
            }).window
            const next = mismatch(
              `ready offset-only result`,
              value(`ready offset-only result`),
              {
                window: nextWindow,
                rows: rows(true, nextWindow),
              },
            )
            if (next) return next
          }
        }
        const construct =
          receiver === `scan` ||
          receiver === `indexed` ||
          receiver === `authored builder` ||
          receiver === `authored findOne`
        if (construct && !expected.admitted) {
          const requests = value(`admission requests`) as
            { before: unknown; after: unknown } | undefined
          return (
            mismatch(
              `rejected constructor demand`,
              requests?.after,
              requests?.before ?? `observed`,
            ) ?? pass
          )
        }
        for (const entry of trace) {
          if (entry.checkpoint.endsWith(`settlement`)) {
            const difference = mismatch(entry.checkpoint, entry.value, {
              status: `fulfilled`,
            })
            if (difference) return difference
          }
        }
        const result = mismatch(`result`, value(`result`), {
          window,
          rows: rows(),
        })
        if (result) return result
        // A source row reaches the live query whenever the window holds a
        // row, and its optimistic delete is a valid mutation: it returns, and
        // rollback restores the result, even where offset + limit passes 2^63.
        if (
          (receiver === `scan` || receiver === `indexed`) &&
          window.limit > 0
        ) {
          const departure =
            mismatch(`optimistic departure`, value(`optimistic departure`), {
              threw: false,
            }) ??
            mismatch(`departure pending`, value(`departure pending`), {
              present: false,
            }) ??
            mismatch(`departure restored`, value(`departure restored`), {
              window,
              rows: rows(),
            })
          if (departure) return departure
        }
        if (!construct) {
          const next = mismatch(`next use`, value(`next use`), {
            window,
            rows: rows(true),
          })
          if (next) return next
          if (!expected.admitted) {
            const requests = value(`admission requests`) as
              { before: unknown; after: unknown } | undefined
            const unchanged = mismatch(
              `rejected demand`,
              requests?.after,
              requests?.before ?? `observed`,
            )
            if (unchanged) return unchanged
          }
        } else {
          const requests = value(`requests`) as
            Array<{ limit?: number; offset?: number }> | undefined
          if (!requests)
            return mismatch(`requests`, requests, `observed`) ?? pass
          if (window.limit === 0)
            return mismatch(`zero-width requests`, requests, []) ?? pass
          if (requests.length === 0)
            return (
              mismatch(
                `source request`,
                requests,
                `nonempty acquisition trace`,
              ) ?? pass
            )
          for (const request of requests)
            for (const field of [`limit`, `offset`] as const) {
              const count = request[field]
              if (count !== undefined) {
                const normalized = postgresWindowCount(count)
                const valid = normalized.admitted && normalized.value === count
                if (!valid)
                  return (
                    mismatch(
                      `provider ${field}`,
                      count,
                      `canonical PostgreSQL count or omitted`,
                    ) ?? pass
                  )
              }
            }
          if (
            receiver === `scan` &&
            history.bounds.offset === 2 ** 62 &&
            history.bounds.limit === 1
          ) {
            const growth = mismatch(
              `overflowing prefix growth`,
              requests.map((request) => request.limit),
              [2 ** 62, undefined],
            )
            if (growth) return growth
          }
          const extent = window.offset + window.limit
          if (extent < 2 ** 63 && requests[0]!.limit !== extent)
            return (
              mismatch(`initial provider prefix`, requests[0]!.limit, extent) ??
              pass
            )
          if (window.limit === Infinity && requests[0]!.limit !== undefined)
            return (
              mismatch(
                `unlimited provider request`,
                requests[0]!.limit,
                undefined,
              ) ?? pass
            )
        }
        if (receiver === `controller`) {
          // Integer row counts and one spare lookahead define option validity;
          // decimal page sizes are not rounded like SQL LIMIT expressions.
          const authoredSize = history.controllerOptions
            ? history.controllerOptions.pageSize
            : 2
          const pageSize =
            authoredSize !== undefined &&
            authoredSize === Math.floor(authoredSize) &&
            authoredSize > 0 &&
            authoredSize < 9007199254740991
              ? authoredSize
              : 20
          const ordered = rows(true, { offset: 0, limit: Infinity })
          const expandedPages = ordered.length > pageSize ? 2 : 1
          for (const [checkpoint, pageCount] of [
            [`controller initial`, 1],
            [`controller expanded`, expandedPages],
          ] as const) {
            const data = ordered.slice(0, pageCount * pageSize)
            const pages = Array.from({ length: pageCount }, (_, index) =>
              data.slice(index * pageSize, (index + 1) * pageSize),
            )
            const pageSnapshot = mismatch(checkpoint, value(checkpoint), {
              data,
              pages,
              pageParams: Array.from(
                { length: pageCount },
                (_, index) => index,
              ),
              hasNextPage: ordered.length > pageCount * pageSize,
            })
            if (pageSnapshot) return pageSnapshot
          }
          const initialWindow = { offset: 0, limit: pageSize + 1 }
          const initialLease = mismatch(
            `controller initial lease`,
            value(`controller initial lease`),
            { window: initialWindow, rows: rows(true, initialWindow) },
          )
          if (initialLease) return initialLease
          const leaseWindow = { offset: 0, limit: pageSize * expandedPages + 1 }
          const lease = mismatch(`lease`, value(`lease`), {
            window: leaseWindow,
            rows: rows(true, leaseWindow),
          })
          if (lease) return lease
          const restore = mismatch(`restored`, value(`restored`), {
            window,
            rows: rows(true),
          })
          if (restore) return restore
        }
        return pass
      },
      calibrations: [
        ...(registeredReceiver === `ready`
          ? [
              {
                name: `rejects a null reset with no full-source acquisition`,
                history: {
                  constructed: `ready partial prefix resets to unlimited before partial next use`,
                },
                law: `PostgreSQL window bounds`,
                corrupt: (trace: ReadonlyArray<Observation>) =>
                  trace.map((entry) =>
                    entry.checkpoint === `ready reset requests`
                      ? { ...entry, value: [] }
                      : entry,
                  ),
              },
            ]
          : []),
        ...(registeredReceiver === `scan` || registeredReceiver === `indexed`
          ? [
              {
                name: `rejects an optimistic delete that leaves its row in view`,
                history: {
                  constructed: `an optimistic delete of the window's first row`,
                },
                law: `PostgreSQL window bounds`,
                corrupt: (trace: ReadonlyArray<Observation>) =>
                  trace.map((entry) =>
                    entry.checkpoint === `departure pending`
                      ? { ...entry, value: { present: true } }
                      : entry,
                  ),
              },
            ]
          : []),
        {
          name: `rejects a wrong public numeric admission`,
          history: { constructed: `SQL null resets` },
          law: `PostgreSQL window bounds`,
          corrupt: (trace) =>
            trace.map((entry) =>
              entry.checkpoint === `admission`
                ? { ...entry, value: { threw: true, error: `RangeError` } }
                : entry,
            ),
        },
      ],
      timeout: 30000,
    })
  }
}
