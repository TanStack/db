/**
 * # When may garbage collection retire a Collection?
 *
 * This oracle owns the hold that a persisting transaction places on each
 * Collection it touches, checked on whether two Collections are cleaned up
 * and on the rows they show after every action. It owns
 * `src/collection/lifecycle.ts` and `Transaction.commit`, `.rollback` and
 * `.touchCollection` in `src/transactions.ts`.
 *
 * ```ts
 * createCollection({ gcTime: 100, ... }) // → retired only after 100ms with no subscriber and no persisting transaction
 * tx.commit()                            // → while tx persists, every Collection it touched is held
 *                                        // → the 100ms delay starts again when tx completes or fails
 * a.cleanup()                            // → a is cleaned up while tx persists, and its rows are cleared
 * ```
 *
 * Law: automatic garbage collection becomes eligible once a Collection has
 * had no subscriber and no persisting transaction for `gcTime` milliseconds.
 * Cleanup runs at a host idle opportunity after eligibility.
 * A transaction that touches the Collection holds it while it persists, and
 * the `gcTime` delay starts again when the last such transaction settles,
 * whether it completes or fails. A transaction that touches several
 * Collections holds each of them. An explicit `cleanup()` retires the
 * Collection despite persisting transactions, and discards the rows they show.
 * Until the next subscribe, an explicitly cleaned-up Collection stays cleaned
 * up, and its subscriber count keeps counting. A transaction that is still
 * persisting after the cleanup and the restart keeps its hold, but its rows
 * stay cleared. This synchronous adapter fixture collapses cleanup start and
 * adapter settlement into one observation.
 *
 * Authority: `gcTime` is the time a Collection with no subscribers waits
 * before it is collected (`BaseCollectionConfig.gcTime`), and collecting it
 * clears its optimistic state. A persisting transaction is local work whose
 * optimistic rows the Collection shows until the transaction settles, and
 * which an adapter's mutation handler may still be waiting on through the
 * Collection (Electric's `awaitTxId`, for example). Collecting the Collection
 * in that window drops rows the user just wrote and fails the handler's wait.
 * Explicit cleanup is a caller's decision, so it keeps its current contract.
 * The post-cleanup rules have these sources. The glossary's `cleanup` entry
 * says a direct subscription survives cleanup, so the count is not reset. Its
 * `cleanup` and `cleanup start` entries say restart then starts a new sync run,
 * so in this grammar only a subscribe restarts a cleaned-up Collection. The
 * review record `oracle-reviews/pr-2258-gc-retention-round3.md` says cleanup
 * starts by discarding public rows and that explicit cleanup overrides
 * retention. `oracle-reviews/pr-2258-gc-retention.md` records the repair of
 * sibling-row resurrection during and after explicit cleanup (commit 3e4052e65,
 * "keep discarded transaction rows cleared after cleanup"). So a restart does
 * not show a row that cleanup discarded.
 *
 * The model keeps an elapsed clock and, for each of two Collections, the
 * subscriber count, the set of persisting transactions that touch it, and
 * the deadline at which it becomes due. A deadline exists only while nothing
 * holds its Collection. It is set when the last hold ends: the sync start,
 * the last unsubscribe, or the last settlement. The model reads no production
 * state and does not copy the cleanup queue or idle scheduling; the
 * cleanup-queue oracle owns timer dispatch. The shared boundary model in
 * collection-gc-retention-oracle.ts owns startup, phase and delayed-idle laws;
 * collection-gc-retention-oracle.property.test.ts generates those histories.
 *
 * The history grammar, with `gcTime` 100: subscribe to either Collection,
 * unsubscribe one of its current subscribers, insert a row whose handler
 * stays pending, complete or fail the oldest pending handler, and advance the
 * clock by 1, 20, 60, or 120 ms. An insert writes to one Collection through its
 * `onInsert` handler, or to both through `createTransaction` with a manual
 * commit. A `cleanup` step calls `cleanup()` on one Collection or on both at
 * any point, so a settlement or an unsubscribe can follow it. A subscribe
 * after retirement or cleanup restarts that Collection. A history ends in one
 * of two ways. It cleans up both Collections explicitly, or it
 * drains: it unsubscribes everyone, settles every pending handler with one
 * outcome, and advances past the deadlines, so each drained history ends
 * with retirements that follow its last settlement. Inserting into a retired
 * Collection is not generated: it would restart the sync, which is the
 * subscribe step's job. Unsubscribing more subscribers than exist is not
 * legal. `resolve` drops those steps, so the plan the driver runs is legal.
 *
 * Constructed histories make each reach state happen in every campaign. A
 * constructed history opens with the steps that enter its states, then keeps
 * the generated steps, so the steps after each state stay random. Its
 * builder never changes the end of a generated history, except that the
 * explicit-cleanup state needs a `cleanup` end. The opening steps come first,
 * so the state is entered whatever the generated steps are. The one state that
 * is entered at the end, a cleanup while a transaction persists, also drops
 * the generated settlements, so the opening insert is still pending at the
 * cleanup. Every builder's output stays inside the grammar, so its failures
 * shrink like generated ones. Each constructed history runs in its own unit
 * on 5 bases, the framework's default, and each base must enter the states
 * that it names. The generated unit draws only from the arbitrary, so its
 * counts of the rarer states (one millisecond before the deadline, a write
 * while a discarded row persists) are measured and may be zero; the
 * constructed units reach each of them at least five times in every
 * campaign (register M, 2026-11-16, "N bases per constructed history").
 *
 * The production driver uses two real Collections with a synchronous ready
 * sync, public `subscribeChanges`, `insert`, `createTransaction`, and
 * `cleanup()`, and controls each handler through a deferred. After each
 * action, on a fake clock whose pending timers and microtasks have run, it
 * records two public facts for each Collection: whether it is `cleaned-up`,
 * and the exact persisting rows in this empty-source fixture. The model
 * computes the same facts for each checkpoint from the plan alone, and the
 * check compares them, so the driver decides nothing.
 *
 * Limits: paced mutations, offline transactions, live-query Collections, and
 * wall-clock corrections are not generated. A transaction that never settles
 * holds its Collections for as long as it persists. Writes into a cleaned-up
 * Collection, which restart it, are not generated, and this oracle claims no
 * owner for that restart. A settlement on a cleaned-up Collection starts no
 * `gcTime` delay, but no public fact shows that delay, so the model states no
 * rule for it, and no observation checks it.
 *
 * Retirement latency. The law makes a Collection eligible at `gcTime`, and
 * exact cleanup latency is not promised. So a checkpoint before the deadline
 * owes no retirement, a checkpoint from the deadline up to
 * `RETIREMENT_LATENCY_MS` (20 ms) after it allows either outcome, and a
 * checkpoint at or after that bound owes retirement. The 1 ms step lets a
 * history observe a checkpoint one millisecond before the deadline, so an early
 * retirement at `gcTime` - 1 ms is rejected. A retirement at `gcTime` + 1 ms to
 * `gcTime` + 19 ms is allowed, since latency is not promised. Limit: a timer
 * one millisecond early (`gcTime` - 1 ms) is not observed at the 99 ms
 * checkpoint in this harness, so it survives as indistinguishable from an
 * exact-deadline retirement, which is allowed. A timer two milliseconds early
 * (`gcTime` - 2 ms) is rejected.
 */
import fc from 'fast-check'
import { vi } from 'vitest'
import { createCollection } from '../src/collection/index.js'
import { createDeferred } from '../src/deferred.js'
import { createTransaction } from '../src/transactions.js'
import { differs, oracleProperty, pass, violation } from './oracle-property.js'
import { resetCleanupQueue, withOracleCleanup } from './utils.js'
import type { Verdict } from './oracle-property.js'
import type { Deferred } from '../src/deferred.js'

const GC_TIME_MS = 100
const MAX_STEPS = 24
// A retirement is owed once this long has passed since the deadline. It is a
// checker bound, not a product promise. Exact cleanup latency is not promised,
// so before this bound the outcome at the deadline is either.
const RETIREMENT_LATENCY_MS = 20
type Row = { id: number }
type Side = `a` | `b`
const sides: Array<Side> = [`a`, `b`]

// The history as the grammar generates it.
type Step =
  | { kind: `subscribe`; side: Side }
  | { kind: `unsubscribe`; side: Side }
  | { kind: `insert`; into: Side | `both` }
  | { kind: `settle`; outcome: `complete` | `fail` }
  | { kind: `advance`; elapsedMs: 1 | 20 | 60 | 120 }
  | { kind: `cleanup`; side: Side | `both` }
type History = {
  steps: Array<Step>
  end: `cleanup` | `drain-complete` | `drain-fail`
}

// The plan `resolve` produces: legal actions that name their handlers by id.
// It holds no expected observations.
type Action =
  | { kind: `subscribe`; side: Side }
  | { kind: `unsubscribe`; side: Side }
  | { kind: `insert`; into: Side | `both`; id: number }
  | { kind: `settle`; id: number; outcome: `complete` | `fail` }
  | { kind: `advance`; elapsedMs: number }
  | { kind: `cleanup`; side: Side }

const reachStates = [
  `gc-due-while-persisting`,
  `retired-after-completion`,
  `retired-after-failure`,
  `retired-after-shared-settlement`,
  `settled-while-subscribed`,
  `cleanup-while-persisting`,
  `restarted-after-retirement`,
  `settle-after-cleanup`,
  `unsubscribe-after-cleanup`,
  `restart-after-cleanup`,
  `write-while-discarded`,
  `one-millisecond-before-deadline`,
] as const
type ReachState = (typeof reachStates)[number]

type CollectionModel = {
  subscribers: number
  persisting: Array<number>
  deadline: number | undefined
  // Which hold's end set the deadline, for reach only.
  deadlineAfter: { outcome: `complete` | `fail`; shared: boolean } | undefined
  retired: boolean
  // Set by an explicit cleanup and cleared by a subscribe, for reach only.
  cleaned: boolean
  // Persisting transactions whose rows cleanup discarded. They keep their hold
  // and stay cleared after a restart. A settlement removes them.
  discarded: Array<number>
  // When the Collection last lost its last subscriber, for reach only.
  unsubscribedAt: number | undefined
}
type Model = {
  now: number
  collections: Record<Side, CollectionModel>
  // Pending handlers in settlement order, with the Collections each touches.
  pendingHandlers: Array<{ id: number; sides: Array<Side> }>
}

// What the two Collections show after an action: cleaned up, and the rows
// they hold. Both the model and the driver produce this shape.
// At its deadline a Collection may or may not be retired yet: `either`.
type Visible = { cleanedUp: boolean | `either`; keys: Array<number> }
type Snapshot = Record<Side, Visible>
type Checkpoint = { checkpoint: string; value: Snapshot }
type Expected = { checkpoints: Array<Checkpoint>; reached: Array<ReachState> }

const byId = (a: number, b: number) => a - b

const held = (collection: CollectionModel) =>
  collection.subscribers > 0 || collection.persisting.length > 0

const startModel = (): CollectionModel => ({
  subscribers: 0,
  persisting: [],
  deadline: GC_TIME_MS,
  deadlineAfter: undefined,
  retired: false,
  cleaned: false,
  discarded: [],
  unsubscribedAt: 0,
})
const freshModel = (): Model => ({
  now: 0,
  collections: { a: startModel(), b: startModel() },
  pendingHandlers: [],
})

// A hold just ended: the Collection becomes due `gcTime` from now.
function release(
  model: Model,
  side: Side,
  after?: CollectionModel[`deadlineAfter`],
): void {
  const collection = model.collections[side]
  if (held(collection)) return
  collection.deadline = model.now + GC_TIME_MS
  collection.deadlineAfter = after
}

// Retirement is owed once RETIREMENT_LATENCY_MS has passed since the deadline.
function advanceModel(model: Model, elapsedMs: number): void {
  model.now += elapsedMs
  for (const collection of Object.values(model.collections)) {
    if (
      collection.deadline !== undefined &&
      collection.deadline + RETIREMENT_LATENCY_MS <= model.now
    ) {
      collection.retired = true
      collection.deadline = undefined
    }
  }
}

// Applies one legal action to the model and returns the reach states it
// enters. The model's rules are the ones the oracle has always enforced.
function applyModel(model: Model, action: Action): Array<ReachState> {
  const reached: Array<ReachState> = []
  if (action.kind === `subscribe`) {
    const expected = model.collections[action.side]
    if (expected.retired) reached.push(`restarted-after-retirement`)
    if (expected.cleaned) reached.push(`restart-after-cleanup`)
    expected.subscribers++
    expected.retired = false
    expected.cleaned = false
    expected.deadline = undefined
    expected.unsubscribedAt = undefined
  } else if (action.kind === `unsubscribe`) {
    const expected = model.collections[action.side]
    if (expected.cleaned) reached.push(`unsubscribe-after-cleanup`)
    // Cleanup does not reset the count: a direct subscription survives it.
    expected.subscribers--
    if (expected.subscribers === 0) expected.unsubscribedAt = model.now
    release(model, action.side)
  } else if (action.kind === `insert`) {
    const into = action.into === `both` ? sides : [action.into]
    for (const side of into) {
      if (model.collections[side].discarded.length > 0)
        reached.push(`write-while-discarded`)
    }
    model.pendingHandlers.push({ id: action.id, sides: into })
    for (const side of into) {
      model.collections[side].persisting.push(action.id)
      model.collections[side].deadline = undefined
    }
  } else if (action.kind === `settle`) {
    const settled = model.pendingHandlers.shift()!
    for (const side of settled.sides) {
      const expected = model.collections[side]
      if (expected.subscribers > 0) reached.push(`settled-while-subscribed`)
      if (expected.cleaned) reached.push(`settle-after-cleanup`)
      expected.persisting = expected.persisting.filter(
        (id) => id !== settled.id,
      )
      expected.discarded = expected.discarded.filter((id) => id !== settled.id)
      release(model, side, {
        outcome: action.outcome,
        shared: settled.sides.length > 1,
      })
    }
  } else if (action.kind === `advance`) {
    const before = sides.map((side) => model.collections[side].retired)
    advanceModel(model, action.elapsedMs)
    for (const [index, side] of sides.entries()) {
      const expected = model.collections[side]
      if (
        expected.persisting.length > 0 &&
        expected.unsubscribedAt !== undefined &&
        model.now - expected.unsubscribedAt >= GC_TIME_MS
      )
        reached.push(`gc-due-while-persisting`)
      if (
        expected.deadline !== undefined &&
        expected.deadline - model.now === 1
      )
        reached.push(`one-millisecond-before-deadline`)
      const after = expected.deadlineAfter
      if (before[index] || !expected.retired || !after) continue
      reached.push(
        after.outcome === `complete`
          ? `retired-after-completion`
          : `retired-after-failure`,
      )
      if (after.shared) reached.push(`retired-after-shared-settlement`)
    }
  } else {
    // An explicit cleanup retires the Collection whatever persists in it, and
    // stays in effect until the next subscribe.
    const expected = model.collections[action.side]
    if (expected.persisting.length > 0) reached.push(`cleanup-while-persisting`)
    expected.retired = true
    expected.cleaned = true
    expected.discarded = [...expected.persisting]
    expected.deadline = undefined
  }
  return reached
}

// Exactly at the deadline, the law makes the Collection eligible, and exact
// cleanup latency is not promised, so either outcome is owed. A later
// checkpoint owes retirement, and one before the deadline owes none.
function owedSnapshot(model: Model): Snapshot {
  const view = (side: Side): Visible => {
    const collection = model.collections[side]
    const cleanedUp = collection.retired
      ? true
      : collection.deadline !== undefined && collection.deadline <= model.now
        ? `either`
        : false
    return {
      cleanedUp,
      keys: collection.retired
        ? []
        : collection.persisting
            .filter((id) => !collection.discarded.includes(id))
            .sort(byId),
    }
  }
  return { a: view(`a`), b: view(`b`) }
}

// The plan: each step that the grammar allows, with its handler named by id,
// then the history's end. A drain unsubscribes everyone, settles every pending
// handler with one outcome, and advances past the deadlines.
function resolve(history: History): Array<Action> {
  const model = freshModel()
  const plan: Array<Action> = []
  let nextId = 1
  const take = (action: Action) => {
    applyModel(model, action)
    plan.push(action)
  }
  for (const step of history.steps) {
    if (step.kind === `subscribe`) {
      take({ kind: `subscribe`, side: step.side })
    } else if (step.kind === `unsubscribe`) {
      if (model.collections[step.side].subscribers > 0)
        take({ kind: `unsubscribe`, side: step.side })
    } else if (step.kind === `insert`) {
      const into = step.into === `both` ? sides : [step.into]
      if (into.every((side) => !model.collections[side].retired))
        take({ kind: `insert`, into: step.into, id: nextId++ })
    } else if (step.kind === `settle`) {
      const first = model.pendingHandlers[0]
      if (first) take({ kind: `settle`, id: first.id, outcome: step.outcome })
    } else if (step.kind === `cleanup`) {
      for (const side of step.side === `both` ? sides : [step.side])
        take({ kind: `cleanup`, side })
    } else {
      take({ kind: `advance`, elapsedMs: step.elapsedMs })
    }
  }
  if (history.end === `cleanup`) {
    for (const side of sides) take({ kind: `cleanup`, side })
    return plan
  }
  for (const side of sides)
    while (model.collections[side].subscribers > 0)
      take({ kind: `unsubscribe`, side })
  const outcome = history.end === `drain-complete` ? `complete` : `fail`
  while (model.pendingHandlers.length > 0)
    take({ kind: `settle`, id: model.pendingHandlers[0]!.id, outcome })
  take({ kind: `advance`, elapsedMs: 120 })
  return plan
}

// Each action is one checkpoint, after the action and its macrotask.
const checkpointOf = (index: number, action: Action) =>
  `step ${index} ${action.kind}`

const expectedOf = (plan: ReadonlyArray<Action>): Expected => {
  const state = freshModel()
  const checkpoints: Array<Checkpoint> = [
    { checkpoint: `start`, value: owedSnapshot(state) },
  ]
  const reached = new Set<ReachState>()
  for (const [index, action] of plan.entries()) {
    for (const entered of applyModel(state, action)) reached.add(entered)
    checkpoints.push({
      checkpoint: checkpointOf(index, action),
      value: owedSnapshot(state),
    })
  }
  return { checkpoints, reached: [...reached] }
}

const LAW = `retirement`
const DIFFERENCE = `the Collection's cleaned-up status or visible rows differ from the owed retirement and visibility`

// Where the owed state allows either retirement outcome, the observed state
// takes the owed value, so only the rows and the other Collection are compared.
const admitting = (owed: Snapshot, observed: Snapshot): Snapshot => {
  const side = (name: Side): Visible => ({
    cleanedUp:
      owed[name].cleanedUp === `either` ? `either` : observed[name].cleanedUp,
    keys: observed[name].keys,
  })
  return { a: side(`a`), b: side(`b`) }
}

// Judges the recorded checkpoints in order, then whether the trace is complete.
const check = (
  _plan: ReadonlyArray<Action>,
  observations: ReadonlyArray<{ checkpoint: string; value: unknown }>,
  expected: Expected,
): Verdict => {
  for (const [index, owed] of expected.checkpoints.entries()) {
    const observed = observations[index]
    if (observed === undefined) break
    if (observed.checkpoint !== owed.checkpoint)
      return violation(
        owed.checkpoint,
        `the driver recorded ${observed.checkpoint} where the plan owes ${owed.checkpoint}`,
        LAW,
      )
    const verdict = differs(
      owed.checkpoint,
      LAW,
      admitting(owed.value, observed.value as Snapshot),
      owed.value,
      DIFFERENCE,
    )
    if (verdict) return verdict
  }
  return observations.length === expected.checkpoints.length
    ? pass
    : violation(
        `trace`,
        `the driver recorded ${observations.length} of ${expected.checkpoints.length} checkpoints`,
        LAW,
      )
}

async function driver(
  plan: ReadonlyArray<Action>,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  resetCleanupQueue()
  const handlers = new Map<number, Deferred<void>>()
  const create = (side: Side) =>
    createCollection<Row, number>({
      id: `gc-persisting-transaction-${side}`,
      getKey: (row) => row.id,
      gcTime: GC_TIME_MS,
      startSync: true,
      sync: {
        sync: ({ markReady }) => {
          markReady()
          return () => {}
        },
      },
      onInsert: ({ transaction }) =>
        handlers.get(transaction.mutations[0].key)!.promise,
    })
  const collections = { a: create(`a`), b: create(`b`) }
  const subscriptions: Record<Side, Array<{ unsubscribe: () => void }>> = {
    a: [],
    b: [],
  }

  // Run every timer due by now, and the microtasks they start.
  const settle = () => vi.advanceTimersByTimeAsync(0)
  const visible = (side: Side): Visible => ({
    cleanedUp: collections[side].status === `cleaned-up`,
    keys: [...collections[side].keys()].sort(byId),
  })
  const record = (checkpoint: string) =>
    observe(checkpoint, { a: visible(`a`), b: visible(`b`) })

  const run = async (action: Action) => {
    if (action.kind === `subscribe`) {
      subscriptions[action.side].push(
        collections[action.side].subscribeChanges(() => {}),
      )
    } else if (action.kind === `unsubscribe`) {
      subscriptions[action.side].pop()!.unsubscribe()
    } else if (action.kind === `insert`) {
      const handler = createDeferred<void>()
      handlers.set(action.id, handler)
      if (action.into === `both`) {
        const transaction = createTransaction({
          autoCommit: false,
          mutationFn: () => handler.promise,
        })
        transaction.mutate(() => {
          collections.a.insert({ id: action.id })
          collections.b.insert({ id: action.id })
        })
        transaction.commit().catch(() => {})
      } else {
        collections[action.into]
          .insert({ id: action.id })
          .when(`settled`)
          .catch(() => {})
      }
    } else if (action.kind === `settle`) {
      const handler = handlers.get(action.id)!
      if (action.outcome === `complete`) handler.resolve()
      else handler.reject(new Error(`handler ${action.id} failed`))
    } else if (action.kind === `advance`) {
      await vi.advanceTimersByTimeAsync(action.elapsedMs)
    } else {
      await collections[action.side].cleanup()
    }
  }

  await withOracleCleanup(async () => {
    await settle()
    record(`start`)
    for (const [index, action] of plan.entries()) {
      await run(action)
      await settle()
      record(checkpointOf(index, action))
    }
  }, [
    async () => {
      for (const handler of handlers.values()) handler.resolve()
      await settle()
    },
    ...sides.map((side) => () => collections[side].cleanup()),
    () => {
      resetCleanupQueue()
      vi.clearAllTimers()
      vi.useRealTimers()
    },
  ])
}

const sideArbitrary = fc.constantFrom(`a` as const, `b` as const)

// Clock steps and settlements are weighted up so that most histories reach a
// deadline after their last hold ends.
const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  {
    arbitrary: fc.record({
      kind: fc.constant(`subscribe` as const),
      side: sideArbitrary,
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant(`unsubscribe` as const),
      side: sideArbitrary,
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant(`insert` as const),
      into: fc.constantFrom(`a` as const, `b` as const, `both` as const),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant(`settle` as const),
      outcome: fc.constantFrom(`complete` as const, `fail` as const),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant(`advance` as const),
      elapsedMs: fc.constantFrom(20 as const, 60 as const, 120 as const),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant(`advance` as const),
      elapsedMs: fc.constant(1 as const),
    }),
    weight: 1,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant(`cleanup` as const),
      side: fc.constantFrom(`a` as const, `b` as const, `both` as const),
    }),
    weight: 1,
  },
)

const historyArbitrary: fc.Arbitrary<History> = fc.record({
  steps: fc.array(stepArbitrary, { minLength: 1, maxLength: MAX_STEPS }),
  end: fc.constantFrom(
    `cleanup` as const,
    `drain-complete` as const,
    `drain-fail` as const,
  ),
})

// A constructed history opens with `prefix`, then keeps the generated steps.
const openWith =
  (...prefix: Array<Step>) =>
  (generated: History): History => ({
    steps: [...prefix, ...generated.steps].slice(0, MAX_STEPS),
    end: generated.end,
  })

const insertStep = (into: Side | `both`): Step => ({ kind: `insert`, into })
const settleStep = (outcome: `complete` | `fail`): Step => ({
  kind: `settle`,
  outcome,
})
const advanceStep = (elapsedMs: 1 | 20 | 60 | 120): Step => ({
  kind: `advance`,
  elapsedMs,
})
const cleanupStep = (side: Side): Step => ({ kind: `cleanup`, side })

// Replay one history with the complete printed Replay: coordinates, including
// TANSTACK_DB_ORACLE_UNIT, TANSTACK_DB_ORACLE_SEED, TANSTACK_DB_ORACLE_PATH,
// and TANSTACK_DB_ORACLE_PROPERTY=collection-lifecycle.gc-persisting-transaction.
// Each constructed history names the states it enters, with the steps that
// enter it, and every declared state has at least one. Each constructed
// history and the generated histories run as separate units of each campaign,
// from separate streams. A generated-unit path printed before @tanstack/oracles
// 6d05f05 selects a different history: that version shifted each fixed seed
// once. A constructed unit's first path index still selects its first base.
oracleProperty({
  id: `collection-lifecycle.gc-persisting-transaction`,
  law: {
    statement: `Automatic garbage collection retires a Collection only after gcTime with no subscriber and no persisting transaction; a persisting transaction holds each Collection it touches, and the delay restarts when the last such transaction completes or fails; explicit cleanup() retires a Collection while a transaction persists.`,
    authority: `BaseCollectionConfig.gcTime; the persisting-transaction hold in packages/db/src/collection/lifecycle.ts (optimistic rows and adapter awaitTxId waits); explicit cleanup keeps its current contract`,
    limits: `Two Collections with a synchronous ready sync and empty source; keys as numbers, up to ${MAX_STEPS} steps; clock steps of 1, 20, 60, and 120 ms with gcTime 100; paced mutations, offline transactions, live-query Collections, writes into a cleaned-up Collection, and wall-clock corrections are not generated. The delay after a settlement on a cleaned-up Collection is not observable.`,
  },
  // What this oracle owns: the garbage-collection hold that a persisting
  // transaction places on each Collection it touches, in lifecycle.ts, and the
  // settlement that releases it. A transaction settles in `commit` (completion)
  // or `rollback` (failure), and both reach `touchCollection`, which restarts the
  // delay for each Collection the transaction touched. The oracle judges those
  // three functions with their static call trees. The cleanup-queue oracle owns
  // the timer dispatch that runs the deadline.
  owns: [
    `src/collection/lifecycle.ts`,
    `src/transactions.ts#Transaction.commit`,
    `src/transactions.ts#Transaction.rollback`,
    `src/transactions.ts#Transaction.touchCollection`,
  ],
  histories: {
    arbitrary: historyArbitrary,
    states: reachStates,
    runs: 100,
    fixedSeeds: [20261024],
    constructed: [
      {
        name: `gc due while a transaction persists`,
        enters: [`gc-due-while-persisting`],
        build: openWith(insertStep(`a`), advanceStep(120)),
      },
      {
        name: `retired after completion`,
        enters: [`retired-after-completion`],
        build: openWith(
          insertStep(`a`),
          settleStep(`complete`),
          advanceStep(120),
        ),
      },
      {
        name: `retired after failure`,
        enters: [`retired-after-failure`],
        build: openWith(insertStep(`a`), settleStep(`fail`), advanceStep(120)),
      },
      {
        name: `retired after a shared settlement`,
        enters: [`retired-after-shared-settlement`, `retired-after-failure`],
        build: openWith(
          insertStep(`both`),
          settleStep(`fail`),
          advanceStep(120),
        ),
      },
      {
        name: `settled while subscribed`,
        enters: [`settled-while-subscribed`],
        build: openWith(
          { kind: `subscribe`, side: `a` },
          insertStep(`a`),
          settleStep(`complete`),
          advanceStep(120),
        ),
      },
      {
        name: `subscribe again after retirement`,
        enters: [`restarted-after-retirement`],
        build: openWith(
          insertStep(`a`),
          settleStep(`complete`),
          advanceStep(120),
          { kind: `subscribe`, side: `a` },
        ),
      },
      {
        name: `settle after cleanup`,
        enters: [`settle-after-cleanup`],
        build: openWith(
          insertStep(`a`),
          cleanupStep(`a`),
          settleStep(`complete`),
          advanceStep(120),
        ),
      },
      {
        name: `unsubscribe after cleanup`,
        enters: [`unsubscribe-after-cleanup`],
        build: openWith(
          { kind: `subscribe`, side: `a` },
          cleanupStep(`a`),
          { kind: `unsubscribe`, side: `a` },
          advanceStep(120),
        ),
      },
      {
        name: `subscribe again after cleanup`,
        enters: [`restart-after-cleanup`],
        build: openWith(cleanupStep(`a`), { kind: `subscribe`, side: `a` }),
      },
      {
        // Sixty, then twenty, then nineteen 1 ms steps: a checkpoint lands one
        // millisecond before the deadline set at time 0.
        name: `one millisecond before the deadline`,
        enters: [`one-millisecond-before-deadline`],
        build: openWith(
          advanceStep(60),
          advanceStep(20),
          ...Array.from({ length: 19 }, () => advanceStep(1)),
        ),
      },
      {
        // A write after the restart must not bring back the discarded row.
        name: `write after restart while a discarded row persists`,
        enters: [`write-while-discarded`],
        build: openWith(
          insertStep(`b`),
          cleanupStep(`a`),
          cleanupStep(`b`),
          { kind: `subscribe`, side: `b` },
          insertStep(`b`),
        ),
      },
      {
        // The opening insert must still be pending at the cleanup, so the
        // generated settlements are dropped. Its end becomes cleanup.
        name: `explicit cleanup while a transaction persists`,
        enters: [`cleanup-while-persisting`],
        build: (generated): History => ({
          steps: [
            insertStep(`b`),
            ...generated.steps.filter((step) => step.kind !== `settle`),
          ].slice(0, MAX_STEPS),
          end: `cleanup`,
        }),
      },
    ],
  },
  resolve,
  model: expectedOf,
  reached: (_plan, _trace, expected) => expected.reached,
  driver,
  check,
})
