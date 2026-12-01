import { createCollection } from '../src/collection/index'
import { createDeferred } from '../src/deferred'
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
const states = [
  `applied truncate with replay pending`,
  `applied row transaction with replay pending`,
  `applied rows survive a failed load`,
  `applied rows survive a successful load`,
] as const

async function drive(
  history: PublicSnapshotHistory,
  reached: (state: (typeof states)[number]) => void,
) {
  const entered = createDeferred<void>()
  const provider = createDeferred<void>()
  const sourceError = new Error(`held replay failed`)
  const folded = new Map<string, PublicSnapshotRow>()
  const authored: Array<PublicSnapshotCommit> = []
  let source!: Parameters<SyncConfig<PublicSnapshotRow, string>[`sync`]>[0]
  let replaying = false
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
            if (!replaying) return true
            entered.resolve()
            return provider.promise
          },
        }
      },
    },
  })
  const subscription = collection.subscribeChanges(
    (changes) => {
      for (const change of changes) {
        if (change.type === `delete`) folded.delete(change.key)
        else folded.set(change.key, change.value)
      }
    },
    { includeInitialState: true },
  )
  const captures: Array<{
    checkpoint: string
    phase: PublicSnapshotPhase
    observation: PublicSnapshotObservation
  }> = []
  const capture = (checkpoint: string, phase: PublicSnapshotPhase) => {
    captures.push({
      checkpoint,
      phase,
      observation: {
        appliedCommits: [...authored],
        reads: {
          values: [...collection.values()],
          base: [...collection.base.values()],
        },
        foldedRows: [...folded.values()],
        keyedReads: { subscriber: [...folded] },
        sizes: { size: collection.size },
      },
    })
  }

  try {
    await collection.stateWhenReady()
    capture(`baseline`, `initial`)
    replaying = true
    source.begin()
    source.truncate()
    const truncateReceipt = source.commit()
    if (truncateReceipt !== true) await truncateReceipt
    authored.push({ truncate: true, rows: [] })
    reached(states[0])
    capture(`applied raw truncate`, `held`)
    await entered.promise
    const pending = subscription.pendingTruncateReplacement
    if (!pending) throw new Error(`Missing retained replay premise`)
    const outcome = pending.then(
      () => undefined,
      (error: unknown) => error,
    )
    source.begin()
    for (const row of history.replacement)
      source.write({ type: `insert`, value: row })
    const replacementReceipt = source.commit()
    if (replacementReceipt !== true) await replacementReceipt
    authored.push({ rows: history.replacement })
    reached(states[1])
    capture(`applied raw row transaction`, `held`)

    if (history.outcome === `reject`) provider.reject(sourceError)
    else provider.resolve()
    const actual = await outcome
    if (actual !== (history.outcome === `reject` ? sourceError : undefined))
      throw new Error(`Unexpected replay outcome`, { cause: actual })
    capture(
      `applied raw transaction after replay verdict`,
      history.outcome === `reject` ? `failed` : `complete`,
    )
    reached(history.outcome === `reject` ? states[2] : states[3])
    const failures: Array<unknown> = []
    for (const { checkpoint, phase, observation } of captures) {
      try {
        oracleAssertion(checkpoint, () =>
          checkPublicSnapshotObservation(history, phase, observation),
        )
      } catch (error) {
        failures.push(error)
      }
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
    await collection.cleanup()
  }
}

oracleProperty({
  id: `subscription-lifecycle.raw-replay-publication`,
  law: {
    statement: `Every applied source transaction is reflected in direct reads and the full raw subscriber fold even while a replay load is pending or failed.`,
    authority: `2026-10-30 raw Collection publication decision and the core applied receipt contract.`,
    limits: `One raw subscriber and retained whole-source demand, with a truncate and one replacement transaction. Query and persisted wrappers have receiving oracles.`,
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
        for (const outcome of [`resolve`, `reject`] as const)
          await drive({ ...plan.history, outcome }, (state) =>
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
