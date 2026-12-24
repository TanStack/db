/**
 * # Does a pooled live query publish what its live-query Collection would?
 *
 * This oracle owns a pooled live query's promise to publish what its
 * live-query Collection publishes, checked on each peer's wholesale snapshot,
 * granular changes and detached reader after every step. It owns
 * `createPooledLiveQuery`, `createLiveQueryObserver`,
 * `createLiveQueryCollection` and `createCollection`.
 *
 * ```ts
 * createLiveQueryObserver(createPooledLiveQuery(q.where(eq(row.f, 1))), { mode: 'wholesale' })
 *   // → the live-query Collection's rows in its order, with the same values and status
 *   // → the source rows whose `f` equals 1 under `eq`: a Date equal to 1 matches, nullish never does
 * createLiveQueryObserver(view, { mode: 'granular' })
 *   // → the live-query Collection's granular changes, by type, key, value and previous value
 * source.cleanup({ dependents: true }) // → a peer mounted then shows `cleaned-up` with no rows, through restart and later writes
 * ```
 *
 * Law and source: a live query that filters one source Collection by
 * `eq(field, literal)` conjuncts, plus any conjuncts that read only its row,
 * is served from a partition of that source shared by every query with the
 * same `eq` fields and order; each view evaluates its other conjuncts itself. Its observer must publish the
 * rows the live-query Collection for the same query publishes: the visible
 * source rows whose fields equal the literals under `eq` semantics
 * (`src/query/compiler/evaluators.ts`: nullish is UNKNOWN, a Date equals its
 * timestamp, `NaN` equals `NaN`, `-0` equals `0`, other types differ), in its order or else key order, with the same row values and status.
 *
 * Why an example can miss the failure: one query over static rows passes even
 * if rows never move between groups, a peer group never sees a row leave, a
 * remounted query reads a stale group, or a rollback leaves an optimistic row
 * behind.
 *
 * Model: `expectedKeys` filters the model's visible rows with an independent
 * `eq` over plain values and the peer's negated `g` equality. It does not import the evaluator, normalization, or
 * the partition. Order, row values, and status come from a second
 * formulation: a live-query Collection compiled for the same query.
 *
 * History grammar: rows have ids 0 through 3, delivered initially in key
 * order or in reverse, a field `f` from strings,
 * numbers and their look-alikes, `true`, a Date equal to 1, `NaN`, `-0`,
 * `0`, `null`, and a missing value, and a field `g` of `x`, `y`, or `null`. Up to three peer queries use `eq(f, literal)`, optionally with
 * `eq(g, literal)`, a residual `not(eq(g, literal))`, and an order by `id` or
 * by `g` with explicit `nulls`; a weighted peer orders a whole `f` group.
 * Values are weighted toward `a`, and toward the normalized values against
 * numeric literals, so groups hold rows that stay, move, and normalize.
 * Steps commit sync transactions of one or two inserts, updates, or deletes,
 * where an update may keep `f` so the row stays in its group; apply one
 * optimistic insert, update, or delete and then confirm or roll it back,
 * optionally after cleaning up and restarting the source while it is pending,
 * with a weighted run that inserts a row most peers see before that cleanup; mount or unmount a peer; or clean up the source and restart it,
 * optionally unmounting a peer just before the cleanup, or (re)mounting a
 * peer on the cleaned-up source before the restart.
 *
 * Production driver: `createPooledLiveQuery` builds each peer's view from the
 * query builder's IR, and `createLiveQueryObserver` observes it in wholesale
 * and granular mode, as the framework adapters do. The view subscribes
 * before its live-query Collection preloads, so a peer mounted after cleanup
 * is the one that restarts the source. Every mounted view also carries an
 * app change subscriber that throws, attached before its observers (issue
 * #2602, maintainer decision): a change subscriber only listens, so like a
 * DOM event listener its throw must not stop the view's other subscribers
 * or the writer's commit, and each throw is reported uncaught. The
 * observers' comparisons above are the other subscribers, so a partition
 * that stops delivery at the throw, or rethrows it to the sync commit,
 * fails them.
 *
 * Refinement check: after every step, each mounted peer's wholesale snapshot
 * equals its live-query Collection's keys in order, row values, and status,
 * and its rows' fields equal the model's. The granular changes delivered since
 * the last checkpoint equal those of a granular observer of the live-query
 * Collection, by type, key, value, and previous value; folded in order, they
 * never insert a held key, update or delete an unheld one, or carry a stale
 * previous value, and they leave the model's rows. A detached wholesale
 * observer of each view, which never subscribes, reads its snapshot at the
 * same checkpoints and must equal the live-query Collection's rows and
 * status too. It sees no notification, so it re-reads rows only when the
 * view's state or layout revision advances; a live-query Collection advances
 * its state revision on every committed batch and on cleanup. Unmounting a
 * peer keeps its detached reader and its live-query Collection, so later
 * checkpoints also read views whose groups no listener watches. Cleanup refuses while a
 * live query reads the source, so the driver cleans up with its dependents:
 * a peer mounted then ends like its live query, `cleaned-up` with no rows,
 * through the restart and later writes. A peer mounted after cleanup follows
 * the restarted source.
 *
 * Calibration: a partition that ignored the previous value, kept group rows
 * in arrival order, or compared literals without normalization fails the
 * fixed histories and campaigns. A view that kept reporting the source's
 * status, or kept its rows, after cleanup fails the cleanup histories. A
 * view that empties its groups at cleanup without advancing their revisions
 * leaves the detached reader on its old rows and fails the cleanup
 * histories that held rows; so does advancing only watched groups, through
 * the reader of an unmounted peer. An update delivered as a
 * delete and insert, with a stale previous value, or with the previous row as
 * its value fails the in-group update history and both campaigns; so do a
 * partition born terminal on a cleaned-up source and a freeze that drops
 * pending optimistic rows.
 *
 * Known omissions: on-demand and persisted sources, `DbClient` hydration,
 * Suspense, `select`, and every other clause keep the live-query Collection
 * and are outside this owner.
 */
import { fc } from '@fast-check/vitest'
import { describe, expect } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryObserver } from '../../src/live-query-observer.js'
import { Query } from '../../src/query/builder/index.js'
import {
  and,
  createLiveQueryCollection,
  eq,
  not,
} from '../../src/query/index.js'
import { createPooledLiveQuery } from '../../src/query/pooled-live-query.js'
import { Func, PropRef, Value } from '../../src/query/ir.js'
import { oracleProperty } from '../oracle-config.js'
import {
  forwardAssertionJudgment,
  oracleAssertion,
  recordAssertionJudgment,
  recordedAssertionJudgment,
} from '../oracle-assertion-adapter.js'
import {
  flushPromises,
  mockSyncCollectionOptions,
  withExpectedRejection,
  withOracleCleanup,
} from '../utils.js'
import type { Collection } from '../../src/collection/index.js'
import type { ChangeMessage } from '../../src/types.js'

const property = `pooled-live-query.publication`

// A detached reader distinguishes a view that empties at cleanup from one
// whose rows stay readable only if it held rows when the cleanup started.
const reachStates = [
  `wholesale-reader-compared`,
  `granular-reader-compared`,
  `detached-reader-compared`,
  `detached-reader-holds-rows-at-cleanup`,
  // The reader's peer was unmounted, so no listener watches its group.
  `unwatched-reader-holds-rows-at-cleanup`,
  // A group published a batch to a throwing app change listener.
  `throwing-change-listener-batch`,
] as const
type Reach = { reach: (state: (typeof reachStates)[number]) => void }

const MISSING = Symbol(`missing`)
type FieldValue = string | number | boolean | Date | null | typeof MISSING
type Row = { id: string; f?: unknown; g: string | null }
type Peer = {
  f: string | number | boolean
  g?: string
  // A residual conjunct, `not(eq(r.g, notG))`, each view evaluates itself.
  notG?: string
  // Orders a peer's rows; the reference gives the expected order. A group's
  // rows share `f`, so orders read `g`, which may be null, and the id.
  order?: PeerOrder
}
type PeerOrder =
  | `id-desc`
  | `g-desc`
  | `g-asc-id-desc`
  | `g-asc-nulls-first`
  | `g-asc-nulls-last`
  | `g-desc-nulls-last`
type Step =
  | { kind: `sync`; ops: Array<Op> }
  | {
      kind: `optimistic`
      op: Op
      confirm: boolean
      // Clean up and restart the source before settling the write.
      cleanupFirst?: boolean
    }
  | { kind: `mount`; peer: number }
  | { kind: `unmount`; peer: number }
  // `mount` (re)mounts that peer after cleanup, before the restart;
  // `unmountFirst` unmounts that peer just before cleanup, leaving its
  // detached reader on a group no listener watches.
  | { kind: `cleanup-restart`; mount?: number; unmountFirst?: number }
type Op =
  | { type: `insert`; id: number; f: FieldValue; g: string | null }
  // `keepF` keeps the row's current `f`, so the row stays in its group.
  | {
      type: `update`
      id: number
      f: FieldValue
      g: string | null
      keepF?: boolean
    }
  | { type: `delete`; id: number }
type History = {
  rows: Array<{ f: FieldValue; g: string | null }>
  // The source delivers its initial rows in reverse key order.
  reverseInitial?: boolean
  peers: Array<Peer>
  steps: Array<Step>
}

const DATE_ONE = new Date(1)
const fieldValues: ReadonlyArray<FieldValue> = [
  `a`,
  `b`,
  1,
  `1`,
  true,
  DATE_ONE,
  Number.NaN,
  -0,
  0,
  null,
  MISSING,
]
const literals: ReadonlyArray<Peer[`f`]> = [`a`, 1, `1`, true, Number.NaN, 0]

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

// `eq` keeps a row only when TRUE: nullish is UNKNOWN, a Date is its
// timestamp, NaN equals NaN, and -0 equals 0.
function modelEq(value: unknown, literal: unknown): boolean {
  if (value === null || value === undefined) return false
  const left = value instanceof Date ? value.getTime() : value
  if (typeof left === `number` && typeof literal === `number`) {
    return (Number.isNaN(left) && Number.isNaN(literal)) || left === literal
  }
  return typeof left === typeof literal && left === literal
}

function expectedKeys(
  rows: ReadonlyMap<string, Row>,
  peer: Peer,
): Array<string> {
  return [...rows.values()]
    .filter(
      (row) =>
        modelEq(row.f, peer.f) &&
        (peer.g === undefined || row.g === peer.g) &&
        // A null `g` makes the negated equality UNKNOWN, which excludes.
        (peer.notG === undefined || (row.g !== null && row.g !== peer.notG)),
    )
    .map((row) => row.id)
    .sort()
}

// The model's matching rows, described by id and fields.
function expectedRows(
  rows: ReadonlyMap<string, Row>,
  peer: Peer,
): Array<string> {
  return expectedKeys(rows, peer).map((key) => describeFields(rows.get(key)!))
}

// Collection change detection treats 0 and -0, and NaN and NaN, as equal.
function sameValueZero(a: unknown, b: unknown): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b))
}

function sourceRow(id: string, f: FieldValue, g: string | null): Row {
  return f === MISSING ? { id, g } : { id, f, g }
}

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------

// Most rows and peers share `a`, so groups hold rows that stay or move;
// the normalized values have their own weight against numeric literals.
const fieldArbitrary = fc.oneof(
  { weight: 2, arbitrary: fc.constant<FieldValue>(`a`) },
  fc.constantFrom<FieldValue>(DATE_ONE, Number.NaN, -0),
  fc.constantFrom(...fieldValues),
)
const gArbitrary = fc.constantFrom(`x`, `y`)
// Rows may hold a null `g`, which orders by its `nulls` option.
const rowGArbitrary = fc.constantFrom<string | null>(`x`, `y`, null)
const opArbitrary: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    type: fc.constant(`insert` as const),
    id: fc.nat({ max: 3 }),
    f: fieldArbitrary,
    g: rowGArbitrary,
  }),
  {
    weight: 2,
    arbitrary: fc.record(
      {
        type: fc.constant(`update` as const),
        id: fc.nat({ max: 3 }),
        f: fieldArbitrary,
        g: rowGArbitrary,
        keepF: fc.boolean(),
      },
      { requiredKeys: [`type`, `id`, `f`, `g`] },
    ),
  },
  fc.record({ type: fc.constant(`delete` as const), id: fc.nat({ max: 3 }) }),
)
const orderArbitrary = fc.constantFrom<PeerOrder>(
  `id-desc`,
  `g-desc`,
  `g-asc-id-desc`,
  `g-asc-nulls-first`,
  `g-asc-nulls-last`,
  `g-desc-nulls-last`,
)
const peerArbitrary: fc.Arbitrary<Peer> = fc.record(
  {
    f: fc.oneof(
      { weight: 2, arbitrary: fc.constant<Peer[`f`]>(`a`) },
      {
        weight: 2,
        arbitrary: fc.constantFrom<Peer[`f`]>(1, Number.NaN, 0),
      },
      fc.constantFrom(...literals),
    ),
    g: gArbitrary,
    notG: gArbitrary,
    order: orderArbitrary,
  },
  { requiredKeys: [`f`] },
)
const historyArbitrary: fc.Arbitrary<History> = fc.record({
  rows: fc.array(fc.record({ f: fieldArbitrary, g: rowGArbitrary }), {
    maxLength: 4,
  }),
  reverseInitial: fc.boolean(),
  peers: fc.array(
    fc.oneof(
      { weight: 2, arbitrary: peerArbitrary },
      // An ordered peer over a whole group, so rows with several `g`
      // values, including null, share one ordered view.
      fc.record({ f: fc.constant<Peer[`f`]>(`a`), order: orderArbitrary }),
    ),
    { minLength: 1, maxLength: 3 },
  ),
  steps: fc.array(
    fc.oneof(
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constant(`sync` as const),
          ops: fc.array(opArbitrary, { minLength: 1, maxLength: 2 }),
        }),
      },
      {
        weight: 2,
        arbitrary: fc.record(
          {
            kind: fc.constant(`optimistic` as const),
            op: opArbitrary,
            confirm: fc.boolean(),
            cleanupFirst: fc.boolean(),
          },
          { requiredKeys: [`kind`, `op`, `confirm`] },
        ),
      },
      // A pending write that most peers see, settled after cleanup, is what
      // a freeze must keep; independent choices rarely line it up.
      fc.record({
        kind: fc.constant(`optimistic` as const),
        op: fc.record({
          type: fc.constant(`insert` as const),
          id: fc.nat({ max: 3 }),
          f: fc.constant<FieldValue>(`a`),
          g: gArbitrary,
        }),
        confirm: fc.boolean(),
        cleanupFirst: fc.constant(true),
      }),
      fc.record({
        kind: fc.constant(`mount` as const),
        peer: fc.nat({ max: 2 }),
      }),
      fc.record({
        kind: fc.constant(`unmount` as const),
        peer: fc.nat({ max: 2 }),
      }),
      fc.record(
        {
          kind: fc.constant(`cleanup-restart` as const),
          mount: fc.nat({ max: 2 }),
          unmountFirst: fc.nat({ max: 2 }),
        },
        { requiredKeys: [`kind`] },
      ),
      // A peer unmounted just before cleanup while its group holds rows is
      // where only a detached reader can see a stale group.
      fc.record({
        kind: fc.constant(`cleanup-restart` as const),
        unmountFirst: fc.nat({ max: 2 }),
      }),
    ),
    { maxLength: 8 },
  ),
})

// Each fixed history moves a row across groups a short example would keep
// still.
const fixedHistories: ReadonlyArray<{ name: string; history: History }> = [
  {
    name: `a Date row joins the group of its timestamp`,
    history: {
      rows: [{ f: `a`, g: `x` }],
      peers: [{ f: 1 }, { f: `a` }],
      steps: [
        { kind: `sync`, ops: [{ type: `update`, id: 0, f: DATE_ONE, g: `x` }] },
      ],
    },
  },
  {
    name: `rows keep key order across strings and numbers`,
    history: {
      rows: [
        { f: `a`, g: `x` },
        { f: `a`, g: `x` },
      ],
      peers: [{ f: `a` }],
      steps: [
        { kind: `sync`, ops: [{ type: `insert`, id: 4, f: `a`, g: `x` }] },
        { kind: `sync`, ops: [{ type: `update`, id: 0, f: `b`, g: `x` }] },
        { kind: `sync`, ops: [{ type: `update`, id: 0, f: `a`, g: `x` }] },
      ],
    },
  },
  {
    name: `a rolled-back optimistic insert leaves its group`,
    history: {
      rows: [],
      peers: [{ f: true, g: `y` }],
      steps: [
        {
          kind: `optimistic`,
          op: { type: `insert`, id: 2, f: true, g: `y` },
          confirm: false,
        },
      ],
    },
  },
  {
    name: `a peer mounted at cleanup stays cleaned up while a new one follows the restart`,
    history: {
      rows: [{ f: `a`, g: `x` }],
      peers: [{ f: `a` }, { f: `a` }],
      steps: [
        { kind: `unmount`, peer: 1 },
        { kind: `sync`, ops: [{ type: `insert`, id: 2, f: `a`, g: `y` }] },
        { kind: `cleanup-restart` },
        { kind: `mount`, peer: 1 },
        { kind: `sync`, ops: [{ type: `insert`, id: 3, f: `a`, g: `x` }] },
      ],
    },
  },
  {
    name: `peers clean up with a pending write and one mounts before the restart`,
    history: {
      rows: [{ f: `a`, g: `x` }],
      peers: [{ f: `a` }, { f: `a`, g: `y` }],
      steps: [
        {
          kind: `optimistic`,
          op: { type: `insert`, id: 2, f: `a`, g: `y` },
          confirm: false,
          cleanupFirst: true,
        },
        { kind: `sync`, ops: [{ type: `insert`, id: 3, f: `a`, g: `y` }] },
        { kind: `cleanup-restart`, mount: 1 },
        { kind: `sync`, ops: [{ type: `update`, id: 3, f: `a`, g: `x` }] },
      ],
    },
  },
  {
    name: `an unmounted peer's detached reader empties at cleanup`,
    history: {
      rows: [{ f: `a`, g: `x` }],
      peers: [{ f: `a` }, { f: 1 }],
      steps: [{ kind: `cleanup-restart`, unmountFirst: 0 }],
    },
  },
  {
    name: `an update reorders rows within one ordered group`,
    history: {
      rows: [
        { f: `a`, g: `x` },
        { f: `a`, g: `y` },
      ],
      peers: [
        { f: `a`, order: `g-desc` },
        { f: `a`, order: `g-asc-nulls-last` },
      ],
      steps: [
        { kind: `sync`, ops: [{ type: `update`, id: 0, f: `a`, g: `y` }] },
        { kind: `sync`, ops: [{ type: `update`, id: 1, f: `a`, g: null }] },
        {
          kind: `optimistic`,
          op: { type: `update`, id: 0, f: `a`, g: null },
          confirm: false,
        },
      ],
    },
  },
  {
    name: `a residual conjunct moves rows in and out of a view within one group`,
    history: {
      rows: [
        { f: `a`, g: `x` },
        { f: `a`, g: `y` },
      ],
      peers: [{ f: `a`, notG: `y` }, { f: `a` }],
      steps: [
        { kind: `sync`, ops: [{ type: `update`, id: 0, f: `a`, g: `y` }] },
        { kind: `sync`, ops: [{ type: `update`, id: 1, f: `a`, g: `x` }] },
        {
          kind: `optimistic`,
          op: { type: `update`, id: 1, f: `a`, g: `y` },
          confirm: false,
        },
        { kind: `sync`, ops: [{ type: `delete`, id: 1 }] },
      ],
    },
  },
  {
    name: `a row updated within its group reaches peers as one update`,
    history: {
      rows: [
        { f: 1, g: `x` },
        { f: `b`, g: `x` },
      ],
      peers: [{ f: 1 }, { f: 1, g: `y` }],
      steps: [
        { kind: `sync`, ops: [{ type: `update`, id: 0, f: DATE_ONE, g: `y` }] },
        {
          kind: `optimistic`,
          op: { type: `update`, id: 0, f: 1, g: `y` },
          confirm: true,
        },
      ],
    },
  },
  {
    name: `a remounted peer reads a group that changed while it was away`,
    history: {
      rows: [{ f: 0, g: `x` }],
      peers: [{ f: 0 }, { f: Number.NaN }],
      steps: [
        { kind: `unmount`, peer: 1 },
        {
          kind: `sync`,
          ops: [{ type: `update`, id: 0, f: Number.NaN, g: `x` }],
        },
        { kind: `mount`, peer: 1 },
        { kind: `sync`, ops: [{ type: `update`, id: 0, f: -0, g: `x` }] },
      ],
    },
  },
]

// ---------------------------------------------------------------------------
// Production driver and refinement check
// ---------------------------------------------------------------------------

let serial = 0
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function peerQuery(source: any, peer: Peer) {
  return (q: any) => {
    const query = q.from({ r: source }).where(({ r }: any) => {
      const conjuncts = [eq(r.f, peer.f)]
      if (peer.g !== undefined) conjuncts.push(eq(r.g, peer.g))
      if (peer.notG !== undefined) conjuncts.push(not(eq(r.g, peer.notG)))
      const [first, second, ...rest] = conjuncts
      return second ? and(first, second, ...rest) : first
    })
    switch (peer.order) {
      case undefined:
        return query
      case `id-desc`:
        return query.orderBy(({ r }: any) => r.id, `desc`)
      case `g-desc`:
        return query.orderBy(({ r }: any) => r.g, `desc`)
      case `g-asc-id-desc`:
        return query
          .orderBy(({ r }: any) => r.g)
          .orderBy(({ r }: any) => r.id, `desc`)
      case `g-asc-nulls-first`:
        return query.orderBy(({ r }: any) => r.g, {
          direction: `asc`,
          nulls: `first`,
        })
      case `g-asc-nulls-last`:
        return query.orderBy(({ r }: any) => r.g, {
          direction: `asc`,
          nulls: `last`,
        })
      case `g-desc-nulls-last`:
        return query.orderBy(({ r }: any) => r.g, {
          direction: `desc`,
          nulls: `last`,
        })
    }
  }
}

// A row's id and fields, which the model also knows.
function describeFields(row: Record<string, unknown>) {
  const f = row.f instanceof Date ? `Date(${row.f.getTime()})` : String(row.f)
  return `${String(row.id)}:${typeof row.f}:${f}:${String(row.g)}`
}

function describeRow(row: Record<string, unknown>) {
  return `${describeFields(row)}:${String(row.$hasPendingWrites)}`
}

type Change = ChangeMessage<Record<string, unknown>, string | number>

function describeChange(change: Change) {
  const previous = change.previousValue
  return `${change.type}:${String(change.key)}:${describeRow(change.value)}:${previous ? describeRow(previous) : `-`}`
}

// Applies a granular batch to the rows a consumer has folded so far,
// recording each change that contradicts them.
function foldChanges(
  rows: Map<string | number, Record<string, unknown>>,
  changes: Array<Change>,
  violations: Array<string>,
) {
  for (const change of changes) {
    const held = rows.get(change.key)
    if (change.type === `insert`) {
      if (held) violations.push(`insert of held ${describeChange(change)}`)
      rows.set(change.key, change.value)
    } else if (!held) {
      violations.push(`${change.type} of unheld ${describeChange(change)}`)
    } else if (change.type === `delete`) {
      rows.delete(change.key)
    } else {
      if (
        !change.previousValue ||
        describeFields(change.previousValue) !== describeFields(held)
      ) {
        violations.push(`stale previousValue in ${describeChange(change)}`)
      }
      rows.set(change.key, change.value)
    }
  }
}

// An app status listener that throws. A live-query Collection's emitter
// gives each listener its own call and reports a throw as uncaught, so the
// other listeners still receive the status and cleanup still settles; a
// pooled view must do the same. The driver counts these uncaught errors.
const appStatusListenerError = `app status listener threw`
function throwingStatusListener(): void {
  throw new Error(appStatusListenerError)
}

// An app change listener that throws, subscribed to every mounted view
// before its observers: it stands for a component whose render path has a
// bug. Like the status listener, it only listens, so its throw must not
// stop the view's other subscribers (the observers below) or the writer's
// commit; the driver counts its calls and its uncaught reports.
const appChangeListenerError = `app change listener threw`
function throwingChangeListener(): void {
  throw new Error(appChangeListenerError)
}
function captureAppListenerErrors(): {
  count: (message: string) => number
  restore: () => void
} {
  const original = globalThis.queueMicrotask
  const counts = new Map<string, number>()
  globalThis.queueMicrotask = (callback) =>
    original(() => {
      try {
        callback()
      } catch (error) {
        const message = (error as Error | undefined)?.message
        if (
          message === appStatusListenerError ||
          message === appChangeListenerError
        ) {
          counts.set(message, (counts.get(message) ?? 0) + 1)
        } else throw error
      }
    })
  return {
    count: (message) => counts.get(message) ?? 0,
    restore: () => {
      globalThis.queueMicrotask = original
    },
  }
}

async function runHistory(history: History, reach?: Reach): Promise<void> {
  const appErrors = captureAppListenerErrors()
  const id = (n: number) => `r${n}`
  const rows = new Map<string, Row>()
  history.rows.forEach((row, n) =>
    rows.set(id(n), sourceRow(id(n), row.f, row.g)),
  )
  const source = createCollection(
    mockSyncCollectionOptions<Row>({
      id: `pooled-${serial++}`,
      getKey: (row) => row.id,
      initialData: (history.reverseInitial
        ? [...rows.values()].reverse()
        : [...rows.values()]
      ).map((row) => ({ ...row })),
    }),
  )
  await source.stateWhenReady()
  const references: Array<ReturnType<typeof createLiveQueryCollection>> = []
  type Mounted = {
    reference: ReturnType<typeof createLiveQueryCollection>
    // The model rows when the source's cleanup ended this peer, if it has.
    // The peer then shows no rows; its granular stream got no deletes, so it
    // still folds to these rows.
    frozen: Array<string> | undefined
    view: {
      collection?: unknown
      status: string
      entries: () => Iterable<[string | number, Record<string, unknown>]>
    }
    layout: { keys: string; revision: number } | undefined
    wholesale: ReturnType<typeof createLiveQueryObserver<any, any>>
    // A wholesale observer nothing subscribes to, read only at checkpoints.
    detached: ReturnType<typeof createLiveQueryObserver<any, any>>
    // Rows folded from the pooled granular stream, and contradictions.
    granularRows: Map<string | number, Record<string, unknown>>
    violations: Array<string>
    // Granular changes since the last checkpoint, pooled and reference.
    pooledChanges: Array<string>
    referenceChanges: Array<string>
    unsubscribe: () => void
  }
  const mounted = new Map<number, Mounted>()
  // Detached readers of unmounted peers, each beside its live-query
  // Collection, which nothing subscribes to either.
  const unwatched: Array<{
    label: string
    detached: Mounted[`detached`]
    reference: Mounted[`reference`]
  }> = []
  // How many batches the views' throwing change listeners received. Every
  // report must match an uncaught report below; no other subscriber may lose
  // a batch to one of the throws.
  let changeListenerCalls = 0
  const mount = async (index: number) => {
    const peer = history.peers[index]
    if (!peer || mounted.has(index)) return
    // The pooled view subscribes first, so after cleanup it is the one that
    // restarts the source.
    const view = createPooledLiveQuery(peerQuery(source, peer)(new Query()))
    oracleAssertion(`peer ${index} is poolable`, () =>
      expect(view, `peer ${index} is poolable`).toBeDefined(),
    )
    // The throwing app listener subscribes first, so it runs before the
    // observers' listeners.
    const offThrowing = (view as unknown as { on: Collection[`on`] }).on(
      `status:change`,
      throwingStatusListener,
    )
    // Its change listener subscribes before the observers too, so a view
    // that stops delivery at the throw leaves them without the batch.
    const throwingChange = () => {
      changeListenerCalls++
      reach?.reach(`throwing-change-listener-batch`)
      throwingChangeListener()
    }
    const offThrowingChange = (
      view as unknown as {
        subscribeChanges: (callback: () => void) => { unsubscribe: () => void }
      }
    ).subscribeChanges(throwingChange).unsubscribe
    const wholesale = createLiveQueryObserver(view as any, {
      mode: `wholesale`,
    })
    const granular = createLiveQueryObserver(view as any)
    const detached = createLiveQueryObserver(view as any, {
      mode: `wholesale`,
    })
    const entry: Mounted = {
      reference: createLiveQueryCollection(peerQuery(source, peer)),
      frozen: undefined,
      view: view as unknown as Mounted[`view`],
      layout: undefined,
      wholesale,
      detached,
      granularRows: new Map(),
      violations: [],
      pooledChanges: [],
      referenceChanges: [],
      unsubscribe: () => {},
    }
    references.push(entry.reference)
    const offWholesale = wholesale.subscribe(() => {})
    const offGranular = granular.subscribe((changes) => {
      const batch = (changes ?? []) as Array<Change>
      foldChanges(entry.granularRows, batch, entry.violations)
      entry.pooledChanges.push(...batch.map(describeChange))
    })
    const offReferenceThrowing = entry.reference.on(
      `status:change`,
      throwingStatusListener,
    )
    await entry.reference.preload()
    const referenceGranular = createLiveQueryObserver(entry.reference as any)
    const offReference = referenceGranular.subscribe((changes) => {
      const batch = (changes ?? []) as Array<Change>
      entry.referenceChanges.push(...batch.map(describeChange))
    })
    entry.unsubscribe = () => {
      offThrowing()
      offThrowingChange()
      offReferenceThrowing()
      offWholesale()
      offGranular()
      offReference()
      wholesale.dispose()
      granular.dispose()
      referenceGranular.dispose()
    }
    mounted.set(index, entry)
  }
  // The rows and status a detached reader shows, and its live-query
  // Collection's.
  const expectDetached = (
    label: string,
    detached: Mounted[`detached`],
    reference: Mounted[`reference`],
  ) => {
    const snapshot = detached.getSnapshot()
    oracleAssertion(`${label} detached rows`, () =>
      expect(
        (snapshot.data as Array<Record<string, unknown>>).map(describeRow),
        `${label} detached rows`,
      ).toEqual(reference.toArray.map((row) => describeRow(row))),
    )
    oracleAssertion(`${label} detached status`, () =>
      expect(snapshot.status, `${label} detached status`).toBe(
        reference.status,
      ),
    )
  }
  const check = (checkpoint: string) => {
    for (const { label, detached, reference } of unwatched) {
      expectDetached(`${checkpoint}, ${label}`, detached, reference)
    }
    for (const [index, entry] of mounted) {
      const { view, wholesale } = entry
      const peer = history.peers[index]!
      const snapshot = wholesale.getSnapshot()
      const reference = entry.reference
      const label = `${checkpoint}, peer ${index}`
      oracleAssertion(`${label} rows`, () =>
        expect(
          (snapshot.data as Array<Record<string, unknown>>).map(describeRow),
          `${label} rows`,
        ).toEqual(reference.toArray.map((row) => describeRow(row))),
      )
      oracleAssertion(`${label} status`, () =>
        expect(snapshot.status, `${label} status`).toBe(reference.status),
      )
      reach?.reach(`wholesale-reader-compared`)
      // The view itself, which the observer reads only when notified.
      oracleAssertion(`${label} view rows`, () =>
        expect(
          [...view.entries()].map(([, row]) => describeRow(row)),
          `${label} view rows`,
        ).toEqual(reference.toArray.map((row) => describeRow(row))),
      )
      oracleAssertion(`${label} view status`, () =>
        expect(view.status, `${label} view status`).toBe(reference.status),
      )
      // A reader that never subscribed sees the same rows and status.
      expectDetached(label, entry.detached, reference)
      reach?.reach(`detached-reader-compared`)
      const model = entry.frozen ?? expectedRows(rows, peer)
      oracleAssertion(`${label} model`, () =>
        expect(
          [...snapshot.state!.values()].map(describeFields).sort(),
          `${label} model`,
        ).toEqual(entry.frozen ? [] : model),
      )
      // The granular stream delivers each change once, with the type and
      // values the live-query Collection's stream has, and folds to the model.
      oracleAssertion(`${label} granular contradictions`, () =>
        expect(entry.violations, `${label} granular contradictions`).toEqual(
          [],
        ),
      )
      oracleAssertion(`${label} granular`, () =>
        expect(
          [...entry.granularRows.values()].map(describeFields).sort(),
          `${label} granular`,
        ).toEqual(model),
      )
      oracleAssertion(`${label} granular changes`, () =>
        expect(entry.pooledChanges.sort(), `${label} granular changes`).toEqual(
          entry.referenceChanges.sort(),
        ),
      )
      reach?.reach(`granular-reader-compared`)
      entry.pooledChanges.length = 0
      entry.referenceChanges.length = 0
      // A change in the ordered keys always advances the layout revision.
      const keys = JSON.stringify([...snapshot.state!.keys()])
      if (entry.layout && entry.layout.keys !== keys) {
        oracleAssertion(`${label} layout`, () =>
          expect(snapshot.layoutRevision, `${label} layout`).toBeGreaterThan(
            entry.layout!.revision,
          ),
        )
      }
      entry.layout = { keys, revision: snapshot.layoutRevision }
      // Observing a pooled view never builds its live-query Collection.
      oracleAssertion(`${label} materialized`, () =>
        expect(view.collection, `${label} materialized`).toBeUndefined(),
      )
    }
  }
  // Resolves `keepF` against the model's current row.
  const resolveOp = (op: Op): Op => {
    const row = rows.get(id(op.id))
    if (op.type !== `update` || !op.keepF || !row) return op
    return { ...op, f: `f` in row ? (row.f as FieldValue) : MISSING }
  }
  const applyOp = (op: Op): boolean => {
    const key = id(op.id)
    if (op.type === `insert`) {
      if (rows.has(key)) return false
      rows.set(key, sourceRow(key, op.f, op.g))
    } else if (op.type === `update`) {
      if (!rows.has(key)) return false
      rows.set(key, sourceRow(key, op.f, op.g))
    } else {
      if (!rows.delete(key)) return false
    }
    return true
  }
  const write = (op: Op) => {
    const key = id(op.id)
    source.utils.write(
      op.type === `delete`
        ? { type: `delete`, key }
        : op.type === `update` && op.f === MISSING
          ? // A synced update merges fields, so clear `f` explicitly.
            { type: `update`, value: { id: key, f: undefined, g: op.g } }
          : { type: op.type, value: sourceRow(key, op.f, op.g) },
    )
  }

  const unmount = (index: number) => {
    const entry = mounted.get(index)
    if (!entry) return
    entry.unsubscribe()
    mounted.delete(index)
    unwatched.push({
      label: `unmounted peer ${index}`,
      detached: entry.detached,
      reference: entry.reference,
    })
  }
  // Cleanup ends every mounted peer first, as it does its live query: the
  // peer is cleaned up with no rows from then on. `beforeRestart` runs once
  // the source is cleaned up.
  const cleanupAndRestart = async (
    checkpoint: string,
    beforeRestart: () => Promise<void>,
  ) => {
    // Each detached reader reads just before the cascade; with rows, a
    // stale read after it is distinguishable from an empty one.
    for (const [index, entry] of mounted) {
      entry.frozen ??= expectedRows(rows, history.peers[index]!)
      if (entry.detached.getSnapshot().data.length > 0) {
        reach?.reach(`detached-reader-holds-rows-at-cleanup`)
      }
    }
    for (const { detached } of unwatched) {
      if (detached.getSnapshot().data.length > 0) {
        reach?.reach(`unwatched-reader-holds-rows-at-cleanup`)
      }
    }
    await source.cleanup({ dependents: true })
    check(`${checkpoint} cleaned up`)
    // The mock source re-syncs its initial rows when it restarts.
    rows.clear()
    history.rows.forEach((row, rowIndex) =>
      rows.set(id(rowIndex), sourceRow(id(rowIndex), row.f, row.g)),
    )
    await beforeRestart()
    await source.preload()
  }

  await withOracleCleanup(async () => {
    for (const index of history.peers.keys()) await mount(index)
    check(`after mount`)
    for (const [n, step] of history.steps.entries()) {
      const checkpoint = `after step ${n} (${step.kind})`
      if (step.kind === `mount`) await mount(step.peer)
      else if (step.kind === `cleanup-restart`) {
        if (step.unmountFirst !== undefined) unmount(step.unmountFirst)
        const between = step.mount
        await cleanupAndRestart(checkpoint, async () => {
          // A peer mounted on the cleaned-up source restarts it.
          if (between === undefined) return
          unmount(between)
          await mount(between)
        })
      } else if (step.kind === `unmount`) {
        unmount(step.peer)
      } else if (step.kind === `sync`) {
        const accepted = step.ops.map(resolveOp).filter((op) => {
          const before = new Map(rows)
          if (applyOp(op)) return true
          rows.clear()
          for (const [k, v] of before) rows.set(k, v)
          return false
        })
        if (accepted.length === 0) continue
        source.utils.begin()
        for (const op of accepted) write(op)
        source.utils.commit()
      } else {
        const { confirm, cleanupFirst } = step
        const op = resolveOp(step.op)
        const key = id(op.id)
        const before = new Map(rows)
        const previous = rows.get(key)
        // An update to the same value creates no pending transaction.
        if (
          op.type === `update` &&
          previous !== undefined &&
          `f` in previous === (op.f !== MISSING) &&
          sameValueZero(previous.f, op.f === MISSING ? undefined : op.f) &&
          previous.g === op.g
        ) {
          continue
        }
        if (!applyOp(op)) continue
        const transaction =
          op.type === `insert`
            ? source.insert(sourceRow(key, op.f, op.g))
            : op.type === `update`
              ? source.update(key, (draft) => {
                  if (op.f === MISSING) delete draft.f
                  else draft.f = op.f
                  draft.g = op.g
                })
              : source.delete(key)
        const persisted = transaction.when(`settled`).catch(() => undefined)
        check(`${checkpoint} pending`)
        if (cleanupFirst) {
          // The write settles after cleanup, before the restart. The mock
          // server keeps no data, so either outcome leaves the initial rows.
          await cleanupAndRestart(checkpoint, async () => {
            if (confirm) {
              source.utils.resolveSync()
              await persisted
              return
            }
            await withExpectedRejection(`rolled back`, async () => {
              source.utils.rejectSync(new Error(`rolled back`))
              await persisted
              await flushPromises()
            })
          })
        } else if (confirm) {
          source.utils.begin()
          write(op)
          source.utils.commit()
          source.utils.resolveSync()
        } else {
          rows.clear()
          for (const [k, v] of before) rows.set(k, v)
          await withExpectedRejection(`rolled back`, async () => {
            source.utils.rejectSync(new Error(`rolled back`))
            await persisted
            await flushPromises()
          })
        }
        await tick()
      }
      check(checkpoint)
    }
    // Any other Collection member builds the live-query Collection.
    // A terminal peer's Collection would be a new query on the restarted
    // source, so only live peers compare forwarded rows.
    for (const [index, { wholesale, reference, frozen }] of mounted) {
      if (frozen) continue
      const collection = wholesale.getSnapshot().collection!
      oracleAssertion(`peer ${index} forwarded toArray`, () =>
        expect(
          (collection.toArray as Array<Record<string, unknown>>).map(
            describeRow,
          ),
          `peer ${index} forwarded toArray`,
        ).toEqual(reference.toArray.map((row) => describeRow(row))),
      )
      // Members the observer also reads must still behave as the Collection's.
      oracleAssertion(`peer ${index} forwarded entries`, () =>
        expect(
          [...collection.entries()].map(([key]) => key),
          `peer ${index} forwarded entries`,
        ).toEqual([...reference.entries()].map(([key]) => key)),
      )
      const narrower = new Func(`eq`, [new PropRef([`g`]), new Value(`x`)])
      const keysOf = (target: {
        currentStateAsChanges: (options: {
          where: typeof narrower
        }) => Array<{ key: unknown }> | void
      }) =>
        [...(target.currentStateAsChanges({ where: narrower }) || [])].map(
          (change) => change.key,
        )
      oracleAssertion(`peer ${index} forwarded filter`, () =>
        expect(
          keysOf(collection as unknown as Parameters<typeof keysOf>[0]),
          `peer ${index} forwarded filter`,
        ).toEqual(keysOf(reference as unknown as Parameters<typeof keysOf>[0])),
      )
      oracleAssertion(`peer ${index} forwarded config`, () =>
        expect(
          collection.config,
          `peer ${index} forwarded config`,
        ).toBeDefined(),
      )
    }
    // Every batch a throwing change listener received was reported uncaught:
    // exactly one report per call, and no batch reached it twice.
    await tick()
    oracleAssertion(`throwing change listener reports`, () =>
      expect(
        appErrors.count(appChangeListenerError),
        `throwing change listener reports`,
      ).toBe(changeListenerCalls),
    )
  }, [
    () => {
      for (const entry of mounted.values()) {
        entry.unsubscribe()
        entry.detached.dispose()
      }
      for (const { detached } of unwatched) detached.dispose()
    },
    () => Promise.all(references.map((reference) => reference.cleanup())),
    () => source.cleanup({ dependents: true }),
    () => appErrors.restore(),
  ])
}

// The pooled observer publishes the status and keys that a live-query
// Collection compiled for the same query publishes.
function expectSnapshotMatchesReference(
  snapshot: ReturnType<
    ReturnType<typeof createLiveQueryObserver>[`getSnapshot`]
  >,
  reference: ReturnType<typeof createLiveQueryCollection>,
): void {
  oracleAssertion(`expectSnapshotMatchesReference comparison 18`, () =>
    expect(snapshot.status).toBe(reference.status),
  )
  oracleAssertion(`expectSnapshotMatchesReference comparison 19`, () =>
    expect([...snapshot.state!.keys()]).toEqual([...reference.keys()]),
  )
}

// Generated fields are plain values; this covers a field whose getter
// throws, which both paths treat as a row that does not match. It compares
// the pooled snapshot with the live-query Collection through the shared
// `expectSnapshotMatchesReference` check.
async function runThrowingGetterHistory(): Promise<void> {
  const source = createCollection(
    mockSyncCollectionOptions<any>({
      id: `pooled-${serial++}`,
      getKey: (row) => row.id,
      initialData: [
        { id: `a`, profile: { code: 1 } },
        {
          id: `b`,
          profile: {
            get code(): number {
              throw new Error(`getter failed`)
            },
          },
        },
      ],
    }),
  )
  await source.stateWhenReady()
  const query = (q: any) =>
    q.from({ r: source }).where(({ r }: any) => eq(r.profile.code, 1))
  const pooled = createLiveQueryObserver(
    createPooledLiveQuery(query(new Query())),
    { mode: `wholesale` },
  )
  const stop = pooled.subscribe(() => {})
  const reference = createLiveQueryCollection({ query, startSync: true })
  await reference.preload()
  const snapshot = pooled.getSnapshot()
  expectSnapshotMatchesReference(snapshot, reference)
  stop()
  await source.cleanup({ dependents: true })
}

describe(`pooled live query oracle`, () => {
  oracleProperty({
    id: property,
    law: {
      statement: `A pooled live-query observer publishes the same rows, order, values, status and granular changes as the equivalent live-query Collection across writes, mounts and cleanup.`,
      authority: `ARCHITECTURE.md, Pooled live queries, and the equality, Collection cleanup and observer contracts stated above.`,
      limits: `The unchanged bounded eager-source grammar with up to three peers and eight steps; no on-demand, persistence, hydration, Suspense or selection.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/live-query-observer.ts#createLiveQueryObserver',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/pooled-live-query.ts#createPooledLiveQuery',
    ],
    histories: {
      arbitrary: historyArbitrary,
      runs: 80,
      fixedSeeds: [44502001],
      states: reachStates,
      constructed: [
        {
          name: `mounted and unwatched readers hold rows at cleanup`,
          enters: reachStates,
          build: (generated): History => {
            const literal = generated.peers[0]!.f
            const g = generated.rows[0]?.g ?? `x`
            const peer = (index: number): Peer => {
              const order = generated.peers[index]?.order
              return { f: literal, ...(order === undefined ? {} : { order }) }
            }
            return {
              ...generated,
              rows: [{ f: literal, g }, ...generated.rows.slice(1)],
              peers: [peer(0), peer(1), ...generated.peers.slice(2)],
              steps: [
                // The leading write updates row 0's `g`, staying in the
                // first peer's group, so its throwing change listener also
                // receives a batch; a fresh id would collide with a
                // generated fourth row.
                {
                  kind: `sync`,
                  ops: [
                    {
                      type: `update`,
                      id: 0,
                      f: literal,
                      g: g === `x` ? `y` : `x`,
                    },
                  ],
                },
                { kind: `cleanup-restart`, unmountFirst: 0 },
                ...generated.steps.slice(0, 6),
              ],
            }
          },
        },
        {
          // A row that joins the first peer's group makes the partition
          // publish to its throwing change listener while the observers
          // listen, which is where a stopped or rethrown delivery shows.
          // The peer keeps no residual conjunct, which would filter the
          // batch before the listener receives it.
          name: `a write publishes to a view's throwing change listener`,
          enters: [`throwing-change-listener-batch`],
          build: (generated): History => {
            const literal = generated.peers[0]!.f
            const order = generated.peers[0]?.order
            const peer: Peer = {
              f: literal,
              ...(order === undefined ? {} : { order }),
            }
            return {
              ...generated,
              rows: [{ f: literal, g: `x` }],
              peers: [peer, ...generated.peers.slice(1)],
              steps: [
                {
                  kind: `sync`,
                  ops: [{ type: `insert`, id: 3, f: literal, g: `x` }],
                },
                ...generated.steps.slice(0, 7),
              ],
            }
          },
        },
      ],
    },
    resolve: (history) => ({ history }),
    model: recordedAssertionJudgment,
    driver: (plan: { history: History }, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        runHistory(plan.history, { reach: (state) => observe(`reach`, state) }),
      ),
    check: forwardAssertionJudgment,
  })

  // The named histories hold Date values and a row whose field getter
  // throws, which the generated grammar of plain values cannot take back. Each
  // replays through the shared driver under its old test name.
  const namedHistories = new Map<string, History | undefined>([
    [`an eq path getter throws`, undefined],
    ...fixedHistories.map(({ name, history }): [string, History] => [
      name,
      history,
    ]),
  ])
  oracleProperty({
    id: `pooled-live-query.publication-fixed`,
    law: {
      statement: `A pooled live-query observer publishes the same rows, order, values, status and granular changes as the equivalent live-query Collection across writes, mounts and cleanup.`,
      authority: `ARCHITECTURE.md, Pooled live queries, and the equality, Collection cleanup and observer contracts stated above.`,
      limits: `Named histories that the generated grammar of plain values cannot take back: a field whose eq path getter throws, and the fixed regressions.`,
    },
    owns: [
      'src/collection/index.ts#createCollection',
      'src/live-query-observer.ts#createLiveQueryObserver',
      'src/query/live-query-collection.ts#createLiveQueryCollection',
      'src/query/pooled-live-query.ts#createPooledLiveQuery',
    ],
    histories: [...namedHistories.keys()],
    label: (name) => `matches the live-query Collection when ${name}`,
    resolve: (name) => ({ history: namedHistories.get(name) }),
    model: recordedAssertionJudgment,
    driver: (plan, observe) =>
      recordAssertionJudgment(property, plan, observe, () =>
        plan.history === undefined
          ? runThrowingGetterHistory()
          : runHistory(plan.history),
      ),
    check: forwardAssertionJudgment,
  })
})
