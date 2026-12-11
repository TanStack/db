/**
 * Replacement rows and readiness are independent sync observations. A truncate
 * promises readiness by default; markReady:false preserves the current status.
 * This owner supplies the core boundary required by the IndexedDB retirement
 * model. It does not change the optimistic history model's row/settlement laws.
 *
 * The reference fold is a sequence of authored replacements and status signals.
 * Every last truncate in one source transaction supplies that replacement's
 * readiness intent. Repeated transactions compose in publication order. We
 * cross initial loading/ready, all two-truncate intent pairs, and a held
 * optimistic transaction. Checks run inside public notifications as well as
 * after commit, so transient false readiness cannot hide behind a later status.
 *
 * A loading error is final for its sync run, so a replacement cannot restore
 * readiness in that run. A restart begins a new sync run. The initial-status
 * cells below cover loading and ready; source-health owns the loading-error law.
 */
import { fc } from '@fast-check/vitest'
import { expect } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { Func, PropRef, Value } from '../src/query/ir.js'
import { oracleProperty, pass, violation } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import type { Observation, Verdict } from './oracle-config.js'
import type { SyncConfig } from '../src/types.js'

type Row = { id: number; value: string }
type Sync = Parameters<SyncConfig<Row, number>['sync']>[0]
type Intent = undefined | boolean
const intents: Array<Intent> = [undefined, true, false]
const cells = (['loading', 'ready'] as const).flatMap((status) =>
  [false, true].flatMap((held) =>
    intents.flatMap((first) =>
      intents.map((last) => ({ status, held, first, last })),
    ),
  ),
)
// The model: an authored replacement with `markReady: false` keeps the
// current status; every other final intent makes the collection ready.
function expectedReplacementStatus(
  status: (typeof cells)[number][`status`],
  last: Intent,
): string {
  return last === false ? status : 'ready'
}

// The check: every publication, and the committed status, follow the model.
function expectReplacementStatus(
  committed: string,
  observed: ReadonlyArray<string>,
  expectedStatus: string,
): void {
  expect.soft(committed).toBe(expectedStatus)
  expect
    .soft(
      observed.every((value) => value === expectedStatus),
      'status at publication',
    )
    .toBe(true)
}

// The model for reentrant batches: the final intent alone decides the status.
// A `false` intent leaves the Collection loading; any other ends ready.
function expectReentrantStatuses(
  committed: string,
  statuses: ReadonlyArray<string>,
  last: Intent,
): void {
  expect(committed).toBe(last === false ? 'loading' : 'ready')
  expect(statuses).toEqual(last === false ? [] : ['ready'])
}

// The original replacement-readiness case, unchanged: it drives production
// and compares each cut with the model above.
async function runReplacementCell({
  status,
  held,
  first,
  last,
}: (typeof cells)[number]): Promise<void> {
  let sync!: Sync
  const finish = createDeferred<void>()
  const c = createCollection<Row, number>({
    getKey: (row) => row.id,
    startSync: true,
    gcTime: Infinity,
    sync: {
      sync: (params) => {
        sync = params
      },
    },
    onInsert: () => finish.promise,
  })
  const observed: Array<string> = []
  const stop = c.subscribeChanges(() => {
    observed.push(c.status)
  })
  c.on('status:change', ({ status: next }) => {
    observed.push(next)
  })
  try {
    sync.begin()
    sync.write({ type: 'insert', value: { id: 1, value: 'initial' } })
    sync.commit()
    if (status === 'ready') sync.markReady()
    // Loading admits edits after sync entry.
    const optimistic = held
      ? c.insert({ id: 9, value: 'optimistic' })
      : undefined
    observed.length = 0
    // Structural callable widening makes the pre-fix run reach assertions:
    // an ignored option is a semantic failure, never a compiler-error witness.
    const truncate: (options?: { markReady?: boolean }) => void = sync.truncate
    sync.begin()
    truncate(first === undefined ? undefined : { markReady: first })
    sync.write({ type: 'insert', value: { id: 2, value: 'discarded' } })
    truncate(last === undefined ? undefined : { markReady: last })
    sync.write({ type: 'insert', value: { id: 3, value: 'replacement' } })
    const receipt = sync.commit()
    const expectedStatus = expectedReplacementStatus(status, last)
    expectReplacementStatus(c.status, observed, expectedStatus)
    expect(
      [...c.base.values()].map((row) => ({ id: row.id, value: row.value })),
    ).toEqual([{ id: 3, value: 'replacement' }])
    await receipt
    if (held) expect(c.get(9)?.value).toBe('optimistic')
    finish.resolve()
    await optimistic?.when(`settled`)
    expect.soft(c.status).toBe(expectedStatus)
    // A later independent ordinary replacement is ready.
    sync.begin()
    sync.truncate()
    sync.commit()
    expect(c.status).toBe('ready')
    expect(c.size).toBe(0)
  } finally {
    finish.resolve()
    stop.unsubscribe()
    await c.cleanup()
  }
}

// What this oracle owns: the gap report judges how a truncate's replacement
// rows set the Collection's readiness, in the sync path of sync.ts, by this
// file's tests.
oracleProperty<(typeof cells)[number], Verdict>({
  id: `truncate-readiness.replacement-intent`,
  law: {
    statement: `A truncate's replacement makes the Collection ready unless its final authored intent is markReady:false, which keeps the current status, at every publication and after commit.`,
    authority: `Sync truncate readiness contract stated above, the core boundary required by the IndexedDB retirement model`,
    limits: `Initial loading or ready status, every pair of two truncate intents in one transaction, and an optional held optimistic transaction.`,
  },
  owns: [`src/collection/sync.ts`],
  histories: cells,
  label: (cell) =>
    `replacement readiness follows the final authored intent: ${JSON.stringify(cell)}`,
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `truncate-readiness.replacement-intent`,
      plan,
      observe,
      () => runReplacementCell(plan),
    ),
  check: forwardAssertionJudgment,
})

// Reentrant commits queue behind the publication currently notifying observers.
// Their final replacement determines the next published batch, including its
// readiness intent. An earlier replaced snapshot must not make that batch ready.
// The Collection starts loading, so only a replacement can make it ready.
const reentrantPairs = intents.flatMap((first) =>
  intents.map((last) => ({ first, last })),
)

async function runReentrantPair({
  first,
  last,
}: (typeof reentrantPairs)[number]): Promise<void> {
  let sync!: Sync
  const c = createCollection<Row, number>({
    getKey: (row) => row.id,
    startSync: true,
    gcTime: Infinity,
    sync: {
      sync: (params) => {
        sync = params
      },
    },
  })
  let entered = false
  const receipts: Array<ReturnType<Sync['commit']>> = []
  const statuses: Array<string> = []
  c.on('status:change', ({ status }) => {
    statuses.push(status)
  })
  const subscription = c.subscribeChanges(() => {
    if (entered) return
    entered = true
    for (const [index, markReady] of [first, last].entries()) {
      sync.begin()
      sync.truncate(markReady === undefined ? undefined : { markReady })
      sync.write({
        type: 'insert',
        value: { id: index + 2, value: 'replacement' },
      })
      receipts.push(sync.commit())
    }
  })
  try {
    sync.begin()
    sync.write({ type: 'insert', value: { id: 1, value: 'trigger' } })
    sync.commit()
    await Promise.all(receipts)
    expect(entered).toBe(true)
    expectReentrantStatuses(c.status, statuses, last)
    expect([...c.keys()]).toEqual([3])
  } finally {
    subscription.unsubscribe()
    await c.cleanup()
  }
}

oracleProperty<(typeof reentrantPairs)[number], Verdict>({
  id: `truncate-readiness.reentrant-batches`,
  law: {
    statement: `Reentrant replacement commits queue behind the current publication, and the final replacement's readiness intent alone decides the next batch's status.`,
    authority: `Sync truncate readiness contract stated above, the core boundary required by the IndexedDB retirement model`,
    limits: `Every pair of readiness intents for two reentrant replacement transactions on a loading Collection.`,
  },
  owns: [`src/collection/sync.ts`],
  histories: reentrantPairs,
  label: (pair) =>
    `composes readiness of reentrant replacement batches: ${JSON.stringify(pair)}`,
  model: recordedAssertionJudgment,
  driver: (plan, observe) =>
    recordAssertionJudgment(
      `truncate-readiness.reentrant-batches`,
      plan,
      observe,
      () => runReentrantPair(plan),
    ),
  check: forwardAssertionJudgment,
})

/**
 * A truncate's callback may synchronously start cleanup. Acceptance of the
 * source transaction still owes settlement (application or cleanup abandonment),
 * but cleanup discards that run's
 * rows and readiness authority. A later run owns its own rows. This is the
 * composition of the accepted-sync-transaction and cleanup-start glossary
 * laws, not a second source transaction model.
 *
 * The grammar crosses the public truncate notification, the direct
 * subscription's loading notification, and an old row's ordinary value getter
 * during delete-prefix enrichment with immediate or held adapter cleanup. That
 * receiving path first applies an equal full-row source update with a fresh
 * raw row instance. Its stable value getter changes no public data, but the new
 * instance invalidates an older enriched snapshot. Cleanup from the later
 * prefix read must not deliver an old deletion to the surviving subscription.
 * The transaction may contain replacement rows. Restart happens after cleanup
 * settles or from its terminal status callback. The latter can queue a new
 * transaction before the retired commit returns. Controls retain the run.
 * The subscriber's folded rows are separate from source rows. Cleanup sends
 * no deletes to a surviving direct subscription. It keeps its prior public
 * rows until a restarted run's fresh replay replaces them. Comparing that
 * replica catches omitted callbacks as well as incoherent deltas.
 * No browser, durable provider or dependent live-query premise is supplied.
 */
type ReentryReceiver = `truncate` | `subscription` | `old row getter`
type ReentryEnd = `retain` | `cleanup` | `restart after` | `restart at terminal`
type CleanupReentryHistory = {
  receiver: ReentryReceiver
  end: ReentryEnd
  held: boolean
  writes: boolean
  successor: `ready row` | `loading row` | `loading empty`
  id: number
  value: number
}
const cleanupReentryReceivers = [
  `truncate`,
  `subscription`,
  `old row getter`,
] as const
const cleanupReentryEnds = [
  `retain`,
  `cleanup`,
  `restart after`,
  `restart at terminal`,
] as const
const cleanupReentryState = (
  history: Pick<
    CleanupReentryHistory,
    `receiver` | `end` | `held` | `writes` | `successor`
  >,
) =>
  `${history.receiver}/${history.end}/${history.held ? `held` : `immediate`}/${history.writes ? `replacement rows` : `empty replacement`}/${history.successor}`
const cleanupReentryShapes = cleanupReentryReceivers.flatMap((receiver) =>
  cleanupReentryEnds.flatMap((end) =>
    (end === `retain` ? [false] : [false, true]).flatMap((held) =>
      [false, true].flatMap((writes) =>
        (end.startsWith(`restart`)
          ? ([`ready row`, `loading row`, `loading empty`] as const)
          : ([`ready row`] as const)
        ).map((successor) => ({ receiver, end, held, writes, successor })),
      ),
    ),
  ),
)
const cleanupReentryStates = cleanupReentryShapes.map(cleanupReentryState)
const cleanupReentryOptimisticState = `optimistic rollback after empty restart`
const exercisesEmptyRestart = (
  history: Pick<CleanupReentryHistory, `end` | `successor`>,
) => history.end.startsWith(`restart`) && history.successor === `loading empty`
const requiredCleanupReentry = new WeakMap<CleanupReentryHistory, string>()
const cleanupReentryLaw = `Cleanup from a replacement callback retires the run's remaining readiness, writes and publications; its receipt settles by application or cleanup abandonment, and a restarted run keeps only its own state. An active synchronous application returns true; a causally queued or cleanup-abandoned application preserves its promise receipt. An empty restarted run admits optimistic changes and drops them when their handler settles, before its first source commit.`
const cleanupReentryReachLaw = `Every cleanup-reentry construction enters its selected replacement callback before the accepted commit returns.`
const cleanupReentryOptimisticReachLaw = `Every constructed empty restart exercises an optimistic mutation through handler settlement before its first source commit.`
const cleanupReentryConstructions = cleanupReentryShapes.flatMap((shape) =>
  Array.from({ length: 5 }, (_, index) => ({
    name: `${cleanupReentryState(shape)}/${index}`,
    enters: [
      cleanupReentryState(shape),
      ...(exercisesEmptyRestart(shape) ? [cleanupReentryOptimisticState] : []),
    ],
    build(sample: CleanupReentryHistory) {
      const history = { ...sample, ...shape }
      requiredCleanupReentry.set(history, cleanupReentryState(shape))
      return history
    },
  })),
)

oracleProperty({
  id: `truncate-readiness.cleanup-reentry`,
  law: {
    statement: cleanupReentryLaw,
    authority: `SyncConfig.commit's accepted transaction and applied receipt contract in src/types.ts; live-query ARCHITECTURE.md Source cancellation and applied settlement, and the synchronous initial-result cut; contributing glossary cleanup and cleanup-start terms; optimistic-history-oracle.ts's optimistic-overlay/handler-settlement contract; the existing replacement/readiness contract stated above.`,
    limits: `One ready on-demand source Collection, one acquiring direct subscription and one non-acquiring source-event observer, one truncate transaction with zero or one replacement row, two synchronous public callback receivers and an old-row ordinary getter after an equal full-row source update, immediate or explicitly held adapter cleanup, and one optional restart. An empty restart composes one rejected optimistic insertion before any successor source commit. No persistence wrapper, real-host closure, concurrent optimistic requests or dependent query is modeled.`,
  },
  owns: [
    `src/collection/state.ts#CollectionStateManager.commitNextPendingTransactionBatch`,
    `src/collection/lifecycle.ts#CollectionLifecycleManager.cleanup`,
    `src/collection/sync.ts`,
  ],
  histories: {
    arbitrary: fc
      .record({
        receiver: fc.constantFrom(...cleanupReentryReceivers),
        end: fc.constantFrom(...cleanupReentryEnds),
        held: fc.boolean(),
        writes: fc.boolean(),
        successor: fc.constantFrom(
          `ready row` as const,
          `loading row` as const,
          `loading empty` as const,
        ),
        id: fc.integer({ min: 1, max: 100 }),
        value: fc.integer({ min: -100, max: 100 }),
      })
      .map(
        (history): CleanupReentryHistory => ({
          ...history,
          held: history.end === `retain` ? false : history.held,
          successor: history.end.startsWith(`restart`)
            ? history.successor
            : `ready row`,
        }),
        (history: unknown) => {
          const candidate = history as CleanupReentryHistory | null
          if (
            candidate === null ||
            typeof candidate !== `object` ||
            typeof candidate.end !== `string` ||
            (candidate.end === `retain` && candidate.held) ||
            (!candidate.end.startsWith(`restart`) &&
              candidate.successor !== `ready row`)
          )
            throw new Error(`Not a legal cleanup-reentry history`)
          return candidate
        },
      ),
    runs: 20,
    fixedSeeds: [2326],
    fixed: [
      {
        name: `default truncate cleanup from subscription loading`,
        history: {
          receiver: `subscription`,
          end: `cleanup`,
          held: false,
          writes: false,
          successor: `ready row`,
          id: 1,
          value: 1,
        },
      },
      {
        name: `prefix cleanup retains the subscriber snapshot`,
        history: {
          receiver: `old row getter`,
          end: `cleanup`,
          held: false,
          writes: false,
          successor: `ready row`,
          id: 1,
          value: 0,
        },
      },
      {
        name: `prefix cleanup keeps held teardown retired`,
        history: {
          receiver: `old row getter`,
          end: `cleanup`,
          held: true,
          writes: true,
          successor: `ready row`,
          id: 1,
          value: 0,
        },
      },
      {
        name: `prefix restart admits no retired truncate announcement`,
        history: {
          receiver: `old row getter`,
          end: `restart at terminal`,
          held: false,
          writes: true,
          successor: `ready row`,
          id: 1,
          value: 0,
        },
      },
      {
        name: `prefix restart permits optimistic settlement before source rows`,
        history: {
          receiver: `old row getter`,
          end: `restart at terminal`,
          held: false,
          writes: true,
          successor: `loading empty`,
          id: 1,
          value: 0,
        },
      },
    ],
    states: [...cleanupReentryStates, cleanupReentryOptimisticState],
    constructed: cleanupReentryConstructions,
  },
  resolve(history) {
    return {
      ...history,
      requiredState:
        requiredCleanupReentry.get(history) ?? cleanupReentryState(history),
      initial: { id: history.id, value: `initial ${history.value}` },
      replacement: {
        id: history.id,
        value: `replacement ${history.value}`,
      },
      restarted: { id: history.id + 2, value: `restart ${history.value}` },
      followup: { id: history.id + 4, value: `followup ${history.value}` },
      optimistic: { id: history.id + 6, value: `optimistic ${history.value}` },
      exercisesOptimistic: exercisesEmptyRestart(history),
    }
  },
  model({
    receiver,
    end,
    held,
    writes,
    successor,
    initial,
    replacement,
    restarted,
    followup,
    optimistic,
    exercisesOptimistic,
    value,
  }) {
    const restarts = end.startsWith(`restart`)
    const successorHasCommit = successor !== `loading empty`
    const readySuccessor = successor === `ready row`
    const retainedRows = writes ? [replacement] : []
    const successorRows = successorHasCommit ? [restarted] : []
    const afterCleanupRows = restarts ? successorRows : []
    const insideRestart = end === `restart at terminal` && !held
    const terminalEvents = [
      `cleaned-up`,
      ...(restarts ? [`loading`, ...(readySuccessor ? [`ready`] : [])] : []),
    ]
    const metadata = (current: boolean, kept: boolean) => ({
      oldRow: kept ? `old ${value}` : null,
      currentRow: current && successorHasCommit ? `current ${value}` : null,
      collection: kept
        ? [{ key: `retired`, value }]
        : current && successorHasCommit
          ? [{ key: `current`, value }]
          : [],
    })
    // Raw receipt carriers matter before awaiting them: literal true keeps
    // source delivery synchronous. Only a successor committed while the old
    // drain is still active is causally queued in this grammar.
    const snapshot = (
      current: boolean,
      kept: boolean,
      status: string,
      events: Array<string>,
      replicaRows: Array<Row>,
    ) => ({
      rows: kept ? retainedRows : current ? successorRows : [],
      status,
      starts: current ? 2 : 1,
      sourceEvents: events,
      coherentBatches: true,
      staleBatches: [],
      prefixAnnouncements:
        receiver === `old row getter` ? (end === `retain` ? 1 : 0) : undefined,
      replicaRows,
      subscriptionStatus: `ready`,
      replayPending: false,
      metadata: metadata(current, kept),
      runReceipts: current
        ? [`applied`, successorHasCommit ? `applied` : `absent`]
        : [`applied`],
      runReceiptKinds: current
        ? [
            `true`,
            successorHasCommit
              ? insideRestart
                ? `promise`
                : `true`
              : `absent`,
          ]
        : [`true`],
    })
    // Acceptance does not prove applied settlement. A fulfilled receipt needs
    // the complete replacement's source rows, metadata and source events
    // to have been visible before cleanup. Otherwise cleanup abandons it and
    // owes AbortError. The driver records that public callback-entry cut.
    const returnedStatus = insideRestart
      ? readySuccessor
        ? `ready`
        : `loading`
      : end === `retain` || held
        ? `ready`
        : `cleaned-up`
    const settledStatus =
      end === `retain`
        ? `ready`
        : restarts
          ? readySuccessor
            ? `ready`
            : `loading`
          : `cleaned-up`
    const returnedEvents =
      end === `retain` || held
        ? []
        : insideRestart
          ? terminalEvents
          : [`cleaned-up`]
    const settledEvents = end === `retain` ? [] : terminalEvents
    const settled = snapshot(
      restarts,
      end === `retain`,
      settledStatus,
      settledEvents,
      end === `retain` ? retainedRows : restarts ? successorRows : [initial],
    )
    const current = end === `retain` || restarts
    const returned = snapshot(
      insideRestart,
      end === `retain`,
      returnedStatus,
      returnedEvents,
      end === `retain`
        ? retainedRows
        : insideRestart
          ? successorRows
          : [initial],
    )
    return {
      appliedReplacement: {
        rows: retainedRows,
        sourceEventRows: retainedRows,
        metadata: metadata(false, true),
      },
      // Before reacquisition's barrier settles, the unfiltered direct
      // subscription may already have received the new run's ordinary row.
      // Neither pending alternative treats absence as authoritative yet.
      returnedAwaitingReplays: insideRestart
        ? [
            [initial],
            ...(successorHasCommit ? [[initial, restarted]] : []),
          ].flatMap((replicaRows) =>
            [false, true].map((replayPending) => ({
              ...returned,
              replicaRows,
              subscriptionStatus: `loadingSubset`,
              replayPending,
            })),
          )
        : [],
      returned,
      settled,
      obsolete: settled,
      // The optimistic-history contract is an overlay: the admitted row is
      // immediately visible, then handler rejection restores the source base.
      ...(exercisesOptimistic
        ? {
            [`optimistic pending`]: {
              ...settled,
              rows: [optimistic],
              replicaRows: [optimistic],
            },
            [`optimistic settled`]: settled,
          }
        : {}),
      followup: {
        ...settled,
        rows: current
          ? [
              ...(end === `retain` ? retainedRows : afterCleanupRows),
              followup,
            ].sort((left, right) => left.id - right.id)
          : [],
        status: current ? `ready` : `cleaned-up`,
        sourceEvents:
          restarts && !readySuccessor
            ? [...settledEvents, `ready`]
            : settledEvents,
        followupReceipt: current ? `applied` : `absent`,
        followupReceiptKind: current ? `true` : `absent`,
        replicaRows: current
          ? [
              ...(end === `retain` ? retainedRows : successorRows),
              followup,
            ].sort((left, right) => left.id - right.id)
          : [initial],
      },
    }
  },
  async driver(plan, observe) {
    type ReentryRow = typeof plan.initial
    type ReentrySync = Parameters<SyncConfig<ReentryRow, number>[`sync`]>[0]
    type Receipt = { value: string; kind: `absent` | `true` | `promise` }
    const cleanupGate = createDeferred<void>()
    const optimisticGate = createDeferred<void>()
    const restartedReady = createDeferred<void>()
    const runs: Array<ReentrySync> = []
    const runReceipts: Array<Receipt> = []
    const sourceEvents: Array<string> = []
    const replica = new Map<number, ReentryRow>()
    const staleBatches: Array<unknown> = []
    let coherentBatches = true
    let cleanupStarted = false
    let cleanup: Promise<void> | undefined
    let armed = false
    const callbackFacts = { count: 0, beforeReturn: false }
    let prefixAnnouncements = 0
    let commitReturned = false
    const track = (
      receipt: ReturnType<ReentrySync[`commit`]>,
      state: Receipt,
    ) => {
      state.kind = receipt === true ? `true` : `promise`
      if (receipt === true) state.value = `applied`
      else
        void receipt.then(
          () => {
            state.value = `applied`
          },
          (error: unknown) => {
            state.value = error instanceof Error ? error.name : String(error)
          },
        )
    }
    const drain = async () => {
      for (let index = 0; index < 8; index++) await Promise.resolve()
    }
    const source = createCollection<ReentryRow, number>({
      id: `truncate-cleanup-reentry`,
      getKey: (row) => row.id,
      syncMode: `on-demand`,
      gcTime: Infinity,
      onInsert: () => optimisticGate.promise,
      sync: {
        rowUpdateMode: plan.receiver === `old row getter` ? `full` : `partial`,
        sync(sync) {
          runs.push(sync)
          const receipt: Receipt = { value: `absent`, kind: `absent` }
          runReceipts.push(receipt)
          if (runs.length === 1 || plan.successor !== `loading empty`) {
            sync.begin()
            sync.write({
              type: `insert`,
              value: runs.length === 1 ? plan.initial : plan.restarted,
            })
            if (runs.length > 1) {
              sync.metadata!.row.set(plan.restarted.id, `current ${plan.value}`)
              sync.metadata!.collection.set(`current`, plan.value)
            }
            receipt.value = `pending`
            track(sync.commit(), receipt)
          }
          if (runs.length === 1 || plan.successor === `ready row`)
            sync.markReady()
          return {
            loadSubset: () => true,
            cleanup: () => (plan.held ? cleanupGate.promise : undefined),
          }
        },
      },
    })
    const subscription = source.subscribeChanges(
      (changes) => {
        const batch = changes.map((change) => ({
          type: change.type,
          key: change.key,
          value: { id: change.value.id, value: change.value.value },
          ...(change.type === `update` && change.previousValue
            ? {
                previousValue: {
                  id: change.previousValue.id,
                  value: change.previousValue.value,
                },
              }
            : {}),
        }))
        if (
          cleanupStarted &&
          batch.length > 0 &&
          (runs.length === 1 ||
            batch.some(({ value }) => value.value === plan.replacement.value))
        )
          staleBatches.push(batch)
        for (const change of changes) {
          if (change.type === `insert`) {
            if (replica.has(change.key)) coherentBatches = false
            replica.set(change.key, {
              id: change.value.id,
              value: change.value.value,
            })
          } else if (change.type === `delete`) {
            if (!replica.has(change.key)) coherentBatches = false
            replica.delete(change.key)
          } else {
            if (
              !replica.has(change.key) ||
              replica.get(change.key)?.value !== change.previousValue?.value
            )
              coherentBatches = false
            replica.set(change.key, {
              id: change.value.id,
              value: change.value.value,
            })
          }
        }
        observe(`callback`, { batch, rows: [...replica.values()] })
      },
      { includeInitialState: false },
    )
    const where = new Func(`eq`, [
      new PropRef([`id`]),
      new Value(plan.initial.id),
    ])
    subscription.requestSnapshot({ where })
    // This observer requests no provider demand and has no replay barrier.
    // Its rows receive source transaction events, independently of the demand
    // subscription's publication barrier and retained public snapshot.
    const sourceEventRows = new Map(
      [...source.values()].map((row) => [
        row.id,
        { id: row.id, value: row.value },
      ]),
    )
    const sourceObserver = source.subscribeChanges(
      (changes) => {
        for (const change of changes) {
          if (change.type === `delete`) sourceEventRows.delete(change.key)
          else
            sourceEventRows.set(change.key, {
              id: change.value.id,
              value: change.value.value,
            })
        }
      },
      { includeInitialState: false, deferAcquisition: true },
    )
    const onReplacement = () => {
      if (!armed) return
      armed = false
      callbackFacts.count++
      callbackFacts.beforeReturn = !commitReturned
      if (plan.end !== `retain`) {
        const { rows, metadata } = snapshot()
        observe(`cleanup entry`, {
          rows,
          sourceEventRows: [...sourceEventRows.values()].sort(
            (left, right) => left.id - right.id,
          ),
          metadata,
        })
        cleanupStarted = true
        cleanup = source.cleanup()
      }
    }
    const stopTruncate = source.on(`truncate`, () => {
      prefixAnnouncements++
      if (plan.receiver === `truncate`) onReplacement()
    })
    const stopLoading = subscription.on(`status:loadingSubset`, () => {
      if (plan.receiver === `subscription`) onReplacement()
    })
    const stopStatus = source.on(`status:change`, ({ status }) => {
      sourceEvents.push(status)
      if (status === `cleaned-up` && plan.end === `restart at terminal`)
        source.startSyncImmediate()
    })
    const snapshot = () => {
      const current = runs[runs.length - 1]!
      return {
        rows: [...source.values()]
          .map(({ id, value }) => ({ id, value }))
          .sort((left, right) => left.id - right.id),
        status: source.status,
        starts: runs.length,
        sourceEvents: [...sourceEvents],
        coherentBatches,
        staleBatches: [...staleBatches],
        prefixAnnouncements:
          plan.receiver === `old row getter` ? prefixAnnouncements : undefined,
        replicaRows: [...replica.values()].sort(
          (left, right) => left.id - right.id,
        ),
        subscriptionStatus: subscription.status,
        replayPending: subscription.pendingTruncateReplacement !== undefined,
        metadata: {
          oldRow: current.metadata!.row.get(plan.initial.id) ?? null,
          currentRow: current.metadata!.row.get(plan.restarted.id) ?? null,
          collection: current
            .metadata!.collection.list()
            .map(({ key, value }) => ({ key, value }))
            .sort((left, right) => left.key.localeCompare(right.key)),
        },
        runReceipts: runReceipts.map(({ value }) => value),
        runReceiptKinds: runReceipts.map(({ kind }) => kind),
      }
    }
    const stopReady = subscription.on(`status:ready`, () => {
      if (runs.length < 2) return
      const { subscriptionStatus, replayPending, replicaRows } = snapshot()
      observe(`restart ready`, {
        subscriptionStatus,
        replayPending,
        replicaRows,
      })
      restartedReady.resolve()
    })
    // Restart queues detached-demand setup. Settled cuts await its actual
    // ready event, which ordinary restart emits without a truncate announcement.
    // The shared check judges its rows and barrier at that event too.
    const settleReplay = async () => {
      if (plan.end.startsWith(`restart`)) await restartedReady.promise
      // Cleanup settlement itself owes an ended replay. Waiting for a barrier
      // recreated by retired work would hide that missing public observation.
      else if (plan.end === `retain`)
        await subscription.pendingTruncateReplacement?.catch(() => undefined)
      await drain()
    }
    try {
      const original = runs[0]!
      if (plan.receiver === `old row getter`) {
        original.begin()
        original.write({
          type: `update`,
          value: {
            id: plan.initial.id,
            get value() {
              if (armed) onReplacement()
              return plan.initial.value
            },
          },
        })
        original.commit()
      }
      original.begin()
      original.truncate()
      if (plan.writes)
        original.write({ type: `insert`, value: plan.replacement })
      original.metadata!.row.set(plan.initial.id, `old ${plan.value}`)
      original.metadata!.collection.set(`retired`, plan.value)
      armed = true
      const receipt: Receipt = { value: `pending`, kind: `absent` }
      // A literal `true` receipt promises the transaction's writes and events
      // are visible when commit returns, so read the source rows, source
      // events and metadata before any later turn can apply deferred work.
      // Replay and its replica keep the drained cut, as Promise receipts do.
      let atReturn:
        | Pick<
            ReturnType<typeof snapshot>,
            `rows` | `sourceEvents` | `metadata`
          >
        | undefined
      try {
        track(original.commit(), receipt)
        if (receipt.kind === `true`) {
          const { rows, sourceEvents, metadata } = snapshot()
          atReturn = { rows, sourceEvents, metadata }
        }
      } catch (error) {
        receipt.value = error instanceof Error ? error.name : String(error)
      } finally {
        commitReturned = true
      }
      await drain()
      if (callbackFacts.count === 1 && callbackFacts.beforeReturn)
        observe(`reach`, cleanupReentryState(plan))
      observe(`returned`, {
        receipt: receipt.value,
        receiptKind: receipt.kind,
        ...snapshot(),
        ...atReturn,
      })
      cleanupGate.resolve()
      await cleanup
      if (plan.end === `restart after`) source.startSyncImmediate()
      await settleReplay()
      observe(`settled`, {
        receipt: receipt.value,
        receiptKind: receipt.kind,
        ...snapshot(),
      })
      if (plan.end !== `retain`) {
        original.begin()
        original.write({
          type: `insert`,
          value: { id: plan.id + 3, value: `obsolete ${plan.value}` },
        })
        original.metadata!.collection.set(`obsolete`, plan.value)
        original.commit()
      }
      await settleReplay()
      observe(`obsolete`, {
        receipt: receipt.value,
        receiptKind: receipt.kind,
        ...snapshot(),
      })
      if (plan.exercisesOptimistic) {
        const transaction = source.insert(plan.optimistic)
        const settled = transaction.when(`settled`).catch(() => undefined)
        observe(`optimistic pending`, {
          receipt: receipt.value,
          receiptKind: receipt.kind,
          ...snapshot(),
        })
        optimisticGate.reject(new Error(`Rejected optimistic insertion`))
        await settled
        await drain()
        observe(`reach`, cleanupReentryOptimisticState)
        observe(`optimistic settled`, {
          receipt: receipt.value,
          receiptKind: receipt.kind,
          ...snapshot(),
        })
      }
      const current = plan.end === `retain` ? original : runs[1]
      const followupReceipt: Receipt = { value: `absent`, kind: `absent` }
      if (current) {
        current.begin()
        current.write({ type: `insert`, value: plan.followup })
        followupReceipt.value = `pending`
        track(current.commit(), followupReceipt)
        current.markReady()
      }
      await settleReplay()
      observe(`followup`, {
        receipt: receipt.value,
        receiptKind: receipt.kind,
        ...snapshot(),
        followupReceipt: followupReceipt.value,
        followupReceiptKind: followupReceipt.kind,
      })
    } finally {
      armed = false
      stopStatus()
      stopTruncate()
      stopLoading()
      stopReady()
      sourceObserver.unsubscribe()
      subscription.unsubscribe()
      cleanupGate.resolve()
      optimisticGate.resolve()
      await cleanup
      await source.cleanup()
    }
  },
  check({ requiredState, end, held, exercisesOptimistic }, trace, expected) {
    const { appliedReplacement, returnedAwaitingReplays, ...checkpoints } =
      expected
    const cleanupEntry = trace.find(
      ({ checkpoint }) => checkpoint === `cleanup entry`,
    )?.value
    const appliedBeforeCleanup =
      JSON.stringify(cleanupEntry) === JSON.stringify(appliedReplacement)
    for (const [checkpoint, wanted] of Object.entries(checkpoints)) {
      const observed = trace.find(
        (entry) => entry.checkpoint === checkpoint,
      )?.value
      const { receipt, receiptKind, ...actual } = (observed ?? {}) as Record<
        string,
        unknown
      >
      const receiptAllowed =
        (receipt === `applied` && (end === `retain` || appliedBeforeCleanup)) ||
        (end !== `retain` &&
          (receipt === `AbortError` ||
            (checkpoint === `returned` && held && receipt === `pending`)))
      const receiptKindAllowed =
        end === `retain`
          ? receiptKind === `true`
          : receipt === `applied` && appliedBeforeCleanup
            ? receiptKind === `true` || receiptKind === `promise`
            : receiptKind === `promise`
      const actualKey = JSON.stringify(actual)
      const stateAllowed =
        actualKey === JSON.stringify(wanted) ||
        (checkpoint === `returned` &&
          returnedAwaitingReplays.some(
            (candidate) => actualKey === JSON.stringify(candidate),
          ))
      if (!receiptAllowed || !receiptKindAllowed)
        return violation(
          `${checkpoint} receipt`,
          `A replacement receipt reported visibility without a published replacement or cleanup abandonment.`,
          cleanupReentryLaw,
          {
            expected: { appliedReplacement, receipt: `applied or AbortError` },
            actual: { cleanupEntry, receipt, receiptKind },
          },
        )
      if (!stateAllowed)
        return violation(
          checkpoint,
          `Retired replacement work changed cleanup or the restarted run.`,
          cleanupReentryLaw,
          { expected: wanted, actual: observed },
        )
    }
    if (end.startsWith(`restart`)) {
      const { subscriptionStatus, replayPending, replicaRows } =
        expected.settled
      const ready = trace.find(
        ({ checkpoint }) => checkpoint === `restart ready`,
      )?.value
      if (
        JSON.stringify(ready) !==
        JSON.stringify({ subscriptionStatus, replayPending, replicaRows })
      )
        return violation(
          `restart ready`,
          `Subscription readiness preceded the restarted replacement publication.`,
          cleanupReentryLaw,
        )
    }
    if (
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === requiredState,
      )
    )
      return violation(
        `replacement callback`,
        `The required replacement callback did not run before commit returned.`,
        cleanupReentryReachLaw,
      )
    if (
      exercisesOptimistic &&
      !trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `reach` && value === cleanupReentryOptimisticState,
      )
    )
      return violation(
        `optimistic settlement`,
        `The empty restart did not exercise optimistic settlement before its first source commit.`,
        cleanupReentryOptimisticReachLaw,
      )
    return pass
  },
  calibrations: [
    {
      name: `rejects missing empty-restart optimistic reach`,
      law: cleanupReentryOptimisticReachLaw,
      history: {
        constructed: `truncate/restart at terminal/immediate/replacement rows/loading empty/0`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(
          ({ checkpoint, value }) =>
            checkpoint !== `reach` || value !== cleanupReentryOptimisticState,
        ),
    },
    {
      name: `rejects retained optimistic rows after empty-restart handler settlement`,
      law: cleanupReentryLaw,
      history: {
        constructed: `truncate/restart at terminal/immediate/replacement rows/loading empty/0`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `optimistic settled`
            ? {
                ...entry,
                value: {
                  ...(entry.value as object),
                  rows: [{ id: -1, value: `retained optimistic row` }],
                },
              }
            : entry,
        ),
    },
    ...cleanupReentryConstructions.map(({ name }) => ({
      name: `${name}: rejects missing callback reach`,
      law: cleanupReentryReachLaw,
      history: { constructed: name },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.filter(({ checkpoint }) => checkpoint !== `reach`),
    })),
    {
      name: `rejects asynchronous carrier for an already visible active commit`,
      law: cleanupReentryLaw,
      history: {
        constructed: `truncate/retain/immediate/replacement rows/ready row/0`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `returned`
            ? {
                ...entry,
                value: { ...(entry.value as object), receiptKind: `promise` },
              }
            : entry,
        ),
    },
    {
      name: `rejects duplicate retained callback delivery`,
      law: cleanupReentryLaw,
      history: {
        constructed: `truncate/retain/immediate/replacement rows/ready row/0`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `returned`
            ? {
                ...entry,
                value: { ...(entry.value as object), coherentBatches: false },
              }
            : entry,
        ),
    },
    {
      name: `rejects omitted replacement callback delivery`,
      law: cleanupReentryLaw,
      history: {
        constructed: `truncate/retain/immediate/replacement rows/ready row/0`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `returned`
            ? {
                ...entry,
                value: { ...(entry.value as object), replicaRows: [] },
              }
            : entry,
        ),
    },
    {
      name: `rejects applied settlement before replacement publication`,
      law: cleanupReentryLaw,
      history: {
        constructed: `truncate/cleanup/immediate/replacement rows/ready row/0`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `cleanup entry`
            ? {
                ...entry,
                value: {
                  rows: [],
                  sourceEventRows: [],
                  metadata: { oldRow: null, currentRow: null, collection: [] },
                },
              }
            : entry.checkpoint === `returned`
              ? {
                  ...entry,
                  value: { ...(entry.value as object), receipt: `applied` },
                }
              : entry,
        ),
    },
    {
      name: `rejects readiness from the old tail in a loading successor`,
      law: cleanupReentryLaw,
      history: {
        constructed: `truncate/restart at terminal/immediate/replacement rows/loading empty/0`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `returned`
            ? {
                ...entry,
                value: { ...(entry.value as object), status: `ready` },
              }
            : entry,
        ),
    },
    {
      name: `rejects a receipt still pending after cleanup and current work settle`,
      law: cleanupReentryLaw,
      history: {
        constructed: `truncate/cleanup/held/replacement rows/ready row/0`,
      },
      corrupt: (trace: ReadonlyArray<Observation>) =>
        trace.map((entry) =>
          entry.checkpoint === `settled`
            ? {
                ...entry,
                value: { ...(entry.value as object), receipt: `pending` },
              }
            : entry,
        ),
    },
  ],
})
