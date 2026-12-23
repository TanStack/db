/**
 * This oracle owns, for a Query Collection, the raw publication promise of the
 * October 30 decision, checked on raw reads, full-state subscribers and a live
 * query while both replay acquisitions are pending or one later rejects. It
 * owns `src/query.ts`.
 *
 * ```ts
 * a refetch's replacement rows apply while both replay acquisitions are pending // → raw reads and full-state subscribers show every applied transaction
 * one acquisition later rejects                                                 // → retracts no applied write
 * ```
 */
import { QueryClient } from '@tanstack/query-core'
import {
  IR,
  createCollection,
  createLiveQueryCollection,
  createTransaction,
} from '@tanstack/db'
import { expect } from 'vitest'
import { createDeferred } from '../../db/src/deferred.js'
import {
  checkCompletePublicSnapshotObservation,
  checkPublicSnapshotObservation,
  distinguishingPublicSnapshotHistory,
  distinguishingQueryPublicSnapshotHistory,
  expectedPublicSnapshot,
  publicSnapshotHistoryArbitrary,
  publicSnapshotHistoryExamples,
} from '../../db/tests/collection-public-snapshot-oracle.js'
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
import { queryCollectionOptions } from '../src/query.js'
import { flushPromises } from '../../db/tests/utils.js'
import {
  ReplayPublicationModel,
  normalize,
} from '../../db/tests/query/replay-publication-oracle.js'
import type { Observation } from '../../db/tests/oracle-property.js'
import type { PublicRow } from '../../db/tests/query/replay-publication-oracle.js'
import type {
  PublicSnapshotCommit,
  PublicSnapshotHistory,
  PublicSnapshotObservation,
  PublicSnapshotRow,
} from '../../db/tests/collection-public-snapshot-oracle.js'
import type { SyncAppliedReceipt, SyncConfig } from '@tanstack/db'

/**
 * # Do actual Query commits reach every raw Collection observation?
 *
 * The shared model owns the maintainer's 2026-10-30 law: raw Collection reads
 * and a full-state raw subscriber reflect applied source transactions. A later
 * acquisition rejection cannot retract accepted writes. Live-query coherent
 * publication is a separate contract and is not judged by this raw driver.
 *
 * Real QueryClient and queryCollectionOptions author sync transactions. The
 * recorder clones those transaction inputs before forwarding them unchanged.
 * Only the exact core applied receipt advances the model's applied prefix.
 * Query cache reapplications remain explicit transactions; no read or private
 * Query classifier supplies expected row truth. This receives the Collection
 * publication law through Query, not Query result or ownership correctness.
 *
 * Two exact retained demands partition a–d in one raw subscription. A truncate
 * starts replay; both queryFn calls enter before the left result returns while
 * the right remains held. Reads and the subscriber fold are captured at the
 * left result's applied receipt, then again after replay fulfills or rejects.
 * Receipts are forwarded exactly. Progress and exact error identity are checked
 * separately, preserving the first row mismatch through completion and cleanup.
 */

const property = `query-db.collection-public-snapshot`
const states = [
  `initial-real-query-loads-settled`,
  `both-replay-query-functions-entered`,
  `real-query-replay-commit-forwarded`,
  `held-public-snapshot-compared`,
  `successful-replay-progressed`,
  `failed-replay-progressed`,
  `right-result-transaction-held-after-left-applied`,
  `replay-pending-while-right-result-is-unapplied`,
] as const
type ReachState = (typeof states)[number]
type Scope = `left` | `right`
const rowIds = [`a`, `b`, `c`, `d`] as const
const clone = (rows: ReadonlyArray<PublicSnapshotRow>) =>
  rows.map(({ id, value }) => ({ id, value }))

async function progress<T>(work: Promise<T>, boundary: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Query receiving protocol did not progress: ${boundary}`,
              ),
            ),
          2_000,
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function receiveQueryPublicSnapshot(
  history: PublicSnapshotHistory,
  record: (state: ReachState) => void = () => {},
  options: {
    capturedReceiptFailure?: Error
    onCapturedReceipt?: () => void
    holdRightApplication?: boolean
  } = {},
): Promise<void> {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  const predicates = {
    left: new IR.Func(`in`, [new IR.PropRef([`id`]), new IR.Value([`a`, `c`])]),
    right: new IR.Func(`in`, [
      new IR.PropRef([`id`]),
      new IR.Value([`b`, `d`]),
    ]),
  }
  const scopes = new Map<unknown, Scope>([
    [predicates.left, `left`],
    [predicates.right, `right`],
  ])
  const selected = (rows: ReadonlyArray<PublicSnapshotRow>, scope: Scope) =>
    clone(
      rows.filter(({ id }) =>
        scope === `left` ? id === `a` || id === `c` : id === `b` || id === `d`,
      ),
    )
  const gates = {
    left: createDeferred<Array<PublicSnapshotRow>>(),
    right: createDeferred<Array<PublicSnapshotRow>>(),
  }
  // Every controlled rejection is observed, even if teardown retires a fetch.
  void gates.left.promise.catch(() => {})
  void gates.right.promise.catch(() => {})
  const entered = new Set<Scope>()
  const bothEntered = createDeferred<void>()
  const firstCommitted = createDeferred<PublicSnapshotObservation>()
  void firstCommitted.promise.catch(() => {})
  const rightCommitted = createDeferred<void>()
  const releaseMutation = createDeferred<void>()
  let heldMutation: ReturnType<typeof createTransaction> | undefined
  let rightResultApplied = false
  let rightResultPending = false
  const folded = new Map<string | number, PublicSnapshotRow>()
  const errors: Array<unknown> = []
  const receipts: Array<{
    receipt: SyncAppliedReceipt
    state: `pending` | `fulfilled` | `rejected`
  }> = []
  let replaying = false
  let captureNextCommit: Scope | undefined
  let operations!: Parameters<SyncConfig<PublicSnapshotRow>[`sync`]>[0]
  type AuthoredTransaction = {
    truncate?: boolean
    rows: Array<PublicSnapshotRow>
    deleted: Array<PublicSnapshotRow[`id`]>
  }
  let transaction: AuthoredTransaction | undefined
  const committed: Array<{ input: PublicSnapshotCommit; applied: boolean }> = []
  const config = queryCollectionOptions<PublicSnapshotRow>({
    id: `collection-publication-query`,
    queryClient: client,
    queryKey: ({ where }) => {
      const scope = scopes.get(where)
      return scope === undefined
        ? [`collection-publication-query`]
        : [`collection-publication-query`, scope]
    },
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    queryFn: ({ queryKey }) => {
      const scope = queryKey[1]
      if (scope !== `left` && scope !== `right`)
        throw new Error(`Query receiver lost its exact request scope`)
      if (!replaying) return Promise.resolve(selected(history.initial, scope))
      entered.add(scope)
      if (entered.size === 2) bothEntered.resolve()
      return gates[scope].promise.then((rows) => {
        // The next commit is observed only after the held provider returned.
        // Replay startup and cached-result commits cannot open this recorder.
        captureNextCommit = scope
        return rows
      })
    },
  })
  const source = createCollection({
    ...config,
    sync: {
      ...config.sync,
      sync: (params) => {
        const boundary: typeof params = {
          ...params,
          begin: (beginOptions) => {
            transaction = { rows: [], deleted: [] }
            return params.begin(beginOptions)
          },
          write: (message) => {
            if (transaction === undefined)
              throw new Error(`Query authored a write outside a transaction`)
            if (message.type === `delete`) {
              const key = `value` in message ? message.value.id : message.key
              if (!rowIds.some((id) => id === key))
                throw new Error(`Query authored an unknown row key`)
              transaction.deleted.push(key as PublicSnapshotRow[`id`])
            } else transaction.rows.push({ ...message.value })
            return params.write(message)
          },
          truncate: () => {
            if (transaction === undefined)
              throw new Error(`Query authored truncate outside a transaction`)
            transaction.truncate = true
            transaction.rows = []
            transaction.deleted = []
            return params.truncate()
          },
          commit: (signal) => {
            if (transaction === undefined)
              throw new Error(`Query authored commit outside a transaction`)
            // Append before forwarding: truncate can synchronously reenter the
            // adapter and author cached-result transactions in this same call.
            const entry = { input: transaction, applied: false }
            committed.push(entry)
            transaction = undefined
            const capture = captureNextCommit
            captureNextCommit = undefined
            const originalReceipt = params.commit(signal)
            // Diagnostic-only fault injection. The ordinary receiver forwards
            // the exact core receipt, including its identity.
            const receipt =
              capture === `left` && options.capturedReceiptFailure
                ? Promise.resolve(originalReceipt).then(() => {
                    throw options.capturedReceiptFailure
                  })
                : originalReceipt
            if (capture === `left` && options.capturedReceiptFailure)
              options.onCapturedReceipt?.()
            const observed: (typeof receipts)[number] = {
              receipt,
              state: receipt === true ? `fulfilled` : `pending`,
            }
            receipts.push(observed)
            if (capture === `right`) {
              rightResultPending = receipt !== true
              rightCommitted.resolve()
            }
            const applied = () => {
              entry.applied = true
              observed.state = `fulfilled`
              if (capture === `left`) firstCommitted.resolve(observe())
              if (capture === `right`) {
                rightResultApplied = true
                rightResultPending = false
              }
            }
            if (receipt === true) applied()
            else
              void receipt.then(applied, (error: unknown) => {
                observed.state = `rejected`
                if (capture === `left`) firstCommitted.reject(error)
              })
            return receipt
          },
        }
        operations = boundary
        return config.sync.sync(boundary)
      },
    },
  })
  function observe(): PublicSnapshotObservation {
    return {
      appliedCommits: committed
        .filter(({ applied }) => applied)
        .map(({ input }) => ({
          ...input,
          rows: clone(input.rows),
          deleted: [...(input.deleted ?? [])],
        })),
      reads: {
        toArray: clone(source.toArray),
        values: clone([...source.values()]),
      },
      keyedReads: {
        get: rowIds.flatMap((id) => {
          const row = source.get(id)
          return row === undefined
            ? []
            : [[id, { id: row.id, value: row.value }] as const]
        }),
        entries: [...source.entries()].map(
          ([key, row]) => [key, { id: row.id, value: row.value }] as const,
        ),
        subscriber: [...folded].map(([key, row]) => [key, { ...row }] as const),
      },
      foldedRows: clone([...folded.values()]),
      sizes: { size: source.size },
    }
  }
  const subscription = source.subscribeChanges(
    (changes) => {
      for (const change of changes) {
        if (change.type === `delete`) folded.delete(change.key)
        else folded.set(change.key, { ...change.value })
      }
    },
    { includeInitialState: false },
  )
  subscription.on(`loadSubset:error`, ({ error }) => errors.push(error))
  let primary: unknown
  let completion: `unobserved` | `fulfilled` | `rejected` = `unobserved`
  const secondary: Array<unknown> = []
  try {
    const initial: Array<Promise<void>> = []
    for (const scope of [`left`, `right`] as const)
      subscription.requestSnapshot({
        where: predicates[scope],
        refetch: true,
        onLoadSubsetResult: (receipt) => {
          initial.push(Promise.resolve(receipt).then(() => undefined))
        },
      })
    await progress(Promise.all(initial), `initial Query loads`)
    // The shared history starts at the independently established baseline.
    // Initial Query delivery was already awaited; later commits stay explicit.
    committed.length = 0
    record(`initial-real-query-loads-settled`)
    oracleAssertion(`initial raw Query publication`, () =>
      checkPublicSnapshotObservation(history, `initial`, observe()),
    )

    replaying = true
    operations.begin()
    operations.truncate()
    const truncateReceipt = operations.commit()
    if (truncateReceipt !== true) void truncateReceipt.catch(() => {})
    const afterTruncate = observe()
    const replay = subscription.pendingTruncateReplacement
    if (replay === undefined)
      throw new Error(`Query receiver did not enter an authoritative replay`)
    const replayResult = Promise.resolve(replay).then(
      () => {
        completion = `fulfilled`
        oracleAssertion(
          `right result applied at Query replay fulfillment`,
          () => expect(rightResultApplied).toBe(true),
        )
      },
      (error: unknown) => {
        completion = `rejected`
        return error
      },
    )
    await progress(bothEntered.promise, `both replay queryFn entries`)
    record(`both-replay-query-functions-entered`)
    gates.left.resolve(selected(history.replacement, `left`))
    const afterQueryCommit = await progress(
      firstCommitted.promise,
      `first real Query result commit`,
    )
    record(`real-query-replay-commit-forwarded`)
    record(`held-public-snapshot-compared`)
    for (const [checkpoint, snapshot] of [
      [`raw Query publication after applied truncate`, afterTruncate],
      [`raw Query publication after applied partial result`, afterQueryCommit],
    ] as const) {
      try {
        oracleAssertion(checkpoint, () =>
          checkPublicSnapshotObservation(history, `held`, snapshot),
        )
      } catch (error) {
        if (primary === undefined) primary = error
        else secondary.push(error)
      }
    }

    let settledRead: PublicSnapshotObservation | undefined
    const failure = new Error(`Query replacement failed`)
    if (options.holdRightApplication) {
      heldMutation = createTransaction({
        mutationFn: () => releaseMutation.promise,
      })
      void heldMutation.when(`settled`).catch(() => {})
      heldMutation.mutate(() =>
        source.update(`a`, (draft) => {
          draft.value = 101
        }),
      )
    }
    if (history.outcome === `resolve`) {
      gates.right.resolve(selected(history.replacement, `right`))
      if (options.holdRightApplication) {
        await progress(
          rightCommitted.promise,
          `right Query transaction submitted behind mutation`,
        )
        await flushPromises()
        oracleAssertion(`right Query transaction is really unapplied`, () => {
          expect(rightResultPending).toBe(true)
          expect(rightResultApplied).toBe(false)
        })
        record(`right-result-transaction-held-after-left-applied`)
        oracleAssertion(
          `Query replay awaits the right transaction application`,
          () => expect(completion).toBe(`unobserved`),
        )
        record(`replay-pending-while-right-result-is-unapplied`)
        releaseMutation.resolve()
        await heldMutation!.when(`settled`)
      }
    } else gates.right.reject(failure)
    try {
      const rejection = await progress(
        replayResult,
        `replay completion after both provider results`,
      )
      if (history.outcome === `resolve`) {
        record(`successful-replay-progressed`)
        expect(completion, `successful Query replay completion`).toBe(
          `fulfilled`,
        )
        const snapshot = observe()
        settledRead = snapshot
        oracleAssertion(`complete raw Query publication`, () =>
          checkCompletePublicSnapshotObservation(
            history,
            snapshot,
            rightResultApplied,
          ),
        )
      } else {
        record(`failed-replay-progressed`)
        expect(completion, `failed Query replay completion`).toBe(`rejected`)
        expect(
          Object.is(rejection, failure),
          `exact Query replay rejection`,
        ).toBe(true)
        expect(
          errors.some((error) => Object.is(error, failure)),
          `exact Query load error event`,
        ).toBe(true)
        const snapshot = observe()
        settledRead = snapshot
        oracleAssertion(`failed raw Query publication`, () =>
          checkPublicSnapshotObservation(history, `failed`, snapshot),
        )
      }
    } catch (error) {
      secondary.push(error)
    }
    if (primary !== undefined || secondary.length > 0)
      process.stdout.write(
        `${JSON.stringify({ property, history, outcome: history.outcome, entered: [...entered], completion, queryReceipts: receipts.map(({ state }) => state), afterTruncate, heldRead: afterQueryCommit, settledRead, rawPublicationFailed: primary !== undefined, secondaryFailures: secondary.map(String) })}\n`,
      )
  } catch (error) {
    primary ??= error
  } finally {
    releaseMutation.resolve()
    gates.left.resolve([])
    gates.right.resolve([])
    try {
      subscription.unsubscribe()
    } catch (error) {
      secondary.push(error)
    }
    try {
      await source.cleanup()
    } catch (error) {
      secondary.push(error)
    }
    try {
      client.clear()
    } catch (error) {
      secondary.push(error)
    }
  }
  if (primary !== undefined) {
    if (secondary.length === 0) throw primary
    throw new AggregateError(
      [primary, ...secondary],
      `Query public snapshot and later progress failed`,
      { cause: primary },
    )
  }
  if (secondary.length > 0)
    throw new AggregateError(
      secondary,
      `Query replay receiving progress failed`,
      { cause: secondary[0] },
    )
}

oracleProperty({
  id: property,
  law: {
    statement: `Raw Query Collection reads and full-state subscribers reflect every applied source transaction while both replay acquisitions remain pending or one later rejects.`,
    authority: `2026-10-30 raw Collection publication decision and the core applied receipt contract.`,
    limits: `Real QueryClient, two exact retained demands, one left commit before the right answer.`,
  },
  owns: [`src/query.ts`],
  histories: {
    arbitrary: publicSnapshotHistoryArbitrary,
    fixedSeeds: [20261030],
    runs: 60,
    states,
    constructed: [
      {
        name: `apply the left Query transaction with its sibling held`,
        enters: states,
        build: distinguishingQueryPublicSnapshotHistory,
      },
    ],
    fixed: publicSnapshotHistoryExamples.map((history, index) => ({
      name: `historical Query raw replay ${index + 1}`,
      history,
    })),
  },
  resolve: (history) => ({ history }),
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `raw Query applied publication`,
      plan,
      observe,
      async () => {
        for (const outcome of [`resolve`, `reject`] as const)
          await receiveQueryPublicSnapshot(
            { ...plan.history, outcome },
            (state) => observe(state, true),
          )
        await receiveQueryPublicSnapshot(
          {
            ...distinguishingQueryPublicSnapshotHistory(plan.history),
            outcome: `resolve`,
          },
          (state) => observe(state, true),
          { holdRightApplication: true },
        )
      },
    ),
  check: (_plan, observations, judgment) =>
    requirePublicationReach(
      observations,
      judgment,
      states,
      `raw Query applied publication`,
    ),
  calibrations: [
    {
      name: `a coherent left prefix is insufficient for successful replay`,
      law: `raw Query applied publication`,
      history: {
        constructed: `apply the left Query transaction with its sibling held`,
      },
      driver: (
        plan: { history: PublicSnapshotHistory },
        observe: (checkpoint: string, value: unknown) => void,
      ) =>
        recordAssertionJudgment(
          `raw Query applied publication`,
          plan,
          observe,
          () => {
            const history = distinguishingQueryPublicSnapshotHistory(
              plan.history,
            )
            const commits: Array<PublicSnapshotCommit> = [
              { truncate: true, rows: [] },
              {
                rows: history.replacement.filter(
                  ({ id }) => id === `a` || id === `c`,
                ),
              },
            ]
            const rows = expectedPublicSnapshot(history, commits)
            const observation = {
              appliedCommits: commits,
              reads: { toArray: rows },
              foldedRows: rows,
            }
            // This is the old complete check, over the exact same corrupt trace.
            checkPublicSnapshotObservation(history, `complete`, observation)
            observe(
              `old prefix-only complete check accepted a missing right receipt`,
              true,
            )
            oracleAssertion(
              `successful Query replay requires the right applied receipt`,
              () =>
                checkCompletePublicSnapshotObservation(
                  history,
                  observation,
                  false,
                ),
            )
          },
        ),
    },
    ...states.map((state) => ({
      name: `missing Query receiving cut ${state}`,
      law: `raw Query applied publication`,
      history: {
        constructed: `apply the left Query transaction with its sibling held`,
      },
      corrupt: (observations: ReadonlyArray<Observation>) =>
        observations.filter(({ checkpoint }) => checkpoint !== state),
    })),
  ],
  reached: (_plan, observations) =>
    observations
      .filter(({ value }) => value === true)
      .map(({ checkpoint }) => checkpoint),
  timeout: 90_000,
})

const liveProperty = `query-db.collection-live-replay`
const liveStates = [
  `initial-compiled-query-settled`,
  `real-query-replay-provider-held`,
  `ordinary-source-replacement-applied`,
  `held-live-publication-compared`,
  `failed-live-publication-compared`,
  `successful-live-publication-compared`,
  `recovered-live-publication-compared`,
] as const
type LiveReachState = (typeof liveStates)[number]

// Full-result rows and accumulated events are separate public observations.
// Both use the shared graph model; neither may choose its own expected rows.
function checkQueryLiveObservation(
  model: ReplayPublicationModel,
  observations: Record<string, ReadonlyArray<PublicRow>>,
  checkpoint: string,
): void {
  for (const [path, rows] of Object.entries(observations))
    expect(normalize(rows), `${checkpoint}: compiled Query ${path}`).toEqual(
      model.visible.get(`main`),
    )
}

/**
 * This receiver uses the graph owner's complete-result model, not the raw
 * Collection judgment. A real Query acquisition remains held while an ordinary
 * source transaction installs the generated replacement. Those writes are
 * deliberately injected source commits, not a partial backend Query result.
 * Their actual applied receipt settles before the provider returns or rejects.
 * A function-built key names each authored provider revision, so replay has no
 * cached result and must await that acquisition. A held background refetch
 * after an already settled cache replay would not establish this premise.
 * On success the Query result repeats that already established replacement.
 * On failure a later successful replay must recover the same live query.
 *
 * Callback-time reads and the accumulated event fold use the same shared model
 * as drained held, failed and successful reads. No optimistic receipt is held
 * in this bounded receiver. Query's actual result commits and replay completion
 * still await their original receipts. The provider gate establishes the held
 * premise; draining promises merely lets cached synchronous commits finish.
 */
const projectPublicationRows = (rows: ReadonlyArray<PublicSnapshotRow>) =>
  normalize(rows.map(({ id, value }) => ({ id, value, version: 0 })))

async function receiveQueryLiveReplay(
  history: PublicSnapshotHistory,
  record: (state: LiveReachState) => void = () => {},
  withRawSubscriber = false,
): Promise<void> {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
    },
  })
  const project = projectPublicationRows
  const model = new ReplayPublicationModel(project(history.initial))
  model.retire(`peer`)
  type ProviderPhase = `initial` | `replay` | `recovery`
  let providerPhase: ProviderPhase = `initial`
  let providerEntered = createDeferred<void>()
  let providerGate = createDeferred<Array<PublicSnapshotRow>>()
  void providerGate.promise.catch(() => {})
  let operations!: Parameters<SyncConfig<PublicSnapshotRow>[`sync`]>[0]
  const receipts: Array<SyncAppliedReceipt> = []
  const phaseBySignal = new WeakMap<AbortSignal, ProviderPhase>()
  const config = queryCollectionOptions<PublicSnapshotRow>({
    id: `collection-live-replay-query`,
    queryClient: client,
    queryKey: ({ signal }) => {
      const prefix = `collection-live-replay-query`
      if (!signal) return [prefix]
      // Query asks for the base prefix without a concrete load. Keep the
      // requested revision stable when it asks to unload that same attempt.
      const phase = phaseBySignal.get(signal) ?? providerPhase
      phaseBySignal.set(signal, phase)
      return [prefix, phase]
    },
    getKey: ({ id }) => id,
    syncMode: `on-demand`,
    queryFn: () => {
      if (providerPhase === `initial`)
        return Promise.resolve(clone(history.initial))
      providerEntered.resolve()
      return providerGate.promise
    },
  })
  const source = createCollection({
    ...config,
    sync: {
      ...config.sync,
      sync: (params) => {
        operations = {
          ...params,
          commit: (signal) => {
            const receipt = params.commit(signal)
            receipts.push(receipt)
            if (receipt !== true) void receipt.catch(() => {})
            return receipt
          },
        }
        return config.sync.sync(operations)
      },
    },
  })
  const rawFold = new Map<string | number, PublicSnapshotRow>()
  const raw = withRawSubscriber
    ? source.subscribeChanges(
        (changes) => {
          for (const change of changes) {
            if (change.type === `delete`) rawFold.delete(change.key)
            else rawFold.set(change.key, { ...change.value })
          }
        },
        { includeInitialState: false },
      )
    : undefined
  let sourceSubscription: ReturnType<typeof source.subscribeChanges> | undefined
  const originalSubscribe = source.subscribeChanges.bind(source)
  source.subscribeChanges = (callback, options) => {
    const subscription = originalSubscribe(callback, options)
    sourceSubscription = subscription
    return subscription
  }
  const live = createLiveQueryCollection((q) =>
    q
      .from({ row: source })
      .select(({ row }) => ({ id: row.id, value: row.value })),
  )
  const folded = new Map<string | number, PublicSnapshotRow>()
  const failures: Array<unknown> = []
  const observations: Array<{
    checkpoint: string
    read: ReturnType<typeof project>
    fold: ReturnType<typeof project>
  }> = []
  let checking = false
  let checkpoint = `initial`
  const compare = (label: string) => {
    const read = project(live.toArray)
    const fold = project([...folded.values()])
    observations.push({ checkpoint: label, read, fold })
    oracleAssertion(label, () =>
      checkQueryLiveObservation(
        model,
        { directRead: read, subscriberFold: fold },
        label,
      ),
    )
  }
  const subscription = live.subscribeChanges(
    (changes) => {
      for (const change of changes) {
        if (change.type === `delete`) folded.delete(change.key)
        else folded.set(change.key, { ...change.value })
      }
      if (checking) {
        try {
          compare(`callback during ${checkpoint}`)
        } catch (error) {
          failures.push(error)
        }
      }
    },
    { includeInitialState: true },
  )
  let primary: unknown
  const cleanupFailures: Array<unknown> = []
  const completed: Array<{ phase: string; outcome: string }> = []
  try {
    await progress(live.preload(), `initial compiled Query preload`)
    if (raw) {
      const rawAcquired = createDeferred<void>()
      raw.requestSnapshot({
        optimizedOnly: false,
        onLoadSubsetResult: (result) => {
          void Promise.resolve(result).then(
            () => rawAcquired.resolve(),
            rawAcquired.reject,
          )
        },
      })
      await progress(
        rawAcquired.promise,
        `raw subscriber shares the initial Query demand`,
      )
    }
    await flushPromises()
    compare(`initial`)
    checking = true
    record(`initial-compiled-query-settled`)

    const replay = async (outcome: `resolve` | `reject`, recovery: boolean) => {
      providerPhase = recovery ? `recovery` : `replay`
      providerEntered = createDeferred<void>()
      providerGate = createDeferred<Array<PublicSnapshotRow>>()
      void providerGate.promise.catch(() => {})
      const attempt = model.start()
      checkpoint = recovery ? `recovery held` : `replay held`
      operations.begin()
      operations.truncate()
      const truncateReceipt = operations.commit()
      if (truncateReceipt !== true) void truncateReceipt.catch(() => {})
      const pending = sourceSubscription?.pendingTruncateReplacement
      if (pending === undefined)
        throw new Error(`Compiled Query receiver did not enter source replay`)
      let replaySettled = false
      const settlement = Promise.resolve(pending).then(
        () => ({ outcome: `fulfilled` as const }),
        (error: unknown) => ({ outcome: `rejected` as const, error }),
      )
      await progress(
        providerEntered.promise,
        `actual Query replay provider entry`,
      )
      void settlement.then(() => {
        replaySettled = true
      })
      await flushPromises()
      expect(replaySettled, `held provider is a replay participant`).toBe(false)
      record(`real-query-replay-provider-held`)
      const receiptId = `ordinary:${attempt}`
      model.accept(receiptId, project(history.replacement))
      operations.begin()
      for (const id of rowIds)
        if (source.has(id) && !history.replacement.some((row) => row.id === id))
          operations.write({ type: `delete`, key: id })
      for (const value of clone(history.replacement))
        operations.write({
          type: source.has(value.id) ? `update` : `insert`,
          value,
        })
      await progress(
        Promise.resolve(operations.commit()),
        `ordinary replacement applied receipt`,
      )
      model.apply(receiptId)
      record(`ordinary-source-replacement-applied`)
      await flushPromises()
      compare(checkpoint)
      record(`held-live-publication-compared`)
      if (raw) {
        try {
          oracleAssertion(
            `raw fold and compiled graph at the same held Query replay`,
            () =>
              checkPublicSnapshotObservation(history, `held`, {
                appliedCommits: [{ truncate: true, rows: history.replacement }],
                reads: { values: [...source.values()] },
                foldedRows: [...rawFold.values()],
                keyedReads: { subscriber: [...rawFold] },
              }),
          )
        } catch (error) {
          failures.push(error)
        }
      }

      const failure = new Error(`Actual Query replay rejected`)
      // The complete source result already applied. This authored participant
      // settles only now; Query subsequently repeats those rows on success.
      model.settle(attempt, `main`, outcome === `reject`)
      checkpoint = recovery ? `recovery settling` : `${outcome} settling`
      if (outcome === `resolve`)
        providerGate.resolve(clone(history.replacement))
      else providerGate.reject(failure)
      const result = await progress(
        settlement,
        `compiled Query source replay settlement`,
      )
      completed.push({ phase: providerPhase, outcome: result.outcome })
      expect(result.outcome, `actual Query replay outcome`).toBe(
        outcome === `resolve` ? `fulfilled` : `rejected`,
      )
      if (result.outcome === `rejected`)
        expect(
          Object.is(result.error, failure),
          `exact compiled Query replay rejection`,
        ).toBe(true)
      await progress(Promise.all(receipts), `all actual Query applied receipts`)
      await flushPromises()
      checkpoint = recovery
        ? `recovered`
        : outcome === `resolve`
          ? `complete`
          : `failed`
      compare(checkpoint)
      record(
        recovery
          ? `recovered-live-publication-compared`
          : outcome === `resolve`
            ? `successful-live-publication-compared`
            : `failed-live-publication-compared`,
      )
    }
    await replay(history.outcome, false)
    if (history.outcome === `reject`) await replay(`resolve`, true)
    primary = failures[0]
  } catch (error) {
    // A callback can reveal the defect before the next drained read. Keep
    // that first checkpoint and preserve the later assertion separately.
    primary = failures[0] ?? error
    if (error !== primary) failures.push(error)
  } finally {
    checking = false
    providerGate.resolve([])
    for (const cleanup of [
      () => subscription.unsubscribe(),
      () => raw?.unsubscribe(),
      () => live.cleanup(),
      () => source.cleanup(),
      () => client.clear(),
    ]) {
      try {
        await cleanup()
      } catch (error) {
        cleanupFailures.push(error)
      }
    }
    if (primary !== undefined || cleanupFailures.length > 0)
      process.stdout.write(
        `${JSON.stringify({ property: withRawSubscriber ? `query-db.collection-live-and-raw-replay` : liveProperty, history, completed, receiptCount: receipts.length, observations, assertionFailure: primary === undefined ? undefined : String(primary), cleanupFailures: cleanupFailures.map(String) })}\n`,
      )
  }
  if (primary !== undefined) {
    const secondary = [
      ...failures.filter((error) => error !== primary),
      ...cleanupFailures,
    ]
    if (secondary.length === 0) throw primary
    throw new AggregateError(
      [primary, ...secondary],
      `Compiled Query receiving and cleanup failed`,
      { cause: primary },
    )
  }
  if (cleanupFailures.length > 0)
    throw new AggregateError(cleanupFailures, `Compiled Query cleanup failed`, {
      cause: cleanupFailures[0],
    })
}

for (const withRawSubscriber of [false, true]) {
  oracleProperty({
    id: withRawSubscriber
      ? `query-db.collection-live-and-raw-replay`
      : liveProperty,
    law: {
      statement: withRawSubscriber
        ? `A raw subscriber receives applied Query source writes while a compiled consumer of the same source still retains its complete result.`
        : `A compiled Query live result and its subscriber fold retain their last complete graph during a held or failed replay and publish the established replacement after its demand succeeds.`,
      authority: `Live query ARCHITECTURE.md, complete-result publication and subscription-owned replay failure.`,
      limits: `Real QueryClient with a controlled provider and one compiled live query. The raw receiver separately judges per-transaction publication.`,
    },
    owns: [`src/query.ts`],
    histories: {
      arbitrary: publicSnapshotHistoryArbitrary,
      fixedSeeds: [20261030],
      runs: 60,
      states: liveStates,
      constructed: [
        {
          name: `apply a source replacement while the compiled replay is held`,
          enters: liveStates,
          build: distinguishingPublicSnapshotHistory,
        },
      ],
      fixed: publicSnapshotHistoryExamples.map((history, index) => ({
        name: `historical compiled Query replay ${index + 1}`,
        history,
      })),
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(
        `compiled replay publication`,
        plan,
        observe,
        async () => {
          for (const outcome of [`resolve`, `reject`] as const)
            await receiveQueryLiveReplay(
              { ...plan.history, outcome },
              (state) => observe(state, true),
              withRawSubscriber,
            )
        },
      ),
    // ORC-015 requires these cuts on every generated output. Preserve the
    // original semantic mismatch if it also interrupts later reach markers.
    check: (_plan, observations, judgment) =>
      requirePublicationReach(
        observations,
        judgment,
        liveStates,
        `compiled replay publication`,
      ),
    reached: (_plan, observations) =>
      observations
        .filter(({ value }) => value === true)
        .map(({ checkpoint }) => checkpoint),
    calibrations: [
      // Every generated history owes all cuts, independently of campaign totals
      // or the framework's separately registered constructed-history units.
      ...liveStates.map((state) => ({
        name: `missing compiled Query receiving cut ${state}`,
        law: `compiled replay publication`,
        history: {
          constructed: `apply a source replacement while the compiled replay is held`,
        },
        corrupt: (observations: ReadonlyArray<Observation>) =>
          observations.filter(({ checkpoint }) => checkpoint !== state),
      })),
      ...(withRawSubscriber
        ? []
        : [
            {
              name: `rejects an early compiled graph publication while the provider is held`,
              law: `compiled replay publication`,
              difference: `compiled Query subscriberFold`,
              history: {
                constructed: `apply a source replacement while the compiled replay is held`,
              },
              driver: (
                plan: { history: PublicSnapshotHistory },
                observe: (checkpoint: string, value: unknown) => void,
              ) =>
                recordAssertionJudgment(
                  `compiled replay publication`,
                  plan,
                  observe,
                  () => {
                    const initial = projectPublicationRows(plan.history.initial)
                    const changed = projectPublicationRows(
                      plan.history.replacement,
                    )
                    const model = new ReplayPublicationModel(initial)
                    model.retire(`peer`)
                    model.start()
                    model.accept(`applied while held`, changed)
                    model.apply(`applied while held`)
                    oracleAssertion(`replay held`, () =>
                      checkQueryLiveObservation(
                        model,
                        { subscriberFold: changed },
                        `replay held`,
                      ),
                    )
                  },
                ),
            },
          ]),
    ],
    timeout: 90_000,
  })
}

/** A rejected captured receipt must identify its own error, rather than the
 * receiver's progress timer. This fault-injected application tests the driver
 * diagnostics; it does not assert a provider conformance law. Leave the
 * rejection handler unchanged until this witness records its RED.
 */
oracleProperty({
  id: `query-db.collection-publication-receipt-diagnostics`,
  law: {
    statement: `a captured application rejection survives at the receipt checkpoint`,
    authority: `ORC-010; the raw Query receiver's applied-receipt checkpoint.`,
    limits: `A deliberately rejected captured left receipt with real Query startup and cleanup.`,
  },
  owns: [`src/query.ts`],
  histories: {
    enumerated: [`captured left receipt rejects`] as const,
    states: [`captured Query receipt rejection injected`],
  },
  resolve: (history) => ({ history }),
  model: () => true,
  driver: async (_plan, observe) => {
    const failure = new Error(`captured receipt sentinel`)
    let reported: unknown
    try {
      await receiveQueryPublicSnapshot(
        distinguishingQueryPublicSnapshotHistory(
          publicSnapshotHistoryExamples[0]!,
        ),
        () => {},
        {
          capturedReceiptFailure: failure,
          onCapturedReceipt: () =>
            observe(`captured Query receipt rejection injected`, true),
        },
      )
    } catch (error) {
      reported = error
    }
    const contains = (error: unknown, seen = new Set<unknown>()): boolean => {
      if (error === failure) return true
      if (!(error instanceof Error) || seen.has(error)) return false
      seen.add(error)
      return (
        (error instanceof AggregateError &&
          error.errors.some((entry: unknown) => contains(entry, seen))) ||
        contains(error.cause, seen)
      )
    }
    observe(`captured receipt error retained`, contains(reported))
  },
  check: (_plan, observations, expected) =>
    observations.some(
      ({ checkpoint, value }) =>
        checkpoint === `captured receipt error retained` && value === expected,
    )
      ? pass
      : violation(
          `captured receipt rejection`,
          `the original receipt error was replaced by progress/cleanup diagnostics`,
          `captured receipt error fidelity`,
        ),
  reached: (_plan, observations) =>
    observations
      .filter(
        ({ checkpoint, value }) =>
          checkpoint === `captured Query receipt rejection injected` &&
          value === true,
      )
      .map(({ checkpoint }) => checkpoint),
  calibrations: [
    {
      name: `a receipt error replaced by a timeout is rejected`,
      law: `captured receipt error fidelity`,
      history: { enumerated: 0 },
      corrupt: (observations) =>
        observations.map((observation) =>
          observation.checkpoint === `captured receipt error retained`
            ? { ...observation, value: false }
            : observation,
        ),
    },
  ],
  timeout: 15_000,
})
