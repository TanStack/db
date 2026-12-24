/**
 * # Does a settled transaction leave every Collection that tracked it?
 *
 * This oracle owns a transaction's settlement promise toward the Collections
 * it wrote to, checked on their rows and on `when('settled')` after every
 * step. It owns `src/transactions.ts` and `src/collection/state.ts`.
 *
 * ```ts
 * tx.commit()                  // → its optimistic rows leave every Collection it wrote to, once it settles
 * tx.rollback()                // → its rows leave, and every pending transaction that wrote one of the same keys rolls back
 * tx.when('settled')           // → settles, by success, failure or rollback, even when a subscriber throws
 * tx.mutate(() => { throw e }) // → its writes are undone
 * collection.insert(row)       // → its own transaction settles within the call's step, and no Collection keeps tracking it
 * ```
 *
 * A Collection tracks a transaction while the transaction can still change
 * what the Collection shows. The contract: once a transaction settles, by
 * success, failure, or rollback, it leaves every Collection that ever tracked
 * it, and each of those Collections stops showing its optimistic rows.
 * Settlement always settles `when('settled')`, even when a subscriber throws
 * during it. A subscriber's throw changes no caller's result (issue #2602,
 * the DOM EventTarget model): the settling call returns normally and the
 * throw is reported uncaught, so a direct write or a rollback that a
 * subscriber interrupts still completes.
 *
 * Ownership is wider than the transaction's current mutations. An insert and
 * a delete of one key in one transaction merge away, but the Collection that
 * took them still tracked the transaction. A rollback can also start inside a
 * sync commit, from a `truncate` listener, while the Collection skips its
 * ordinary recomputes.
 *
 * The model keeps, for each transaction, the Collections it ever wrote to, its
 * surviving writes per Collection and key, and its state. Its rules are
 * independent of production:
 *
 * - An unsettled transaction is pending or persisting. A Collection tracks
 *   exactly the unsettled transactions that ever wrote to it. An update that
 *   leaves the visible row unchanged is not a write.
 * - A Collection shows its base rows overlaid by the unsettled transactions'
 *   surviving writes, in creation order.
 * - A rollback, or a failed commit, also rolls back every pending (not yet
 *   committed) transaction that wrote one of the same Collection keys.
 * - A settled transaction's `when('settled')` has settled, and its set of
 *   tracking Collections is empty. Its mutations still name their
 *   Collection; this oracle does not claim the Collection is collectable.
 * - Transaction ids are unique among unsettled transactions in a Collection.
 *   A write that would make a Collection track a second unsettled
 *   transaction with an id it already tracks throws, and changes nothing.
 *   Ownership and conflicts follow transaction identity, so a later
 *   transaction that reuses a settled transaction's id is a separate
 *   transaction.
 * - A failed `mutate()` callback undoes its writes, but the Collection that
 *   took one still tracked the transaction.
 * - A direct write (`insert`, `update` or `delete` outside a transaction) runs
 *   in its own transaction, which settles within its step: its handler
 *   resolves at once and writes no sync row, so afterwards it shows nothing
 *   and no Collection tracks it. A subscriber that throws while the write is
 *   admitted changes nothing (issue #2602): the write succeeds, its
 *   transaction settles within its step, and the throw is reported uncaught.
 *   Either way the write's own transaction has settled, with its
 *   `when('settled')`. So a direct write never changes the model.
 * - Error shape: a settling call never reports a subscriber error; the throw
 *   is reported uncaught and the call returns normally (issue #2602). A
 *   commit whose mutation function rejected rejects with that error, also
 *   when subscribers threw.
 *
 * The grammar opens up to four manual transactions over Collections A and B
 * (keys 1 and 2); an `open` may reuse an earlier transaction's id. A step's `tx` number chooses among the transactions whose
 * state allows that step, so generated steps rarely skip. Steps write a value, write and remove key 9 in one call
 * (a pair that merges away), commit, settle a commit as success or failure,
 * roll back, roll back from a `truncate` listener during a sync commit, and
 * run a `mutate()` callback that writes and then throws. A direct write
 * inserts key 3, or updates or deletes key 1 or 2, outside any transaction,
 * optionally with a throwing subscriber on its Collection. The driver
 * captures the transaction each direct write creates. A settling step may
 * install a throwing subscriber on one Collection or on both. It stays
 * installed until promises flush, because a commit settles in a later
 * microtask, and it must have run whenever the model predicts that the step
 * changes that Collection's rows.
 *
 * After a synchronous settling step (commit, rollback, truncate rollback) the
 * driver first compares the tracked ids in the same call stack. After each
 * step it then flushes promises and compares, for each
 * Collection, the tracked transaction ids with the model's set, the rows of
 * keys 1, 2 and 9 with the model's overlay, and each transaction's
 * `when('settled')` settlement with the model's state. It compares tracked
 * transactions by identity. Each settling call's thrown error, or its
 * commit's rejection, is compared with the error-shape law, counting the
 * subscriber errors the step raised. A settled transaction's `collections`
 * must be empty. The tracked transactions come from `_state.transactions`,
 * because no public API exposes them; the rows and settlement are public.
 *
 * Out of scope: queued sync transactions that hold a completed row (owned by
 * the optimistic-history oracle), offline restoration (owned by the
 * offline-transactions witnesses), two Collection instances that share an
 * id (a focused witness in `collection.test.ts`), and Collection cleanup in
 * the middle of a history (a focused witness in `collection.test.ts`).
 */
import { describe, expect } from 'vitest'
import * as fc from 'fast-check'
import { createCollection } from '../src/collection/index.js'
import { createTransaction } from '../src/transactions.js'
import { DuplicateTransactionIdError } from '../src/errors.js'
import { oracleProperty } from './oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from './oracle-assertion-adapter.js'
import {
  captureCreatedTransactions,
  mockSyncCollectionOptionsNoInitialState,
} from './utils.js'
import type { Transaction } from '../src/transactions.js'

const PROPERTY = `transaction-ownership.settlement-release`

type CollectionName = `A` | `B`
type ThrowOn = CollectionName | `both` | undefined
type Key = 1 | 2
type Step =
  | { type: `open`; reuse: number | undefined }
  | { type: `edit`; tx: number; on: CollectionName; key: Key; value: number }
  | { type: `cancel`; tx: number; on: CollectionName }
  | { type: `commit`; tx: number }
  | {
      type: `settle`
      tx: number
      ok: boolean
      throwOn: ThrowOn
    }
  | { type: `rollback`; tx: number; throwOn: ThrowOn }
  | { type: `truncateRollback`; tx: number; on: CollectionName }
  | {
      type: `mutateThrows`
      tx: number
      on: CollectionName
      key: Key
      value: number
    }
  | {
      type: `direct`
      op: `insert` | `update` | `delete`
      on: CollectionName
      key: Key
      value: number
      throws: boolean
      /** The throwing subscriber was sent the rows before the write. */
      seen: boolean
    }

type ModelState = `pending` | `persisting` | `completed` | `failed`
type ModelTx = {
  /** The index of the transaction whose id this one uses. */
  id: number
  state: ModelState
  owners: Set<CollectionName>
  writes: Map<`${CollectionName}:${Key}`, number>
}

class OwnershipModel {
  transactions: Array<ModelTx> = []

  open(reuse: number | undefined): void {
    this.transactions.push({
      id: reuse ?? this.transactions.length,
      state: `pending`,
      owners: new Set(),
      writes: new Map(),
    })
  }

  unsettled(tx: ModelTx): boolean {
    return tx.state === `pending` || tx.state === `persisting`
  }

  tracked(on: CollectionName): Array<number> {
    return this.transactions.flatMap((tx, index) =>
      this.unsettled(tx) && tx.owners.has(on) ? [index] : [],
    )
  }

  /** Whether `on` already tracks a different unsettled transaction with `index`'s id. */
  duplicate(index: number, on: CollectionName): boolean {
    const tx = this.transactions[index]!
    return this.transactions.some(
      (other, otherIndex) =>
        otherIndex !== index &&
        other.id === tx.id &&
        this.unsettled(other) &&
        other.owners.has(on) &&
        !tx.owners.has(on),
    )
  }

  row(on: CollectionName, key: Key): number {
    let value = 0
    for (const tx of this.transactions) {
      if (!this.unsettled(tx)) continue
      value = tx.writes.get(`${on}:${key}`) ?? value
    }
    return value
  }

  /**
   * Chooses a transaction for a step: the step's number selects among the
   * transactions whose state allows the step, so generated steps rarely skip.
   */
  pick(choice: number, states: ReadonlyArray<ModelState>): number | undefined {
    const eligible = this.transactions.flatMap((tx, index) =>
      states.includes(tx.state) ? [index] : [],
    )
    return eligible.length ? eligible[choice % eligible.length] : undefined
  }

  /** Fails `index`, then every pending transaction that shares a key. */
  fail(index: number): void {
    const tx = this.transactions[index]!
    tx.state = `failed`
    for (const candidate of this.transactions) {
      if (candidate === tx || candidate.state !== `pending`) continue
      if ([...candidate.writes.keys()].some((key) => tx.writes.has(key)))
        candidate.state = `failed`
    }
  }
}

const name = fc.constantFrom<CollectionName>(`A`, `B`)
const txIndex = fc.integer({ min: 0, max: 3 })
const throwTarget: fc.Arbitrary<ThrowOn> = fc.oneof(
  { weight: 3, arbitrary: fc.constant(undefined) },
  { weight: 2, arbitrary: name },
  { weight: 1, arbitrary: fc.constant(`both` as const) },
)
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant(`open` as const),
      reuse: fc.option(txIndex, { nil: undefined, freq: 2 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant(`edit` as const),
      tx: txIndex,
      on: name,
      key: fc.constantFrom<Key>(1, 2),
      value: fc.integer({ min: 1, max: 9 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant(`cancel` as const),
      tx: txIndex,
      on: name,
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ type: fc.constant(`commit` as const), tx: txIndex }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant(`settle` as const),
      tx: txIndex,
      ok: fc.boolean(),
      throwOn: throwTarget,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant(`rollback` as const),
      tx: txIndex,
      throwOn: throwTarget,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant(`truncateRollback` as const),
      tx: txIndex,
      on: name,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      type: fc.constant(`direct` as const),
      op: fc.constantFrom(
        `insert` as const,
        `update` as const,
        `delete` as const,
      ),
      on: name,
      key: fc.constantFrom<Key>(1, 2),
      value: fc.integer({ min: 1, max: 9 }),
      throws: fc.boolean(),
      seen: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant(`mutateThrows` as const),
      tx: txIndex,
      on: name,
      key: fc.constantFrom<Key>(1, 2),
      value: fc.integer({ min: 1, max: 9 }),
    }),
  },
)

const flush = async () => {
  for (let index = 0; index < 4; index++)
    await new Promise((resolve) => setTimeout(resolve, 0))
}

type Driven = {
  tx: Transaction<{ id: number; v: number }>
  outcome: { resolve: () => void; reject: (error: Error) => void }
  settled: boolean
  /** How `commit()` settled, once it has. */
  commitResult?: { ok: true } | { ok: false; error: unknown }
}

/**
 * The error-shape law. A subscriber error never reaches the caller (issue
 * #2602): the settling call returns normally and core reports the throw
 * uncaught, which `withThrowingSubscribers` compares. `raised` names the
 * subscriber errors the call ran into; `mutationError` is the mutation
 * function's rejection, if any.
 */
function expectErrorShape(
  label: string,
  result: { ok: true } | { ok: false; error: unknown },
  raised: ReadonlyArray<Error>,
  mutationError?: Error,
): void {
  if (mutationError) {
    oracleAssertion(`${label}: mutation error reported`, () =>
      expect(result.ok, `${label}: mutation error reported`).toBe(false),
    )
    if (!result.ok)
      oracleAssertion(`${label}: mutation error rethrown`, () =>
        expect(result.error, `${label}: mutation error rethrown`).toBe(
          mutationError,
        ),
      )
    return
  }
  // A throwing subscriber cannot fail the call: it reaches no caller (issue
  // #2602). `raised` only names the throws whose uncaught reports
  // `withThrowingSubscribers` compares.
  oracleAssertion(`${label}: no settlement error`, () =>
    expect(result.ok, `${label}: no settlement error`).toBe(true),
  )
}

async function makeCollection(id: string) {
  const options = mockSyncCollectionOptionsNoInitialState<{
    id: number
    v: number
  }>({ id, getKey: (row) => row.id, startSync: true })
  // A direct write's handler resolves at once, so its transaction settles
  // within the step instead of waiting for a sync commit.
  // Each handler call counts, so a rolled-back direct write can be told from
  // one that reached its handler.
  const handled = { calls: 0 }
  const handler = async () => {
    handled.calls++
  }
  const collection = createCollection({
    ...options,
    onInsert: handler,
    onUpdate: handler,
    onDelete: handler,
  })
  const writeBase = () => {
    options.utils.write({ type: `insert`, value: { id: 1, v: 0 } })
    options.utils.write({ type: `insert`, value: { id: 2, v: 0 } })
  }
  options.utils.begin()
  writeBase()
  options.utils.commit()
  options.utils.markReady()
  await collection.stateWhenReady()
  // A mirror subscriber applies every change message, so a rollback that
  // restores rows without publishing the revert leaves it behind.
  const mirror = new Map<number, number>()
  collection.subscribeChanges(
    (changes) => {
      for (const change of changes) {
        if (change.type === `delete`) mirror.delete(change.key as number)
        else mirror.set(change.key as number, change.value.v)
      }
    },
    { includeInitialState: true },
  )
  return { collection, utils: options.utils, writeBase, handled, mirror }
}

/** Runs one history against the model and two Collections. */
async function runHistory(steps: ReadonlyArray<Step>): Promise<void> {
  const suffix = Math.random().toString(36).slice(2)
  const collections = {
    A: await makeCollection(`ownership-a-${suffix}`),
    B: await makeCollection(`ownership-b-${suffix}`),
  }
  const model = new OwnershipModel()
  const driven: Array<Driven> = []
  const settle = (entry: Driven) => {
    entry.tx.when(`settled`).then(
      () => (entry.settled = true),
      () => (entry.settled = true),
    )
  }
  const rows = (on: CollectionName) => [model.row(on, 1), model.row(on, 2)]
  // Runs a settling step with throwing subscribers on `throwOn`. A commit
  // settles in a later microtask, so the subscribers stay installed until
  // promises flush. When the model predicts that the step changes a
  // Collection's rows, its subscriber must have run, so the throw really
  // reached the settlement. Returns the synchronous result and every
  // subscriber error raised.
  const withThrowingSubscribers = async (
    label: string,
    throwOn: ThrowOn,
    run: () => void,
    applyModel: () => void,
    seen = false,
  ) => {
    const targets: Array<CollectionName> =
      throwOn === `both` ? [`A`, `B`] : throwOn ? [throwOn] : []
    const before = targets.map((on) => JSON.stringify(rows(on)))
    const raised: Array<Error> = []
    const calls = new Map<CollectionName, number>()
    // Each throw is reported uncaught exactly once (issue #2602).
    const queueMicrotask = globalThis.queueMicrotask.bind(globalThis)
    const uncaught: Array<unknown> = []
    globalThis.queueMicrotask = (callback) =>
      queueMicrotask(() => {
        try {
          callback()
        } catch (error) {
          uncaught.push(error)
        }
      })
    // A subscriber that was sent the rows first is told of every later
    // change, including a delete; it throws only once armed.
    let armed = false
    const subscriptions = targets.map((on) =>
      collections[on].collection.subscribeChanges(
        () => {
          if (!armed) return
          calls.set(on, (calls.get(on) ?? 0) + 1)
          const error = new Error(`subscriber on ${on} failed`)
          raised.push(error)
          throw error
        },
        seen ? { includeInitialState: true } : undefined,
      ),
    )
    armed = true
    let result: { ok: true } | { ok: false; error: unknown } = { ok: true }
    try {
      try {
        run()
      } catch (error) {
        result = { ok: false, error }
      }
      applyModel()
      await flush()
    } finally {
      // The original queue is restored even when applyModel's model
      // assertion or a subscriber teardown throws, so a failed history
      // cannot leave the wrapper installed for the next one.
      for (const subscription of subscriptions) {
        try {
          subscription.unsubscribe()
        } catch {
          // Keep the queue restoration primary.
        }
      }
      globalThis.queueMicrotask = queueMicrotask
    }
    oracleAssertion(`${label}: every throw reported uncaught`, () =>
      expect(uncaught, `${label}: every throw reported uncaught`).toEqual(
        raised,
      ),
    )
    targets.forEach((on, position) => {
      if (JSON.stringify(rows(on)) !== before[position])
        oracleAssertion(`${label}: the throwing subscriber on ${on} ran`, () =>
          expect(
            calls.get(on) ?? 0,
            `${label}: the throwing subscriber on ${on} ran`,
          ).toBeGreaterThan(0),
        )
    })
    return { result, raised }
  }

  // A synchronous settlement releases the transaction in the recompute that
  // publishes it, so this runs before any promise turn as well as after. It
  // compares transactions by identity, because ids can repeat.
  const checkTracked = (label: string) => {
    for (const on of [`A`, `B`] as const) {
      const tracked = new Set(
        collections[on].collection._state.transactions.values(),
      )
      const expected = new Set(
        model.tracked(on).map((index) => driven[index]!.tx),
      )
      oracleAssertion(
        `${label}: ${on} tracks exactly the unsettled owners`,
        () =>
          expect(
            tracked.size === expected.size &&
              [...tracked].every((tx) => expected.has(tx as never)),
            `${label}: ${on} tracks exactly the unsettled owners`,
          ).toBe(true),
      )
    }
  }

  const check = (label: string) => {
    checkTracked(label)
    for (const on of [`A`, `B`] as const) {
      const { collection } = collections[on]
      for (const key of [1, 2] as const) {
        oracleAssertion(`${label}: ${on} row ${key}`, () =>
          expect(collection.get(key)?.v, `${label}: ${on} row ${key}`).toBe(
            model.row(on, key),
          ),
        )
      }
      oracleAssertion(`${label}: ${on} merged-away row`, () =>
        expect(collection.has(9), `${label}: ${on} merged-away row`).toBe(
          false,
        ),
      )
      oracleAssertion(`${label}: ${on} direct insert`, () =>
        expect(collection.has(3), `${label}: ${on} direct insert`).toBe(false),
      )
      const { mirror } = collections[on]
      for (const key of [1, 2, 3, 9] as const)
        oracleAssertion(`${label}: ${on} mirror of row ${key}`, () =>
          expect(mirror.get(key), `${label}: ${on} mirror of row ${key}`).toBe(
            collection.get(key)?.v,
          ),
        )
    }
    for (const [index, entry] of driven.entries()) {
      const settled = !model.unsettled(model.transactions[index]!)
      oracleAssertion(`${label}: tx ${index} settlement`, () =>
        expect(entry.settled, `${label}: tx ${index} settlement`).toBe(settled),
      )
      if (settled)
        oracleAssertion(
          `${label}: settled tx ${index} tracks no Collection`,
          () =>
            expect(
              entry.tx.collections.size,
              `${label}: settled tx ${index} tracks no Collection`,
            ).toBe(0),
        )
    }
  }

  try {
    for (const [position, current] of steps.entries()) {
      const label = `step ${position} ${JSON.stringify(current)}`
      if (current.type === `open`) {
        if (driven.length === 4) continue
        const reuse =
          current.reuse !== undefined && driven.length > 0
            ? current.reuse % driven.length
            : undefined
        let outcome!: Driven[`outcome`]
        const tx = createTransaction<{ id: number; v: number }>({
          ...(reuse === undefined ? {} : { id: driven[reuse]!.tx.id }),
          autoCommit: false,
          mutationFn: () =>
            new Promise<void>((resolve, reject) => {
              outcome = { resolve, reject }
            }),
        })
        const entry: Driven = {
          tx,
          get outcome() {
            return outcome
          },
          settled: false,
        }
        settle(entry)
        driven.push(entry)
        model.open(
          reuse === undefined ? undefined : model.transactions[reuse]!.id,
        )
      } else if (current.type === `direct`) {
        // A direct update that leaves the visible row unchanged writes nothing.
        if (
          current.op === `update` &&
          model.row(current.on, current.key) === current.value
        )
          continue
        const { collection } = collections[current.on]
        const { created, restore: restoreCreate } =
          captureCreatedTransactions(collection)
        const settled = new Set<Transaction<any>>()
        const handledBefore = collections[current.on].handled.calls
        const { result, raised } = await withThrowingSubscribers(
          label,
          current.throws ? current.on : undefined,
          () => {
            try {
              if (current.op === `insert`)
                collection.insert({ id: 3, v: current.value })
              else if (current.op === `delete`) collection.delete(current.key)
              else
                collection.update(current.key, (draft) => {
                  draft.v = current.value
                })
            } finally {
              restoreCreate()
              for (const tx of created)
                tx.when(`settled`).then(
                  () => settled.add(tx),
                  () => settled.add(tx),
                )
            }
          },
          () => {},
          current.seen,
        )
        // The throwing subscriber must reach the admission of an insert or
        // an update, so the throw is made rather than passing unnoticed. A
        // subscriber is not told of a delete of a row it was never sent, so
        // such a delete's throwing subscriber runs only when the settled
        // delete shows the row again.
        const subscriberRan =
          current.throws && (current.op !== `delete` || current.seen)
        if (subscriberRan)
          oracleAssertion(`${label}: throwing subscriber ran`, () =>
            expect(
              raised.length,
              `${label}: throwing subscriber ran`,
            ).toBeGreaterThan(0),
          )
        // The write never fails: a throwing subscriber reaches no caller
        // (issue #2602), so the write is admitted and its handler runs.
        expectErrorShape(`${label} direct write`, result, raised)
        oracleAssertion(`${label}: handler calls`, () =>
          expect(
            collections[current.on].handled.calls - handledBefore,
            `${label}: handler calls`,
          ).toBe(1),
        )
        oracleAssertion(`${label}: one direct transaction`, () =>
          expect(created.length, `${label}: one direct transaction`).toBe(1),
        )
        for (const tx of created) {
          // The write always completes: a throwing subscriber never fails it.
          oracleAssertion(`${label}: direct transaction settled`, () =>
            expect(tx.state, `${label}: direct transaction settled`).toBe(
              `completed`,
            ),
          )
          oracleAssertion(`${label}: direct transaction settled`, () =>
            expect(
              settled.has(tx),
              `${label}: direct transaction settled`,
            ).toBe(true),
          )
        }
      } else {
        const states: ReadonlyArray<ModelState> =
          current.type === `edit` ||
          current.type === `cancel` ||
          current.type === `mutateThrows` ||
          current.type === `commit`
            ? [`pending`]
            : current.type === `settle`
              ? [`persisting`]
              : [`pending`, `persisting`]
        const index = model.pick(current.tx, states)
        if (index === undefined) continue
        const modelTx = model.transactions[index]!
        const entry = driven[index]!
        if (
          current.type === `edit` ||
          current.type === `cancel` ||
          current.type === `mutateThrows`
        ) {
          if (modelTx.state !== `pending`) continue
          // An update that leaves the visible row unchanged creates no
          // mutation, so the Collection does not take the transaction.
          if (
            current.type !== `cancel` &&
            model.row(current.on, current.key) === current.value
          )
            continue
          const target = collections[current.on].collection
          const callbackError = new Error(`callback failed`)
          let thrown: unknown
          try {
            entry.tx.mutate(() => {
              if (current.type === `cancel`) {
                target.insert({ id: 9, v: 1 })
                target.delete(9)
                return
              }
              target.update(current.key, (draft) => {
                draft.v = current.value
              })
              if (current.type === `mutateThrows`) throw callbackError
            })
          } catch (error) {
            thrown = error
          }
          if (model.duplicate(index, current.on)) {
            // A second unsettled transaction with a tracked id changes nothing.
            oracleAssertion(`${label}: duplicate id rejected`, () =>
              expect(thrown, `${label}: duplicate id rejected`).toBeInstanceOf(
                DuplicateTransactionIdError,
              ),
            )
            continue
          }
          if (current.type === `mutateThrows`) {
            oracleAssertion(`${label}: callback error rethrown`, () =>
              expect(thrown, `${label}: callback error rethrown`).toBe(
                callbackError,
              ),
            )
          } else {
            oracleAssertion(`${label}: mutate succeeds`, () =>
              expect(thrown, `${label}: mutate succeeds`).toBeUndefined(),
            )
          }
          modelTx.owners.add(current.on)
          if (current.type === `edit`)
            modelTx.writes.set(`${current.on}:${current.key}`, current.value)
        } else if (current.type === `commit`) {
          if (modelTx.state !== `pending`) continue
          entry.tx.commit().then(
            () => (entry.commitResult = { ok: true }),
            (error: unknown) => (entry.commitResult = { ok: false, error }),
          )
          modelTx.state = modelTx.writes.size === 0 ? `completed` : `persisting`
        } else if (current.type === `settle`) {
          if (modelTx.state !== `persisting`) continue
          const mutationError = current.ok ? undefined : new Error(`rejected`)
          const { raised } = await withThrowingSubscribers(
            label,
            current.throwOn,
            () => {
              if (mutationError) entry.outcome.reject(mutationError)
              else entry.outcome.resolve()
            },
            () => {
              if (current.ok) modelTx.state = `completed`
              else model.fail(index)
            },
          )
          expectErrorShape(
            `${label} commit`,
            entry.commitResult ?? { ok: false, error: `commit unsettled` },
            raised,
            mutationError,
          )
        } else if (current.type === `rollback`) {
          if (!model.unsettled(modelTx)) continue
          let sameCall = true
          const { result, raised } = await withThrowingSubscribers(
            label,
            current.throwOn,
            () => entry.tx.rollback(),
            () => {
              model.fail(index)
              // A rollback settles synchronously, before any promise turn.
              if (sameCall) checkTracked(`${label} (same call)`)
              sameCall = false
            },
          )
          expectErrorShape(`${label} rollback`, result, raised)
        } else {
          if (!model.unsettled(modelTx)) continue
          const target = collections[current.on]
          const stop = target.collection.on(`truncate`, () => {
            if (entry.tx.state === `pending` || entry.tx.state === `persisting`)
              entry.tx.rollback()
          })
          try {
            target.utils.begin()
            target.utils.truncate()
            target.writeBase()
            target.utils.commit()
          } finally {
            stop()
          }
          model.fail(index)
        }
      }
      if (current.type === `truncateRollback` || current.type === `commit`)
        checkTracked(`${label} (same call)`)
      await flush()
      check(label)
    }
  } finally {
    for (const entry of driven) {
      if (entry.tx.state === `persisting`) entry.outcome.resolve()
    }
    await flush()
    await collections.A.collection.cleanup()
    await collections.B.collection.cleanup()
  }
}

const history = fc.array(step, { minLength: 1, maxLength: 24 })

// Named regressions, replayed through the same driver and comparison.
const fixedHistories: Array<{ name: string; history: Array<Step> }> = [
  {
    name: `a subscriber throws during an asynchronous success and failure settlement`,
    history: [
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 0, on: `A`, key: 1, value: 3 },
      { type: `edit`, tx: 0, on: `B`, key: 1, value: 3 },
      { type: `commit`, tx: 0 },
      { type: `settle`, tx: 0, ok: true, throwOn: `A` },
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 0, on: `A`, key: 2, value: 4 },
      { type: `edit`, tx: 0, on: `B`, key: 2, value: 4 },
      { type: `commit`, tx: 0 },
      { type: `settle`, tx: 0, ok: false, throwOn: `A` },
    ],
  },
  {
    name: `a merged-away pair, a conflicting rollback that throws, and a truncate rollback`,
    history: [
      { type: `open`, reuse: undefined },
      { type: `cancel`, tx: 0, on: `A` },
      { type: `commit`, tx: 0 },
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 1, on: `A`, key: 1, value: 3 },
      { type: `edit`, tx: 1, on: `B`, key: 1, value: 3 },
      { type: `open`, reuse: undefined },
      // Choices index the eligible transactions: pending 1 and 2 here.
      { type: `edit`, tx: 1, on: `A`, key: 1, value: 4 },
      { type: `rollback`, tx: 0, throwOn: `A` },
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 3, on: `B`, key: 2, value: 5 },
      { type: `truncateRollback`, tx: 3, on: `B` },
    ],
  },
  {
    name: `a rolled-back transaction does not remove a live one that shares its id`,
    history: [
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 0, on: `A`, key: 1, value: 5 },
      { type: `open`, reuse: 0 },
      // Choices index the eligible transactions: pending 0 and 1 here.
      { type: `edit`, tx: 1, on: `B`, key: 1, value: 6 },
      { type: `rollback`, tx: 1, throwOn: undefined },
      { type: `open`, reuse: undefined },
      // Pending 0 and 2: the rollback of 2 also rolls back 0, which shares A1.
      { type: `edit`, tx: 1, on: `A`, key: 1, value: 7 },
      { type: `rollback`, tx: 1, throwOn: undefined },
    ],
  },
  {
    name: `a second live transaction with a tracked id is rejected`,
    history: [
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 0, on: `A`, key: 1, value: 5 },
      { type: `open`, reuse: 0 },
      { type: `edit`, tx: 1, on: `A`, key: 2, value: 6 },
    ],
  },
  {
    name: `conflicting rollbacks that throw settle every transaction and report each subscriber throw uncaught`,
    history: [
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 0, on: `A`, key: 1, value: 5 },
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 1, on: `A`, key: 1, value: 6 },
      { type: `edit`, tx: 1, on: `A`, key: 2, value: 6 },
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 2, on: `A`, key: 1, value: 7 },
      { type: `edit`, tx: 2, on: `B`, key: 2, value: 7 },
      { type: `rollback`, tx: 0, throwOn: `both` },
    ],
  },
  {
    name: `a failed commit whose rollback subscriber throws keeps the mutation error`,
    history: [
      { type: `open`, reuse: undefined },
      { type: `edit`, tx: 0, on: `A`, key: 1, value: 5 },
      { type: `commit`, tx: 0 },
      { type: `settle`, tx: 0, ok: false, throwOn: `A` },
    ],
  },
]

describe(`settled transactions leave every Collection that tracked them`, () => {
  oracleProperty({
    id: PROPERTY,
    law: {
      statement: `A settled transaction leaves every Collection that tracked it, drops its optimistic rows, and settles its public promise despite subscriber failures.`,
      authority: `Transaction settlement and Collection ownership contracts stated above`,
      limits: `Two Collections, four manual transactions, bounded legal mutations and settlement; excludes queued sync holds, offline restoration and mid-history cleanup.`,
    },
    // What this oracle owns: the gap report judges the transaction's settlement
    // and the Collection's tracking of it, by this file's tests.
    owns: [`src/transactions.ts`, `src/collection/state.ts`],
    histories: {
      arbitrary: history,
      runs: 200,
      fixedSeeds: [2080],
      fixed: fixedHistories,
    },
    resolve: (steps) => ({ steps }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`transaction ownership`, plan, observe, () =>
        runHistory(plan.steps),
      ),
    check: forwardAssertionJudgment,
    timeout: 300_000,
  })
})
