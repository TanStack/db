/**
 * This oracle owns the raw publication promise of the October 30 decision for
 * direct Collection reads and full subscriber folds during replay, checked at
 * every applied source transaction and on the replay's outcome. It owns
 * `src/collection/changes.ts`, `src/collection/state.ts` and
 * `src/collection/subscription.ts`.
 *
 * ```ts
 * begin(); truncate(); write(row); commit() while a replay load is pending // → direct reads and the full subscriber fold show every applied transaction
 * the replay load fails                                                    // → rejects the pending replacement with the load's own error and reports it once
 * a fresh subscriber afterwards                                            // → sees the whole source
 * ```
 */
import { expect } from 'vitest'
import { createCollection } from '../src/collection/index'
import { createDeferred } from '../src/deferred'
import { eq } from '../src/query/builder/functions'
import { PropRef } from '../src/query/ir'
import {
  checkPublicSnapshotObservation,
  distinguishingPublicSnapshotHistory,
  expectedPublicSnapshot,
  publicSnapshotHistoryArbitrary,
  publicSnapshotHistoryExamples,
} from './collection-public-snapshot-oracle'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter'
import { oracleProperty } from './oracle-property'
import { flushPromises } from './utils'
import type { SyncConfig } from '../src/types'
import type {
  PublicSnapshotCommit,
  PublicSnapshotHistory,
  PublicSnapshotObservation,
  PublicSnapshotPhase,
  PublicSnapshotRow,
} from './collection-public-snapshot-oracle'

// The approved raw publication law judges a keyed fold of source transactions.
// Each cut follows the actual receipt of that authored transaction. The replay
// load remains pending at both held cuts. Its later verdict cannot change the
// applied prefix. Query and persisted receivers use the same keyed model.
//
// Three subscriber paths reach the same law. `include-initial` subscribes
// with `includeInitialState: true`. `whole-request` subscribes without
// initial state and then calls `requestSnapshot()` with no options, which
// loads the whole Collection; a lazy join's fallback takes this path. That
// subscriber has received every row, so it tracks no per-key selection before
// the truncate, and the truncate must still publish a delete for each of its
// rows. `filtered` subscribes with `includeInitialState: false` and requests
// only key `a`: before the truncate its fold holds the selected key, and from
// the truncate on it receives every applied transaction, so the same
// full-state comparison holds at every later cut.
//
// The replay load resolves, rejects, or throws inside `loadSubset`.
// LoadSubsetFn: "a synchronous throw fails the load", so a throwing load is a
// rejection. A throwing load first applies the replacement transaction itself,
// a partial write before its failure. Two observations join the rows at the
// verdict. The pending truncate replacement settles with the load's own error
// object, or resolves. The subscription reports that error once through
// `loadSubset:error`, and reports nothing for a successful load.
//
// Recovery replaces only the consumer: the subscriber unsubscribes, and a
// fresh subscriber with initial state requests the Collection again. Its load
// applies one recovery transaction before it returns `true`. The fresh fold
// must hold the whole applied prefix, so a failed replay leaves the shared
// source sound, and `ready`, for a new consumer without a source reset.
const subscriberPaths = [
  `include-initial`,
  `whole-request`,
  `filtered`,
] as const
type SubscriberPath = (typeof subscriberPaths)[number]
const replayOutcomes = [`resolve`, `reject`, `throw`] as const
type ReplayOutcome = (typeof replayOutcomes)[number]
const states = [
  `applied truncate with replay pending`,
  `applied row transaction with replay pending`,
  `applied rows survive a failed load`,
  `applied rows survive a successful load`,
  `applied truncate after a whole-collection request`,
  `applied truncate after a filtered request`,
  `a replay load that throws after its partial write`,
  `a fresh subscriber recovers after a failed replay`,
] as const
const recoveryRow: PublicSnapshotRow = { id: `a`, value: 41 }

// Calibration only: a wrong subscriber or recorder.
type DriveCorruption = `drop-deletes` | `swallow-error` | `stale-recovery`

async function drive(
  history: PublicSnapshotHistory,
  path: SubscriberPath,
  outcome: ReplayOutcome,
  reached: (state: (typeof states)[number]) => void,
  corrupt?: DriveCorruption,
) {
  const entered = createDeferred<void>()
  const provider = createDeferred<void>()
  const sourceError = new Error(`held replay failed`)
  const folded = new Map<string, PublicSnapshotRow>()
  const authored: Array<PublicSnapshotCommit> = []
  const errors: Array<unknown> = []
  let source!: Parameters<SyncConfig<PublicSnapshotRow, string>[`sync`]>[0]
  let phase: `initial` | `replaying` | `recovering` = `initial`
  const writeReplacement = () => {
    source.begin()
    for (const row of history.replacement)
      source.write({ type: `insert`, value: row })
    const receipt = source.commit()
    authored.push({ rows: history.replacement })
    return receipt
  }
  const collection = createCollection<PublicSnapshotRow, string>({
    syncMode: `on-demand`,
    getKey: (row) => row.id,
    sync: {
      sync: (controls) => {
        source = controls
        source.begin()
        for (const row of history.initial)
          source.write({ type: `insert`, value: row })
        source.commit()
        source.markReady()
        return {
          loadSubset: () => {
            if (phase === `recovering`) {
              source.begin()
              source.write({
                type: collection.has(recoveryRow.id) ? `update` : `insert`,
                value: recoveryRow,
              })
              source.commit()
              authored.push({ rows: [recoveryRow] })
              return true
            }
            if (phase !== `replaying`) return true
            entered.resolve()
            if (outcome === `throw`) {
              writeReplacement()
              throw sourceError
            }
            return provider.promise
          },
        }
      },
    },
  })
  const subscription = collection.subscribeChanges(
    (changes) => {
      for (const change of changes) {
        if (change.type === `delete`) {
          if (corrupt !== `drop-deletes`) folded.delete(change.key)
        } else folded.set(change.key, change.value)
      }
    },
    path === `include-initial`
      ? { includeInitialState: true }
      : path === `filtered`
        ? { includeInitialState: false }
        : {},
  )
  subscription.on(`loadSubset:error`, ({ error }) => {
    if (corrupt !== `swallow-error`) errors.push(error)
  })
  if (path === `whole-request`) subscription.requestSnapshot()
  if (path === `filtered`)
    subscription.requestSnapshot({
      where: eq(new PropRef<string>([`id`]), `a`),
      optimizedOnly: false,
    })
  const captures: Array<{
    checkpoint: string
    phase: PublicSnapshotPhase
    history: PublicSnapshotHistory
    observation: PublicSnapshotObservation
  }> = []
  const capture = (
    checkpoint: string,
    cut: PublicSnapshotPhase,
    fold: ReadonlyMap<string, PublicSnapshotRow> = folded,
  ) => {
    captures.push({
      checkpoint,
      phase: cut,
      history,
      observation: {
        appliedCommits: [...authored],
        reads: {
          values: [...collection.values()],
          base: [...collection.base.values()],
        },
        foldedRows: [...fold.values()],
        keyedReads: { subscriber: [...fold] },
        sizes: { size: collection.size },
      },
    })
  }
  const failed = outcome !== `resolve`
  let fresh: typeof subscription | undefined

  try {
    await collection.stateWhenReady()
    if (path === `filtered`) {
      // Before the truncate the filtered subscriber owns only key `a`; the
      // same judgment runs over the selected key.
      const selected = (rows: Iterable<PublicSnapshotRow>) =>
        [...rows].filter(({ id }) => id === `a`)
      captures.push({
        checkpoint: `baseline`,
        phase: `initial`,
        history: { ...history, initial: selected(history.initial) },
        observation: {
          appliedCommits: [],
          reads: { values: selected(collection.values()) },
          foldedRows: [...folded.values()],
        },
      })
    } else capture(`baseline`, `initial`)
    phase = `replaying`
    source.begin()
    source.truncate()
    const truncateReceipt = source.commit()
    // Observe the waiter before the queued replay load can settle it.
    const pending = subscription.pendingTruncateReplacement
    const verdict = Promise.allSettled([pending])
    if (truncateReceipt !== true) await truncateReceipt
    authored.splice(0, 0, { truncate: true, rows: [] })
    reached(states[0])
    if (path === `whole-request`) reached(states[4])
    if (path === `filtered`) reached(states[5])
    capture(`applied raw truncate`, `held`)
    await entered.promise
    if (outcome === `throw`) {
      await flushPromises()
      reached(states[6])
    } else {
      const replacementReceipt = writeReplacement()
      if (replacementReceipt !== true) await replacementReceipt
      reached(states[1])
    }
    capture(
      `applied raw row transaction`,
      outcome === `throw` ? `failed` : `held`,
    )

    if (outcome === `reject`) provider.reject(sourceError)
    else provider.resolve()
    const [settled] = await verdict
    await flushPromises()
    capture(
      `applied raw transaction after replay verdict`,
      failed ? `failed` : `complete`,
    )
    reached(failed ? states[2] : states[3])
    const verdicts = {
      replacement:
        settled.status === `rejected`
          ? { status: `rejected`, original: settled.reason === sourceError }
          : { status: settled.status, original: false },
      errors: errors.length,
      originalErrors: errors.every((error) => error === sourceError),
      // A load failure fails the replay, not the shared source.
      collectionStatus: collection.status,
    }

    subscription.unsubscribe()
    phase = `recovering`
    const recovered = new Map<string, PublicSnapshotRow>()
    fresh = collection.subscribeChanges(
      (changes) => {
        if (corrupt === `stale-recovery`) return
        for (const change of changes) {
          if (change.type === `delete`) recovered.delete(change.key)
          else recovered.set(change.key, change.value)
        }
      },
      { includeInitialState: true },
    )
    await flushPromises()
    capture(
      `fresh subscriber after replay verdict`,
      failed ? `failed` : `complete`,
      recovered,
    )
    if (failed) reached(states[7])

    const failures: Array<unknown> = []
    for (const {
      checkpoint,
      phase: cut,
      history: judged,
      observation,
    } of captures) {
      try {
        oracleAssertion(checkpoint, () =>
          checkPublicSnapshotObservation(judged, cut, observation),
        )
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      oracleAssertion(`replay verdict`, () =>
        expect(verdicts, `replay verdict and load errors`).toEqual({
          replacement: failed
            ? { status: `rejected`, original: true }
            : { status: `fulfilled`, original: false },
          errors: failed ? 1 : 0,
          originalErrors: true,
          collectionStatus: `ready`,
        }),
      )
    } catch (error) {
      failures.push(error)
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        `Raw Collection publication checkpoints`,
        {
          cause: failures[0],
        },
      )
  } finally {
    provider.resolve()
    subscription.unsubscribe()
    fresh?.unsubscribe()
    await collection.cleanup()
  }
}

oracleProperty({
  id: `subscription-lifecycle.raw-replay-publication`,
  law: {
    statement: `Every applied source transaction is reflected in direct reads and the full raw subscriber fold even while a replay load is pending or failed; a failed replay rejects its pending replacement with the load's own error, reports it once, and leaves the source whole for a fresh subscriber.`,
    authority: `2026-10-30 raw Collection publication decision, the core applied receipt contract, and LoadSubsetFn ("a synchronous throw fails the load").`,
    limits: `One raw subscriber, with initial state, a whole-collection requestSnapshot(), or one filtered key request, with a truncate, one replacement transaction, a replay load that resolves, rejects, or throws after its partial write, and recovery by one fresh subscriber; no sibling demand in the replay. Query and persisted wrappers have receiving oracles.`,
  },
  owns: [
    `src/collection/changes.ts`,
    `src/collection/state.ts`,
    `src/collection/subscription.ts`,
  ],
  histories: {
    arbitrary: publicSnapshotHistoryArbitrary,
    fixedSeeds: [20261030],
    runs: 60,
    states,
    constructed: [
      {
        name: `apply a truncate and row transaction before its replay finishes`,
        enters: states,
        build: distinguishingPublicSnapshotHistory,
      },
    ],
    fixed: [
      ...publicSnapshotHistoryExamples.map((history, index) => ({
        name: `historical bare raw replay ${index + 1}`,
        history,
      })),
      {
        name: `empty source across replay`,
        history: { initial: [], replacement: [], outcome: `resolve` },
      },
    ],
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `raw applied publication`,
      plan,
      observe,
      async () => {
        for (const path of subscriberPaths)
          for (const outcome of replayOutcomes)
            await drive(plan.history, path, outcome, (state) =>
              observe(state, true),
            )
      },
    ),
  check: forwardAssertionJudgment,
  reached: (_plan, observations) =>
    observations
      .filter(({ value }) => value === true)
      .map(({ checkpoint }) => checkpoint),
  calibrations: [
    {
      name: `rejects a throwing replay whose original error is not reported`,
      law: `raw applied publication`,
      difference: `replay verdict and load errors`,
      history: {
        constructed: `apply a truncate and row transaction before its replay finishes`,
      },
      driver: (plan, observe) =>
        recordAssertionJudgment(`raw applied publication`, plan, observe, () =>
          drive(
            plan.history,
            `filtered`,
            `throw`,
            (state) => observe(state, true),
            `swallow-error`,
          ),
        ),
    },
    {
      name: `rejects a fresh subscriber that misses the source after a failed replay`,
      law: `raw applied publication`,
      difference: `full-state subscriber fold`,
      history: {
        constructed: `apply a truncate and row transaction before its replay finishes`,
      },
      driver: (plan, observe) =>
        recordAssertionJudgment(`raw applied publication`, plan, observe, () =>
          drive(
            plan.history,
            `filtered`,
            `reject`,
            (state) => observe(state, true),
            `stale-recovery`,
          ),
        ),
    },
    {
      name: `rejects a whole-request subscriber whose truncate deletes are filtered`,
      law: `raw applied publication`,
      difference: `full-state subscriber fold`,
      history: {
        constructed: `apply a truncate and row transaction before its replay finishes`,
      },
      driver: (plan, observe) =>
        recordAssertionJudgment(`raw applied publication`, plan, observe, () =>
          drive(
            plan.history,
            `whole-request`,
            `resolve`,
            (state) => observe(state, true),
            `drop-deletes`,
          ),
        ),
    },
    {
      name: `rejects a stale subscriber row after an applied truncate`,
      law: `raw applied publication`,
      difference: `full-state subscriber fold`,
      history: { fixed: `empty source across replay` },
      driver: (plan, observe) =>
        recordAssertionJudgment(
          `raw applied publication`,
          plan,
          observe,
          () => {
            const { history } = plan
            const appliedCommits = [{ truncate: true, rows: [] }]
            oracleAssertion(`applied raw truncate`, () =>
              checkPublicSnapshotObservation(history, `held`, {
                appliedCommits,
                reads: {
                  values: expectedPublicSnapshot(history, appliedCommits),
                },
                foldedRows: [{ id: `a`, value: 1 }],
              }),
            )
          },
        ),
    },
  ],
  timeout: 60_000,
})
