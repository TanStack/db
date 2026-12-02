import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, vi } from 'vitest'
import { BTreeIndex } from '../../src/indexes/btree-index.js'
import { createTransaction } from '../../src/transactions.js'
import { stripVirtualProps } from '../utils.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import { withOracleCleanup } from '../oracle-cleanup.js'
import { oracleProperty } from '../oracle-config.js'
import { pass, violation, withinTurns } from '../oracle-property.js'
import { registerFailedFacadeIntervals } from './bucket-facade-failed-interval-oracle.js'
import {
  checkRetirementInvariant,
  driveRetirementInvariant,
  modelRetirementInvariant,
  reachedRetirementInvariant,
  retirementFixed,
  retirementInvariantArbitrary,
  retirementInvariantLaw,
  retirementMappingPlans,
  retirementPlans,
} from './bucket-facade-retirement-invariant-oracle.js'
import { registerFacadePreparation } from './bucket-facade-preparation-oracle.js'
import { registerFacadePrivateOffers } from './bucket-facade-offer-oracle.js'
import {
  BUCKETS,
  Driver,
  expectedRows,
  injectFailure,
  orderOf,
  withCleanup,
} from './bucket-facade-rollback-support.js'
import type { Observation } from '../oracle-property.js'
import type { RetirementHistory as RetirementInvariantHistory } from './bucket-facade-retirement-invariant-oracle.js'
import type {
  BucketKey,
  Model,
  ModelRow,
  Op,
  Row,
} from './bucket-facade-rollback-support.js'

/**
 * # Does a failed facade flush restore exactly what it wrote, and only that?
 *
 * `BucketFacadeAdapter` turns bucket-row deltas from the materialization graph
 * into stable child-facade Collections. A flush writes every pending bucket
 * through ordinary Collection transactions while it defers their events.
 *
 * Three laws hold at the adapter boundary:
 *
 * 1. **Flush atomicity** ("Coherent publication" in
 *    `packages/db/src/query/live/ARCHITECTURE.md`). If a facade write or
 *    commit throws during a flush, or the root commit fails after `prepare()`,
 *    every facade returns to its rows, order and key mapping from before the
 *    flush, the facades the flush created leave the adapter, and no facade
 *    publishes an event or a layout revision. A retryable flush keeps its
 *    pending changes so the next successful flush publishes them exactly once.
 *    An injected commit exception can throw an Error or undefined while its
 *    facade remains ready. The live-query builder keeps its pending root
 *    changes and their facade rows after a retryable root commit failure.
 *    A successful flush publishes, for each facade, an event for each row a
 *    pending operation touched, at most once per row, and no event for any
 *    other row. Replaying those events on the rows the facade showed before
 *    the flush gives the rows it shows after.
 * 2. **Bounded rollback work.** A flush reads the stored rows only of the
 *    facades it writes, through any read path of the stored map. The rows it
 *    reads do not depend on the number or the size of facades that the flush
 *    does not touch.
 * 3. **Layout.** A facade is a Collection-valued include, and "an order-only
 *    change is a ... Collection layout" change ("Inline modes" in the
 *    architecture document). For a facade that exists before and after a
 *    successful flush, the model derives the owed layout revision from the
 *    rows a reader sees on each side. When the rows shown on both sides
 *    appear in a different relative order, exactly one revision is required.
 *    When the shown key sequence is identical, no revision is allowed.
 *    Otherwise membership changed while the common rows kept their relative
 *    order. Insert and delete events already convey that, so the contract
 *    allows zero or one revision. A failed flush publishes no revision.
 *
 * The model is a map from bucket key to the rows its facade shows, kept in
 * order by an order string. It also keeps the operations sent to the graph
 * since the last successful flush. A successful flush applies those
 * operations. A thrown flush leaves the published rows unchanged and keeps the
 * operations pending. A rollback after `prepare()` models a failed root commit:
 * it also leaves the published rows unchanged and keeps the operations
 * pending. The next flush must then compute order changes against the
 * restored state and publish the kept operations once.
 *
 * The history grammar has one edge with ordered rows and buckets `b0`..`b3`.
 * Each step sends a batch of operations to the graph, then flushes. The
 * operations are: activate a bucket, insert a row, update a row's value or
 * order, delete a row, and retire a bucket. Operations apply only to active
 * buckets, as the graph guarantees. A flush either publishes, throws from the
 * commit of an existing facade it writes, throws from the first write of such
 * a facade (leaving its sync transaction open), throws from the commit of a
 * facade it creates, or is rolled back after `prepare()`. Before a step's
 * operations, the step may insert an optimistic row into a held facade
 * through a user transaction that stays pending until cleanup. That row may
 * take an id the graph does not hold in the bucket now, so a later graph row
 * can share its key (`shareId`); the comparison sets such ids aside until a
 * step rolls back the open optimistic rows (`settleLocal`), after which those
 * keys are compared by value. A step
 * may also try to clean up a shown facade from outside the adapter
 * (`cleanup`), as a holder might. The live query owns its facades, so the
 * call throws and the facade keeps receiving the graph's writes. The model
 * keeps only synced rows, so the comparison sets those optimistic rows aside
 * and checks that each stays visible while its facade is held. A step may
 * also hold one shown facade's sync commits behind a persisting user
 * transaction during the flush and up to two later flushes (`holdFor`). The
 * flushes' writes and a rollback's restoring writes then land only when the
 * transaction settles. Steps that end with the hold still open compare only
 * reads, because nothing they wrote has landed. The step that settles it
 * compares rows, and also events and layout when the hold covered only that
 * step. The settled transaction's own row and its events are set aside. A
 * hold still open at the end settles and its rows are compared.
 *
 * The driver runs the real adapter over a D2 graph. After each flush it
 * compares the set of facades the adapter holds with the model's buckets,
 * each facade's ordered rows, the key that `getKeyFromItem` returns for each
 * row, the change events each facade published, and each facade's layout
 * revision. For a facade that existed before a successful flush, it replays
 * the flush's events on the facade's previous rows and checks which rows the
 * events name. After a failed flush it checks that every facade the flush
 * created reports `status === 'cleaned-up'`. Every facade the model shows
 * must report `status === 'ready'`, and every change message a facade
 * delivers must be valid for its subscriber: an insert names an absent key,
 * and an update or delete names a present one.
 * While a hold settles after a failed flush, a restoring sync update can
 * still publish the value the facade already shows; that permitted false
 * positive is the only event a failed flush may publish.
 * The work counter wraps the iteration, `get` and `has` methods of
 * each facade's stored rows during the flush and records which facades the
 * flush read. A fixed history covers nested facades across two edges: the child
 * edge commits, then the parent edge throws. Fixed histories also cover a
 * facade subscriber that throws during publication, which must not hold back
 * another facade's events, and a restore that throws, which must still close
 * every facade's deferred events.
 *
 * Limits:
 * - Facade indexes and the root commit inside a live query are covered by
 *   `bucket-facade-adapter.test.ts` and
 *   `includes-collection-oracle.property.test.ts`.
 * - The graph retracts a bucket's synced rows before it retires the bucket,
 *   but a retired facade can still show rows the graph never sent: an
 *   optimistic row from a user transaction on the facade, or a sync commit
 *   held behind a persisting transaction. The grammar adds optimistic
 *   inserts and optimistic deletes and updates of shown graph rows (the
 *   `local` and `changeShown` step fields). An update builds a copy of the
 *   stored row, which must keep the row's key. The oracle requires a retired facade to show
 *   exactly its visible optimistic rows. Those rows have no synced row, so
 *   they leave when their transactions settle, and every history ends by
 *   settling them and comparing all rows again. A row the graph sent and
 *   never retracted is a contradictory graph
 *   signal, so retiring its bucket throws and the flush restores the facade.
 *   The retirement-invariant companion also generates a pre-resolved facade
 *   whose activation and retirement net to zero in its first flush. Four
 *   origin/retraction cells pair this explicit omitted-retraction fault with
 *   complete-retraction controls and already-active facades. Every draw must
 *   show its actual retirement premise before the shared row-ledger check
 *   compares the flush outcome, retained base, real index, mapping, and events.
 *   A native Chromium receiving witness runs that same driver and judgment.
 *   The `contradict` outcome generates it for a shown facade with rows; every
 *   other retirement follows the graph's retractions, including under a
 *   hold, and must not throw. Held
 *   commits are in the grammar (the `hold` and `holdFor` step fields), one
 *   hold at a time, for up to three flushes. A step that releases a hold
 *   opened earlier checks rows only, not events or layout. Optimistic rows
 *   that share a graph id are not compared by value.
 * - After a failed flush, each facade the flush created must report
 *   `status === 'cleaned-up'`. A facade the adapter retired or replaced is
 *   followed only for its rows. Its events after retirement are not checked.
 * - The adapter is internal. Its public surface is `flush`, `resolve` and
 *   `cleanup`, and `resolve` creates a facade for a bucket it does not hold.
 *   So the driver reads the adapter's private facade map to see which facades
 *   it holds, and wraps its private entry factory to fail a facade that a
 *   flush creates. The rows, events and layout revisions it compares are each
 *   facade's public Collection state.
 * - The flush still copies the adapter's edge and bucket maps, which grows
 *   with the number of buckets. That is bookkeeping, not row work, and this
 *   owner does not measure it.
 */

const PROPERTY = `bucket-facade.rollback-history`
const retryableUndefined = `retryable facade commit throws undefined`
const IDS = [1, 2, 3, 4, 5, 6] as const

/**
 * How a flush ends. `contradict` retires a shown bucket without the graph's
 * retractions, a contradictory graph signal: the flush throws code 240 and
 * restores every facade, as for any failed flush.
 */
type Outcome =
  | `publish`
  | `throw`
  | `throwWrite`
  | `throwStaged`
  | `throwNew`
  | `rollback`
  | `contradict`

type LayoutExpectation = `required` | `forbidden` | `permitted`

/**
 * The layout notification a successful flush owes a facade that exists on
 * both sides. "An order-only change is a ... Collection layout" change, so
 * when the rows the facade shows on both sides appear in a different
 * relative order, a revision is required. When the shown key sequence is
 * identical, a revision is forbidden. Otherwise membership changed while the
 * common rows kept their relative order: insert and delete events already
 * convey that, and the contract neither requires nor forbids a revision.
 */
function layoutExpectation(
  before: Map<number, ModelRow>,
  after: Map<number, ModelRow>,
): LayoutExpectation {
  const previousKeys = expectedRows(before).map((row) => row.id)
  const nextKeys = expectedRows(after).map((row) => row.id)
  if (
    previousKeys.length === nextKeys.length &&
    previousKeys.every((id, index) => id === nextKeys[index])
  ) {
    return `forbidden`
  }
  const common = (keys: Array<number>, other: Array<number>) =>
    keys.filter((id) => other.includes(id))
  const previousCommon = common(previousKeys, nextKeys)
  const nextCommon = common(nextKeys, previousKeys)
  return previousCommon.some((id, index) => id !== nextCommon[index])
    ? `required`
    : `permitted`
}

/**
 * The layout owed to a reader whose facade hides graph rows behind optimistic
 * deletes. The reader's rows decide what is required. The adapter orders only
 * graph rows, so a graph reorder that the hidden rows make invisible permits
 * one revision: a false-positive revision leaves the reader's rows unchanged.
 */
function shownLayoutExpectation(
  before: Map<number, ModelRow>,
  after: Map<number, ModelRow>,
  local: Map<number, boolean>,
): LayoutExpectation {
  const shown = (rows: Map<number, ModelRow>) =>
    new Map([...rows].filter(([id]) => local.get(id) !== false))
  const expectation = layoutExpectation(shown(before), shown(after))
  return expectation === `forbidden` &&
    layoutExpectation(before, after) !== `forbidden`
    ? `permitted`
    : expectation
}

function cloneModel(model: Model): Model {
  return new Map([...model].map(([bucket, rows]) => [bucket, new Map(rows)]))
}

/** Apply operations to a copy of the model, as a successful flush does. */
function applyOps(model: Model, ops: ReadonlyArray<Op>): Model {
  const next = cloneModel(model)
  for (const op of ops) {
    if (op.type === `activate`) next.set(op.bucket, new Map())
    else if (op.type === `retire`) next.delete(op.bucket)
    else if (op.type === `delete`) next.get(op.bucket)!.delete(op.id)
    else
      next.get(op.bucket)!.set(op.id, {
        value: { id: op.id, v: op.v },
        order: orderOf(op.rank, op.id),
      })
  }
  return next
}
/** Buckets whose facade a flush of these operations writes. */
function writtenBuckets(ops: ReadonlyArray<Op>): Set<BucketKey> {
  return new Set(
    ops.filter((op) => op.type !== `activate`).map((op) => op.bucket),
  )
}

/**
 * Turn abstract choices into operations that are legal against the effective
 * state: the published rows plus the operations still pending.
 */
function legalize(
  effective: Model,
  choices: ReadonlyArray<{
    kind: number
    bucket: number
    id: number
    v: number
    rank: number
  }>,
): Array<Op> {
  const state = cloneModel(effective)
  const ops: Array<Op> = []
  for (const choice of choices) {
    const bucket = BUCKETS[choice.bucket]!
    const rows = state.get(bucket)
    let op: Op
    if (!rows) {
      op = { type: `activate`, bucket }
    } else if (choice.kind === 4) {
      op = { type: `retire`, bucket }
    } else {
      const id = IDS[choice.id]!
      if (!rows.has(id)) {
        op = { type: `insert`, bucket, id, v: choice.v, rank: choice.rank }
      } else if (choice.kind === 3) {
        op = { type: `delete`, bucket, id }
      } else {
        op = { type: `update`, bucket, id, v: choice.v, rank: choice.rank }
      }
    }
    ops.push(op)
    const next = applyOps(state, [op])
    state.clear()
    for (const [key, value] of next) state.set(key, value)
  }
  return ops
}

/** The row ids a facade's events may name after these operations. */
function touchedIds(
  bucket: BucketKey,
  previous: Model,
  ops: ReadonlyArray<Op>,
): Set<number> {
  const ids = new Set<number>()
  for (const op of ops) {
    if (op.bucket !== bucket) continue
    if (op.type === `retire`) {
      for (const id of previous.get(bucket)?.keys() ?? []) ids.add(id)
    } else if (op.type !== `activate`) {
      ids.add(op.id)
    }
  }
  return ids
}

/**
 * Exactly-once publication. For each facade that existed before a successful
 * flush, its events name only rows a pending operation touched, each row at
 * most once, and replaying them on its previous rows gives the rows it shows
 * now. A retired or replaced facade must end empty.
 */
function checkEvents(
  previous: Model,
  next: Model,
  ops: ReadonlyArray<Op>,
  facadesBefore: Map<BucketKey, object | undefined>,
  driver: Driver,
  label: string,
): void {
  const changes = driver.takeChanges()
  for (const bucket of BUCKETS) {
    const facade = facadesBefore.get(bucket)
    if (!facade) continue
    const local = driver.local(facade)
    const messages = (changes.get(facade) ?? []).filter(
      (message) => !driver.heldIds.has(message.key) && !local.has(message.key),
    )
    const touched = touchedIds(bucket, previous, ops)
    const named = messages.map((message) => message.key)
    oracleAssertion(`${label}: events of ${bucket} for untouched rows`, () =>
      expect(
        named.filter((id) => !touched.has(id)),
        `${label}: events of ${bucket} for untouched rows`,
      ).toEqual([]),
    )
    oracleAssertion(`${label}: rows of ${bucket} published twice`, () =>
      expect(
        named.filter((id, index) => named.indexOf(id) !== index),
        `${label}: rows of ${bucket} published twice`,
      ).toEqual([]),
    )
    const replayed = new Map(
      [...(previous.get(bucket)?.values() ?? [])].map((row) => [
        row.value.id,
        row.value,
      ]),
    )
    for (const message of messages) {
      if (message.type === `delete`) replayed.delete(message.key)
      else replayed.set(message.key, stripVirtualProps(message.value))
    }
    const stillShown = driver.entry(bucket)?.collection === facade
    const expected = stillShown
      ? new Map(
          [...(next.get(bucket)?.values() ?? [])].map((row) => [
            row.value.id,
            row.value,
          ]),
        )
      : new Map()
    for (const id of local.keys()) {
      replayed.delete(id)
      expected.delete(id)
    }
    oracleAssertion(`${label}: replayed events of ${bucket}`, () =>
      expect(
        Object.fromEntries(replayed),
        `${label}: replayed events of ${bucket}`,
      ).toEqual(Object.fromEntries(expected)),
    )
  }
}

/** Run one history against the model, checking both laws after each flush. */
async function runHistory(
  steps: ReadonlyArray<{
    choices: ReadonlyArray<{
      kind: number
      bucket: number
      id: number
      v: number
      rank: number
    }>
    outcome: Outcome
    throwPick: number
    throwUndefined?: boolean
    local?: number
    shareId?: boolean
    changeShown?: `delete` | `update`
    hold?: number
    holdFor?: number
    cleanup?: number
    settleLocal?: boolean
  }>,
  observeUndefinedFailure?: () => void,
): Promise<void> {
  const driver = new Driver()
  let published: Model = new Map()
  let pending: Array<Op> = []
  // A hold can stay open for later steps. Until it settles, its facade's
  // writes have not landed, so those steps compare nothing but reads.
  let open:
    | { settle: () => Promise<void>; remaining: number; openedAt: number }
    | undefined
  await withCleanup(
    async () => {
      for (const [index, step] of steps.entries()) {
        const label = `step ${index}`
        // Before anything else, the step may roll back the open optimistic
        // rows, outside any hold, so their events precede this flush.
        if (step.settleLocal) driver.settleLocals()
        // A user transaction may first add an optimistic row to a shown facade.
        const localBucket =
          step.local === undefined ? undefined : BUCKETS[step.local]
        if (localBucket && published.has(localBucket)) {
          // The optimistic row may take a graph id the bucket does not hold
          // now, so a later graph row can share its key.
          // A rolled-back delete keeps its row shown, so skip ids shown now
          // as well as ids the pending operations leave.
          const shown = published.get(localBucket) ?? new Map()
          const after =
            applyOps(published, pending).get(localBucket) ?? new Map()
          const facade = driver.entry(localBucket)?.collection
          const taken = facade
            ? driver.local(facade)
            : new Map<number, boolean>()
          // Under an open hold the facade can still show a row the model has
          // already removed.
          const free = IDS.filter(
            (id) =>
              !shown.has(id) &&
              !after.has(id) &&
              !taken.has(id) &&
              !facade?.has(id),
          )
          const shownIds = [...shown.keys()]
          driver.addLocal(
            localBucket,
            step.shareId && free.length > 0
              ? free[index % free.length]
              : undefined,
            step.changeShown && shownIds.length > 0
              ? {
                  id: shownIds[index % shownIds.length]!,
                  type: step.changeShown,
                }
              : undefined,
          )
        }
        // A holder may try to clean up a shown facade. The call is refused,
        // and the facade keeps receiving the graph's writes.
        const cleanupBucket =
          step.cleanup === undefined ? undefined : BUCKETS[step.cleanup]
        if (cleanupBucket && published.has(cleanupBucket))
          await driver.attemptCleanup(cleanupBucket)
        // A persisting user transaction may hold one shown facade's sync
        // commits through this flush and up to two more. It settles before
        // the comparison of its last step.
        const holdBucket =
          step.hold === undefined ? undefined : BUCKETS[step.hold]
        if (!open && holdBucket && published.has(holdBucket)) {
          const settleHold = driver.hold(holdBucket)
          if (settleHold)
            open = {
              settle: settleHold,
              remaining: step.holdFor ?? 0,
              openedAt: index,
            }
        }
        const settle = open?.remaining === 0 ? open.settle : undefined
        // The events and layout of a step that releases a hold opened earlier
        // mix several flushes, so only its rows are compared.
        const spanning = settle !== undefined && open!.openedAt < index
        const ops = legalize(applyOps(published, pending), step.choices)
        driver.send(ops)
        pending = [...pending, ...ops]
        driver.instrument()
        const written = writtenBuckets(pending)
        // A contradictory retirement targets a shown, live facade that keeps
        // rows after the pending operations.
        const afterOps = applyOps(published, pending)
        const contradictTargets = BUCKETS.filter(
          (bucket) =>
            driver.entry(bucket) !== undefined &&
            (afterOps.get(bucket)?.size ?? 0) > 0,
        )
        const contradicted =
          step.outcome === `contradict` && contradictTargets.length > 0
            ? contradictTargets[step.throwPick % contradictTargets.length]!
            : undefined
        if (contradicted) {
          driver.retireWithoutRetractions(contradicted)
          // The retirement check reads that facade's rows.
          written.add(contradicted)
        }
        const before = driver.eventCounts()
        const layoutsBefore = driver.layoutCounts()
        const facadesBefore = new Map(
          BUCKETS.map((bucket) => [bucket, driver.entry(bucket)?.collection]),
        )

        // Throw from the commit of one facade the flush writes. A facade commits
        // only when it has a pending row operation, so choose among existing
        // facades with one. Retiring an empty facade writes nothing.
        // A key inserted and retracted again within the flush, absent before
        // and after, nets to nothing, so the flush writes nothing for it.
        const rowBuckets = new Set(
          pending
            .filter(
              (op) =>
                op.type !== `activate` &&
                op.type !== `retire` &&
                (published.get(op.bucket)?.has(op.id) === true ||
                  afterOps.get(op.bucket)?.has(op.id) === true),
            )
            .map((op) => op.bucket),
        )
        const throwTargets = [...rowBuckets].filter(
          (bucket) => driver.entry(bucket) !== undefined,
        )
        // A facade created in this flush: no facade before the flush, and the
        // pending operations leave its bucket active with rows to commit.
        const afterPending = applyOps(published, pending)
        const newTargets = BUCKETS.filter(
          (bucket) =>
            !driver.entry(bucket) && (afterPending.get(bucket)?.size ?? 0) > 0,
        )
        let outcome = step.outcome
        if (
          (outcome === `throw` ||
            outcome === `throwWrite` ||
            outcome === `throwStaged`) &&
          throwTargets.length === 0
        )
          outcome = `publish`
        if (outcome === `throwNew` && newTargets.length === 0)
          outcome = `publish`
        if (outcome === `contradict` && !contradicted) outcome = `publish`
        const throwsUndefined = outcome === `throw` && step.throwUndefined
        if (
          outcome === `throw` ||
          outcome === `throwWrite` ||
          outcome === `throwStaged`
        ) {
          const target = driver.entry(
            throwTargets[step.throwPick % throwTargets.length]!,
          )!
          injectFailure(
            target.sync!,
            outcome === `throw`
              ? `commit`
              : outcome === `throwWrite`
                ? `write`
                : `staged`,
            throwsUndefined,
          )
        } else if (outcome === `throwNew`) {
          driver.failNewFacade(newTargets[step.throwPick % newTargets.length]!)
        }

        driver.takeReads()
        driver.takeChanges()
        const created = driver.recordCreated()
        if (throwsUndefined) {
          let failure: { cause: unknown } | undefined
          try {
            driver.adapter.flush()
          } catch (cause) {
            failure = { cause }
            observeUndefinedFailure?.()
          }
          oracleAssertion(label, () =>
            expect(failure, label).toStrictEqual({ cause: undefined }),
          )
        } else if (outcome !== `publish` && outcome !== `rollback`) {
          oracleAssertion(label, () =>
            expect(() => driver.adapter.flush(), label).toThrow(
              outcome === `contradict`
                ? `Bucket facade retired with rows the graph did not retract`
                : `injected facade write failure`,
            ),
          )
          if (contradicted) driver.cancelRetirement(contradicted)
        } else {
          const publication = driver.adapter.flush()
          if (outcome === `rollback`) {
            publication.prepare()
            publication.rollback()
          } else {
            publication.publish()
          }
        }
        driver.restoreGetEntry()

        // Bounded rollback work: no facade outside the written buckets is read.
        const reads = driver.takeReads()
        for (const bucket of BUCKETS) {
          if (written.has(bucket)) continue
          const facade = driver.entry(bucket)?.collection
          if (!facade) continue
          oracleAssertion(`${label}: reads of untouched ${bucket}`, () =>
            expect(
              reads.get(facade) ?? 0,
              `${label}: reads of untouched ${bucket}`,
            ).toBe(0),
          )
        }

        if (open && open.remaining > 0) {
          open.remaining--
          // Laws that do not wait for held writes still hold: a failed flush
          // disposes of the facades it created, and the adapter holds exactly
          // the facades the model shows.
          if (outcome !== `publish`)
            for (const facade of created)
              oracleAssertion(`${label}: created facade disposed`, () =>
                expect(facade.status, `${label}: created facade disposed`).toBe(
                  `cleaned-up`,
                ),
              )
          driver.checkHeld(
            outcome === `publish` ? applyOps(published, pending) : published,
            label,
          )
          driver.takeChanges()
          if (outcome === `publish`) {
            published = applyOps(published, pending)
            pending = []
          }
          continue
        }
        // The held commits land when the transaction settles. Every law below
        // is checked after that, so a write the flush held cannot hide.
        await settle?.()
        open = undefined

        const layoutsAfter = driver.layoutCounts()
        if (outcome === `publish` && spanning) {
          published = applyOps(published, pending)
          pending = []
          driver.takeChanges()
          driver.check(published, `${label} (hold released)`)
          continue
        }
        if (outcome === `publish`) {
          const next = applyOps(published, pending)
          // Layout: the revision advances once for each facade whose shown rows
          // reorder, and stays put for any other facade that existed before.
          for (const bucket of BUCKETS) {
            const facade = facadesBefore.get(bucket)
            if (!facade || driver.entry(bucket)?.collection !== facade) continue
            const previous = published.get(bucket)
            const following = next.get(bucket)
            if (!previous || !following) continue
            const advanced =
              (layoutsAfter.get(facade) ?? 0) - (layoutsBefore.get(facade) ?? 0)
            const expectation = shownLayoutExpectation(
              previous,
              following,
              driver.local(facade),
            )
            if (expectation === `permitted`) {
              oracleAssertion(`${label}: layout revision of ${bucket}`, () =>
                expect(
                  advanced,
                  `${label}: layout revision of ${bucket}`,
                ).toBeLessThanOrEqual(1),
              )
            } else {
              oracleAssertion(`${label}: layout revision of ${bucket}`, () =>
                expect(advanced, `${label}: layout revision of ${bucket}`).toBe(
                  expectation === `required` ? 1 : 0,
                ),
              )
            }
          }
          checkEvents(published, next, pending, facadesBefore, driver, label)
          published = next
          pending = []
          driver.check(published, label)
          continue
        }

        // A failed flush restores the published rows and publishes nothing,
        // neither row events nor a layout revision, and disposes of the
        // facades it created.
        for (const facade of created) {
          oracleAssertion(`${label}: created facade disposed`, () =>
            expect(facade.status, `${label}: created facade disposed`).toBe(
              `cleaned-up`,
            ),
          )
        }
        driver.check(published, `${label} (${outcome})`)
        if (spanning) {
          driver.takeChanges()
          continue
        }
        // Settling the hold publishes only its own row's events.
        // Under a hold, the
        // restoring writes land when the transaction settles, and a sync update
        // that restores the shown value can still publish. That repeats the
        // value the facade shows, a permitted false positive; any other event
        // is a change the failed flush must not publish.
        const shownRow = (facade: object, key: number) => {
          const bucket = BUCKETS.find(
            (candidate) => driver.entry(candidate)?.collection === facade,
          )
          return bucket === undefined
            ? undefined
            : published.get(bucket)?.get(key)
        }
        for (const [facade, messages] of driver.takeChanges()) {
          oracleAssertion(`${label}: events after ${outcome}`, () =>
            expect(
              messages
                .filter(
                  (message) =>
                    !(
                      settle &&
                      message.type === `update` &&
                      JSON.stringify(stripVirtualProps(message.value)) ===
                        JSON.stringify(shownRow(facade, message.key)?.value)
                    ),
                )
                .map((message) => message.key)
                .filter((key) => !driver.heldIds.has(key)),
              `${label}: events after ${outcome}`,
            ).toEqual([]),
          )
        }
        const after = driver.eventCounts()
        for (const [facade, count] of before) {
          // The hold's own row adds events when the transaction settles.
          if (!settle)
            oracleAssertion(`${label}: events after ${outcome}`, () =>
              expect(
                after.get(facade),
                `${label}: events after ${outcome}`,
              ).toBe(count),
            )
          oracleAssertion(`${label}: layout revision after ${outcome}`, () =>
            expect(
              layoutsAfter.get(facade),
              `${label}: layout revision after ${outcome}`,
            ).toBe(layoutsBefore.get(facade)),
          )
        }
      }
      // A hold still open at the end settles, and its writes must then match.
      if (open) {
        await open.settle()
        driver.check(published, `end (hold released)`)
      }
      // Open optimistic rows roll back, so keys they hid are compared too.
      driver.settleLocals()
      await Promise.resolve()
      driver.check(published, `end (optimistic rows settled)`)
    },
    () => driver.cleanup(),
  )
}

const choice = fc.record({
  kind: fc.integer({ min: 0, max: 4 }),
  bucket: fc.integer({ min: 0, max: BUCKETS.length - 1 }),
  id: fc.integer({ min: 0, max: IDS.length - 1 }),
  v: fc.integer({ min: 0, max: 9 }),
  rank: fc.integer({ min: 0, max: 9 }),
})
const unmapOptionalBucket = (bucket: unknown): number =>
  bucket === undefined ? -1 : typeof bucket === `number` ? bucket : NaN

const step = fc.record({
  choices: fc.array(choice, { minLength: 1, maxLength: 6 }),
  outcome: fc.constantFrom<Outcome>(
    `publish`,
    `publish`,
    `throw`,
    `throwWrite`,
    `throwStaged`,
    `throwNew`,
    `rollback`,
    `contradict`,
  ),
  throwPick: fc.nat(3),
  throwUndefined: fc.boolean(),
  // About two steps in five add an optimistic row to a facade first.
  local: fc
    .integer({ min: -3, max: BUCKETS.length - 1 })
    .map<number | undefined>(
      (bucket) => (bucket < 0 ? undefined : bucket),
      unmapOptionalBucket,
    ),
  // About two steps in five hold a facade's sync commits behind a persisting
  // transaction during the flush.
  hold: fc
    .integer({ min: -3, max: BUCKETS.length - 1 })
    .map<number | undefined>(
      (bucket) => (bucket < 0 ? undefined : bucket),
      unmapOptionalBucket,
    ),
  // A hold stays open for this step and up to two more.
  holdFor: fc.integer({ min: 0, max: 2 }),
  // An optimistic row sometimes takes a graph id.
  shareId: fc.boolean(),
  // The optimistic change is sometimes a delete or an update of a shown
  // graph row. An update copies the stored row, so the copy must keep its key.
  changeShown: fc.constantFrom<`delete` | `update` | undefined>(
    undefined,
    undefined,
    `delete`,
    `update`,
  ),
  // About one step in eight cleans up a shown facade from outside.
  cleanup: fc
    .integer({ min: -28, max: BUCKETS.length - 1 })
    .map<number | undefined>(
      (bucket) => (bucket < 0 ? undefined : bucket),
      unmapOptionalBucket,
    ),
  // About one step in six first rolls back the open optimistic rows.
  settleLocal: fc.integer({ min: 0, max: 5 }).map(
    (n) => n === 0,
    (settles) => (settles === true ? 0 : settles === false ? 1 : NaN),
  ),
})
const history = fc.array(step, { minLength: 1, maxLength: 8 })
// runHistory runs one generated or fixed history through the real adapter and
// compares it with the model after each flush; checkEvents is its
// exactly-once publication comparison. The model predicts the rows that each
// flush owes, which events it may name, and which layout revision it owes.

// Shared optional fields of the last named history below.
const plainStep = {
  throwPick: 0,
  local: 0,
  hold: 0,
  holdFor: 0,
  shareId: false,
  settleLocal: true,
}

// Fixed histories and regressions of generated and CI failures.
const fixedRollbackHistories: Array<{
  name: string
  steps: Parameters<typeof runHistory>[0]
}> = [
  // Fixed history: a flush that reorders a shown row throws. The retried flush must
  // still publish the layout change, so the failed flush must not leave its
  // new order behind as the facade's current order.
  {
    name: `publishes a reorder on retry after a failed reordering flush`,
    steps: [
      {
        choices: [
          { kind: 0, bucket: 0, id: 0, v: 0, rank: 0 },
          { kind: 0, bucket: 0, id: 0, v: 1, rank: 1 },
          { kind: 0, bucket: 0, id: 1, v: 2, rank: 2 },
        ],
        outcome: `publish`,
        throwPick: 0,
      },
      {
        choices: [{ kind: 0, bucket: 0, id: 0, v: 1, rank: 5 }],
        outcome: `throw`,
        throwPick: 0,
      },
      {
        choices: [{ kind: 0, bucket: 1, id: 0, v: 0, rank: 0 }],
        outcome: `publish`,
        throwPick: 0,
      },
    ],
  },
  // Fixed history: a reorder rolled back after `prepare()`, then sent again. The
  // rollback must restore the facade's current order, or the second flush
  // sees no order change and owes a layout revision it does not publish.
  {
    name: `publishes a reorder sent again after a rolled-back reorder`,
    steps: [
      {
        choices: [
          { kind: 0, bucket: 0, id: 0, v: 0, rank: 0 },
          { kind: 0, bucket: 0, id: 0, v: 1, rank: 1 },
          { kind: 0, bucket: 0, id: 1, v: 2, rank: 2 },
        ],
        outcome: `publish`,
        throwPick: 0,
      },
      {
        choices: [{ kind: 0, bucket: 0, id: 0, v: 1, rank: 5 }],
        outcome: `rollback`,
        throwPick: 0,
      },
      {
        choices: [{ kind: 0, bucket: 0, id: 0, v: 1, rank: 5 }],
        outcome: `publish`,
        throwPick: 0,
      },
    ],
  },
  // Fixed history: a failed root commit, then a retry that carries only changes to
  // other buckets, as a parent-only write would. The retry must still publish
  // the facade change that was pending when the root commit failed.
  {
    name: `publishes a pending facade change after a failed root commit`,
    steps: [
      {
        choices: [
          { kind: 0, bucket: 0, id: 0, v: 0, rank: 0 },
          { kind: 0, bucket: 0, id: 0, v: 1, rank: 1 },
        ],
        outcome: `publish`,
        throwPick: 0,
      },
      {
        choices: [{ kind: 0, bucket: 0, id: 0, v: 2, rank: 1 }],
        outcome: `rollback`,
        throwPick: 0,
      },
      {
        choices: [{ kind: 0, bucket: 1, id: 0, v: 0, rank: 0 }],
        outcome: `publish`,
        throwPick: 0,
      },
    ],
  },
  // A retired facade can still show rows the graph never sent: an optimistic
  // row from a pending user transaction, or a held sync commit behind a
  // persisting one. Retiring the bucket must not fail the flush.
  {
    name: `retires a bucket whose facade shows an optimistic row`,
    steps: [
      {
        choices: [
          { kind: 0, bucket: 0, id: 0, v: 1, rank: 1 },
          { kind: 0, bucket: 0, id: 0, v: 1, rank: 1 },
        ],
        outcome: `publish`,
        throwPick: 0,
      },
      {
        choices: [{ kind: 4, bucket: 0, id: 0, v: 0, rank: 0 }],
        outcome: `publish`,
        throwPick: 0,
        local: 0,
      },
    ],
  },
  // Fixed history: a failed flush that writes two existing buckets and retires a
  // third restores all three, then the retried flush applies everything.
  {
    name: `restores two written buckets and a retired bucket, then retries`,
    steps: [
      {
        choices: [
          { kind: 0, bucket: 0, id: 0, v: 1, rank: 1 },
          { kind: 0, bucket: 1, id: 0, v: 1, rank: 1 },
          { kind: 0, bucket: 2, id: 0, v: 1, rank: 1 },
          { kind: 0, bucket: 0, id: 0, v: 1, rank: 1 },
          { kind: 0, bucket: 1, id: 1, v: 2, rank: 0 },
          { kind: 0, bucket: 2, id: 0, v: 1, rank: 1 },
        ],
        outcome: `publish`,
        throwPick: 0,
      },
      {
        choices: [
          { kind: 0, bucket: 0, id: 0, v: 5, rank: 9 },
          { kind: 3, bucket: 1, id: 1, v: 0, rank: 0 },
          { kind: 4, bucket: 2, id: 0, v: 0, rank: 0 },
        ],
        outcome: `throw`,
        throwPick: 1,
      },
      {
        choices: [{ kind: 0, bucket: 3, id: 2, v: 3, rank: 2 }],
        outcome: `publish`,
        throwPick: 0,
      },
    ],
  },
  // Fixed regression of a generated failure: an update to a row that an earlier
  // flush wrote behind a still-persisting transaction keeps the row.
  {
    name: `updates a row that a persisting transaction still holds`,
    steps: [
      {
        choices: [{ kind: 0, bucket: 0, id: 0, v: 0, rank: 0 }],
        outcome: `publish`,
        throwPick: 0,
      },
      {
        choices: [{ kind: 0, bucket: 0, id: 0, v: 1, rank: 0 }],
        outcome: `publish`,
        throwPick: 0,
        hold: 0,
        holdFor: 1,
      },
      {
        choices: [{ kind: 0, bucket: 0, id: 0, v: 2, rank: 0 }],
        outcome: `publish`,
        throwPick: 0,
      },
    ],
  },
  // Fixed regression of a CI failure: a rollback restores a row that an earlier
  // flush wrote behind a still-persisting transaction. The restore must write
  // it as an update, because the held insert lands first.
  {
    name: `restores a held row after a rolled-back update`,
    steps: [
      {
        choices: [{ kind: 0, bucket: 3, id: 0, v: 0, rank: 0 }],
        outcome: `publish`,
        throwPick: 0,
      },
      {
        choices: [
          { kind: 0, bucket: 3, id: 5, v: 0, rank: 0 },
          { kind: 0, bucket: 0, id: 0, v: 0, rank: 0 },
        ],
        outcome: `publish`,
        throwPick: 0,
        hold: 3,
        holdFor: 1,
      },
      {
        choices: [{ kind: 0, bucket: 3, id: 5, v: 1, rank: 0 }],
        outcome: `rollback`,
        throwPick: 0,
      },
    ],
  },
  // Fixed regression of a generated failure: an optimistic row shares a graph
  // id, is rolled back, and then a flush fails while writing the facade. The
  // failed flush publishes nothing.
  {
    name: `publishes nothing from a failed flush after a shared optimistic row leaves`,
    steps: [
      {
        ...plainStep,
        cleanup: 0,
        choices: [{ kind: 0, bucket: 1, id: 0, v: 0, rank: 0 }],
        outcome: `publish`,
      },
      {
        ...plainStep,
        cleanup: 0,
        choices: [{ kind: 0, bucket: 0, id: 0, v: 0, rank: 0 }],
        outcome: `publish`,
      },
      {
        ...plainStep,
        shareId: true,
        choices: [
          { kind: 0, bucket: 0, id: 2, v: 0, rank: 0 },
          { kind: 0, bucket: 0, id: 0, v: 0, rank: 0 },
        ],
        outcome: `publish`,
      },
      {
        ...plainStep,
        cleanup: 1,
        choices: [{ kind: 0, bucket: 0, id: 0, v: 0, rank: 0 }],
        outcome: `throwWrite`,
      },
    ],
  },
]

describe(`bucket facade rollback`, () => {
  // These histories wait on authored promises, never on elapsed time. Install
  // deterministic timestamp clocks before capture so the work bound can judge
  // their database work. Every production action remains inside its driver.
  beforeAll(() => {
    vi.useFakeTimers({ toFake: [`Date`, `performance`] })
  })
  afterAll(() => {
    vi.useRealTimers()
  })
  // A point update and its rollback need the touched key's prior projected
  // row. Enumerating the facade's whole previous base adds work independent
  // of the update. Compare the public base after the selected outcome as
  // well, so omitting the undo reads cannot pass on work alone.
  const pointWorkLaw = `A facade point update prepares and restores only the prior row it touches.`
  const pointOutcomes = [`publish`, `rollback`] as const
  type PointHistory = {
    outcome: (typeof pointOutcomes)[number]
    size: number
    value: number
  }
  oracleProperty({
    id: `bucket-facade.point-rollback-work`,
    law: {
      statement: pointWorkLaw,
      authority: `ARCHITECTURE.md, Nested materialization and Coherent publication. Restoration changes only the keys the flush wrote.`,
      limits: `One existing ordered facade, one changed value at a stable rank, with or without rollback. Work measures public-key iteration, row iteration, point reads and projected row enumeration during the real flush.`,
    },
    owns: [`src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.flush`],
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.record({
        outcome: fc.constantFrom(...pointOutcomes),
        size: fc.integer({ min: 4, max: 24 }),
        value: fc.integer({ min: 1, max: 24 }),
      }),
      runs: 16,
      fixedSeeds: [20261125],
      states: pointOutcomes,
      constructed: pointOutcomes.map((outcome) => ({
        name: outcome,
        enters: [outcome],
        build: (history: PointHistory) => ({ ...history, outcome }),
      })),
    },
    model: ({ outcome, size, value }) => ({
      otherRowsRead: [],
      rows: Array.from({ length: size }, (_, id) => [
        id,
        id === 1 && outcome === `publish` ? value : 0,
      ]),
    }),
    driver: ({ outcome, size, value }, observe) => {
      const driver = new Driver()
      const bucket = BUCKETS[0]
      return withCleanup(
        () => {
          driver.send([
            { type: `activate`, bucket },
            ...Array.from({ length: size }, (_, id): Op => ({
              type: `insert`,
              bucket,
              id,
              v: 0,
              rank: 0,
            })),
          ])
          driver.adapter.flush().publish()
          const { collection } = driver.entry(bucket)!
          const state = collection._state
          const { entries, keys, get, has } = state.syncedData
          const accepted = state.acceptedSyncedEntries
          const otherRowsRead = new Set<number>()
          const record = (id: number) => {
            if (id !== 1) otherRowsRead.add(id)
          }
          function* counted(rows: Iterable<[number, Row]>) {
            for (const [id, row] of rows) {
              record(id)
              yield [id, row] as [number, Row]
            }
          }
          state.syncedData.entries = () =>
            counted(entries.call(state.syncedData))
          state.syncedData.keys = function* () {
            for (const id of keys.call(state.syncedData)) {
              record(id)
              yield id
            }
          }
          state.syncedData.get = (id) => {
            record(id)
            return get.call(state.syncedData, id)
          }
          state.syncedData.has = (id) => {
            record(id)
            return has.call(state.syncedData, id)
          }
          state.acceptedSyncedEntries = () => counted(accepted.call(state))
          try {
            driver.send([{ type: `update`, bucket, id: 1, v: value, rank: 0 }])
            const publication = driver.adapter.flush()
            if (outcome === `rollback`) publication.rollback()
            else publication.publish()
          } finally {
            state.syncedData.entries = entries
            state.syncedData.keys = keys
            state.syncedData.get = get
            state.syncedData.has = has
            state.acceptedSyncedEntries = accepted
          }
          observe(`point update ended`, outcome)
          observe(`point update work and base`, {
            otherRowsRead: [...otherRowsRead].sort(
              (left, right) => left - right,
            ),
            rows: [...collection.base]
              .map(([id, row]) => [id, row.v])
              .sort(([left], [right]) => left! - right!),
          })
        },
        () => driver.cleanup(),
      )
    },
    reached: ({ outcome }, trace) =>
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `point update ended` && value === outcome,
      )
        ? [outcome]
        : [],
    check: (_history, trace, expected) => {
      const checkpoint = `point update work and base`
      const actual = trace.find((item) => item.checkpoint === checkpoint)?.value
      return JSON.stringify(actual) === JSON.stringify(expected)
        ? pass
        : violation(
            checkpoint,
            `rollback read unrelated rows or changed the base`,
            pointWorkLaw,
            { actual, expected },
          )
    },
    calibrations: [
      {
        name: `the flush also visits an untouched key`,
        law: pointWorkLaw,
        history: { constructed: `rollback` },
        corrupt: (trace) =>
          trace.map((entry) =>
            entry.checkpoint === `point update work and base`
              ? {
                  ...entry,
                  value: { ...(entry.value as object), otherRowsRead: [0] },
                }
              : entry,
          ),
      },
    ],
  })

  // Cleanup ends the adapter's ownership from receiving index, readiness, or
  // change callbacks. Neither the remainder of the flush nor rollback can
  // reacquire it, and a standalone flush still returns its typed handle.
  const cleanupLaw = `Cleanup ends adapter ownership without letting unfinished work reacquire it; a standalone flush still returns its callable publication protocol.`
  const callbackResults = [`returns`, `throws`] as const
  const cleanupCuts = [
    `preparation`,
    `rollback`,
    `standalone commit`,
    `readiness`,
    `queued delivery`,
  ] as const
  type CleanupHistory = {
    cut: (typeof cleanupCuts)[number]
    result: (typeof callbackResults)[number]
    value: number
  }
  const cleanupState = ({ cut, result }: CleanupHistory) =>
    `${cut}: callback ${result}` as const
  const cleanupCases = cleanupCuts.flatMap((cut) =>
    callbackResults.map((result) => {
      const build = (history: CleanupHistory) => ({
        ...history,
        cut,
        result,
      })
      const name = cleanupState({ cut, result, value: 1 })
      return { name, enters: [name], build }
    }),
  )
  oracleProperty({
    id: `bucket-facade.cleanup-during-preparation`,
    law: {
      statement: cleanupLaw,
      authority: `ARCHITECTURE.md, Coherent publication, Nested materialization, and Cleanup, restart, and detached waiters; the FacadePublication return type of BucketFacadeAdapter.flush().`,
      limits: `Two facades. An index, readiness callback, or queued change callback ends the adapter during preparation, standalone commit, readiness, delivery, or rollback. The callback returns or throws. Ownership, pending work, the standalone publication protocol and facade status are measured at the adapter boundary.`,
    },
    owns: [
      `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.flush`,
      `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.prepareChanges`,
    ],
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.record({
        cut: fc.constantFrom(...cleanupCuts),
        result: fc.constantFrom(...callbackResults),
        value: fc.integer({ min: 1, max: 12 }),
      }),
      fixedSeeds: [20261124],
      runs: 12,
      states: cleanupCases.map(({ name }) => name),
      constructed: cleanupCases,
    },
    model: ({ cut }) => ({
      owned: [],
      pending: false,
      statuses: [`cleaned-up`, `cleaned-up`],
      callable: cut === `standalone commit` ? true : null,
      unexpected: null,
    }),
    driver: (history, observe) => {
      const { cut, result, value } = history
      const driver = new Driver()
      const callbackFailure = new Error(`owner cleanup callback`)
      return withCleanup(
        async () => {
          const buckets = BUCKETS.slice(0, 2)
          let callable: boolean | null = null
          let unexpected: string | null = null
          const endRun = () => {
            driver.adapter.cleanup()
            observe(`owner ends the adapter run`, cleanupState(history))
            if (result === `throws`) throw callbackFailure
          }
          const record = (
            facades: Array<
              NonNullable<ReturnType<Driver[`entry`]>>[`collection`]
            >,
          ) => {
            observe(`retired facade ownership`, {
              owned: buckets.filter((bucket) => driver.entry(bucket)),
              pending: driver.adapter.hasPendingChanges(),
              statuses: facades.map((facade) => facade.status),
              callable,
              unexpected,
            })
          }
          if (cut === `readiness`) {
            // Readiness is an application callback over installed rows. It can
            // end ownership before the adapter reaches another new facade.
            const facades = buckets.map((bucket) =>
              driver.resolvePrivateFacade(bucket),
            )
            const stop = facades[0]!.onFirstReady(endRun)
            try {
              driver.send(
                buckets.flatMap((bucket): Array<Op> => [
                  { type: `activate`, bucket },
                  { type: `insert`, bucket, id: 1, v: value, rank: 0 },
                ]),
              )
              try {
                driver.adapter.flush().publish()
              } catch (error) {
                if (error !== callbackFailure)
                  unexpected =
                    error instanceof Error ? error.message : String(error)
              }
              record(facades)
            } finally {
              stop()
            }
            return
          }
          driver.send(
            buckets.flatMap((bucket): Array<Op> => [
              { type: `activate`, bucket },
              { type: `insert`, bucket, id: 1, v: 0, rank: 0 },
            ]),
          )
          driver.adapter.flush().publish()
          const facades = buckets.map(
            (bucket) => driver.entry(bucket)!.collection,
          )
          if (cut === `queued delivery`) {
            const subscriber = facades[0]!.subscribeChanges(
              (changes) => {
                if (
                  changes.some(
                    ({ key, value: row }) => key === 1 && row.v === value,
                  )
                )
                  endRun()
              },
              { includeInitialState: false },
            )
            const settle = driver.hold(BUCKETS[0])!
            try {
              driver.send([
                {
                  type: `update`,
                  bucket: BUCKETS[0],
                  id: 1,
                  v: value,
                  rank: 0,
                },
              ])
              driver.adapter.flush().publish()
              try {
                await settle()
              } catch (error) {
                if (error !== callbackFailure)
                  unexpected =
                    error instanceof Error ? error.message : String(error)
              }
              // The facade's applied receipt settles in the same publication;
              // let its already-authored continuation observe ended ownership.
              await Promise.resolve()
              record(facades)
            } finally {
              subscriber.unsubscribe()
            }
            return
          }
          class CleanupIndex extends BTreeIndex<number> {
            override update(key: number, previous: Row, next: Row) {
              super.update(key, previous, next)
              if (
                cut !== `rollback`
                  ? next.v !== value
                  : previous.v !== value || next.v !== 0
              )
                return
              endRun()
            }
          }
          facades[0]!.createIndex((row) => row.v, { indexType: CleanupIndex })
          driver.send([
            { type: `update`, bucket: BUCKETS[0], id: 1, v: value, rank: 0 },
          ])
          if (cut === `preparation`) {
            const apply = driver.adapter
              .offerPendingChanges()
              .stage(true, () => {})
            apply.accept()
            driver.send([
              { type: `update`, bucket: BUCKETS[1], id: 1, v: value, rank: 0 },
            ])
            const publication = apply()
            publication?.install()
            publication?.publish()
          } else if (cut === `standalone commit`) {
            // flush() always returns a usable FacadePublication, including
            // when an index callback ended the owner during its sync commit.
            try {
              const publication = driver.adapter.flush()
              callable =
                typeof publication.prepare === `function` &&
                typeof publication.publish === `function` &&
                typeof publication.rollback === `function`
              publication.prepare()
              publication.publish()
            } catch (error) {
              unexpected =
                error instanceof Error ? error.message : String(error)
            }
          } else {
            const publication = driver.adapter.flush()
            publication.prepare()
            try {
              publication.rollback()
            } catch (error) {
              if (error !== callbackFailure) throw error
            }
          }
          record(facades)
        },
        () => driver.cleanup(),
      )
    },
    reached: (history, trace) =>
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint === `owner ends the adapter run` &&
          value === cleanupState(history),
      )
        ? [cleanupState(history)]
        : [],
    check: (_history, trace, expected) => {
      const checkpoint = `retired facade ownership`
      const actual = trace.find((item) => item.checkpoint === checkpoint)?.value
      return JSON.stringify(actual) === JSON.stringify(expected)
        ? pass
        : violation(
            checkpoint,
            `cleanup restored retired ownership`,
            cleanupLaw,
            { actual, expected },
          )
    },
  })

  // A canonical bucket row supplies a public Collection key. A contradictory
  // key ends the flush before it opens that facade's sync transaction, even
  // when the same graph output contains a valid prefix for the facade.
  const invalidKeyLaw = `A contradictory public key fails facade preparation before opening a sync transaction for that facade.`
  const invalidKeyKinds = [`null`, `boolean`, `object`] as const
  type InvalidKeyHistory = {
    kind: (typeof invalidKeyKinds)[number]
    value: number
    prefix: number
  }
  oracleProperty({
    id: `bucket-facade.invalid-public-key`,
    law: {
      statement: invalidKeyLaw,
      authority: `ARCHITECTURE.md, Weighted relations and public keys and Coherent publication, plus AGENTS.md, Separate Valid Edge Cases from Contract Contradictions`,
      limits: `One published facade, one to five valid preceding rows in its next flush, and one contradictory canonical row from the graph output. Production observations end at the adapter and its receiving Collection.`,
    },
    owns: [
      `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.flush`,
      `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.getEntry`,
      `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.prepareChange`,
    ],
    work: { ratio: 1 },
    histories: {
      arbitrary: fc.record({
        kind: fc.constantFrom(...invalidKeyKinds),
        value: fc.integer({ min: -9, max: 9 }),
        prefix: fc.integer({ min: 1, max: 5 }),
      }),
      fixedSeeds: [20261124],
      runs: 12,
      states: invalidKeyKinds,
      constructed: invalidKeyKinds.map((kind) => ({
        name: kind,
        enters: [kind],
        build: (history: InvalidKeyHistory) => ({ ...history, kind }),
      })),
    },
    model: ({ value }) => ({
      error: `Bucket facade row has no public key`,
      opened: 0,
      rows: [{ id: 1, v: value }],
      events: 0,
    }),
    driver: ({ kind, value, prefix }, observe) => {
      const driver = new Driver()
      return withCleanup(
        () => {
          const bucket = BUCKETS[0]
          driver.send([
            { type: `activate`, bucket },
            { type: `insert`, bucket, id: 1, v: value, rank: 0 },
          ])
          driver.adapter.flush().publish()
          const { collection, sync: entrySync } = driver.entry(bucket)!
          const sync = entrySync!
          let events = 0
          const subscriber = collection.subscribeChanges(
            (changes) => {
              events += changes.length
            },
            { includeInitialState: false },
          )
          const begin = sync.begin
          let opened = 0
          sync.begin = (options) => {
            opened++
            begin(options)
          }
          try {
            driver.send(
              Array.from({ length: prefix }, (_, index) => ({
                type: `insert` as const,
                bucket,
                id: index + 2,
                v: value,
                rank: index + 1,
              })),
            )
            const badKey =
              kind === `null` ? null : kind === `boolean` ? false : { value }
            driver.sendInvalidPublicKey(bucket, badKey)
            observe(`canonical key contradiction`, {
              kind,
              existing: collection.has(1),
              privatePrefix: !collection.has(prefix + 1),
            })
            let error: string | null = null
            try {
              driver.adapter.flush().publish()
            } catch (thrown) {
              error = thrown instanceof Error ? thrown.message : String(thrown)
            }
            observe(`after invalid public key`, {
              error,
              opened,
              rows: collection.toArray.map(({ id, v }) => ({ id, v })),
              events,
            })
          } finally {
            sync.begin = begin
            subscriber.unsubscribe()
          }
        },
        () => driver.cleanup(),
      )
    },
    reached: ({ kind }, trace) => {
      const input = trace.find(
        ({ checkpoint }) => checkpoint === `canonical key contradiction`,
      )?.value as
        { kind: string; existing: boolean; privatePrefix: boolean } | undefined
      return input?.kind === kind && input.existing && input.privatePrefix
        ? [kind]
        : []
    },
    check: (_history, trace, expected) => {
      const cut = `after invalid public key`
      const actual = trace.find(({ checkpoint }) => checkpoint === cut)?.value
      return JSON.stringify(actual) === JSON.stringify(expected)
        ? pass
        : violation(
            cut,
            `the facade accepted or began applying contradictory graph output`,
            invalidKeyLaw,
            { actual, expected },
          )
    },
  })

  describe(`publication receiving boundaries`, () => {
    // A held retirement survives a later graph turn that activates and retires
    // the same bucket before that turn ends. The bucket stays inactive at the
    // publication cut. A later public active interval gets a fresh facade.
    const heldRetirementLaw = `Private activity cannot cancel an earlier held retirement or retain buckets absent from both published and held output; cleanup rejects unfinished preloads on discarded private facades.`
    const retirementModes = [
      `retirement`,
      `unreferenced`,
      `referenced`,
    ] as const
    const emptyRetirementState = `empty graph turns follow published retirement`
    const privatePreludeState = `a resolved private interval retires with zero net activity`
    const privatePreloadState = `discarded private facades have unfinished preloads`
    const independentTailCut = `independent publications after retirement`
    const independentTailState = (declines: boolean) =>
      declines
        ? `independent preparation is declined after another edge retires`
        : `independent output publishes immediately after another edge retires`
    const independentTailReachLaw = `Every generated independent tail reaches its declared publication schedule.`
    type RetirementTail = { declines: boolean; updates: number; value: number }
    type RetirementHistory = {
      intervals: number
      transient: number
      mode: (typeof retirementModes)[number]
      emptyTurns: number
      zeroPrelude: boolean
      tail?: RetirementTail
    }

    // The retired edge stays absent from the public result. Only the second
    // edge has graph writes. Its independent user mutation can hold a prepared
    // update, which leaves the last graph row and subscriber's snapshot intact
    // until the retry applies. Compare the actual row and keyed update at every
    // publication. The work bound measures the adapter across this history.
    function modelTail(tail?: RetirementTail) {
      if (!tail) return []
      return Array.from({ length: tail.updates }, (_, index) => {
        const value = tail.value + index
        const previous = index === 0 ? 0 : value - 1
        const prior = { row: previous, events: [] }
        return {
          appliedFirst: !tail.declines,
          held: tail.declines
            ? { beforeRollback: prior, afterRollback: prior }
            : null,
          retired: [],
          published: {
            row: value,
            events: [{ type: `update`, previous, value, read: value }],
          },
        }
      })
    }

    async function driveTail(
      driver: Driver,
      bucket: BucketKey,
      retired: NonNullable<ReturnType<Driver[`entry`]>>[`collection`],
      tail: RetirementTail,
    ) {
      const independent = driver.entry(bucket, `independent`)!.collection
      const events: Array<{
        type: string
        previous: number | undefined
        value: number
        read: number | undefined
      }> = []
      const subscription = independent.subscribeChanges(
        (changes) => {
          // The user's independent optimistic row has a different key. This
          // comparison tracks the graph-owned row and its change messages.
          for (const change of changes)
            if (change.key === 1)
              events.push({
                type: change.type,
                previous: change.previousValue?.v,
                value: change.value.v,
                read: independent.get(1)?.v,
              })
        },
        { includeInitialState: false },
      )
      const read = () => ({ row: independent.get(1)?.v, events: [...events] })
      type Snapshot = ReturnType<typeof read>
      type Declined = { beforeRollback: Snapshot; afterRollback: Snapshot }
      const prepare = () => driver.adapter.flush(true, `root`)
      const publish = (
        publication: NonNullable<ReturnType<typeof prepare>>,
      ) => {
        publication.install()
        publication.ready()
        publication.publish()
      }

      return withOracleCleanup(async () => {
        const cuts: Array<{
          appliedFirst: boolean
          held: Declined | null
          retired: Array<number>
          published: Snapshot
        }> = []
        for (let index = 0; index < tail.updates; index++) {
          events.length = 0
          driver.send(
            [{ type: `update`, bucket, id: 1, v: tail.value + index, rank: 0 }],
            `independent`,
          )
          const attempt = prepare()
          if (!attempt) return cuts
          // A real mutation enters persistence after graph preparation, as
          // it can from root index preparation before core rechecks the group.
          const settle = tail.declines
            ? driver.hold(bucket, `independent`)
            : undefined
          let appliedFirst: boolean
          let held: Declined | null = null
          try {
            appliedFirst = attempt.refresh()
            if (appliedFirst) publish(attempt)
            else {
              // A successful rollback can hide rows exposed by a declined
              // preparation. Read at the return from refresh and after undo.
              const beforeRollback = read()
              attempt.rollback()
              held = { beforeRollback, afterRollback: read() }
            }
          } finally {
            await settle?.()
          }
          if (!appliedFirst) {
            const retry = prepare()
            if (!retry) return cuts
            publish(retry)
          }
          cuts.push({
            appliedFirst,
            held,
            retired: [...retired.keys()],
            published: read(),
          })
        }
        return cuts
      }, [() => subscription.unsubscribe()])
    }

    function reachedIndependentTail(
      tail: RetirementTail,
      trace: ReadonlyArray<Observation>,
    ): boolean {
      const cuts = trace.find(
        ({ checkpoint }) => checkpoint === independentTailCut,
      )?.value as Awaited<ReturnType<typeof driveTail>> | undefined
      return (
        cuts?.length === tail.updates &&
        cuts.every(
          ({ appliedFirst, retired, published }) =>
            appliedFirst === !tail.declines &&
            retired.length === 0 &&
            published.events.length === 1,
        )
      )
    }

    oracleProperty({
      id: `bucket-facade.held-activity-retirement`,
      law: {
        statement: heldRetirementLaw,
        authority: `ARCHITECTURE.md, Nested materialization, Coherent publication, law 13 (Space), and Cleanup, restart, and detached waiters (unfinished initial preload rejects with AbortError).`,
        limits: `One published D2 bucket, one accepted retirement, up to fifteen standalone or held private intervals, and zero to twelve empty turns after retirement. An optional second edge publishes two to six independent updates after retirement. Those updates can apply immediately or first decline application for a persisting mutation. A private root reference may start preload before its route retracts. Retained facades are measured at the adapter boundary; preload outcomes are read after owner cleanup.`,
      },
      owns: [`src/query/live/bucket-facade-adapter.ts`],
      work: { ratio: 1 },
      histories: {
        arbitrary: fc.record({
          intervals: fc.integer({ min: 0, max: 2 }),
          transient: fc.integer({ min: 1, max: 15 }),
          mode: fc.constantFrom(...retirementModes),
          emptyTurns: fc.integer({ min: 0, max: 12 }),
          zeroPrelude: fc.boolean(),
          tail: fc.option(
            fc.record({
              declines: fc.boolean(),
              updates: fc.integer({ min: 2, max: 6 }),
              value: fc.integer({ min: 1, max: 12 }),
            }),
            { nil: undefined },
          ),
        }),
        fixedSeeds: [20261124],
        runs: 12,
        states: [
          ...retirementModes,
          emptyRetirementState,
          privatePreludeState,
          privatePreloadState,
          independentTailState(false),
          independentTailState(true),
        ],
        constructed: [
          ...retirementModes.map((mode) => ({
            name: mode,
            enters: [
              mode,
              emptyRetirementState,
              ...(mode === `referenced`
                ? [privatePreludeState, privatePreloadState]
                : []),
            ],
            build: (history: RetirementHistory) => ({
              ...history,
              mode,
              emptyTurns: 12,
              zeroPrelude: true,
              tail: undefined,
            }),
          })),
          ...[false, true].map((declines) => ({
            name: independentTailState(declines),
            enters: [`retirement`, independentTailState(declines)],
            build: (history: RetirementHistory): RetirementHistory => ({
              ...history,
              mode: `retirement`,
              emptyTurns: 0,
              zeroPrelude: false,
              tail: {
                declines,
                updates: history.tail?.updates ?? history.intervals + 2,
                value: history.tail?.value ?? Math.min(history.transient, 12),
              },
            }),
          })),
        ],
        fixed: [0, 1, 2].map((intervals) => ({
          name: `retires a facade after ${intervals} private active intervals`,
          history: {
            intervals,
            transient: 1,
            mode: `retirement` as const,
            emptyTurns: 3,
            zeroPrelude: true,
            tail: undefined,
          },
        })),
      },
      model: ({ mode, transient, tail }) => ({
        preludeFailure: null,
        retainedPreludeFacades: [],
        admitted: mode === `retirement` ? 0 : transient,
        retainedActivity: [BUCKETS[0]],
        retainedRowKeys: [[BUCKETS[0], 1]],
        retainedPrivateFacades: [],
        retained: [1],
        retired: [],
        [independentTailCut]: modelTail(tail),
        newIdentity: true,
        fresh: [1],
        privatePreloads:
          mode === `referenced`
            ? Array.from({ length: transient }, () => `AbortError`)
            : [],
      }),
      driver: (
        { intervals, transient, mode, emptyTurns, zeroPrelude, tail },
        observe,
      ) => {
        const driver = new Driver(tail !== undefined)
        return withCleanup(
          async () => {
            const bucket = BUCKETS[0]
            const prelude: Array<string> = []
            if (zeroPrelude) {
              for (let index = 0; index < transient; index++) {
                const temporary = `standalone-private-${index}`
                prelude.push(temporary)
                driver.send([
                  { type: `activate`, bucket: temporary },
                  {
                    type: `insert`,
                    bucket: temporary,
                    id: 1,
                    v: index,
                    rank: 0,
                  },
                ])
                if (mode === `referenced`)
                  driver.resolvePrivateFacade(temporary)
                driver.send([{ type: `retire`, bucket: temporary }])
                const { pending } = driver.adapter as unknown as {
                  pending: { activity: Map<string, Map<string, number>> }
                }
                if (
                  pending.activity.get(`children`)?.get(temporary) === 0 &&
                  driver.entry(temporary)
                )
                  observe(privatePreludeState, true)
                try {
                  driver.adapter.flush().publish()
                } catch (error) {
                  observe(
                    `preludeFailure`,
                    error instanceof Error ? error.message : String(error),
                  )
                  return
                }
              }
            }
            observe(`preludeFailure`, null)
            // Count retained facade resources for routes absent from output;
            // the empty edge-container representation is deliberately ignored.
            observe(
              `retainedPreludeFacades`,
              prelude.filter((key) => driver.entry(key)),
            )
            const activate: ReadonlyArray<Op> = [
              { type: `activate`, bucket },
              { type: `insert`, bucket, id: 1, v: 2, rank: 0 },
            ]
            const retire: Op = { type: `retire`, bucket }
            if (tail) {
              driver.send(
                [
                  { type: `activate`, bucket },
                  { type: `insert`, bucket, id: 1, v: 0, rank: 0 },
                ],
                `independent`,
              )
              driver.adapter.flush().publish()
            }
            driver.send(activate)
            driver.adapter.flush().publish()
            const prior = driver.entry(bucket)!.collection
            const acceptHeldOutput = () => {
              const apply = driver.adapter
                .offerPendingChanges()
                .stage(true, () => {})
              apply.accept()
              return apply
            }
            driver.send([retire])
            const applyHeldOutput = acceptHeldOutput()
            for (let i = 0; i < intervals; i++) {
              // Deliver consecutive graph output with no publication between the
              // start and end of a private active interval.
              driver.send(activate)
              driver.send([retire])
              acceptHeldOutput()
            }
            const privateBuckets: Array<BucketKey> = []
            const privatePreloads: Array<{
              outcome: string
              facade: NonNullable<ReturnType<Driver[`entry`]>>[`collection`]
            }> = []
            let preloadsStarted = 0
            let admitted = 0
            if (mode !== `retirement`) {
              for (let i = 0; i < transient; i++) {
                const temporary = `private-${i}`
                privateBuckets.push(temporary)
                driver.send([
                  { type: `activate`, bucket: temporary },
                  { type: `insert`, bucket: temporary, id: 1, v: i, rank: 0 },
                ])
                const resolved =
                  mode === `referenced`
                    ? driver.resolvePrivateFacade(temporary)
                    : undefined
                if (resolved) {
                  // An index callback can retain a private facade and start
                  // its public preload before the accepted route retracts.
                  // Keep that holder alive through owner cleanup, then read
                  // its settled result without waiting on the wall clock.
                  const preload = { outcome: `pending`, facade: resolved }
                  privatePreloads.push(preload)
                  void resolved.preload().then(
                    () => {
                      preload.outcome = `fulfilled`
                    },
                    (error: unknown) => {
                      preload.outcome =
                        error instanceof Error ? error.name : String(error)
                    },
                  )
                  if (
                    resolved.status === `loading` &&
                    resolved._sync.hasPendingPreload
                  )
                    preloadsStarted++
                }
                acceptHeldOutput()
                if (
                  driver.heldActivityBuckets().includes(temporary) &&
                  driver.entry(temporary)?.collection === resolved
                )
                  admitted++
                driver.send([{ type: `retire`, bucket: temporary }])
                acceptHeldOutput()
              }
            }
            observe(`admitted`, admitted)
            observe(privatePreloadState, preloadsStarted)
            observe(`retainedActivity`, driver.heldActivityBuckets())
            observe(`retainedRowKeys`, driver.heldRowKeys())
            observe(
              `retainedPrivateFacades`,
              privateBuckets.filter((key) => driver.entry(key)),
            )
            observe(`retained`, [...prior.keys()])
            const publication = applyHeldOutput()
            publication?.install()
            publication?.publish()
            observe(`retired`, [...prior.keys()])
            // Empty graph turns after a published departure have no public
            // facade to create or keep. They still run the ordinary flush
            // boundary, so the work check sees any retained bookkeeping cost
            // without imposing a particular map representation.
            for (let index = 0; index < emptyTurns; index++) {
              const empty = `empty-after-retirement-${index}`
              driver.send([
                { type: `activate`, bucket: empty },
                { type: `retire`, bucket: empty },
              ])
              driver.adapter.flush().publish()
            }
            observe(emptyRetirementState, emptyTurns)
            observe(
              independentTailCut,
              tail ? await driveTail(driver, bucket, prior, tail) : [],
            )
            driver.send(activate)
            driver.adapter.flush().publish()
            const next = driver.entry(bucket)!.collection
            observe(`newIdentity`, next !== prior)
            observe(`fresh`, [...next.keys()])
            driver.adapter.cleanup()
            await Promise.resolve()
            observe(
              `privatePreloads`,
              privatePreloads.map(({ outcome }) => outcome),
            )
          },
          () => driver.cleanup(),
        )
      },
      reached: ({ mode, transient, tail }, trace) => {
        const admitted = trace.find(
          ({ checkpoint }) => checkpoint === `admitted`,
        )?.value
        const states: Array<string> =
          admitted === (mode === `retirement` ? 0 : transient) ? [mode] : []
        if (
          trace.some(
            ({ checkpoint, value }) =>
              checkpoint === emptyRetirementState &&
              typeof value === `number` &&
              value > 0,
          )
        )
          states.push(emptyRetirementState)
        if (
          trace.some(
            ({ checkpoint, value }) =>
              checkpoint === privatePreludeState && value === true,
          )
        )
          states.push(privatePreludeState)
        if (
          mode === `referenced` &&
          trace.some(
            ({ checkpoint, value }) =>
              checkpoint === privatePreloadState && value === transient,
          )
        )
          states.push(privatePreloadState)
        if (tail && reachedIndependentTail(tail, trace))
          states.push(independentTailState(tail.declines))
        return states
      },
      check: ({ tail }, trace, expected) => {
        // Generated runs can invoke a constructed builder without tracking its
        // enters list. Require the authored state for each such history too.
        if (tail && !reachedIndependentTail(tail, trace)) {
          const state = independentTailState(tail.declines)
          return violation(
            independentTailCut,
            `did not enter ${state}`,
            independentTailReachLaw,
            {
              actual: trace.find(
                ({ checkpoint }) => checkpoint === independentTailCut,
              )?.value,
              expected: state,
            },
          )
        }
        for (const [cut, value] of Object.entries(expected)) {
          const actual = trace.find(
            ({ checkpoint }) => checkpoint === cut,
          )?.value
          if (JSON.stringify(actual) !== JSON.stringify(value))
            return violation(
              cut,
              `the facade did not match the published active interval`,
              heldRetirementLaw,
              { actual, expected: value },
            )
        }
        return pass
      },
      calibrations: [
        {
          name: `a declined preparation exposes its row until rollback`,
          law: heldRetirementLaw,
          history: { constructed: independentTailState(true) },
          corrupt: (trace) =>
            trace.map((entry) => {
              if (entry.checkpoint !== independentTailCut) return entry
              const [first, ...rest] = entry.value as Awaited<
                ReturnType<typeof driveTail>
              >
              if (!first?.held) return entry
              const held = {
                ...first.held,
                beforeRollback: {
                  ...first.held.beforeRollback,
                  row: first.published.row,
                },
              }
              return { ...entry, value: [{ ...first, held }, ...rest] }
            }),
        },
        ...[false, true].map((declines) => {
          const state = independentTailState(declines)
          return {
            name: `requires state: ${state}`,
            law: independentTailReachLaw,
            difference: state,
            history: { constructed: state },
            corrupt: (trace: ReadonlyArray<Observation>) =>
              trace.filter(
                ({ checkpoint }) => checkpoint !== independentTailCut,
              ),
          }
        }),
        {
          name: `an unfinished private preload outlives owner cleanup`,
          law: heldRetirementLaw,
          history: { constructed: `referenced` },
          corrupt: (trace) =>
            trace.map((entry) =>
              entry.checkpoint === `privatePreloads`
                ? { ...entry, value: [`pending`] }
                : entry,
            ),
        },
        {
          name: `a retired private bucket still has a pending row delta`,
          law: heldRetirementLaw,
          history: { constructed: `referenced` },
          corrupt: (trace) =>
            trace.map((entry) =>
              entry.checkpoint === `retainedRowKeys`
                ? {
                    ...entry,
                    value: [
                      [BUCKETS[0], 1],
                      [`private-0`, 1],
                    ],
                  }
                : entry,
            ),
        },
      ],
    })

    /**
     * The publication handle separates installation from delivery. Its lifecycle
     * is observable when the graph contradicts that boundary, or owner cleanup
     * retires it before rollback. Coherent publication's final paragraph requires
     * rollback to restore the old facade snapshot before rejecting intervening
     * graph output, keep that newer output pending, and deliver no failed events.
     * Cleanup wins over restoration. The ordinary rollback continuation instead
     * retries the consumed output once; publication delivers it once.
     *
     * The model is a sequence of public snapshots, not a copy of the handle's
     * flags. `next` is independent graph output after the consumed batch. The
     * grammar varies which lifecycle boundary occurs, whether that batch creates
     * another facade, and how often readiness is requested before closure. It
     * does not treat another graph turn before rollback as valid operation: that
     * axis deliberately supplies the documented contradictory collaborator.
     */
    registerFailedFacadeIntervals()
    registerFacadePreparation()
    registerFacadePrivateOffers()
    const lifecycleLaw = `Facade rollback restores the prior snapshot without delivery, preserves intervening graph output before rejecting it, and cannot reacquire cleaned-up ownership or retain notification authority over a restarted facade.`
    const lifecycleEndings = [
      `publish`,
      `rollback`,
      `intervening-output`,
      `cleanup`,
    ] as const
    type LifecycleHistory = {
      ending: (typeof lifecycleEndings)[number]
      creates: boolean
      prepares: number
      value: number
      mode: `development` | `production`
      transient: boolean
      contradictRetirement: boolean
      restartFault: boolean
    }
    const lifecycleModes = [`development`, `production`] as const
    const transientState = `an unreferenced private interval has zero net activity`
    const emptyAdapterState = `an initially empty adapter receives zero net activity`
    const restartState = `a cleaned-up facade restarts before an optimistic index crash`
    const retirementState = (mode: LifecycleHistory[`mode`]) =>
      `unretracted retirement: ${mode}`
    const lifecycleState = ({ ending, mode }: LifecycleHistory) =>
      `${ending}: ${mode}`
    const lifecycleCases = lifecycleEndings.flatMap((ending) =>
      lifecycleModes.map((mode) => ({
        name: `${ending}: ${mode}`,
        enters: [
          `${ending}: ${mode}`,
          transientState,
          emptyAdapterState,
          ...(ending === `cleanup` ? [] : [retirementState(mode)]),
          ...(ending === `cleanup` ? [restartState] : []),
        ],
        build: (history: LifecycleHistory): LifecycleHistory => ({
          ...history,
          ending,
          mode,
          creates: true,
          prepares: 3,
          transient: true,
          contradictRetirement: true,
          restartFault: ending === `cleanup`,
        }),
      })),
    )
    const lifecycleCut = `publication lifecycle snapshots`
    oracleProperty({
      id: `bucket-facade.publication-lifecycle`,
      law: {
        statement: lifecycleLaw,
        authority: `ARCHITECTURE.md, Nested materialization and the final paragraph of Coherent publication; normative Cleanup and Collection lifecycle's cleanup/restart sync-run boundary.`,
        limits: `Standalone flushes over one existing ordered facade and optionally one new facade. Between installation and closure, the driver publishes, rolls back, delivers one contradictory graph batch, or ends owner lifetime. Rows, events, pending output, retained ownership, and original facade status are compared before closure and after retry. After cleanup, an optional retained-facade preload starts a new sync run; an optimistic insert's index failure must report its own crash and reject that preload.`,
      },
      owns: [
        `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.flush`,
      ],
      work: { ratio: 1 },
      histories: {
        arbitrary: fc.record({
          ending: fc.constantFrom(...lifecycleEndings),
          creates: fc.boolean(),
          prepares: fc.integer({ min: 0, max: 3 }),
          value: fc.integer({ min: 1, max: 12 }),
          mode: fc.constantFrom(...lifecycleModes),
          transient: fc.boolean(),
          contradictRetirement: fc.boolean(),
          restartFault: fc.boolean(),
        }),
        fixedSeeds: [20261130],
        runs: 24,
        states: [
          ...lifecycleCases.map(({ name }) => name),
          transientState,
          emptyAdapterState,
          restartState,
          ...lifecycleModes.map(retirementState),
        ],
        constructed: lifecycleCases,
      },
      model: ({
        ending,
        creates,
        value,
        mode,
        contradictRetirement,
        restartFault,
      }) => {
        const cleaned = ending === `cleanup`
        const published = ending === `publish`
        const old = [[1, 0]]
        const changed = [[1, value]]
        const additional = creates ? [[1, value]] : null
        const observation = (
          rows: Array<Array<number>>,
          extra: Array<Array<number>> | null,
          events: number,
          pending: boolean,
        ) => ({
          rows,
          extra,
          events,
          pending,
          status: cleaned ? `cleaned-up` : `ready`,
        })
        const retried = observation(
          cleaned
            ? []
            : ending === `intervening-output`
              ? [[1, value + 1]]
              : changed,
          cleaned || ending === `intervening-output` ? null : additional,
          cleaned ? 0 : 1,
          false,
        )
        return {
          before: {
            rows: changed,
            extra: additional,
            events: 0,
            pending: false,
            status: `ready`,
          },
          closed: {
            error:
              ending === `intervening-output`
                ? mode === `production`
                  ? `TanStack DB error 235: https://tanstack.com/db/latest/docs/errors#error-235`
                  : `Bucket facade received graph output between a flush and its rollback`
                : null,
            ...observation(
              cleaned ? [] : published ? changed : old,
              published ? additional : null,
              published ? 1 : 0,
              !cleaned && !published,
            ),
            owned: cleaned
              ? []
              : published && creates
                ? [BUCKETS[0], BUCKETS[1]]
                : [BUCKETS[0]],
            createdStatus: creates
              ? cleaned || !published
                ? `cleaned-up`
                : `ready`
              : null,
          },
          retried,
          retirement:
            contradictRetirement && !cleaned
              ? {
                  ...retried,
                  pending: true,
                  error:
                    mode === `production`
                      ? `TanStack DB error 240: https://tanstack.com/db/latest/docs/errors#error-240`
                      : `Bucket facade retired with rows the graph did not retract`,
                }
              : null,
          restarted:
            cleaned && restartFault
              ? {
                  status: `crashed`,
                  statusCallbacks: 1,
                  healthCallbacks: 1,
                  statusCause: true,
                  healthCause: true,
                  threwOriginal: true,
                  preload: `original`,
                }
              : null,
        }
      },
      driver: (history, observe) => {
        const {
          ending,
          creates,
          prepares,
          value,
          mode,
          transient,
          contradictRetirement,
          restartFault,
        } = history
        const driver = new Driver()
        return withCleanup(
          async () => {
            const bucket = BUCKETS[0]
            if (transient) {
              driver.send([
                { type: `activate`, bucket: BUCKETS[2] },
                { type: `retire`, bucket: BUCKETS[2] },
              ])
              const { pending } = driver.adapter as unknown as {
                pending: { activity: Map<string, Map<string, number>> }
              }
              observe(emptyAdapterState, {
                activity: pending.activity.get(`children`)?.get(BUCKETS[2]),
                retained: driver.entry(BUCKETS[2]) !== undefined,
              })
              try {
                driver.adapter.flush().publish()
              } catch (error) {
                observe(lifecycleCut, {
                  emptyIntervalFailure:
                    error instanceof Error ? error.message : String(error),
                })
                return
              }
            }
            driver.send([
              { type: `activate`, bucket },
              { type: `insert`, bucket, id: 1, v: 0, rank: 0 },
            ])
            driver.adapter.flush().publish()
            const prior = driver.entry(bucket)!.collection
            let events = 0
            const stop = prior.subscribeChanges(
              (messages) => {
                events += messages.length
              },
              { includeInitialState: false },
            )
            try {
              const ops: Array<Op> = [
                { type: `update`, bucket, id: 1, v: value, rank: 0 },
              ]
              if (creates)
                ops.push(
                  { type: `activate`, bucket: BUCKETS[1] },
                  {
                    type: `insert`,
                    bucket: BUCKETS[1],
                    id: 1,
                    v: value,
                    rank: 0,
                  },
                )
              if (transient)
                ops.push(
                  { type: `activate`, bucket: BUCKETS[2] },
                  { type: `retire`, bucket: BUCKETS[2] },
                )
              driver.send(ops)
              if (transient) {
                const { pending } = driver.adapter as unknown as {
                  pending: { activity: Map<string, Map<string, number>> }
                }
                observe(transientState, {
                  activity: pending.activity.get(`children`)?.get(BUCKETS[2]),
                  retained: driver.entry(BUCKETS[2]) !== undefined,
                })
              }
              // A zero-net interval is legal graph output with no owned facade.
              // Capture a broken flush as an observation, not a harness crash.
              const result = (() => {
                try {
                  return { publication: driver.adapter.flush() }
                } catch (error) {
                  return {
                    failure:
                      error instanceof Error ? error.message : String(error),
                  }
                }
              })()
              if (!result.publication) {
                observe(lifecycleCut, result)
                return
              }
              const publication = result.publication
              const created = driver.entry(BUCKETS[1])?.collection
              const rows = (facade: typeof prior | undefined) =>
                facade ? facade.toArray.map(({ id, v }) => [id, v]) : null
              const snapshot = () => ({
                rows: rows(prior),
                extra: rows(driver.entry(BUCKETS[1])?.collection),
                events,
                pending: driver.adapter.hasPendingChanges(),
                status: prior.status,
              })
              for (let i = 0; i < prepares; i++) publication.prepare()
              const before = snapshot()
              if (ending === `intervening-output`)
                driver.send([
                  { type: `update`, bucket, id: 1, v: value + 1, rank: 0 },
                ])
              if (ending === `cleanup`) driver.adapter.cleanup()
              observe(`publication reaches closure`, lifecycleState(history))
              let error: string | null = null
              const previousMode = process.env.NODE_ENV
              try {
                process.env.NODE_ENV = mode
                if (ending === `publish`) publication.publish()
                else publication.rollback()
              } catch (thrown) {
                error =
                  thrown instanceof Error ? thrown.message : String(thrown)
              } finally {
                if (previousMode === undefined) delete process.env.NODE_ENV
                else process.env.NODE_ENV = previousMode
              }
              const closed = {
                error,
                ...snapshot(),
                owned: BUCKETS.filter((key) => driver.entry(key)),
                createdStatus: created?.status ?? null,
              }
              // No-op flushes and a real retry share the public entry point.
              // An ended owner has no further graph activity to flush.
              if (ending !== `cleanup`) driver.adapter.flush().publish()
              const retried = snapshot()
              let retirement:
                | (ReturnType<typeof snapshot> & { error: string | null })
                | null = null
              if (contradictRetirement && ending !== `cleanup`) {
                driver.retireWithoutRetractions(bucket)
                const { pending } = driver.adapter as unknown as {
                  pending: { activity: Map<string, Map<string, number>> }
                }
                observe(retirementState(mode), {
                  activity: pending.activity.get(`children`)?.get(bucket),
                  rows: prior.base.size,
                  status: prior.status,
                })
                const previousMode = process.env.NODE_ENV
                let error: string | null = null
                try {
                  process.env.NODE_ENV = mode
                  driver.adapter.flush().publish()
                } catch (thrown) {
                  error =
                    thrown instanceof Error ? thrown.message : String(thrown)
                } finally {
                  if (previousMode === undefined) delete process.env.NODE_ENV
                  else process.env.NODE_ENV = previousMode
                }
                retirement = { ...snapshot(), error }
              }
              let restarted: {
                status: string
                statusCallbacks: number
                healthCallbacks: number
                statusCause: boolean
                healthCause: boolean
                threwOriginal: boolean
                preload: string
              } | null = null
              if (ending === `cleanup` && restartFault) {
                // Await the cleanup already started by the owner. A retained
                // Collection can then start a new run through public preload;
                // that run owns its crash notifications, independently of the
                // discarded facade publication's former deferral.
                await prior._lifecycle.cleanup()
                const fault = new Error(`restarted facade index failure`)
                let statusCallbacks = 0
                let healthCallbacks = 0
                let statusCause = false
                let healthCause = false
                const hasCause = () =>
                  prior.health.error !== null &&
                  Object.is(prior.health.error.cause, fault)
                const stopStatus = prior.on(`status:change`, ({ status }) => {
                  if (status !== `crashed`) return
                  statusCallbacks++
                  statusCause = hasCause()
                })
                const stopHealth = prior.on(`health:change`, () => {
                  if (prior.status !== `crashed`) return
                  healthCallbacks++
                  healthCause = hasCause()
                })
                const preload = prior.preload().then(
                  () => `fulfilled`,
                  (error: unknown) =>
                    Object.is(error, fault) ? `original` : `other failure`,
                )
                observe(restartState, prior.status === `loading`)
                class RejectOptimisticInsert extends BTreeIndex<number> {
                  override add() {
                    throw fault
                  }
                }
                prior.createIndex((row) => row.v, {
                  indexType: RejectOptimisticInsert,
                })
                const transaction = createTransaction({
                  autoCommit: false,
                  mutationFn: async () => {},
                })
                let threwOriginal = false
                try {
                  transaction.mutate(() =>
                    prior.insert({
                      id: 8,
                      v: value,
                      $key: 8,
                    } as unknown as Row),
                  )
                } catch (error) {
                  threwOriginal = Object.is(error, fault)
                }
                restarted = {
                  status: prior.status,
                  statusCallbacks,
                  healthCallbacks,
                  statusCause,
                  healthCause,
                  threwOriginal,
                  preload: (await withinTurns(preload, 10))
                    ? await preload
                    : `pending`,
                }
                stopStatus()
                stopHealth()
                await prior._lifecycle.cleanup()
              }
              observe(lifecycleCut, {
                before,
                closed,
                retried,
                retirement,
                restarted,
              })
            } finally {
              stop.unsubscribe()
            }
          },
          () => driver.cleanup(),
        )
      },
      reached: (history, trace) => {
        const states: Array<string> = []
        if (
          trace.some(
            ({ checkpoint, value }) =>
              checkpoint === restartState && value === true,
          )
        )
          states.push(restartState)
        if (
          trace.some(
            ({ checkpoint, value }) =>
              checkpoint === `publication reaches closure` &&
              value === lifecycleState(history),
          )
        )
          states.push(lifecycleState(history))
        if (
          trace.some(({ checkpoint, value }) => {
            const reached = value as { activity?: number; retained?: boolean }
            return (
              (checkpoint === transientState ||
                checkpoint === emptyAdapterState) &&
              reached.activity === 0 &&
              reached.retained === false
            )
          })
        )
          states.push(transientState)
        if (
          trace.some(({ checkpoint, value }) => {
            const actual = value as { activity?: number; retained?: boolean }
            return (
              checkpoint === emptyAdapterState &&
              actual.activity === 0 &&
              actual.retained === false
            )
          })
        )
          states.push(emptyAdapterState)
        if (
          trace.some(({ checkpoint, value }) => {
            const actual = value as {
              activity?: number
              rows?: number
              status?: string
            }
            return (
              checkpoint === retirementState(history.mode) &&
              actual.activity === -1 &&
              (actual.rows ?? 0) > 0 &&
              actual.status === `ready`
            )
          })
        )
          states.push(retirementState(history.mode))
        return states
      },
      check: (_history, trace, expected) => {
        const actual = trace.find(
          ({ checkpoint }) => checkpoint === lifecycleCut,
        )?.value
        return JSON.stringify(actual) === JSON.stringify(expected)
          ? pass
          : violation(
              lifecycleCut,
              `a publication crossed its closure boundary`,
              lifecycleLaw,
              { actual, expected },
            )
      },
      calibrations: [
        {
          name: `a restarted facade loses its crash notifications`,
          law: lifecycleLaw,
          history: { constructed: `cleanup: development` },
          corrupt: (trace) =>
            trace.map((entry) =>
              entry.checkpoint === lifecycleCut
                ? {
                    ...entry,
                    value: { ...(entry.value as object), restarted: null },
                  }
                : entry,
            ),
        },
        {
          name: `rollback loses newer graph output`,
          law: lifecycleLaw,
          history: { constructed: `intervening-output: development` },
          corrupt: (trace) =>
            trace.map((entry) =>
              entry.checkpoint === lifecycleCut
                ? {
                    ...entry,
                    value: { ...(entry.value as object), retried: null },
                  }
                : entry,
            ),
        },
      ],
    })

    /**
     * A standalone flush can install one facade before another facade's real
     * index preparation fails. Atomic rollback therefore owes the prior snapshot
     * at crash callbacks as well as after the throw. Synthetic commit exceptions
     * do not crash a Collection, so they cannot witness this receiving boundary.
     * The same old-snapshot model covers every participant position. A later
     * independent write may publish the healthy participants' retained deltas.
     */
    const crashCutLaw = `A failed standalone facade flush restores every participant before crash status and health callbacks, preserves the original cause, and later publishes healthy pending output once.`
    type CrashCutHistory = {
      participants: number
      failure: number
      value: number
    }
    const crashCutState = (failure: number) =>
      `index failure in participant ${failure}`
    oracleProperty({
      id: `bucket-facade.standalone-crash-cuts`,
      law: {
        statement: crashCutLaw,
        authority: `ARCHITECTURE.md, Coherent publication: discard private preparation before crash callbacks; atomic failed flushes restore every written facade; independent child-only output can still publish.`,
        limits: `Two to four ordered facades, one row and retained BTree index per facade. A real index draft fails in any participant; every status and health crash callback reads all prior bases and retained indexes. A later independent healthy write checks retained output.`,
      },
      owns: [
        `src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.flush`,
      ],
      work: { ratio: 1 },
      histories: {
        arbitrary: fc.record({
          participants: fc.integer({ min: 2, max: 4 }),
          failure: fc.integer({ min: 0, max: 3 }),
          value: fc.integer({ min: 1, max: 12 }),
        }),
        runs: 24,
        fixedSeeds: [20261130],
        states: [0, 1, 2, 3].map(crashCutState),
        constructed: [0, 1, 2, 3].map((failure) => ({
          name: crashCutState(failure),
          enters: [crashCutState(failure)],
          build: (history: CrashCutHistory): CrashCutHistory => ({
            ...history,
            participants: 4,
            failure,
          }),
        })),
      },
      model: ({ participants, failure, value }) => {
        const failed = failure % participants
        const independent = (failed + 1) % participants
        const prior = {
          values: Array.from({ length: participants }, () => 0),
          indexes: Array.from({ length: participants }, () => ({
            prior: [1],
            proposed: [],
          })),
        }
        return {
          originalCause: true,
          callbacks: [`health`, `status`].map((callback) => ({
            callback,
            ...prior,
          })),
          restored: prior,
          failedEvents: 0,
          laterCause: false,
          laterValues: Array.from({ length: participants }, (_, index) =>
            index === failed ? 0 : index === independent ? value + 1 : value,
          ),
          laterEvents: participants - 1,
        }
      },
      driver: ({ participants, failure, value }, observe) => {
        const driver = new Driver()
        const stops: Array<() => void> = []
        return withCleanup(
          () => {
            const buckets = BUCKETS.slice(0, participants)
            const failed = failure % participants
            const fault = new Error(`standalone draft failed`)
            driver.send(
              buckets.flatMap((bucket): Array<Op> => [
                { type: `activate`, bucket },
                { type: `insert`, bucket, id: 1, v: 0, rank: 0 },
              ]),
            )
            driver.adapter.flush().publish()
            const facades = buckets.map(
              (bucket) => driver.entry(bucket)!.collection,
            )
            let failedIndex = -1
            const indexes = facades.map((facade, index) => {
              class ReceivingIndex extends BTreeIndex<number> {
                override update(key: number, previous: Row, next: Row) {
                  super.update(key, previous, next)
                  if (index === failed && next.v === value) {
                    failedIndex = index
                    throw fault
                  }
                }
              }
              return facade.createIndex((row) => row.v, {
                indexType: ReceivingIndex,
              })
            })
            const snapshot = () => ({
              values: facades.map((facade) => facade.base.get(1)?.v),
              indexes: indexes.map((index) => ({
                prior: [...index.equalityLookup(0)],
                proposed: [...index.equalityLookup(value)],
              })),
            })
            const callbacks: Array<
              { callback: string } & ReturnType<typeof snapshot>
            > = []
            const failedFacade = facades[failed]!
            stops.push(
              failedFacade.on(`status:crashed`, () => {
                callbacks.push({ callback: `status`, ...snapshot() })
              }),
              failedFacade.on(`health:change`, () => {
                if (failedFacade.health.error?.cause === fault)
                  callbacks.push({ callback: `health`, ...snapshot() })
              }),
            )
            let events = 0
            for (const facade of facades) {
              const subscriber = facade.subscribeChanges(
                (messages) => {
                  events += messages.length
                },
                { includeInitialState: false },
              )
              stops.push(() => subscriber.unsubscribe())
            }
            driver.send(
              buckets.map((bucket): Op => ({
                type: `update`,
                bucket,
                id: 1,
                v: value,
                rank: 0,
              })),
            )
            let originalCause = false
            try {
              driver.adapter.flush().publish()
            } catch (error) {
              originalCause = error === fault
            }
            if (failedIndex >= 0)
              observe(
                `standalone index preparation failed`,
                crashCutState(failedIndex),
              )
            const restored = snapshot()
            const failedEvents = events
            const independent = (failed + 1) % participants
            driver.send([
              {
                type: `update`,
                bucket: buckets[independent]!,
                id: 1,
                v: value + 1,
                rank: 0,
              },
            ])
            let laterCause = false
            try {
              driver.adapter.flush().publish()
            } catch {
              laterCause = true
            }
            observe(`standalone failure callback cuts`, {
              originalCause,
              callbacks: callbacks.sort((left, right) =>
                left.callback.localeCompare(right.callback),
              ),
              restored,
              failedEvents,
              laterCause,
              laterValues: facades.map((facade) => facade.base.get(1)?.v),
              laterEvents: events - failedEvents,
            })
          },
          async () => {
            for (const stop of stops) stop()
            await driver.cleanup()
          },
        )
      },
      reached: (_history, trace) =>
        trace
          .filter(
            ({ checkpoint }) =>
              checkpoint === `standalone index preparation failed`,
          )
          .map(({ value }) => String(value)),
      check: (_history, trace, expected) => {
        const checkpoint = `standalone failure callback cuts`
        const actual = trace.find(
          (entry) => entry.checkpoint === checkpoint,
        )?.value
        return JSON.stringify(actual) === JSON.stringify(expected)
          ? pass
          : violation(
              checkpoint,
              `a crash callback saw a failed partial flush`,
              crashCutLaw,
              { actual, expected },
            )
      },
      calibrations: [
        {
          name: `a crash callback reads a prepared peer`,
          law: crashCutLaw,
          history: { constructed: crashCutState(3) },
          corrupt: (trace) =>
            trace.map((entry) =>
              entry.checkpoint === `standalone failure callback cuts`
                ? {
                    ...entry,
                    value: { ...(entry.value as object), callbacks: [] },
                  }
                : entry,
            ),
        },
      ],
    })
  })

  // A fault may retire a pre-resolved facade in the same flush as activation.
  // Its activity nets to zero, but an omitted row retraction is still a
  // contradictory graph signal. The companion shares the complete judgment
  // with the native Chromium receiving witness.
  oracleProperty({
    id: `bucket-facade.retirement-invariant`,
    law: {
      statement: retirementInvariantLaw,
      authority: `ARCHITECTURE.md, Nested materialization: a projected row left at retirement throws, and the flush restores every facade it wrote.`,
      limits: `One edge, one retiring facade, and one to three earlier healthy writes. Explicit collaborator faults omit a required retraction; paired controls supply it. Observations cover flush return/throw, one source-reaction turn before cleanup, and public callbacks, with retained base reads, real indexes, and every written mapping. Both cuts require one publication explanation. No DSL, provider, framework, or retry claim.`,
    },
    owns: [`src/query/live/bucket-facade-adapter.ts#BucketFacadeAdapter.flush`],
    work: { ratio: 1 },
    histories: {
      arbitrary: retirementInvariantArbitrary(),
      runs: 100,
      fixedSeeds: [20261201],
      bases: 5,
      fixed: [
        {
          name: `reported transient retirement`,
          history: retirementFixed,
          enters: [retirementPlans[0]!.name],
        },
      ],
      states: retirementPlans.map(({ name }) => name),
      constructed: [
        ...retirementPlans.map(({ name, origin, retraction }) => ({
          name,
          enters: [name],
          build: (sample: RetirementInvariantHistory) => ({
            ...sample,
            origin,
            retraction,
            healthy: 3,
          }),
        })),
        ...retirementMappingPlans.map(({ name, state, origin, healthy }) => ({
          name,
          enters: [state],
          build: (
            sample: RetirementInvariantHistory,
          ): RetirementInvariantHistory => ({
            ...sample,
            origin,
            retraction: `omitted`,
            healthy,
          }),
        })),
      ],
    },
    model: modelRetirementInvariant,
    driver: driveRetirementInvariant,
    reached: reachedRetirementInvariant,
    check: checkRetirementInvariant,
    calibrations: [
      {
        name: `retains an initial mismatch before an interrupted later premise`,
        law: retirementInvariantLaw,
        difference: `initial facade snapshot`,
        history: { constructed: retirementPlans[0]!.name },
        corrupt: (trace) =>
          trace
            .filter(({ checkpoint }) => checkpoint === `before retirement`)
            .map((entry) => {
              const value = structuredClone(entry.value) as ReturnType<
                typeof modelRetirementInvariant
              >[`before`]
              value.healthy[0]!.rows[0]![1] = value.healthy[0]!.rows[0]![1]! + 1
              return { ...entry, value }
            }),
      },
      {
        name: `requires the post-reaction cut before cleanup`,
        law: retirementInvariantLaw,
        history: { constructed: retirementPlans[0]!.name },
        corrupt: (trace) =>
          trace.filter(
            ({ checkpoint }) => checkpoint !== `retirement reactions settled`,
          ),
      },
      {
        name: `rejects a flush-started late failed-publication callback`,
        law: retirementInvariantLaw,
        history: { constructed: retirementPlans[0]!.name },
        corrupt: (trace) =>
          trace.map((entry) => {
            if (entry.checkpoint !== `retirement reactions settled`)
              return entry
            const value = structuredClone(entry.value) as ReturnType<
              typeof modelRetirementInvariant
            >[`results`][number]
            value.after.healthy[0]!.layout++
            value.events.push({
              bucket: `healthy-0`,
              changes: [],
              at: value.after,
            })
            return { ...entry, value }
          }),
      },
      {
        name: `requires one publication explanation across both cuts`,
        law: retirementInvariantLaw,
        history: {
          constructed: `active facade with complete retirement retraction`,
        },
        corrupt: (trace, sample) => {
          const returned = trace.find(
            ({ checkpoint }) => checkpoint === `retirement flush returns`,
          )!.value as ReturnType<
            typeof modelRetirementInvariant
          >[`results`][number]
          const alternative = modelRetirementInvariant(sample).results.find(
            (result) =>
              result.after.target.layout !== returned.after.target.layout,
          )!
          return trace.map((entry) =>
            entry.checkpoint === `retirement reactions settled`
              ? { ...entry, value: alternative }
              : entry,
          )
        },
      },
      ...([`pre-resolved`, `active`] as const).flatMap((origin) =>
        [1, 2, 3].flatMap((healthy) => {
          const name =
            healthy === 3
              ? `${origin} facade with omitted retirement retraction`
              : `${origin} rollback with ${healthy} healthy facades`
          return [...new Set([0, Math.floor(healthy / 2), healthy - 1])].map(
            (index) => ({
              name: `requires ${origin} healthy mapping ${index} of ${healthy}`,
              law: retirementInvariantLaw,
              history: { constructed: name },
              corrupt: (trace: ReadonlyArray<Observation>) =>
                trace.map((entry) => {
                  if (entry.checkpoint !== `retirement flush returns`)
                    return entry
                  const value = structuredClone(entry.value) as ReturnType<
                    typeof modelRetirementInvariant
                  >[`results`][number]
                  value.after.healthy[index]!.sameFacade = false
                  return { ...entry, value }
                }),
            }),
          )
        }),
      ),
      ...retirementPlans.map(({ name, retraction }) => ({
        name:
          retraction === `omitted`
            ? `requires invariant throw: ${name}`
            : `rejects unconditional throw: ${name}`,
        law: retirementInvariantLaw,
        history: { constructed: name },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `retirement flush returns`
              ? {
                  ...entry,
                  value: {
                    ...(entry.value as object),
                    outcome: {
                      kind: retraction === `omitted` ? `returned` : `threw`,
                      diagnostic: `diagnostic wording is unconstrained`,
                    },
                  },
                }
              : entry,
          ),
      })),
      ...retirementPlans.map(({ name }) => ({
        name: `requires state: ${name}`,
        law: retirementInvariantLaw,
        history: { constructed: name },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.filter(({ checkpoint }) => checkpoint !== `retirement premise`),
      })),
      ...[`layout revision`, `layout callback`, `empty change callback`].map(
        (channel) => ({
          name: `rejects failed-retirement ${channel}`,
          law: retirementInvariantLaw,
          history: { constructed: retirementPlans[0]!.name },
          corrupt: (trace: ReadonlyArray<Observation>) =>
            trace.map((entry) => {
              if (entry.checkpoint !== `retirement flush returns`) return entry
              const value = structuredClone(entry.value) as ReturnType<
                typeof modelRetirementInvariant
              >[`results`][number]
              if (channel === `layout revision`)
                value.after.healthy[0]!.layout++
              if (channel === `layout callback`)
                value.layouts.push({ bucket: `healthy-0`, at: value.after })
              if (channel === `empty change callback`)
                value.events.push({
                  bucket: `healthy-0`,
                  changes: [],
                  at: value.after,
                })
              return { ...entry, value }
            }),
        }),
      ),
      ...[`outcome`, `after`, `events`, `sameFacade`].map((field) => ({
        name: `rejects an incorrect retirement ${field}`,
        law: retirementInvariantLaw,
        history: { constructed: retirementPlans[0]!.name },
        corrupt: (trace: ReadonlyArray<Observation>) =>
          trace.map((entry) =>
            entry.checkpoint === `retirement flush returns`
              ? {
                  ...entry,
                  value: { ...(entry.value as object), [field]: null },
                }
              : entry,
          ),
      })),
    ],
  })
  // Keep the complete independent model and its comparisons at each flush.
  // The shared adapter transports only authored assertion judgments; it does
  // not classify production, setup, or cleanup exceptions as law violations.
  oracleProperty({
    id: PROPERTY,
    law: {
      statement: `Failed facade flushes restore all written facades without unrelated row reads, events, or layout revisions; successful flushes publish pending changes once.`,
      authority: `ARCHITECTURE.md Coherent publication and the three facade laws stated above.`,
      limits: `One edge, four buckets and one to eight steps. Held spanning commits keep their row-only comparison. A retryable error after the underlying commit can be an Error object or undefined.`,
    },
    owns: [
      'src/query/live/bucket-facade-adapter.ts',
      'src/transactions.ts#createTransaction',
    ],
    work: { ratio: 1 },
    histories: {
      arbitrary: history,
      runs: 150,
      fixedSeeds: [2081],
      states: [retryableUndefined],
      constructed: [
        {
          name: retryableUndefined,
          enters: [retryableUndefined],
          build: (steps) => {
            const row = { ...steps[0]!.choices[0]!, kind: 0 }
            const initial = { ...steps[0]!, local: undefined, hold: undefined }
            return [
              { ...initial, choices: [row, row], outcome: `publish` },
              {
                ...initial,
                choices: [{ ...row, v: (row.v + 1) % 10 }],
                outcome: `throw`,
                throwUndefined: true,
              },
              {
                ...initial,
                choices: [{ ...row, id: (row.id + 1) % IDS.length }],
                outcome: `publish`,
              },
              ...steps.slice(1, 6),
            ]
          },
        },
      ],
    },
    resolve: (steps) => ({ steps }),
    model: recordedAssertionJudgment,
    driver: (plan: { steps: Parameters<typeof runHistory>[0] }, observe) =>
      recordAssertionJudgment(PROPERTY, plan, observe, () =>
        runHistory(plan.steps, () => observe(retryableUndefined, true)),
      ),
    reached: (_steps, trace) =>
      trace.some(({ checkpoint }) => checkpoint === retryableUndefined)
        ? [retryableUndefined]
        : [],
    check: forwardAssertionJudgment,
  })

  // The named histories above lie outside the generated grammar: they leave
  // out optional step fields, which the grammar's records always hold. Each
  // replays through `runHistory`, the shared driver and comparison, under its
  // old test name.
  oracleProperty({
    id: `bucket-facade.rollback-fixed`,
    law: {
      statement: `Failed facade flushes restore all written facades without unrelated row reads, events, or layout revisions; successful flushes publish pending changes once.`,
      authority: `ARCHITECTURE.md Coherent publication and the three facade laws stated above.`,
      limits: `Named regressions that the generated step grammar cannot take back; each replays through the same driver and comparison.`,
    },
    owns: [
      'src/query/live/bucket-facade-adapter.ts',
      'src/transactions.ts#createTransaction',
    ],
    work: { ratio: 1 },
    histories: fixedRollbackHistories,
    label: ({ name }) => name,
    resolve: ({ steps }) => ({ steps }),
    model: recordedAssertionJudgment,
    driver: (plan: { steps: Parameters<typeof runHistory>[0] }, observe) =>
      recordAssertionJudgment(PROPERTY, plan, observe, () =>
        runHistory(plan.steps),
      ),
    check: forwardAssertionJudgment,
  })
})
