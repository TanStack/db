/**
 * # Optimistic histories, as one property
 *
 * The laws are the ones the optimistic-history module states: an optimistic
 * mutation is visible in the tick that makes it; a sync transaction committed
 * while a mutation persists is accepted and queued, and applies in the
 * publication that drops the settling mutation's optimistic state; a held
 * completed row lives only while a committed sync transaction that has not
 * applied touches its key; attribution, truncate, external completion, and
 * open source transactions behave as the module header describes. Each law the
 * check judges is named in `checkOptimisticHistory`.
 *
 * This property runs the core grammar (`optimisticHistory`) through the core
 * production path. The history resolves to a plan of concrete actions; the
 * driver records what production published and showed; the model owes, at
 * each checkpoint, the allowed cuts, rows, outcomes, receipts, and tracked
 * transactions. Observation mutants calibrate the shared check.
 *
 * Limits: the core grammar has no partial-update production path, schema default,
 * standalone pending manual edit, external completion, rejected handler, or
 * ordered source operations. It generates rollback from a disjoint source
 * replacement's raw truncate callback and a temporary manual edit rolled back
 * inside a source publication callback. Scope-adoption histories keep a
 * confirmation queued through two settlements. Equal-order, same-key requests
 * settle in authored order. Same-scope and disjoint-key histories also vary
 * settlement order. Other reentrant source drains remain
 * outside this grammar. The remaining dimensions are exercised by the owners
 * that still drive `runOptimisticHistory` with fixed histories (coverage map).
 */
import { afterAll, beforeAll, vi } from 'vitest'
import { oracleProperty } from './oracle-property.js'
import {
  checkOptimisticHistory,
  optimisticCallbackRollbackConstructions,
  optimisticCallbackRollbackState,
  optimisticDisjointScopeHoldState,
  optimisticEqualOrderHoldState,
  optimisticForeignHeldConstructions,
  optimisticForeignHeldState,
  optimisticHistory,
  optimisticHistoryCalibrations,
  optimisticHistoryDriver,
  optimisticHistoryModel,
  optimisticHistoryReach,
  optimisticHistoryStates,
  optimisticOrderedHoldState,
  optimisticQueuedRollbackIndexConstructions,
  optimisticQueuedRollbackIndexState,
  optimisticScopeAdoptionCalibrations,
  optimisticScopeAdoptionConstructions,
  optimisticTruncateRollbackConstructions,
  optimisticTruncateRollbackState,
  resolveOptimisticHistory,
} from './optimistic-history-oracle.js'
import type {
  HistoryRow,
  OptimisticHistory,
  OptimisticStep,
} from './optimistic-history-oracle.js'

const row: HistoryRow = { id: 1, a: 0, b: 0, c: 0 }
const edit = (
  fields: Partial<Omit<HistoryRow, `id`>>,
  optimistic = true,
): OptimisticStep => ({
  type: `edit`,
  key: 1,
  fields,
  optimistic,
  inHandler: undefined,
})
const settle = (slot: number, success = true): OptimisticStep => ({
  type: `settle`,
  slot,
  success,
  cascade: false,
})
const sync = (
  rows: Array<HistoryRow>,
  truncate = false,
  copies = 1,
): OptimisticStep => ({ type: `sync`, rows, deletes: [], truncate, copies })

// Regressions from the settlement-boundary owner, written in the grammar's
// own form so that they shrink like generated histories.
const cases: Array<{
  name: string
  initial: Array<HistoryRow>
  steps: Array<OptimisticStep>
}> = [
  {
    name: `one confirmation for repeated queued writes`,
    initial: [row],
    steps: [edit({ a: 1 }), sync([{ ...row, a: 1 }], false, 2), settle(0)],
  },
  {
    name: `an acknowledged insert cannot remove an accepted update`,
    initial: [],
    steps: [
      edit({ a: 1 }),
      sync([{ ...row, a: 1 }], false),
      edit({ b: 2 }),
      settle(1),
      settle(0, false),
    ],
  },
  {
    name: `failed insertion cannot remove later same-key snapshots`,
    initial: [],
    steps: [
      edit({ a: 1 }),
      edit({ b: 1 }),
      settle(1),
      settle(0, false),
      edit({ a: 2 }),
      edit({ b: 2 }),
      settle(1),
      settle(0),
    ],
  },
  ...[true, false].map((success) => ({
    name: `dependent snapshot follows insert settlement: ${success}`,
    initial: [],
    steps: [edit({ a: 1 }), edit({ b: 2 }), settle(1), settle(0, success)],
  })),
  ...[true, false].map((truncate) => ({
    name: `failed birth does not erase accepted sibling attribution: ${truncate}`,
    initial: [],
    steps: [
      edit({ a: 1 }),
      edit({ b: 2 }),
      settle(1),
      settle(0, false),
      sync([row], truncate),
    ],
  })),
  {
    name: `a later accepted update survives an earlier failed insertion`,
    initial: [],
    steps: [edit({ a: 1 }), edit({ b: 2 }), settle(0, false), settle(0)],
  },
  ...[true, false].map((truncate) => ({
    name: `sync retirement precedes rebuilding active snapshots: ${truncate}`,
    initial: [],
    steps: [
      edit({ a: 1 }),
      edit({ b: 2 }),
      settle(1),
      sync([], truncate),
      settle(0, false),
    ],
  })),
  {
    name: `unchanged persistence completion does not publish`,
    initial: [row],
    steps: [edit({ a: 1 }), settle(0)],
  },
  {
    name: `truncate preserves the captured whole row`,
    initial: [row],
    steps: [edit({ a: 1 }), sync([{ ...row, b: 2 }], true), settle(0)],
  },
  {
    name: `rollback does not rewrite a later captured request`,
    initial: [row],
    steps: [edit({ a: 1 }), edit({ b: 2 }), settle(0, false), settle(0)],
  },
  {
    name: `duplicate writes retain a local acknowledgement within a batch`,
    initial: [],
    steps: [edit({ a: 1 }, false), sync([{ ...row, a: 1 }], false, 2)],
  },
  {
    name: `a persisting peer does not hide rollback publication`,
    initial: [],
    steps: [edit({ a: 1 }, false), edit({ a: 2 }), sync([]), settle(1, false)],
  },
  {
    name: `truncate retains pending nonoptimistic attribution`,
    initial: [],
    steps: [
      edit({ a: 1 }, false),
      sync([], true),
      sync([{ ...row, a: 1 }], false),
    ],
  },
  {
    name: `completed sibling does not erase active truncate attribution`,
    initial: [],
    steps: [
      edit({ a: 1 }, false),
      edit({ a: 2 }),
      settle(1),
      sync([{ ...row, a: 1 }], true),
    ],
  },
  {
    name: `removal of a truncate-retained snapshot reaches subscribers`,
    initial: [],
    steps: [edit({ a: 1 }), settle(0), sync([], true), sync([])],
  },
  // The seed-1 random campaign's shrunk counterexample, found when the
  // model compared visible rows through JSON, which erases a zero's sign.
  // The rolled-back flipZeros edit turns the row's zeros back from 0 to -0,
  // a visible change (-0 and 0 are distinct row values, maintainer
  // decision 2026-10-29), so the settlement is not quiet.
  {
    name: `a rollback that only flips a zero's sign publishes`,
    initial: [],
    steps: [
      {
        type: `edit`,
        key: 3,
        fields: { c: -0 },
        optimistic: true,
        inHandler: {
          type: `sync`,
          rows: [],
          deletes: [],
          truncate: false,
          copies: 1,
          awaitReceipt: false,
        },
      },
      {
        type: `edit`,
        key: 3,
        fields: { a: 0, b: 0, c: 0 },
        optimistic: true,
        inHandler: undefined,
        flipZeros: true,
      },
      settle(1, false),
      {
        type: `edit`,
        key: 1,
        fields: { c: -0 },
        optimistic: false,
        inHandler: undefined,
      },
      settle(0, false),
    ],
  },
]

// What this oracle owns: the gap report judges every function in
// src/transactions.ts and src/collection/state.ts by this file's generated
// optimistic and sync histories.

// These histories advance through explicit actions and microtasks. Startup
// still reads the GC grace clock with gcTime Infinity; freeze both clocks so
// the work bound measures production site evaluations independently of time.
beforeAll(() => {
  vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance'] })
})
afterAll(() => vi.useRealTimers())

oracleProperty({
  // Empty publications must not traverse retained indexes. The gap report
  // instruments Collection state and its receiving index manager together.
  work: { ratio: 1 },
  id: `optimistic-history.core`,
  law: {
    statement: `Optimistic and sync histories expose the rows, publications, request outcomes, receipts, and tracked transactions that the optimistic-history model owes at every step.`,
    authority: `packages/db/tests/optimistic-history-oracle.ts header (the optimistic and sync history contract); packages/db/src/query/live/ARCHITECTURE.md (whole validated snapshots, held confirmations and transaction order); the public transaction contract for commit admission and terminal outcomes`,
    limits: `The core grammar and production path only: same-key foreign Collection writes, forward settlement of equal-order client-scope requests on one unscoped key, same-scope and disjoint-key controls, rollback from a disjoint replacement's raw truncate callback, and temporary manual edit/rollback inside a source publication callback are generated. No tie preference for reverse settlement of equal-order same-key requests, partial-update production path, schema default, standalone pending manual edit, external completion, rejected handler, other reentrant drains, ordered source operations, acknowledged handler write, or wrapping sync.`,
  },
  owns: [
    `src/transactions.ts`,
    `src/collection/state.ts`,
    `src/collection/indexes.ts`,
  ],
  histories: {
    arbitrary: optimisticHistory,
    states: [
      optimisticForeignHeldState,
      optimisticTruncateRollbackState,
      optimisticCallbackRollbackState,
      optimisticQueuedRollbackIndexState,
      optimisticEqualOrderHoldState,
      optimisticOrderedHoldState,
      optimisticDisjointScopeHoldState,
    ],
    constructed: [
      ...optimisticForeignHeldConstructions,
      ...optimisticTruncateRollbackConstructions,
      ...optimisticCallbackRollbackConstructions,
      ...optimisticQueuedRollbackIndexConstructions,
      ...optimisticScopeAdoptionConstructions,
    ].map(({ name, build }) => ({ name, enters: [name], build })),
    measured: optimisticHistoryStates.filter(
      (state) =>
        state !== optimisticForeignHeldState &&
        state !== optimisticTruncateRollbackState &&
        state !== optimisticCallbackRollbackState &&
        state !== optimisticQueuedRollbackIndexState,
    ),
    runs: 100,
    fixedSeeds: [86103],
    fixed: cases.map(({ name, initial, steps }) => ({
      name,
      history: { initial, steps } satisfies OptimisticHistory,
    })),
  },
  resolve: resolveOptimisticHistory,
  model: optimisticHistoryModel,
  reached: optimisticHistoryReach,
  driver: optimisticHistoryDriver(),
  check: checkOptimisticHistory,
  calibrations: [
    ...optimisticHistoryCalibrations,
    ...optimisticScopeAdoptionCalibrations,
  ],
})
