/**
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
import { Query, getQueryIR } from '../../src/query/builder/index.js'
import { createLiveQueryCollection } from '../../src/query/live-query-collection.js'
import { createDeferred } from '../../src/deferred.js'
import { LoadSubsetOperationAbortedError } from '../../src/errors.js'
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

// One second is a diagnostic budget for this controlled fixture, not a product
// deadline. On expiry the named comparison reports pending and retains its trace;
// a task-scheduled implementation may complete at any point within that budget.
async function waitForSettlement(
  outcome: ReturnType<typeof settlement>,
): Promise<void> {
  if (outcome.done === undefined) return
  const deadline = createDeferred<void>()
  const timer = setTimeout(() => deadline.resolve(), 1000)
  try {
    await Promise.race([outcome.done, deadline.promise])
  } finally {
    clearTimeout(timer)
  }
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
    await flushPromises()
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
            await flushPromises()
          }
          expectedWindow = { offset: 6, limit: history.limit + 1 }
          operation = live.utils.setWindow(expectedWindow)
        }
        operationOutcome = settlement(operation)
        await flushPromises()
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
          await flushPromises()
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
      await live.utils.setWindow({ offset: 1 })
      rows = rows.map((row) => (row.id === 1 ? { ...row, rank: -20 } : row))
      sync.begin()
      sync.write({ type: `update`, value: { ...rows[0]! } })
      sync.commit()
      await flushPromises()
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
      () => live.cleanup(),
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
            ? [`optimistic departure past bigint`]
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
