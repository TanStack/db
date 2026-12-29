/**
 * This oracle owns a pooled live query's promise over a source whose first
 * load failed: it shows what the live-query Collection created for the same
 * query at the same moment shows, checked on its observer's snapshot after
 * every step. It owns `createPooledLiveQuery` and the view's recovery.
 *
 * ```ts
 * createPooledLiveQuery(query) // over a failed source → status 'error', no rows
 * publicCollection.reload()     // → its source loads again: 'ready', its rows
 * another view's reload()       // → each peer reloads its selection once the source recovers
 * ```
 *
 * Why is a pooled view more than a window on its partition? The partition
 * holds every row the source delivered, and a write the sync adapter makes
 * after its own `fail()` still reaches it, so a view that reads its group
 * shows those rows too early. R9 separates the source's reload from each
 * query's own reload. The first loads the source once for all peers. Each
 * peer keeps its own error and rows until it publishes its new selection.
 *
 * The conformance suite's controlled source accepts writes after its first
 * load fails. A successful reload marks it ready with a replacement snapshot
 * or with the rows it retained. Each peer selects `eq(team, literal)`.
 *
 * - Held view: for every peer created while its source is at `error` and not
 *   reloaded since, the view shows no rows and status `error`, whatever the
 *   source holds or shows (law 16: a live query created after its source
 *   failed shows its status with no rows; decision 13); one created while
 *   its source loaded keeps the rows it showed when the first load failed
 *   and takes no later write (decision 18: a query at `error` "no longer
 *   updates").
 * - Reloaded view: for every peer whose own Collection reloaded, or that was
 *   created after a reload loaded the source, the view shows the source rows
 *   its query selects, with status `ready`, through later writes.
 * - Pooling: each view's rows and status equal those of the live-query
 *   Collection created and reloaded with it ("Results are the same with or
 *   without pooling", live-queries guide).
 *
 * The model reads the history only: the rows the source holds, whether it
 * loaded again, which peers are held and with which rows. The driver records
 * each peer's pooled observer snapshot, the rows its granular subscriber
 * folds to, and its live-query Collection's rows, status and root `error`,
 * after each step settles and right after a view's own reload. When the
 * first view announces ready, the driver also reads its siblings before
 * they announce their recovery. A granular subscriber also reads the root
 * on notification: it must never see ready with the old error (law 17).
 * Two status listeners on each view throw before the observers run. Each
 * exception must be reported. The check compares both the pooled view and
 * the live-query Collection with the model and with each other.
 *
 * The peer comparison covers one eager source and two teams. Its first
 * run fails or reaches ready as a control. Up to three peers stay mounted
 * without a residual predicate. A successful reload goes through a peer's
 * own Collection. Only a retry can crash the source. Health covers the
 * presence of a root error before cleanup. Only status listeners throw in
 * the peer comparison. The publication histories below also stop individual
 * subscriptions and throw from row callbacks during a source reload, with
 * an optional residual predicate that excludes one row.
 */
import fc from 'fast-check'
import { vi } from 'vitest'
import { createCollection } from '../../src/collection/index.js'
import { createLiveQueryObserver } from '../../src/live-query-observer.js'
import { getPublicCollection } from '../../src/live-query-primitives.js'
import { BaseQueryBuilder, Query } from '../../src/query/builder/index.js'
import {
  and,
  createLiveQueryCollection,
  eq,
  gt,
} from '../../src/query/index.js'
import { createPooledLiveQuery } from '../../src/query/pooled-live-query.js'
import { makeControlledSource } from '../conformance/controlled-source'
import { corruptAt } from '../conformance/trace-edits'
import { oracleRuns } from '../oracle-config'
import { differs, oracleProperty, pass, violation } from '../oracle-property'
import { rethrowOracleFailure } from '../oracle-assertion-adapter'
import { withOracleCleanup } from '../utils.js'
import type { Collection } from '../../src/collection/index.js'
import type { Observation, Verdict } from '../oracle-property'

// ---------------------------------------------------------------------------
// History grammar
// ---------------------------------------------------------------------------
//
// A history names how the source starts (its first run fails at once, or it
// loads and a `fail` step fails it later), the teams of the peers, how many
// mount at once, and the steps: a write (insert, update or delete), the
// failure, a peer mounted later, a reload of a peer's own Collection
// (`reload-write` also inserts a row from a listener of the view's `ready`,
// and `reload-delete` deletes the first row the peer selects from one),
// or a cleanup of the source with its dependents. Two terminal controls
// distinguish recovery from ordinary readiness and from a failed source
// crashing during a retry. Only a successful reload releases held rows.
// `resolve` drops a failure of a source that is not loading, a mount of a
// mounted peer, a reload of an unmounted peer or while the source still
// loads, and a `reload-write` of a peer that is not held.

const TEAMS = [`a`, `b`] as const
type Team = (typeof TEAMS)[number]
type Step =
  | { kind: `insert`; team: Team }
  | { kind: `update`; at: number; team: Team }
  | { kind: `delete`; at: number }
  | { kind: `fail` }
  | { kind: `mount`; peer: number }
  | { kind: `reload`; peer: number }
  | { kind: `reload-write`; peer: number }
  | { kind: `reload-delete`; peer: number }
  | { kind: `ready` }
  | { kind: `crash` }
  | { kind: `cleanup` }
type FailureHistory = {
  start: `fails` | `loading`
  snapshotOnReload: boolean
  peers: Array<Team>
  mounted: number
  steps: Array<Step>
}

const MAX_PEERS = 3
const team = fc.constantFrom(...TEAMS)
const peer = fc.nat({ max: MAX_PEERS - 1 })
const failureHistory: fc.Arbitrary<FailureHistory> = fc.record({
  start: fc.constantFrom(`fails` as const, `loading` as const),
  snapshotOnReload: fc.boolean(),
  peers: fc.array(team, { minLength: 1, maxLength: MAX_PEERS }),
  mounted: fc.nat({ max: MAX_PEERS }),
  steps: fc.array(
    fc.oneof(
      fc.record({ kind: fc.constant(`insert` as const), team }),
      fc.record({
        kind: fc.constant(`update` as const),
        at: fc.nat({ max: 3 }),
        team,
      }),
      fc.record({
        kind: fc.constant(`delete` as const),
        at: fc.nat({ max: 3 }),
      }),
      fc.record({ kind: fc.constant(`fail` as const) }),
      fc.record({ kind: fc.constant(`mount` as const), peer }),
      fc.record({ kind: fc.constant(`reload` as const), peer }),
      fc.record({ kind: fc.constant(`reload-write` as const), peer }),
      fc.record({ kind: fc.constant(`reload-delete` as const), peer }),
      fc.record({ kind: fc.constant(`ready` as const) }),
      fc.record({ kind: fc.constant(`crash` as const) }),
      fc.record({ kind: fc.constant(`cleanup` as const) }),
    ),
    { maxLength: 8 },
  ),
})

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------
//
// - Every write applies to the source, including one after its run's
//   `fail()` (decision 17).
// - A peer held at a failure keeps the rows it showed then: none for one
//   created while the source has not loaded again, its selection at the
//   failure for one created while the source loaded. It takes no later write
//   until its own reload. The source's recovery starts that reload for all
//   peers (R9, F1 b). By settlement every peer has its selection (decisions
//   13 and 18). A crash instead preserves the held rows and ends the query
//   (law 16). A successful first load owes its selection immediately.
// - A held peer shows `error`, with its own failure as its root `error`; any
//   other shows `loading` while the source loads and `ready` after, with no
//   root `error` and the rows whose team is its literal.
// - A write a `ready` listener makes during a reload applies once, after the
//   reload; a cleanup with dependents ends every peer `cleaned-up` with no
//   rows, as it ends its live query. A granular subscriber receives each
//   change once and folds to the rows the peer shows; a cleanup sends it no
//   deletes, so it still folds to the rows the peer showed before.

type Row = { id: string; team: Team }
type PlanStep =
  | { kind: `insert` | `update` | `delete`; row: Row }
  | { kind: `fail` }
  | { kind: `mount`; peer: number }
  | { kind: `reload`; peer: number }
  | { kind: `reload-write` | `reload-delete`; peer: number; row: Row }
  | { kind: `ready` }
  | { kind: `crash` }
  | { kind: `cleanup` }
type FailurePlan = {
  history: FailureHistory
  mounted: Array<number>
  steps: Array<PlanStep>
}
type PeerOwed = {
  peer: number
  status: string
  rows: Array<string>
  granular: Array<string>
  /** Whether the root shows an `error`; null where it is not judged. */
  rootError: boolean | null
}
type FailureState =
  | `view created before its source failed`
  | `view at error keeps its rows through a write`
  | `view created over a failed source`
  | `held view takes no write`
  | `view reloaded after its source failed`
  | `held view beside a reloaded one`
  | `peer recovers a different selection`
  | `ready without a failure`
  | `retry crashes with a held view`
  | `held row retained without a snapshot`
  | `view created after a reload`
  | `held row deleted, then reloaded`
  | `write in a reload's ready notification`
  | `delete in a reload's ready notification`
  | `cleanup ends a view that holds rows`
const states: ReadonlyArray<FailureState> = [
  `view created before its source failed`,
  `view at error keeps its rows through a write`,
  `view created over a failed source`,
  `held view takes no write`,
  `view reloaded after its source failed`,
  `held view beside a reloaded one`,
  `peer recovers a different selection`,
  `ready without a failure`,
  `retry crashes with a held view`,
  `held row retained without a snapshot`,
  `view created after a reload`,
  `held row deleted, then reloaded`,
  `write in a reload's ready notification`,
  `delete in a reload's ready notification`,
  `cleanup ends a view that holds rows`,
]
type FailureExpected = {
  checkpoints: Array<{ checkpoint: string; peers: Array<PeerOwed> }>
  reached: Set<FailureState>
}

const rowValue = (row: Row) => JSON.stringify({ id: row.id, team: row.team })

function replay(history: FailureHistory): {
  plan: FailurePlan
  expected: FailureExpected
} {
  const reached = new Set<FailureState>()
  let rows: Array<Row> = []
  let next = 0
  let phase: `loading` | `error` | `ready` | `crashed` | `cleaned-up` =
    history.start === `fails` ? `error` : `loading`
  // Each mounted peer's held rows, or undefined while it follows the source.
  const held = new Map<number, Array<string> | undefined>()
  // Rows a held peer held that the source deleted, until it reloads.
  const deletedWhileHeld = new Map<number, boolean>()
  // The rows each peer's granular subscriber folds to after a cleanup.
  const folded = new Map<number, Array<string>>()
  const selection = (index: number) =>
    rows
      .filter((row) => row.team === history.peers[index])
      .map(rowValue)
      .sort()
  const shown = (index: number) => held.get(index) ?? selection(index)
  const mount = (index: number) => {
    held.set(index, phase === `error` ? [] : undefined)
    reached.add(
      phase === `error`
        ? `view created over a failed source`
        : phase === `loading`
          ? `view created before its source failed`
          : `view created after a reload`,
    )
  }
  const mounted = [...history.peers.keys()].slice(0, history.mounted)
  mounted.forEach(mount)
  const owed = (checkpoint: string) => ({
    checkpoint,
    peers: [...held.entries()].map(([index, rowsHeld]): PeerOwed => {
      if (phase === `cleaned-up`)
        return {
          peer: index,
          status: `cleaned-up`,
          rows: [],
          granular: folded.get(index)!,
          rootError: null,
        }
      return {
        peer: index,
        status:
          phase === `crashed`
            ? `crashed`
            : rowsHeld !== undefined
              ? `error`
              : phase === `loading`
                ? `loading`
                : `ready`,
        rows: shown(index),
        granular: shown(index),
        rootError: rowsHeld !== undefined,
      }
    }),
  })
  const checkpoints = [owed(`mount`)]
  const steps: Array<PlanStep> = []
  const reload = (caller: number) => {
    if (phase === `error`) {
      if (held.size > 1) checkpoints.push(owed(`step ${steps.length} held`))
      reached.add(`view reloaded after its source failed`)
      for (const index of held.keys()) {
        const selected = new Set(selection(index))
        if (
          !history.snapshotOnReload &&
          held.get(index)?.some((row) => selected.has(row))
        )
          reached.add(`held row retained without a snapshot`)
        if (deletedWhileHeld.has(index))
          reached.add(`held row deleted, then reloaded`)
        if (history.peers[index] !== history.peers[caller] && selected.size > 0)
          reached.add(`peer recovers a different selection`)
        held.set(index, undefined)
      }
      deletedWhileHeld.clear()
      phase = `ready`
    }
  }
  for (const raw of history.steps) {
    if (phase === `cleaned-up`) break
    let planned: PlanStep | undefined
    let pooledRead = false
    if (raw.kind === `insert`) {
      const row = { id: `r${next++}`, team: raw.team }
      rows = [...rows, row]
      planned = { kind: `insert`, row }
    } else if (raw.kind === `update` || raw.kind === `delete`) {
      const target = rows[raw.at]
      if (target) {
        if (raw.kind === `delete`) {
          rows = rows.filter((row) => row.id !== target.id)
          for (const [index, rowsHeld] of held)
            if (rowsHeld?.includes(rowValue(target)))
              deletedWhileHeld.set(index, true)
          planned = { kind: `delete`, row: target }
        } else {
          const row = { id: target.id, team: raw.team }
          rows = rows.map((existing) =>
            existing.id === row.id ? row : existing,
          )
          planned = { kind: `update`, row }
        }
      }
    } else if (raw.kind === `ready`) {
      if (phase === `loading` && held.size) {
        reached.add(`ready without a failure`)
        phase = `ready`
        planned = raw
      }
    } else if (raw.kind === `crash`) {
      if (phase === `error` && held.size) {
        reached.add(`retry crashes with a held view`)
        phase = `crashed`
        planned = raw
      }
    } else if (raw.kind === `fail`) {
      if (phase === `loading`) {
        phase = `error`
        for (const index of held.keys()) held.set(index, selection(index))
        planned = raw
      }
    } else if (raw.kind === `mount`) {
      if (raw.peer < history.peers.length && !held.has(raw.peer)) {
        mount(raw.peer)
        planned = raw
      }
    } else if (raw.kind === `cleanup`) {
      for (const index of held.keys()) {
        folded.set(index, shown(index))
        if ((held.get(index)?.length ?? 0) > 0)
          reached.add(`cleanup ends a view that holds rows`)
      }
      phase = `cleaned-up`
      planned = raw
    } else if (held.has(raw.peer) && phase !== `loading`) {
      if (raw.kind === `reload`) {
        reload(raw.peer)
        planned = raw
        pooledRead = true
      } else if (held.get(raw.peer) !== undefined) {
        const selected = rows.find(
          (row) => row.team === history.peers[raw.peer],
        )
        if (raw.kind === `reload-write`) {
          reload(raw.peer)
          reached.add(`write in a reload's ready notification`)
          const row = { id: `r${next++}`, team: history.peers[raw.peer]! }
          rows = [...rows, row]
          planned = { kind: `reload-write`, peer: raw.peer, row }
          pooledRead = true
        } else if (selected) {
          // The delete reaches the view after the reload's own changes,
          // which insert that row.
          reload(raw.peer)
          reached.add(`delete in a reload's ready notification`)
          rows = rows.filter((row) => row.id !== selected.id)
          planned = { kind: `reload-delete`, peer: raw.peer, row: selected }
          pooledRead = true
        }
      }
    }
    if (!planned) continue
    const values = [...held.values()].map((value) => value !== undefined)
    if (
      (planned.kind === `insert` ||
        planned.kind === `update` ||
        planned.kind === `delete`) &&
      values.some(Boolean)
    ) {
      reached.add(`held view takes no write`)
      if ([...held.values()].some((value) => value && value.length > 0))
        reached.add(`view at error keeps its rows through a write`)
    }
    // Read the caller immediately, then every peer and its reference after
    // scheduled work settles. An explicit reference retry could hide a peer
    // that did not recover automatically.
    if (pooledRead) {
      const index = (planned as { peer: number }).peer
      checkpoints.push({
        checkpoint: `step ${steps.length} pooled`,
        peers: owed(``).peers.filter((entry) => entry.peer === index),
      })
      checkpoints.push(owed(`step ${steps.length} automatic`))
    }
    checkpoints.push(owed(`step ${steps.length}`))
    steps.push(planned)
    if (planned.kind === `ready` || planned.kind === `crash`) break
  }
  return {
    plan: { history, mounted, steps },
    expected: { checkpoints, reached },
  }
}

// ---------------------------------------------------------------------------
// Production driver
// ---------------------------------------------------------------------------
//
// Each peer gets a pooled view and the live-query Collection for its query,
// both created at once. On each, an app status listener that throws
// subscribes first: a live-query Collection's emitter gives every listener
// its own call and reports a throw as uncaught, and the driver swallows and
// counts those reports. The view is observed in wholesale mode, as the
// adapters observe it, and by a granular subscriber that folds its changes
// and records each one that contradicts what it holds. A reload calls the
// view's public Collection's `reload()`, reads the view, waits for all peers
// and references, then retries the live-query Collection. Each checkpoint records,
// as sorted row values, the view's snapshot and folded rows, the live-query
// Collection's rows and status, and whether each root shows an `error`.

type Side = { status: unknown; rows: Array<string>; rootError: boolean }
type HeldRead = {
  first: number
  siblings: Array<Side & { peer: number }>
}
type Seen = {
  peer: number
  pooled: Side
  granular: { rows: Array<string>; violations: Array<string> }
  unpooled: Side
}
const seenRows = (rows: Iterable<unknown>) =>
  [...rows]
    .map((row) => {
      const { id, team: rowTeam } = row as Row
      return JSON.stringify({ id, team: rowTeam })
    })
    .sort()
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
// Controlled runs finish in microtasks. A pending receipt after that turn
// fails the history while the driver can still release its listeners.
async function settledReload(receipt: Promise<unknown>): Promise<void> {
  const settled = await Promise.race([receipt.then(() => true), settle()])
  if (!settled) throw new Error(`reload did not settle`)
}
let serial = 0

function throwingStatusListener(pending: Set<unknown>) {
  return () => {
    const error = new Error(`app status listener threw`)
    pending.add(error)
    throw error
  }
}

// Match each listener's exception to its own uncaught report. Observing
// just the first throw would miss a dispatcher that drops the others.
function swallowAppListenerErrors(pending: Set<unknown>): () => void {
  const original = globalThis.queueMicrotask
  globalThis.queueMicrotask = (callback) =>
    original(() => {
      try {
        callback()
      } catch (error) {
        if (!pending.delete(error)) throw error
      }
    })
  return () => {
    globalThis.queueMicrotask = original
  }
}

async function runFailure(
  plan: FailurePlan,
  observe: (checkpoint: string, value: unknown) => void,
): Promise<void> {
  const pending = new Set<unknown>()
  const restore = swallowAppListenerErrors(pending)
  const source = makeControlledSource<Row>(
    createCollection,
    `pooled-failure-${serial++}`,
    {
      rows: [],
      start: plan.history.start,
      syncMode: `eager`,
      snapshotOnReload: plan.history.snapshotOnReload,
    },
  )
  type Peer = {
    view: NonNullable<ReturnType<typeof createPooledLiveQuery>>
    reference: ReturnType<typeof createLiveQueryCollection>
    observer: ReturnType<typeof createLiveQueryObserver<any, any>>
    granular: ReturnType<typeof createLiveQueryObserver<any, any>>
    folded: Map<string | number, Row>
    violations: Array<string>
    pendingReady: Set<string>
  }
  const peers = new Map<number, Peer>()
  const subscriptions: Array<{ unsubscribe: () => void }> = []
  await withOracleCleanup(async () => {
    let reloading = false
    let firstReady: ((peer: number) => void) | undefined
    const query = (literal: Team) => (q: any) =>
      q
        .from({ r: source.collection })
        .where(({ r }: any) => eq(r.team, literal))
    const mount = (index: number) => {
      const literal = plan.history.peers[index]!
      const view = createPooledLiveQuery(query(literal)(new Query()))!
      for (let listener = 0; listener < 2; listener++)
        view.on(`status:change`, throwingStatusListener(pending))
      const observer = createLiveQueryObserver(view, {
        mode: `wholesale`,
      })
      observer.subscribe(() => {})
      const granular = createLiveQueryObserver<Row, string | number>(view)
      const entry: Peer = {
        view,
        reference: createLiveQueryCollection({
          query: query(literal),
          startSync: true,
        }),
        observer,
        granular,
        folded: new Map(),
        violations: [],
        pendingReady: new Set(),
      }
      granular.subscribe((changes) => {
        const snapshot = granular.getSnapshot()
        if (snapshot.status === `ready` && snapshot.health?.error != null)
          entry.violations.push(`ready with a root error`)
        // A consumer must be able to apply each delta once to the rows it
        // has, even when a ready listener writes during reconciliation.
        for (const { type, key, value, previousValue } of changes ?? []) {
          const held = entry.folded.get(key)
          if (type === `insert` ? held : !held)
            entry.violations.push(`${type} ${String(key)}`)
          if (type === `delete`) {
            if (!held || rowValue(value) !== rowValue(held))
              entry.violations.push(`wrong deletion for ${String(key)}`)
            entry.folded.delete(key)
          } else {
            if (
              held &&
              (type !== `update` ||
                !previousValue ||
                rowValue(previousValue) !== rowValue(held) ||
                held === value)
            )
              entry.violations.push(`invalid update for ${String(key)}`)
            entry.folded.set(key, value)
          }
        }
      })
      entry.reference.on(`status:change`, throwingStatusListener(pending))
      entry.reference.subscribeChanges(() => {})
      peers.set(index, entry)
      // No ordering, metadata or layout-only changes in this grammar.
      // An unchanged result needs only the status notification.
      subscriptions.push(
        view.subscribeChanges((changes) => {
          if (changes.length === 0)
            entry.violations.push(`empty reconciliation`)
        }),
      )
      // A status transition publishes both the status-specific event
      // and the current health tree (architecture, law 17).
      const offReady = view.on(`status:ready`, (event) => {
        entry.pendingReady.delete(event.type)
      })
      subscriptions.push({ unsubscribe: () => offReady() })
      view.on(`health:change`, () => {
        if (view.status === `ready`) entry.pendingReady.delete(`health`)
        if (view.status === `cleaned-up`)
          entry.violations.push(`health after cleanup`)
      })
      // A detached listener must not see the recovery or later cleanup.
      const off = view.on(`status:change`, () =>
        entry.violations.push(`status after unsubscribe`),
      )
      off()
      view.on(`status:change`, (event) => {
        if (
          event.status !== view.status ||
          !(`previousStatus` in event) ||
          !(`type` in event) ||
          !(`collection` in event)
        )
          entry.violations.push(`incomplete status event`)
        if (event.status !== `ready`) return
        entry.pendingReady.add(`status:ready`)
        entry.pendingReady.add(`health`)
        if (!reloading) return
        if (event.previousStatus !== `error` || event.collection !== view)
          entry.violations.push(`invalid recovery event`)
        firstReady?.(index)
      })
    }
    const side = (
      status: unknown,
      rows: Iterable<unknown>,
      health: { error?: unknown } | undefined,
    ): Side => ({
      status,
      rows: seenRows(rows),
      rootError: health?.error != null,
    })
    const seen = (index: number, entry: Peer): Seen => {
      const snapshot = entry.observer.getSnapshot()
      if (entry.pendingReady.size)
        entry.violations.push(`incomplete readiness notification`)
      return {
        peer: index,
        pooled: side(
          snapshot.status,
          snapshot.data as Array<unknown>,
          snapshot.health as { error?: unknown } | undefined,
        ),
        granular: {
          rows: seenRows(entry.folded.values()),
          violations: [...entry.violations],
        },
        unpooled: side(
          entry.reference.status,
          entry.reference.toArray,
          entry.reference.health as { error?: unknown } | undefined,
        ),
      }
    }
    const record = async (checkpoint: string) => {
      await settle()
      if (pending.size)
        observe(`production error`, {
          message: `lost a status listener's exception`,
        })
      observe(
        checkpoint,
        [...peers.entries()].map(([index, entry]) => seen(index, entry)),
      )
    }
    plan.mounted.forEach(mount)
    await record(`mount`)
    for (const [index, step] of plan.steps.entries()) {
      if (step.kind === `fail`) source.fail(new Error(`first load failed`))
      else if (step.kind === `ready`) source.markReady()
      else if (step.kind === `crash`)
        await settledReload(source.crash(new Error(`reload crashed`)))
      else if (step.kind === `mount`) mount(step.peer)
      else if (step.kind === `cleanup`)
        await source.collection.cleanup({ dependents: true })
      else if (
        step.kind === `reload` ||
        step.kind === `reload-write` ||
        step.kind === `reload-delete`
      ) {
        const entry = peers.get(step.peer)!
        // Any peer may publish first. Read the other views directly so a
        // cached snapshot cannot hide a missing root error after the source
        // cleared its own. The settled comparison still judges every peer.
        reloading = true
        firstReady = (first) => {
          firstReady = undefined
          // A subscriber starting in ready already receives the recovered
          // rows as its initial state. No key may be inserted twice.
          const current = peers.get(first)!
          const keys = new Set<string | number>()
          subscriptions.push(
            current.view.subscribeChanges(
              (changes) => {
                for (const { type, key } of changes) {
                  if (type === `insert` && keys.has(key))
                    current.violations.push(
                      `duplicate initial row ${String(key)}`,
                    )
                  if (type === `delete`) keys.delete(key)
                  else keys.add(key)
                }
              },
              { includeInitialState: true },
            ),
          )
          observe(`step ${index} held`, {
            first,
            siblings: [...peers].flatMap(([peerIndex, other]) => {
              if (first === peerIndex) return []
              const view = other.view
              return [
                {
                  peer: peerIndex,
                  ...side(
                    view.status,
                    Array.from(view.entries(), ([, row]) => row),
                    view.health,
                  ),
                },
              ]
            }),
          })
        }
        let written = false
        const off = entry.view.on(`status:change`, ({ status }) => {
          if (written || status !== `ready` || step.kind === `reload`) return
          written = true
          if (step.kind === `reload-write`) source.insert(step.row)
          else source.remove(step.row)
        })
        // Take the caller's read in the receipt's first continuation,
        // before waiting for any other scheduled recovery work.
        await settledReload(
          getPublicCollection(entry.view)
            .reload()
            .then(() => {
              firstReady = undefined
              reloading = false
              off()
              observe(`step ${index} pooled`, [seen(step.peer, entry)])
            }),
        )
        await record(`step ${index} automatic`)
        await settledReload(entry.reference.reload())
      } else if (step.kind === `insert`) source.insert(step.row)
      else if (step.kind === `update`) source.update(step.row)
      else source.remove(step.row)
      await record(`step ${index}`)
    }
  }, [
    () => subscriptions.forEach((subscription) => subscription.unsubscribe()),
    () =>
      peers.forEach(({ observer, granular }) => {
        observer.dispose()
        granular.dispose()
      }),
    () => source.collection.cleanup({ dependents: true }),
    restore,
  ]).catch((error: unknown) => {
    rethrowOracleFailure(error)
    observe(`production error`, { message: String(error) })
  })
}

// ---------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------
//
// At each checkpoint the live-query Collection and the pooled view must each
// show the model's status, rows and root `error`, the view the same as the
// Collection, and the view's granular subscriber the model's folded rows with
// no contradicting change. The read right after a view's own reload judges
// the view alone.

function checkFailure(
  _plan: FailurePlan,
  trace: ReadonlyArray<Observation>,
  expected: FailureExpected,
): Verdict {
  const law = `pooled view over a failed source`
  const thrown = trace.find((entry) => entry.checkpoint === `production error`)
  if (thrown)
    return violation(
      `production error`,
      `production threw: ${JSON.stringify(thrown.value)}`,
      law,
    )
  for (const { checkpoint, peers } of expected.checkpoints) {
    const value = trace.find((entry) => entry.checkpoint === checkpoint)?.value
    if (checkpoint.endsWith(` held`)) {
      const read = value as HeldRead | undefined
      if (!read || !peers.some((entry) => entry.peer === read.first))
        return violation(checkpoint, `no mounted view announced ready`, law)
      const wrong = differs(
        checkpoint,
        law,
        read.siblings,
        peers.flatMap(({ peer: index, status, rows, rootError }) =>
          index === read.first
            ? []
            : [{ peer: index, status, rows, rootError }],
        ),
        `a pending peer lost its own failure or its held rows`,
      )
      if (wrong) return wrong
      continue
    }
    const seen = value as Array<Seen> | undefined
    if (!seen)
      return violation(
        checkpoint,
        `the driver recorded no "${checkpoint}"`,
        law,
      )
    const viewOnly = checkpoint.endsWith(` pooled`)
    for (const owed of peers) {
      const peerSeen = seen.find((entry) => entry.peer === owed.peer)
      const judged = (side: Side | undefined) =>
        side && {
          status: side.status,
          rows: side.rows,
          ...(owed.rootError !== null && { rootError: side.rootError }),
        }
      const model = {
        status: owed.status,
        rows: owed.rows,
        ...(owed.rootError !== null && { rootError: owed.rootError }),
      }
      const wrong =
        (viewOnly
          ? undefined
          : differs(
              checkpoint,
              law,
              judged(peerSeen?.unpooled),
              model,
              `peer ${owed.peer}'s live-query Collection does not show the status, rows and root error its query owes`,
            )) ??
        differs(
          checkpoint,
          law,
          judged(peerSeen?.pooled),
          model,
          `peer ${owed.peer}'s pooled view does not show the status, rows and root error its query owes`,
        ) ??
        differs(
          checkpoint,
          law,
          peerSeen?.granular,
          { rows: owed.granular, violations: [] },
          `peer ${owed.peer}'s granular subscriber does not fold to the rows the view shows, once each`,
        ) ??
        (viewOnly
          ? undefined
          : differs(
              checkpoint,
              law,
              judged(peerSeen?.pooled),
              judged(peerSeen?.unpooled),
              `peer ${owed.peer}'s pooled view differs from its live-query Collection`,
            ))
      if (wrong) return wrong
    }
  }
  return pass
}

// ---------------------------------------------------------------------------
// Histories, calibrations and registration
// ---------------------------------------------------------------------------

const HELD = `a view created over a failed source takes a write`
const RELOADED = `one of two views reloads after its source failed`
const DIFFERENT = `one reload recovers two different teams`
const LATE = `a view created after another view's reload`
const FROZEN = `views created while loading keep their rows through a failure`
const DELETE_HELD = `a row a view holds is deleted, then the view reloads`
const WRITE_ON_READY = `a ready listener writes during a reload`
const DELETE_ON_READY = `a ready listener deletes a row the reload brings in`
const CLEANUP_HELD = `a cleanup ends a view that holds rows`

const editPeer =
  (index: number, edit: (seen: Seen[`pooled`]) => Seen[`pooled`]) =>
  (value: Array<Seen>) =>
    value.map((entry) =>
      entry.peer === index ? { ...entry, pooled: edit(entry.pooled) } : entry,
    )

oracleProperty({
  id: `pooled-live-query.failure`,
  owns: [
    `src/query/pooled-live-query.ts#createPooledLiveQuery`,
    `src/query/pooled-live-query.ts#PooledLiveQuery.recover`,
    `src/query/pooled-live-query.ts#PooledLiveQuery.on`,
    `src/query/pooled-live-query.ts#PooledLiveQuery.subscribeChanges`,
  ],
  law: {
    statement: `For every history over an eager source whose first load fails, a pooled view created while its source has not loaded again shows status error and no rows until its own Collection reloads, and one created while the source loaded keeps the rows it showed at the failure and takes no later write until then; a view reloaded, or created after a reload, shows status ready and the source rows its query selects through later writes; and at every checkpoint each view shows the same status and rows as the live-query Collection created and reloaded with it.`,
    authority: `packages/db/src/query/live/ARCHITECTURE.md laws 16 and 17, docs/guides/error-handling.md (Reloading), error-surface/RULES.md R9 and readout.md F1 (b) (each query reloads when its sources recover), docs/guides/live-queries.md, pooling ("Results are the same with or without pooling."). Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-15: a pooled view created over a failed source holds no rows only until its source loads again through a reload (decision 13), and a sync run's writes after its own fail() apply before readiness too (decision 17), and a live query at error, pooled or not, keeps the rows it held and takes no later write (decision 18).`,
    limits: `One eager source of up to four rows on two teams whose first run fails or reaches ready as a control; up to three peers; no unmount or residual conjunct; a successful reload through a peer's own Collection, a crash only on a retry of the failed source; health is judged only by whether each root shows an error, not at a cleanup; a throwing app listener only on status changes, not on row changes.`,
  },
  histories: {
    arbitrary: failureHistory,
    states,
    runs: 40,
    fixedSeeds: [2541],
    fixed: [
      {
        name: `a retry with no replacement snapshot`,
        history: {
          snapshotOnReload: false,
          start: `fails`,
          peers: [`a`],
          mounted: 1,
          steps: [{ kind: `reload`, peer: 0 }],
        },
      },
      {
        name: `a ready listener writes while the first row arrives`,
        history: {
          snapshotOnReload: true,
          start: `fails`,
          peers: [`a`],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` },
            { kind: `reload-write`, peer: 0 },
          ],
        },
      },
      {
        name: `a single retry with two empty views`,
        history: {
          snapshotOnReload: true,
          start: `fails`,
          peers: [`a`, `a`],
          mounted: 2,
          steps: [{ kind: `reload`, peer: 0 }],
        },
      },
    ],
    constructed: [
      {
        name: `initial readiness does not freeze a view`,
        enters: [`ready without a failure`],
        build: (generated): FailureHistory => ({
          ...generated,
          start: `loading`,
          mounted: 1,
          steps: [
            { kind: `insert`, team: generated.peers[0]! },
            { kind: `ready` },
          ],
        }),
      },
      {
        name: `a crash cannot release a held view`,
        enters: [`retry crashes with a held view`],
        build: (generated): FailureHistory => ({
          ...generated,
          start: `fails`,
          mounted: 1,
          steps: [
            { kind: `insert`, team: generated.peers[0]! },
            { kind: `crash` },
          ],
        }),
      },
      {
        name: `reload keeps the current rows without rewriting them`,
        enters: [`held row retained without a snapshot`],
        build: (generated): FailureHistory => ({
          ...generated,
          start: `loading`,
          mounted: 1,
          snapshotOnReload: false,
          steps: [
            { kind: `insert`, team: generated.peers[0]! },
            { kind: `fail` },
            { kind: `reload`, peer: 0 },
            ...generated.steps.slice(0, 5),
          ],
        }),
      },
      {
        name: DIFFERENT,
        enters: [`peer recovers a different selection`],
        build: (generated): FailureHistory => ({
          snapshotOnReload: generated.snapshotOnReload,
          start: `fails`,
          peers: [`a`, `b`, ...generated.peers.slice(2)],
          mounted: 2,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `insert`, team: `b` } as Step,
            { kind: `reload`, peer: generated.mounted % 2 } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: DELETE_HELD,
        enters: [`held row deleted, then reloaded`],
        build: (generated): FailureHistory => ({
          snapshotOnReload: generated.snapshotOnReload,
          start: `loading`,
          peers: [`a`, `a`, ...generated.peers.slice(2)],
          mounted: 2,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `fail` } as Step,
            { kind: `delete`, at: 0 } as Step,
            { kind: `reload`, peer: 0 } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: WRITE_ON_READY,
        enters: [`write in a reload's ready notification`],
        build: (generated): FailureHistory => ({
          snapshotOnReload: generated.snapshotOnReload,
          start: `fails`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `reload-write`, peer: 0 } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: DELETE_ON_READY,
        enters: [`delete in a reload's ready notification`],
        build: (generated): FailureHistory => ({
          snapshotOnReload: generated.snapshotOnReload,
          start: `fails`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `reload-delete`, peer: 0 } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: CLEANUP_HELD,
        enters: [`cleanup ends a view that holds rows`],
        build: (generated): FailureHistory => ({
          snapshotOnReload: generated.snapshotOnReload,
          start: `loading`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `fail` } as Step,
            { kind: `cleanup` } as Step,
          ],
        }),
      },
      {
        name: FROZEN,
        enters: [
          `view created before its source failed`,
          `view at error keeps its rows through a write`,
          `view reloaded after its source failed`,
        ],
        build: (generated): FailureHistory => ({
          snapshotOnReload: generated.snapshotOnReload,
          start: `loading`,
          peers: [`a`, `a`, ...generated.peers.slice(2)],
          mounted: 2,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `fail` } as Step,
            { kind: `insert`, team: `a` } as Step,
            { kind: `reload`, peer: 0 } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: HELD,
        enters: [
          `view created over a failed source`,
          `held view takes no write`,
        ],
        build: (generated): FailureHistory => ({
          snapshotOnReload: generated.snapshotOnReload,
          start: `fails`,
          peers: [`a`, ...generated.peers.slice(1)],
          mounted: 1,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: RELOADED,
        enters: [
          `view reloaded after its source failed`,
          `held view beside a reloaded one`,
        ],
        build: (generated): FailureHistory => ({
          snapshotOnReload: generated.snapshotOnReload,
          start: `fails`,
          peers: [`a`, `a`, ...generated.peers.slice(2)],
          mounted: 2,
          steps: [
            { kind: `insert`, team: `a` } as Step,
            { kind: `reload`, peer: 0 } as Step,
            { kind: `insert`, team: `a` } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
      {
        name: LATE,
        enters: [`view created after a reload`],
        build: (generated): FailureHistory => ({
          snapshotOnReload: generated.snapshotOnReload,
          start: `fails`,
          peers: [`a`, `b`, ...generated.peers.slice(2)],
          mounted: 1,
          steps: [
            { kind: `reload`, peer: 0 } as Step,
            { kind: `mount`, peer: 1 } as Step,
            { kind: `insert`, team: `b` } as Step,
            ...generated.steps,
          ].slice(0, 8),
        }),
      },
    ],
  },
  resolve: (history: FailureHistory) => replay(history).plan,
  model: (plan: FailurePlan) => replay(plan.history).expected,
  reached: (_plan, trace, expected) => {
    const found = new Set(expected.reached)
    if (
      trace.some(
        ({ checkpoint, value }) =>
          checkpoint.endsWith(` held`) &&
          (value as HeldRead).siblings.some(
            (sibling) => sibling.status === `error`,
          ),
      )
    )
      found.add(`held view beside a reloaded one`)
    return found
  },
  driver: runFailure,
  check: checkFailure,
  calibrations: [
    {
      name: `a view at error takes a write`,
      law: `pooled view over a failed source`,
      history: { constructed: FROZEN },
      corrupt: corruptAt<Array<Seen>>(
        `step 2`,
        editPeer(1, (pooled) => ({
          ...pooled,
          rows: [
            JSON.stringify({ id: `r0`, team: `a` }),
            JSON.stringify({ id: `r1`, team: `a` }),
          ],
        })),
      ),
    },
    {
      name: `a held view shows the rows its partition received`,
      law: `pooled view over a failed source`,
      history: { constructed: HELD },
      corrupt: corruptAt<Array<Seen>>(
        `step 0`,
        editPeer(0, (pooled) => ({
          ...pooled,
          rows: [JSON.stringify({ id: `r0`, team: `a` })],
        })),
      ),
    },
    {
      name: `a reloaded view stays empty`,
      law: `pooled view over a failed source`,
      history: { constructed: RELOADED },
      corrupt: corruptAt<Array<Seen>>(
        `step 1`,
        editPeer(0, (pooled) => ({ ...pooled, rows: [] })),
      ),
    },
    {
      name: `a held view follows the source's status before its own recovery`,
      law: `pooled view over a failed source`,
      history: { constructed: RELOADED },
      corrupt: corruptAt<HeldRead>(`step 1 held`, (read) => ({
        ...read,
        siblings: read.siblings.map((sibling) => ({
          ...sibling,
          status: `ready`,
        })),
      })),
    },
    {
      name: `a reference recovers only after its explicit retry`,
      law: `pooled view over a failed source`,
      history: { constructed: RELOADED },
      corrupt: corruptAt<Array<Seen>>(`step 1 automatic`, (entries) =>
        entries.map((entry) => ({
          ...entry,
          unpooled: { ...entry.unpooled, status: `error` },
        })),
      ),
    },
    {
      name: `a peer stays failed after the source recovered`,
      law: `pooled view over a failed source`,
      history: { constructed: RELOADED },
      corrupt: corruptAt<Array<Seen>>(
        `step 1`,
        editPeer(1, (pooled) => ({
          ...pooled,
          status: `error`,
          rootError: true,
          rows: [],
        })),
      ),
    },
  ],
  timeout: oracleRuns(60_000),
})

// Recovery publication
//
// For each live registration the catch-up precedes the writes from ready
// and from row callbacks. A callback can throw without interrupting any
// other registration, even on the same view. Unsubscribe retires just that
// registration. Ending the view retires every outstanding delivery.
// Decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-16 and 17,
// https://github.com/TanStack/db/pull/2607 (change subscribers, rounds 5-7).
//
// Generate one missed insert, a write in ready and optionally a write from
// its delivery. Retire a registration or the whole view on either side of
// the ready write. Multiple registrations use the same function so removing
// one and adding it back cannot be mistaken for continuous ownership.
const stops = [`none`, `unsubscribe`, `replace`, `view`, `source`] as const
const publication = fc.record({
  stop: fc.constantFrom(...stops),
  filtered: fc.boolean(),
  beforeWrite: fc.boolean(),
  copies: fc.integer({ min: 1, max: 3 }),
  nested: fc.boolean(),
  throws: fc.boolean(),
  team,
  snapshotOnReload: fc.boolean(),
})
type Publication = typeof publication extends fc.Arbitrary<infer T> ? T : never
const publicationLaw = `recovery delivery`
const once: Publication = {
  stop: `none`,
  filtered: false,
  beforeWrite: false,
  copies: 1,
  nested: false,
  throws: false,
  team: `a`,
  snapshotOnReload: false,
}

// Derive each stream from the insert order and the registrations alive at
// both the write and delivery. A replacement has no initial read. It gets
// only writes made after its start, including any nested write.
function owedPublication(h: Publication) {
  const ended = h.stop === `view` || h.stop === `source`
  const writes = ended ? [] : [`held`, `ready`, ...(h.nested ? [`nested`] : [])]
  const survivors =
    h.copies - Number(h.stop === `unsubscribe` || h.stop === `replace`)
  return {
    status: ended ? `cleaned-up` : `ready`,
    // The public Collection stays subscribed while any listener remains.
    // Read it before subscribing, with one listener left, after the last
    // one leaves, then on a fresh subscription (pooled GC contract).
    observed: h.stop === `unsubscribe` ? [false, true, false, true] : [],
    // A failed initial read leaves no subscription. Only the successful
    // replacement sees the deletion, reinsertion and second deletion.
    // Both the starting set and subsequent inserts seed a filtered reader.
    restart:
      h.stop === `unsubscribe`
        ? [
            `setup threw`,
            `released`,
            `delete held`,
            `insert held`,
            `delete held`,
          ]
        : [],
    writes,
    others: writes.flatMap((id) => {
      const replacement =
        h.stop === `replace` &&
        (id === `nested` || (id === `ready` && h.beforeWrite))
      return Array.from({ length: survivors + Number(replacement) }, () => id)
    }),
    missingReports: 0,
  }
}

async function publishRecovery(
  h: Publication,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const source = makeControlledSource<Row>(
    createCollection,
    `pooled-publication-${serial++}`,
    {
      rows: [],
      start: `fails`,
      syncMode: `eager`,
      snapshotOnReload: h.snapshotOnReload,
    },
  )
  const query = new Query()
    .from({ r: source.collection as Collection<Row, string> })
    .where(({ r }) => {
      const selected = eq(r.team, h.team)
      return h.filtered ? and(selected, gt(r.id, `a`)) : selected
    })
  if (!(query instanceof BaseQueryBuilder)) throw new Error(`not a builder`)
  const view = createPooledLiveQuery(query, { gcTime: 1 })!
  const writes: Array<string> = []
  const others: Array<string> = []
  const insert = (id: string) => source.insert({ id, team: h.team })
  const pending = new Set<unknown>()
  const restore = swallowAppListenerErrors(pending)
  const subscriptions: Array<{ unsubscribe: () => void }> = []
  await withOracleCleanup(async () => {
    const observed: Array<boolean> = []
    const restart: Array<string> = []
    const readSubscription = () =>
      observed.push(getPublicCollection(view).subscriberCount > 0)
    if (h.stop === `unsubscribe`) readSubscription()
    // The first listener exercises the drain. Its second write must not
    // overtake the first for a listener still waiting for that change.
    const first = view.subscribeChanges((changes) => {
      for (const { key } of changes) {
        writes.push(String(key))
        if (key === `ready` && h.nested) insert(`nested`)
      }
      if (h.throws) {
        const error = new Error(`row listener threw`)
        pending.add(error)
        throw error
      }
    })
    subscriptions.push(first)
    const receive = (changes: ReadonlyArray<{ key: string | number }>) => {
      for (const { key } of changes) others.push(String(key))
    }
    const original = view.subscribeChanges(receive)
    subscriptions.push(original)
    for (let i = 1; i < h.copies; i++)
      subscriptions.push(view.subscribeChanges(receive))
    let cleanup: Promise<void> | undefined
    const off = view.on(`status:change`, ({ status }) => {
      if (status !== `ready`) return
      if (!h.beforeWrite) insert(`ready`)
      if (h.stop === `source`)
        cleanup = source.collection.cleanup({ dependents: true })
      if (h.stop === `view`) cleanup = view.cleanup()
      if (h.stop === `unsubscribe` || h.stop === `replace`)
        original.unsubscribe()
      if (h.stop === `replace`)
        subscriptions.push(view.subscribeChanges(receive))
      if (h.beforeWrite && !cleanup) insert(`ready`)
    })
    subscriptions.push({ unsubscribe: off })
    if (h.filtered) insert(`0`)
    insert(`held`)
    await settledReload(source.collection.reload())
    await cleanup
    await settle()
    if (h.stop === `unsubscribe`) {
      for (const other of subscriptions.slice(1)) other.unsubscribe()
      readSubscription()
      // Initial delivery throws to the subscriber. Release the partition
      // before reattaching so a filtered subscriber must seed its rows
      // from the refilled group, even after a failed subscription.
      vi.useFakeTimers()
      try {
        first.unsubscribe()
        const failure = new Error(`setup`)
        try {
          subscriptions.push(
            view.subscribeChanges(
              () => {
                throw failure
              },
              { includeInitialState: true },
            ),
          )
        } catch (error) {
          rethrowOracleFailure(error)
          restart.push(error === failure ? `setup threw` : String(error))
        }
        readSubscription()
        await vi.advanceTimersByTimeAsync(100)
        if (!source.collection.subscriberCount) restart.push(`released`)
      } finally {
        vi.useRealTimers()
      }
      subscriptions.push(
        view.subscribeChanges((changes) => {
          for (const { type, key } of changes)
            restart.push(`${type} ${String(key)}`)
        }),
      )
      readSubscription()
      try {
        source.remove({ id: `held`, team: h.team })
        insert(`held`)
        source.remove({ id: `held`, team: h.team })
      } catch (error) {
        rethrowOracleFailure(error)
        restart.push(`write threw: ${String(error)}`)
      }
    }
    observe(`after reload`, {
      status: view.status,
      observed,
      restart,
      writes,
      others,
      missingReports: pending.size,
    })
  }, [
    () => subscriptions.forEach((s) => s.unsubscribe()),
    () => view.cleanup(),
    () => source.collection.cleanup({ dependents: true }),
    restore,
  ])
}

const publicationStates = [
  `registration retired`,
  `registration replaced`,
  `view ended`,
  `partition ended`,
  `write during delivery`,
  `row listener throws`,
  `registrations share a callback`,
] as const
oracleProperty({
  id: `pooled-live-query.recovery-delivery`,
  owns: [
    `src/query/pooled-live-query.ts#PooledLiveQuery.recover`,
    `src/query/pooled-live-query.ts#PooledLiveQuery.subscribeChanges`,
  ],
  law: {
    statement: `For every recovery each live subscription receives the missed rows and later changes once in order until it or its view ends, and each listener throw is reported once without stopping delivery.`,
    authority: `docs/guides/live-queries.md (pooling), decisions by Kyle Mathews (GitHub KyleAMathews), 2026-12-16 and 17, https://github.com/TanStack/db/pull/2607 (subscriber failures, registration lifetime and delivery order).`,
    limits: `One eager source, one view, direct subscriptions and inserts during recovery. One failed initial delivery and deletion after recovery. No framework scheduling.`,
  },
  histories: {
    arbitrary: publication,
    states: publicationStates,
    runs: 40,
    fixedSeeds: [2499],
    fixed: [
      {
        name: `unsubscribe in ready`,
        history: { ...once, stop: `unsubscribe`, beforeWrite: true },
      },
      {
        name: `cascade in ready`,
        history: { ...once, stop: `source`, beforeWrite: true },
      },
      { name: `a write during delivery`, history: { ...once, nested: true } },
      {
        name: `a throw during reconciliation`,
        history: { ...once, throws: true },
      },
      {
        name: `same callback registered twice`,
        history: { ...once, copies: 2 },
      },
    ],
    constructed: [
      {
        name: `retire`,
        enters: [`registration retired`],
        build: (h): Publication => ({
          ...h,
          stop: `unsubscribe`,
          filtered: true,
          beforeWrite: false,
        }),
      },
      {
        name: `replace`,
        enters: [`registration replaced`],
        build: (h): Publication => ({
          ...h,
          stop: `replace`,
          beforeWrite: false,
        }),
      },
      {
        name: `release`,
        enters: [`view ended`],
        build: (h): Publication => ({ ...h, stop: `view`, beforeWrite: false }),
      },
      {
        name: `cascade`,
        enters: [`partition ended`],
        build: (h): Publication => ({
          ...h,
          stop: `source`,
          beforeWrite: false,
        }),
      },
      {
        name: `drain`,
        enters: [
          `write during delivery`,
          `row listener throws`,
          `registrations share a callback`,
        ],
        build: (h): Publication => ({
          ...h,
          stop: `none`,
          filtered: false,
          nested: true,
          throws: true,
          copies: 2,
        }),
      },
    ],
  },
  model: owedPublication,
  driver: publishRecovery,
  reached: (h, trace) => {
    const seen = trace[0]?.value as ReturnType<typeof owedPublication>
    const found = new Set<(typeof publicationStates)[number]>()
    if (h.stop === `unsubscribe`) found.add(`registration retired`)
    if (h.stop === `replace`) found.add(`registration replaced`)
    if (h.stop === `view` && seen.status === `cleaned-up`)
      found.add(`view ended`)
    if (h.stop === `source` && seen.status === `cleaned-up`)
      found.add(`partition ended`)
    if (seen.writes.includes(`nested`)) found.add(`write during delivery`)
    if (h.throws && seen.writes.length) found.add(`row listener throws`)
    if (h.copies > 1 && seen.others.length)
      found.add(`registrations share a callback`)
    return found
  },
  check: (_h, trace, expected) =>
    differs(
      `after reload`,
      publicationLaw,
      trace[0]?.value,
      expected,
      `each subscription receives exactly its ordered changes through recovery`,
    ) ?? pass,
  calibrations: [
    {
      name: `a row arrives after cleanup`,
      law: publicationLaw,
      history: { constructed: `cascade` },
      corrupt: corruptAt<ReturnType<typeof owedPublication>>(
        `after reload`,
        (value) => ({
          ...value,
          others: [`held`],
        }),
      ),
    },
  ],
})
