/**
 * This oracle owns, for a persisted Collection, the raw publication promise of
 * the October 30 decision: a full raw subscriber fold agrees with direct reads
 * at each applied source transaction, checked during held or failed replay. It
 * owns `src/persisted.ts`.
 *
 * ```ts
 * begin(); truncate(); write(row); commit() during a held replay // → direct reads and the subscriber fold both show the applied rows
 * a replay load that later fails                                 // → retracts no applied write
 * ```
 */
import { createCollection } from '@tanstack/db'
import { expect, vi } from 'vitest'
import {
  oracleProperty,
  pass,
  violation,
} from '../../db/tests/oracle-property.js'
import { requirePublicationReach } from '../../db/tests/collection-publication-reach-oracle.js'
import {
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../../db/tests/oracle-assertion-adapter.js'
import {
  checkPublicSnapshotObservation,
  distinguishingPublicSnapshotHistory,
  publicSnapshotHistoryArbitrary,
  publicSnapshotHistoryExamples,
} from '../../db/tests/collection-public-snapshot-oracle.js'
import { persistedCollectionOptions } from '../src/index.js'
import {
  atPersistedOracleCheckpoint,
  createEventGate,
  createRecordingAdapter,
  flushAsyncWork,
  observeSettlement,
} from './persisted-support.js'
import type { Observation } from '../../db/tests/oracle-property.js'
import type {
  PublicSnapshotCommit,
  PublicSnapshotHistory,
  PublicSnapshotObservation,
  PublicSnapshotPhase,
  PublicSnapshotRow,
} from '../../db/tests/collection-public-snapshot-oracle.js'
import type { SyncConfig } from '@tanstack/db'

/**
 * Raw persisted Collection reads and full-state subscriber folds expose every
 * applied source transaction. Authority: the maintainer's clarified raw commit
 * decision in 2026-10-30-raw-collection-publication-decision.md and the
 * shared public snapshot model.
 * A truncate publishes empty rows; an applied candidate publishes its rows.
 * A later load rejection reports an error without retracting applied rows.
 * Live-query coherence remains a separate, higher-level promise.
 *
 * This receiving driver uses actual persistedCollectionOptions over the existing
 * in-memory persistence host. It does not emulate the wrapper's receipt or
 * apply mutex. A legal upstream loader awaits its real commit receipt before
 * answering. The held cut precedes that await's fulfillment: a tagged durable
 * adapter call holds the real wrapper turn. A separate persisted scan must
 * cross that same mutex after release. The driver also records the exact
 * core applied receipt of that tagged transaction. Core may apply while the
 * wrapper's receipt still waits for durability. The applied prefix follows
 * the core receipt; entry to the storage adapter alone cannot advance it.
 *
 * Values, membership, empty baselines/replacements and resolve/reject outcomes
 * come from the shared grammar. This path has one retained whole-source demand,
 * one replay and one candidate transaction. It does not claim native SQLite,
 * peer coordinators, optimistic settlement, scoped recovery, or cross-source
 * joins. Candidate metadata tags only identify the durable hold, including a
 * candidate with no rows; they do not choose expected public rows.
 */

const CANDIDATE_TAG = `public-snapshot-receiving-candidate`
const IDS = [`a`, `b`, `c`, `d`] as const
const REACH_STATES = [
  `raw-truncate-applied`,
  `real-wrapper-candidate-receipt-pending`,
  `real-wrapper-mutex-scan-held`,
  `held-public-observation`,
  `receipt-and-mutex-progressed`,
  `failed-public-observation`,
  `successful-publication`,
] as const
const requiredPersistedStates = ([`resolve`, `reject`] as const).flatMap(
  (outcome) =>
    REACH_STATES.filter(
      (state) =>
        state !==
        (outcome === `resolve`
          ? `failed-public-observation`
          : `successful-publication`),
    ).map((state) => `${outcome}: ${state}`),
)
type ReachState = (typeof REACH_STATES)[number]
type Source = Parameters<SyncConfig<PublicSnapshotRow, string>[`sync`]>[0]

// Capture every observed row; never filter an iteration by expected membership.
// The finite get domain is the shared grammar's entire legal key domain.
const copyRow = ({ id, value }: PublicSnapshotRow): PublicSnapshotRow => ({
  id,
  value,
})

async function runPersistedHistory(
  history: PublicSnapshotHistory,
  reached: (state: ReachState) => void,
  fault?: {
    kind: `semantic` | `runtime` | `none`
    cleanup: boolean
    cleanupError: Error
    cleanupAt?: `unsubscribe` | `collection`
  },
): Promise<void> {
  const adapter = createRecordingAdapter()
  const store = adapter.applyCommittedTx.bind(adapter)
  const scan = adapter.scanRows!.bind(adapter)
  const durableEntered = createEventGate()
  const releaseDurable = createEventGate()
  const releaseProvider = createEventGate()
  const initialLoadEntered = createEventGate()
  const replayLoadEntered = createEventGate()
  const releaseCandidate = createEventGate()
  const candidateSubmitted = createEventGate()
  const receiptFulfilled = createEventGate()
  const coreCandidateApplied = createEventGate()
  const candidateProgress = { applied: false }
  const sourceFailure = new Error(`replayed subset failed`)
  const folded = new Map<string, PublicSnapshotRow>()
  const observations: Array<{
    cut: string
    phase: PublicSnapshotPhase
    observation: PublicSnapshotObservation
  }> = []
  const progress: Record<string, unknown> = {}
  const failures: Array<unknown> = []
  let primaryComparison: Error | undefined
  const appliedCommits: Array<PublicSnapshotCommit> = []
  const loadErrors: Array<unknown> = []
  let source!: Source
  let replay = false
  let candidateTask: Promise<void> | undefined
  let candidateReceipt: ReturnType<typeof observeSettlement> | undefined
  let scanArmed = false
  let scanEntered = false
  let scanTask: Promise<unknown> | undefined

  adapter.applyCommittedTx = async (target, transaction) => {
    if (
      transaction.collectionMetadataMutations?.some(
        (mutation) => mutation.key === CANDIDATE_TAG,
      )
    ) {
      durableEntered.resolve()
      await releaseDurable.promise
    }
    await store(target, transaction)
  }
  adapter.scanRows = (...args) => {
    if (scanArmed) scanEntered = true
    return scan(...args)
  }

  const configured = persistedCollectionOptions<PublicSnapshotRow, string>({
    id: `persisted-public-snapshot`,
    gcTime: 0,
    syncMode: `on-demand`,
    getKey: (row) => row.id,
    persistence: { adapter },
    sync: {
      sync: (params) => {
        source = params
        params.begin()
        for (const row of history.initial)
          params.write({ type: `insert`, value: copyRow(row) })
        void Promise.resolve(params.commit()).then(
          () => params.markReady(),
          (error: unknown) => params.fail(error),
        )
        return {
          loadSubset: () => {
            if (!replay) {
              initialLoadEntered.resolve()
              return true
            }
            // First isolate the raw truncate cut. Then keep the real
            // receipt-before-load-success rule for the authored candidate.
            candidateTask = (async () => {
              replayLoadEntered.resolve()
              await releaseCandidate.promise
              params.begin()
              for (const row of history.replacement)
                params.write({ type: `insert`, value: copyRow(row) })
              params.metadata!.collection.set(CANDIDATE_TAG, true)
              const receipt = Promise.resolve(params.commit()).then(
                () => undefined,
              )
              candidateReceipt = observeSettlement(receipt)
              candidateSubmitted.resolve()
              await receipt
              receiptFulfilled.resolve()
              await releaseProvider.promise
              if (history.outcome === `reject`) throw sourceFailure
            })()
            void candidateTask.catch(() => undefined)
            return candidateTask
          },
        }
      },
    },
  })
  const forward = configured.sync.sync
  configured.sync.sync = (controls) => {
    if (!controls.metadata) throw new Error(`Core sync metadata is absent`)
    const metadata = controls.metadata
    let candidate = false
    return forward({
      ...controls,
      begin: (options) => {
        candidate = false
        return controls.begin(options)
      },
      metadata: {
        ...metadata,
        collection: {
          ...metadata.collection,
          set: (key, value) => {
            if (key === CANDIDATE_TAG) candidate = true
            return metadata.collection.set(key, value)
          },
        },
      },
      commit: (signal) => {
        const tagged = candidate
        candidate = false
        const receipt = controls.commit(signal)
        if (tagged) {
          const applied = () => {
            candidateProgress.applied = true
            appliedCommits.push({ rows: history.replacement.map(copyRow) })
            capture(`tagged core applied receipt`, `held`)
            coreCandidateApplied.resolve()
          }
          if (receipt === true) applied()
          else void receipt.then(applied, () => undefined)
        }
        return receipt
      },
    })
  }
  const collection = createCollection(configured)
  let subscription: ReturnType<typeof collection.subscribeChanges> | undefined

  const capture = (cut: string, phase: PublicSnapshotPhase) => {
    const observation: PublicSnapshotObservation = {
      appliedCommits: appliedCommits.map((commit) => ({
        ...commit,
        rows: commit.rows.map(copyRow),
      })),
      reads: {
        values: [...collection.values()].map(copyRow),
        base: [...collection.base.values()].map(copyRow),
      },
      keyedReads: {
        entries: [...collection.entries()].map(
          ([key, row]) => [key, copyRow(row)] as const,
        ),
        get: IDS.flatMap((id) => {
          const row = collection.get(id)
          return row === undefined ? [] : [[id, copyRow(row)] as const]
        }),
        subscriber: [...folded].map(
          ([key, row]) => [key, copyRow(row)] as const,
        ),
      },
      foldedRows: [...folded.values()].map(copyRow),
      sizes: { size: collection.size },
    }
    observations.push({ cut, phase, observation })
    try {
      if (
        cut === `raw-truncate-applied-before-candidate` &&
        fault?.kind === `runtime`
      )
        throw new TypeError(`unmarked runtime sentinel`)
      if (
        cut === `raw-truncate-applied-before-candidate` &&
        fault?.kind === `semantic`
      )
        observation.foldedRows = history.initial.map(copyRow)
      oracleAssertion(cut, () =>
        checkPublicSnapshotObservation(history, phase, observation),
      )
    } catch (error) {
      // Only an authored assertion can be this receiver's semantic primary.
      // Earlier runtime failures retain driver-error classification.
      if (
        failures.length === 0 &&
        error instanceof Error &&
        error.name === `AssertionError`
      )
        primaryComparison = error
      failures.push(error)
    }
  }

  try {
    collection.startSyncImmediate()
    await atPersistedOracleCheckpoint(
      collection.stateWhenReady(),
      `initial persisted source ready`,
    )
    subscription = collection.subscribeChanges(
      (changes) => {
        for (const change of changes) {
          if (change.type === `delete`) folded.delete(change.key)
          else folded.set(change.key, copyRow(change.value))
        }
      },
      {
        includeInitialState: true,
        onLoadSubsetError: ({ error }) => loadErrors.push(error),
      },
    )
    await atPersistedOracleCheckpoint(
      initialLoadEntered.promise,
      `initial source load forwarded through real wrapper`,
    )
    await vi.waitFor(() => expect(subscription?.status).toBe(`ready`))
    capture(`initial`, `initial`)

    replay = true
    source.begin()
    source.truncate()
    const truncateReceipt = Promise.resolve(source.commit())
    void truncateReceipt.catch(() => undefined)
    await atPersistedOracleCheckpoint(truncateReceipt, `raw truncate receipt`)
    await atPersistedOracleCheckpoint(
      replayLoadEntered.promise,
      `replay source held before candidate submission`,
    )
    appliedCommits.push({ truncate: true, rows: [] })
    reached(`raw-truncate-applied`)
    capture(`raw-truncate-applied-before-candidate`, `held`)
    releaseCandidate.resolve()
    await atPersistedOracleCheckpoint(
      candidateSubmitted.promise,
      `replay candidate submitted`,
    )
    await atPersistedOracleCheckpoint(
      durableEntered.promise,
      `candidate durable call holds wrapper apply mutex`,
    )
    const completion = subscription.pendingTruncateReplacement
    if (!completion) throw new Error(`The retained demand has no active replay`)
    const replaySettlement = observeSettlement(completion)
    const completionOutcome = completion.then(
      () => ({ outcome: `resolve` as const }),
      (error: unknown) => ({ outcome: `reject` as const, error }),
    )
    const persistence = source.metadata?.persistence
    if (!persistence) throw new Error(`The real persisted capability is absent`)
    scanArmed = true
    scanTask = persistence.scanPersistedRows()
    void scanTask.catch(() => undefined)
    await flushAsyncWork()
    progress.held = {
      candidateReceipt: candidateReceipt?.read(),
      replay: replaySettlement.read(),
      persistedScanEntered: scanEntered,
    }
    expect(
      candidateReceipt?.read().status,
      `real provider awaits receipt`,
    ).toBe(`pending`)
    expect(
      scanEntered,
      `persisted scan waits behind the held durable turn`,
    ).toBe(false)
    reached(`real-wrapper-candidate-receipt-pending`)
    reached(`real-wrapper-mutex-scan-held`)
    if (candidateProgress.applied)
      capture(`core-applied-while-durable-receipt-held`, `held`)

    releaseDurable.resolve()
    await atPersistedOracleCheckpoint(
      coreCandidateApplied.promise,
      `tagged core application receipt`,
    )
    await atPersistedOracleCheckpoint(
      receiptFulfilled.promise,
      `source receipt`,
    )
    await atPersistedOracleCheckpoint(scanTask, `queued persisted scan`)
    progress.afterDurable = {
      candidateReceipt: candidateReceipt?.read(),
      replay: replaySettlement.read(),
      persistedScanEntered: scanEntered,
    }
    expect(
      scanEntered,
      `persisted scan crosses the real mutex after release`,
    ).toBe(true)
    reached(`receipt-and-mutex-progressed`)
    reached(`held-public-observation`)
    capture(`provider-held-after-real-receipt`, `held`)

    releaseProvider.resolve()
    const result = await atPersistedOracleCheckpoint(
      completionOutcome,
      `retained replay verdict`,
    )
    await flushAsyncWork()
    progress.verdict = {
      outcome: result.outcome,
      reportedExactError: loadErrors.includes(sourceFailure),
    }
    if (history.outcome === `reject`) {
      if (result.outcome !== `reject` || result.error !== sourceFailure)
        throw new Error(
          `The failed observation lacks the real replay rejection`,
        )
      expect(
        loadErrors,
        `retained demand reports the provider error`,
      ).toContain(sourceFailure)
      reached(`failed-public-observation`)
      capture(`quiet-replay-rejection`, `failed`)
    } else {
      if (result.outcome !== `resolve`)
        throw new Error(`The complete observation lacks a successful replay`)
      reached(`successful-publication`)
      capture(`successful-replay-publication`, `complete`)
    }
  } catch (error) {
    failures.push(error)
  } finally {
    releaseCandidate.resolve()
    releaseDurable.resolve()
    releaseProvider.resolve()
    try {
      subscription?.unsubscribe()
      if (fault?.cleanup && fault.cleanupAt === `unsubscribe`)
        failures.push(fault.cleanupError)
    } catch (error) {
      failures.push(error)
    }
    for (const [label, action] of [
      [`candidate source task`, () => candidateTask?.catch(() => undefined)],
      [`persisted scan`, () => scanTask],
      [
        `Collection cleanup`,
        async () => {
          await collection.cleanup()
          if (fault?.cleanup && fault.cleanupAt !== `unsubscribe`)
            throw fault.cleanupError
        },
      ],
    ] as const) {
      try {
        await atPersistedOracleCheckpoint(Promise.resolve(action()), label)
      } catch (error) {
        failures.push(error)
      }
    }
  }
  if (failures.length)
    console.info(`persisted raw replay observations`, {
      history,
      observations,
      progress,
    })
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1 && primaryComparison) {
    // An explicit primary carrier keeps the original marked cause. The generic
    // assertion adapter still rejects arbitrary mixed AggregateErrors. The
    // receiver's diagnostic witness requires these exact secondary identities.
    throw Object.assign(
      new Error(primaryComparison.message, { cause: primaryComparison }),
      { secondaryFailures: failures.slice(1) },
    )
  }
  if (failures.length > 1)
    throw new AggregateError(
      failures,
      `Raw Collection notification assertion and separate progress/cleanup diagnostics`,
      { cause: failures[0] },
    )
}

// Each generated input takes both provider verdicts through the same source
// transaction and receipt cuts. This constructs the success and rejection
// premises even if a random campaign favors one verdict.
oracleProperty({
  id: `persistence.raw-replay-publication`,
  law: {
    statement: `A full raw subscriber fold agrees with direct reads at each applied source transaction, including truncate and partial replacement during held or failed replay.`,
    authority: `2026-10-30 raw Collection publication decision and the core applied receipt contract.`,
    limits: `Real persisted wrapper, in-memory storage gate, one retained whole-source demand and one replay. The bare and Query Collection receivers judge the same raw law separately.`,
  },
  owns: [`src/persisted.ts`],
  histories: {
    arbitrary: publicSnapshotHistoryArbitrary,
    fixedSeeds: [30102026],
    runs: 12,
    states: [...REACH_STATES, ...requiredPersistedStates],
    constructed: [
      {
        name: `publish while the candidate's durable receipt and replay are held`,
        enters: [...REACH_STATES, ...requiredPersistedStates],
        build: distinguishingPublicSnapshotHistory,
      },
    ],
    fixed: publicSnapshotHistoryExamples.map((history, index) => ({
      name: `historical persisted raw replay ${index + 1}`,
      history,
    })),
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
          await runPersistedHistory({ ...plan.history, outcome }, (state) => {
            observe(state, true)
            observe(`${outcome}: ${state}`, true)
          })
      },
    ),
  check: (_plan, observations, judgment) =>
    requirePublicationReach(
      observations,
      judgment,
      [...REACH_STATES, ...requiredPersistedStates],
      `raw applied publication`,
    ),
  calibrations: [...REACH_STATES, ...requiredPersistedStates].map((state) => ({
    name: `missing persisted receiving cut ${state}`,
    law: `raw applied publication`,
    history: {
      constructed: `publish while the candidate's durable receipt and replay are held`,
    },
    corrupt: (observations: ReadonlyArray<Observation>) =>
      observations.filter(({ checkpoint }) => checkpoint !== state),
  })),
  reached: (_plan, observations) =>
    observations
      .filter(({ value }) => value === true)
      .map(({ checkpoint }) => checkpoint),
  timeout: 90_000,
})

/** Classify the primary comparison independently of later cleanup. The shared
 * assertion adapter deliberately refuses arbitrary mixed runtime aggregates;
 * this receiver must retain its explicit semantic primary without weakening
 * that generic contract. These finite faults expose the receiver's current
 * mixed-aggregate defect before its reporting code changes.
 */
oracleProperty({
  id: `persistence.raw-replay-diagnostic-fidelity`,
  law: {
    statement: `a primary raw publication mismatch stays semantic when later cleanup fails`,
    authority: `ORC-010 failure fidelity and explicit authored comparison marking.`,
    limits: `Real persisted receiver over recording storage, with semantic/runtime/cleanup fault injection.`,
  },
  owns: [`src/persisted.ts`],
  histories: {
    enumerated: [
      ...([`none`, `semantic`, `runtime`] as const).flatMap((kind) =>
        [false, true].map((cleanup) => ({
          kind,
          cleanup,
          cleanupAt: `collection` as const,
        })),
      ),
      ...([`none`, `semantic`, `runtime`] as const).map((kind) => ({
        kind,
        cleanup: true,
        cleanupAt: `unsubscribe` as const,
      })),
    ],
    states: [`persisted diagnostic receiver completed its source protocol`],
  },
  label: ({ kind, cleanup, cleanupAt }) =>
    `${kind} primary, cleanup=${cleanup}${cleanupAt === `unsubscribe` ? ` at unsubscribe` : ``}`,
  resolve: (history) => ({ history }),
  model: ({ history }) =>
    history.kind === `semantic`
      ? `semantic`
      : history.kind === `runtime` || history.cleanup
        ? `driver`
        : `pass`,
  driver: async ({ history }, observe) => {
    const inner = {}
    let classification = `pass`
    let checkpoint: string | undefined
    let reported: unknown
    const cleanupError = new Error(`cleanup sentinel`)
    const entered = new Set<string>()
    try {
      await recordAssertionJudgment(
        `raw applied publication`,
        inner,
        () => {},
        () =>
          runPersistedHistory(
            distinguishingPublicSnapshotHistory(
              publicSnapshotHistoryExamples[0]!,
            ),
            (state) => {
              entered.add(state)
            },
            { ...history, cleanupError },
          ),
      )
      const judgment = recordedAssertionJudgment(inner, [])
      if (judgment.kind === `violation`) {
        classification = `semantic`
        checkpoint = judgment.checkpoint
        reported = judgment.cause
      }
    } catch (error) {
      classification = `driver`
      reported = error
    }
    const containsCleanup = (
      error: unknown,
      seen = new Set<unknown>(),
    ): boolean => {
      if (error === cleanupError) return true
      if (!(error instanceof Error) || seen.has(error)) return false
      seen.add(error)
      return (
        (error instanceof AggregateError &&
          error.errors.some((entry: unknown) =>
            containsCleanup(entry, seen),
          )) ||
        containsCleanup(error.cause, seen) ||
        (`secondaryFailures` in error &&
          Array.isArray(error.secondaryFailures) &&
          error.secondaryFailures.some((entry: unknown) =>
            containsCleanup(entry, seen),
          ))
      )
    }
    if (
      [
        `raw-truncate-applied`,
        `receipt-and-mutex-progressed`,
        `successful-publication`,
      ].every((state) => entered.has(state))
    )
      observe(
        `persisted diagnostic receiver completed its source protocol`,
        true,
      )
    observe(`failure classification`, {
      classification,
      checkpoint,
      cleanupRetained: containsCleanup(reported),
    })
  },
  check: (plan, observations, expected) => {
    if (
      !observations.some(
        ({ checkpoint, value }) =>
          checkpoint ===
            `persisted diagnostic receiver completed its source protocol` &&
          value === true,
      )
    )
      return violation(
        `persisted diagnostic receiver reach`,
        `the source protocol did not complete`,
        `raw publication failure fidelity`,
      )
    const actual = observations.find(
      ({ checkpoint }) => checkpoint === `failure classification`,
    )?.value as
      | {
          classification?: string
          checkpoint?: string
          cleanupRetained?: boolean
        }
      | undefined
    return actual?.classification === expected &&
      actual.cleanupRetained === plan.history.cleanup &&
      (expected !== `semantic` ||
        actual.checkpoint === `raw-truncate-applied-before-candidate`)
      ? pass
      : violation(
          `primary raw publication classification`,
          JSON.stringify({ actual, expected }),
          `raw publication failure fidelity`,
        )
  },
  reached: (_plan, observations) =>
    observations
      .filter(
        ({ checkpoint, value }) =>
          checkpoint ===
            `persisted diagnostic receiver completed its source protocol` &&
          value === true,
      )
      .map(({ checkpoint }) => checkpoint),
  calibrations: [
    {
      name: `a semantic comparison without cleanup must stay semantic`,
      law: `raw publication failure fidelity`,
      history: { enumerated: 2 },
      corrupt: (observations) =>
        observations.map((observation) =>
          observation.checkpoint === `failure classification`
            ? {
                ...observation,
                value: { classification: `driver`, cleanupRetained: false },
              }
            : observation,
        ),
    },
    {
      name: `cleanup alone cannot become a semantic violation`,
      law: `raw publication failure fidelity`,
      history: { enumerated: 1 },
      corrupt: (observations) =>
        observations.map((observation) =>
          observation.checkpoint === `failure classification`
            ? {
                ...observation,
                value: {
                  classification: `semantic`,
                  checkpoint: `raw-truncate-applied-before-candidate`,
                  cleanupRetained: true,
                },
              }
            : observation,
        ),
    },
  ],
  timeout: 90_000,
})
