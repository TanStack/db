/**
 * This oracle owns what a derived live-query Collection publishes while an
 * optimistic delete hides one of its rows, checked on its rows and its
 * downstream's rows after each synced batch and after the transaction settles.
 * It owns `createCollection`, `createLiveQueryCollection` and
 * `createTransaction`.
 *
 * ```ts
 * tx.mutate(() => derived.delete(1))
 * sync.commit()             // → true; derived and its downstream publish nothing while tx is pending
 * await tx.when(`settled`)  // → derived and downstream hold the source's committed rows, acknowledged or rolled back
 * ```
 *
 * Law: while an optimistic delete hides a derived row, synced batches for the
 * source are queued in the derived collection and publish nothing until the
 * transaction settles. After settlement, the derived collection and its
 * downstream hold the source's committed rows, whatever the batches'
 * membership deltas and whether the delete was acknowledged or rolled back.
 * Membership lookups run only for batches that carry an update. The check
 * (checkFlushHistory) judges generated queue histories and compares the output
 * with the source rows it wrote. The model predicts the final rows of the
 * parameter grid. Unit tests for the same subsystem are in
 * derived-delete-reconciliation.test.ts.
 */
import fc from 'fast-check'
import { describe, expect, vi } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { createDeferred } from '../../src/deferred.js'
import { createLiveQueryCollection } from '../../src/query/index.js'
import { createTransaction } from '../../src/transactions.js'
import { stripVirtualProps } from '../utils.js'
import { oracleProperty, pass, violation } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import type { Observation, Verdict } from '../oracle-config.js'
import type { SyncConfig } from '../../src/types.js'

type Row = { id: number; value: number }
type WritePhase = `initial` | `update` | `insert`
const cases = ([`pass-through`, `order`, `select`] as const).flatMap((shape) =>
  [false, true].flatMap((layered) =>
    ([`acknowledge`, `rollback`] as const).flatMap((outcome) =>
      [1, 2].map((batches) => ({ shape, layered, outcome, batches })),
    ),
  ),
)

// The model owns source rows; production owns graph deltas and queued output.
// Work is checked at each flush, not just for one final batch size.
const flushHistory = fc.array(
  fc.record({
    inserts: fc.integer({ min: 1, max: 5 }),
    update: fc.boolean(),
  }),
  { minLength: 1, maxLength: 12 },
)
type FlushHistory = Array<{ inserts: number; update: boolean }>

async function driveFlushHistory(
  steps: FlushHistory,
  observe: (checkpoint: string, value: unknown) => void,
  prepareDriverRow: (row: Row, phase: WritePhase) => Row = (row) => row,
) {
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const expected = new Map([[1, { id: 1, value: 0 }]])
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    sync: {
      sync: (actions) => {
        sync = actions
        actions.begin()
        actions.write({
          type: `insert`,
          value: prepareDriverRow({ ...expected.get(1)! }, `initial`),
        })
        actions.commit()
        actions.markReady()
      },
    },
  })
  const derived = createLiveQueryCollection({
    query: (q) => q.from({ row: source }),
  })
  const done = createDeferred<void>()
  const tx = createTransaction({ mutationFn: () => done.promise })
  const settled = tx.when(`settled`).catch((error: unknown) => error)
  const lookup = vi.spyOn(derived._state, `createSyncedKeyLookup`)
  try {
    await derived.preload()
    tx.mutate(() => derived.delete(1))
    for (const [index, step] of steps.entries()) {
      lookup.mockClear()
      sync.begin()
      if (step.update) {
        const row = { id: 1, value: index + 1 }
        expected.set(1, row)
        sync.write({
          type: `update`,
          value: prepareDriverRow({ ...row }, `update`),
        })
      }
      for (let offset = 0; offset < step.inserts; offset++) {
        const row = { id: expected.size + 1, value: index }
        expected.set(row.id, row)
        sync.write({
          type: `insert`,
          value: prepareDriverRow({ ...row }, `insert`),
        })
      }
      const committed = sync.commit()
      observe(`flush ${index}`, {
        committed,
        lookups: lookup.mock.calls.length,
        queued: derived._state.pendingSyncedTransactions.length,
        rows: [...derived.values()],
      })
    }
    done.resolve()
    await settled
    observe(
      `settled rows`,
      [...derived.values()].map((row) => stripVirtualProps(row)),
    )
  } finally {
    done.resolve()
    await settled
    lookup.mockRestore()
    await derived.cleanup()
    await source.cleanup()
  }
}

// The derived collection's committed rows after the queued batches settle:
// row 1 keeps the last update, and each batch inserts row 2 + index. Row 2 is
// updated to 40 by the second batch, so it keeps 40 when more than one batch
// runs, and it keeps the value of its own insert otherwise.
function expectedRowsAfterQueuedBatches(batches: number): Array<Row> {
  return [
    { id: 1, value: 19 + batches },
    ...Array.from({ length: batches }, (_, index) => ({
      id: 2 + index,
      value: batches > 1 && index === 0 ? 40 : 30 + index,
    })),
  ]
}

// The independent reference owns the source rows implied by the history.
// Each held flush commits, queues once, and stays invisible; only an update
// needs a membership lookup. Settlement exposes all committed source rows.
function modelFlushHistory(steps: FlushHistory) {
  const rows = new Map([[1, { id: 1, value: 0 }]])
  const flushes = steps.map((step, index) => {
    if (step.update) rows.set(1, { id: 1, value: index + 1 })
    for (let offset = 0; offset < step.inserts; offset++) {
      const id = rows.size + 1
      rows.set(id, { id, value: index })
    }
    return {
      committed: true,
      lookups: step.update ? 1 : 0,
      queued: index + 1,
      rows: [],
    }
  })
  return { flushes, rows: [...rows.values()] }
}
function checkFlushHistory(
  _steps: FlushHistory,
  trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof modelFlushHistory>,
): Verdict {
  for (const [index, flush] of expected.flushes.entries()) {
    const checkpoint = `flush ${index}`
    const actual = trace.find((entry) => entry.checkpoint === checkpoint)
    if (actual === undefined)
      return violation(
        checkpoint,
        `the queued flush checkpoint is missing`,
        `membership work`,
      )
    try {
      const value = actual.value as typeof flush
      expect(value.committed).toBe(true)
      expect(value.lookups, checkpoint).toBe(flush.lookups)
      expect(value.queued).toBe(flush.queued)
      expect(value.rows).toEqual(flush.rows)
    } catch (error) {
      return {
        kind: `violation`,
        checkpoint,
        law: `membership work`,
        difference: String(error),
        cause: error,
      }
    }
  }
  const settled = trace.find(({ checkpoint }) => checkpoint === `settled rows`)
  if (settled === undefined)
    return violation(
      `settled rows`,
      `the transaction settlement checkpoint is missing`,
      `membership work`,
    )
  try {
    expect(settled.value).toEqual(expected.rows)
  } catch (error) {
    return {
      kind: `violation`,
      checkpoint: `settled rows`,
      law: `membership work`,
      difference: String(error),
      cause: error,
    }
  }
  return pass
}
// The old fixed and fresh campaigns had different run budgets (40 and 60).
// Separate registrations retain both. The fixed-budget registration also gets
// the framework's standard fresh campaign; neither old budget is reduced.
const flushOptions = {
  law: {
    statement: `Queued source batches stay invisible beneath an optimistic derived delete, share membership work only when an update needs it, and publish committed source rows after settlement.`,
    authority: `The existing derived-publication and membership-work law stated at the start of this owner.`,
    limits: `The original one-to-twelve queued flushes with one-to-five inserts and optional row-one updates; the finite shape/outcome matrix remains supplemental below.`,
  },
  model: modelFlushHistory,
  driver: driveFlushHistory,
}
oracleProperty({
  ...flushOptions,
  id: `derived-publication.membership-work-fixed`,
  owns: [
    'src/collection/index.ts#createCollection',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
    'src/transactions.ts#createTransaction',
  ],
  histories: {
    arbitrary: flushHistory,
    runs: 40,
    fixedSeeds: [41703],
    states: [],
    constructed: [],
    // The histories that the driver-row calibrations below mutate.
    fixed: [false, true].map((update) => ({
      name: `two inserts${update ? ` and a row-one update` : ``}`,
      history: [{ inserts: 2, update }],
    })),
  },
  check: checkFlushHistory,
  // A driver that changes the row it writes at one boundary must fail the
  // settled-row comparison.
  calibrations: ([`initial`, `update`, `insert`] as const).map((phase) => ({
    name: `detects driver-only row mutation at the ${phase} boundary`,
    law: `membership work`,
    driver: (steps: FlushHistory, observe) =>
      driveFlushHistory(steps, observe, (row, at) => {
        if (at === phase) row.value += 100
        return row
      }),
  })),
})
oracleProperty({
  ...flushOptions,
  id: `derived-publication.membership-work`,
  owns: [
    'src/collection/index.ts#createCollection',
    'src/query/live-query-collection.ts#createLiveQueryCollection',
    'src/transactions.ts#createTransaction',
  ],
  histories: {
    arbitrary: flushHistory,
    runs: 60,
    fixedSeeds: [],
    states: [],
    constructed: [],
  },
  check: checkFlushHistory,
})

// The production driver for one cell of the shape/outcome matrix: queued
// batches stay invisible, then publish `expectedRowsAfterQueuedBatches`.
async function runQueuedBatchCase({
  shape,
  layered,
  outcome,
  batches,
}: (typeof cases)[number]): Promise<void> {
  let sync!: Parameters<SyncConfig<Row>[`sync`]>[0]
  const source = createCollection<Row>({
    getKey: (row) => row.id,
    sync: {
      sync: (params) => {
        sync = params
        params.begin()
        params.write({ type: `insert`, value: { id: 1, value: 10 } })
        params.commit()
        params.markReady()
      },
    },
  })
  const middle = createLiveQueryCollection({
    query: (q) => q.from({ row: source }),
  })
  const derived = createLiveQueryCollection({
    query: (q) => {
      const query = q.from({ row: layered ? middle : source })
      if (shape === `order`) return query.orderBy(({ row }) => row.value)
      if (shape === `select`) return query.fn.select(({ row }) => ({ ...row }))
      return query
    },
  })
  const downstream = createLiveQueryCollection({
    query: (q) => q.from({ row: derived }),
  })
  const done = createDeferred<void>()
  const tx = createTransaction({ mutationFn: () => done.promise })
  const settled = tx.when(`settled`).catch((error: unknown) => error)
  const read = (collection: { values: () => Iterable<Row> }) =>
    [...collection.values()]
      .map((row) => ({ id: row.id, value: row.value }))
      .sort((a, b) => a.id - b.id)
  try {
    await downstream.preload()
    tx.mutate(() => derived.delete(1))
    const reconstructed = new Map<string | number, Row>()
    const subscription = derived.subscribeChanges((changes) => {
      for (const change of changes) {
        if (change.type === `delete`) reconstructed.delete(change.key)
        else reconstructed.set(change.key, stripVirtualProps(change.value))
      }
      expect([...reconstructed.values()].sort((a, b) => a.id - b.id)).toEqual(
        read(derived),
      )
    })
    try {
      for (let index = 0; index < batches; index++) {
        sync.begin()
        sync.write({ type: `update`, value: { id: 1, value: 20 + index } })
        if (index > 0)
          sync.write({ type: `update`, value: { id: 2, value: 40 } })
        sync.write({
          type: `insert`,
          value: { id: 2 + index, value: 30 + index },
        })
        expect(sync.commit()).toBe(true)
        // The whole graph-output batch remains queued, including the insert.
        expect(read(derived)).toEqual([])
        expect(read(downstream)).toEqual([])
      }
      if (outcome === `rollback`) done.reject(new Error(`Rejected delete`))
      else done.resolve()
      await settled
      const expected = expectedRowsAfterQueuedBatches(batches)
      expect(read(derived)).toEqual(expected)
      expect(read(downstream)).toEqual(expected)
    } finally {
      subscription.unsubscribe()
    }
  } finally {
    done.resolve()
    await settled
    await downstream.cleanup()
    await derived.cleanup()
    await middle.cleanup()
    await source.cleanup()
  }
}

describe(`derived updates beneath optimistic deletes`, () => {
  oracleProperty({
    id: `derived-publication.queued-batches`,
    law: {
      statement: `While an optimistic delete hides a derived row, synced source batches are queued and publish nothing until the transaction settles; after settlement the derived collection and its downstream hold the source's committed rows.`,
      authority: `The existing derived-publication law stated at the start of this owner.`,
      limits: `The finite shape (pass-through, order, select), layering, outcome (acknowledge, rollback), and one-or-two-batch matrix.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/transactions.ts#createTransaction',
    ],
    histories: cases,
    label: ({ shape, layered, outcome, batches }) =>
      `${shape} / layered=${layered} / ${outcome} / ${batches} batches`,
    resolve: (cell) => ({ cell }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(`queued derived batches`, plan, observe, () =>
        runQueuedBatchCase(plan.cell),
      ),
    check: forwardAssertionJudgment,
  })
})
